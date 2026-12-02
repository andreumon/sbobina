// Sbobina: interfaccia. Collega elenco, nuova trascrizione, lezione, lettore, impostazioni.
import * as store from './store.js';
import * as db from './db.js';
import { DRIVE_CLIENT_ID } from './config.js';
import { Drive, DriveAuthError } from './drive.js';
import { Sync } from './sync.js';
import { Player } from './player.js';
import { processJob, BusyError } from './pipeline.js';
import { Gemini, explainError } from './gemini.js';
import { guessMime, cleanForPlayback } from './aac.js';
import { diagnose, describeStrategy, saveStrategy, resetStrategy, loadStrategy } from './strategy.js';
import {
  fmtTime, lectureParagraphs, toMarkdown, safeFileName, countUncertain, toEditable, parseEditable, parseTime,
  marksIn, resolveMark, dateFromName, splitParagraphs, richSegments, tableCells,
} from './text.js';
import * as dispensa from './dispensa.js';
import { mp4ToAdts } from './mp4.js';
import { LANGS } from './prompts.js';
import * as quota from './quota.js';
import { Groq, explainGroq, groqUsage, GROQ_DAILY_SEC } from './groq.js';
import { canMakeLight } from './light.js';
import { makeIndex, rereviewParagraph, wordDiff, searchLectures, foldChar, fold, makeQuery, matchText } from './assist.js';

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const isWide = () => matchMedia('(min-width: 960px)').matches;
const canPickFolder = 'showDirectoryPicker' in window;

let settings = store.loadSettings();
const drive = new Drive(DRIVE_CLIENT_ID || store.device.get('clientId', ''));
const sync = new Sync(drive);
const player = new Player($('player'));

const state = {
  view: 'home',
  jobId: null,
  tab: 'revised',
  editing: false,
  pending: [],             // file in attesa di "Trascrivi" [{file, inboxId}]
  runner: null,            // { id, abort }
  progress: {},            // id → ultimo avanzamento
  uploads: {},             // id → avanzamento copia su Drive
  paraTimes: [],
};

// ====================================================================
// Navigazione
// ====================================================================

function show(view) {
  state.view = view;
  for (const [name, el] of Object.entries({ home: 'vHome', new: 'vNew', course: 'vCourse', lecture: 'vLecture', settings: 'vSettings' })) {
    $(el).hidden = name !== view;
  }
  if (view !== 'course') { state.courseName = null; markCurrentRow(); }
  document.body.dataset.screen = view === 'home' ? 'list' : 'pane';
  if (view !== 'lecture') { state.jobId = null; player.unload(); markCurrentRow(); }
  document.querySelector('.pane').scrollTop = 0;
  window.scrollTo(0, 0);
}

document.addEventListener('click', e => {
  const go = e.target.closest('[data-go]');
  if (!go) return;
  const to = go.dataset.go;
  if (to === 'settings') { renderSettings(); show('settings'); history.pushState({ v: 'settings' }, ''); }
  else { show('home'); history.pushState({ v: 'home' }, ''); }
});

window.addEventListener('popstate', e => {
  const v = e.state?.v || 'home';
  if (v === 'lecture' && e.state.id) openLecture(e.state.id, { push: false });
  else if (v === 'course') openCourse(e.state.name ?? null, { push: false });
  else if (v === 'settings') { renderSettings(); show('settings'); }
  else show('home');
});

function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), ms);
}

function notice(html) {
  const n = $('notice');
  n.innerHTML = html || '';
  n.hidden = !html;
}

// ====================================================================
// Tema
// ====================================================================

function applyTheme(t = store.device.get('theme', 'auto')) {
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  $('themeBtn').querySelector('use').setAttribute('href', dark ? '#i-sun' : '#i-moon');
  $('themeBtn').setAttribute('aria-label', dark ? 'Passa al tema chiaro' : 'Passa al tema scuro');
  const meta = document.querySelectorAll('meta[name="theme-color"]');
  meta.forEach(m => { if (t !== 'auto') m.setAttribute('content', dark ? '#181d26' : '#f3f4f7'); });
}
$('themeBtn').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme === 'dark' ||
    (!document.documentElement.dataset.theme && matchMedia('(prefers-color-scheme: dark)').matches);
  store.device.set('theme', dark ? 'light' : 'dark');
  applyTheme();
});
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());

// ====================================================================
// Elenco delle lezioni
// ====================================================================

function stateLabel(job) {
  const p = state.progress[job.id];
  if (state.runner?.id === job.id && p) return { text: progressText(job, p), cls: '' };
  switch (job.status) {
    case 'queued': return { text: 'In coda', cls: '' };
    case 'running':
      return job.runner === store.deviceId ? { text: 'In coda', cls: '' } : { text: 'In elaborazione su un altro dispositivo', cls: '' };
    case 'paused': return { text: 'In pausa', cls: '' };
    case 'waiting': return { text: job.waitDoc ? 'In attesa della dispensa' : job.waitDaily ? 'In attesa della quota di domani' : 'In attesa: Google è sovraccarico', cls: '' };
    case 'error': return { text: 'Interrotta', cls: 'err' };
    default: return null;
  }
}

function lectureMeta(job) {
  const date = new Date(job.recordedAt || job.createdAt).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
  return [job.course, date, job.duration ? fmtTime(job.duration) : null].filter(Boolean).join(', ');
}

function lectureRow(job) {
  const st = stateLabel(job);
  const unsure = job.status === 'done' ? countUncertain(lectureParagraphs(job).map(p => p.text).join(' ')) : 0;
  const extra = st ? `<span class="l-state ${st.cls}">${esc(st.text)}</span>`
    : unsure ? `${unsure} ${unsure === 1 ? 'punto' : 'punti'} da verificare` : '';
  const date = new Date(job.recordedAt || job.createdAt).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', year: 'numeric' });
  const meta = [date, job.duration ? fmtTime(job.duration) : null].filter(Boolean).join(', ');
  return `<li><button type="button" class="row-btn" data-id="${job.id}"${job.id === state.jobId ? ' aria-current="true"' : ''}>
    <span class="l-title">${esc(job.title)}</span>
    <span class="l-meta">${esc(meta)}${extra ? `<br>${extra}` : ''}</span>
  </button><button type="button" class="row-more" data-id="${job.id}" aria-label="Altre azioni per ${esc(job.title)}">⋯</button></li>`;
}

/** Corsi noti: quelli salvati più quelli che compaiono solo nelle lezioni (es. creati su un altro dispositivo). */
function allCourseNames(jobs) {
  const names = new Set(settings.courses.map(c => c.name));
  for (const j of jobs) if (j.course) names.add(j.course);
  return [...names].sort((a, b) => a.localeCompare(b, 'it'));
}

async function renderList() {
  const jobs = await store.listJobs();
  const closed = new Set(store.device.get('closedFolders', []));
  const groups = allCourseNames(jobs).map(name => ({ name, jobs: jobs.filter(j => j.course === name) }));
  const loose = jobs.filter(j => !j.course);
  if (loose.length) groups.push({ name: '', jobs: loose });
  // La cartella della lezione aperta resta aperta.
  const current = jobs.find(j => j.id === state.jobId);
  if (current) closed.delete(current.course || '');

  $('lectureList').innerHTML = groups.map(g => {
    const isOpen = !closed.has(g.name) || groups.length === 1;
    const label = g.name || 'Senza corso';
    return `<section class="folder" data-course="${esc(g.name)}" data-open="${isOpen}">
      <div class="folder-head"${g.name && g.name === state.courseName ? ' aria-current="true"' : ''}>
        <button type="button" class="folder-toggle" aria-expanded="${isOpen}">
          <svg><use href="#i-chev"/></svg>
          <span class="folder-name">${esc(label)}</span>
          <span class="folder-count">${g.jobs.length}</span>
        </button>
        ${g.name ? `<button type="button" class="folder-edit" aria-label="Parole chiave di ${esc(label)}">Parole chiave</button>` : ''}
      </div>
      ${g.jobs.length ? `<ol class="lectures folder-body">${g.jobs.map(lectureRow).join('')}</ol>` : `<p class="folder-empty folder-body">Ancora nessuna lezione.</p>`}
    </section>`;
  }).join('');
  $('emptyList').hidden = groups.length > 0;
  if (state.reorder?.where === 'lectureList') applyReorder();
}

function markCurrentRow() {
  document.querySelectorAll('.row-btn').forEach(b => {
    if (b.dataset.id === state.jobId) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
  });
  document.querySelectorAll('.folder-head').forEach(h => {
    const name = h.parentElement.dataset.course;
    if (name && name === state.courseName) h.setAttribute('aria-current', 'true'); else h.removeAttribute('aria-current');
  });
}

$('lectureList').addEventListener('click', e => {
  const row = e.target.closest('.row-btn');
  if (row) { if (!row.closest('.reordering')) openLecture(row.dataset.id); return; }
  const folder = e.target.closest('.folder');
  if (!folder) return;
  const name = folder.dataset.course;
  if (e.target.closest('.folder-edit')) { openCourse(name); return; }
  if (e.target.closest('.folder-toggle')) {
    const isOpen = folder.dataset.open !== 'true';
    folder.dataset.open = String(isOpen);
    folder.querySelector('.folder-toggle').setAttribute('aria-expanded', String(isOpen));
    const closed = new Set(store.device.get('closedFolders', []));
    if (isOpen) closed.delete(name); else closed.add(name);
    store.device.set('closedFolders', [...closed]);
  }
});

$('newCourseBtn').addEventListener('click', () => openCourse(null));

let listTimer;
const refreshList = () => {
  if (state.dragging) { state.refreshAfterDrag = true; return; } // non ridisegnare sotto il dito
  clearTimeout(listTimer); listTimer = setTimeout(renderList, 120);
};

// ====================================================================
// Corsi (cartelle)
// ====================================================================

const langOptions = sel => Object.entries(LANGS).map(([k, v]) => `<option value="${k}"${k === sel ? ' selected' : ''}>${esc(v.label)}</option>`).join('');

async function openCourse(name, { push = true } = {}) {
  const course = name ? settings.courses.find(c => c.name === name) || { name, glossary: '' } : null;
  state.courseName = name || null;
  show('course');
  markCurrentRow();
  if (push) history.pushState({ v: 'course', name }, '');
  $('courseHeading').textContent = course ? course.name : 'Nuovo corso';
  $('courseName').value = course?.name || '';
  $('courseKeywords').value = course?.glossary || '';
  $('courseLang').innerHTML = langOptions(course?.lang || 'it');
  $('courseDrive').hidden = !course || !drive.configured;
  renderCourseFolder(course?.name);
  renderCourseDoc(course);
  $('courseSave').textContent = course ? 'Salva modifiche' : 'Crea corso';
  $('courseDelete').hidden = !course;
  $('courseAddRec').hidden = !course;
  $('courseSearchBox').hidden = !course;
  $('courseSearch').value = '';
  $('courseSearchResults').innerHTML = '';
  const jobs = course ? (await store.listJobs()).filter(j => j.course === course.name) : [];
  $('courseLectures').innerHTML = course
    ? (jobs.length ? `<h3>Lezioni</h3><ol>${jobs.map(lectureRow).join('')}</ol>` : '<p class="help">Ancora nessuna lezione in questo corso.</p>')
    : '';
  if (state.reorder?.where === 'courseLectures') {
    if (state.reorder.course === course?.name) applyReorder(); else state.reorder = null;
  }
  if (!course) $('courseName').focus();
}

$('courseLectures').addEventListener('click', e => {
  const row = e.target.closest('.row-btn');
  if (row && !row.closest('.reordering')) openLecture(row.dataset.id);
});

$('courseForm').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('courseName').value.trim().replace(/[\\/]+/g, '-');
  const glossary = $('courseKeywords').value.trim();
  const lang = $('courseLang').value;
  if (!name) return;
  const oldName = state.courseName;
  if (name !== oldName && settings.courses.some(c => c.name === name)) {
    toast(`Esiste già un corso "${name}".`);
    return;
  }
  const courses = settings.courses.filter(c => c.name !== oldName);
  courses.push({ ...(settings.courses.find(c => c.name === oldName) || {}), name, glossary, lang });
  courses.sort((a, b) => a.name.localeCompare(b.name, 'it'));
  settings = store.saveSettings({ courses });
  if (oldName && oldName !== name) {
    const h = await store.kv.get(`dirHandle:${oldName}`);
    if (h) { await store.kv.set(`dirHandle:${name}`, h); await store.kv.del(`dirHandle:${oldName}`); }
    await dispensa.renameLocal(oldName, name);
    for (const j of await store.listJobs()) if (j.course === oldName) await store.updateJob(j.id, x => { x.course = name; });
    const closed = new Set(store.device.get('closedFolders', []));
    if (closed.delete(oldName)) { closed.add(name); store.device.set('closedFolders', [...closed]); }
    if (drive.connected) await drive.renameCourseFolder(oldName, name).catch(err => console.warn(err));
  }
  toast(oldName ? 'Corso aggiornato' : 'Corso creato');
  await renderList();
  sync.run();
  openCourse(name, { push: false });
  history.replaceState({ v: 'course', name }, '');
});

$('courseDelete').addEventListener('click', async () => {
  const name = state.courseName;
  if (!name) return;
  const n = (await store.listJobs()).filter(j => j.course === name).length;
  const msg = n
    ? `Eliminare il corso "${name}"? Le sue ${n === 1 ? 'lezione resta' : `${n} lezioni restano`}, in "Senza corso".`
    : `Eliminare il corso "${name}"?`;
  if (!confirm(msg)) return;
  settings = store.saveSettings({ courses: settings.courses.filter(c => c.name !== name) });
  await store.kv.del(`dirHandle:${name}`);
  await dispensa.dropLocal(name);
  for (const j of await store.listJobs()) if (j.course === name) await store.updateJob(j.id, x => { x.course = ''; });
  show('home');
  history.pushState({ v: 'home' }, '');
  await renderList();
  toast('Corso eliminato');
  if (drive.connected) {
    await sync.run();
    drive.trashCourseFolderIfEmpty(name).catch(() => {});
  }
});

// ---- Dispensa del corso (un PDF): capitoli dai segnalibri, file su questo dispositivo e su Drive
const courseInfo = name => settings.courses.find(c => c.name === name) || null;

function saveCourseDoc(name, doc) {
  const courses = settings.courses.map(c => {
    if (c.name !== name) return c;
    const { dispensa: _old, ...rest } = c;
    return doc ? { ...rest, dispensa: doc } : rest;
  });
  settings = store.saveSettings({ courses });
  sync.run();
}

/** Copia su Drive le dispense rimaste solo su questo dispositivo (Drive non collegato al caricamento, rete…). */
function docsToDrive() {
  return dispensa.uploadMissing(settings.courses, drive, async (name, driveId) => {
    const cur = courseInfo(name)?.dispensa;
    if (cur) saveCourseDoc(name, { ...cur, driveId });
    if (state.view === 'course' && state.courseName === name) renderCourseDoc(courseInfo(name));
  }).catch(e => console.warn('Dispensa non copiata su Drive', e));
}

/** Rimette in coda le lezioni in attesa della dispensa (appena arriva su Drive o su questo dispositivo). */
async function requeueDocWaiters() {
  const waiting = (await store.listJobs()).filter(j => j.status === 'waiting' && j.waitDoc && (!j.runner || j.runner === store.deviceId));
  for (const j of waiting) await store.updateJob(j.id, x => { x.status = 'queued'; x.error = null; delete x.waitDoc; });
  if (waiting.length) runQueue();
}

async function renderCourseDoc(course) {
  const box = $('courseDoc');
  box.hidden = !course;
  if (!course) return;
  const doc = course.dispensa;
  const local = doc ? !!(await dispensa.getLocal(course.name)) : false;
  if (state.courseName !== course.name) return; // nel frattempo si è aperto un altro corso
  $('courseDocState').innerHTML = doc
    ? `<b>${esc(doc.name)}</b>: ${doc.pages} pagine, ${doc.chapters.length} capitoli. ${local ? 'Su questo dispositivo' : 'Non su questo dispositivo'}${doc.driveId
      ? (local ? ' e su Drive.' : ': si scarica da Drive quando serve.')
      : (local ? `. <b class="warn-text">Non ancora su Drive</b>: ${drive.connected ? 'la sto caricando…' : 'collega Drive e la carico da sola, così la trovano anche gli altri dispositivi.'}`
        : `. <b class="warn-text">Non è nemmeno su Drive</b>: aprila sul dispositivo dove l'hai caricata, con Drive collegato.`)}`
    : 'Nessuna dispensa.';
  $('courseDocPick').textContent = doc ? 'Sostituisci PDF' : 'Carica PDF';
  $('courseDocClear').hidden = !doc;
}

