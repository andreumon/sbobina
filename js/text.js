// Utilità sul testo: tempi, paragrafi con timestamp, controllo di completezza, Markdown.

const pad = n => String(n).padStart(2, '0');

/** 83.4 → "01:23"; 3725 → "1:02:05" */
export function fmtTime(sec, forceHours = false) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h || forceHours ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Minuti totali anche oltre l'ora: 3725 → "62:05" (formato MM:SS chiesto da Gemini). */
export const fmtMMSS = sec => {
  sec = Math.max(0, Math.round(sec || 0));
  return `${pad(Math.floor(sec / 60))}:${pad(sec % 60)}`;
};

/** "1:02:05" | "62:05" | "02:05" → secondi, oppure null. */
export function parseTime(str) {
  const p = String(str).trim().split(':').map(Number);
  if (p.some(x => !Number.isFinite(x) || x < 0)) return null;
  if (p.length === 2) return p[0] * 60 + p[1];
  if (p.length === 3) return p[0] * 3600 + p[1] * 60 + p[2];
  return null;
}

const TS_RE = /^\s*\[(\d{1,3}:\d{2}(?::\d{2})?)\]\s*/;

// ---------------------------------------------------------------- Blocchi "ricchi" nel testo
// Con la dispensa, un paragrafo può contenere un blocco di codice (```…```) o una tabella
// Markdown (righe che iniziano con |). Una riga vuota dentro un blocco di codice non divide il paragrafo.

const FENCE_RE = /^\s*```/;

/** Testo → paragrafi, divisi dalle righe vuote che non stanno dentro un blocco di codice. */
export function splitParagraphs(text) {
  const out = [];
  let cur = [], inCode = false;
  for (const line of String(text || '').replace(/\r/g, '').split('\n')) {
    if (FENCE_RE.test(line)) inCode = !inCode;
    if (!inCode && !line.trim()) { if (cur.length) out.push(cur.join('\n').trim()); cur = []; continue; }
    cur.push(line);
  }
  if (cur.length) out.push(cur.join('\n').trim());
  return out.filter(Boolean);
}

/**
 * Pezzi di un paragrafo: testo normale, blocchi di codice e tabelle, con la posizione nel testo
 * (start/end) per tenere la numerazione dei punti da verificare.
 * @returns {{type: 'text'|'code'|'table', start: number, end: number, body: string, lang?: string}[]}
 */
export function richSegments(text) {
  const segs = [];
  const lines = String(text || '').split('\n');
  let pos = 0, i = 0, textStart = 0;
  const flushText = upTo => { if (upTo > textStart && text.slice(textStart, upTo).trim()) segs.push({ type: 'text', start: textStart, end: upTo, body: text.slice(textStart, upTo) }); };
  const isRow = l => /^\s*\|.*\|\s*$/.test(l);
  const isSep = l => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    if (FENCE_RE.test(line)) {
      let j = i + 1;
      while (j < lines.length && !FENCE_RE.test(lines[j])) j++;
      if (j < lines.length) {
        const end = pos + lines.slice(i, j + 1).join('\n').length;
        flushText(pos);
        segs.push({ type: 'code', start: pos, end, lang: line.trim().slice(3).trim(), body: lines.slice(i + 1, j).join('\n') });
        pos = end + 1; textStart = pos; i = j + 1;
        continue;
      }
    }
    if (isRow(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
      let j = i + 2;
      while (j < lines.length && isRow(lines[j])) j++;
      const end = pos + lines.slice(i, j).join('\n').length;
      flushText(pos);
      segs.push({ type: 'table', start: pos, end, body: lines.slice(i, j).join('\n') });
      pos = end + 1; textStart = pos; i = j;
      continue;
    }
    pos += line.length + 1; i++;
  }
  flushText(text.length);
  return segs;
}

/** Celle di una riga di tabella Markdown. */
export const tableCells = row => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());

/** Nel .md blocchi e tabelle hanno una riga vuota prima e dopo, come vuole il Markdown. */
const mdBody = text => {
  const segs = richSegments(text);
  return segs.some(g => g.type !== 'text') ? segs.map(g => text.slice(g.start, g.end).trim()).join('\n\n') : text;
};

/** "[12:30] testo": se il paragrafo inizia con un blocco, il tempo va su una riga a sé (Markdown valido). */
const withTime = (stamp, text) => (/^\s*(```|\|)/.test(text) ? `${stamp}\n${text}` : `${stamp} ${text}`);

