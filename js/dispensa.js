// Dispensa del corso (un PDF per corso): capitoli letti dai segnalibri del PDF e ritaglio delle
// pagine del capitolo da mandare a Gemini insieme alla revisione.
//
// Per leggere e ritagliare il PDF serve la libreria pdf-lib (circa 0,5 MB), che si scarica solo la
// prima volta che si usa una dispensa: chi non la usa non la scarica mai.
//
// Dove sta il PDF:
//  - le informazioni (nome, capitoli, pagine, id su Drive) stanno nelle impostazioni del corso, che si
//    sincronizzano: il menù dei capitoli funziona su ogni dispositivo;
//  - il file sta in questo dispositivo (archivio locale) e, se Drive è collegato, nella cartella del
//    corso su Drive: un dispositivo che non ce l'ha lo scarica la prima volta che serve.

import * as store from './store.js';

const PDFLIB_URL = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js';
const kvKey = course => `dispensa:${course}`;

let libReady = null;
/** Carica pdf-lib una volta sola (window.PDFLib). */
export function loadPdfLib() {
  if (globalThis.PDFLib) return Promise.resolve(globalThis.PDFLib);
  if (!libReady) {
    libReady = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = PDFLIB_URL;
      s.onload = () => (globalThis.PDFLib ? resolve(globalThis.PDFLib) : reject(new Error('pdf-lib non caricata')));
      s.onerror = () => reject(new Error('Non riesco a scaricare il lettore di PDF (serve la connessione la prima volta).'));
      document.head.appendChild(s);
    }).catch(e => { libReady = null; throw e; });
  }
  return libReady;
}

// ---------------------------------------------------------------- Capitoli dai segnalibri

const text = v => (v && typeof v.decodeText === 'function' ? v.decodeText() : String(v ?? ''));