$('courseDocPick').addEventListener('click', () => $('courseDocInput').click());
$('courseDocInput').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  const name = state.courseName;
  if (!file || !name) return;
  $('courseDocState').textContent = 'Leggo i capitoli…';
  try {
    const lib = await dispensa.loadPdfLib();
    const { pages, chapters } = await dispensa.readChapters(new Uint8Array(await file.arrayBuffer()), lib);
    if (!chapters.length) { toast('Il PDF non ha i segnalibri dei capitoli: non posso dividerlo in capitoli.', 5000); renderCourseDoc(courseInfo(name)); return; }
    const old = courseInfo(name)?.dispensa;
    await dispensa.putLocal(name, file);
    saveCourseDoc(name, { name: file.name, size: file.size, pages, chapters, at: Date.now() });
    toast(`Dispensa caricata: ${chapters.length} capitoli`);
    renderCourseDoc(courseInfo(name));
    if (old?.driveId && drive.connected) drive.trash(old.driveId).catch(() => {});
    requeueDocWaiters();
    docsToDrive();
  } catch (err) {
    console.warn(err);
    toast(`Dispensa non caricata: ${err.message}`, 5000);
    renderCourseDoc(courseInfo(name));
  }
});
$('courseDocClear').addEventListener('click', async () => {
  const name = state.courseName;
  const doc = courseInfo(name)?.dispensa;
  if (!doc || !confirm(`Togliere la dispensa "${doc.name}" dal corso? Le lezioni già sbobinate restano come sono.`)) return;
  await dispensa.dropLocal(name);
  saveCourseDoc(name, null);
  if (doc.driveId && drive.connected) drive.trash(doc.driveId).catch(() => {});
  renderCourseDoc(courseInfo(name));
  toast('Dispensa tolta');
});

/** Opzioni del menù dei capitoli; preselezionato quello indicato (o nessuno). */
const chapterOptions = (doc, sel) => '<option value="">Nessuno</option>' +
  doc.chapters.map(c => `<option value="${c.n}"${c.n === sel ? ' selected' : ''}>${esc(dispensa.chapterLabel(c))}</option>`).join('');

/** Capitolo dell'ultima lezione del corso che ne aveva uno (proposta per la prossima). */
const lastChapter = async course => (await store.listJobs()).find(j => j.course === course && j.dispensa?.n)?.dispensa.n ?? null;

async function renderCourseFolder(name) {
  const box = $('courseFolder');
  box.hidden = !canPickFolder || !name;
  if (box.hidden) return;
  const own = await store.kv.get(`dirHandle:${name}`);
  const general = await store.kv.get('dirHandle');
  $('courseFolderState').innerHTML = own
    ? `I .md di questo corso vanno in <b>${esc(own.name)}</b>.`
    : general ? `Nessuna cartella propria: si usa quella generale, <b>${esc(general.name)}</b>.` : 'Nessuna cartella: "Salva .md" scarica il file nei Download.';
  $('courseFolderPick').textContent = own ? 'Cambia cartella' : 'Scegli cartella';
  $('courseFolderClear').hidden = !own;
}
$('courseFolderPick').addEventListener('click', async () => {
  const name = state.courseName;
  if (!name) return;
  try {
    const handle = await window.showDirectoryPicker({ id: `sbobina-${name.replace(/[^\w-]/g, '').slice(0, 24) || 'corso'}`, mode: 'readwrite' });
    await store.kv.set(`dirHandle:${name}`, handle);
    if (store.device.get('folderAuto', null) === null) store.device.set('folderAuto', true);
    renderCourseFolder(name);
    const jobs = (await store.listJobs()).filter(j => j.course === name && (j.chunks?.some(c => c.raw) || j.edited));
    if (jobs.length && confirm(`Salvare adesso in ${handle.name} anche le ${jobs.length} lezioni già trascritte di questo corso?`)) {
      let n = 0;
      for (const j of jobs) if (await writeToFolder(j, handle, n === 0)) n++;
      toast(`${n} ${n === 1 ? 'lezione salvata' : 'lezioni salvate'} in ${handle.name}`);
    }
  } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
});
$('courseFolderClear').addEventListener('click', async () => {
  await store.kv.del(`dirHandle:${state.courseName}`);
  renderCourseFolder(state.courseName);
});

$('courseDrive').addEventListener('click', async () => {
  const name = state.courseName;
  const win = window.open('about:blank', '_blank');
  try {
    if (!drive.connected) await drive.connect();
    const id = await drive.courseFolder(name);
    if (win) win.location = `https://drive.google.com/drive/folders/${id}`; else location.href = `https://drive.google.com/drive/folders/${id}`;
  } catch (e) { win?.close(); toast(`Drive: ${e.message}`, 4000); }
});

$('courseFileInput').addEventListener('change', e => {
  state.pendingCourse = state.courseName;
  addPending([...e.target.files].map(file => ({ file })));
  e.target.value = '';
});

// Spostare una lezione in un altro corso
async function fillMoveSelect(job) {
  const names = allCourseNames(await store.listJobs());
  if (job.course && !names.includes(job.course)) names.push(job.course);
  $('moveSel').innerHTML = '<option value="">Senza corso</option>' +
    names.map(n => `<option${n === job.course ? ' selected' : ''}>${esc(n)}</option>`).join('');
}
$('moveSel').addEventListener('change', async () => {
  $('moveRow').hidden = true;
  await moveLecture(state.jobId, $('moveSel').value);
});

async function moveLecture(id, course) {
  await store.updateJob(id, j => { if ((j.course || '') !== (course || '')) delete j.rank; j.course = course; });
  const closed = new Set(store.device.get('closedFolders', []));
  closed.delete(course);
  store.device.set('closedFolders', [...closed]);
  toast(course ? `Spostata in ${course}` : 'Spostata in Senza corso');
  renderList();
  if (state.view === 'course') openCourse(state.courseName, { push: false });
  if (state.jobId === id) renderLecture();
  sync.run();
}

// ====================================================================
// Nuova trascrizione
// ====================================================================

$('fileInput').addEventListener('change', e => {
  addPending([...e.target.files].map(file => ({ file })));
  e.target.value = '';
});

function looksAudio(f) {
  return /^audio\//.test(f.type) || /\.(aac|m4a|mp3|wav|ogg|oga|opus|webm|flac|mp4)$/i.test(f.name);
}

async function addPending(items) {
  const ok = items.filter(i => looksAudio(i.file));
  if (!ok.length) { if (items.length) toast('Questo file non sembra un audio.'); return; }
  for (const item of ok) await prepareAudio(item);
  state.pending.push(...ok);
  renderNew();
  show('new');
  history.pushState({ v: 'new' }, '');
}

/**
 * Data della lezione (dal nome «… GG_MM», altrimenti dai metadati del MP4) e, per i MP4/M4A
 * (Memo vocali, WhatsApp…), estrazione dell'AAC senza ricodifica: così il file prende il
 * percorso completo (taglio nelle pause, Groq, audio leggero) come quelli del registratore.
 */
async function prepareAudio(item) {
  const name = item.file.name;
  item.date = dateFromName(name).date;
  try {
    const conv = await mp4ToAdts(item.file);
    if (!conv) return;
    item.file = new File([conv.blob], `${name.replace(/\.[^.]+$/, '')}.aac`, { type: 'audio/aac', lastModified: item.file.lastModified });
    item.date = item.date || conv.createdAt;
  } catch (e) {
    console.warn('MP4 non convertito', e); // si usa il file com'è (percorso "non tagliabile")
  }
}

function defaultTitle(file, date) {
  const base = dateFromName(file.name).title;
  const generic = /^(registrazione|recording|rec|audio|voice|nota|record|aud)?[\s\d\-–.:_]*(wa\d+)?$/i.test(base);
  if (!generic) return base;
  const d = new Date(date || Date.now());
  return `Lezione del ${d.toLocaleDateString('it-IT', { day: 'numeric', month: 'long' })}`;
}

function dateInputValue(ms) {
  const d = new Date(ms || Date.now());
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderNew() {
  $('newFiles').innerHTML = state.pending.map((p, i) => `
    <div class="file-card">
      <p class="file-name">${esc(p.file.name)}, ${(p.file.size / 1048576).toFixed(1).replace('.', ',')} MB</p>
      <div class="field">
        <label for="nt${i}">Titolo</label>
        <div class="row">
          <input id="nt${i}" data-i="${i}" class="new-title" value="${esc(defaultTitle(p.file, p.date))}">
          <input type="date" id="nd${i}" data-i="${i}" class="new-date${p.date ? '' : ' needs-check'}" value="${dateInputValue(p.date)}" aria-label="Data della lezione">
        </div>
        ${p.date ? '' : `<p class="help date-check" id="ndc${i}">Data non trovata nel nome del file: ho messo oggi, controllala. (Per averla in automatico, chiama la registrazione «MATERIA_TITOLO GG_MM».)</p>`}
      </div>
    </div>`).join('');
  const sel = $('newCourse');
  const last = state.pendingCourse ?? store.device.get('lastCourse', '');
  state.pendingCourse = null;
  const fill = names => {
    sel.innerHTML = '<option value="">Nessun corso</option>' +
      names.map(n => `<option${n === last ? ' selected' : ''}>${esc(n)}</option>`).join('') +
      '<option value="__new">Nuovo corso…</option>';
    $('newCourseName').hidden = true;
    fillGlossary();
  };
  // Stessa lista della schermata principale: anche i corsi che compaiono solo nelle lezioni
  // (es. creati su un altro dispositivo e non ancora arrivati nelle impostazioni).
  fill(allCourseNames([]));
  store.listJobs().then(jobs => { if (sel.value === '' || sel.value === last) fill(allCourseNames(jobs)); });
}

function fillGlossary() {
  const name = $('newCourse').value;
  $('newCourseName').hidden = name !== '__new';
  const c = settings.courses.find(x => x.name === name);
  $('newGlossary').value = c?.glossary || '';
  fillChapter(c);
}

async function fillChapter(c) {
  const doc = c?.dispensa;
  $('newChapterField').hidden = !doc;
  if (!doc) { $('newChapter').innerHTML = ''; return; }
  $('newChapter').innerHTML = chapterOptions(doc, await lastChapter(c.name));
}
$('newFiles').addEventListener('input', e => {
  const d = e.target.closest('.new-date');
  if (!d) return;
  d.classList.remove('needs-check');
  $(`ndc${d.dataset.i}`)?.remove();
});
$('newCourse').addEventListener('change', () => { fillGlossary(); if ($('newCourse').value === '__new') $('newCourseName').focus(); });

$('cancelNew').addEventListener('click', async () => {
  for (const p of state.pending) if (p.inboxId) await db.del('inbox', p.inboxId);
  state.pending = [];
  show('home');
});

$('newForm').addEventListener('submit', async e => {
  e.preventDefault();
  if (!state.pending.length) return;
  if (!hasKey(settings)) {
    toast('Prima inserisci la chiave API Gemini.');
    renderSettings(); show('settings'); $('sKey').focus();
    return;
  }
  const btn = $('startBtn');
  btn.disabled = true;
  try {
    // Il tocco su "Trascrivi" è il momento giusto per il popup Google (se serve).
    if (drive.configured && !drive.connected) {
      try { await drive.connect(); } catch (err) { toast(`Drive non collegato: ${err.message}`, 4000); }
    }
    if ('Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }

    let course = $('newCourse').value;
    if (course === '__new') course = $('newCourseName').value.trim();
    const glossary = $('newGlossary').value.trim();
    if (course) {
      const courses = settings.courses.filter(c => c.name !== course);
      courses.push({ ...(settings.courses.find(c => c.name === course) || {}), name: course, glossary });
      courses.sort((a, b) => a.name.localeCompare(b.name, 'it'));
      settings = store.saveSettings({ courses });
      store.device.set('lastCourse', course);
    }

    const created = [];
    for (let i = 0; i < state.pending.length; i++) {
      const { file, inboxId, date } = state.pending[i];
      const title = document.querySelector(`.new-title[data-i="${i}"]`).value.trim() || defaultTitle(file, date);
      const dateVal = document.querySelector(`.new-date[data-i="${i}"]`).value;
      const recordedAt = dateVal ? new Date(`${dateVal}T12:00:00`).getTime() : (date || Date.now());
      const id = crypto.randomUUID();
      await store.putAudio(id, file);
      const chapter = Number($('newChapter').value) || null;
      await store.putJob({
        id, title, course, glossary, recordedAt, createdAt: Date.now(),
        ...(chapter && courseInfo(course)?.dispensa ? { dispensa: dispensa.chapterPick(courseInfo(course).dispensa, chapter) } : {}),
        fileName: file.name, mime: guessMime(file), size: file.size,
        origin: store.deviceId, hasLocalAudio: true, status: 'queued', chunks: [], log: [],
      });
      if (inboxId) await db.del('inbox', inboxId);
      created.push(id);
    }
    state.pending = [];
    await renderList();
    openLecture(created[0], { replace: true });
    runQueue();
    sync.run();
  } finally {
    btn.disabled = false;
  }
});

// File condivisi dal Registratore (arrivano tramite il service worker).
async function checkInbox() {
  const items = await db.all('inbox');
  if (!items.length) return false;
  const known = new Set(state.pending.map(p => p.inboxId));
  const fresh = items.filter(i => !known.has(i.id)).map(i => ({
    file: i.file instanceof File ? i.file : new File([i.file], i.name || 'registrazione.aac', { type: i.type || 'audio/aac', lastModified: i.receivedAt }),
    inboxId: i.id,
  }));
  if (fresh.length) addPending(fresh);
  return true;
}

// Trascina e rilascia (PC).
let dragDepth = 0;
window.addEventListener('dragenter', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { dragDepth++; $('dropVeil').hidden = false; } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropVeil').hidden = true; } });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0; $('dropVeil').hidden = true;
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) addPending(files.map(file => ({ file })));
});

// ====================================================================
// Elaborazione (una lezione alla volta)
// ====================================================================

let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !store.device.get('keepAwake', true)) on = false; // opzione nelle impostazioni (di questo dispositivo)
    if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch { /* non disponibile */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (state.runner) keepAwake(true);
    scheduleWakeups();
    checkInbox();
    if (drive.connected && Date.now() - sync.lastRun > 30_000) sync.run();
  }
});

/** Rimette in coda le lezioni "in attesa" quando è il momento di riprovare. */
let wakeTimer;
async function scheduleWakeups() {
  clearTimeout(wakeTimer);
  const waiting = (await store.listJobs()).filter(j => j.status === 'waiting' && (!j.runner || j.runner === store.deviceId));
  if (!waiting.length) return;
  const now = Date.now();
  const due = waiting.filter(j => (j.retryAt || 0) <= now);
  for (const j of due) await store.updateJob(j.id, x => { x.status = 'queued'; x.error = null; });
  if (due.length) runQueue();
  const next = Math.min(...waiting.filter(j => (j.retryAt || 0) > now).map(j => j.retryAt));
  if (Number.isFinite(next)) wakeTimer = setTimeout(scheduleWakeups, Math.max(5_000, next - now + 1_000));
}

