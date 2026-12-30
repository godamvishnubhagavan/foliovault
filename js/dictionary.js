/* =========================================================================
   FOLIOVAULT MULTI-TIER DICTIONARY & ENCYCLOPEDIA ENGINE
   1) Offline curated literary glossary (instant)
   2) IndexedDB response cache (instant offline re-tap)
   3) Live Free Dictionary API + smart English lemmatization fallback
   4) Wikipedia REST summary API for proper nouns, places, historical terms
   5) Audio playback + SpeechSynthesis TTS fallback
   ========================================================================= */

import { OFFLINE_LEXICON } from './data.js';
import { getCachedDict, setCachedDict } from './storage.js';

const memCache = new Map();

export function cleanTerm(raw) {
  return String(raw || '')
    .replace(/[“”"'‘’`()[\]{}.,;:!?—–]/g, '')
    .trim()
    .replace(/^[-']+|[-']+$/g, '');
}

function candidateLemmas(word) {
  const w = word.toLowerCase();
  const out = [w];
  const push = (s) => {
    if (s && s.length >= 2 && !out.includes(s)) out.push(s);
  };
  if (w.endsWith("'s") || w.endsWith("’s")) push(w.slice(0, -2));
  if (w.endsWith('ies') && w.length > 4) push(`${w.slice(0, -3)}y`);
  if (w.endsWith('es') && w.length > 4) {
    push(w.slice(0, -2));
    push(w.slice(0, -1));
  }
  if (w.endsWith('s') && !w.endsWith('ss') && w.length > 3) push(w.slice(0, -1));
  if (w.endsWith('ing') && w.length > 5) {
    const stem = w.slice(0, -3);
    push(stem);
    push(`${stem}e`);
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) push(stem.slice(0, -1));
  }
  if (w.endsWith('ed') && w.length > 4) {
    const stem = w.slice(0, -2);
    push(stem);
    push(`${stem}e`);
    if (w.endsWith('ied')) push(`${w.slice(0, -3)}y`);
    if (stem.length > 2 && stem[stem.length - 1] === stem[stem.length - 2]) push(stem.slice(0, -1));
  }
  if (w.endsWith('ly') && w.length > 4) {
    push(w.slice(0, -2));
    if (w.endsWith('ily')) push(`${w.slice(0, -3)}y`);
  }
  if (w.endsWith('ness') && w.length > 6) {
    push(w.slice(0, -4));
    if (w.endsWith('iness')) push(`${w.slice(0, -5)}y`);
  }
  if (w.endsWith('ment') && w.length > 6) push(w.slice(0, -4));
  if (w.endsWith('er') && w.length > 4) {
    push(w.slice(0, -2));
    push(w.slice(0, -1));
  }
  if (w.endsWith('est') && w.length > 5) {
    push(w.slice(0, -3));
    push(w.slice(0, -2));
  }
  return out;
}

export function extractContextSentence(word, pageText) {
  if (!pageText || !word) return '';
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`\\b${escaped}\\b`, 'i');
  const cleaned = String(pageText).replace(/\s+/g, ' ');
  const sentences = cleaned.split(/(?<=[.!?])\s+/);
  const hit = sentences.find((s) => rx.test(s) && s.length < 340);
  if (hit) return hit.trim();
  const idx = cleaned.search(rx);
  if (idx === -1) return '';
  const start = Math.max(0, idx - 85);
  const end = Math.min(cleaned.length, idx + word.length + 115);
  return `${start > 0 ? '…' : ''}${cleaned.slice(start, end).trim()}${end < cleaned.length ? '…' : ''}`;
}

async function fetchWithTimeout(url, ms = 4800) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    return res;
  } finally {
    clearTimeout(id);
  }
}

function parseDictApi(payload, queriedWord) {
  if (!Array.isArray(payload) || !payload.length) return null;
  const item = payload[0];
  const phoneticObj = (item.phonetics || []).find((p) => p.text) || {};
  const audioObj = (item.phonetics || []).find((p) => p.audio) || {};
  const defs = [];
  const syns = new Set();
  const posList = [];
  let apiExample = '';

  (item.meanings || []).forEach((m) => {
    if (m.partOfSpeech && !posList.includes(m.partOfSpeech)) posList.push(m.partOfSpeech);
    (m.synonyms || []).slice(0, 4).forEach((s) => syns.add(s));
    (m.definitions || []).slice(0, 2).forEach((d) => {
      if (d.definition && defs.length < 4) {
        defs.push({ pos: m.partOfSpeech || '', text: d.definition });
      }
      if (!apiExample && d.example) apiExample = d.example;
      (d.synonyms || []).slice(0, 2).forEach((s) => syns.add(s));
    });
  });

  if (!defs.length) return null;
  return {
    word: item.word || queriedWord,
    lemma: item.word || queriedWord,
    pos: posList.slice(0, 2).join(' · ') || 'term',
    phonetic: item.phonetic || phoneticObj.text || '',
    audio: audioObj.audio || '',
    definitions: defs,
    synonyms: [...syns].slice(0, 6),
    example: apiExample,
    source: 'Dictionary'
  };
}