/**
 * Converte il testo rivisto di un blocco (timestamp relativi all'inizio del blocco)
 * in paragrafi con tempo assoluto. Scarta timestamp impossibili o non crescenti.
 */
export function paragraphsFromChunk(text, chunkStart, chunkEnd) {
  const len = chunkEnd - chunkStart;
  const paras = splitParagraphs(text);
  const out = [];
  let last = -1;
  for (const p of paras) {
    let t = null;
    let body = p;
    const m = p.match(TS_RE);
    if (m) {
      body = p.slice(m[0].length).trim();
      const rel = parseTime(m[1]);
      if (rel !== null) {
        // Accetta sia tempi relativi al blocco (atteso) sia, per robustezza, assoluti.
        let abs = rel <= len + 5 ? chunkStart + rel : (rel >= chunkStart - 5 && rel <= chunkEnd + 5 ? rel : null);
        if (abs !== null && abs >= last) { t = Math.min(abs, chunkEnd); last = t; }
      }
    }
    body = dropInnerTimes(body);
    if (!body) continue;
    if (!out.length && t === null) t = chunkStart;
    out.push({ t, text: body });
  }
  return out;
}

/** Toglie i tempi [MM:SS] che il modello a volte lascia in mezzo a un paragrafo (non nei blocchi di codice). */
function dropInnerTimes(text) {
  let out = '', last = 0;
  for (const g of richSegments(text)) {
    out += text.slice(last, g.start);
    const part = text.slice(g.start, g.end);
    out += g.type === 'text' ? part.replace(/\s*\[\d{1,3}:\d{2}(?::\d{2})?\](?=\s|$)/g, '') : part;
    last = g.end;
  }
  return (out + text.slice(last)).trim();
}

/**
 * Testo grezzo → paragrafi. Il grezzo di Gemini non ha tempi (solo l'inizio del blocco);
 * quello di Whisper ha [MM:SS] dall'inizio del blocco davanti a ogni paragrafo.
 */
export function paragraphsFromRaw(text, chunkStart) {
  const paras = String(text || '').replace(/\r/g, '').split(/\n\s*\n|\n/).map(p => p.trim()).filter(Boolean);
  return paras.map((p, i) => {
    const m = p.match(TS_RE);
    const rel = m ? parseTime(m[1]) : null;
    const body = m ? p.slice(m[0].length).trim() : p;
    return { t: rel !== null ? chunkStart + rel : i === 0 ? chunkStart : null, text: body };
  }).filter(p => p.text);
}

const FILLERS = new Set(['ehm', 'eh', 'ehh', 'uhm', 'um', 'mh', 'mmh', 'mm', 'mmm', 'ah', 'uh']);

