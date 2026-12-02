// Audio AAC dentro un contenitore MP4/M4A (Memo vocali dell'iPhone, WhatsApp, molti registratori)
// → AAC "nudo" (ADTS), lo stesso formato del registratore Nothing.
//
// Dentro il MP4 i pacchetti AAC sono già pronti, uno dopo l'altro, ma senza intestazione: le loro
// dimensioni e posizioni stanno in un indice in fondo (o in testa) al file. Qui si legge l'indice
// e si rimette davanti a ogni pacchetto l'intestazione ADTS di 7 byte. Niente decodifica, niente
// perdita di qualità, circa un secondo per un'ora di audio.
//
// Così il file prende il percorso completo: taglio nelle pause, audio leggero, Whisper su Groq,
// riascolto dei singoli paragrafi. Se il file ha una struttura che qui non si gestisce (MP4
// frammentato, audio non AAC), si restituisce null e l'app lo tratta come prima.

const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'udta']);

/** Scatole MP4 figlie in [start, end): { type, start (contenuto), end }. */
function* boxes(v, start, end) {
  for (let p = start; p + 8 <= end;) {
    let size = v.getUint32(p);
    const type = String.fromCharCode(v.getUint8(p + 4), v.getUint8(p + 5), v.getUint8(p + 6), v.getUint8(p + 7));
    let head = 8;
    if (size === 1) { size = Number(v.getBigUint64(p + 8)); head = 16; } else if (size === 0) size = end - p;
    if (size < head || p + size > end) return;
    yield { type, start: p + head, end: p + size };
    p += size;
  }
}

/** Prima scatola con quel percorso ("moov/trak/…"), cercando in profondità solo nei contenitori. */
function find(v, start, end, path) {
  const [head, ...rest] = path;
  for (const b of boxes(v, start, end)) {
    if (b.type !== head) continue;
    if (!rest.length) return b;
    const hit = find(v, b.start, b.end, rest);
    if (hit) return hit;
  }
  return null;
}

/** Descrittore MPEG-4 (esds): tag e lunghezza a 7 bit per byte. */
function readDescriptor(v, p) {
  const tag = v.getUint8(p++);
  let len = 0;
  for (let k = 0; k < 4; k++) {
    const b = v.getUint8(p++);
    len = (len << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return { tag, start: p, end: p + len };
}

/** AudioSpecificConfig dentro esds → { objectType, freqIndex, channels }. */
function audioConfig(v, esds) {
  let d = readDescriptor(v, esds.start + 4); // dopo versione e flag
  if (d.tag !== 0x03) return null;            // ES_Descriptor
  let p = d.start + 2;                         // ES_ID
  const flags = v.getUint8(p++);
  if (flags & 0x80) p += 2;                    // dipendenza da un altro flusso
  if (flags & 0x40) p += 1 + v.getUint8(p);    // URL
  if (flags & 0x20) p += 2;                    // OCR
  d = readDescriptor(v, p);
  if (d.tag !== 0x04) return null;             // DecoderConfigDescriptor
  if (v.getUint8(d.start) !== 0x40) return null; // 0x40 = audio MPEG-4 (AAC)
  d = readDescriptor(v, d.start + 13);
  if (d.tag !== 0x05 || d.end - d.start < 2) return null; // DecoderSpecificInfo
  const b0 = v.getUint8(d.start), b1 = v.getUint8(d.start + 1);
  return { objectType: b0 >> 3, freqIndex: ((b0 & 7) << 1) | (b1 >> 7), channels: (b1 >> 3) & 15 };
}

/** La traccia audio: tabella dei campioni e configurazione. */
function audioTrack(v, moov) {
  for (const trak of boxes(v, moov.start, moov.end)) {
    if (trak.type !== 'trak') continue;
    const hdlr = find(v, trak.start, trak.end, ['mdia', 'hdlr']);
    if (!hdlr || String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset + hdlr.start + 8, 4)) !== 'soun') continue;
    const stbl = find(v, trak.start, trak.end, ['mdia', 'minf', 'stbl']);
    const stsd = stbl && find(v, stbl.start, stbl.end, ['stsd']);
    if (!stsd) continue;
    // stsd: versione/flag (4), numero di voci (4), poi la voce "mp4a" con i suoi 28 byte fissi
    const entry = boxes(v, stsd.start + 8, stsd.end).next().value;
    if (!entry || entry.type !== 'mp4a') continue;
    // Voce di versione 1 o 2 (stile QuickTime): campi in più prima delle scatole figlie
    const version = v.getUint16(entry.start + 8);
    const esds = find(v, entry.start + 28 + (version === 1 ? 16 : version === 2 ? 36 : 0), entry.end, ['esds']);
    const cfg = esds && audioConfig(v, esds);
    if (!cfg) continue;
    return { stbl, cfg };
  }
  return null;
}