export async function lookupWord(rawWord, pageText = '') {
  const original = cleanTerm(rawWord);
  if (!original) return null;
  const lower = original.toLowerCase();
  const context = extractContextSentence(original, pageText);

  // 1) Offline curated lexicon (check direct + lemmas)
  for (const cand of candidateLemmas(lower)) {
    const entry = OFFLINE_LEXICON[cand];
    if (entry) {
      return {
        word: original,
        lemma: cand,
        pos: entry.pos,
        phonetic: entry.phonetic || '',
        audio: '',
        definitions: entry.definitions.map((t) => ({ pos: entry.pos, text: t })),
        synonyms: entry.synonyms || [],
        example: context || entry.example || '',
        contextLabel: context ? 'From this page' : 'Example usage',
        source: 'Vault Glossary'
      };
    }
  }

  // 2) Memory cache
  if (memCache.has(lower)) {
    const cached = memCache.get(lower);
    return { ...cached, word: original, example: context || cached.example, contextLabel: context ? 'From this page' : 'Example usage' };
  }

  // 3) IndexedDB cache
  const idbHit = await getCachedDict(lower);
  if (idbHit && idbHit.definitions?.length) {
    memCache.set(lower, idbHit);
    return { ...idbHit, word: original, example: context || idbHit.example, contextLabel: context ? 'From this page' : 'Example usage' };
  }

  // 4) Live Free Dictionary API with lemmatization fallback
  for (const cand of candidateLemmas(lower).slice(0, 4)) {
    try {
      const res = await fetchWithTimeout(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(cand)}`);
      if (!res.ok) continue;
      const json = await res.json();
      const parsed = parseDictApi(json, original);
      if (parsed) {
        memCache.set(lower, parsed);
        setCachedDict(lower, parsed);
        return {
          ...parsed,
          word: original,
          example: context || parsed.example,
          contextLabel: context ? 'From this page' : 'Example usage'
        };
      }
    } catch {
      break;
    }
  }

  // 5) Try Wikipedia REST summary for proper nouns / characters / places / scientific concepts
  const wiki = await lookupWikipedia(original);
  if (wiki) {
    const result = {
      word: original,
      lemma: wiki.title,
      pos: 'encyclopedia',
      phonetic: '',
      audio: '',
      definitions: [{ pos: 'summary', text: wiki.extract }],
      synonyms: [],
      example: context,
      contextLabel: 'From this page',
      source: 'Wikipedia',
      wikiUrl: wiki.url
    };
    memCache.set(lower, result);
    return result;
  }

  // 6) Offline graceful fallback
  return {
    word: original,
    lemma: lower,
    pos: 'term',
    phonetic: '',
    audio: '',
    definitions: [
      { pos: 'note', text: 'No offline or live dictionary entry was found for this term. Try searching it on Wiktionary or Google below.' }
    ],
    synonyms: [],
    example: context,
    contextLabel: context ? 'From this page' : '',
    source: 'Offline fallback'
  };
}

export async function lookupWikipedia(query) {
  const clean = String(query || '').trim().slice(0, 80);
  if (!clean || clean.length < 2) return null;
  try {
    const res = await fetchWithTimeout(
      `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(clean.replace(/\s+/g, '_'))}`,
      4200
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || data.type === 'disambiguation' || !data.extract) return null;
    return {
      title: data.title || clean,
      extract: data.extract.length > 360 ? `${data.extract.slice(0, 357)}…` : data.extract,
      url: data.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${encodeURIComponent(clean)}`
    };
  } catch {
    return null;
  }
}

export function speakWord(word, audioUrl = '') {
  if (audioUrl) {
    const a = new Audio(audioUrl);
    a.play().catch(() => ttsSpeak(word));
    return;
  }
  ttsSpeak(word);
}

function ttsSpeak(text) {
  try {
    if (!('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'en-GB';
    u.rate = 0.94;
    window.speechSynthesis.speak(u);
  } catch {
    // Ignore speech synthesis errors
  }
}