export function countWords(text, skipFillers = false) {
  const words = String(text || '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\$[^$]*\$/g, ' x ')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) || [];
  return skipFillers ? words.filter(w => !FILLERS.has(w)).length : words.length;
}

/**
 * Confronta parole grezze e riviste. Un calo forte indica che il modello ha
 * riassunto o tagliato; un aumento forte che ha aggiunto contenuti.
 */
export function completenessCheck(raw, revised) {
  const a = countWords(raw, true);
  const b = countWords(revised, false);
  if (a < 30) return { ratio: 1, warn: null };
  const ratio = b / a;
  let warn = null;
  if (ratio < 0.85) warn = `La revisione ha il ${Math.round((1 - ratio) * 100)}% di parole in meno della trascrizione grezza: qui il modello potrebbe aver tagliato o riassunto. Confronta con la versione grezza.`;
  else if (ratio > 1.5) warn = `La trascrizione grezza di questo blocco sembra incompleta: la revisione, che ha riascoltato l'audio, ha ${ratio.toFixed(1).replace('.', ',')} volte le sue parole. I passaggi presenti solo nella versione rivista vanno verificati ascoltando l'audio.`;
  else if (ratio > 1.2) warn = `La revisione ha il ${Math.round((ratio - 1) * 100)}% di parole in più della trascrizione grezza: qui il modello potrebbe aver aggiunto testo. Confronta con la versione grezza.`;
  return { ratio, warn };
}

export const countUncertain = text => (String(text || '').match(/\[\?\]|\[incomprensibile\]/gi) || []).length;

// Punti da verificare dentro un paragrafo: "parola [?]" (con la parola, o le due parole, che precedono)
// oppure "[incomprensibile]". Stesso ordine e stesso conteggio di countUncertain.
const MARK_RE = /((?:[^\s[\]]+\s)?[^\s[\]]+)\s?\[\?\]|\[\?\]|\[incomprensibile\]/gi;

/** Punti da verificare di un testo: [{index, length, end, kind: 'unsure'|'unintelligible', words}] */
export function marksIn(text) {
  return [...String(text || '').matchAll(MARK_RE)].map(m => {
    // Punteggiatura attaccata al segno precedente ("…[?]. Poi [?]"): non fa parte delle parole
    const lead = (m[1] || '').match(/^[.,;:!?)\]»"]+\s*/)?.[0].length || 0;
    const index = m.index + lead;
    return {
      index, length: m[0].length - lead, end: m.index + m[0].length,
      kind: /^\[incomprensibile\]$/i.test(m[0]) ? 'unintelligible' : 'unsure',
      words: (m[1] || '').slice(lead),
    };
  });
}

/**
 * Risolve il k-esimo punto da verificare di un testo.
 * replacement null = "va bene così" (per [?] restano le parole senza il segno; per
 * [incomprensibile] resta "(incomprensibile)", che non conta più come punto aperto);
 * una stringa = sostituisce parole e segno (stringa vuota = elimina).
 */
export function resolveMark(text, k, replacement = null) {
  const m = marksIn(text)[k];
  if (!m) return text;
  let rep = replacement;
  if (rep === null) rep = m.kind === 'unsure' ? m.words : '(incomprensibile)';
  rep = String(rep).trim();
  const before = text.slice(0, m.index), after = text.slice(m.end);
  let out = rep ? before + rep + after : before.replace(/\s+$/, '') + (/^[\s.,;:!?)]/.test(after) || !before ? '' : ' ') + after.replace(/^\s+(?=[.,;:!?)])/, '');
  return out.replace(/ {2,}/g, ' ').replace(/^\s+/, '');
}

/** Tutti i paragrafi della lezione, rivisti dove disponibili. */
export function lectureParagraphs(job, which = 'revised') {
  if (which === 'revised' && job.edited?.paragraphs) return job.edited.paragraphs.map(p => ({ ...p }));
  const out = [];
  (job.chunks || []).forEach((c, i) => {
    if (which === 'revised' && c.paragraphs?.length) {
      out.push(...c.paragraphs.map(p => ({ ...p, chunk: i })));
    } else if (c.raw) {
      out.push(...paragraphsFromRaw(c.raw, c.start).map(p => ({ ...p, chunk: i })));
    }
  });
  return out;
}

/** Documento Markdown della lezione. */
export function toMarkdown(job, { timestamps = true, which = 'revised' } = {}) {
  const longLecture = (job.duration || 0) >= 3600;
  const date = new Date(job.recordedAt || job.createdAt).toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' });
  const meta = [job.course, date, job.duration ? `durata ${fmtTime(job.duration)}` : null].filter(Boolean).join(', ');
  const paras = lectureParagraphs(job, which).map(p =>
    timestamps && p.t !== null && p.t !== undefined ? withTime(`[${fmtTime(p.t, longLecture)}]`, mdBody(p.text)) : mdBody(p.text));
  return `# ${job.title}\n\n*${meta}*\n\n${paras.join('\n\n')}\n`;
}

/** Testo per la modifica manuale: un paragrafo per blocco, con il tempo assoluto davanti. */
export function toEditable(job) {
  const long = (job.duration || 0) >= 3600;
  return lectureParagraphs(job, 'revised')
    .map(p => (p.t !== null && p.t !== undefined ? withTime(`[${fmtTime(p.t, long)}]`, p.text) : p.text))
    .join('\n\n');
}