async function runQueue() {
  if (state.runner) return;
  if (!hasKey(settings)) return;
  for (;;) {
    const jobs = (await store.listJobs()).filter(j => j.status === 'queued' && (!j.runner || j.runner === store.deviceId))
      .sort((a, b) => a.createdAt - b.createdAt);
    const job = jobs[0];
    if (!job) break;
    const abort = new AbortController();
    state.runner = { id: job.id, abort };
    keepAwake(true);
    try {
      const done = await processJob(job.id, {
        settings: store.loadSettings(),
        signal: abort.signal,
        getAudio: j => sync.audio(j, p => onProgress({ id: j.id, step: 'fetch', progress: p })),
        // false = il corso non ha più la dispensa (si rivede senza); null = PDF non raggiungibile (si aspetta)
        getDispensa: j => (courseInfo(j.course)?.dispensa ? dispensa.pagesFor(j.course, courseInfo(j.course).dispensa, j.dispensa, drive) : false),
        log: () => { if (state.jobId === job.id) renderStatus(); },
        onProgress,
        onChunkDone: j => { if (state.jobId === j.id) renderLecture(); sync.run(); },
      });
      notifyDone(done);
      autoSaveToFolder(done);
    } catch (e) {
      const paused = e.name === 'AbortError';
      const busy = e instanceof BusyError;
      if (!paused) console.error(e);
      await store.updateJob(job.id, j => {
        j.status = paused ? 'paused' : busy ? 'waiting' : 'error';
        j.error = paused ? null : busy ? e.message : explainError(e);
        j.retryAt = busy ? e.retryAt : null;
        j.waitDaily = busy ? !!e.daily : false;
        j.waitDoc = busy ? !!e.waitDoc : false;
        if (busy) j.runner = store.deviceId; else delete j.runner;
      });
      if (busy) scheduleWakeups();
    } finally {
      delete state.progress[job.id];
      state.runner = null;
      keepAwake(false);
      refreshList();
      if (state.jobId === job.id) renderLecture();
      sync.run();
    }
  }
}

function onProgress(p) {
  state.progress[p.id] = p;
  if (state.jobId === p.id) renderStatus();
  refreshList();
}

function progressText(job, p) {
  const n = p.total || job.chunks?.length || 0;
  const part = n > 1 ? `Blocco ${p.chunk + 1} di ${n}: ` : '';
  switch (p.step) {
    case 'fetch': return `Recupero l'audio da Drive… ${Math.round((p.progress || 0) * 100)}%`;
    case 'plan': return 'Analizzo l\'audio e cerco le pause…';
    case 'quota': {
      const left = Math.max(0, Math.round(((p.until || 0) - Date.now()) / 1000));
      const t = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
      return p.reason === 'overload'
        ? `${part}Google è sovraccarico su tutti i modelli, riprovo tra ${t}`
        : `${part}rispetto i limiti gratuiti di Google, riprendo tra ${t}`;
    }
    case 'diagnose': return `Google ha rifiutato la richiesta: provo alcune varianti${p.label ? ` (${p.label})` : ''}…`;
    case 'convert': return `${part}preparo l'audio leggero ${Math.round((p.progress || 0) * 100)}%`;
    case 'upload': return `${part}invio a Gemini ${Math.round((p.progress || 0) * 100)}%`;
    case 'transcribe': return `${part}trascrizione letterale${p.model ? ` con ${p.model}${p.reserve ? ' (chiave di riserva)' : ''}` : ''}…`;
    case 'revise': return `${part}revisione e controllo${p.model ? ` con ${p.model}${p.reserve ? ' (chiave di riserva)' : ''}` : ''}…`;
    case 'done': return 'Completata';
    default: return 'In elaborazione…';
  }
}

function progressFraction(job, p) {
  const n = p.total || job.chunks?.length || 1;
  if (p.step === 'diagnose') return 0.03;
  const w = { plan: 0, fetch: 0, convert: 0.1 * (p.progress || 0), upload: 0.1 + 0.05 * (p.progress || 0), transcribe: 0.2, revise: 0.6, done: 1 }[p.step] ?? 0;
  if (p.step === 'done') return 1;
  if (p.step === 'plan' || p.step === 'fetch') return 0.02;
  return Math.min(0.99, ((p.chunk || 0) + w) / n);
}

function notifyDone(job) {
  if (document.visibilityState === 'visible' || !('Notification' in window) || Notification.permission !== 'granted') return;
  navigator.serviceWorker?.ready.then(reg => reg.showNotification('Sbobina pronta', {
    body: job.title, icon: 'icons/icon-192.png', badge: 'icons/icon-192.png', tag: job.id, data: { id: job.id },
  })).catch(() => {});
}

// ====================================================================
// Lezione
// ====================================================================

async function openLecture(id, { push = true, replace = false } = {}) {
  const job = await store.getJob(id);
  if (!job) { show('home'); return; }
  const changed = state.jobId !== id;
  show('lecture');
  state.jobId = id;
  if (changed) {
    state.tab = 'revised'; state.userTab = false; state.editing = false; state.qpop = null; state.pedit = null;
    state.tocClosed = false; $('tocBack').hidden = true; closeSearch();
    $('moveRow').hidden = true;
  }
  if (push) history[replace ? 'replaceState' : 'pushState']({ v: 'lecture', id }, '');
  markCurrentRow();
  player.prepare({
    id, title: job.title, course: job.course, duration: job.duration,
    loader: onProg => loadAudio(id, onProg),
  });
  renderLecture(job);
}

async function loadAudio(id, onProg) {
  const job = await store.getJob(id);
  if (!job) return null;
  let blob;
  try {
    blob = await sync.audio(job, onProg);
  } catch (e) {
    if (!(e instanceof DriveAuthError && drive.configured)) throw e;
    player.message('');
    await drive.connect(); // siamo dentro un tocco su play: il popup è consentito
    blob = await sync.audio(await store.getJob(id), onProg);
  }
  return blob ? cleanForPlayback(blob) : blob;
}

async function renderLecture(job) {
  if (!job && !state.jobId) return;
  job = job || await store.getJob(state.jobId);
  if (!job || job.id !== state.jobId) return;
  $('lecTitle').textContent = job.title;
  const up = state.uploads[job.id];
  const driveNote = up && !up.done ? `, copia su Drive ${Math.round(up.progress * 100)}%` : '';
  $('lecMeta').textContent = lectureMeta(job) + driveNote;
  $('lecActions').querySelector('[data-act="share"]').hidden = !navigator.share;
  $('lecActions').querySelector('[data-act="drive"]').hidden = !(job.remote?.mdId || job.remote?.audioId);
  if (job.duration && Math.abs(job.duration - player.duration) > 1) player.setDuration(job.duration);

  renderStatus(job);

  const long = (job.duration || 0) >= 3600;
  const linkTimes = t => esc(t).replace(/\[(\d{1,3}:\d{2}(?::\d{2})?)\]/g, (m, x) => {
    const sec = parseTime(x);
    return sec === null ? m : `<button type="button" class="ts" data-t="${sec}">${x}</button>`;
  });
  const warns = (job.chunks || []).map((c, i) => c.warn ? `<p>Blocco ${i + 1} (${fmtTime(c.start, long)}–${fmtTime(c.end, long)}): ${linkTimes(c.warn)}</p>` : '').join('');
  $('lecChecks').innerHTML = warns;
  $('lecChecks').hidden = !warns || state.tab !== 'revised' || !!(job.edited && !job.edited.partial);

  const hasRevised = !!job.edited || (job.chunks || []).some(c => c.revised);
  $('lecTabs').hidden = !hasRevised;
  if (!hasRevised) state.tab = 'raw';
  else if (!state.userTab) state.tab = 'revised';
  document.querySelectorAll('#lecTabs [role="tab"]').forEach(t => t.setAttribute('aria-selected', String(t.dataset.tab === state.tab)));

  if (state.editing) closeSearch();
  $('editorWrap').hidden = !state.editing;
  $('transcript').hidden = state.editing;
  if (state.editing) { closePoint(); renderPointsPill(); }
  else if (!state.pedit) renderTranscript(job); // con un paragrafo in modifica il testo resta com'è
  renderToc(job);
  $('lecActions').querySelector('[data-act="index"]').hidden = job.status !== 'done';
  $('lecActions').querySelector('[data-act="redo"]').hidden = job.status !== 'done';
  $('searchCourse').textContent = job.course ? `Cerca in tutto il corso «${job.course}»` : 'Cerca in tutte le lezioni senza corso';
}

function renderStatus(job) {
  const run = async () => {
    if (!job && !state.jobId) return;
    job = job || await store.getJob(state.jobId);
    if (!job || job.id !== state.jobId) return;
    const box = $('lecStatus');
    const p = state.progress[job.id];
    const mine = state.runner?.id === job.id;
    if (job.status === 'done' && !mine) {
      box.hidden = !job.notice;
      if (job.notice) {
        box.classList.remove('error');
        $('statusText').textContent = job.notice;
        $('statusActions').innerHTML = '<button type="button" class="btn" data-run="ok-notice">OK</button>';
        $('progressFill').style.width = '0';
        box.querySelector('.log').hidden = true;
      }
      return;
    }
    box.hidden = false;
    box.classList.toggle('error', job.status === 'error');
    let text = '', actions = '';
    if (mine && p) {
      text = progressText(job, p);
      actions = '<button type="button" class="btn" data-run="stop">Interrompi</button>';
      $('progressFill').style.width = `${Math.round(progressFraction(job, p) * 100)}%`;
    } else if (job.status === 'error') {
      text = job.error || 'Elaborazione interrotta.';
      actions = '<button type="button" class="btn" data-run="resume">Riprendi</button>';
    } else if (job.status === 'waiting') {
      const at = new Date(job.retryAt || Date.now()).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
      const tomorrow = new Date(job.retryAt || 0).toDateString() !== new Date().toDateString();
      text = job.waitDoc
        ? `In attesa della dispensa: il PDF di "${esc(job.course)}" non è su questo dispositivo né su Drive. Aprendo Sbobina sul dispositivo dove l'hai caricato, con Drive collegato, la copia va su Drive e qui la revisione riparte da sola.`
        : job.waitDaily
          ? `Quota gratuita di oggi esaurita su tutti i modelli. Riprendo da solo ${tomorrow ? 'domani ' : ''}alle ${at}, con l'app aperta.`
          : `Google è sovraccarico. Riprovo da solo alle ${at}, con l'app aperta.`;
      if (job.redo?.mode === 'strong' && job.redo.until) {
        const until = new Date(job.redo.until).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
        text = `Nuova revisione solo con 3.8 e 3.7: entrambi occupati. Riprovo da solo alle ${at}, al massimo fino alle ${until}; poi il testo resta quello di prima.`;
      }
      actions = '<button type="button" class="btn" data-run="resume">Riprova ora</button>'
        + (job.waitDoc ? '<button type="button" class="btn" data-run="nodoc">Rivedi senza dispensa</button>' : '');
    } else if (job.status === 'paused') {
      text = 'Elaborazione in pausa.';
      actions = '<button type="button" class="btn" data-run="resume">Riprendi</button>';
    } else if (job.status === 'running' && job.runner !== store.deviceId) {
      const stale = Date.now() - (job.heartbeat || 0) > 5 * 60_000;
      text = stale ? 'L\'elaborazione si è fermata su un altro dispositivo.' : 'In elaborazione su un altro dispositivo.';
      if (stale) actions = '<button type="button" class="btn" data-run="takeover">Continua qui</button>';
    } else {
      text = state.runner ? 'In coda dopo la lezione in corso.' : 'In coda.';
      if (!hasKey(settings)) text = 'Manca la chiave API Gemini: inseriscila nelle impostazioni.';
    }
    const doneChunks = (job.chunks || []).filter(c => c.paragraphs).length;
    if (!mine) $('progressFill').style.width = job.chunks?.length ? `${(doneChunks / job.chunks.length) * 100}%` : '0';
    $('statusText').textContent = text;
    $('statusActions').innerHTML = actions;
    $('logText').textContent = (job.log || []).join('\n');
    box.querySelector('.log').hidden = !(job.log || []).length;
  };
  run();
}

$('statusActions').addEventListener('click', async e => {
  const b = e.target.closest('[data-run]');
  if (!b) return;
  const id = state.jobId;
  if (b.dataset.run === 'stop') state.runner?.abort.abort();
  else if (b.dataset.run === 'ok-notice') { await store.updateJob(id, j => { delete j.notice; }); renderLecture(); }
  else if (b.dataset.run === 'nodoc') {
    await store.updateJob(id, j => { delete j.dispensa; delete j.waitDoc; j.status = 'queued'; j.runner = store.deviceId; j.error = null; });
    renderLecture();
    runQueue();
  }
  else {
    if (b.dataset.run === 'takeover' || b.dataset.run === 'resume') {
      if (!drive.connected && drive.configured && !(await store.getAudio(id))) {
        try { await drive.connect(); } catch (err) { toast(err.message); return; }
      }
      await store.updateJob(id, j => { j.status = 'queued'; j.runner = store.deviceId; j.error = null; });
      renderLecture();
      runQueue();
    }
  }
});

document.querySelectorAll('#lecTabs [role="tab"]').forEach(t => t.addEventListener('click', () => {
  closePoint();
  closeParaEditor(false);
  state.tab = t.dataset.tab;
  state.userTab = true;
  renderLecture();
}));

function highlight(text, from = 0, to = text.length) {
  // Testo con i punti da verificare cliccabili: ognuno ha il suo numero (data-k) nel paragrafo,
  // contato su tutto il paragrafo anche quando se ne disegna solo un pezzo.
  let out = '', last = from;
  marksIn(text).forEach((m, k) => {
    if (m.index < from || m.index >= to) return;
    out += esc(text.slice(last, m.index));
    const label = m.kind === 'unsure' ? `${esc(m.words)}${m.words ? ' ' : ''}[?]` : '[incomprensibile]';
    out += `<mark class="${m.kind}" data-k="${k}" role="button" tabindex="0" aria-label="Verifica: ${esc(m.words || 'passaggio incomprensibile')}">${label}</mark>`;
    last = m.end;
  });
  out += esc(text.slice(last, to));
  // Rimandi alla dispensa «(vedi dispensa, p. 84, fig. 6.5)» in evidenza
  out = out.replace(/\((?:vedi |cfr\.? )?(?:la )?dispensa,? p(?:ag)?\.[^)<]*\)/gi, m => `<span class="doc-ref">${m}</span>`);
  return from === 0 ? out.replace(/^(Studente|Docente|Studentessa|Professore|Professoressa):/, '<b class="who">$1:</b>') : out;
}

