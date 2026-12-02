// Elaborazione di una lezione: pianificazione dei blocchi, invio a Gemini,
// trascrizione letterale, revisione. Ogni passo salva il risultato, quindi se
// l'app si chiude o manca la rete si riparte dal punto esatto in cui ci si era fermati.
//
// Se Google rifiuta la richiesta (errore 400), parte un'autodiagnosi su pochi secondi
// della lezione (vedi strategy.js) e l'elaborazione riprende con la variante che funziona.
import * as store from './store.js';
import { analyzeAdts, planChunks, probeDuration, sliceParts } from './aac.js';
import { Gemini, ApiError, blobToBase64, isKeyError, fmtDur } from './gemini.js';
import { transcriptionPrompt, revisionPrompt, continuationPrompt, langOf } from './prompts.js';
import * as quota from './quota.js';
import { paragraphsFromChunk, paragraphsFromRaw, completenessCheck, glossaryTerms, fmtTime, countWords, coverageWarnings, addedTextWarnings } from './text.js';
import { makeLight, canMakeLight } from './light.js';
import { Groq, GROQ_MODEL, GROQ_MAX_BYTES, rawFromSegments, whisperLanguage, whisperPrompt, recordGroq, explainGroq } from './groq.js';
import {
  loadStrategy, saveStrategy, diagnose, describeStrategy, maxChunkSec, toWav16k, isRequestShapeError, INLINE_MAX_BYTES,
} from './strategy.js';

const GEMINI_FILE_TTL = 46 * 3600 * 1000; // Google li tiene 48 ore
const MAX_REQUEST_SEC = 54 * 60;           // limite del modello di trascrizione: 1 ora
const PLAN_VERSION = 2;                    // 2: esclude il frame finto iniziale del registratore
// Modelli per trascrizione (se Groq non c'è) e revisione, in ordine di priorità: si usano i più
// capaci finché sono disponibili; 3.6 e 3.5 solo se 3.8 e 3.7 sono sovraccarichi o senza quota
// (il registro dice sempre quale modello ha rivisto ogni blocco). I "lite" non toccano mai il
// testo della lezione: servono solo per l'indice.
export const FALLBACK_MODELS = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash'];
/** Modalità "solo i modelli migliori" delle revisioni chieste a mano. */
export const STRONG_MODELS = ['gemini-3.8-flash', 'gemini-3.7-flash'];
export const REDO_MAX_MS = 30 * 60_000;

/** Nuova revisione di tutto il testo "solo 3.8 e 3.7": scaduto il tempo massimo senza riuscirci. */
class RedoExpired extends Error {}
const GEN_CONFIG = { maxOutputTokens: 32768, thinkingLevel: 'low' };
const MAX_INLINE_WAIT = 6 * 60_000;        // oltre questa attesa la lezione va "in attesa" e libera la coda
const SWITCH_IF_WAIT = 2 * 60_000;         // se un modello va atteso più di così, si preferisce un altro libero
const KEY_OFFLINE_PAUSE = 2 * 60_000;      // una chiave che non risponde (rete) si salta per 2 minuti

/** Nessun modello disponibile adesso: la lezione si rimette in coda all'ora indicata. */
export class BusyError extends Error {
  constructor(message, retryAt, daily = false) {
    super(message);
    this.retryAt = retryAt;
    this.daily = daily;
  }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Interrotto', 'AbortError')); }, { once: true });
});

/**
 * Toglie l'eventuale ``` che avvolge tutta la risposta. Con { timed: true } (revisione, dove i blocchi
 * di codice della dispensa sono legittimi) solo se subito dopo l'apertura c'è il primo [MM:SS].
 */
