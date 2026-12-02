// Istruzioni inviate ai modelli. Sono qui separate per poterle ritoccare facilmente.
import { fmtMMSS } from './text.js';

/** Lingue delle lezioni: codici per il modello di trascrizione e descrizione per i prompt. */
export const LANGS = {
  it: { label: 'Italiano', codes: ['it-IT'], prompt: 'in italiano' },
  en: { label: 'English', codes: ['en-US'], prompt: 'in inglese' },
  'en+it': { label: 'Inglese, con parti in italiano', codes: ['en-US', 'it-IT'], prompt: 'in inglese, con alcune parti in italiano' },
  'it+en': { label: 'Italiano, con parti in inglese', codes: ['it-IT', 'en-US'], prompt: 'in italiano, con alcune parti in inglese' },
  auto: { label: 'Riconosci da solo', codes: [], prompt: null },
};
export const langOf = key => LANGS[key] || LANGS.it;

const languageRule = lang => (lang.prompt
  ? `La lezione è ${lang.prompt}. NON tradurre mai: ogni frase va scritta nella lingua in cui è pronunciata, anche quando il docente passa da una lingua all'altra.`
  : 'NON tradurre mai: ogni frase va scritta nella lingua in cui è pronunciata, anche quando chi parla passa da una lingua all\'altra.');

/** Trascrizione con un modello multimodale (ripiego, o file non tagliabili). */
export function transcriptionPrompt({ course, glossary, range, lang = LANGS.it }) {
  return [
    `Trascrivi parola per parola tutto il parlato di questa registrazione di una lezione universitaria${course ? ` del corso "${course}"` : ''}${range ? `, SOLO nel tratto da ${fmtMMSS(range[0])} a ${fmtMMSS(range[1])}` : ''}.`,
    languageRule(lang),
    '',
    'Regole:',
    '- Trascrizione letterale e COMPLETA dall\'inizio alla fine dell\'audio: non riassumere, non saltare frasi (anche annunci, istruzioni pratiche, link, domande degli studenti), non aggiungere nulla.',
    '- Punteggiatura essenziale; vai a capo quando cambia argomento.',
    '- Niente titoli, timestamp, commenti o premesse.',
    '- Un passaggio incomprensibile si scrive [incomprensibile].',
    glossary ? `- Termini tecnici che possono comparire: ${glossary}.` : '',
    range ? '- Se una frase è tagliata a inizio o fine tratto, trascrivi solo la parte che cade nel tratto.' : '',
    '',
    'Rispondi solo con la trascrizione.',
  ].filter(l => l !== '').join('\n');
}