/** Paragrafo: testo semplice, oppure (con la dispensa) testo con blocchi di codice e tabelle. */
function paraHtml(p, i, ts) {
  const segs = richSegments(p.text);
  if (!segs.some(g => g.type !== 'text')) return `<p class="para" data-i="${i}">${ts}${highlight(p.text)}</p>`;
  const body = segs.map((g, k) => {
    if (g.type === 'code') return `<pre class="code"><code>${esc(g.body)}</code></pre>`;
    if (g.type === 'table') {
      const rows = g.body.split('\n').filter((_, k) => k !== 1).map(tableCells);
      const [head, ...rest] = rows;
      return `<div class="md-table"><table><thead><tr>${head.map(c => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${rest.map(r => `<tr>${r.map(c => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    }
    return `<p>${k === 0 ? ts : ''}${highlight(p.text, g.start, g.end).trim().replace(/\n/g, '<br>')}</p>`;
  }).join('');
  // Il tempo sta nella prima riga di testo (come nei paragrafi normali), o da solo se si comincia con un blocco
  return `<div class="para rich" data-i="${i}">${segs[0].type === 'text' ? '' : ts}${body}</div>`;
}

function renderTranscript(job) {
  const art = $('transcript');
  const long = (job.duration || 0) >= 3600;
  const paras = lectureParagraphs(job, state.tab);
  state.paras = paras;
  // Se si sta scrivendo nel fumetto, cursore e selezione sopravvivono all'aggiornamento
  const ae = document.activeElement;
  const qFocus = ae?.id === 'qpopInput' ? [ae.selectionStart, ae.selectionEnd] : null;
  if (!paras.length) {
    art.innerHTML = `<p class="transcript-empty">${job.status === 'done' ? 'Nessun parlato riconosciuto.' : 'Il testo comparirà qui man mano che i blocchi vengono trascritti.'}</p>`;
    state.paraTimes = [];
    state.points = [];
    player.setMarks([]);
    renderPointsPill();
    return;
  }
  let html = '';
  let lastChunk = -1;
  paras.forEach((p, i) => {
    if (state.tab === 'raw' && p.chunk !== lastChunk && job.chunks.length > 1) {
      const c = job.chunks[p.chunk];
      html += `<p class="chunk-label">Blocco ${p.chunk + 1}, da ${fmtTime(c.start, long)} a ${fmtTime(c.end, long)}</p>`;
      lastChunk = p.chunk;
    }
    const ts = p.t !== null && p.t !== undefined
      ? `<button type="button" class="ts" data-t="${p.t}" aria-label="Ascolta da ${fmtTime(p.t, long)}">${fmtTime(p.t, long)}</button>` : '';
    html += paraHtml(p, i, ts);
  });
  art.innerHTML = html;

  // Tempi effettivi (i paragrafi senza tempo ereditano il precedente) e punti da verificare,
  // uno per ogni [?] o [incomprensibile], con il momento stimato in cui cade nell'audio.
  let last = 0;
  state.paraTimes = paras.map(p => (last = p.t ?? last));
  state.points = [];
  paras.forEach((p, i) => marksIn(p.text).forEach((m, k) => state.points.push({ i, k, t: pointTime(i, m.index) })));
  if (state.pointsJob !== job.id) { state.pointsJob = job.id; state.pointCursor = -1; state.pointsSeen = false; }
  player.setMarks(state.tab === 'revised' ? state.points.map(pt => ({ t: pt.t, kind: 'uncertain' })) : []);
  renderPointsPill();
  state.nowIdx = undefined; // testo ridisegnato: l'evidenziazione del paragrafo in ascolto va rimessa
  highlightNow(player.currentTime);
  if (/\$[^$]+\$/.test(art.textContent)) renderMath(art);
  // Fumetto o editor aperti prima dell'aggiornamento: si rimettono al loro posto.
  if (state.qpop && state.tab === 'revised') attachQpop(qFocus);
  if (state.search?.q) applySearch({ keep: true });
}

/**
 * Istante stimato di un punto nel paragrafo i (offset = posizione nel testo): i tempi sono per
 * paragrafo, quindi si interpola tra il suo inizio e quello del successivo, oppure si stima
 * dalla velocità del parlato (~15 caratteri al secondo) se l'intervallo contiene una pausa.
 */
function pointTime(i, offset) {
  const p = state.paras[i];
  const t0 = state.paraTimes[i] || 0;
  let t1 = null;
  for (let j = i + 1; j < state.paraTimes.length; j++) if (state.paraTimes[j] > t0) { t1 = state.paraTimes[j]; break; }
  const spoken = Math.max(4, p.text.length / 15);
  const span = t1 !== null && t1 - t0 <= spoken * 2 + 10 ? t1 - t0 : spoken;
  return t0 + (offset / Math.max(1, p.text.length)) * span;
}

// ---- Nuvoletta "punti da verificare": nella barra delle schede e, quando quella esce
// dallo schermo, una copia identica che resta sopra il lettore.
function pointsLabel() {
  const n = state.points?.length || 0;
  if (!n) return 'Tutto verificato ✓';
  const cur = state.qpop ? state.points.findIndex(p => p.i === state.qpop.i && p.k === state.qpop.k) : -1;
  return cur >= 0 ? `${cur + 1} di ${n} da verificare` : `${n} ${n === 1 ? 'punto' : 'punti'} da verificare`;
}

function renderPointsPill() {
  const n = state.points?.length || 0;
  const show = state.tab === 'revised' && !state.editing && (n > 0 || state.justDone);
  const label = pointsLabel();
  for (const id of ['uncertainBtn', 'uncertainFloat']) {
    $(id).textContent = label;
    $(id).classList.toggle('done', !n);
  }
  $('uncertainBtn').hidden = !show;
  $('uncertainFloat').hidden = !show || state.tabsVisible !== false;
}

state.tabsVisible = true;
new IntersectionObserver(entries => {
  for (const e of entries) state.tabsVisible = e.isIntersecting;
  renderPointsPill();
}, { threshold: 0.6 }).observe($('uncertainBtn'));

function stepPoint(dir = 1) {
  const pts = state.points || [];
  if (!pts.length) return;
  let next;
  if (state.qpop) {
    const cur = pts.findIndex(p => p.i === state.qpop.i && p.k === state.qpop.k);
    next = cur < 0 ? 0 : (cur + dir + pts.length) % pts.length;
  } else next = ((state.pointCursor ?? -1) + dir + pts.length) % pts.length;
  openPoint(pts[next].i, pts[next].k);
}
for (const id of ['uncertainBtn', 'uncertainFloat']) $(id).addEventListener('click', () => stepPoint(1));

// ---- Fumetto su un punto da verificare: riascolto in ripetizione e correzione rapida.
function openPoint(i, k, { scroll = true, autoplay = true } = {}) {
  if (state.tab !== 'revised') return;
  const pts = state.points || [];
  const idx = pts.findIndex(p => p.i === i && p.k === k);
  if (idx < 0) return;
  closeParaEditor(false);
  state.pointCursor = idx;
  state.pointsSeen = true;
  const m = marksIn(state.paras[i].text)[k];
  const t = pts[idx].t;
  const a = Math.max(0, t - 3);
  state.qpop = { i, k, a, b: Math.max(a + 15, t + 6), draft: m.kind === 'unsure' ? m.words : '' };
  attachQpop();
  renderPointsPill();
  const el = $('transcript').querySelector(`.para[data-i="${i}"]`);
  if (scroll) el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  player.setLoop(state.qpop.a, state.qpop.b);
  if (autoplay) player.seek(state.qpop.a, true);
}

function attachQpop(restoreSel = null) {
  const q = state.qpop;
  const para = $('transcript').querySelector(`.para[data-i="${q.i}"]`);
  const m = para && marksIn(state.paras[q.i]?.text || '')[q.k];
  if (!m) { closePoint(); return; }
  const long = (player.duration || 0) >= 3600;
  const n = state.points.length;
  const idx = state.points.findIndex(p => p.i === q.i && p.k === q.k);
  const unsure = m.kind === 'unsure';
  let box = $('qpop');
  const sel = restoreSel || (document.activeElement?.id === 'qpopInput' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null);
  if (!box) { box = document.createElement('div'); box.id = 'qpop'; box.className = 'qpop'; box.setAttribute('role', 'group'); }
  box.setAttribute('aria-label', `Punto da verificare ${idx + 1} di ${n}`);
  box.innerHTML = `
    <div class="qpop-head">
      <span class="qpop-n">${idx + 1} di ${n}</span>
      <span class="qpop-loop" title="Tratto in ripetizione">↻ ${fmtTime(q.a, long)}–${fmtTime(q.b, long)}</span>
      <button type="button" class="qpop-x" data-q="close" aria-label="Chiudi">×</button>
    </div>
    <div class="qpop-audio">
      <button type="button" data-q="earlier" aria-label="Sposta il tratto 5 secondi prima">−5</button>
      <button type="button" class="qpop-play" data-q="play">${player.playing ? 'Pausa' : '▶ Riascolta'}</button>
      <button type="button" data-q="later" aria-label="Sposta il tratto 5 secondi dopo">+5</button>
    </div>
    <div class="qpop-fix">
      <input id="qpopInput" type="text" spellcheck="true" autocomplete="off" value="${esc(q.draft)}" placeholder="${unsure ? 'Testo corretto' : 'Cosa si sente?'}" aria-label="Correzione">
      <button type="button" class="primary" data-q="apply">Correggi</button>
    </div>
    <div class="qpop-actions">
      <button type="button" data-q="ok">${unsure ? '✓ Va bene così' : 'Lascia incomprensibile'}</button>
      <button type="button" data-q="para">¶ Modifica paragrafo</button>
    </div>`;
  para.after(box);
  para.classList.add('has-qpop');
  $('transcript').querySelectorAll('mark.active').forEach(x => x.classList.remove('active'));
  para.querySelector(`mark[data-k="${q.k}"]`)?.classList.add('active');
  if (sel) { const inp = $('qpopInput'); inp.focus({ preventScroll: true }); inp.setSelectionRange(...sel); }
}

function closePoint(stopAudio = true) {
  if (!state.qpop) return;
  state.qpop = null;
  $('qpop')?.remove();
  $('transcript').querySelectorAll('.has-qpop').forEach(x => x.classList.remove('has-qpop'));
  $('transcript').querySelectorAll('mark.active').forEach(x => x.classList.remove('active'));
  player.clearLoop();
  if (stopAudio) player.pause();
  renderPointsPill();
}

player.onTime(() => {
  const b = document.querySelector('#qpop .qpop-play');
  if (b) { const txt = player.playing ? 'Pausa' : '▶ Riascolta'; if (b.textContent !== txt) b.textContent = txt; }
});

/** Applica una modifica al paragrafo i (testo nuovo, o più paragrafi se ci sono righe vuote). */
async function saveParagraph(i, text) {
  const id = state.jobId;
  const job = await store.getJob(id);
  if (!job) return;
  const base = job.edited?.paragraphs?.map(p => ({ t: p.t, text: p.text })) || lectureParagraphs(job, 'revised').map(p => ({ t: p.t, text: p.text }));
  if (!base[i]) return;
  // A capo semplici diventano spazi, tranne nei paragrafi con blocchi di codice o tabelle
  const parts = splitParagraphs(text).map(x => (richSegments(x).some(g => g.type !== 'text') ? x : x.replace(/\s*\n\s*/g, ' ')));
  base.splice(i, 1, ...parts.map((x, n) => ({ t: n === 0 ? base[i].t : null, text: x })));
  await store.updateJob(id, j => {
    // "partial": modifiche a singoli paragrafi, che non nascondono gli avvisi sui blocchi
    j.edited = { paragraphs: base, at: Date.now(), partial: j.edited ? !!j.edited.partial : true };
  });
  const fresh = await store.getJob(id);
  renderLecture(fresh);
  sync.run();
  scheduleFileUpdate(fresh);
}

async function resolvePoint(replacement) {
  const q = state.qpop;
  if (!q) return;
  const before = state.points.findIndex(p => p.i === q.i && p.k === q.k);
  const text = resolveMark(state.paras[q.i].text, q.k, replacement);
  state.qpop = null;
  $('qpop')?.remove();
  await saveParagraph(q.i, text);
  // Si passa da soli al punto successivo (che ora ha preso il posto di quello risolto).
  const pts = state.points || [];
  if (pts.length) {
    const nx = pts[Math.min(before, pts.length - 1)] && before < pts.length ? pts[before] : pts[0];
    openPoint(nx.i, nx.k);
  } else {
    player.clearLoop();
    player.pause();
    state.justDone = true;
    renderPointsPill();
    toast('Tutti i punti verificati');
    setTimeout(() => { state.justDone = false; renderPointsPill(); }, 4000);
  }
}

$('transcript').addEventListener('click', async e => {
  const ts = e.target.closest('.ts');
  if (ts) { player.seek(Number(ts.dataset.t), true); return; }
  const mark = e.target.closest('mark[data-k]');
  if (mark && state.tab === 'revised') {
    const i = Number(mark.closest('.para').dataset.i), k = Number(mark.dataset.k);
    if (state.qpop?.i === i && state.qpop?.k === k) { closePoint(); return; }
    openPoint(i, k, { scroll: false });
    return;
  }
  const q = e.target.closest('#qpop [data-q]');
  if (!q || !state.qpop) return;
  const st = state.qpop;
  switch (q.dataset.q) {
    case 'close': closePoint(); break;
    case 'play':
      if (player.playing) player.pause();
      else { player.setLoop(st.a, st.b); const t = player.currentTime; await player.seek(t >= st.a && t < st.b ? t : st.a, true); }
      break;
    case 'earlier': case 'later': {
      const d = q.dataset.q === 'earlier' ? -5 : 5;
      st.a = Math.max(0, st.a + d); st.b = Math.max(st.a + 5, st.b + d);
      player.setLoop(st.a, st.b);
      await player.seek(st.a, true);
      attachQpop();
      break;
    }
    case 'apply': await resolvePoint($('qpopInput').value); break;
    case 'ok': await resolvePoint(null); break;
    case 'para': openParaEditor(st.i, { keepLoop: true }); break;
  }
});
$('transcript').addEventListener('input', e => { if (e.target.id === 'qpopInput' && state.qpop) state.qpop.draft = e.target.value; });
$('transcript').addEventListener('keydown', async e => {
  if (e.target.id === 'qpopInput') {
    if (e.key === 'Enter') { e.preventDefault(); await resolvePoint(e.target.value); }
    else if (e.key === 'Escape') { e.preventDefault(); closePoint(); }
    return;
  }
  const mark = e.target.closest?.('mark[data-k]');
  if (mark && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); mark.click(); }
});

// ---- Modifica di un solo paragrafo: doppio clic (o doppio tocco) sul paragrafo, oppure dal fumetto.
$('transcript').addEventListener('dblclick', e => {
  if (e.target.closest('#qpop, .pedit, .ts, mark')) return;
  const para = e.target.closest('.para');
  if (!para || state.tab !== 'revised') return;
  window.getSelection()?.removeAllRanges();
  openParaEditor(Number(para.dataset.i));
});

// Doppio tocco sul telefono (alcuni browser non generano "dblclick" dal tocco).
let lastTap = null;
$('transcript').addEventListener('pointerup', e => {
  if (e.pointerType !== 'touch' || e.target.closest('#qpop, .pedit, .ts, mark')) return;
  const para = e.target.closest('.para');
  if (!para || state.tab !== 'revised') { lastTap = null; return; }
  const now = Date.now();
  if (lastTap && lastTap.para === para && now - lastTap.at < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 30) {
    lastTap = null;
    window.getSelection()?.removeAllRanges();
    openParaEditor(Number(para.dataset.i));
  } else lastTap = { para, at: now, x: e.clientX, y: e.clientY };
});

async function openParaEditor(i, { keepLoop = false } = {}) {
  if (state.pedit?.i === i) return;
  const job = await store.getJob(state.jobId);
  if (!job || job.status !== 'done') { toast('Potrai modificare il testo quando l\'elaborazione sarà finita.'); return; }
  const loop = keepLoop && state.qpop ? { a: state.qpop.a, b: state.qpop.b } : null;
  closePoint(false);
  if (!keepLoop) player.clearLoop();
  closeParaEditor(false);
  const para = $('transcript').querySelector(`.para[data-i="${i}"]`);
  if (!para) return;
  const long = (player.duration || 0) >= 3600;
  const t = state.paraTimes[i] || 0;
  state.pedit = { i, loop };
  if (loop) player.setLoop(loop.a, loop.b); // si continua a riascoltare lo stesso tratto
  const box = document.createElement('div');
  box.className = 'pedit';
  box.id = 'pedit';
  box.innerHTML = `
    <div class="pedit-head"><span>Paragrafo da ${fmtTime(t, long)}</span>${loop ? `<span class="qpop-loop">↻ ${fmtTime(loop.a, long)}–${fmtTime(loop.b, long)}</span>` : ''}</div>
    <textarea id="peditText" spellcheck="true" aria-label="Testo del paragrafo"></textarea>
    <div class="pedit-bar">
      <div class="qpop-audio">
        <button type="button" data-pe="back" aria-label="Indietro 5 secondi">−5</button>
        <button type="button" class="qpop-play" data-pe="play">${player.playing ? 'Pausa' : '▶ Ascolta'}</button>
        <button type="button" data-pe="fwd" aria-label="Avanti 5 secondi">+5</button>
      </div>
      <div class="pedit-save">
        <button type="button" class="quiet" data-pe="cancel">Annulla</button>
        <button type="button" class="primary" data-pe="save">Salva</button>
      </div>
    </div>
    <div class="pedit-redo-row">
      <button type="button" class="quiet pedit-redo" data-pe="rereview">↻ Fai rivedere a Gemini questo paragrafo</button>
      ${modeSelect('peditMode')}
    </div>
    <p class="pedit-wait" id="peditWait" hidden></p>
    <div class="pedit-proposal" id="peditProposal" hidden></div>
    <p class="help">Una riga vuota divide il paragrafo in due. Su PC: Ctrl+Invio salva, Esc annulla.</p>`;
  para.hidden = true;
  para.after(box);
  const ta = $('peditText');
  ta.value = state.paras[i].text;
  const fit = () => { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight + 4}px`; };
  ta.addEventListener('input', fit);
  fit();
  ta.focus({ preventScroll: true });
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  renderPointsPill();
}

function closeParaEditor(rerender = true) {
  if (!state.pedit) return;
  state.pedit.abort?.abort();
  const { i } = state.pedit;
  state.pedit = null;
  $('pedit')?.remove();
  const para = $('transcript').querySelector(`.para[data-i="${i}"]`);
  if (para) para.hidden = false;
  player.clearLoop();
  if (rerender) renderLecture();
}

player.onTime(() => {
  const b = document.querySelector('#pedit .qpop-play');
  if (b) { const txt = player.playing ? 'Pausa' : '▶ Ascolta'; if (b.textContent !== txt) b.textContent = txt; }
});

$('transcript').addEventListener('click', async e => {
  const b = e.target.closest('#pedit [data-pe]');
  if (!b || !state.pedit) return;
  const { i, loop } = state.pedit;
  switch (b.dataset.pe) {
    case 'cancel': closeParaEditor(); break;
    case 'save': {
      const text = $('peditText').value;
      state.pedit = null;
      if (loop) { player.clearLoop(); player.pause(); }
      await saveParagraph(i, text);
      toast(text.trim() ? 'Paragrafo salvato' : 'Paragrafo eliminato');
      break;
    }
    case 'play':
      if (player.playing) player.pause();
      else if (loop) { player.setLoop(loop.a, loop.b); await player.seek(loop.a, true); }
      else { const t = player.currentTime, t0 = state.paraTimes[i] || 0; await player.seek(t >= t0 && t < t0 + 600 && player.ready ? t : t0, true); }
      break;
    case 'back': player.skip(-5); break;
    case 'fwd': player.skip(5); break;
    case 'rereview': await rereviewCurrent(b); break;
    case 'accept': {
      const text = state.pedit.proposal;
      state.pedit = null;
      if (loop) { player.clearLoop(); player.pause(); }
      await saveParagraph(i, text);
      toast('Nuova versione salvata');
      break;
    }
    case 'edit-new': {
      $('peditText').value = state.pedit.proposal;
      $('peditText').dispatchEvent(new Event('input'));
      $('peditProposal').hidden = true;
      break;
    }
    case 'reject': $('peditProposal').hidden = true; break;
    case 'stop': state.pedit.abort?.abort(); break;
  }
});

/** Nuova revisione del paragrafo in modifica: riascolta solo il suo tratto e propone il testo, con le differenze. */
async function rereviewCurrent(btn) {
  const { i } = state.pedit;
  const job = await store.getJob(state.jobId);
  if (!job || !settings.apiKey) { toast('Manca la chiave API Gemini.'); return; }
  const mode = $('peditMode').value;
  store.device.set('reviewMode', mode);
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Recupero l\'audio del tratto…';
  const abort = new AbortController();
  state.pedit.abort = abort;
  const wait = $('peditWait');
  try {
    let audio = null;
    try { audio = await loadAudio(job.id); } catch { /* senza audio: revisione sul solo testo */ }
    btn.textContent = audio ? 'Gemini riascolta il tratto…' : 'Gemini rivede il testo (audio non disponibile)…';
    const current = $('peditText').value;
    const hhmm = t => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
    const res = await rereviewParagraph(job, i, settings, audio, {
      text: current, mode, signal: abort.signal,
      onWait: (next, deadline) => {
        wait.hidden = false;
        wait.innerHTML = `3.8 e 3.7 occupati: riprovo alle ${hhmm(next)} (al massimo fino alle ${hhmm(deadline)}). <button type="button" class="quiet" data-pe="stop">Annulla</button>`;
      },
    });
    if (!state.pedit || state.pedit.i !== i) return; // editor chiuso nel frattempo
    state.pedit.proposal = res.text;
    const long = (job.duration || 0) >= 3600;
    const diff = wordDiff(current, res.text).map(d => (d.type === 'same' ? esc(d.text) : `<${d.type}>${esc(d.text)}</${d.type}>`)).join('');
    const same = res.text.trim() === current.trim();
    const box = $('peditProposal');
    box.innerHTML = `<p class="pedit-proposal-head">${same ? 'Nessuna differenza' : 'Nuova versione'}: ${esc(res.model)}${res.withAudio ? `, riascoltando ${fmtTime(res.from, long)}–${fmtTime(res.to, long)}` : ', solo sul testo'}</p>
      ${same ? '' : `<p class="diff">${diff}</p>`}
      <div class="pedit-proposal-actions">
        ${same ? '' : '<button type="button" class="primary" data-pe="accept">Accetta</button><button type="button" data-pe="edit-new">Modifica</button>'}
        <button type="button" class="quiet" data-pe="reject">${same ? 'Chiudi' : 'Tieni la vecchia'}</button>
      </div>`;
    box.hidden = false;
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e) {
    if (e.name !== 'AbortError') toast(e.status !== undefined ? explainError(e) : e.message);
  } finally {
    btn.disabled = false;
    btn.textContent = label;
    wait.hidden = true;
    if (state.pedit) state.pedit.abort = null;
  }
}

/** Scelta dei modelli per le revisioni chieste a mano (si ricorda l'ultima usata). */
function modeSelect(id) {
  const m = store.device.get('reviewMode', 'best');
  return `<select id="${id}" class="mode-select" aria-label="Modelli da usare">
    <option value="best"${m === 'best' ? ' selected' : ''}>Modelli migliori disponibili (3.8 → 3.5)</option>
    <option value="strong"${m === 'strong' ? ' selected' : ''}>Solo 3.8 e 3.7 (riprova fino a 30 min)</option>
  </select>`;
}
$('transcript').addEventListener('keydown', e => {
  if (e.target.id !== 'peditText') return;
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); document.querySelector('#pedit [data-pe="save"]').click(); }
  else if (e.key === 'Escape') { e.preventDefault(); closeParaEditor(); }
});

// Dopo una correzione il .md nella cartella del PC si aggiorna da solo (se c'è già o se il
// salvataggio automatico è attivo); quello su Drive lo aggiorna la sincronizzazione.
let fileTimer;
function scheduleFileUpdate(job) {
  clearTimeout(fileTimer);
  fileTimer = setTimeout(async () => {
    try {
      const handle = await folderFor(job);
      if (!handle || (await handle.queryPermission({ mode: 'readwrite' })) !== 'granted') return;
      const name = `${safeFileName(job.title)}.md`;
      const exists = await handle.getFileHandle(name).then(() => true, () => false);
      if (exists || store.device.get('folderAuto', false)) await writeToFolder(await store.getJob(job.id), handle, false);
    } catch (err) { console.warn(err); }
  }, 2500);
}

// ====================================================================
// Ricerca: nella lezione aperta (evidenziando le occorrenze) e in tutte le lezioni del corso
// ====================================================================

function clearHits() {
  for (const m of $('transcript').querySelectorAll('mark.hit')) {
    const parent = m.parentNode;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    parent.removeChild(m);
    parent.normalize();
  }
}

/**
 * Evidenzia i risultati di state.search.q nel testo mostrato: prima le frasi esatte (senza distinguere
 * maiuscole e accenti), poi i risultati "simili" (parole in altro ordine, altre forme, errori di battitura).
 * Ogni risultato è un gruppo di evidenziazioni (più parole); st.hits contiene i gruppi.
 */
function applySearch({ keep = false, para = null } = {}) {
  const st = state.search;
  if (!st) return;
  clearHits();
  st.hits = [];
  const Q = makeQuery(st.q);
  if (Q.fq.length >= 2) {
    const exact = [], similar = [];
    const blocks = $('transcript').querySelectorAll('.para');
    for (const block of blocks.length ? blocks : [$('transcript')]) {
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
        acceptNode: n => (n.parentElement.closest('.ts, .katex, #qpop, .pedit, .chunk-label, script, style') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
      });
      const nodes = [];
      let text = '';
      while (walker.nextNode()) { nodes.push({ node: walker.currentNode, at: text.length }); text += walker.currentNode.data; }
      const groups = matchText(text, Q);
      if (!groups.length) continue;
      // Intervalli da evidenziare, dal fondo: così spezzare un nodo non sposta quelli ancora da fare
      const wraps = [];
      groups.forEach((g, gi) => g.spans.forEach(([a, b]) => wraps.push({ a, b, gi })));
      wraps.sort((x, y) => y.a - x.a);
      const marksOf = groups.map(() => []);
      for (const { a, b, gi } of wraps) {
        const k = nodes.findLastIndex(n => n.at <= a);
        if (k < 0) continue;
        const { node, at } = nodes[k];
        const s0 = a - at, e0 = Math.min(b - at, node.data.length);
        if (e0 <= s0) continue;
        const mid = node.splitText(s0);
        mid.splitText(e0 - s0);
        const mark = document.createElement('mark');
        mark.className = groups[gi].exact ? 'hit' : 'hit similar';
        mid.parentNode.insertBefore(mark, mid);
        mark.appendChild(mid);
        marksOf[gi].unshift(mark);
      }
      groups.forEach((g, gi) => { if (marksOf[gi].length) (g.exact ? exact : similar).push({ marks: marksOf[gi], exact: g.exact }); });
    }
    st.hits = [...exact, ...similar];
    st.exactCount = exact.length;
  }
  const top = h => h.marks[0].getBoundingClientRect().top;
  if (!st.hits.length) st.cur = -1;
  else if (para !== null) {
    const k = st.hits.findIndex(h => h.marks[0].closest('.para')?.dataset.i === String(para));
    st.cur = k >= 0 ? k : 0;
  } else if (keep && st.cur >= 0) st.cur = Math.min(st.cur, st.hits.length - 1);
  else {
    // Il primo risultato esatto a partire da dove si sta leggendo (o il primo simile, se non ce ne sono)
    const pool = st.exactCount ? st.hits.slice(0, st.exactCount) : st.hits;
    const k = pool.findIndex(h => top(h) >= 80);
    st.cur = k >= 0 ? k : 0;
  }
  showHit(!keep);
}

function showHit(scroll = true) {
  const st = state.search;
  const n = st?.hits?.length || 0;
  const cur = n ? st.hits[st.cur] : null;
  $('searchCount').textContent = !st || makeQuery(st.q).fq.length < 2 ? '' : n ? `${st.cur + 1} di ${n}${cur && !cur.exact ? ' · simile' : ''}` : 'nessun risultato';
  $('searchPrev').disabled = $('searchNext').disabled = n < 2;
  st?.hits?.forEach((h, k) => h.marks.forEach(m => m.classList.toggle('now', k === st.cur)));
  if (scroll && n) cur.marks[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function openSearch(q = null, { para = null } = {}) {
  closePoint();
  state.search = state.search || { q: '', hits: [], cur: -1 };
  if (q !== null) { state.search.q = q; $('searchInput').value = q; }
  $('searchBar').hidden = false;
  if (q === null) { $('searchInput').focus(); $('searchInput').select(); }
  if (state.search.q) applySearch({ para });
}

function closeSearch() {
  if (!state.search) return;
  clearHits();
  state.search = null;
  $('searchBar').hidden = true;
  $('searchCount').textContent = '';
}

$('searchBtn').addEventListener('click', () => (state.search ? closeSearch() : openSearch()));
$('searchClose').addEventListener('click', closeSearch);
let searchTimer;
$('searchInput').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { if (state.search) { state.search.q = $('searchInput').value; applySearch(); } }, 200);
});
const stepHit = d => {
  const st = state.search;
  if (!st?.hits?.length) return;
  st.cur = (st.cur + d + st.hits.length) % st.hits.length;
  showHit();
};
$('searchNext').addEventListener('click', () => stepHit(1));
$('searchPrev').addEventListener('click', () => stepHit(-1));
$('searchInput').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); clearTimeout(searchTimer); if (state.search.q !== $('searchInput').value) { state.search.q = $('searchInput').value; applySearch(); } else stepHit(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
});

/** Risultati della ricerca in più lezioni: titolo, numero di risultati, i primi brani con il tempo. */
function searchResultsHtml(results, q) {
  if (fold(q.trim()).length < 2) return '';
  if (!results.length) return `<p class="help">Nessun risultato per «${esc(q.trim())}».</p>`;
  const total = results.reduce((n, r) => n + r.hits.length, 0);
  const exact = results.reduce((n, r) => n + (r.exact || 0), 0);
  const kinds = exact === total ? '' : exact ? ` (${exact} esatti, ${total - exact} simili)` : ' (tutti simili: nessuna corrispondenza esatta)';
  return `<p class="help">${total} ${total === 1 ? 'risultato' : 'risultati'}${kinds} in ${results.length} ${results.length === 1 ? 'lezione' : 'lezioni'}</p>` + results.map(({ job, hits }) => {
    const long = (job.duration || 0) >= 3600;
    const items = hits.slice(0, 5).map(h => {
      const s = h.snippet;
      let body = '', at = 0;
      for (const [a, b] of h.marks || [[h.off, h.off + h.len]]) { body += `${esc(s.slice(at, a))}<mark${h.exact === false ? ' class="similar"' : ''}>${esc(s.slice(a, b))}</mark>`; at = b; }
      body += esc(s.slice(at));
      return `<li><button type="button" class="sr-hit" data-id="${job.id}" data-i="${h.i}"><span class="sr-time">${fmtTime(h.t, long)}</span><span class="sr-snip">${h.pre ? '…' : ''}${body}${h.post ? '…' : ''}</span></button></li>`;
    }).join('');
    const more = hits.length > 5 ? `<button type="button" class="quiet sr-hit sr-more" data-id="${job.id}" data-i="${hits[5].i}">altri ${hits.length - 5} nella lezione</button>` : '';
    return `<div class="sr-lecture"><p class="sr-title">${esc(job.title)} <span>· ${hits.length}</span></p><ol>${items}</ol>${more}</div>`;
  }).join('');
}

async function courseJobs(course) {
  const by = j => j.recordedAt || j.createdAt || 0;
  return (await store.listJobs()).filter(j => (j.course || '') === (course || '') && (j.chunks?.some(c => c.raw) || j.edited)).sort((a, b) => by(a) - by(b));
}

$('searchCourse').addEventListener('click', async () => {
  const job = await store.getJob(state.jobId);
  const q = $('searchInput').value;
  if (!job || fold(q.trim()).length < 2) { toast('Scrivi almeno due lettere.'); return; }
  const results = searchLectures(await courseJobs(job.course), q);
  openSheet(`<p class="sheet-title">«${esc(q.trim())}» in ${job.course ? `«${esc(job.course)}»` : 'tutte le lezioni senza corso'}</p><div class="search-results sheet-results">${searchResultsHtml(results, q)}</div>`);
});

let courseSearchTimer;
$('courseSearch').addEventListener('input', () => {
  clearTimeout(courseSearchTimer);
  courseSearchTimer = setTimeout(async () => {
    const q = $('courseSearch').value;
    $('courseSearchResults').innerHTML = searchResultsHtml(searchLectures(await courseJobs(state.courseName), q), q);
  }, 250);
});

/** Da un risultato: apre la lezione, attiva la ricerca e porta al brano. */
document.addEventListener('click', async e => {
  const b = e.target.closest('.sr-hit');
  if (!b) return;
  const q = b.closest('#sheet') ? $('searchInput').value : $('courseSearch').value;
  closeSheet();
  if (state.jobId !== b.dataset.id || state.view !== 'lecture') await openLecture(b.dataset.id);
  if (state.tab !== 'revised') { state.tab = 'revised'; state.userTab = true; await renderLecture(); }
  openSearch(q, { para: Number(b.dataset.i) });
});

// ====================================================================
// Indice della lezione (su richiesta, con un modello "lite": solo testo)
// ====================================================================

state.tocBusy = new Set();

function renderToc(job) {
  const box = $('lecToc');
  const items = job.index?.items || [];
  const busy = state.tocBusy.has(job.id);
  box.hidden = (!items.length && !busy) || state.tab !== 'revised' || state.editing;
  if (box.hidden) return;
  if (busy) { box.innerHTML = '<p class="toc-busy">Creo l\'indice…</p>'; return; }
  const long = (job.duration || 0) >= 3600;
  box.innerHTML = `<details${state.tocClosed ? '' : ' open'}><summary>Indice <span>· ${items.length} argomenti</span></summary>
    <ol>${items.map(it => `<li><button type="button" class="toc-item" data-t="${it.t}"><span class="toc-time">${fmtTime(it.t, long)}</span><span>${esc(it.title)}</span></button></li>`).join('')}</ol>
    <button type="button" class="quiet toc-redo">Rigenera</button></details>`;
  box.querySelector('details').addEventListener('toggle', e => { state.tocClosed = !e.target.open; });
}

async function buildIndex(id) {
  const job = await store.getJob(id);
  if (!job) return;
  if (job.status !== 'done') { toast('L\'indice si può creare a elaborazione finita.'); return; }
  if (!settings.apiKey) { toast('Manca la chiave API Gemini.'); return; }
  state.tocBusy.add(id);
  if (state.jobId === id) renderToc(job);
  try {
    const index = await makeIndex(job, settings);
    await store.updateJob(id, j => { j.index = index; });
    state.tocClosed = false;
    sync.run();
    toast(`Indice creato (${index.items.length} argomenti)`);
  } catch (e) {
    toast(e.status !== undefined ? explainError(e) : e.message);
  } finally {
    state.tocBusy.delete(id);
    if (state.jobId === id) renderToc(await store.getJob(id));
  }
}

$('lecToc').addEventListener('click', e => {
  if (e.target.closest('.toc-redo')) { buildIndex(state.jobId); return; }
  const it = e.target.closest('.toc-item');
  if (!it) return;
  const t = Number(it.dataset.t);
  let k = 0;
  state.paraTimes.forEach((pt, j) => { if (pt <= t + 0.5) k = j; });
  const el = $('transcript').querySelector(`.para[data-i="${k}"]`);
  el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  el?.classList.remove('flash'); void el?.offsetWidth; el?.classList.add('flash');
  state.tocAway = true;
  setTimeout(() => { $('tocBack').hidden = !state.tocAway; }, 400);
});
$('tocBack').addEventListener('click', () => {
  state.tocAway = false;
  $('tocBack').hidden = true;
  $('lecToc').scrollIntoView({ behavior: 'smooth', block: 'start' });
});
new IntersectionObserver(entries => {
  if (entries.some(en => en.isIntersecting) && state.tocAway) { state.tocAway = false; $('tocBack').hidden = true; }
}, { threshold: 0.3 }).observe($('lecToc'));

// ====================================================================
// Nuova revisione di tutto il testo, e versioni precedenti
// ====================================================================

/** Testo attuale della lezione (con le correzioni a mano), da conservare prima di sostituirlo. */
const currentVersion = (j, label) => ({
  at: Date.now(), label, partial: !!j.edited?.partial,
  paragraphs: lectureParagraphs(j, 'revised').map(({ t, text }) => ({ t, text })),
});

async function startRedo(id, mode, chapter) {
  if (!settings.apiKey) { toast('Manca la chiave API Gemini.'); return; }
  await store.updateJob(id, j => {
    // Capitolo della dispensa scelto per la nuova revisione (undefined = il corso non ha dispensa)
    if (chapter !== undefined) {
      const pick = chapter && dispensa.chapterPick(courseInfo(j.course)?.dispensa, chapter);
      if (pick) j.dispensa = pick; else delete j.dispensa;
    }
    j.prevVersions = [currentVersion(j, 'prima della nuova revisione'), ...(j.prevVersions || [])].slice(0, 2);
    for (const c of j.chunks || []) {
      if (typeof c.raw === 'string' && c.raw) { delete c.revised; delete c.paragraphs; delete c.warn; delete c.ratio; delete c.reviseEngine; }
    }
    delete j.edited;
    delete j.notice;
    j.redo = { mode, at: Date.now(), until: mode === 'strong' ? Date.now() + 30 * 60_000 : null };
    j.status = 'queued'; j.error = null; j.runner = store.deviceId;
  });
  closeSearch();
  renderLecture();
  sync.run();
  runQueue();
}

async function restoreVersion(id, k) {
  await store.updateJob(id, j => {
    const v = j.prevVersions?.[k];
    if (!v) return;
    const now = currentVersion(j, 'sostituita da un ripristino');
    j.edited = { paragraphs: v.paragraphs.map(p => ({ ...p })), at: Date.now(), partial: v.partial !== false };
    j.prevVersions = [now, ...j.prevVersions.filter((_, x) => x !== k)].slice(0, 2);
    delete j.notice;
  });
  renderLecture();
  sync.run();
  toast('Versione ripristinata: quella che c\'era prima resta nei Dettagli');
}

// ====================================================================
// Dettagli dell'elaborazione (registro e riepilogo, anche a lavoro finito)
// ====================================================================

function showDetails(job, from) {
  const long = (job.duration || 0) >= 3600;
  const when = t => new Date(t).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
  const day = t => new Date(t).toLocaleDateString('it-IT', { day: 'numeric', month: 'long' });
  const mins = (a, b) => Math.max(1, Math.round((b - a) / 60000));
  const rows = [];
  if (job.duration) rows.push(`Audio di ${fmtTime(job.duration, long)}, ${job.chunks?.length || 0} ${job.chunks?.length === 1 ? 'blocco' : 'blocchi'}`);
  if (job.startedAt && job.finishedAt) rows.push(`Elaborata il ${day(job.startedAt)}, dalle ${when(job.startedAt)} alle ${when(job.finishedAt)} (${mins(job.startedAt, job.finishedAt)} min, comprese eventuali attese)`);
  const blocks = (job.chunks || []).map((c, i) => `<li>Blocco ${i + 1} (${fmtTime(c.start, long)}–${fmtTime(c.end, long)}): ${c.engine ? `trascritto con ${esc(c.engine)}` : 'non ancora trascritto'}${c.reviseEngine ? `, rivisto con ${esc(c.reviseEngine)}` : ''}</li>`).join('');
  if (job.index?.model) rows.push(`Indice creato con ${esc(job.index.model)}`);
  if (job.edited) rows.push(job.edited.partial ? 'Contiene correzioni a mano su singoli paragrafi' : 'Testo modificato a mano');
  const log = (job.log || []).join('\n');
  openSheet(`<p class="sheet-title">Dettagli: ${esc(job.title)}</p>
    <div class="details">
      ${rows.map(r => `<p>${r}</p>`).join('')}
      ${blocks ? `<ul>${blocks}</ul>` : ''}
      ${(job.prevVersions || []).length ? `<p class="details-log-title">Versioni precedenti del testo</p>${job.prevVersions.map((v, k) => `<p class="version-row"><span>${day(v.at)}, ${when(v.at)}: ${esc(v.label || '')}</span><button type="button" class="quiet" data-restore="${k}">Ripristina</button></p>`).join('')}` : ''}
      <p class="details-log-title">Registro (${job.log?.length || 0} righe)</p>
      <pre class="details-log">${esc(log) || 'Nessuna riga.'}</pre>
    </div>
    <button type="button" class="sheet-item" data-close>Chiudi</button>`, { id: job.id });
}

$('lecChecks').addEventListener('click', e => {
  const ts = e.target.closest('.ts');
  if (ts) player.seek(Number(ts.dataset.t), true);
});

function highlightNow(t) {
  const times = state.paraTimes;
  if (!times?.length || !player.ready) return;
  let lo = 0, hi = times.length - 1, idx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (times[mid] <= t + 0.3) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
  if (idx === state.nowIdx) return;
  state.nowIdx = idx;
  $('transcript').querySelectorAll('.para.now').forEach(p => p.classList.remove('now'));
  if (idx >= 0) $('transcript').querySelector(`.para[data-i="${idx}"]`)?.classList.add('now');
}
player.onTime(t => highlightNow(t));

// Formule LaTeX (KaTeX caricato solo quando serve).
let katexReady;
function renderMath(el) {
  if (!katexReady) {
    katexReady = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css';
      document.head.appendChild(css);
      const s1 = document.createElement('script');
      s1.src = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js';
      s1.onload = () => {
        const s2 = document.createElement('script');
        s2.src = 'https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js';
        s2.onload = resolve; s2.onerror = reject;
        document.head.appendChild(s2);
      };
      s1.onerror = reject;
      document.head.appendChild(s1);
    }).catch(() => { katexReady = null; });
  }
  katexReady?.then(() => {
    try { window.renderMathInElement?.(el, { delimiters: [{ left: '$$', right: '$$', display: true }, { left: '$', right: '$', display: false }], throwOnError: false }); } catch { /* lascia il testo com'è */ }
  });
}

// Titolo modificabile.
$('lecTitle').addEventListener('click', startRename);
$('lecTitle').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); startRename(); } });
function startRename() {
  const h = $('lecTitle');
  if (h.hidden) return;
  const input = document.createElement('input');
  input.className = 'title-input';
  input.value = h.textContent;
  input.setAttribute('aria-label', 'Titolo della lezione');
  h.hidden = true;
  h.after(input);
  input.focus(); input.select();
  let done = false;
  const finish = async save => {
    if (done) return; done = true;
    const v = input.value.trim();
    input.remove(); h.hidden = false;
    if (save && v && v !== h.textContent) {
      await store.updateJob(state.jobId, j => { j.title = v; });
      h.textContent = v;
      refreshList();
      sync.run();
    }
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') finish(false); });
  input.addEventListener('blur', () => finish(true));
}

// Azioni: copia, salva, condividi, modifica, elimina.
$('lecActions').addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (b && state.jobId) lectureAction(b.dataset.act, state.jobId, 'page');
});

/** Azioni su una lezione, dalla sua pagina o dal menu (pressione prolungata, tasto destro, ⋯). */
async function lectureAction(act, id, from = 'menu') {
  const job = await store.getJob(id);
  if (!job) return;
  const md = toMarkdown(job);
  const name = `${safeFileName(job.title)}.md`;
  switch (act) {
    case 'open':
      openLecture(id);
      break;
    case 'drive': {
      const fid = job.remote?.mdId || job.remote?.audioId;
      if (!fid) { toast('Questa lezione non è ancora su Drive.'); break; }
      window.open(`https://drive.google.com/file/d/${fid}/view`, '_blank', 'noopener');
      break;
    }
    case 'copy':
      try { await navigator.clipboard.writeText(md); toast('Testo copiato'); } catch { toast('Copia non riuscita'); }
      break;
    case 'index':
      if (state.jobId !== id || state.view !== 'lecture') await openLecture(id);
      if (job.index?.items?.length) { state.tocClosed = false; renderToc(job); $('lecToc').scrollIntoView({ behavior: 'smooth', block: 'start' }); }
      else await buildIndex(id);
      break;
    case 'details':
      showDetails(job, from);
      break;
    case 'redo':
      if (job.status !== 'done') { toast('Si può rivedere di nuovo a elaborazione finita.'); break; }
      openSheet(`<p class="sheet-title">Rivedi di nuovo tutto il testo</p>
        <div class="sheet-form">
          <p class="help">Gemini rivede di nuovo ogni blocco riascoltando l'audio, partendo dalla trascrizione grezza. Il testo attuale, con le tue correzioni a mano, resta salvato: lo ripristini da <b>Dettagli</b>.</p>
          <label for="redoMode">Modelli</label>
          ${modeSelect('redoMode')}
          <p class="help">"Solo 3.8 e 3.7" aspetta che uno dei due sia libero; se dopo 30 minuti non lo è, si ferma e lascia il testo com'era.</p>
          ${courseInfo(job.course)?.dispensa ? `<label for="redoChapter">Capitolo della dispensa</label>
          <select id="redoChapter">${chapterOptions(courseInfo(job.course).dispensa, job.dispensa?.n ?? null)}</select>` : ''}
        </div>
        <button type="button" class="sheet-item" data-redo-go>Avvia la nuova revisione</button>
        <button type="button" class="sheet-item" data-close>Annulla</button>`, { id });
      break;
    case 'save': {
      const handle = await folderFor(job);
      if (handle && await writeToFolder(job, handle, true)) { toast(`Salvata in ${handle.name}/${name}`); break; }
      download(name, md);
      break;
    }
    case 'share': {
      const file = new File([md], name, { type: 'text/markdown' });
      try {
        if (navigator.canShare?.({ files: [file] })) await navigator.share({ files: [file], title: job.title });
        else {
          const txt = new File([md], name.replace(/\.md$/, '.txt'), { type: 'text/plain' });
          if (navigator.canShare?.({ files: [txt] })) await navigator.share({ files: [txt], title: job.title });
          else await navigator.share({ title: job.title, text: md });
        }
      } catch (err) { if (err.name !== 'AbortError') toast('Condivisione non riuscita'); }
      break;
    }
    case 'rename':
      if (from === 'page') { startRename(); break; }
      openSheet(`
        <form class="sheet-form" data-form="rename">
          <label for="sheetInput">Nuovo titolo</label>
          <input id="sheetInput" value="${esc(job.title)}">
          <div class="form-actions"><button type="submit" class="primary">Rinomina</button><button type="button" class="quiet" data-close>Annulla</button></div>
        </form>`, { id, keep: true });
      $('sheetInput').select();
      break;
    case 'date':
      openSheet(`
        <form class="sheet-form" data-form="date">
          <label for="sheetDate">Data della lezione</label>
          <input type="date" id="sheetDate" value="${dateInputValue(job.recordedAt || job.createdAt)}">
          <div class="form-actions"><button type="submit" class="primary">Salva</button><button type="button" class="quiet" data-close>Annulla</button></div>
        </form>`, { id, keep: true });
      $('sheetDate').focus();
      break;
    case 'reorder':
      startReorder(job.course || '');
      break;
    case 'move':
      if (from === 'page') {
        await fillMoveSelect(job);
        $('moveRow').hidden = !$('moveRow').hidden;
        if (!$('moveRow').hidden) $('moveSel').focus();
        break;
      }
      openSheet(`<p class="sheet-title">Sposta in</p>` +
        ['', ...allCourseNames(await store.listJobs())].map(c => `<button type="button" class="sheet-item" data-move="${esc(c)}"${c === (job.course || '') ? ' aria-current="true"' : ''}>${esc(c || 'Senza corso')}</button>`).join(''), { id, keep: true });
      break;
    case 'edit':
      if (state.jobId !== id || state.view !== 'lecture') await openLecture(id);
      closeParaEditor(false);
      state.editing = true;
      $('editor').value = toEditable(await store.getJob(id));
      $('resetEdit').hidden = !job.edited;
      renderLecture();
      $('editor').focus();
      break;
    case 'resume':
      await store.updateJob(id, j => { j.status = 'queued'; j.runner = store.deviceId; j.error = null; j.retryAt = null; });
      runQueue();
      toast('Elaborazione ripresa');
      break;
    case 'delete': {
      const onDrive = !!(job._sync?.dataId || job.remote?.audioId);
      const msg = onDrive
        ? `Eliminare "${job.title}"? Testo e audio vanno nel cestino di Google Drive (recuperabili per 30 giorni).`
        : `Eliminare "${job.title}" da questo dispositivo?`;
      if (!confirm(msg)) return;
      if (onDrive && !drive.connected) {
        try { await drive.connect(); } catch (err) { toast(`Collega Drive per eliminare anche lì: ${err.message}`, 4000); return; }
      }
      if (state.runner?.id === job.id) state.runner.abort.abort();
      try { await sync.removeRemote(job); } catch (err) { toast(`Drive: ${err.message}`, 4000); return; }
      await store.removeJob(job.id);
      if (state.jobId === job.id) show('home');
      renderList();
      toast('Lezione eliminata');
      break;
    }
  }
}

