/* =========================================================================
   FOLIOVAULT APPLICATION COORDINATOR
   Ties together catalog views, 360° hardcover engine, IndexedDB PDF uploads,
   streaming PdfEngine, progressive search, multi-tier Tap Dictionary,
   and Circle Search Lens.
   ========================================================================= */

import { INITIAL_BOOKS, INITIAL_CHANNELS } from './data.js';
import {
  KEYS, readStore, writeStore,
  savePdfBlob, getPdfBlob, deletePdfBlob, formatBytes
} from './storage.js';
import { lookupWord, lookupWikipedia, speakWord, cleanTerm } from './dictionary.js';
import { launchCircleLens, extractKeywords, extractEntities, summarizeSelection } from './lens.js';
import { PdfEngine } from './pdf-engine.js';

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const esc = (str) =>
    String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  /* ===================================================================
     STATE
  =================================================================== */
  const state = {
    theme: readStore(KEYS.THEME, 'light'),
    readerTheme: readStore(KEYS.READER_THEME, 'paper'),
    readerMode: readStore(KEYS.READER_MODE, 'single'),
    readerZoom: readStore(KEYS.READER_ZOOM, 1.0),
    readerFit: 'width',
    readerFont: readStore(KEYS.READER_FONT, 'md'),

    activeView: 'ebooks',
    studyTab: 'All',
    libTab: 'books',
    ebooksQuery: '',
    ebooksFilter: 'all',
    studyQuery: '',
    activeChannelId: null,

    user: readStore(KEYS.USER, null),
    channels: readStore(KEYS.CHANNELS, INITIAL_CHANNELS),
    customBooks: readStore(KEYS.CUSTOM_BOOKS, []),
    uploadedBooks: readStore(KEYS.UPLOADED_META, []),
    memberships: readStore(KEYS.MEMBERSHIPS, []),
    library: readStore(KEYS.LIBRARY, {}), // bookId -> { chapterIdx, pdfPage, bookmarked, updatedAt }
    vocab: readStore(KEYS.VOCAB, []), // [{ word, phonetic, pos, def, example, bookTitle, savedAt }]
    notes: readStore(KEYS.NOTES, []), // [{ id, bookId, bookTitle, page, isPdf, text, createdAt }]

    heroBookId: 'pg-1872-red-house-mystery',
    heroRx: 6,
    heroRy: -24,
    heroAutoSpin: false,

    studioBookId: 'pg-1872-red-house-mystery',
    studioRx: 6,
    studioRy: -24,

    // Active Reader Session
    readerOpen: false,
    readerBookId: null,
    readerChapterIdx: 0,
    pdfActive: false,
    currentPlainText: '',
    sidebarTab: 'toc',
    outlineItems: [],
    thumbObserver: null,

    // Search State
    searchQuery: '',
    searchMatches: [],
    searchMatchIdx: -1,

    // Dictionary & Circle Search State
    activeDictEntry: null,
    activeLensText: '',
    activeLensTab: 'summary',
    activeLensHits: []
  };

  // In-memory File handles for very large (>180MB) session-only PDFs
  const sessionFiles = new Map();

  const pdfEngine = new PdfEngine({
    onLoading(isLoading) {
      $('reader-load-bar')?.classList.toggle('is-loading', isLoading);
    },
    onProgress(loaded, total) {
      if (state.pdfActive || !total) return;
      const clamped = Math.min(loaded, total);
      const pct = Math.min(100, Math.round((clamped / total) * 100));
      if (pct >= 100) {
        setReaderStatus(null, false);
        return;
      }
      setReaderStatus(`Streaming PDF… ${formatBytes(clamped)} / ${formatBytes(total)} (${pct}%)`, true);
    },
    onPageChange(page, total) {
      syncPdfProgressUI(page, total);
      saveReaderProgress();
    }
  });

  const allBooks = () => [...state.uploadedBooks, ...INITIAL_BOOKS, ...state.customBooks];
  const getBook = (id) => allBooks().find((b) => b.id === id) || allBooks()[0];
  const getChannel = (id) => state.channels.find((c) => c.id === id) || state.channels[0];

  const isBookUnlocked = (book) => {
    if (!book || book.access !== 'members') return true;
    const ch = getChannel(book.channelId);
    if (state.user && ch && state.user.email.toLowerCase() === ch.ownerEmail.toLowerCase()) return true;
    return state.memberships.includes(book.channelId);
  };

  const toast = (msg) => {
    const el = $('fv-toast');
    const txt = $('fv-toast-text');
    if (!el || !txt) return;
    txt.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3200);
  };

  /* ===================================================================
     THEME & PREFERENCES
  =================================================================== */
  const applyTheme = (mode) => {
    state.theme = mode === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    writeStore(KEYS.THEME, state.theme);
    const isDark = state.theme === 'dark';
    $('theme-icon-moon')?.classList.toggle('hidden', isDark);
    $('theme-icon-sun')?.classList.toggle('hidden', !isDark);
  };

  const applyReaderTheme = (mode) => {
    state.readerTheme = ['paper', 'sepia', 'night'].includes(mode) ? mode : 'paper';
    $('reader-modal')?.setAttribute('data-reader-theme', state.readerTheme);
    writeStore(KEYS.READER_THEME, state.readerTheme);
    document.querySelectorAll('[data-r-theme]').forEach((b) => {
      b.classList.toggle('is-active', b.dataset.rTheme === state.readerTheme);
    });
  };

  /* ===================================================================
     360° 3D HARDCOVER GENERATOR
  =================================================================== */
  const coverMotifSVG = (book) => {
    const accent = book.accentColor || '#d9a45b';
    if (book.section === 'study') {
      return `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <circle cx="32" cy="32" r="24" stroke="${accent}" stroke-opacity="0.45" stroke-width="1"/>
        <circle cx="32" cy="32" r="15" stroke="${accent}" stroke-width="1.2" stroke-dasharray="3 3"/>
        <path d="M22 32h20M32 22v20" stroke="${accent}" stroke-opacity="0.7" stroke-width="1.2"/>
        <circle cx="32" cy="32" r="3" fill="${accent}"/>
      </svg>`;
    }
    if (book.genre === 'mystery') {
      return `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <circle cx="28" cy="28" r="14" stroke="${accent}" stroke-width="1.5"/>
        <circle cx="28" cy="28" r="8" stroke="#faf6f0" stroke-opacity="0.55" stroke-width="1"/>
        <line x1="38.5" y1="38.5" x2="51" y2="51" stroke="${accent}" stroke-width="2.4" stroke-linecap="round"/>
      </svg>`;
    }
    if (book.genre === 'gothic') {
      return `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path d="M40 16a18 18 0 1 0 0 32 14 14 0 1 1 0-32z" fill="${accent}" fill-opacity="0.22" stroke="${accent}" stroke-width="1.4"/>
        <circle cx="44" cy="24" r="1.6" fill="#faf6f0"/>
        <circle cx="48" cy="34" r="1.1" fill="${accent}"/>
      </svg>`;
    }
    if (book.genre === 'scifi' || book.genre === 'adventure') {
      return `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <circle cx="32" cy="32" r="21" stroke="${accent}" stroke-opacity="0.5" stroke-width="1" stroke-dasharray="3 3"/>
        <polygon points="32,12 36,28 52,32 36,36 32,52 28,36 12,32 28,28" fill="${accent}" fill-opacity="0.2" stroke="${accent}" stroke-width="1.3"/>
        <circle cx="32" cy="32" r="3" fill="#faf6f0"/>
      </svg>`;
    }
    if (book.genre === 'poetry') {
      return `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <path d="M32 14c-8 10-8 22 0 32 8-10 8-22 0-32z" fill="${accent}" fill-opacity="0.22" stroke="${accent}" stroke-width="1.3"/>
        <path d="M32 46c-12-2-18-10-16-20 8 2 14 8 16 20zm0 0c12-2 18-10 16-20-8 2-14 8-16 20z" stroke="#faf6f0" stroke-opacity="0.7" stroke-width="1.1"/>
      </svg>`;
    }
    return `<svg width="64" height="64" viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <polygon points="32,8 37,27 56,32 37,37 32,56 27,37 8,32 27,27" fill="${accent}" fill-opacity="0.18" stroke="${accent}" stroke-width="1.3"/>
      <circle cx="32" cy="32" r="4.5" stroke="#faf6f0" stroke-width="1.2"/>
    </svg>`;
  };

  const buildBook3DFaces = (book, compact) => {
    const titleSz = compact ? '11.5px' : '15.5px';
    const authorSz = compact ? '10px' : '12.5px';
    const pagesLabel = book.pages ? `${book.pages}p` : 'PDF';

    const frontInner = `
      <div class="cover-top-meta">
        <span>${esc(book.code || 'PDF')}</span>
        <span>${book.pdfUrl || book.isUploaded ? 'PDF' : book.access === 'members' ? 'Member' : 'Free'}</span>
      </div>
      ${book.coverImage ? '' : `<div class="cover-motif">${coverMotifSVG(book)}</div>`}
      <div class="cover-title-block">
        <div class="cover-title" style="font-size:${titleSz};">${esc(book.title)}</div>
        <div class="cover-author" style="font-size:${authorSz};">${esc(book.author)}</div>
        <div class="cover-bottom-bar">
          <span>FOLIOVAULT</span>
          <span>${esc(pagesLabel)}</span>
        </div>
      </div>
    `;

    const frontHtml = book.coverImage
      ? `<div class="book-face book-front has-art" style="background:${esc(book.coverBg)};">
          <img class="book-cover-img" src="${esc(book.coverImage)}" alt="${esc(book.title)} cover" loading="lazy" />
          <div class="book-front-scrim">${frontInner}</div>
        </div>`
      : `<div class="book-face book-front no-art" style="background:${esc(book.coverBg)};">
          ${frontInner}
        </div>`;

    return `
      ${frontHtml}
      <div class="book-face book-back" style="background:${esc(book.coverBg)};">
        <div>
          <div style="font-family:var(--font-mono); font-size:7.5px; letter-spacing:0.14em; color:${esc(book.accentColor || '#d9a45b')}; margin-bottom:8px;">ARCHIVAL EDITION</div>
          <p class="font-serif" style="margin:0; font-size:10.5px; line-height:1.4; color:rgba(250,245,238,0.88);">${esc(book.synopsis || book.overview)}</p>
        </div>
        <div style="padding-top:8px; border-top:1px solid rgba(255,248,232,0.22); display:flex; align-items:center; justify-content:space-between;">
          <div>
            <div style="font-family:var(--font-mono); font-size:7px; opacity:0.65;">${book.isUploaded ? 'FILE SIZE' : 'PRINT MRP'}</div>
            <div style="font-family:var(--font-mono); font-size:11px; font-weight:600; color:${esc(book.accentColor || '#e4c385')};">${book.isUploaded ? esc(formatBytes(book.fileSize)) : `₹${esc(book.mrp || 0)}`}</div>
          </div>
          <span style="font-family:var(--font-mono); font-size:7.5px; padding:2px 6px; border-radius:4px; background:rgba(255,248,232,0.14);">IN VAULT</span>
        </div>
      </div>
      <div class="book-face book-spine" style="background:${esc(book.spineBg || '#241517')};">
        <span style="font-family:var(--font-mono); font-size:7px; opacity:0.75;">${esc(book.code || 'FV')}</span>
        <span class="font-display" style="font-size:8.5px; font-weight:600; writing-mode:vertical-rl; transform:rotate(180deg); max-height:150px; overflow:hidden; text-overflow:ellipsis;">${esc(book.title)}</span>
        <span style="width:5px; height:5px; border-radius:50%; background:${esc(book.accentColor || '#d9a45b')};"></span>
      </div>
      <div class="book-face book-pages-right">
        <span style="font-family:var(--font-mono); font-size:7.5px; font-weight:600; color:#5b4d3e; letter-spacing:0.12em; writing-mode:vertical-rl;">${esc(book.pages ? `${book.pages} PAGES` : 'DIGITAL PDF')}</span>
      </div>
      <div class="book-face book-pages-top"></div>
      <div class="book-face book-pages-bottom"></div>
    `;
  };

  const computeTelemetry = (book, ry) => {
    const a = ((ry % 360) + 360) % 360;
    if (a >= 135 && a <= 225) {
      return {
        face: 'Back Cover • Synopsis & Value',
        text: `${book.synopsis || book.overview}${book.mrp ? ` — Print MRP ₹${book.mrp}.` : ''}`
      };
    }
    if (a > 225 && a < 315) {
      return {
        face: `Page Block • ${book.pages || 'Full'} Pages`,
        text: `Archival edition spanning ${book.pages || 'variable'} pages ready for byte-range streaming.`
      };
    }
    if (a >= 45 && a < 135) {
      return {
        face: `Clothbound Spine • ${book.code || 'FV'}`,
        text: `Bound spine stamped ${book.code || 'FV'} for ${book.author}.`
      };
    }
    return { face: 'Front Cover • Edition Overview', text: book.overview };
  };

  const syncHero3D = () => {
    const el = $('hero-book-3d');
    const book = getBook(state.heroBookId);
    if (!el || !book) return;
    el.style.setProperty('--rx', `${state.heroRx.toFixed(1)}deg`);
    el.style.setProperty('--ry', `${state.heroRy.toFixed(1)}deg`);
    const t = computeTelemetry(book, state.heroRy);
    if ($('hero-face-label')) $('hero-face-label').textContent = t.face;
    if ($('hero-face-desc')) $('hero-face-desc').textContent = t.text;
    if ($('hero-code-badge')) $('hero-code-badge').textContent = `${book.code} • ${book.pages} pp PDF`;
  };

  const syncStudio3D = () => {
    const el = $('studio-book-3d');
    const book = getBook(state.studioBookId);
    if (!el || !book) return;
    el.style.setProperty('--rx', `${state.studioRx.toFixed(1)}deg`);
    el.style.setProperty('--ry', `${state.studioRy.toFixed(1)}deg`);
    const t = computeTelemetry(book, state.studioRy);
    if ($('studio-face-label')) $('studio-face-label').textContent = t.face;
    if ($('studio-face-desc')) $('studio-face-desc').textContent = t.text;
  };

  const bindDrag3D = (elId, getFn, setFn) => {
    const el = $(elId);
    if (!el) return;
    let active = false, lx = 0, ly = 0;
    const onDown = (e) => {
      active = true;
      lx = e.clientX;
      ly = e.clientY;
      el.setPointerCapture?.(e.pointerId);
    };
    const onMove = (e) => {
      if (!active) return;
      const cur = getFn();
      setFn(Math.max(-32, Math.min(32, cur.rx - (e.clientY - ly) * 0.4)), cur.ry + (e.clientX - lx) * 0.65);
      lx = e.clientX;
      ly = e.clientY;
    };
    const onUp = () => { active = false; };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  };

  const openStudio = (bookId) => {
    const book = getBook(bookId);
    if (!book) return;
    state.studioBookId = book.id;
    state.studioRx = 6;
    state.studioRy = -24;
    $('studio-kicker').textContent = `360° Studio • ${book.code} • ${book.category}`;
    $('studio-title').textContent = book.title;
    $('studio-author').textContent = `by ${book.author} • ${book.pages || 'Full'} pages`;
    $('studio-book-3d').innerHTML = buildBook3DFaces(book, false);
    $('studio-zoom-range').value = '1';
    $('studio-zoom-box').style.transform = 'scale(1)';
    $('studio-zoom-pct').textContent = '100%';
    syncStudio3D();
    $('studio-modal').classList.remove('hidden');
  };

  /* ===================================================================
     CATALOG & LIBRARY RENDERERS
  =================================================================== */
  const renderBookCard = (book) => {
    const unlocked = isBookUnlocked(book);
    const prog = state.library[book.id];
    const hasPdf = !!(book.pdfUrl || book.isUploaded);
    const total = hasPdf ? (book.pages || 1) : (book.chapters?.length || 1);
    const curPage = prog ? (hasPdf ? (prog.pdfPage || 1) : Math.min((prog.chapterIdx || 0) + 1, total)) : 0;
    const pct = prog ? Math.min(100, Math.round((curPage / Math.max(1, total)) * 100)) : 0;

    let topBadge = `<span class="badge badge-free">Free</span>`;
    if (book.isUploaded) topBadge = `<span class="badge badge-pdf">Uploaded PDF</span>`;
    else if (hasPdf) topBadge = `<span class="badge badge-pdf">Full PDF</span>`;
    else if (book.access === 'members') topBadge = unlocked ? `<span class="badge badge-free">Unlocked</span>` : `<span class="badge badge-member">Members</span>`;

    const progressHtml = prog
      ? `<div class="book-card-progress">
          <div style="display:flex; justify-content:space-between; font-family:var(--font-mono); font-size:10px; color:var(--ink-muted);">
            <span>${hasPdf ? `Page ${curPage} / ${total}` : `Ch ${curPage} / ${total}`}</span>
            <span>${prog.bookmarked ? 'Bookmarked' : `${pct}%`}</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%;"></div></div>
        </div>`
      : '';

    const removeBtn = book.isUploaded
      ? `<button type="button" data-delete-upload="${esc(book.id)}" class="btn btn-ghost btn-sm" style="color:var(--accent);" title="Remove uploaded PDF">&times;</button>`
      : `<button type="button" data-inspect-book="${esc(book.id)}" class="btn btn-secondary btn-sm">360&deg;</button>`;

    return `
      <article class="book-card">
        <div class="book-card-stage" data-read-book="${esc(book.id)}">
          <div class="book-card-badges">
            <span class="badge badge-neutral">${esc(book.code || 'PDF')}</span>
            ${topBadge}
          </div>
          <div class="book-scene" style="--bw: 132px; --bh: 192px; --bt: 26px; margin-top:16px;">
            <div class="book-3d card-book-hover" style="--rx: 5deg; --ry: -20deg;">
              ${buildBook3DFaces(book, true)}
            </div>
          </div>
        </div>
        <div class="book-card-body">
          <div>
            <h3 class="book-card-title">${esc(book.title)}</h3>
            <p class="book-card-author">${esc(book.author)}</p>
            <p class="book-card-desc">${esc(book.overview)}</p>
          </div>
          <div class="book-card-meta">
            <span>${esc(book.category)}</span>
            <span>${book.isUploaded ? esc(formatBytes(book.fileSize)) : `${esc(book.pages)} pp`}</span>
          </div>
          ${progressHtml}
          <div class="book-card-actions">
            <button type="button" data-read-book="${esc(book.id)}" class="btn btn-primary btn-sm">
              ${!unlocked ? 'Join to Read' : prog ? 'Continue Reading' : hasPdf ? 'Open PDF' : 'Read'}
            </button>
            ${removeBtn}
          </div>
        </div>
      </article>
    `;
  };

  const renderCatalogs = () => {
    const list = allBooks();

    // E-Books
    const eq = state.ebooksQuery.trim().toLowerCase();
    const ebooks = list.filter((b) => {
      if (state.ebooksFilter === 'uploaded') return !!b.isUploaded;
      if (state.ebooksFilter === 'custom') return !!b.isCustom;
      if (b.section !== 'ebooks' && !b.isCustom && !b.isUploaded) return false;
      if (state.ebooksFilter === 'Famous Writers' && b.category !== 'Famous Writers') return false;
      if (state.ebooksFilter.startsWith('genre:')) {
        const g = state.ebooksFilter.slice(6);
        if (g === 'scifi') {
          if (b.genre !== 'scifi' && b.genre !== 'adventure') return false;
        } else if (b.genre !== g) {
          return false;
        }
      }
      if (state.ebooksFilter === 'free' && b.access !== 'free') return false;
      if (state.ebooksFilter === 'members' && b.access !== 'members') return false;
      return !eq || `${b.title} ${b.author} ${b.code} ${b.overview} ${b.genre || ''}`.toLowerCase().includes(eq);
    });
    $('ebooks-grid').innerHTML = ebooks.length
      ? ebooks.map(renderBookCard).join('')
      : `<div class="empty-state" style="grid-column:1/-1;"><h3>No matching books</h3><p>Try another keyword or upload your own PDF.</p></div>`;

    // Study
    const sq = state.studyQuery.trim().toLowerCase();
    const streams = ['Class 12', 'Engineering', 'Medicine', 'Exam Essentials'];
    const study = list.filter((b) => {
      if (!streams.includes(b.category)) return false;
      if (state.studyTab !== 'All' && b.category !== state.studyTab) return false;
      return !sq || `${b.title} ${b.author} ${b.code} ${b.overview}`.toLowerCase().includes(sq);
    });
    $('study-count-label').textContent = `${study.length} Volume${study.length === 1 ? '' : 's'}`;
    $('study-grid').innerHTML = study.length
      ? study.map(renderBookCard).join('')
      : `<div class="empty-state" style="grid-column:1/-1;"><h3>No matching study volumes</h3></div>`;

    // Manga
    $('manga-grid').innerHTML = list.filter((b) => b.category === 'Manga').map(renderBookCard).join('');

    // Stats & Library Badge
    const pdfBooks = list.filter((b) => b.pdfUrl || b.isUploaded);
    const totalPdfPages = pdfBooks.reduce((sum, b) => sum + (Number(b.pages) || 0), 0);
    if ($('stat-total-pdfs')) $('stat-total-pdfs').textContent = String(pdfBooks.length);
    if ($('stat-total-pages')) $('stat-total-pages').textContent = totalPdfPages.toLocaleString();

    const libIds = [...new Set([...state.uploadedBooks.map((b) => b.id), ...Object.keys(state.library)])].filter((id) =>
      allBooks().some((b) => b.id === id)
    );
    $('library-badge').textContent = String(libIds.length);
    if ($('stat-saved-words')) $('stat-saved-words').textContent = String(state.vocab.length);

    if (!libIds.length) {
      $('library-empty').classList.remove('hidden');
      $('library-grid').innerHTML = '';
    } else {
      $('library-empty').classList.add('hidden');
      const ordered = libIds.map(getBook).sort((a, b) => (state.library[b.id]?.updatedAt || 0) - (state.library[a.id]?.updatedAt || 0));
      $('library-grid').innerHTML = ordered.map(renderBookCard).join('');
    }

    renderVocabLibrary();
    renderNotesLibrary();
  };

  const renderVocabLibrary = () => {
    const grid = $('vocab-grid');
    const empty = $('vocab-empty');
    if (!grid || !empty) return;
    if (!state.vocab.length) {
      empty.classList.remove('hidden');
      grid.innerHTML = '';
      return;
    }
    empty.classList.add('hidden');
    grid.innerHTML = state.vocab.map((v, i) => `
      <div class="vocab-card">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <div class="font-display" style="font-size:1.2rem; font-weight:600;">${esc(v.word)}</div>
            <div style="display:flex; gap:8px; align-items:center; margin-top:2px;">
              <span class="badge badge-pdf">${esc(v.pos || 'term')}</span>
              ${v.phonetic ? `<span class="font-mono" style="font-size:11px; color:var(--ink-muted);">${esc(v.phonetic)}</span>` : ''}
            </div>
          </div>
          <div style="display:flex; gap:4px;">
            <button type="button" data-speak-word="${esc(v.word)}" data-speak-audio="${esc(v.audio || '')}" class="btn-icon" style="width:30px; height:30px;" title="Pronounce">&#9654;</button>
            <button type="button" data-remove-vocab="${i}" class="btn-icon" style="width:30px; height:30px;" title="Remove">&times;</button>
          </div>
        </div>
        <p class="font-serif" style="margin:4px 0 0; font-size:0.98rem; line-height:1.48; color:var(--ink);">${esc(v.def)}</p>
        ${v.example ? `<p class="font-serif" style="margin:0; font-size:0.9rem; font-style:italic; color:var(--ink-muted);">“${esc(v.example)}”</p>` : ''}
        <div class="font-mono" style="font-size:10px; color:var(--ink-muted); margin-top:auto; padding-top:6px;">${esc(v.bookTitle || 'FolioVault')}</div>
      </div>
    `).join('');
  };

  const renderNotesLibrary = () => {
    const grid = $('notes-grid');
    const empty = $('notes-empty');
    if (!grid || !empty) return;
    if (!state.notes.length) {
      empty.classList.remove('hidden');
      grid.innerHTML = '';
      return;
    }
    empty.classList.add('hidden');
    grid.innerHTML = state.notes.map((n) => `
      <div class="note-card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span class="badge badge-member">${esc(n.bookTitle)} &bull; p.${esc(n.page)}</span>
          <button type="button" data-remove-note="${esc(n.id)}" class="btn-icon" style="width:28px; height:28px;" title="Remove highlight">&times;</button>
        </div>
        <blockquote class="note-quote">${esc(n.text)}</blockquote>
        <button type="button" data-jump-note="${esc(n.id)}" class="btn btn-secondary btn-sm" style="align-self:flex-start; margin-top:auto;">Open at page ${esc(n.page)}</button>
      </div>
    `).join('');
  };

  const renderChannels = () => {
    const grid = $('channels-grid');
    if (!grid) return;
    const books = allBooks();
    grid.innerHTML = state.channels.map((ch) => {
      const count = books.filter((b) => b.channelId === ch.id).length;
      const joined = state.memberships.includes(ch.id);
      return `
        <div class="channel-card">
          <div>
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
              <span class="font-mono" style="font-size:12px; color:var(--accent); font-weight:600;">${esc(ch.handle)}</span>
              <span class="badge badge-neutral">${count} books</span>
            </div>
            <h3 class="font-display" style="margin:0 0 6px; font-size:1.25rem;">${esc(ch.name)}</h3>
            <p class="font-serif" style="margin:0; font-size:1rem; color:var(--ink-secondary);">${esc(ch.bio)}</p>
          </div>
          <div style="display:flex; flex-direction:column; gap:10px;">
            <div class="font-mono" style="font-size:11px; color:var(--ink-muted); padding:8px 10px; border-radius:8px; background:var(--bg-page-subtle);">
              ${ch.membershipEnabled ? `Membership ₹${esc(ch.membershipPrice)}/mo • ${joined ? 'Joined' : 'Optional'}` : 'Open Public Shelf'}
            </div>
            <div style="display:flex; gap:8px;">
              <button type="button" data-open-channel="${esc(ch.id)}" class="btn btn-secondary btn-sm" style="flex:1;">View Shelf</button>
              ${ch.membershipEnabled && !joined ? `<button type="button" data-join-channel="${esc(ch.id)}" class="btn btn-primary btn-sm">Join</button>` : ''}
            </div>
          </div>
        </div>
      `;
    }).join('');
  };

  const inspectChannel = (channelId) => {
    state.activeChannelId = channelId;
    const ch = getChannel(channelId);
    const box = $('channel-detail-box');
    if (!box || !ch) return;
    const chBooks = allBooks().filter((b) => b.channelId === ch.id);
    const joined = state.memberships.includes(ch.id);
    box.innerHTML = `
      <div style="display:flex; flex-wrap:wrap; justify-content:space-between; align-items:flex-start; gap:14px; padding-bottom:16px; margin-bottom:20px; border-bottom:1px solid var(--border);">
        <div>
          <span class="font-mono" style="font-size:11px; color:var(--accent); font-weight:600;">${esc(ch.handle)} &bull; ${esc(ch.ownerEmail)}</span>
          <h3 class="font-display" style="font-size:1.5rem; margin:4px 0;">${esc(ch.name)}</h3>
          <p class="font-serif" style="margin:0; color:var(--ink-secondary);">${esc(ch.bio)}</p>
        </div>
        <div style="display:flex; gap:8px;">
          ${ch.membershipEnabled && !joined ? `<button type="button" data-join-channel="${esc(ch.id)}" class="btn btn-primary btn-sm">Join (₹${esc(ch.membershipPrice)}/mo)</button>` : ''}
          <button type="button" id="close-ch-detail" class="btn btn-ghost btn-sm">Close</button>
        </div>
      </div>
      <div class="books-grid">${chBooks.map(renderBookCard).join('')}</div>
    `;
    box.classList.remove('hidden');
    $('close-ch-detail').addEventListener('click', () => box.classList.add('hidden'));
  };

  /* ===================================================================
     NAVIGATION
  =================================================================== */
  const switchView = (view) => {
    state.activeView = view;
    ['ebooks', 'study', 'manga', 'channels', 'library'].forEach((v) => {
      $(`view-${v}`)?.classList.toggle('hidden', v !== view);
    });
    document.querySelectorAll('.nav-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.nav === view));
    document.querySelectorAll('.mob-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.nav === view || (view === 'study' && btn.id === 'mob-study-btn'));
    });
    if (view === 'channels') renderChannels();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const selectStudyStream = (stream) => {
    state.studyTab = stream;
    document.querySelectorAll('[data-study-tab]').forEach((btn) => btn.classList.toggle('is-active', btn.dataset.studyTab === stream));
    $('desk-study-dropdown').classList.remove('is-open');
    $('mob-study-modal').classList.add('hidden');
    switchView('study');
    renderCatalogs();
  };

  const switchLibTab = (tab) => {
    state.libTab = tab;
    document.querySelectorAll('[data-lib-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.libTab === tab));
    ['books', 'words', 'notes'].forEach((t) => $(`lib-panel-${t}`)?.classList.toggle('hidden', t !== tab));
  };

  /* ===================================================================
     READER CORE: OPEN, PDF STREAMING, PROGRESS, SIDEBAR
  =================================================================== */
  const setReaderStatus = (msg, show) => {
    const el = $('rdr-status-banner');
    if (!el) return;
    if (!show || !msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  };

  const saveReaderProgress = () => {
    if (!state.readerBookId) return;
    const prev = state.library[state.readerBookId] || { bookmarked: false, chapterIdx: 0, pdfPage: 1 };
    state.library[state.readerBookId] = {
      ...prev,
      chapterIdx: state.readerChapterIdx,
      pdfPage: state.pdfActive ? pdfEngine.currentPage : prev.pdfPage || 1,
      updatedAt: Date.now()
    };
    writeStore(KEYS.LIBRARY, state.library);
    syncBookmarkUI();
  };

  const syncBookmarkUI = () => {
    const bm = !!state.library[state.readerBookId]?.bookmarked;
    $('rdr-bookmark-btn')?.classList.toggle('is-active', bm);
    const svg = $('rdr-bm-icon');
    if (svg) svg.setAttribute('fill', bm ? 'currentColor' : 'none');
  };

  const syncPdfProgressUI = (page, total) => {
    const safeTotal = Math.max(1, total || 1);
    const safePage = Math.max(1, Math.min(safeTotal, page || 1));
    const pct = Math.round((safePage / safeTotal) * 100);
    const book = getBook(state.readerBookId);
    $('rdr-sub').textContent = `Page ${safePage} of ${safeTotal}${book?.fileSize ? ` • ${formatBytes(book.fileSize)}` : ''} • ${pdfEngine.sourceMode === 'stream-file' ? 'Local Stream' : 'Range Stream'}`;
    $('rdr-scrubber').max = String(safeTotal);
    $('rdr-scrubber').value = String(safePage);
    $('rdr-page-input').max = String(safeTotal);
    $('rdr-page-input').value = String(safePage);
    $('rdr-page-total').textContent = `/ ${safeTotal}`;
    $('rdr-percent').textContent = `${pct}%`;
    $('rdr-prev-btn').disabled = safePage <= 1;
    $('rdr-next-btn').disabled = safePage >= safeTotal;
    // Update active state in TOC and thumbnails
    document.querySelectorAll('.thumb-item').forEach((el) => el.classList.toggle('is-active', parseInt(el.dataset.thumbPage, 10) === safePage));
    document.querySelectorAll('.toc-item').forEach((el) => el.classList.toggle('is-active', parseInt(el.dataset.tocPage, 10) === safePage));
  };

  const openReaderShell = () => {
    state.readerOpen = true;
    document.body.style.overflow = 'hidden';
    $('reader-modal').classList.remove('hidden');
    applyReaderTheme(state.readerTheme);
    document.querySelectorAll('[data-r-mode]').forEach((b) => b.classList.toggle('is-active', b.dataset.rMode === state.readerMode));
    $('r-zoom-range').value = String(state.readerZoom);
    $('r-zoom-label').textContent = `${Math.round(state.readerZoom * 100)}%`;
  };

  const closeReaderShell = () => {
    state.readerOpen = false;
    document.body.style.overflow = '';
    pdfEngine.cancelSearch();
    $('reader-modal').classList.add('hidden');
    $('dict-card').classList.add('hidden');
    $('lens-sheet').classList.add('hidden');
    $('reader-settings-popover').classList.add('hidden');
    renderCatalogs();
  };

  const showTextMode = () => {
    const book = getBook(state.readerBookId);
    if (!book) return;
    state.pdfActive = false;
    $('pdf-pages-host').classList.add('hidden');
    $('text-sheet').classList.remove('hidden');
    $('r-pdf-mode-wrap').classList.add('hidden');
    $('r-zoom-wrap').classList.add('hidden');
    $('r-font-wrap').classList.remove('hidden');
    $('rdr-close-pdf-btn').classList.add('hidden');

    const chapters = book.chapters?.length
      ? book.chapters
      : [{ title: book.title, paragraphs: [book.synopsis || book.overview || ''] }];
    if (state.readerChapterIdx >= chapters.length) state.readerChapterIdx = 0;
    const ch = chapters[state.readerChapterIdx] || chapters[0];
    state.currentPlainText = (ch.paragraphs || [ch.summary || book.overview || '']).join(' ');

    $('rdr-title').textContent = book.title;
    $('rdr-sub').textContent = `Chapter ${state.readerChapterIdx + 1} of ${chapters.length} • ${book.author}`;
    $('rdr-heading').textContent = ch.title;
    $('rdr-chapter-progress').textContent = `Ch ${state.readerChapterIdx + 1} / ${chapters.length}`;

    const sizes = { sm: '1.08rem', md: '1.24rem', lg: '1.42rem', xl: '1.62rem' };
    $('rdr-prose').style.fontSize = sizes[state.readerFont] || '1.24rem';
    $('rdr-prose').innerHTML = (ch.paragraphs || [book.overview])
      .map((p) => `<p>${wrapWords(p)}</p>`)
      .join('');

    $('rdr-scrubber').max = String(chapters.length);
    $('rdr-scrubber').value = String(state.readerChapterIdx + 1);
    $('rdr-page-input').max = String(chapters.length);
    $('rdr-page-input').value = String(state.readerChapterIdx + 1);
    $('rdr-page-total').textContent = `/ ${chapters.length}`;
    $('rdr-percent').textContent = `${Math.round(((state.readerChapterIdx + 1) / chapters.length) * 100)}%`;
    $('rdr-prev-btn').disabled = state.readerChapterIdx <= 0;
    $('rdr-next-btn').disabled = state.readerChapterIdx >= chapters.length - 1;
    $('rdr-viewport').scrollTop = 0;

    renderDictSuggestions(book);
    renderSidebarContents();
    saveReaderProgress();
  };

  const wrapWords = (text) =>
    String(text || '')
      .split(/(\s+)/)
      .map((tok) => {
        if (!tok || /^\s+$/.test(tok)) return tok;
        const clean = tok.replace(/[^a-zA-Z0-9'-]/g, '');
        return clean.length >= 2
          ? `<span class="tap-word" data-word="${esc(clean)}">${esc(tok)}</span>`
          : esc(tok);
      })
      .join('');

  const activatePdfUI = (book, startPage) => {
    state.pdfActive = true;
    $('text-sheet').classList.add('hidden');
    $('pdf-pages-host').classList.remove('hidden');
    $('r-pdf-mode-wrap').classList.remove('hidden');
    $('r-zoom-wrap').classList.remove('hidden');
    $('r-font-wrap').classList.add('hidden');
    $('rdr-close-pdf-btn').classList.toggle('hidden', !book.chapters?.length);
    $('rdr-title').textContent = book.title;
    pdfEngine.mount($('pdf-pages-host'), $('rdr-viewport'), {
      mode: state.readerMode,
      zoom: state.readerZoom,
      fitMode: state.readerFit
    });
    renderDictSuggestions(book);
    syncPdfProgressUI(startPage, pdfEngine.numPages);
    setReaderStatus(null, false);
  };

  const openBookReader = async (bookId, targetPageOverride = null) => {
    const book = getBook(bookId);
    if (!book) return;
    if (!isBookUnlocked(book)) {
      const ch = getChannel(book.channelId);
      toast(`Members-only edition. Opening ${ch.name}.`);
      switchView('channels');
      inspectChannel(ch.id);
      return;
    }

    $('global-search-results').classList.add('hidden');
    $('dict-card').classList.add('hidden');
    $('lens-sheet').classList.add('hidden');
    state.searchMatches = [];
    state.searchMatchIdx = -1;
    $('pdf-search-results').innerHTML = '';
    $('pdf-search-status').textContent = 'Type to search every page';
    $('search-prev-btn').disabled = true;
    $('search-next-btn').disabled = true;

    state.readerBookId = book.id;
    const saved = state.library[book.id];
    state.readerChapterIdx = saved?.chapterIdx || 0;
    const startPdfPage = targetPageOverride || saved?.pdfPage || 1;

    openReaderShell();
    syncBookmarkUI();

    // Case 1: Uploaded local PDF (streaming File slice!)
    if (book.isUploaded) {
      let fileBlob = sessionFiles.get(book.id) || null;
      if (!fileBlob) fileBlob = await getPdfBlob(book.id);
      if (!fileBlob) {
        toast('This large PDF was session-only. Please drop/select it again.');
        closeReaderShell();
        return;
      }
      setReaderStatus(`Opening ${book.title} via chunked range streaming…`, true);
      try {
        const info = await pdfEngine.loadFromFile(fileBlob, book.title);
        if (info.numPages !== book.pages) {
          book.pages = info.numPages;
          writeStore(KEYS.UPLOADED_META, state.uploadedBooks);
        }
        activatePdfUI(book, Math.min(startPdfPage, info.numPages));
        await pdfEngine.renderView(Math.min(startPdfPage, info.numPages));
        state.outlineItems = await pdfEngine.getOutline();
        renderSidebarContents();
        saveReaderProgress();
        return;
      } catch {
        setReaderStatus('Unable to read this PDF file. It may be corrupted or encrypted.', true);
        return;
      }
    }

    // Case 2: Hosted PDF (HTTP 206 Byte-Range streaming)
    if (book.pdfUrl) {
      state.pdfActive = false;
      $('text-sheet').classList.add('hidden');
      $('pdf-pages-host').innerHTML = '';
      $('pdf-pages-host').classList.remove('hidden');
      $('rdr-title').textContent = book.title;
      $('rdr-sub').textContent = `Loading ${book.pages || ''} pages…`;
      $('rdr-page-input').value = String(startPdfPage);
      $('rdr-page-total').textContent = `/ ${book.pages || 1}`;
      $('rdr-scrubber').max = String(book.pages || 1);
      $('rdr-scrubber').value = String(startPdfPage);
      setReaderStatus(`Streaming full PDF (${book.title})…`, true);
      try {
        const info = await pdfEngine.loadFromUrl(book.pdfUrl, book.title);
        book.pages = info.numPages;
        activatePdfUI(book, Math.min(startPdfPage, info.numPages));
        await pdfEngine.renderView(Math.min(startPdfPage, info.numPages));
        state.outlineItems = await pdfEngine.getOutline();
        renderSidebarContents();
        saveReaderProgress();
      } catch {
        showTextMode();
        setReaderStatus('Full PDF could not be streamed (offline or file:// mode). Showing summary — click Open PDF to load from disk.', true);
      }
      return;
    }

    // Case 3: Built-in chapter edition
    pdfEngine.destroy();
    setReaderStatus(null, false);
    showTextMode();
  };

  /* Handle user uploading or dropping ANY PDF file */
  const handlePdfUpload = async (file) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      toast('Please choose a valid .pdf file.');
      return;
    }
    const cleanTitle = file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const id = `upload-${file.size}-${cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24)}`;

    // Keep live File reference immediately for zero-copy streaming
    sessionFiles.set(id, file);

    // Check if already in uploaded list
    let meta = state.uploadedBooks.find((b) => b.id === id);
    if (!meta) {
      const palettes = [
        { bg: 'linear-gradient(155deg, #3c2629 0%, #201416 100%)', spine: '#2a1a1c', accent: '#d8a56f' },
        { bg: 'linear-gradient(155deg, #213742 0%, #131f26 100%)', spine: '#172730', accent: '#cfa362' },
        { bg: 'linear-gradient(155deg, #2f3e33 0%, #19221c 100%)', spine: '#202b24', accent: '#d9b980' }
      ];
      const pal = palettes[state.uploadedBooks.length % palettes.length];
      meta = {
        id,
        title: cleanTitle,
        author: 'Personal Upload',
        section: 'ebooks',
        category: 'My PDFs',
        code: 'PDF',
        pages: 0,
        fileSize: file.size,
        coverBg: pal.bg,
        spineBg: pal.spine,
        accentColor: pal.accent,
        channelId: 'ch-folio-official',
        access: 'free',
        isUploaded: true,
        overview: `Uploaded PDF (${formatBytes(file.size)}) — streams page-by-page smoothly in FolioVault.`,
        synopsis: `Local book added from your device (${formatBytes(file.size)}). Stored privately in your browser.`,
        vocabWords: ['sanctuary', 'perspicacity', 'verisimilitude'],
        chapters: []
      };
      state.uploadedBooks.unshift(meta);
      writeStore(KEYS.UPLOADED_META, state.uploadedBooks);
    }

    toast(`Opening "${cleanTitle}" (${formatBytes(file.size)})…`);
    await openBookReader(id);

    // Persist in IndexedDB quietly in background (for files <= 180MB)
    savePdfBlob(id, file, { title: cleanTitle }).then((res) => {
      if (res.persisted) {
        toast(`Saved "${cleanTitle}" to My Library for next visit.`);
      } else if (res.reason === 'too-large') {
        toast(`Large PDF (${formatBytes(file.size)}) opened in instant streaming mode.`);
      }
    });
    renderCatalogs();
  };

  /* Sidebar Tabs: Contents / Thumbnails / Notes */
  const renderSidebarContents = () => {
    // 1) TOC / Chapters
    const tocEl = $('sb-panel-toc');
    if (tocEl) {
      if (state.pdfActive) {
        if (state.outlineItems.length) {
          tocEl.innerHTML = state.outlineItems.map((it) => `
            <button type="button" class="toc-item ${it.page === pdfEngine.currentPage ? 'is-active' : ''}" data-toc-page="${it.page || 1}" style="padding-left:${10 + (it.level || 0) * 14}px;">
              <span>${esc(it.title)}</span>
              ${it.page ? `<span class="toc-pg">${it.page}</span>` : ''}
            </button>
          `).join('');
        } else {
          tocEl.innerHTML = `<p style="font-family:var(--font-serif); color:var(--r-muted); font-size:0.95rem; padding:8px;">No embedded outline in this PDF. Use the <strong>Pages</strong> tab or <strong>Search</strong> to navigate.</p>`;
        }
      } else {
        const book = getBook(state.readerBookId);
        const chs = book?.chapters || [];
        tocEl.innerHTML = chs.map((c, i) => `
          <button type="button" class="toc-item ${i === state.readerChapterIdx ? 'is-active' : ''}" data-toc-ch="${i}">
            <span>${esc(c.title)}</span>
            <span class="toc-pg">${i + 1}</span>
          </button>
        `).join('');
      }
    }

    // 2) Lazy Page Thumbnails
    const thEl = $('sb-panel-thumbs');
    if (thEl) {
      if (state.thumbObserver) {
        state.thumbObserver.disconnect();
        state.thumbObserver = null;
      }
      if (!state.pdfActive || !pdfEngine.numPages) {
        thEl.innerHTML = `<p style="grid-column:1/-1; font-family:var(--font-serif); color:var(--r-muted); font-size:0.92rem; padding:8px;">Thumbnails appear when viewing a PDF.</p>`;
      } else if (state.sidebarTab === 'thumbs') {
        const maxThumbs = Math.min(pdfEngine.numPages, 400);
        thEl.innerHTML = Array.from({ length: maxThumbs }, (_, i) => {
          const p = i + 1;
          return `<button type="button" class="thumb-item ${p === pdfEngine.currentPage ? 'is-active' : ''}" data-thumb-page="${p}">
            <div class="thumb-canvas-wrap" data-thumb-slot="${p}"><span>${p}</span></div>
            <span class="thumb-num">${p}</span>
          </button>`;
        }).join('');
        if (pdfEngine.numPages > maxThumbs) {
          thEl.insertAdjacentHTML('beforeend', `<div style="grid-column:1/-1; font-family:var(--font-mono); font-size:10px; color:var(--r-muted); text-align:center; padding:8px;">Showing first ${maxThumbs} of ${pdfEngine.numPages} pages. Use scrubber to jump further.</div>`);
        }
        state.thumbObserver = new IntersectionObserver(
          (entries) => {
            entries.forEach((entry) => {
              if (!entry.isIntersecting) return;
              const p = parseInt(entry.target.dataset.thumbSlot, 10);
              if (!p || entry.target.dataset.loaded === '1') return;
              entry.target.dataset.loaded = '1';
              pdfEngine.requestThumbnail(p, (dataUrl) => {
                entry.target.innerHTML = `<img src="${dataUrl}" alt="Page ${p}" />`;
              });
            });
          },
          { root: thEl.parentElement, rootMargin: '200px 0px' }
        );
        thEl.querySelectorAll('[data-thumb-slot]').forEach((el) => state.thumbObserver.observe(el));
      }
    }

    // 3) Book Notes / Highlights
    const notesEl = $('sb-panel-notes');
    if (notesEl) {
      const bookNotes = state.notes.filter((n) => n.bookId === state.readerBookId);
      if (!bookNotes.length) {
        notesEl.innerHTML = `<p style="font-family:var(--font-serif); color:var(--r-muted); font-size:0.95rem; padding:8px;">Circle any passage with <strong>Circle Search</strong> and save highlights here.</p>`;
      } else {
        notesEl.innerHTML = bookNotes.map((n) => `
          <div class="sidebar-note-card" data-sb-jump-page="${esc(n.page)}" data-sb-is-pdf="${n.isPdf ? '1' : '0'}">
            <div style="font-family:var(--font-mono); font-size:10px; color:var(--r-accent); margin-bottom:4px;">Page ${esc(n.page)}</div>
            <div class="font-serif" style="font-size:0.92rem; line-height:1.45;">“${esc(n.text.slice(0, 140))}${n.text.length > 140 ? '…' : ''}”</div>
          </div>
        `).join('');
      }
    }
  };

  /* ===================================================================
     IN-BOOK FULL-TEXT SEARCH
  =================================================================== */
  const openSearchPanel = (initialQuery = '') => {
    $('reader-dict-panel').classList.add('hidden');
    $('reader-search-panel').classList.remove('hidden');
    $('rdr-search-btn').classList.add('is-active');
    $('rdr-dict-btn').classList.remove('is-active');
    const inp = $('pdf-search-input');
    if (initialQuery) {
      inp.value = initialQuery;
      runBookSearch(initialQuery);
    }
    setTimeout(() => inp.focus(), 40);
  };

  const renderSearchMatches = () => {
    const box = $('pdf-search-results');
    if (!state.searchMatches.length) {
      box.innerHTML = state.searchQuery
        ? `<div style="font-family:var(--font-serif); color:var(--r-muted); font-size:0.95rem; padding:8px 0;">No matches found for “${esc(state.searchQuery)}”.</div>`
        : '';
      $('search-prev-btn').disabled = true;
      $('search-next-btn').disabled = true;
      return;
    }
    $('search-prev-btn').disabled = false;
    $('search-next-btn').disabled = false;
    box.innerHTML = state.searchMatches.map((m, idx) => `
      <button type="button" class="search-result-card ${idx === state.searchMatchIdx ? 'is-current' : ''}" data-search-idx="${idx}">
        <div class="search-result-pg">${state.pdfActive ? `Page ${m.page}` : `Chapter ${m.page}`}</div>
        <div class="search-result-snippet">${m.snippetHtml}</div>
      </button>
    `).join('');
  };

  const jumpToSearchMatch = async (idx) => {
    if (!state.searchMatches.length) return;
    const len = state.searchMatches.length;
    state.searchMatchIdx = ((idx % len) + len) % len;
    const m = state.searchMatches[state.searchMatchIdx];
    $('pdf-search-status').textContent = `Match ${state.searchMatchIdx + 1} of ${len}`;
    renderSearchMatches();
    document.querySelector(`[data-search-idx="${state.searchMatchIdx}"]`)?.scrollIntoView({ block: 'nearest' });

    if (state.pdfActive) {
      if (pdfEngine.currentPage !== m.page) {
        await pdfEngine.goToPage(m.page);
      }
      pdfEngine.setActiveSearchMatch(state.searchQuery, m.page, m.occurrence);
    } else {
      state.readerChapterIdx = Math.max(0, m.page - 1);
      showTextMode();
      // Highlight matching words on text page
      const qLower = state.searchQuery.toLowerCase();
      document.querySelectorAll('#rdr-prose .tap-word').forEach((el) => {
        if ((el.dataset.word || '').toLowerCase().includes(qLower)) {
          el.classList.add('is-search-match', 'is-search-current');
        }
      });
    }
  };

  const runBookSearch = (query) => {
    const q = String(query || '').trim();
    state.searchQuery = q;
    state.searchMatches = [];
    state.searchMatchIdx = -1;
    const progWrap = $('pdf-search-progress');
    const progFill = $('pdf-search-progress-fill');

    if (!q || q.length < 2) {
      pdfEngine.cancelSearch();
      progWrap.classList.add('hidden');
      $('pdf-search-status').textContent = 'Enter at least 2 characters';
      renderSearchMatches();
      return;
    }

    if (state.pdfActive) {
      progWrap.classList.remove('hidden');
      progFill.style.width = '4%';
      $('pdf-search-status').textContent = 'Indexing pages…';
      pdfEngine.searchBook(q, ({ done, indexed, total, matches }) => {
        if (state.searchQuery !== q) return;
        state.searchMatches = matches;
        const pct = Math.round((indexed / Math.max(1, total)) * 100);
        progFill.style.width = `${pct}%`;
        if (done) {
          progWrap.classList.add('hidden');
          $('pdf-search-status').textContent = matches.length
            ? `${matches.length}${matches.length >= 250 ? '+' : ''} match${matches.length === 1 ? '' : 'es'}`
            : '0 matches';
        } else {
          $('pdf-search-status').textContent = `Scanned ${indexed}/${total}… (${matches.length})`;
        }
        renderSearchMatches();
      });
    } else {
      // Built-in chapter search
      const book = getBook(state.readerBookId);
      const chs = book?.chapters || [];
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      const matches = [];
      chs.forEach((c, ci) => {
        const txt = (c.paragraphs || []).join(' ');
        rx.lastIndex = 0;
        let m;
        let occ = 0;
        while ((m = rx.exec(txt)) !== null) {
          const s = Math.max(0, m.index - 36);
          const e = Math.min(txt.length, m.index + m[0].length + 48);
          const snip = esc(`${s > 0 ? '…' : ''}${txt.slice(s, e)}${e < txt.length ? '…' : ''}`).replace(
            new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'),
            '<mark>$1</mark>'
          );
          matches.push({ page: ci + 1, occurrence: occ++, snippetHtml: snip });
        }
      });
      state.searchMatches = matches;
      $('pdf-search-status').textContent = matches.length ? `${matches.length} match${matches.length === 1 ? '' : 'es'}` : '0 matches';
      renderSearchMatches();
      if (matches.length) jumpToSearchMatch(0);
    }
  };

  /* ===================================================================
     TAP DICTIONARY POPOVER & PANEL
  =================================================================== */
  const renderDictSuggestions = (book) => {
    const box = $('dict-panel-suggestions');
    if (!box) return;
    const words = book?.vocabWords || ['sanctuary', 'sleuth', 'wainscoting', 'alibi', 'inquest'];
    box.innerHTML = words.map((w) => `<button type="button" class="lens-word-chip" data-dict-lookup="${esc(w)}">${esc(w)}</button>`).join('');
  };

  const renderEntryHTML = (entry) => {
    const defs = (entry.definitions || [])
      .map((d) => `<li>${d.pos && entry.definitions.length > 1 ? `<span style="font-family:var(--font-mono); font-size:10px; color:var(--r-muted); text-transform:uppercase;">${esc(d.pos)}:</span> ` : ''}${esc(d.text)}</li>`)
      .join('');
    const ex = entry.example
      ? `<div class="dict-example">${entry.contextLabel ? `<span style="font-family:var(--font-mono); font-size:9.5px; font-style:normal; text-transform:uppercase; color:var(--r-muted); display:block; margin-bottom:2px;">${esc(entry.contextLabel)}</span>` : ''}&ldquo;${esc(entry.example)}&rdquo;</div>`
      : '';
    const syns = entry.synonyms?.length
      ? `<div class="dict-syn-row"><span style="font-family:var(--font-mono); font-size:10px; color:var(--r-muted);">SIMILAR:</span>${entry.synonyms.map((s) => `<button type="button" class="dict-syn-chip" data-dict-lookup="${esc(s)}">${esc(s)}</button>`).join('')}</div>`
      : '';
    return `<ol class="dict-def-list">${defs}</ol>${ex}${syns}`;
  };

  const positionDictCard = (anchorEl) => {
    const card = $('dict-card');
    if (!card) return;
    if (window.innerWidth < 760 || !anchorEl || !anchorEl.getBoundingClientRect) {
      card.style.left = '50%';
      card.style.top = 'auto';
      card.style.bottom = '66px';
      card.style.transform = 'translateX(-50%)';
      return;
    }
    const r = anchorEl.getBoundingClientRect();
    const cardW = Math.min(410, window.innerWidth - 24);
    let left = r.left + r.width / 2 - cardW / 2;
    left = Math.max(12, Math.min(window.innerWidth - cardW - 12, left));

    const spaceBelow = window.innerHeight - r.bottom - 72;
    card.style.transform = 'none';
    card.style.left = `${left}px`;
    if (spaceBelow >= 230) {
      card.style.top = `${Math.min(window.innerHeight - 250, r.bottom + 10)}px`;
      card.style.bottom = 'auto';
    } else {
      card.style.top = 'auto';
      card.style.bottom = `${Math.max(66, window.innerHeight - r.top + 10)}px`;
    }
  };

  const openDictCard = async (rawWord, anchorEl = null) => {
    const cleaned = cleanTerm(rawWord);
    if (!cleaned || cleaned.length < 2) return;
    $('lens-sheet').classList.add('hidden');
    document.querySelectorAll('.is-active-word').forEach((el) => el.classList.remove('is-active-word'));
    if (anchorEl?.classList) anchorEl.classList.add('is-active-word');

    const card = $('dict-card');
    $('dc-term').textContent = cleaned;
    $('dc-phonetic').textContent = '';
    $('dc-pos').textContent = 'looking up…';
    $('dc-source').textContent = 'Dictionary';
    $('dc-body').innerHTML = `<p style="font-family:var(--font-serif); color:var(--r-muted); margin:4px 0;">Fetching definition…</p>`;
    $('dc-web-link').href = `https://en.wiktionary.org/wiki/${encodeURIComponent(cleaned.toLowerCase())}`;
    card.classList.remove('hidden');
    positionDictCard(anchorEl);

    const pageText = state.pdfActive ? pdfEngine.getPagePlainText(pdfEngine.currentPage) : state.currentPlainText;
    const entry = await lookupWord(cleaned, pageText);
    if (!entry) return;
    state.activeDictEntry = entry;

    $('dc-term').textContent = entry.word;
    $('dc-phonetic').textContent = entry.phonetic || '';
    $('dc-pos').textContent = entry.pos || 'term';
    $('dc-source').textContent = entry.source || 'Dictionary';
    $('dc-body').innerHTML = renderEntryHTML(entry);
    if (entry.wikiUrl) {
      $('dc-web-link').href = entry.wikiUrl;
      $('dc-web-link').textContent = 'Wikipedia ↗';
    } else {
      $('dc-web-link').href = `https://en.wiktionary.org/wiki/${encodeURIComponent(entry.lemma.toLowerCase())}`;
      $('dc-web-link').textContent = 'Wiktionary ↗';
    }

    const alreadySaved = state.vocab.some((v) => v.word.toLowerCase() === entry.word.toLowerCase());
    $('dc-save-btn').textContent = alreadySaved ? 'Saved ✓' : 'Save Word';
    positionDictCard(anchorEl);
  };

  const openDictPanelLookup = async (rawWord) => {
    const cleaned = cleanTerm(rawWord);
    if (!cleaned) return;
    $('reader-search-panel').classList.add('hidden');
    $('reader-dict-panel').classList.remove('hidden');
    $('rdr-dict-btn').classList.add('is-active');
    $('rdr-search-btn').classList.remove('is-active');
    $('dict-panel-input').value = cleaned;
    const resBox = $('dict-panel-result');
    resBox.innerHTML = 'Looking up…';
    const pageText = state.pdfActive ? pdfEngine.getPagePlainText(pdfEngine.currentPage) : state.currentPlainText;
    const entry = await lookupWord(cleaned, pageText);
    if (!entry) return;
    state.activeDictEntry = entry;
    resBox.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:8px;">
        <div>
          <div class="font-display" style="font-size:1.25rem; font-weight:600;">${esc(entry.word)}</div>
          <div style="display:flex; gap:6px; align-items:center; margin-top:2px;">
            <span class="dict-pos">${esc(entry.pos)}</span>
            ${entry.phonetic ? `<span class="font-mono" style="font-size:11px; color:var(--r-muted);">${esc(entry.phonetic)}</span>` : ''}
          </div>
        </div>
        <button type="button" data-speak-word="${esc(entry.word)}" data-speak-audio="${esc(entry.audio || '')}" class="r-btn" style="padding:0 7px;">&#9654;</button>
      </div>
      ${renderEntryHTML(entry)}
      <div style="margin-top:10px; display:flex; gap:6px;">
        <button type="button" id="dp-save-word-btn" class="r-btn is-active" style="height:28px;">Save Word</button>
        <button type="button" data-find-in-book="${esc(entry.word)}" class="r-btn" style="height:28px; border:1px solid var(--r-border);">Find in Book</button>
      </div>
    `;
    $('dp-save-word-btn')?.addEventListener('click', () => saveCurrentDictWord());
  };

  const saveCurrentDictWord = () => {
    const entry = state.activeDictEntry;
    if (!entry) return;
    if (state.vocab.some((v) => v.word.toLowerCase() === entry.word.toLowerCase())) {
      toast(`“${entry.word}” is already in your wordbook.`);
      return;
    }
    const book = getBook(state.readerBookId);
    state.vocab.unshift({
      word: entry.word,
      pos: entry.pos,
      phonetic: entry.phonetic || '',
      audio: entry.audio || '',
      def: entry.definitions?.[0]?.text || '',
      example: entry.example || '',
      bookTitle: book?.title || 'FolioVault',
      savedAt: Date.now()
    });
    writeStore(KEYS.VOCAB, state.vocab);
    $('dc-save-btn').textContent = 'Saved ✓';
    if ($('stat-saved-words')) $('stat-saved-words').textContent = String(state.vocab.length);
    toast(`Saved “${entry.word}” to My Library → Words.`);
  };

  /* ===================================================================
     CIRCLE SEARCH LENS
  =================================================================== */
  const renderLensTabContent = async (tab) => {
    state.activeLensTab = tab;
    document.querySelectorAll('[data-ls-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.lsTab === tab));
    const text = $('ls-text').value.trim();
    const body = $('ls-body');

    if (tab === 'summary') {
      const s = summarizeSelection(text, 'summary');
      body.innerHTML = `<div style="font-family:var(--font-mono); font-size:10px; color:var(--r-muted); margin-bottom:6px; text-transform:uppercase;">${esc(s.meta)}</div>${s.html}`;
    } else if (tab === 'keys') {
      const s = summarizeSelection(text, 'keys');
      body.innerHTML = `<div style="font-family:var(--font-mono); font-size:10px; color:var(--r-muted); margin-bottom:6px; text-transform:uppercase;">${esc(s.meta)}</div>${s.html}`;
    } else if (tab === 'words') {
      const kws = extractKeywords(text, 12);
      body.innerHTML = kws.length
        ? `<div style="font-family:var(--font-mono); font-size:10px; color:var(--r-muted); margin-bottom:8px; text-transform:uppercase;">Tap any word to define</div>
           <div style="display:flex; flex-wrap:wrap; gap:6px;">${kws.map((w) => `<button type="button" class="lens-word-chip" data-lens-define="${esc(w)}">${esc(w)}</button>`).join('')}</div>`
        : '<p style="margin:0; color:var(--r-muted);">Circle a longer passage to extract key vocabulary.</p>';
    } else if (tab === 'wiki') {
      const entities = extractEntities(text);
      const query = entities[0] || extractKeywords(text, 1)[0] || text.slice(0, 40);
      body.innerHTML = `<p style="margin:0; color:var(--r-muted);">Checking Wikipedia for “${esc(query)}”…</p>`;
      const wiki = await lookupWikipedia(query);
      if (state.activeLensTab !== 'wiki') return;
      if (wiki) {
        body.innerHTML = `
          <div style="font-family:var(--font-display); font-weight:600; font-size:1.05rem; margin-bottom:4px;">${esc(wiki.title)}</div>
          <p style="margin:0 0 8px;">${esc(wiki.extract)}</p>
          <a href="${esc(wiki.url)}" target="_blank" rel="noopener noreferrer" style="font-family:var(--font-mono); font-size:11px;">Read full article on Wikipedia ↗</a>
        `;
      } else {
        body.innerHTML = `<p style="margin:0; color:var(--r-muted);">No Wikipedia article matched “${esc(query)}”. Try <strong>Search Web</strong> below.</p>`;
      }
    }
  };

  const triggerCircleSearch = () => {
    if (!state.readerOpen) return;
    $('dict-card').classList.add('hidden');
    $('lens-sheet').classList.add('hidden');
    $('reader-settings-popover').classList.add('hidden');
    $('rdr-circle-btn').classList.add('is-active');
    document.querySelectorAll('.is-circled-word').forEach((el) => el.classList.remove('is-circled-word'));

    const selector = state.pdfActive ? '#pdf-pages-host .pdf-word' : '#rdr-prose .tap-word';
    launchCircleLens({
      overlay: $('lasso-overlay'),
      canvas: $('lasso-canvas'),
      wordSelector: selector,
      onCancel: () => {
        $('rdr-circle-btn').classList.remove('is-active');
      },
      onComplete: ({ hits, text, boxWidth, boxHeight }) => {
        $('rdr-circle-btn').classList.remove('is-active');
        hits.forEach((h) => h.el.classList.add('is-circled-word'));
        state.activeLensHits = hits;

        // 1–2 word quick circle opens Dictionary Card straight away!
        if (hits.length > 0 && hits.length <= 2 && boxWidth < 260 && boxHeight < 110) {
          openDictCard(hits[0].word, hits[0].el);
          return;
        }

        // Fall back to active page text if user circled wide blank area around page
        const fallbackText = state.pdfActive
          ? pdfEngine.getPagePlainText(pdfEngine.currentPage)
          : state.currentPlainText;
        const captured = text && text.length >= 3 ? text : fallbackText;
        state.activeLensText = captured;

        $('ls-text').value = captured;
        const wc = captured.split(/\s+/).filter(Boolean).length;
        $('ls-scope').textContent = hits.length ? `${wc} word${wc === 1 ? '' : 's'}` : 'Current Page';
        $('ls-google-link').href = `https://www.google.com/search?q=${encodeURIComponent(captured.slice(0, 180))}`;
        $('lens-sheet').classList.remove('hidden');
        renderLensTabContent('summary');
      }
    });
  };

  /* ===================================================================
     GLOBAL SEARCH & EXPORTS
  =================================================================== */
  const renderGlobalSearch = (qRaw) => {
    const box = $('global-search-results');
    const clr = $('global-search-clear');
    const q = String(qRaw || '').trim().toLowerCase();
    if (!q) {
      clr.classList.add('hidden');
      box.classList.add('hidden');
      return;
    }
    clr.classList.remove('hidden');
    const bookHits = allBooks().filter((b) => `${b.title} ${b.author} ${b.code} ${b.category}`.toLowerCase().includes(q)).slice(0, 5);
    const wordHits = state.vocab.filter((v) => v.word.toLowerCase().includes(q)).slice(0, 3);

    if (!bookHits.length && !wordHits.length) {
      box.innerHTML = `<div style="padding:14px; text-align:center; font-family:var(--font-serif); color:var(--ink-muted);">No matches for “${esc(qRaw)}”.</div>`;
      box.classList.remove('hidden');
      return;
    }

    const booksHtml = bookHits.map((b) => `
      <div class="search-hit">
        <div style="min-width:0;">
          <div class="font-display" style="font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(b.title)}</div>
          <div class="font-serif" style="font-size:12px; color:var(--ink-muted);">${esc(b.author)} &bull; ${esc(b.code)}</div>
        </div>
        <div style="display:flex; gap:5px; flex-shrink:0;">
          <button type="button" data-read-book="${esc(b.id)}" class="btn btn-primary btn-sm">Open</button>
        </div>
      </div>
    `).join('');

    const wordsHtml = wordHits.map((v) => `
      <div class="search-hit">
        <div style="min-width:0;">
          <div class="font-mono" style="font-size:11.5px; color:var(--accent); font-weight:600;">${esc(v.word)}</div>
          <div style="font-size:11.5px; color:var(--ink-muted); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(v.def)}</div>
        </div>
        <button type="button" data-nav="library" class="btn btn-ghost btn-sm">Word</button>
      </div>
    `).join('');

    box.innerHTML = `${booksHtml}${wordsHtml ? `<div style="border-top:1px solid var(--border); margin:6px 0; padding-top:6px;">${wordsHtml}</div>` : ''}`;
    box.classList.remove('hidden');
  };

  const downloadFile = (filename, content, mime) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  /* ===================================================================
     AUTH & CHANNELS
  =================================================================== */
  const syncAuthUI = () => {
    $('gmail-btn-text').textContent = state.user ? state.user.name.split(' ')[0] : 'Sign in';
    $('gmail-signout-btn').classList.toggle('hidden', !state.user);
  };

  const openChannelStudio = () => {
    if (!state.user) {
      toast('Sign in first to manage a creator channel.');
      $('gmail-modal').classList.remove('hidden');
      return;
    }
    $('channel-user-note').textContent = `Signed in as ${state.user.name} (${state.user.email})`;
    const mine = state.channels.find((c) => c.ownerEmail.toLowerCase() === state.user.email.toLowerCase());
    if (mine) {
      $('ch-name').value = mine.name;
      $('ch-handle').value = mine.handle;
      $('ch-bio').value = mine.bio;
      $('ch-mem-enabled').checked = !!mine.membershipEnabled;
      $('ch-mem-price').value = mine.membershipPrice || 149;
    } else {
      $('ch-name').value = `${state.user.name} Press`;
      $('ch-handle').value = `@${state.user.email.split('@')[0].replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
      $('ch-bio').value = 'Independent publisher on FolioVault.';
      $('ch-mem-enabled').checked = false;
    }
    $('channel-modal').classList.remove('hidden');
  };

  /* ===================================================================
     GLOBAL EVENT LISTENERS
  =================================================================== */
  document.body.addEventListener('click', async (e) => {
    const t = e.target;

    if (!t.closest('#global-search-wrap')) $('global-search-results').classList.add('hidden');
    if (!t.closest('#desk-study-dropdown')) $('desk-study-dropdown').classList.remove('is-open');
    if (!t.closest('#reader-settings-popover') && !t.closest('#rdr-settings-btn')) {
      $('reader-settings-popover')?.classList.add('hidden');
    }

    const closeModal = t.closest('[data-close-modal]');
    if (closeModal) {
      $(closeModal.dataset.closeModal)?.classList.add('hidden');
      return;
    }

    // Delete uploaded PDF
    const delUp = t.closest('[data-delete-upload]');
    if (delUp) {
      e.stopPropagation();
      const id = delUp.dataset.deleteUpload;
      state.uploadedBooks = state.uploadedBooks.filter((b) => b.id !== id);
      writeStore(KEYS.UPLOADED_META, state.uploadedBooks);
      delete state.library[id];
      writeStore(KEYS.LIBRARY, state.library);
      sessionFiles.delete(id);
      await deletePdfBlob(id);
      renderCatalogs();
      toast('Uploaded PDF removed from library.');
      return;
    }

    // Tap word in PDF or text sheet (allow natural multi-word text drag selection!)
    const wordEl = t.closest('.pdf-word, .tap-word');
    if (wordEl && state.readerOpen) {
      const sel = window.getSelection()?.toString().trim() || '';
      if (sel.includes(' ')) return;
      openDictCard(wordEl.dataset.word || wordEl.textContent, wordEl);
      return;
    }

    const dictLookup = t.closest('[data-dict-lookup]');
    if (dictLookup) {
      openDictPanelLookup(dictLookup.dataset.dictLookup);
      return;
    }

    const lensDef = t.closest('[data-lens-define]');
    if (lensDef) {
      openDictCard(lensDef.dataset.lensDefine, null);
      return;
    }

    const speakBtn = t.closest('[data-speak-word]');
    if (speakBtn) {
      speakWord(speakBtn.dataset.speakWord, speakBtn.dataset.speakAudio || '');
      return;
    }

    const findBook = t.closest('[data-find-in-book]');
    if (findBook) {
      openSearchPanel(findBook.dataset.findInBook);
      return;
    }

    const navEl = t.closest('[data-nav]');
    if (navEl) {
      if (navEl.dataset.nav === 'study') $('desk-study-dropdown').classList.toggle('is-open');
      switchView(navEl.dataset.nav);
      return;
    }

    const studyPick = t.closest('[data-study-pick]');
    if (studyPick) {
      selectStudyStream(studyPick.dataset.studyPick);
      return;
    }

    const studyTab = t.closest('[data-study-tab]');
    if (studyTab) {
      selectStudyStream(studyTab.dataset.studyTab);
      return;
    }

    const libTab = t.closest('[data-lib-tab]');
    if (libTab) {
      switchLibTab(libTab.dataset.libTab);
      return;
    }

    const readEl = t.closest('[data-read-book]');
    if (readEl && !t.closest('[data-inspect-book]') && !t.closest('[data-delete-upload]')) {
      openBookReader(readEl.dataset.readBook);
      return;
    }

    const inspEl = t.closest('[data-inspect-book]');
    if (inspEl) {
      e.stopPropagation();
      openStudio(inspEl.dataset.inspectBook);
      return;
    }

    const chEl = t.closest('[data-open-channel]');
    if (chEl) {
      switchView('channels');
      inspectChannel(chEl.dataset.openChannel);
      return;
    }

    const joinEl = t.closest('[data-join-channel]');
    if (joinEl) {
      if (!state.user) {
        toast('Sign in first to join a channel.');
        $('gmail-modal').classList.remove('hidden');
        return;
      }
      const cid = joinEl.dataset.joinChannel;
      if (!state.memberships.includes(cid)) {
        state.memberships.push(cid);
        writeStore(KEYS.MEMBERSHIPS, state.memberships);
      }
      toast(`Joined ${getChannel(cid).name}.`);
      renderCatalogs();
      renderChannels();
      if (state.activeChannelId === cid) inspectChannel(cid);
      return;
    }

    const heroAng = t.closest('[data-hero-angle]');
    if (heroAng) {
      state.heroAutoSpin = false;
      $('hero-spin-btn').classList.remove('is-active');
      document.querySelectorAll('[data-hero-angle]').forEach((b) => b.classList.remove('is-active'));
      heroAng.classList.add('is-active');
      const a = heroAng.dataset.heroAngle;
      state.heroRx = 6;
      state.heroRy = a === 'front' ? -24 : a === 'spine' ? 88 : a === 'pages' ? -90 : 180;
      syncHero3D();
      return;
    }

    const studioAng = t.closest('[data-studio-angle]');
    if (studioAng) {
      const a = studioAng.dataset.studioAngle;
      state.studioRx = 6;
      state.studioRy = a === 'front' ? -24 : a === 'spine' ? 88 : a === 'pages' ? -90 : 180;
      syncStudio3D();
      return;
    }

    const copyEl = t.closest('[data-copy]');
    if (copyEl) {
      const val = copyEl.dataset.copy;
      navigator.clipboard?.writeText(val).catch(() => {});
      toast(`Copied: ${val}`);
      return;
    }

    const sbTab = t.closest('[data-sb-tab]');
    if (sbTab) {
      state.sidebarTab = sbTab.dataset.sbTab;
      document.querySelectorAll('[data-sb-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.sbTab === state.sidebarTab));
      ['toc', 'thumbs', 'notes'].forEach((k) => $(`sb-panel-${k}`).classList.toggle('hidden', k !== state.sidebarTab));
      renderSidebarContents();
      return;
    }

    const tocPg = t.closest('[data-toc-page]');
    if (tocPg) {
      pdfEngine.goToPage(parseInt(tocPg.dataset.tocPage, 10));
      return;
    }
    const tocCh = t.closest('[data-toc-ch]');
    if (tocCh) {
      state.readerChapterIdx = parseInt(tocCh.dataset.tocCh, 10);
      showTextMode();
      return;
    }
    const thumb = t.closest('[data-thumb-page]');
    if (thumb) {
      pdfEngine.goToPage(parseInt(thumb.dataset.thumbPage, 10));
      return;
    }

    const sbNote = t.closest('[data-sb-jump-page]');
    if (sbNote) {
      const pg = parseInt(sbNote.dataset.sbJumpPage, 10) || 1;
      if (state.pdfActive) pdfEngine.goToPage(pg);
      else {
        state.readerChapterIdx = Math.max(0, pg - 1);
        showTextMode();
      }
      return;
    }

    const searchIdxEl = t.closest('[data-search-idx]');
    if (searchIdxEl) {
      jumpToSearchMatch(parseInt(searchIdxEl.dataset.searchIdx, 10));
      return;
    }

    const lsTab = t.closest('[data-ls-tab]');
    if (lsTab) {
      renderLensTabContent(lsTab.dataset.lsTab);
      return;
    }

    const rTheme = t.closest('[data-r-theme]');
    if (rTheme) {
      applyReaderTheme(rTheme.dataset.rTheme);
      return;
    }

    const rMode = t.closest('[data-r-mode]');
    if (rMode && state.pdfActive) {
      state.readerMode = rMode.dataset.rMode;
      writeStore(KEYS.READER_MODE, state.readerMode);
      document.querySelectorAll('[data-r-mode]').forEach((b) => b.classList.toggle('is-active', b.dataset.rMode === state.readerMode));
      pdfEngine.mode = state.readerMode;
      pdfEngine.renderView(pdfEngine.currentPage);
      return;
    }

    const rFont = t.closest('[data-r-font]');
    if (rFont) {
      state.readerFont = rFont.dataset.rFont;
      writeStore(KEYS.READER_FONT, state.readerFont);
      document.querySelectorAll('[data-r-font]').forEach((b) => b.classList.toggle('is-active', b.dataset.rFont === state.readerFont));
      if (!state.pdfActive) showTextMode();
      return;
    }

    const rmVocab = t.closest('[data-remove-vocab]');
    if (rmVocab) {
      state.vocab.splice(parseInt(rmVocab.dataset.removeVocab, 10), 1);
      writeStore(KEYS.VOCAB, state.vocab);
      renderCatalogs();
      return;
    }

    const rmNote = t.closest('[data-remove-note]');
    if (rmNote) {
      state.notes = state.notes.filter((n) => n.id !== rmNote.dataset.removeNote);
      writeStore(KEYS.NOTES, state.notes);
      renderCatalogs();
      return;
    }

    const jumpNote = t.closest('[data-jump-note]');
    if (jumpNote) {
      const note = state.notes.find((n) => n.id === jumpNote.dataset.jumpNote);
      if (note) openBookReader(note.bookId, note.page);
      return;
    }
  });

  // Top Header & Catalog Inputs
  $('theme-toggle-btn').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'));
  $('global-search-input').addEventListener('input', (e) => renderGlobalSearch(e.target.value));
  $('global-search-clear').addEventListener('click', () => {
    $('global-search-input').value = '';
    renderGlobalSearch('');
  });
  $('ebooks-filter-input').addEventListener('input', (e) => { state.ebooksQuery = e.target.value; renderCatalogs(); });
  $('ebooks-filter-select').addEventListener('change', (e) => { state.ebooksFilter = e.target.value; renderCatalogs(); });
  $('study-filter-input').addEventListener('input', (e) => { state.studyQuery = e.target.value; renderCatalogs(); });

  // Hero & Studio
  $('hero-read-btn').addEventListener('click', () => openBookReader(state.heroBookId));
  $('hero-upload-btn').addEventListener('click', () => $('pdf-file-input').click());
  $('hero-inspect-btn').addEventListener('click', () => openStudio(state.heroBookId));
  $('hero-spin-btn').addEventListener('click', (e) => {
    state.heroAutoSpin = !state.heroAutoSpin;
    e.currentTarget.classList.toggle('is-active', state.heroAutoSpin);
  });
  $('studio-zoom-range').addEventListener('input', (e) => {
    $('studio-zoom-box').style.transform = `scale(${e.target.value})`;
    $('studio-zoom-pct').textContent = `${Math.round(parseFloat(e.target.value) * 100)}%`;
  });
  $('studio-read-now-btn').addEventListener('click', () => {
    $('studio-modal').classList.add('hidden');
    openBookReader(state.studioBookId);
  });

  // PDF Uploads & Global Drag-and-Drop
  ['header-open-pdf-btn', 'dropzone-browse-btn', 'lib-upload-btn', 'empty-upload-btn', 'rdr-open-pdf-btn'].forEach((id) => {
    $(id)?.addEventListener('click', () => $('pdf-file-input').click());
  });
  $('pdf-file-input').addEventListener('change', (e) => {
    if (e.target.files?.[0]) handlePdfUpload(e.target.files[0]);
    e.target.value = '';
  });

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      dragDepth++;
      $('global-drop-overlay').classList.remove('hidden');
      $('inline-dropzone')?.classList.add('is-dragover');
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      $('global-drop-overlay').classList.add('hidden');
      $('inline-dropzone')?.classList.remove('is-dragover');
    }
  });
  window.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      dragDepth = 0;
      $('global-drop-overlay').classList.add('hidden');
      $('inline-dropzone')?.classList.remove('is-dragover');
      handlePdfUpload(e.dataTransfer.files[0]);
    }
  });

  // Modals & Forms
  $('mob-study-btn').addEventListener('click', () => $('mob-study-modal').classList.remove('hidden'));
  $('gmail-signin-btn').addEventListener('click', () => $('gmail-modal').classList.remove('hidden'));
  $('open-channel-modal-btn').addEventListener('click', openChannelStudio);
  $('channels-launch-btn').addEventListener('click', openChannelStudio);
  $('open-support-btn').addEventListener('click', () => $('support-modal').classList.remove('hidden'));

  $('gmail-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('gmail-name').value.trim();
    const email = $('gmail-email').value.trim().toLowerCase();
    if (!email.includes('@')) {
      toast('Please enter a valid email address.');
      return;
    }
    state.user = { name, email };
    writeStore(KEYS.USER, state.user);
    syncAuthUI();
    $('gmail-modal').classList.add('hidden');
    toast(`Signed in as ${name}.`);
  });
  $('demo-login-btn').addEventListener('click', () => {
    state.user = { name: 'FolioVault Reader', email: 'folio29@gmail.com' };
    writeStore(KEYS.USER, state.user);
    syncAuthUI();
    $('gmail-modal').classList.add('hidden');
    toast('Signed in as folio29@gmail.com.');
  });
  $('gmail-signout-btn').addEventListener('click', () => {
    state.user = null;
    writeStore(KEYS.USER, null);
    syncAuthUI();
    $('gmail-modal').classList.add('hidden');
    toast('Signed out.');
  });

  $('channel-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!state.user) return;
    const name = $('ch-name').value.trim();
    let handle = $('ch-handle').value.trim();
    if (!handle.startsWith('@')) handle = `@${handle}`;
    const bio = $('ch-bio').value.trim();
    const membershipEnabled = $('ch-mem-enabled').checked;
    const membershipPrice = parseInt($('ch-mem-price').value, 10) || 149;
    const existing = state.channels.find((c) => c.ownerEmail.toLowerCase() === state.user.email.toLowerCase());
    if (existing) Object.assign(existing, { name, handle, bio, membershipEnabled, membershipPrice });
    else state.channels.unshift({ id: `ch-${Date.now()}`, ownerEmail: state.user.email, ownerName: state.user.name, name, handle, bio, membershipEnabled, membershipPrice });
    writeStore(KEYS.CHANNELS, state.channels);
    renderChannels();
    toast(`Channel “${name}” saved.`);
  });

  $('publish-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (!state.user) return;
    let ch = state.channels.find((c) => c.ownerEmail.toLowerCase() === state.user.email.toLowerCase());
    if (!ch) {
      ch = { id: `ch-${Date.now()}`, ownerEmail: state.user.email, ownerName: state.user.name, name: `${state.user.name} Press`, handle: `@${state.user.email.split('@')[0].replace(/[^a-z0-9]/gi, '').toLowerCase()}`, bio: 'Independent creator on FolioVault.', membershipEnabled: false, membershipPrice: 149 };
      state.channels.unshift(ch);
      writeStore(KEYS.CHANNELS, state.channels);
    }
    const title = $('pub-title').value.trim();
    const category = $('pub-cat').value;
    const pages = parseInt($('pub-pages').value, 10) || 200;
    const mrp = parseInt($('pub-mrp').value, 10) || 499;
    const access = $('pub-access').value;
    const desc = $('pub-desc').value.trim();
    const paras = $('pub-body').value.trim().split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    state.customBooks.unshift({
      id: `custom-${Date.now()}`,
      title,
      author: state.user.name,
      section: ['Class 12', 'Engineering', 'Medicine', 'Exam Essentials'].includes(category) ? 'study' : category === 'Manga' ? 'manga' : 'ebooks',
      category,
      code: `CH-${Math.floor(100 + Math.random() * 899)}`,
      pages,
      mrp,
      coverBg: 'linear-gradient(155deg, #3c2629 0%, #201416 100%)',
      spineBg: '#2a1a1c',
      accentColor: '#d9a45b',
      channelId: ch.id,
      access,
      isCustom: true,
      overview: desc,
      synopsis: desc,
      chapters: [{ title: 'Chapter 1', summary: desc, paragraphs: paras.length ? paras : [desc] }]
    });
    writeStore(KEYS.CUSTOM_BOOKS, state.customBooks);
    $('publish-form').reset();
    $('channel-modal').classList.add('hidden');
    renderCatalogs();
    renderChannels();
    toast(`Published “${title}”.`);
  });

  $('support-form').addEventListener('submit', (e) => {
    e.preventDefault();
    $('support-form').reset();
    $('support-modal').classList.add('hidden');
    toast('Request queued for folio29@gmail.com.');
  });

  $('clear-library-btn').addEventListener('click', () => {
    state.library = {};
    writeStore(KEYS.LIBRARY, {});
    renderCatalogs();
    toast('Reading history cleared.');
  });

  $('export-vocab-btn').addEventListener('click', () => {
    if (!state.vocab.length) return toast('No saved words to export.');
    const csvCell = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
    const rows = [['Word', 'POS', 'Phonetic', 'Definition', 'Example', 'Book'].join(',')];
    state.vocab.forEach((v) => rows.push([v.word, v.pos, v.phonetic, v.def, v.example, v.bookTitle].map(csvCell).join(',')));
    downloadFile('foliovault-wordbook.csv', rows.join('\n'), 'text/csv;charset=utf-8');
    toast('Exported wordbook CSV.');
  });

  $('export-notes-btn').addEventListener('click', () => {
    if (!state.notes.length) return toast('No highlights to export.');
    const md = ['# FolioVault Highlights', '']
      .concat(state.notes.map((n) => `### ${n.bookTitle} (Page ${n.page})\n> ${n.text}\n`))
      .join('\n');
    downloadFile('foliovault-highlights.md', md, 'text/markdown;charset=utf-8');
    toast('Exported highlights Markdown.');
  });

  // Reader Controls
  $('exit-reader-btn').addEventListener('click', closeReaderShell);
  $('rdr-sidebar-btn').addEventListener('click', () => {
    const sb = $('reader-sidebar');
    const willOpen = sb.classList.contains('hidden');
    sb.classList.toggle('hidden', !willOpen);
    $('rdr-sidebar-btn').classList.toggle('is-active', willOpen);
    if (willOpen) renderSidebarContents();
  });
  $('rdr-search-btn').addEventListener('click', () => {
    const panel = $('reader-search-panel');
    if (panel.classList.contains('hidden')) openSearchPanel();
    else {
      panel.classList.add('hidden');
      $('rdr-search-btn').classList.remove('is-active');
    }
  });
  $('search-panel-close').addEventListener('click', () => {
    $('reader-search-panel').classList.add('hidden');
    $('rdr-search-btn').classList.remove('is-active');
  });
  $('rdr-dict-btn').addEventListener('click', () => {
    const panel = $('reader-dict-panel');
    const open = panel.classList.contains('hidden');
    $('reader-search-panel').classList.add('hidden');
    $('rdr-search-btn').classList.remove('is-active');
    panel.classList.toggle('hidden', !open);
    $('rdr-dict-btn').classList.toggle('is-active', open);
    if (open) setTimeout(() => $('dict-panel-input').focus(), 40);
  });
  $('dict-panel-close').addEventListener('click', () => {
    $('reader-dict-panel').classList.add('hidden');
    $('rdr-dict-btn').classList.remove('is-active');
  });
  $('rdr-settings-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('reader-settings-popover').classList.toggle('hidden');
  });
  $('rdr-close-pdf-btn').addEventListener('click', () => {
    $('reader-settings-popover').classList.add('hidden');
    showTextMode();
  });

  $('rdr-bookmark-btn').addEventListener('click', () => {
    if (!state.readerBookId) return;
    const prev = state.library[state.readerBookId] || { chapterIdx: state.readerChapterIdx, pdfPage: 1, bookmarked: false };
    prev.bookmarked = !prev.bookmarked;
    prev.updatedAt = Date.now();
    state.library[state.readerBookId] = prev;
    writeStore(KEYS.LIBRARY, state.library);
    syncBookmarkUI();
    toast(prev.bookmarked ? 'Page bookmarked.' : 'Bookmark removed.');
  });

  // Zoom controls
  const applyZoom = (val, fitMode = 'manual') => {
    state.readerZoom = Math.max(0.7, Math.min(2.2, parseFloat(val) || 1));
    state.readerFit = fitMode;
    writeStore(KEYS.READER_ZOOM, state.readerZoom);
    $('r-zoom-range').value = String(state.readerZoom);
    $('r-zoom-label').textContent = `${Math.round(state.readerZoom * 100)}%`;
    $('r-fit-width').classList.toggle('is-active', fitMode === 'width');
    $('r-fit-page').classList.toggle('is-active', fitMode === 'page');
    if (state.pdfActive) {
      pdfEngine.zoom = state.readerZoom;
      pdfEngine.fitMode = fitMode;
      pdfEngine.renderView(pdfEngine.currentPage);
    }
  };
  $('r-zoom-range').addEventListener('input', (e) => applyZoom(e.target.value, 'manual'));
  $('r-zoom-in').addEventListener('click', () => applyZoom(state.readerZoom + 0.15, 'manual'));
  $('r-zoom-out').addEventListener('click', () => applyZoom(state.readerZoom - 0.15, 'manual'));
  $('r-fit-width').addEventListener('click', () => applyZoom(1.0, 'width'));
  $('r-fit-page').addEventListener('click', () => applyZoom(1.0, 'page'));

  // Pagination & Scrubber
  const stepPage = (delta) => {
    if (state.pdfActive) {
      const jump = state.readerMode === 'spread' && pdfEngine.currentPage > 1 ? delta * 2 : delta;
      pdfEngine.goToPage(pdfEngine.currentPage + jump);
    } else {
      const book = getBook(state.readerBookId);
      const len = book?.chapters?.length || 1;
      const next = Math.max(0, Math.min(len - 1, state.readerChapterIdx + delta));
      if (next !== state.readerChapterIdx) {
        state.readerChapterIdx = next;
        showTextMode();
      }
    }
  };
  $('rdr-prev-btn').addEventListener('click', () => stepPage(-1));
  $('rdr-next-btn').addEventListener('click', () => stepPage(1));
  $('rdr-page-input').addEventListener('change', (e) => {
    const pg = parseInt(e.target.value, 10) || 1;
    if (state.pdfActive) pdfEngine.goToPage(pg);
    else {
      state.readerChapterIdx = Math.max(0, pg - 1);
      showTextMode();
    }
  });
  let scrubTimer;
  $('rdr-scrubber').addEventListener('input', (e) => {
    const pg = parseInt(e.target.value, 10) || 1;
    $('rdr-page-input').value = String(pg);
    const max = parseInt(e.target.max, 10) || 1;
    $('rdr-percent').textContent = `${Math.round((pg / max) * 100)}%`;
    clearTimeout(scrubTimer);
    scrubTimer = setTimeout(() => {
      if (state.pdfActive) pdfEngine.goToPage(pg);
      else {
        state.readerChapterIdx = Math.max(0, pg - 1);
        showTextMode();
      }
    }, 90);
  });

  // Search Panel Forms
  $('pdf-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    runBookSearch($('pdf-search-input').value);
  });
  $('search-prev-btn').addEventListener('click', () => jumpToSearchMatch(state.searchMatchIdx - 1));
  $('search-next-btn').addEventListener('click', () => jumpToSearchMatch(state.searchMatchIdx + 1));

  // Dictionary Panel & Card
  $('dict-panel-form').addEventListener('submit', (e) => {
    e.preventDefault();
    openDictPanelLookup($('dict-panel-input').value);
  });
  $('dc-close-btn').addEventListener('click', () => {
    $('dict-card').classList.add('hidden');
    document.querySelectorAll('.is-active-word').forEach((el) => el.classList.remove('is-active-word'));
  });
  $('dc-speak-btn').addEventListener('click', () => {
    if (state.activeDictEntry) speakWord(state.activeDictEntry.word, state.activeDictEntry.audio || '');
  });
  $('dc-save-btn').addEventListener('click', saveCurrentDictWord);
  $('dc-search-book-btn').addEventListener('click', () => {
    if (state.activeDictEntry) {
      $('dict-card').classList.add('hidden');
      openSearchPanel(state.activeDictEntry.word);
    }
  });

  // Circle Search Triggers & Sheet Actions
  $('rdr-circle-btn').addEventListener('click', triggerCircleSearch);
  $('rdr-floating-fab').addEventListener('click', triggerCircleSearch);
  $('lasso-cancel-btn').addEventListener('click', () => {
    $('lasso-overlay').classList.add('hidden');
    $('rdr-circle-btn').classList.remove('is-active');
  });
  $('ls-close-btn').addEventListener('click', () => {
    $('lens-sheet').classList.add('hidden');
    document.querySelectorAll('.is-circled-word').forEach((el) => el.classList.remove('is-circled-word'));
  });
  $('ls-text').addEventListener('input', (e) => {
    const val = e.target.value.trim();
    $('ls-google-link').href = `https://www.google.com/search?q=${encodeURIComponent(val.slice(0, 180))}`;
    renderLensTabContent(state.activeLensTab);
  });
  $('ls-copy-btn').addEventListener('click', () => {
    navigator.clipboard?.writeText($('ls-text').value).catch(() => {});
    toast('Copied selection to clipboard.');
  });
  $('ls-search-book-btn').addEventListener('click', () => {
    const val = $('ls-text').value.trim().split(/\s+/).slice(0, 4).join(' ');
    $('lens-sheet').classList.add('hidden');
    openSearchPanel(val);
  });
  $('ls-highlight-btn').addEventListener('click', () => {
    const txt = $('ls-text').value.trim();
    if (!txt) return;
    const book = getBook(state.readerBookId);
    const page = state.pdfActive ? pdfEngine.currentPage : state.readerChapterIdx + 1;
    state.notes.unshift({
      id: `note-${Date.now()}`,
      bookId: state.readerBookId,
      bookTitle: book?.title || 'Book',
      page,
      isPdf: state.pdfActive,
      text: txt,
      createdAt: Date.now()
    });
    writeStore(KEYS.NOTES, state.notes);
    renderSidebarContents();
    renderCatalogs();
    toast(`Saved highlight on page ${page}.`);
  });

  // Keyboard shortcuts inside reader
  window.addEventListener('keydown', (e) => {
    if (!state.readerOpen) return;
    const inInput = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      openSearchPanel();
      return;
    }
    if (e.key === 'Escape') {
      if (!$('dict-card').classList.contains('hidden')) { $('dict-card').classList.add('hidden'); return; }
      if (!$('lens-sheet').classList.contains('hidden')) { $('lens-sheet').classList.add('hidden'); return; }
      if (!$('reader-settings-popover').classList.contains('hidden')) { $('reader-settings-popover').classList.add('hidden'); return; }
      if (!$('reader-search-panel').classList.contains('hidden')) { $('reader-search-panel').classList.add('hidden'); $('rdr-search-btn').classList.remove('is-active'); return; }
      if (!$('reader-dict-panel').classList.contains('hidden')) { $('reader-dict-panel').classList.add('hidden'); $('rdr-dict-btn').classList.remove('is-active'); return; }
      closeReaderShell();
      return;
    }
    if (inInput) return;
    if (e.key === 'ArrowRight') stepPage(1);
    else if (e.key === 'ArrowLeft') stepPage(-1);
    else if (e.key.toLowerCase() === 'c') triggerCircleSearch();
    else if (e.key.toLowerCase() === 'b') $('rdr-bookmark-btn').click();
    else if (e.key === '+' || e.key === '=') applyZoom(state.readerZoom + 0.15, 'manual');
    else if (e.key === '-') applyZoom(state.readerZoom - 0.15, 'manual');
  });

  // Responsive PDF resize handler
  let resizeTimer;
  window.addEventListener('resize', () => {
    if (!state.readerOpen || !state.pdfActive) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      pdfEngine.renderView(pdfEngine.currentPage);
    }, 240);
  });

  /* ===================================================================
     INIT
  =================================================================== */
  applyTheme(state.theme);
  syncAuthUI();
  $('hero-book-3d').innerHTML = buildBook3DFaces(getBook(state.heroBookId), false);
  syncHero3D();
  renderCatalogs();
  renderChannels();

  bindDrag3D('hero-book-3d', () => ({ rx: state.heroRx, ry: state.heroRy }), (rx, ry) => { state.heroRx = rx; state.heroRy = ry; syncHero3D(); });
  bindDrag3D('studio-book-3d', () => ({ rx: state.studioRx, ry: state.studioRy }), (rx, ry) => { state.studioRx = rx; state.studioRy = ry; syncStudio3D(); });

  const spinLoop = () => {
    if (state.heroAutoSpin && !state.readerOpen) {
      state.heroRy = (state.heroRy + 0.35) % 360;
      syncHero3D();
    }
    requestAnimationFrame(spinLoop);
  };
  requestAnimationFrame(spinLoop);
})();
