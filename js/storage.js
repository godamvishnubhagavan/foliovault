/* =========================================================================
   FOLIOVAULT STORAGE ENGINE — localStorage + IndexedDB
   Stores uploaded PDFs safely outside the 5MB localStorage limit and
   caches dictionary lookups for instant offline re-tapping.
   ========================================================================= */

export const KEYS = {
  THEME: 'fv2_theme',
  READER_THEME: 'fv2_reader_theme',
  READER_MODE: 'fv2_reader_mode',
  READER_ZOOM: 'fv2_reader_zoom',
  READER_FONT: 'fv2_reader_font',
  USER: 'fv2_user',
  CHANNELS: 'fv2_channels',
  CUSTOM_BOOKS: 'fv2_custom_books',
  MEMBERSHIPS: 'fv2_memberships',
  LIBRARY: 'fv2_library',
  VOCAB: 'fv2_vocab',
  NOTES: 'fv2_notes',
  UPLOADED_META: 'fv2_uploaded_meta'
};

export function readStore(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export function writeStore(key, value) {
  try {
    if (value === null || value === undefined) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(value));
    }
    return true;
  } catch {
    return false;
  }
}

/* IndexedDB for large PDF blobs & dictionary cache */
const DB_NAME = 'foliovault_db_v1';
const DB_VERSION = 1;
let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('pdfs')) {
        db.createObjectStore('pdfs', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('dict_cache')) {
        db.createObjectStore('dict_cache', { keyPath: 'word' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
  return dbPromise;
}

export async function savePdfBlob(id, file, meta = {}) {
  // Guard very huge files (>180MB) from stalling browser IDB writes; still readable via live streaming File slice!
  if (file.size > 180 * 1024 * 1024) {
    return { persisted: false, reason: 'too-large' };
  }
  try {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('pdfs', 'readwrite');
      tx.objectStore('pdfs').put({
        id,
        blob: file,
        name: file.name,
        size: file.size,
        type: file.type || 'application/pdf',
        updatedAt: Date.now(),
        ...meta
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return { persisted: true };
  } catch (err) {
    return { persisted: false, reason: err?.name || 'quota' };
  }
}

export async function getPdfBlob(id) {
  try {
    const db = await openDB();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('pdfs', 'readonly');
      const req = tx.objectStore('pdfs').get(id);
      req.onsuccess = () => resolve(req.result?.blob || null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function deletePdfBlob(id) {
  try {
    const db = await openDB();
    await new Promise((resolve) => {
      const tx = db.transaction('pdfs', 'readwrite');
      tx.objectStore('pdfs').delete(id);
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch {
    // Ignore storage errors on delete
  }
}

export async function getCachedDict(word) {
  try {
    const db = await openDB();
    return await new Promise((resolve) => {
      const tx = db.transaction('dict_cache', 'readonly');
      const req = tx.objectStore('dict_cache').get(word);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

export async function setCachedDict(word, entry) {
  try {
    const db = await openDB();
    await new Promise((resolve) => {
      const tx = db.transaction('dict_cache', 'readwrite');
      tx.objectStore('dict_cache').put({ word, ...entry, cachedAt: Date.now() });
      tx.oncomplete = resolve;
      tx.onerror = resolve;
    });
  } catch {
    // Ignore cache write errors
  }
}

export function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