/** Revisione: punteggiatura, paragrafi, correzioni dal contesto, timestamp per paragrafo. */
export function revisionPrompt({ raw, course, glossary, index, total, start, end, prevTail, withAudio, range, lang = LANGS.it, dispensa = null }) {
  const lenLabel = fmtMMSS(end - start);
  const lines = [
    `Sei un revisore di trascrizioni di lezioni universitarie${course ? ` (corso: "${course}")` : ''}.`,
    withAudio
      ? (range
        ? `Ricevi la registrazione completa della lezione e la trascrizione automatica grezza del segmento ${index + 1} di ${total}, che va da ${fmtMMSS(range[0])} a ${fmtMMSS(range[1])} della registrazione.`
        : `Ricevi l'audio del segmento ${index + 1} di ${total} della lezione (dura ${lenLabel}) e la sua trascrizione automatica grezza.`)
      : `Ricevi la trascrizione automatica grezza del segmento ${index + 1} di ${total} della lezione (dura ${lenLabel}).`,
    'Restituisci la trascrizione rivista rispettando RIGOROSAMENTE queste regole.',
    '',
    `0. ${languageRule(lang)}`,
    `1. Trascrizione LETTERALE e COMPLETA: non riassumere, non parafrasare, non riordinare, non aggiungere contenuti. Ogni frase pronunciata deve comparire, nello stesso ordine e con le parole di chi parla${withAudio ? ', dall\'inizio alla fine dell\'audio' : ''}. Non saltare nessun passaggio: anche annunci, istruzioni pratiche, link, indirizzi e domande degli studenti vanno trascritti.`,
    '2. Aggiungi la punteggiatura e dividi in paragrafi di senso compiuto (indicativamente 3-8 frasi), andando a capo quando cambia il passaggio del ragionamento. Separa i paragrafi con una riga vuota.',
    `3. Correggi gli errori di trascrizione (parole storpiate, omofoni, termini tecnici sbagliati) in base al contesto${withAudio ? ' e riascoltando l\'audio' : ''}. Recupera, se le senti, parole che la trascrizione grezza ha saltato.`,
    '4. Ogni volta che non sei sicuro di una parola o di una correzione, scrivi la tua ipotesi seguita da [?]. In una lezione lunga è normale che ce ne siano diversi: non evitarli. Scrivere [?] è sempre meglio che indovinare in silenzio.',
    '5. Se un passaggio resta incomprensibile, scrivi [incomprensibile].',
    '6. Elimina gli intercalari vuoti (ehm, eh, uhm, cioè di riempimento) e TUTTE le ripetizioni dovute a esitazione (per esempio "il il", "dovete dovete", "the the", "we we will"). Non correggere lo stile o la grammatica di chi parla: correggi solo gli errori della trascrizione.',
    '7. Se interviene uno studente, inizia quel paragrafo con "Studente:" e il paragrafo della risposta con "Docente:". Se un\'altra persona viene presentata per nome e parla, usa il suo nome.',
    '8. Formule e simboli matematici dettati a voce vanno in LaTeX: dentro la frase tra singoli dollari, per esempio $\\hat{\\beta}$; le formule lunghe su una riga a sé tra doppi dollari, per esempio $$\\hat{\\beta} = (X^T X)^{-1} X^T y$$.',
  ];
  // Grezzo di Whisper: ha già tempi precisi all'inizio dei pezzi (relativi al segmento).
  const timedRaw = !range && /^\s*\[\d{1,3}:\d{2}\]/m.test(raw || '');
  if (withAudio || timedRaw) {
    lines.push(range
      ? `9. Inizia OGNI paragrafo con il tempo in cui comincia, tra parentesi quadre in formato [MM:SS], misurato dall'inizio della registrazione completa (quindi tra ${fmtMMSS(range[0])} e ${fmtMMSS(range[1])}). I tempi devono essere crescenti.`
      : `9. Inizia OGNI paragrafo con il tempo in cui comincia nell'audio di questo segmento, tra parentesi quadre in formato [MM:SS], misurato dall'inizio del segmento (quindi tra [00:00] e [${lenLabel}]; oltre l'ora i minuti continuano: [61:30]). I tempi devono essere crescenti.`);
    if (timedRaw && withAudio) lines.push('   La trascrizione grezza viene da un riconoscimento automatico che a volte inventa brevi frasi nei silenzi (per esempio «Grazie.», «Grazie per la visione!», «Sottotitoli a cura di…»): se nell\'audio non le senti, eliminale.');
    if (timedRaw) lines.push('   La trascrizione grezza ha già, all\'inizio di ogni pezzo, il tempo [MM:SS] misurato con precisione dall\'inizio del segmento: usalo come riferimento. Un tuo paragrafo inizia al tempo del pezzo grezzo in cui comincia (o poco dopo, se comincia a metà pezzo). Non copiare i tempi grezzi dentro il testo.');
  }
  if (glossary) lines.push('', `Termini tecnici del corso che possono comparire: ${glossary}.`);
  if (dispensa) lines.push('', ...dispensaRules(dispensa));
  if (prevTail) {
    lines.push('', 'Il segmento precedente terminava così (NON ripeterlo, serve solo come contesto):', `«${prevTail}»`,
      'Se questo segmento inizia a metà frase, prosegui senza ripetere le parole già trascritte.');
  }
  lines.push('', `Rispondi SOLO con il testo rivisto: niente titoli, commenti o premesse${dispensa ? ', e blocchi di codice solo come descritto per la dispensa' : ' e niente blocchi di codice'}.`,
    '', 'TRASCRIZIONE GREZZA:', '<<<', raw, '>>>');
  return lines.join('\n');
}