/** Cerca una destinazione con nome nell'albero dei nomi del PDF (/Names /Dests). */
function inNameTree(lib, node, name, depth = 0) {
  if (!node || depth > 20) return null;
  const { PDFName, PDFArray, PDFDict } = lib;
  const names = node.lookupMaybe(PDFName.of('Names'), PDFArray);
  if (names) {
    for (let i = 0; i + 1 < names.size(); i += 2) if (text(names.lookup(i)) === name) return names.lookup(i + 1);
  }
  const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray);
  if (kids) {
    for (let i = 0; i < kids.size(); i++) {
      const kid = kids.lookup(i, PDFDict);
      const limits = kid.lookupMaybe(PDFName.of('Limits'), PDFArray);
      if (limits && (name < text(limits.lookup(0)) || name > text(limits.lookup(1)))) continue;
      const found = inNameTree(lib, kid, name, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** Numero di pagina (da 1) a cui punta un segnalibro, o null. */
function bookmarkPage(lib, doc, item, pageOf) {
  const { PDFName, PDFArray, PDFDict, PDFRef } = lib;
  let dest = item.lookup(PDFName.of('Dest'));
  if (!dest) {
    const action = item.lookupMaybe(PDFName.of('A'), PDFDict);
    dest = action?.lookup(PDFName.of('D'));
  }
  // Destinazione con nome (così la scrive LaTeX con hyperref): si risolve con il catalogo.
  if (dest && !(dest instanceof PDFArray)) {
    const name = dest instanceof PDFName ? dest.decodeText?.() ?? dest.asString().slice(1) : text(dest);
    const tree = doc.catalog.lookupMaybe(PDFName.of('Names'), PDFDict)?.lookupMaybe(PDFName.of('Dests'), PDFDict);
    const old = doc.catalog.lookupMaybe(PDFName.of('Dests'), PDFDict);
    dest = inNameTree(lib, tree, name) || old?.lookup(PDFName.of(name));
    if (dest instanceof PDFDict) dest = dest.lookup(PDFName.of('D'));
  }
  if (!(dest instanceof PDFArray)) return null;
  const ref = dest.get(0);
  return ref instanceof PDFRef ? pageOf.get(ref.toString()) ?? null : null;
}

/**
 * Capitoli (segnalibri di primo livello) con le loro pagine.
 * @returns {Promise<{pages: number, chapters: {n: number, title: string, from: number, to: number}[]}>}
 */
export async function readChapters(bytes, lib) {
  const { PDFDocument, PDFName, PDFDict } = lib;
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const pages = doc.getPageCount();
  const pageOf = new Map(doc.getPages().map((p, i) => [p.ref.toString(), i + 1]));
  const marks = [];
  let item = doc.catalog.lookupMaybe(PDFName.of('Outlines'), PDFDict)?.lookupMaybe(PDFName.of('First'), PDFDict);
  for (let guard = 0; item && guard < 500; guard++) {
    const from = bookmarkPage(lib, doc, item, pageOf);
    // Titolo pulito: via le note a piè di pagina incollate ("…prossimitàTratto da Leskovec14.")
    const title = text(item.lookup(PDFName.of('Title'))).replace(/Tratto da .*$/, '').replace(/\s+/g, ' ').trim();
    if (from && title) marks.push({ title, from });
    item = item.lookupMaybe(PDFName.of('Next'), PDFDict);
  }
  marks.sort((a, b) => a.from - b.from);
  const chapters = marks.map((m, k) => ({ n: k + 1, title: m.title, from: m.from, to: (marks[k + 1]?.from ?? pages + 1) - 1 }))
    .map(c => ({ ...c, to: Math.max(c.from, c.to) }));
  return { pages, chapters };
}

/** Nuovo PDF con le sole pagine da `from` a `to` (comprese, numerate da 1). */
export async function extractPages(bytes, from, to, lib) {
  const { PDFDocument } = lib;
  const src = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const last = Math.min(to, src.getPageCount());
  const out = await PDFDocument.create();
  const idx = Array.from({ length: last - from + 1 }, (_, k) => from - 1 + k);
  for (const p of await out.copyPages(src, idx)) out.addPage(p);
  return new Blob([await out.save()], { type: 'application/pdf' });
}

// ---------------------------------------------------------------- Capitolo scelto per una lezione

/**
 * Pagine da mandare per il capitolo n: il capitolo e il successivo (una lezione può finire un
 * capitolo e iniziare quello dopo).
 */
export function chapterPick(info, n) {
  const chs = info?.chapters || [];
  const c = chs.find(x => x.n === n);
  if (!c) return null;
  const next = chs.find(x => x.n === n + 1);
  return { n: c.n, title: c.title, from: c.from, to: (next || c).to, chapterTo: c.to, nextTitle: next?.title || null };
}

export const chapterLabel = c => `${c.n}. ${c.title} (pp. ${c.from}–${c.to})`;

// ---------------------------------------------------------------- File: dispositivo e Drive

export const getLocal = course => store.kv.get(kvKey(course));
export const putLocal = (course, blob) => store.kv.set(kvKey(course), blob);
export const dropLocal = course => store.kv.del(kvKey(course));
export async function renameLocal(oldName, newName) {
  const b = await getLocal(oldName);
  if (b) { await putLocal(newName, b); await dropLocal(oldName); }
}

/**
 * Copia su Drive le dispense che sono su questo dispositivo ma non ancora su Drive (per esempio
 * caricate quando Drive non era collegato): così gli altri dispositivi le trovano.
 * onUploaded(corso, idDrive) salva l'id nelle impostazioni del corso.
 */
let uploading = null;
export function uploadMissing(courses, drive, onUploaded) {
  if (uploading || !drive?.connected) return uploading || Promise.resolve();
  uploading = (async () => {
    for (const c of courses || []) {
      if (!c.dispensa || c.dispensa.driveId) continue;
      const blob = await getLocal(c.name);
      if (!blob) continue;
      const parentId = await drive.courseFolder(c.name);
      const f = await drive.uploadLarge(blob, { name: c.dispensa.name, mimeType: 'application/pdf', parentId });
      await onUploaded(c.name, f.id);
    }
  })().finally(() => { uploading = null; });
  return uploading;
}

/** Il PDF del corso: da questo dispositivo, altrimenti da Drive (e lo si tiene). */
export async function pdfOf(course, info, drive) {
  const local = await getLocal(course);
  if (local) return local;
  if (!info?.driveId || !drive?.connected) return null;
  const blob = await drive.getBlob(info.driveId, info.size);
  await putLocal(course, blob);
  return blob;
}

/**
 * Pagine del capitolo scelto per la lezione, pronte da inviare.
 * @returns {Promise<Blob|null>} null se il PDF non è disponibile su questo dispositivo né su Drive
 */
export async function pagesFor(course, info, pick, drive) {
  const pdf = await pdfOf(course, info, drive);
  if (!pdf) return null;
  const lib = await loadPdfLib();
  return extractPages(new Uint8Array(await pdf.arrayBuffer()), pick.from, pick.to, lib);
}