/** Rilegge il testo modificato a mano (tempi assoluti). */
export function parseEditable(text) {
  return splitParagraphs(text).map(p => {
    const m = p.match(TS_RE);
    const t = m ? parseTime(m[1]) : null;
    return { t, text: m ? p.slice(m[0].length).trim() : p };
  }).filter(p => p.text);
}

/** Nome file sicuro per Windows/Android/Drive. */
export function safeFileName(s) {
  return String(s || 'lezione').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'lezione';
}

/** Elenco di termini dal glossario (separati da virgole, punti e virgola o a capo). */
export function glossaryTerms(glossary) {
  const seen = new Set();
  return String(glossary || '')
    .split(/[,;\n]+/)
    .map(s => s.trim())
    .filter(s => s && s.length <= 100 && !seen.has(s.toLowerCase()) && seen.add(s.toLowerCase()))
    .slice(0, 300);
}

/**
 * Parole del grezzo (con i tempi di Whisper) che cadono nell'intervallo [a, b] di secondi assoluti.
 * Ogni pezzo del grezzo occupa dal suo inizio per il tempo che serve a pronunciarlo (~2,5 parole
 * al secondo), senza superare l'inizio del pezzo successivo: così i silenzi tra un pezzo e
 * l'altro restano vuoti.
 */
function rawWordsIn(rawTimed, a, b) {
  let n = 0;
  rawTimed.forEach((p, k) => {
    const w = countWords(p.text);
    const next = rawTimed[k + 1]?.t ?? Infinity;
    const s = p.t, e = Math.min(next, p.t + Math.max(2, w / 2.5));
    const overlap = Math.max(0, Math.min(b, e) - Math.max(a, s));
    if (overlap > 0) n += w * (overlap / (e - s));
  });
  return Math.round(n);
}

/**
 * Cerca possibili parti mancanti nella revisione: intervalli tra due paragrafi molto più
 * lunghi di quanto servirebbe a pronunciare il primo (circa 150 parole al minuto), e un
 * finale di blocco senza testo. Se il grezzo ha i tempi (Whisper), ogni intervallo si
 * confronta con il grezzo: se lì il grezzo è vuoto era una pausa vera e non si segnala;
 * se il grezzo ha parole, la revisione le ha probabilmente saltate e lo si dice.
 * Restituisce frasi da mostrare all'utente.
 */
export function coverageWarnings(paragraphs, start, end, lectureDuration = end, rawText = '') {
  const timed = paragraphs.filter(p => p.t !== null && p.t !== undefined);
  if (timed.length < 2) return [];
  const long = lectureDuration >= 3600;
  const ts = t => `[${fmtTime(t, long || t >= 3600)}]`;
  const min = sec => String(Math.round(sec / 6) / 10).replace('.', ',');
  const rawAll = rawText ? paragraphsFromRaw(rawText, start) : [];
  const rawTimed = rawAll.filter((p, k) => k > 0 && p.t !== null).length >= 2 ? rawAll.filter(p => p.t !== null) : null;
  const gaps = [];
  for (let k = 0; k < timed.length - 1; k++) {
    const a = timed[k], b = timed[k + 1];
    const spoken = countWords(a.text) / 2.5; // secondi stimati per dirlo
    const gap = b.t - a.t;
    if (gap > Math.max(100, spoken * 2 + 45)) gaps.push({ from: a.t + spoken, to: b.t, label: `tra ${ts(a.t)} e ${ts(b.t)}`, len: gap - spoken });
  }
  const last = timed[timed.length - 1];
  const lastEnd = last.t + countWords(last.text) / 2.5;
  if (end - lastEnd > 120) gaps.push({ from: lastEnd, to: end, label: `dopo ${ts(last.t)} fino alla fine del blocco`, len: end - lastEnd });

  const missing = [], unsure = [];
  for (const g of gaps) {
    if (!rawTimed) { unsure.push(`${g.label} (${min(g.len)} min senza testo)`); continue; }
    const words = rawWordsIn(rawTimed, g.from, g.to);
    // Parlato normale: almeno ~1 parola al secondo. Molto meno = pausa, esercizio, lavagna.
    if (words >= Math.max(25, (g.to - g.from) * 0.25)) missing.push(`${g.label} (${min(g.len)} min: nel grezzo ci sono circa ${words} parole)`);
  }
  const list = arr => (arr.length > 3 ? [...arr.slice(0, 3), `e altri ${arr.length - 3} intervalli`] : arr).join('; ');
  const out = [];
  if (missing.length) out.push(`Parti probabilmente saltate dalla revisione: ${list(missing)}. Confronta con la scheda Grezza o ascolta.`);
  if (unsure.length) out.push(`Possibili parti non trascritte: ${list(unsure)}. Potrebbero essere pause o silenzi: ascolta per verificare.`);
  return out;
}