function stripFences(t, { timed = false } = {}) {
  const s = String(t || '');
  if (timed && !/^\s*```[a-z]*\s*\n\s*\[\d{1,3}:\d{2}/i.test(s)) return s.trim();
  return s.replace(/^\s*```[a-z]*\s*\n?/i, '').replace(/\n?```\s*$/, '').trim();
}

function tailOf(chunk, chars = 450) {
  const text = (chunk?.paragraphs?.map(p => p.text).join(' ') || chunk?.raw || '').replace(/\s+/g, ' ').trim();
  if (text.length <= chars) return text;
  const cut = text.slice(-chars);
  return '…' + cut.slice(cut.indexOf(' ') + 1);
}

/**
 * @param {string} id  lezione
 * @param {object} ctx { settings, getAudio(job), log(msg), signal, onProgress(info), onChunkDone(job, i) }
 */
/**
 * Elabora una lezione. Mentre lavora rinnova ogni minuto e mezzo il "battito" della lezione:
 * così l'altro dispositivo non la crede ferma durante le attese lunghe (limiti al minuto,
 * revisioni che durano qualche minuto) e non propone "Continua qui".
 */
export async function processJob(id, ctx) {
  const beat = setInterval(() => {
    store.updateJob(id, j => { if (j.status === 'running' && j.runner === store.deviceId) j.heartbeat = Date.now(); }).catch(() => {});
  }, 90_000);
  try {
    return await runJob(id, ctx);
  } catch (e) {
    if (!(e instanceof RedoExpired)) throw e;
    // Si torna al testo di prima, intatto.
    const job = await store.updateJob(id, j => {
      const back = j.prevVersions?.[0];
      if (back?.paragraphs) j.edited = { paragraphs: back.paragraphs.map(p => ({ ...p })), at: Date.now(), partial: !!back.partial };
      j.notice = 'Nuova revisione di tutto il testo annullata: gemini-3.8-flash e 3.7-flash non sono stati disponibili per 30 minuti. Il testo è rimasto quello di prima.';
      j.log = [...(j.log || []).slice(-399), `${new Date().toLocaleTimeString('it-IT')} ${j.notice}`];
      j.status = 'done'; j.error = null; delete j.redo; delete j.runner; delete j.retryAt;
    });
    ctx.onProgress?.({ id, step: 'done' });
    return job;
  } finally {
    clearInterval(beat);
  }
}

async function runJob(id, ctx) {
  const { settings, signal } = ctx;
  const log = msg => {
    ctx.log?.(msg);
    return store.updateJob(id, j => { j.log = [...(j.log || []).slice(-399), `${new Date().toLocaleTimeString('it-IT')} ${msg}`]; }, { touch: false });
  };
  // ---- Chiavi API: la principale e, se impostata, quella di riserva.
  // Ogni chiave (di un progetto Google diverso) ha quote proprie: quando la principale è
  // satura su un modello, non risponde o viene rifiutata, si passa alla riserva.
  const k1 = (settings.apiKey || '').trim();
  const k2 = (settings.apiKey2 || '').trim();
  const keys = [
    // Con una riserva disponibile, la principale che non risponde si abbandona dopo 2 tentativi (~10 s) invece di 5 (~1,5 min)
    k1 && { tag: '', name: 'chiave principale', gemini: new Gemini(k1, { log, signal, netRetries: k2 && k2 !== k1 ? 2 : 5 }) },
    k2 && k2 !== k1 && { tag: 'k2', name: 'chiave di riserva', gemini: new Gemini(k2, { log, signal }) },
  ].filter(Boolean);
  if (!keys.length) throw new Error('Manca la chiave API Gemini: inseriscila nelle impostazioni.');
  const deadKeys = new Set();     // chiavi rifiutate da Google in questa esecuzione
  const offlineUntil = new Map(); // chiavi che non rispondono, saltate per qualche minuto
  const keyOf = tag => keys.find(k => k.tag === tag);
  const keyUp = k => !deadKeys.has(k.tag) && !((offlineUntil.get(k.tag) || 0) > Date.now());
  const liveKeys = () => keys.filter(k => !deadKeys.has(k.tag));
  let gemini = keys[0].gemini;    // client dell'ultima richiesta riuscita (per gemini.last)
  let lastKeyTag = keys[0].tag;
  // I file caricati su Google appartengono al progetto della chiave: si cancellano con la stessa chiave.
  const dropRef = (refKey, g) => keyOf(quota.keyTagOf(refKey))?.gemini.deleteFile(g.name);
  const patch = fn => store.updateJob(id, fn);
  const progress = info => ctx.onProgress?.({ id, ...info });
  let strategy = loadStrategy();

  let job = await patch(j => {
    j.status = 'running'; j.error = null; j.runner = store.deviceId; j.heartbeat = Date.now();
    if (!j.startedAt) j.startedAt = Date.now();
  });
  const audio = await ctx.getAudio(job);
  if (!audio) throw new Error('L\'audio di questa lezione non è disponibile su questo dispositivo.');

  // ---- 1. Pianificazione dei blocchi
  const plan = async () => {
    progress({ step: 'plan' });
    let chunkSec = Math.min(54, Math.max(10, Number(settings.chunkMin) || 45)) * 60;
    let chunks, duration;
    const bytes = new Uint8Array(await audio.arrayBuffer());
    const info = analyzeAdts(bytes);
    if (info) {
      duration = info.duration;
      const limit = maxChunkSec(strategy, audio.size / duration);
      const maxSec = limit ? Math.max(60, limit - 60) : undefined;
      if (maxSec) chunkSec = Math.min(chunkSec, maxSec);
      chunks = (await planChunks(info, bytes, chunkSec, { maxSec })).map(c => ({
        mode: 'slice', start: c.start, end: c.end, startByte: c.startByte, endByte: c.endByte, parts: c.parts,
      }));
      await log(`Audio AAC di ${fmtTime(duration)}: ${chunks.length === 1 ? 'un blocco unico' : `${chunks.length} blocchi tagliati nelle pause`}`);
      if (info.junk.length) await log(`Esclusi ${info.junk.length === 1 ? 'un frame' : `${info.junk.length} frame`} non audio scritti dal registratore`);
    } else {
      duration = await probeDuration(audio);
      if (!duration || duration <= MAX_REQUEST_SEC) {
        chunks = [{ mode: 'whole', start: 0, end: duration || 0 }];
      } else {
        const n = Math.max(2, Math.round(duration / chunkSec));
        chunks = Array.from({ length: n }, (_, k) => ({ mode: 'range', start: (k * duration) / n, end: ((k + 1) * duration) / n }));
      }
      await log(`Formato non tagliabile: ${chunks.length} ${chunks.length > 1 ? 'tratti' : 'blocco'}`);
    }
    job = await patch(j => { j.duration = duration; j.chunks = chunks; j.planVersion = PLAN_VERSION; });
  };
  // Lezioni tagliate da una versione precedente: se nulla è ancora trascritto, si ripianifica.
  const stale = job.chunks?.length && (job.planVersion || 1) < PLAN_VERSION && !job.chunks.some(c => typeof c.raw === 'string');
  if (stale) {
    await log('Ripianifico i blocchi con la versione aggiornata del taglio');
    for (const [k, g] of [...Object.entries(job.grefs || {}), ...job.chunks.flatMap(c => Object.entries(c.grefs || {}))]) dropRef(k, g);
    job = await patch(j => { j.chunks = []; delete j.grefs; });
  }
  if (!job.chunks?.length) await plan();

  // Parole chiave aggiornate del corso (se modificate dopo il caricamento), altrimenti quelle salvate.
  const courseCfg = (settings.courses || []).find(c => c.name === job.course);
  const vocabulary = glossaryTerms(courseCfg ? courseCfg.glossary : job.glossary);
  const glossaryText = vocabulary.join(', ');
  const lang = langOf(courseCfg?.lang || job.lang || settings.defaultLang || 'it');

  // ---- Audio leggero (Opus mono 16 kHz, circa 8 volte più piccolo dell'AAC del registratore):
  // serve a Groq (file fino a 25 MB) e, se Google lo accetta, rende più veloci anche gli invii a Gemini.
  const mb = n => `${(n / 1e6).toFixed(1).replace('.', ',')} MB`;
  const sourceOf = i => {
    const c = job.chunks[i];
    return c.mode === 'slice' ? sliceParts(audio, c.parts || [[c.startByte, c.endByte]]) : audio;
  };
  const lightCache = new Map();
  const lightOk = settings.lightAudio !== false && await canMakeLight();
  let lightForGemini = lightOk && !store.device.get('lightRejected', false);
  const lightFor = async i => {
    if (!lightOk || job.chunks[i].mode === 'range') return null;
    if (lightCache.has(i)) return lightCache.get(i);
    const src = sourceOf(i);
    const t0 = Date.now();
    const out = await makeLight(src, { signal, onProgress: p => progress({ step: 'convert', chunk: i, total: job.chunks.length, progress: p }) });
    await log(out
      ? `Blocco ${i + 1}: audio leggero ${mb(src.size)} → ${mb(out.size)} in ${Math.round((Date.now() - t0) / 1000)} s`
      : `Blocco ${i + 1}: conversione in audio leggero non riuscita, uso l'audio originale`);
    lightCache.set(i, out);
    return out;
  };

  // ---- Audio da inviare per un blocco, nella forma richiesta dalla strategia
  const wavCache = new Map();
  const audioFor = async (i, step, k = keys[0]) => {
    const chunk = job.chunks[i];
    const { format, transport } = step;
    let blob, mime;
    if (chunk.mode === 'slice') {
      blob = sliceParts(audio, chunk.parts || [[chunk.startByte, chunk.endByte]]);
      mime = 'audio/aac';
    } else {
      if (format === 'wav' && chunk.mode === 'range') {
        throw new ApiError('Questo formato audio, oltre i 55 minuti, non è compatibile con la variante richiesta da Google. Converti il file in .aac o .mp3 e riprova.', 400);
      }
      blob = audio;
      mime = job.mime;
    }
    let kind = format;
    if (format === 'wav') {
      if (!wavCache.has(i)) wavCache.set(i, await toWav16k(blob));
      blob = wavCache.get(i);
      mime = 'audio/wav';
    } else if (lightForGemini && chunk.mode !== 'range') {
      // Audio leggero già caricato su Google (anche da un'esecuzione precedente, es. dopo che
      // il telefono ha chiuso l'app): si riusa senza riconvertire.
      const h = chunk.mode === 'slice' ? chunk : job;
      const up = transport !== 'inline' && h.grefs?.[quota.scoped('ogg', k.tag)];
      if (up?.uri && Date.now() - (up.at || 0) < GEMINI_FILE_TTL) return { uri: up.uri, mimeType: 'audio/ogg' };
      const light = await lightFor(i);
      if (light) { blob = light; mime = 'audio/ogg'; kind = 'ogg'; }
    }
    if (transport === 'inline') {
      if (blob.size > INLINE_MAX_BYTES) throw new ApiError('Blocco troppo grande per l\'invio diretto: va ripianificato.', 413);
      return { data: await blobToBase64(blob), mimeType: mime };
    }
    // Caricamento con la Files API, riusato finché il file non scade (un file per chiave:
    // un file caricato con una chiave non è visibile dal progetto dell'altra)
    const key = quota.scoped(kind, k.tag);
    const holder = chunk.mode === 'slice' ? chunk : job;
    const cached = holder.grefs?.[key];
    if (cached?.uri && Date.now() - (cached.at || 0) < GEMINI_FILE_TTL) return { uri: cached.uri, mimeType: mime };
    const tUp = Date.now();
    const f = await k.gemini.upload(blob, mime, chunk.mode === 'slice' ? `${job.title} - parte ${i + 1}` : job.title,
      p => progress({ step: 'upload', chunk: i, total: job.chunks.length, progress: p }));
    await log(`Blocco ${i + 1}: audio inviato a Gemini (${mb(blob.size)}) in ${fmtDur(Date.now() - tUp)}`);
    const refData = { name: f.name, uri: f.uri, at: Date.now() };
    job = await patch(j => {
      const h = chunk.mode === 'slice' ? j.chunks[i] : j;
      h.grefs = { ...(h.grefs || {}), [key]: refData };
    });
    return { uri: f.uri, mimeType: mime }; // tipo canonico, non quello restituito dal server
  };

  // ---- Dispensa del corso (facoltativa): le pagine del capitolo scelto, caricate su Google una volta
  // per chiave e riusate per tutti i blocchi finché il file non scade.
  let docBlob = null;   // pagine del capitolo, una volta trovate
  let docOff = false;   // tolta dal corso o rifiutata da Google: si continua senza
  const docUploaded = () => Object.entries(job.grefs || {}).some(([k, g]) => quota.baseModel(k) === 'pdf' && Date.now() - (g.at || 0) < GEMINI_FILE_TTL);
  /**
   * Prima della revisione le pagine della dispensa devono esserci. Se il PDF non è su questo
   * dispositivo né su Drive, la lezione va "in attesa della dispensa" invece di essere rivista senza.
   */
  const needDoc = async (force = false) => {
    if (!job.dispensa || docOff || docBlob || (!force && docUploaded())) return;
    let got;
    try { got = await ctx.getDispensa?.(job); } catch (e) { got = null; await log(`Dispensa non leggibile (${e.message})`); }
    if (got === false) { docOff = true; await log('La dispensa è stata tolta dal corso: rivedo senza'); return; }
    if (got) { docBlob = got; return; }
    await log('Dispensa non disponibile su questo dispositivo né su Drive: la lezione aspetta la dispensa');
    const err = new BusyError('In attesa della dispensa: il PDF non è su questo dispositivo né su Drive.', Date.now() + 15 * 60_000);
    err.waitDoc = true;
    throw err;
  };
  const docFor = async k => {
    const pick = job.dispensa;
    if (!pick || docOff) return null;
    const key = quota.scoped('pdf', k.tag);
    const cached = job.grefs?.[key];
    if (cached?.uri && Date.now() - (cached.at || 0) < GEMINI_FILE_TTL) return { uri: cached.uri, mimeType: 'application/pdf' };
    if (!docBlob) await needDoc(true); // serve il file per caricarlo con quest'altra chiave
    if (!docBlob) return null;
    const t0 = Date.now();
    const f = await k.gemini.upload(docBlob, 'application/pdf', `${job.course} - dispensa pp. ${pick.from}-${pick.to}`);
    await log(`Dispensa pp. ${pick.from}–${pick.to} (${mb(docBlob.size)}) inviata a Gemini in ${fmtDur(Date.now() - t0)}`);
    job = await patch(j => { j.grefs = { ...(j.grefs || {}), [key]: { name: f.name, uri: f.uri, at: Date.now() } }; });
    return { uri: f.uri, mimeType: 'application/pdf' };
  };

  /**
   * Richiesta a Gemini con l'audio leggero: se Google rifiuta la forma della richiesta, si riprova
   * con l'audio originale; se così funziona, il rifiuto era dell'audio leggero e non lo si usa più per Gemini.
   */
  const withLightFallback = async fn => {
    try {
      return await fn();
    } catch (e) {
      if (!(lightForGemini && isRequestShapeError(e))) throw e;
      lightForGemini = false;
      const r = await fn();
      store.device.set('lightRejected', true);
      await log('Gemini non accetta l\'audio leggero: d\'ora in poi gli invio l\'audio originale');
      return r;
    }
  };

  // ---- Groq (facoltativo): trascrizione letterale con Whisper large-v3
  const groq = (settings.groqKey || '').trim() ? new Groq(settings.groqKey, { signal, log }) : null;
  let groqOff = null; // motivo per cui Groq non si usa più in questa esecuzione
  const GROQ_TYPES = /ogg|opus|wav|mpeg|mp3|mp4|m4a|webm|flac/;
  const viaGroq = async (i, secs, info) => {
    let blob = await lightFor(i);
    if (!blob) {
      const src = sourceOf(i);
      const type = src.type || job.mime || '';
      if (src.size > GROQ_MAX_BYTES || !GROQ_TYPES.test(type) || job.chunks[i].mode === 'slice') {
        groqOff = 'per Groq l\'audio va convertito, e questo browser non ci riesce (servono Chrome, Edge o Firefox recenti)';
        await log(`Groq: ${groqOff}. Trascrivo con Gemini.`);
        return null;
      }
      blob = src;
    }
    for (let attempt = 0; ; attempt++) {
      progress({ step: 'transcribe', ...info, model: 'Whisper (Groq)' });
      try {
        const r = await groq.transcribe({ blob, language: whisperLanguage(lang), prompt: whisperPrompt(vocabulary, lang) });
        recordGroq(secs);
        const segments = Array.isArray(r.segments) ? r.segments : [{ start: 0, end: secs, text: r.text || '' }];
        const { raw, dropped, droppedItems } = rawFromSegments(segments);
        if (dropped) {
          // Elenco completo nel registro, per poter controllare che il filtro non abbia tolto parlato vero
          const t0 = job.chunks[i].start;
          const list = droppedItems.map(d => `[${fmtTime(t0 + d.start, (job.duration || 0) >= 3600)}] «${d.text.slice(0, 60)}» (${d.why})`).join('; ');
          await log(`Blocco ${i + 1}: scartati ${dropped} pezzi che Whisper aveva probabilmente inventato nei silenzi: ${list}`);
        }
        return { raw, engine: `${GROQ_MODEL} (Groq)` };
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        if (e.status === 429 && Number.isFinite(e.retryMs) && e.retryMs <= MAX_INLINE_WAIT && attempt < 2) {
          await log(`Groq: limite al minuto, riprovo tra ${Math.ceil(e.retryMs / 1000)} s`);
          await waitFor(e.retryMs + 1000, info);
          continue;
        }
        if ((e.status === 0 || e.status >= 500) && attempt < 1) { await sleep(5000, signal); continue; }
        // Chiave rifiutata, quota finita o servizio irraggiungibile: per il resto della lezione si usa Gemini.
        if ([0, 401, 403, 429].includes(e.status)) groqOff = explainGroq(e);
        await log(`Blocco ${i + 1}: ${explainGroq(e)} Trascrivo con Gemini.`);
        return null;
      }
    }
  };

  // ---- Dosatore: sceglie il modello, rispetta le quote, ricorda chi è esaurito o sovraccarico
  // Nuova revisione di tutto il testo chiesta a mano: eventualmente solo con i modelli migliori, entro un tempo massimo.
  const redo = job.redo || null;
  const strongOnly = redo?.mode === 'strong';
  const pool = strongOnly ? STRONG_MODELS : FALLBACK_MODELS;
  const chain = [...(pool.includes(settings.reviseModel) || !strongOnly ? [settings.reviseModel] : []), ...pool.filter(m => m !== settings.reviseModel)];
  if (redo) await log(`Nuova revisione di tutto il testo ${strongOnly ? 'solo con gemini-3.8-flash e 3.7-flash (al massimo 30 minuti di attesa)' : 'con i modelli migliori disponibili'}`);
  const pastDeadline = t => strongOnly && redo.until && t > redo.until;
  const missing = new Set(); // modello@chiave che non esistono per quella chiave (404)
  // reason: 'overload' (Google sovraccarico) o 'quota' (limiti gratuiti), per il messaggio all'utente
  const waitFor = async (ms, info, reason = 'quota') => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      progress({ ...info, step: 'quota', until, reason });
      await sleep(Math.min(5000, until - Date.now()), signal);
    }
  };
  /**
   * candidates: [{ model, kind: 'transcribe' | 'generate' }], in ordine di preferenza.
   * call(candidate) esegue la richiesta. Ritorna { text, model }.
   */
  const runStep = async ({ label, candidates, tokens, call, info }) => {
    const minuteHits = new Map();
    // Ogni modello si prova prima con la chiave principale, poi con quella di riserva:
    // così si cambia chiave prima di ripiegare su un modello peggiore.
    const pairs = candidates.flatMap(c => keys.map(k => ({ ...c, key: k, qid: quota.scoped(c.model, k.tag) })));
    const who = c => (keys.length > 1 ? `${c.model} (${c.key.name})` : c.model);
    for (;;) {
      if (signal?.aborted) throw new DOMException('Interrotto', 'AbortError');
      let alive = pairs.filter(c => !deadKeys.has(c.key.tag) && !missing.has(c.qid) && (minuteHits.get(c.qid) || 0) < 2);
      if (!alive.length && strongOnly && pairs.some(c => !missing.has(c.qid) && !deadKeys.has(c.key.tag))) {
        // In modalità "solo i migliori" i limiti al minuto non fanno arrendere: si aspetta e si riprova.
        if (pastDeadline(Date.now() + 60_000)) throw new RedoExpired();
        minuteHits.clear();
        await log(`${label}: 3.8 e 3.7 al limite al minuto, riprovo tra 60 s`);
        await waitFor(60_000, info);
        continue;
      }
      if (!alive.length) throw new ApiError(`${label}: nessun modello utilizzabile.`, 503);
      const ready = alive.filter(c => keyUp(c.key) && quota.usable(c.qid));
      if (!ready.length) {
        const at = Math.min(...alive.map(c => Math.max(quota.availableAt(c.qid), offlineUntil.get(c.key.tag) || 0)));
        const wait = at - Date.now();
        if (pastDeadline(at)) throw new RedoExpired();
        // Il primo modello a tornare libero dice perché si aspetta
        const first = alive.reduce((a, c) => (quota.availableAt(c.qid) < quota.availableAt(a.qid) ? c : a));
        const overload = quota.pauseReason(first.qid) === 'overload';
        if (wait <= MAX_INLINE_WAIT) {
          await log(`${label}: ${overload ? 'Google sovraccarico su tutti i modelli' : 'tutti i modelli in pausa'}, riprovo tra ${fmtDur(wait)}`);
          await waitFor(wait, info, overload ? 'overload' : 'quota');
          continue;
        }
        // "Quota finita" se tutti i modelli/chiavi in fila hanno esaurito la quota giornaliera, non solo una pausa
        const daily = alive.every(c => quota.isExhausted(c.qid));
        throw new BusyError(daily
          ? 'Quota gratuita giornaliera esaurita su tutti i modelli disponibili.'
          : 'Google è sovraccarico su tutti i modelli disponibili.', at, daily);
      }
      let pick = ready[0];
      let wait = quota.waitBefore(pick.qid, tokens);
      if (wait > SWITCH_IF_WAIT) {
        for (const c of ready.slice(1)) {
          const w = quota.waitBefore(c.qid, tokens);
          if (w < wait) { pick = c; wait = w; }
          if (w === 0) break;
        }
      }
      if (wait > 0) {
        await log(`${label}: attendo ${Math.ceil(wait / 1000)} s per restare nel limite al minuto di ${who(pick)}`);
        await waitFor(wait, info);
      }
      try {
        const tCall = Date.now();
        const text = await call(pick);
        const ms = Date.now() - tCall;
        quota.record(pick.qid, tokens);
        offlineUntil.delete(pick.key.tag);
        gemini = pick.key.gemini;
        if (pick.key.tag !== lastKeyTag) {
          lastKeyTag = pick.key.tag;
          await log(`${label}: ora uso la ${pick.key.name}`);
        }
        return { text, model: pick.model, ms };
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        const others = liveKeys().filter(k => k !== pick.key);
        // Chiave rifiutata (non valida, revocata, progetto disattivato): si passa all'altra.
        if (isKeyError(e) && others.length) {
          deadKeys.add(pick.key.tag);
          await log(`${label}: Google rifiuta la ${pick.key.name} (${e.message}), passo alla ${others[0].name}`);
          continue;
        }
        // Chiave che non risponde (errore di rete dopo i tentativi): si prova l'altra,
        // ma solo se il dispositivo è online: senza rete cambiare chiave non serve.
        const deviceOffline = globalThis.navigator?.onLine === false;
        if (e instanceof ApiError && e.status === 0 && !deviceOffline && others.some(keyUp)) {
          offlineUntil.set(pick.key.tag, Date.now() + KEY_OFFLINE_PAUSE);
          await log(`${label}: la ${pick.key.name} non risponde, passo alla ${others.find(keyUp).name}`);
          continue;
        }
        const c = quota.onError(pick.qid, e);
        const next = () => (others.some(keyUp) && pick.key.tag === '' ? `; provo ${pick.model} con la chiave di riserva` : '');
        if (c.kind === 'daily') {
          const at = new Date(quota.availableAt(pick.qid)).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
          await log(`${label}: ${who(pick)} ha finito la quota gratuita (torna disponibile alle ${at})${next()}`);
          continue;
        }
        if (c.kind === 'minute') {
          minuteHits.set(pick.qid, (minuteHits.get(pick.qid) || 0) + 1);
          await log(`${label}: ${who(pick)} al limite al minuto (libero tra ${Math.ceil(c.waitMs / 1000)} s)${next()}`);
          continue;
        }
        if (c.kind === 'overload') {
          // Il sovraccarico è del modello, sui server di Google, non della chiave: lo si salta per tutte.
          for (const k of keys) if (k !== pick.key) quota.onError(quota.scoped(pick.model, k.tag), e);
          await log(`${label}: ${pick.model} sovraccarico${e.tookMs >= 5000 ? ` (risposto dopo ${fmtDur(e.tookMs)})` : ''}, lo riprovo tra ${fmtDur(c.waitMs)}`);
          continue;
        }
        if (e instanceof ApiError && [403, 404].includes(e.status) && pick.model !== candidates[0].model) {
          missing.add(pick.qid);
          continue;
        }
        if (e instanceof ApiError && [403, 404].includes(e.status) && pick.kind === 'transcribe') {
          await log(`Modello di trascrizione non disponibile (${e.message}); uso i modelli generali`);
          for (const k of keys) missing.add(quota.scoped(pick.model, k.tag));
          strategy = { ...strategy, transcribe: { ...strategy.transcribe, use: false } };
          saveStrategy(strategy);
          continue;
        }
        throw e;
      }
    }
  };

  // ---- Autodiagnosi (una volta per esecuzione)
  let diagnosed = false;
  const runDiagnosis = async cause => {
    diagnosed = true;
    await log(`Google ha rifiutato la richiesta: ${cause.message}${cause.detail ? ` (${cause.detail})` : ''}. Avvio l'autodiagnosi.`);
    progress({ step: 'diagnose' });
    const clients = [...liveKeys().filter(keyUp), ...liveKeys().filter(k => !keyUp(k))].map(k => k.gemini);
    const { strategy: found, results, quotaBlocked } = await diagnose(clients.length ? clients : [keys[0].gemini], {
      audio: job.chunks[0]?.mode === 'slice' ? audio : null, settings, vocabulary, current: strategy,
      onTransient: (g, model, e) => quota.onError(quota.scoped(model, keys.find(k => k.gemini === g)?.tag), e),
      onStep: label => progress({ step: 'diagnose', label }),
    });
    for (const r of results) await log(`Diagnosi: ${r.ok ? 'OK' : r.skipped ? '??' : 'NO'}, ${r.label}${r.ok ? '' : `: ${r.error}`}`);
    if (!found && quotaBlocked) {
      // Non è un rifiuto: la quota è finita durante la diagnosi. La lezione aspetta e riprova.
      diagnosed = false;
      const at = Math.min(...keys.map(k => quota.availableAt(quota.scoped(settings.reviseModel, k.tag))));
      throw new BusyError('Quota esaurita durante l\'autodiagnosi: riprovo più tardi.', Math.max(at, Date.now() + 60_000), true);
    }
    if (!found) {
      const first = results.find(r => !r.ok);
      throw new ApiError(`Nessuna variante della richiesta è stata accettata da Google. Primo errore: ${first?.error || cause.message}`, 400);
    }
    strategy = found;
    saveStrategy(found);
    await log(`Variante scelta: ${describeStrategy(found)}`);
    // Se ora servono blocchi più piccoli e nulla è ancora trascritto, si ripianifica.
    const limit = maxChunkSec(strategy, audio.size / (job.duration || 1));
    const tooBig = limit && job.chunks.some(c => c.end - c.start > limit);
    if (tooBig) {
      if (job.chunks.some(c => typeof c.raw === 'string')) {
        throw new ApiError('La variante che funziona richiede blocchi più corti, ma parte della lezione è già trascritta. Elimina la lezione e ricaricala.', 400);
      }
      job = await patch(j => { j.chunks = []; });
      await plan();
    }
  };

  // ---- 2. Trascrizione grezza di TUTTI i blocchi, poi 3. revisione blocco per blocco.
  // Groq è veloce e quasi mai sovraccarico: così l'intera lezione grezza è pronta in pochi minuti,
  // anche quando Gemini (revisione) fa aspettare.

  /** Trascrizione letterale del blocco i (Whisper su Groq, o Gemini se Groq non c'è o non va). */
  const transcribeChunk = async i => {
    const chunk = job.chunks[i];
    const total = job.chunks.length;
    const secs = chunk.end - chunk.start;
    const info = { chunk: i, total };
    const range = chunk.mode === 'range' ? [chunk.start, chunk.end] : null;
    // Senza Groq la trascrizione grezza la fanno gli stessi modelli della revisione.
    // (gemini-3.5-transcribe non si usa più: nel piano gratuito accetta 10.000 token al minuto,
    // mentre un blocco di 45 minuti ne vale circa 86.000, quindi verrebbe sempre rifiutato.)
    const candidates = chain.map(model => ({ model, kind: 'generate' }));
    progress({ step: 'transcribe', ...info });
    let raw, engine;
    if (groq && !groqOff && chunk.mode !== 'range') {
      const r = await viaGroq(i, secs, info);
      if (r) ({ raw, engine } = r);
    }
    if (raw === undefined) {
      ({ text: raw, model: engine } = await runStep({
        label: 'Trascrizione', candidates, tokens: quota.estimateTokens(secs), info,
        call: async c => {
          progress({ step: 'transcribe', ...info, model: c.model, reserve: c.key.tag !== '' });
          if (c.kind === 'transcribe') {
            return withLightFallback(async () => c.key.gemini.transcribe({ model: c.model, audio: await audioFor(i, strategy.transcribe, c.key), language: lang.codes, vocabulary: strategy.transcribe.vocab ? vocabulary : [], maxOutputTokens: 32768, overloadRetries: 0 }));
          }
          return withLightFallback(async () => c.key.gemini.generate({ model: c.model, audio: await audioFor(i, strategy.revise, c.key), endpoint: strategy.revise.endpoint, label: 'Trascrizione', config: GEN_CONFIG, overloadRetries: 0,
            prompt: transcriptionPrompt({ course: job.course, glossary: glossaryText, range, lang }) }));
        },
      }));
      raw = stripFences(raw);
      // Risposta interrotta prima della fine dell'audio: si chiede il seguito.
      for (let k = 0; gemini.last?.truncated && raw && k < 4; k++) {
        await log(`Blocco ${i + 1}: trascrizione interrotta dopo ${countWords(raw)} parole, chiedo il seguito`);
        const tail = raw.replace(/\s+/g, ' ').slice(-300);
        const { text: more } = await runStep({
          label: 'Trascrizione', candidates: chain.map(model => ({ model, kind: 'generate' })), tokens: quota.estimateTokens(secs), info,
          call: async c => withLightFallback(async () => c.key.gemini.generate({ model: c.model, audio: await audioFor(i, strategy.revise, c.key), endpoint: strategy.revise.endpoint,
            label: 'Trascrizione', config: GEN_CONFIG, overloadRetries: 0, prompt: continuationPrompt({ course: job.course, glossary: glossaryText, tail, lang }) })),
        });
        if (!stripFences(more)) break;
        raw = `${raw}\n\n${stripFences(more)}`;
      }
    }
    const words = countWords(raw);
    await log(`Blocco ${i + 1}: trascritte ${words} parole in ${fmtTime(secs)} (${Math.round(words / Math.max(0.1, secs / 60))} al minuto) con ${engine}${lastKeyTag && !/Groq/.test(engine) ? ' (chiave di riserva)' : ''}`);
    if (!raw) await log(`Blocco ${i + 1}: nessun parlato riconosciuto`);
    job = await patch(j => { Object.assign(j.chunks[i], { raw, engine }); });
  };

  /** Revisione del blocco i (o, senza revisione, i paragrafi dalla grezza). */
  const reviseChunk = async i => {
    const chunk = job.chunks[i];
    const total = job.chunks.length;
    if ((settings.revise || redo) && chunk.raw) {
      const info = { chunk: i, total };
      const withAudio = !!settings.relisten;
      progress({ step: 'revise', ...info });
      const promptFor = withDoc => revisionPrompt({
        raw: chunk.raw, course: job.course, glossary: glossaryText, index: i, total, lang,
        start: chunk.start, end: chunk.end, prevTail: i > 0 ? tailOf(job.chunks[i - 1]) : '',
        withAudio, range: chunk.mode === 'range' ? [chunk.start, chunk.end] : null,
        dispensa: withDoc ? job.dispensa : null,
      });
      await needDoc();
      const docTokens = job.dispensa ? (job.dispensa.to - job.dispensa.from + 1) * 258 : 0;
      const { text, model, ms: revMs } = await runStep({
        label: 'Revisione', candidates: chain.map(m => ({ model: m, kind: 'generate' })),
        tokens: quota.estimateTokens(withAudio ? chunk.end - chunk.start : 0, promptFor(false).length) + docTokens, info,
        call: async c => {
          progress({ step: 'revise', ...info, model: c.model, reserve: c.key.tag !== '' });
          const ask = async document => c.key.gemini.generate({ model: c.model, prompt: promptFor(!!document), endpoint: strategy.revise.endpoint, label: 'Revisione', config: GEN_CONFIG, overloadRetries: 0,
            document, audio: withAudio ? await audioFor(i, strategy.revise, c.key) : null });
          return withLightFallback(async () => {
            const document = await docFor(c.key);
            try {
              return await ask(document);
            } catch (e) {
              // Google rifiuta la richiesta con la dispensa: si rivede senza, invece di fermarsi.
              if (!document || !isRequestShapeError(e)) throw e;
              docOff = true;
              await log(`Revisione: Google non accetta la dispensa (${e.message}), rivedo senza`);
              return ask(null);
            }
          });
        },
      });
      const revised = stripFences(text, { timed: true });
      if (!revised) throw new ApiError('La revisione è tornata vuota.', 500);
      const truncated = !!gemini.last?.truncated;
      const paragraphs = paragraphsFromChunk(revised, chunk.start, chunk.end);
      const check = completenessCheck(chunk.raw, revised);
      const warns = [];
      if (truncated) warns.push('La revisione si è interrotta prima della fine del blocco: la parte finale è solo nella versione grezza.');
      else if (check.warn) warns.push(check.warn);
      warns.push(...coverageWarnings(paragraphs, chunk.start, chunk.end, job.duration, chunk.raw));
      if (job.dispensa && !docOff) warns.push(...addedTextWarnings(paragraphs, chunk.raw, job.duration));
      const warn = warns.join(' ') || null;
      if (warn) await log(`Blocco ${i + 1}: ${warn}`);
      await log(`Blocco ${i + 1}: rivisto con ${model}${lastKeyTag ? ' (chiave di riserva)' : ''} in ${fmtDur(revMs)}`);
      job = await patch(j => { Object.assign(j.chunks[i], { revised, paragraphs, ratio: check.ratio, warn, reviseEngine: model }); });
    } else {
      job = await patch(j => { const c = j.chunks[i]; c.paragraphs = paragraphsFromRaw(c.raw || '', c.start); });
    }
  };

  /** Fine del blocco: file temporanei su Google e copie dell'audio in memoria non servono più. */
  const closeChunk = async i => {
    if (job.chunks[i].mode === 'slice' && job.chunks[i].grefs) {
      for (const [k, g] of Object.entries(job.chunks[i].grefs)) await dropRef(k, g);
      job = await patch(j => { delete j.chunks[i].grefs; delete j.chunks[i].gfile; });
    }
    wavCache.delete(i);
    lightCache.delete(i);
    ctx.onChunkDone?.(job, i);
  };

  const stillToDo = i => !(job.chunks[i].paragraphs && (job.chunks[i].revised || !settings.revise || !job.chunks[i].raw));
  for (;;) {
    try {
      for (let i = 0; i < job.chunks.length; i++) {
        if (signal?.aborted) throw new DOMException('Interrotto', 'AbortError');
        if (typeof job.chunks[i].raw === 'string' || !stillToDo(i)) continue;
        await patch(j => { j.heartbeat = Date.now(); });
        await transcribeChunk(i);
        ctx.onChunkDone?.(job, i); // la grezza si vede subito
      }
      for (let i = 0; i < job.chunks.length; i++) {
        if (signal?.aborted) throw new DOMException('Interrotto', 'AbortError');
        if (!stillToDo(i)) continue;
        await patch(j => { j.heartbeat = Date.now(); });
        await reviseChunk(i);
        await closeChunk(i);
      }
      break;
    } catch (e) {
      // Richiesta rifiutata per la sua forma (formato, dimensione): autodiagnosi e si riparte
      // dai blocchi non ancora completati, con la variante che funziona.
      if (!diagnosed && (isRequestShapeError(e) || e.status === 413)) { await runDiagnosis(e); continue; }
      throw e;
    }
  }

  for (const [k, g] of Object.entries(job.grefs || {})) await dropRef(k, g);
  job = await patch(j => {
    j.status = 'done'; j.finishedAt = Date.now(); j.error = null; delete j.grefs; delete j.gfile; delete j.runner;
    if (j.redo) j.notice = 'Nuova revisione di tutto il testo completata. La versione di prima si può ripristinare da Dettagli.';
    delete j.redo;
  });
  progress({ step: 'done' });
  return job;
}