// ---------- Menu della lezione ----------

function openSheet(html, { id, x, y, keep = false } = {}) {
  const sheet = $('sheet');
  sheet.innerHTML = html;
  sheet.dataset.id = id || '';
  sheet.hidden = false;
  $('sheetBackdrop').hidden = false;
  const desktop = x !== undefined;
  sheet.classList.toggle('popover', desktop);
  $('sheetBackdrop').classList.toggle('clear', desktop);
  if (desktop) {
    const r = sheet.getBoundingClientRect();
    sheet.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
    sheet.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  } else if (!keep) {
    sheet.style.left = sheet.style.top = '';
  }
  if (!keep) sheet.querySelector('button')?.focus({ preventScroll: true });
}

function closeSheet() {
  $('sheet').hidden = true;
  $('sheetBackdrop').hidden = true;
}

async function openLectureMenu(id, pos = {}) {
  const job = await store.getJob(id);
  if (!job) return;
  const hasText = (job.chunks || []).some(c => c.raw) || !!job.edited;
  const canResume = ['error', 'paused', 'waiting'].includes(job.status);
  const items = [
    ['open', 'Apri'],
    ...(canResume ? [['resume', 'Riprendi elaborazione']] : []),
    ['rename', 'Rinomina'],
    ['date', 'Cambia data'],
    ['move', 'Sposta in un altro corso'],
    ['reorder', 'Riordina'],
    ...(hasText ? [['edit', 'Modifica testo'], ...(job.status === 'done' ? [['index', job.index ? 'Indice' : 'Crea indice']] : []), ['copy', 'Copia testo'], ['save', 'Salva .md'], ...(navigator.share ? [['share', 'Condividi']] : [])] : []),
    ...(job.status === 'done' && hasText ? [['redo', 'Rivedi di nuovo tutto il testo']] : []),
    ['details', 'Dettagli elaborazione'],
    ...(job.remote?.mdId || job.remote?.audioId ? [['drive', 'Apri su Drive']] : []),
    ['delete', 'Elimina'],
  ];
  if ('vibrate' in navigator && pos.x === undefined) navigator.vibrate?.(12);
  openSheet(`<p class="sheet-title">${esc(job.title)}</p>` +
    items.map(([a, label]) => `<button type="button" class="sheet-item${a === 'delete' ? ' danger' : ''}" data-act="${a}">${label}</button>`).join(''),
  { id, ...pos });
}