/**
 * Con la dispensa: paragrafi che contengono molte parole assenti dal grezzo di Whisper (che la
 * dispensa non l'ha vista) potrebbero essere frasi prese dalla dispensa e non dette a voce.
 * Non si contano blocchi di codice, tabelle, formule e rimandi «(vedi dispensa, p. …)»: lì è
 * normale che il testo non coincida con quello che Whisper ha sentito.
 */
export function addedTextWarnings(paragraphs, rawText, lectureDuration = 0) {
  const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const wordsOf = s => (norm(s).match(/[a-z]{5,}/g) || []);
  const heard = new Set(wordsOf(String(rawText || '')).map(w => w.slice(0, 6)));
  if (heard.size < 50) return [];
  const long = lectureDuration >= 3600;
  const flagged = [];
  for (const p of paragraphs) {
    const spoken = richSegments(p.text).filter(g => g.type === 'text').map(g => g.body).join(' ')
      .replace(/\$\$[^$]*\$\$|\$[^$]*\$/g, ' ')
      .replace(/\((?:vedi|cfr\.?)?\s*(?:la\s+)?dispensa[^)]*\)/gi, ' ');
    const ws = wordsOf(spoken);
    if (ws.length < 12) continue;
    const unheard = ws.filter(w => !heard.has(w.slice(0, 6))).length;
    if (unheard >= 10 && unheard / ws.length > 0.35 && p.t !== null && p.t !== undefined) flagged.push(`[${fmtTime(p.t, long || p.t >= 3600)}]`);
  }
  if (!flagged.length) return [];
  const list = flagged.length > 4 ? `${flagged.slice(0, 4).join(', ')} e altri ${flagged.length - 4}` : flagged.join(', ');
  return [`Frasi forse prese dalla dispensa e non dette a voce: ${list}. Confronta con la scheda Grezza o ascolta.`];
}

/**
 * Data in fondo al nome del file, nel formato "MATERIA_TITOLO GG_MM" (accetta anche GG-MM, GG.MM, GG/MM
 * e l'underscore al posto dello spazio). L'anno è quello che rende la data la più recente non nel futuro.
 * @returns {{ title: string, date: number|null }} titolo senza estensione né data (underscore → spazi);
 *   date = mezzogiorno del giorno trovato (ms) o null
 */
export function dateFromName(name, now = Date.now()) {
  const base = String(name || '').replace(/\.[a-z0-9]{1,5}$/i, '');
  const m = /(?:^|[\s_]+)(\d{1,2})[\s_.\-/](\d{1,2})\s*$/.exec(base);
  const clean = s => s.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').replace(/[\s\-–]+$/, '').trim();
  if (!m) return { title: clean(base), date: null };
  const day = Number(m[1]), month = Number(m[2]);
  const today = new Date(now);
  const at = y => {
    const d = new Date(y, month - 1, day, 12, 0, 0);
    return d.getMonth() === month - 1 && d.getDate() === day ? d : null; // scarta 31_11 e simili
  };
  let d = at(today.getFullYear());
  if (!d) d = at(today.getFullYear() - 1); // 29_02 in un anno non bisestile
  if (!d) return { title: clean(base), date: null };
  const endOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 23, 59, 59).getTime();
  for (let y = d.getFullYear() - 1; d.getTime() > endOfToday && y >= today.getFullYear() - 8; y--) d = at(y) || d;
  if (d.getTime() > endOfToday) return { title: clean(base), date: null };
  return { title: clean(base.slice(0, m.index)) || clean(base), date: d.getTime() };
}