/** Posizione e dimensione di ogni pacchetto, dalle tabelle stsz / stsc / stco (o co64). */
function sampleTable(v, stbl) {
  const stsz = find(v, stbl.start, stbl.end, ['stsz']);
  const stsc = find(v, stbl.start, stbl.end, ['stsc']);
  const stco = find(v, stbl.start, stbl.end, ['stco']) || find(v, stbl.start, stbl.end, ['co64']);
  if (!stsz || !stsc || !stco) return null;
  const fixed = v.getUint32(stsz.start + 4), count = v.getUint32(stsz.start + 8);
  const sizes = new Uint32Array(count);
  for (let k = 0; k < count; k++) sizes[k] = fixed || v.getUint32(stsz.start + 12 + 4 * k);
  const is64 = v.getUint32(stco.start - 4) === 0x636f3634; // "co64"
  const nChunks = v.getUint32(stco.start + 4);
  const chunkOffset = k => (is64 ? Number(v.getBigUint64(stco.start + 8 + 8 * k)) : v.getUint32(stco.start + 8 + 4 * k));
  const runs = v.getUint32(stsc.start + 4);
  const offsets = new Float64Array(count);
  let s = 0;
  for (let r = 0; r < runs; r++) {
    const first = v.getUint32(stsc.start + 8 + 12 * r) - 1;
    const perChunk = v.getUint32(stsc.start + 12 + 12 * r);
    const last = r + 1 < runs ? v.getUint32(stsc.start + 8 + 12 * (r + 1)) - 1 : nChunks;
    for (let c = first; c < last && s < count; c++) {
      let at = chunkOffset(c);
      for (let k = 0; k < perChunk && s < count; k++) { offsets[s] = at; at += sizes[s++]; }
    }
  }
  return s === count ? { sizes, offsets } : null;
}

/** Data di creazione del file (mvhd), se plausibile. */
function createdAt(v, moov) {
  const mvhd = find(v, moov.start, moov.end, ['mvhd']);
  if (!mvhd) return null;
  const secs = v.getUint8(mvhd.start) === 1 ? Number(v.getBigUint64(mvhd.start + 4)) : v.getUint32(mvhd.start + 4);
  const ms = (secs - 2082844800) * 1000; // i secondi del MP4 partono dal 1° gennaio 1904
  return ms > Date.UTC(2000, 0, 1) && ms < Date.now() + 86_400_000 ? ms : null;
}

/** Il file è un MP4/M4A? (basta guardare i primi byte: "ftyp" alla posizione 4) */
export async function isMp4(blob) {
  const b = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  return b.length >= 8 && String.fromCharCode(b[4], b[5], b[6], b[7]) === 'ftyp';
}

/**
 * MP4/M4A con audio AAC → AAC con intestazioni ADTS.
 * @returns {Promise<{blob: Blob, createdAt: number|null}|null>} null se non è un MP4 AAC gestibile
 */
export async function mp4ToAdts(blob) {
  if (!(await isMp4(blob))) return null;
  const buf = await blob.arrayBuffer();
  const v = new DataView(buf);
  const moov = find(v, 0, buf.byteLength, ['moov']);
  if (!moov || find(v, moov.start, moov.end, ['mvex'])) return null; // MP4 frammentato: non gestito
  const track = audioTrack(v, moov);
  if (!track) return null;
  let { objectType, freqIndex, channels } = track.cfg;
  // HE-AAC (5, 29): nell'ADTS si scrive come AAC-LC alla frequenza di base; i lettori riconoscono da soli l'estensione
  if (objectType === 5 || objectType === 29) objectType = 2;
  if (objectType < 1 || objectType > 4 || freqIndex >= SAMPLE_RATES.length || channels < 1 || channels > 7) return null;
  const table = sampleTable(v, track.stbl);
  if (!table) return null;

  const { sizes, offsets } = table;
  let total = 0;
  for (let k = 0; k < sizes.length; k++) total += sizes[k] + 7;
  const out = new Uint8Array(total);
  const src = new Uint8Array(buf);
  const profile = objectType - 1;
  let p = 0;
  for (let k = 0; k < sizes.length; k++) {
    const len = sizes[k] + 7;
    if (offsets[k] + sizes[k] > src.length || len > 0x1fff) return null; // tabelle incoerenti
    out[p] = 0xff;
    out[p + 1] = 0xf1; // MPEG-4, senza CRC
    out[p + 2] = (profile << 6) | (freqIndex << 2) | (channels >> 2);
    out[p + 3] = ((channels & 3) << 6) | (len >> 11);
    out[p + 4] = (len >> 3) & 0xff;
    out[p + 5] = ((len & 7) << 5) | 0x1f;
    out[p + 6] = 0xfc;
    out.set(src.subarray(offsets[k], offsets[k] + sizes[k]), p + 7);
    p += len;
  }
  return { blob: new Blob([out], { type: 'audio/aac' }), createdAt: createdAt(v, moov) };
}