$('sheetBackdrop').addEventListener('click', closeSheet);
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('sheet').hidden) closeSheet(); });
$('sheet').addEventListener('click', async e => {
  const id = $('sheet').dataset.id;
  if (e.target.closest('[data-close]')) { closeSheet(); return; }
  const mv = e.target.closest('[data-move]');
  if (mv) {
    closeSheet();
    await moveLecture(id, mv.dataset.move);
    return;
  }
  if (e.target.closest('[data-redo-go]')) {
    const mode = $('redoMode').value;
    const chapter = $('redoChapter') ? Number($('redoChapter').value) || null : undefined;
    store.device.set('reviewMode', mode);
    closeSheet();
    await startRedo(id, mode, chapter);
    return;
  }
  const rs = e.target.closest('[data-restore]');
  if (rs) {
    closeSheet();
    await restoreVersion(id, Number(rs.dataset.restore));
    return;
  }
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  if (!['rename', 'move', 'date'].includes(act)) closeSheet();
  lectureAction(act, id, 'menu');
});
$('sheet').addEventListener('submit', async e => {
  e.preventDefault();
  const id = $('sheet').dataset.id;
  if (e.target.dataset.form === 'date') {
    const d = $('sheetDate')?.value;
    closeSheet();
    if (!d) return;
    await store.updateJob(id, j => { j.recordedAt = new Date(`${d}T12:00:00`).getTime(); });
    if (state.jobId === id) renderLecture();
    refreshList();
    if (state.view === 'course') openCourse(state.courseName, { push: false });
    sync.run();
    toast('Data aggiornata');
    return;
  }
  const v = $('sheetInput')?.value.trim();
  closeSheet();
  if (!v) return;
  await store.updateJob(id, j => { j.title = v; });
  if (state.jobId === id) $('lecTitle').textContent = v;
  refreshList();
  sync.run();
  toast('Lezione rinominata');
});