/**
 * Regole per la dispensa del docente (pagine del capitolo in PDF). La dispensa è un riferimento,
 * non una fonte: il testo resta quello detto, ma codice, sequenze, tabelle e formule lette o
 * indicate dal docente si riportano come nella dispensa, e le figure con un rimando alla pagina.
 */
function dispensaRules({ title, from, to, nextTitle }) {
  return [
    `DISPENSA. Ricevi anche, in PDF, le pagine ${from}–${to} della dispensa del docente: il capitolo "${title}"${nextTitle ? ` e il successivo, "${nextTitle}"` : ''}. La prima pagina del PDF è la p. ${from} della dispensa; per i rimandi usa il numero stampato in testa alla pagina.`,
    'Usala così:',
    'a. È un riferimento, non una fonte. Serve per l\'ortografia di termini e nomi, per la notazione delle formule (usa gli stessi simboli della dispensa) e per il codice. Il testo resta quello DETTO: non aggiungere frasi, definizioni o spiegazioni della dispensa che il docente non pronuncia, non sostituire le sue parole con quelle della dispensa e non seguire l\'ordine della dispensa invece del suo.',
    'b. Quando il docente legge, detta o mostra codice, comandi, risultati di Python, pseudocodice o sequenze di numeri e lettere che sono nella dispensa, riportali come blocco di codice Markdown (``` su una riga a sé prima e dopo), copiando dalla dispensa SOLO le righe che legge o mostra. Copia l\'indentazione esattamente come la vedi nella pagina (gli spazi all\'inizio delle righe: in Python cambiano il significato). Dentro un blocco niente righe vuote e niente [?]. Se quello che dice è diverso dalla dispensa (per esempio cambia i numeri dell\'esempio), vale quello che dice; se non sei sicuro, scrivi [?] subito dopo il blocco.',
    'b2. Lettere e numeri dettati uno per uno arrivano spesso storpiati nella trascrizione grezza ("acca" diventa A, "gi" diventa C, "i greca" diventa Y): se il docente sta leggendo un esempio della dispensa (transazioni, insiemi, sequenze), confronta con l\'esempio e scrivi le lettere giuste.',
    'c. Quando legge una tabella della dispensa, riportala come tabella Markdown: righe che iniziano e finiscono con |, con la riga di separazione |---| dopo l\'intestazione, senza righe vuote.',
    'd. Quando indica qualcosa ("questa", "ecco qua", "come vedete qui") e dalla dispensa si capisce cosa: se è codice, una formula o una tabella, riportala come sopra; se è una figura, un grafo o un diagramma, scrivi tra parentesi (vedi dispensa, p. N, fig. X.Y). Nessun altro rimando alla dispensa.',
    'e. Blocchi e tabelle stanno dentro il paragrafo in cui il docente ne parla, su righe proprie, senza righe vuote prima o dopo: la riga vuota separa i paragrafi. Ogni paragrafo inizia con il suo tempo [MM:SS] e con parole dette.',
  ];
}

/** Prosecuzione di una trascrizione che si è interrotta (risposta troncata). */
export function continuationPrompt({ course, glossary, tail, lang = LANGS.it }) {
  return [
    `Questa è la registrazione di una lezione universitaria${course ? ` del corso "${course}"` : ''}.`,
    languageRule(lang),
    'Una trascrizione letterale si è interrotta. Le ultime parole trascritte sono:',
    `«${tail}»`,
    '',
    'Continua la trascrizione parola per parola dal punto immediatamente successivo a queste parole, fino alla fine dell\'audio.',
    'Non ripetere le parole già trascritte, non riassumere, non aggiungere commenti. Punteggiatura essenziale; a capo quando cambia argomento.',
    glossary ? `Termini tecnici che possono comparire: ${glossary}.` : '',
    'Rispondi solo con il seguito della trascrizione.',
  ].filter(Boolean).join('\n');
}