// Pressione prolungata (telefono), tasto destro e pulsante ⋯ (PC) sulle righe delle lezioni.
let pressTimer = null, pressStart = null, suppressClick = false, menuFrom = 'lectureList';
function bindRowMenus(container) {
  container.addEventListener('pointerdown', e => {
    suppressClick = false; // nuovo gesto
    menuFrom = container.id;
    const row = e.target.closest('.row-btn');
    if (!row || e.pointerType === 'mouse' || row.closest('.reordering')) return;
    pressStart = { x: e.clientX, y: e.clientY };
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      suppressClick = true;
      openLectureMenu(row.dataset.id);
    }, 480);
  });
  const cancel = e => {
    if (!pressTimer) return;
    if (e.type === 'pointermove' && pressStart && Math.hypot(e.clientX - pressStart.x, e.clientY - pressStart.y) < 10) return;
    clearTimeout(pressTimer);
    pressTimer = null;
  };
  container.addEventListener('pointermove', cancel);
  container.addEventListener('pointerup', cancel);
  container.addEventListener('pointercancel', cancel);
  container.addEventListener('contextmenu', e => {
    const row = e.target.closest('.row-btn');
    if (!row) return;
    e.preventDefault();
    menuFrom = container.id;
    if (row.closest('.reordering')) return;
    if (suppressClick) return; // il menu è già aperto dalla pressione prolungata
    const touch = e.pointerType ? e.pointerType !== 'mouse' : !matchMedia('(pointer: fine)').matches;
    openLectureMenu(row.dataset.id, touch ? {} : { x: e.clientX, y: e.clientY });
  });
  container.addEventListener('click', e => {
    if (suppressClick) { e.stopImmediatePropagation(); e.preventDefault(); suppressClick = false; return; }
    // In modalità riordino le righe non si aprono: si spostano con la maniglia.
    if (e.target.closest('.reordering') && !e.target.closest('[data-reorder-done]')) {
      if (e.target.closest('.row-btn, .row-more')) { e.stopImmediatePropagation(); e.preventDefault(); }
      return;
    }
    const more = e.target.closest('.row-more');
    if (more) {
      menuFrom = container.id;
      e.stopImmediatePropagation();
      const r = more.getBoundingClientRect();
      openLectureMenu(more.dataset.id, { x: r.left - 160, y: r.bottom + 4 });
    }
  }, true);
}
bindRowMenus($('lectureList'));
bindRowMenus($('courseLectures'));

// --------------------------------------------------------------------
// Riordino delle lezioni di un corso: "Riordina" nel menù, poi si trascina la maniglia ≡.
// L'ordine si salva come "rank" (0 = in cima) su tutte le lezioni del corso; una lezione
// nuova non ha rank e quindi va in cima. Cambiando corso il rank si azzera.
// --------------------------------------------------------------------

/** Lista (ol) del corso nel contenitore in cui si sta riordinando. */
function reorderList() {
  const r = state.reorder;
  if (!r) return null;
  if (r.where === 'courseLectures') return state.view === 'course' && state.courseName === r.course ? $('courseLectures').querySelector('ol') : null;
  const folder = [...$('lectureList').querySelectorAll('.folder')].find(f => f.dataset.course === r.course);
  return folder?.querySelector('ol.lectures') || null;
}

function startReorder(course) {
  const where = menuFrom === 'courseLectures' && state.view === 'course' && state.courseName === course ? 'courseLectures' : 'lectureList';
  state.reorder = { course, where };
  if (where === 'lectureList') {
    const closed = new Set(store.device.get('closedFolders', []));
    if (closed.delete(course)) store.device.set('closedFolders', [...closed]);
    if (!isWide()) { show('home'); history.pushState({ v: 'home' }, ''); }
    renderList(); // riapplica la modalità dopo il disegno
  } else applyReorder();
}

function applyReorder() {
  const ol = reorderList();
  if (!ol) return;
  ol.closest('.folder')?.setAttribute('data-open', 'true');
  ol.classList.add('reordering');
  for (const li of ol.children) {
    if (li.querySelector('.drag-handle')) continue;
    const id = li.querySelector('.row-btn')?.dataset.id;
    li.insertAdjacentHTML('afterbegin', `<button type="button" class="drag-handle" data-id="${id}" aria-label="Sposta ${esc(li.querySelector('.l-title')?.textContent || '')}: trascina, oppure frecce su e giù">≡</button>`);
  }
  if (!ol.previousElementSibling?.classList.contains('reorder-bar')) {
    ol.insertAdjacentHTML('beforebegin', `<div class="reorder-bar"><span>Trascina <b>≡</b> per cambiare l'ordine</span><button type="button" class="primary" data-reorder-done>Fine</button></div>`);
  }
  ol.closest('.folder, #courseLectures')?.scrollIntoView({ block: 'nearest' });
}

function stopReorder() {
  state.reorder = null;
  renderList();
  if (state.view === 'course') openCourse(state.courseName, { push: false });
}

async function saveOrder(ol) {
  const ids = [...ol.querySelectorAll(':scope > li .row-btn')].map(b => b.dataset.id);
  let changed = false;
  for (let k = 0; k < ids.length; k++) {
    const j = await store.getJob(ids[k]);
    if (j && j.rank !== k) { await store.updateJob(ids[k], x => { x.rank = k; }); changed = true; }
  }
  if (changed) sync.run();
}

function scrollParent(el) {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p;
  }
  return document.scrollingElement;
}

for (const box of [$('lectureList'), $('courseLectures')]) {
  box.addEventListener('click', e => {
    if (e.target.closest('[data-reorder-done]')) { e.stopPropagation(); stopReorder(); }
  });
  box.addEventListener('pointerdown', e => {
    const h = e.target.closest('.drag-handle');
    if (!h) return;
    e.preventDefault();
    const li = h.closest('li'), ol = li.parentElement;
    const scroller = scrollParent(ol);
    h.setPointerCapture(e.pointerId);
    li.classList.add('dragging');
    state.dragging = true;
    let y = e.clientY, raf = 0;
    const place = () => {
      // Si sposta la riga oltre la vicina quando il dito ne supera la metà.
      const prev = li.previousElementSibling, next = li.nextElementSibling;
      // (si spostano le vicine, non la riga trascinata: spostarla nel DOM le farebbe perdere il dito)
      if (prev && y < prev.getBoundingClientRect().top + prev.offsetHeight / 2) li.after(prev);
      else if (next && y > next.getBoundingClientRect().top + next.offsetHeight / 2) li.before(next);
    };
    const edge = () => {
      const top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
      const bottom = scroller === document.scrollingElement ? innerHeight : scroller.getBoundingClientRect().bottom;
      const v = y < top + 56 ? -10 : y > bottom - 56 ? 10 : 0;
      if (v) { scroller.scrollBy(0, v); place(); }
      raf = requestAnimationFrame(edge);
    };
    raf = requestAnimationFrame(edge);
    const pid = e.pointerId;
    const move = ev => { if (ev.pointerId === pid) { y = ev.clientY; place(); } };
    const end = async ev => {
      if (ev.pointerId !== pid) return;
      cancelAnimationFrame(raf);
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      li.classList.remove('dragging');
      state.dragging = false;
      await saveOrder(ol);
      if (state.refreshAfterDrag) { state.refreshAfterDrag = false; refreshList(); }
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
  });
  box.addEventListener('keydown', async e => {
    const h = e.target.closest('.drag-handle');
    if (!h || !['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const li = h.closest('li'), ol = li.parentElement;
    if (e.key === 'ArrowUp' && li.previousElementSibling) li.after(li.previousElementSibling);
    else if (e.key === 'ArrowDown' && li.nextElementSibling) li.before(li.nextElementSibling);
    h.focus();
    await saveOrder(ol);
  });
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && state.reorder && $('sheet').hidden) stopReorder(); });

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

$('saveEdit').addEventListener('click', async () => {
  const paragraphs = parseEditable($('editor').value);
  await store.updateJob(state.jobId, j => { j.edited = { paragraphs, at: Date.now(), partial: false }; });
  state.editing = false;
  renderLecture();
  sync.run();
  toast('Modifiche salvate');
});
$('cancelEdit').addEventListener('click', () => { state.editing = false; renderLecture(); });
$('resetEdit').addEventListener('click', async () => {
  if (!confirm('Tornare alla trascrizione automatica? Le modifiche a mano andranno perse.')) return;
  await store.updateJob(state.jobId, j => { delete j.edited; });
  state.editing = false;
  renderLecture();
  sync.run();
});

// Scorciatoie da tastiera per il lettore (PC).
document.addEventListener('keydown', e => {
  if (state.view !== 'lecture' || state.editing) return;
  if (e.target.closest('input, textarea, select, [contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === ' ' || e.key === 'k') { e.preventDefault(); player.toggle(); }
  else if (e.key === 'ArrowLeft' || e.key === 'j') { e.preventDefault(); player.skip(e.shiftKey ? -30 : -5); }
  else if (e.key === 'ArrowRight' || e.key === 'l') { e.preventDefault(); player.skip(e.shiftKey ? 30 : 5); }
  else if (e.key === ']') player.cycleRate(1);
  else if (e.key === '[') player.cycleRate(-1);
  else if (e.key === 'n' || e.key === 'N') { e.preventDefault(); stepPoint(e.shiftKey ? -1 : 1); }
  else if (e.key === '/') { e.preventDefault(); openSearch(); }
  else if (e.key === 'Escape' && state.qpop) closePoint();
});

// ====================================================================
// Cartella sul PC (File System Access API, Chrome/Edge desktop)
// ====================================================================

/** Cartella di salvataggio per una lezione: quella del suo corso, altrimenti quella generale. */
async function folderFor(job) {
  if (!canPickFolder) return null;
  if (job?.course) {
    const h = await store.kv.get(`dirHandle:${job.course}`);
    if (h) return h;
  }
  return store.kv.get('dirHandle');
}

async function writeToFolder(job, handle, interactive) {
  try {
    let perm = await handle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted' && interactive) perm = await handle.requestPermission({ mode: 'readwrite' });
    if (perm !== 'granted') return false;
    const fh = await handle.getFileHandle(`${safeFileName(job.title)}.md`, { create: true });
    const w = await fh.createWritable();
    await w.write(toMarkdown(job));
    await w.close();
    return true;
  } catch (e) {
    console.warn(e);
    return false;
  }
}

async function autoSaveToFolder(job) {
  if (!canPickFolder || !store.device.get('folderAuto', false)) return;
  const handle = await folderFor(job);
  if (handle) await writeToFolder(job, handle, false);
}

// ====================================================================
// Sincronizzazione: indicatore e avvisi
// ====================================================================

function renderSyncState() {
  const b = $('syncBtn');
  const st = sync.state;
  b.hidden = !drive.configured;
  b.dataset.state = st;
  const labels = {
    off: 'Collega Google Drive', expired: 'Accesso a Drive scaduto: tocca per ricollegare',
    busy: 'Sincronizzazione in corso', ok: `Sincronizzato con Drive${drive.email ? ` (${drive.email})` : ''}`,
    error: `Errore di sincronizzazione: ${sync.lastError}`,
  };
  b.setAttribute('aria-label', labels[st]);
  b.title = labels[st];

  if (!hasKey(settings)) notice('Per iniziare inserisci la chiave API Gemini nelle <button type="button" data-go="settings">impostazioni</button>.');
  else if (drive.configured && st === 'expired') notice('L\'accesso a Google Drive è scaduto. <button type="button" id="reconnect">Ricollega</button> per sincronizzare.');
  else notice('');
}

$('syncBtn').addEventListener('click', connectAndSync);
$('notice').addEventListener('click', e => { if (e.target.id === 'reconnect') connectAndSync(); });

async function connectAndSync() {
  try {
    if (!drive.connected) await drive.connect();
    await sync.run();
    if (sync.lastError) toast(`Drive: ${sync.lastError}`, 4000);
  } catch (e) { toast(e.message, 4000); }
  renderSyncState();
}

store.on('sync', st => {
  renderSyncState();
  if (state.view === 'settings') renderDriveState();
  if (st === 'ok') docsToDrive();
});
store.on('job', job => {
  refreshList();
  if (job.id === state.jobId && !state.editing && !state.pedit && state.view === 'lecture') {
    clearTimeout(renderLecture.t);
    renderLecture.t = setTimeout(() => renderLecture(), 150);
  }
});
store.on('removed', id => { refreshList(); if (id === state.jobId) show('home'); });
let uploadTimer;
store.on('upload', u => {
  state.uploads[u.id] = u;
  if (u.id === state.jobId && state.view === 'lecture') {
    clearTimeout(uploadTimer);
    uploadTimer = setTimeout(() => renderLecture(), 300);
  }
});
store.on('settings', ({ settings: s, fromRemote }) => {
  settings = s;
  if (fromRemote && state.view === 'settings' && !document.activeElement?.closest('#settingsForm')) renderSettings();
  renderSyncState();
  if (fromRemote) requeueDocWaiters(); // una dispensa appena arrivata su Drive sblocca le lezioni in attesa
  if (hasKey(s)) runQueue();
});
drive.onChange(renderSyncState);

// ====================================================================
// Impostazioni
// ====================================================================

/**
 * Le due chiavi sono dello stesso progetto Google? I file della Files API appartengono al
 * progetto: se la seconda chiave legge un file caricato con la prima, il progetto è lo stesso
 * (e quindi anche le quote). Ritorna true, false o null se la prova non riesce.
 */
async function sameProject(keyA, keyB) {
  const a = new Gemini(keyA), b = new Gemini(keyB);
  let file;
  try {
    file = await a.uploadMultipart(new Blob(['sbobina'], { type: 'text/plain' }), 'text/plain', 'sbobina-verifica-progetto');
  } catch { return null; }
  try {
    await b.call(`/v1beta/${file.name}`, {}, { retries: 0, label: 'Verifica progetto' });
    return true;
  } catch (e) {
    return [403, 404].includes(e.status) ? false : null;
  } finally {
    a.deleteFile(file.name);
  }
}

/** C'è almeno una chiave API (principale o di riserva)? */
function hasKey(s) { return !!((s.apiKey || '').trim() || (s.apiKey2 || '').trim()); }

let settingsTimer;
function saveSetting(patch) {
  settings = store.saveSettings(patch);
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => sync.run(), 1500);
}

function renderSettings() {
  settings = store.loadSettings();
  $('sKey').value = settings.apiKey;
  $('sKeyResult').textContent = '';
  $('sKey2').value = settings.apiKey2 || '';
  $('sKey2Result').textContent = '';
  $('sChunk').value = settings.chunkMin;
  $('sChunkOut').textContent = settings.chunkMin;
  $('sGroq').value = settings.groqKey || '';
  $('sGroqResult').textContent = '';
  $('sLight').checked = settings.lightAudio !== false;
  canMakeLight().then(ok => {
    $('sLight').disabled = !ok;
    $('sLightNote').hidden = ok;
    $('sLightNote').textContent = 'Questo browser non sa convertire l\'audio: si invia l\'originale (e Groq non si può usare). Funziona con Chrome, Edge e Firefox recenti.';
  });
  $('sRevise').checked = settings.revise;
  $('sRelisten').checked = settings.relisten;
  $('sRelisten').disabled = !settings.revise;
  $('sRModel').value = settings.reviseModel;
  $('sLang').innerHTML = langOptions(settings.defaultLang || 'it');
  renderQuota();
  $('sAwake').checked = store.device.get('keepAwake', true);
  $('sAwake').closest('label').hidden = !('wakeLock' in navigator);
  $('sTheme').value = store.device.get('theme', 'auto');
  $('sClient').value = store.device.get('clientId', '');
  $('sClientField').hidden = !!DRIVE_CLIENT_ID;
  renderDriveState();
  renderFolderState();
  renderStorage();
}

// Chiave principale e chiave di riserva: stessi controlli, stessa verifica.
for (const [input, show, test, result, field] of [['sKey', 'sKeyShow', 'sKeyTest', 'sKeyResult', 'apiKey'], ['sKey2', 'sKey2Show', 'sKey2Test', 'sKey2Result', 'apiKey2']]) {
  $(input).addEventListener('change', () => saveSetting({ [field]: $(input).value.trim() }));
  $(show).addEventListener('click', () => {
    const k = $(input);
    k.type = k.type === 'password' ? 'text' : 'password';
    $(show).textContent = k.type === 'password' ? 'Mostra' : 'Nascondi';
  });
  $(test).addEventListener('click', async () => {
    const key = $(input).value.trim();
    saveSetting({ [field]: key });
    const out = $(result);
    out.className = 'help result';
    if (!key) { out.textContent = field === 'apiKey2' ? 'Nessuna chiave di riserva: Sbobina userà solo la principale.' : 'Inserisci la chiave.'; return; }
    if (field === 'apiKey2' && key === (settings.apiKey || '').trim()) {
      out.classList.add('bad');
      out.textContent = 'È uguale alla chiave principale: come riserva non serve.';
      return;
    }
    out.textContent = 'Verifico…';
    try {
      const models = await new Gemini(key).listModels();
      const r = models.includes(settings.reviseModel);
      out.classList.add(r ? 'ok' : 'bad');
      out.textContent = r
        ? 'Chiave valida, modelli disponibili.'
        : `Chiave valida, ma non trovo ${settings.reviseModel}. Modelli disponibili: ${models.filter(m => /gemini/.test(m)).slice(0, 12).join(', ')}…`;
      if (field === 'apiKey2' && (settings.apiKey || '').trim()) {
        out.textContent += ' Controllo che sia di un altro progetto…';
        const same = await sameProject(settings.apiKey.trim(), key);
        if (same === true) {
          out.className = 'help result bad';
          out.textContent = 'Chiave valida, ma è dello stesso progetto Google della principale: condivide le stesse quote, quindi come riserva aiuta solo se la principale viene revocata. Crea la chiave in un altro progetto.';
        } else if (same === false) {
          out.textContent = out.textContent.replace(' Controllo che sia di un altro progetto…', ' È di un altro progetto: ha quote proprie.');
        } else {
          out.textContent = out.textContent.replace(' Controllo che sia di un altro progetto…', ' (Non sono riuscito a verificare se è di un altro progetto.)');
        }
      }
    } catch (e) {
      out.classList.add('bad');
      out.textContent = explainError(e);
    }
  });
}
$('sDiag').addEventListener('click', async () => {
  const out = $('sDiagOut');
  const btn = $('sDiag');
  if (!hasKey(settings)) { out.hidden = false; out.textContent = 'Inserisci prima la chiave API.'; return; }
  btn.disabled = true;
  out.hidden = false;
  out.textContent = 'Provo le varianti della richiesta (circa un minuto)…';
  try {
    // Se c'è una lezione con l'audio su questo dispositivo, si prova anche il suo formato.
    let audio = null;
    for (const j of await store.listJobs()) { audio = await store.getAudio(j.id); if (audio) break; }
    const lines = [];
    const keyList = [settings.apiKey, settings.apiKey2].map(k => (k || '').trim()).filter((k, i, a) => k && a.indexOf(k) === i);
    const { strategy, results, quotaBlocked } = await diagnose(keyList.map(k => new Gemini(k)), {
      audio, settings, current: loadStrategy(),
      onTransient: (g, model, e) => quota.onError(quota.scoped(model, g.key === keyList[0] ? '' : 'k2'), e),
      onStep: label => { out.textContent = `${lines.join('\n')}\n… ${label}`.trim(); },
    });
    for (const r of results) lines.push(`${r.ok ? 'OK ' : r.skipped ? '?? ' : 'NO '} ${r.label}${r.ok ? '' : `\n    ${r.error}`}`);
    if (strategy) {
      saveStrategy(strategy);
      lines.push('', `Variante scelta: ${describeStrategy(strategy)}`);
      if (quotaBlocked) lines.push('(Le prove segnate ?? non si possono fare ora perché la quota è esaurita: per quei passi resta la variante attuale.)');
    } else if (quotaBlocked) {
      lines.push('', 'Quota gratuita esaurita: la diagnosi non è conclusiva e non ho cambiato nulla. Le prove ?? non sono rifiuti di Google: riprova quando la quota si è ripristinata.');
    } else lines.push('', 'Nessuna variante accettata: copia questo testo e mandalo a chi ti aiuta.');
    out.textContent = lines.join('\n');
  } catch (e) {
    out.textContent = explainError(e);
  } finally {
    btn.disabled = false;
  }
});
$('sDiagReset').addEventListener('click', () => {
  resetStrategy();
  $('sDiagOut').hidden = false;
  $('sDiagOut').textContent = 'Tornato alla variante predefinita.';
});

$('sChunk').addEventListener('input', () => { $('sChunkOut').textContent = $('sChunk').value; });
$('sChunk').addEventListener('change', () => saveSetting({ chunkMin: Number($('sChunk').value) }));
$('sLight').addEventListener('change', () => {
  saveSetting({ lightAudio: $('sLight').checked });
  if ($('sLight').checked) store.device.set('lightRejected', false); // riattivandolo si riprova anche con Gemini
});
$('sGroq').addEventListener('change', () => saveSetting({ groqKey: $('sGroq').value.trim() }));
$('sGroqShow').addEventListener('click', () => {
  const k = $('sGroq');
  k.type = k.type === 'password' ? 'text' : 'password';
  $('sGroqShow').textContent = k.type === 'password' ? 'Mostra' : 'Nascondi';
});
$('sGroqTest').addEventListener('click', async () => {
  const key = $('sGroq').value.trim();
  saveSetting({ groqKey: key });
  const out = $('sGroqResult');
  out.className = 'help result';
  if (!key) { out.textContent = 'Inserisci prima la chiave.'; return; }
  out.textContent = 'Verifico…';
  try {
    const has = await new Groq(key).check();
    out.classList.add(has ? 'ok' : 'bad');
    out.textContent = has ? 'Chiave valida, Whisper large-v3 disponibile.' : 'Chiave valida, ma whisper-large-v3 non risulta tra i modelli disponibili.';
  } catch (e) {
    out.classList.add('bad');
    out.textContent = explainGroq(e);
  }
});
$('sRevise').addEventListener('change', () => { saveSetting({ revise: $('sRevise').checked }); $('sRelisten').disabled = !$('sRevise').checked; });
$('sRelisten').addEventListener('change', () => saveSetting({ relisten: $('sRelisten').checked }));
$('sRModel').addEventListener('change', () => saveSetting({ reviseModel: $('sRModel').value.trim() }));
$('sLang').addEventListener('change', () => saveSetting({ defaultLang: $('sLang').value }));

function renderQuota() {
  const rows = quota.summary().filter(r => r.used || r.rpd);
  const t = Date.now();
  $('sQuota').innerHTML = rows.map(r => {
    const state = r.exhausted ? 'esaurita fino alle 9:00' : r.cooldownUntil > t ? 'in pausa per qualche minuto' : '';
    const name = quota.keyTagOf(r.model) ? `${quota.baseModel(r.model)} (riserva)` : r.model;
    return `<p><span>${esc(name)}</span><span>${r.used}${r.rpd ? ` / ${r.rpd}` : ''} richieste${state ? `, ${state}` : ''}</span></p>`;
  }).join('') || '<p>Nessuna richiesta oggi.</p>';
  if (settings.groqKey) {
    const g = groqUsage();
    $('sQuota').insertAdjacentHTML('beforeend', `<p><span>Whisper su Groq</span><span>${Math.round(g.sec / 60)} / ${Math.round(GROQ_DAILY_SEC / 60)} minuti di audio</span></p>`);
  }
}
$('sAwake').addEventListener('change', () => { store.device.set('keepAwake', $('sAwake').checked); keepAwake(!!state.runner && $('sAwake').checked); });
$('sTheme').addEventListener('change', () => { store.device.set('theme', $('sTheme').value); applyTheme(); });
$('sClient').addEventListener('change', () => {
  store.device.set('clientId', $('sClient').value.trim());
  drive.clientId = $('sClient').value.trim();
  renderDriveState(); renderSyncState();
});

function renderDriveState() {
  const el = $('sDriveState');
  if (!drive.configured) {
    el.innerHTML = 'Non configurato. <small>Serve l\'ID client OAuth qui sotto.</small>';
  } else if (drive.connected) {
    el.innerHTML = `Collegato${drive.email ? ` come <b>${esc(drive.email)}</b>` : ''}. <small>Cartella "Sbobina" nel tuo Drive.</small>`;
  } else if (drive.linked) {
    el.innerHTML = `Accesso scaduto${drive.email ? ` (${esc(drive.email)})` : ''}. <small>Ricollega per sincronizzare.</small>`;
  } else {
    el.innerHTML = 'Non collegato. <small>Le lezioni restano solo su questo dispositivo.</small>';
  }
  $('sDriveConnect').hidden = !drive.configured || drive.connected;
  $('sDriveConnect').textContent = drive.linked ? 'Ricollega Drive' : 'Collega Drive';
  $('sDriveDisconnect').hidden = !drive.linked;
}
$('sDriveConnect').addEventListener('click', async () => {
  await connectAndSync();
  renderDriveState();
});
$('sDriveDisconnect').addEventListener('click', () => {
  if (!confirm('Scollegare Google Drive da questo dispositivo? I file su Drive restano.')) return;
  drive.disconnect();
  renderDriveState();
});

async function renderFolderState() {
  $('sFolderSet').hidden = !canPickFolder;
  if (!canPickFolder) return;
  const handle = await store.kv.get('dirHandle');
  $('sFolderState').innerHTML = handle
    ? `I file .md vengono salvati in <b>${esc(handle.name)}</b>.`
    : 'Nessuna cartella scelta: "Salva .md" scarica il file nei Download.';
  $('sFolderPick').textContent = handle ? 'Cambia cartella' : 'Scegli cartella';
  $('sFolderAll').hidden = !handle;
  $('sFolderAuto').checked = store.device.get('folderAuto', false);
  $('sFolderAuto').disabled = false;
}
$('sFolderPick').addEventListener('click', async () => {
  try {
    const handle = await window.showDirectoryPicker({ id: 'sbobina', mode: 'readwrite' });
    await store.kv.set('dirHandle', handle);
    store.device.set('folderAuto', true);
    renderFolderState();
  } catch (e) { if (e.name !== 'AbortError') toast(e.message); }
});
$('sFolderAuto').addEventListener('change', () => store.device.set('folderAuto', $('sFolderAuto').checked));
$('sFolderAll').addEventListener('click', async () => {
  const jobs = (await store.listJobs()).filter(j => j.chunks?.some(c => c.raw) || j.edited);
  let n = 0, first = true;
  for (const j of jobs) {
    const h = await folderFor(j);
    if (h && await writeToFolder(j, h, first)) n++;
    first = false;
  }
  toast(`${n} ${n === 1 ? 'lezione salvata' : 'lezioni salvate'} nelle cartelle dei corsi`);
});

async function renderStorage() {
  const ids = await store.audioKeys();
  let bytes = 0, freeable = 0;
  const jobs = new Map((await store.listJobs()).map(j => [j.id, j]));
  for (const id of ids) {
    const b = await store.getAudio(id);
    bytes += b?.size || 0;
    const j = jobs.get(id);
    if (j?.remote?.audioId && j.status === 'done' && state.runner?.id !== id) freeable += b?.size || 0;
  }
  const mb = x => `${(x / 1048576).toFixed(0)} MB`;
  $('sStorage').innerHTML = ids.length
    ? `Audio salvati su questo dispositivo: <b>${mb(bytes)}</b> (${ids.length} ${ids.length === 1 ? 'lezione' : 'lezioni'}).`
    : 'Nessun audio salvato su questo dispositivo.';
  $('sFreeSpace').hidden = !freeable;
}
$('sFreeSpace').addEventListener('click', async () => {
  const jobs = await store.listJobs();
  let n = 0;
  for (const j of jobs) {
    if (j.remote?.audioId && j.status === 'done' && state.runner?.id !== j.id && await store.getAudio(j.id)) {
      await store.deleteAudio(j.id);
      await store.updateJob(j.id, x => { x.hasLocalAudio = false; }, { touch: false });
      n++;
    }
  }
  toast(`Liberato lo spazio di ${n} ${n === 1 ? 'lezione' : 'lezioni'}`);
  renderStorage();
});

// ====================================================================
// Avvio
// ====================================================================

async function start() {
  applyTheme();
  $('addHint').textContent = matchMedia('(pointer: fine)').matches
    ? 'Oppure trascina qui un file audio' : 'Oppure condividila dal Registratore';

  if ('serviceWorker' in navigator) {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
      .then(reg => reg.update())
      .catch(e => console.warn('Service worker non registrato', e));
    // Nuova versione dell'app installata: si ricarica da sola, ma mai a elaborazione in corso.
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloading) return;
      if (state.runner) {
        notice('È disponibile una nuova versione di Sbobina. <button type="button" id="reloadApp">Ricarica</button> quando la trascrizione in corso è finita.');
        $('reloadApp')?.addEventListener('click', () => location.reload());
        return;
      }
      reloading = true;
      location.reload();
    });
    navigator.serviceWorker.addEventListener('message', e => { if (e.data?.type === 'inbox') checkInbox(); });
  }
  try { await navigator.storage?.persist?.(); } catch { /* facoltativo */ }

  // Le lezioni lasciate a metà su questo dispositivo ripartono da sole.
  for (const j of await store.listJobs()) {
    if (j.status === 'running' && j.runner === store.deviceId) await store.updateJob(j.id, x => { x.status = 'queued'; }, { touch: false });
  }

  await renderList();
  renderSyncState();
  history.replaceState({ v: 'home' }, '');

  const params = new URLSearchParams(location.search);
  if (params.has('share') || params.has('job')) history.replaceState({ v: 'home' }, '', location.pathname);
  const shared = await checkInbox();
  if (!shared && params.get('job')) openLecture(params.get('job'));
  else if (!shared && isWide()) show('home');

  runQueue();
  if (drive.connected) sync.run();
  scheduleWakeups();
  setInterval(() => {
    scheduleWakeups();
    if (document.visibilityState === 'visible' && drive.connected && !sync.running) sync.run();
    if (state.jobId) renderStatus();
  }, 60_000);
}

start();
