/* =========================================================================
   FOLIOVAULT APPLICATION COORDINATOR (Simplified & Animated)
   Clean, intuitive UX with 60fps animations, streaming PDFs, auto-search,
   crystal-clear Tap Dictionary, and freehand Circle Search.
   ========================================================================= */

import { INITIAL_BOOKS } from './data.js?v=4';
import {
  KEYS, readStore, writeStore,
  savePdfBlob, getPdfBlob, deletePdfBlob, formatBytes
} from './storage.js';
import { lookupWord, lookupWikipedia, speakWord, cleanTerm } from './dictionary.js';
import { launchCircleLens, extractKeywords, extractEntities, summarizeSelection } from './lens.js?v=4';
import { PdfEngine } from './pdf-engine.js';

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const TIP_KEY = 'fv2_reader_tip_seen';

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

    uploadedBooks: readStore(KEYS.UPLOADED_META, []),
    library: readStore(KEYS.LIBRARY, {}),
    vocab: readStore(KEYS.VOCAB, []),
    notes: readStore(KEYS.NOTES, []),

    heroBookId: 'pg-1872-red-house-mystery',
    heroRx: 6,
    heroRy: -24,
    heroAutoSpin: false,

    studioBookId: 'pg-1872-red-house-mystery',
    studioRx: 6,
    studioRy: -24,

    readerOpen: false,
    readerBookId: null,
    readerChapterIdx: 0,
    pdfActive: false,
    lastPageDir: 1,
    currentPlainText: '',
    sidebarTab: 'thumbs',
    outlineItems: [],
    thumbObserver: null,

    searchQuery: '',
    searchMatches: [],
    searchMatchIdx: -1,

    activeDictEntry: null,
    activeLensTab: 'summary',
    activeLensHits: [],
    hasCountedStats: false
  };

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
      setReaderStatus(`Loading PDF… ${pct}%`, true);
    },
    onPageChange(page, total) {
      syncPdfProgressUI(page, total);
      saveReaderProgress();
    }
  });

  const allBooks = () => [...state.uploadedBooks, ...INITIAL_BOOKS];
  const getBook = (id) => allBooks().find((b) => b.id === id) || allBooks()[0];

  const toast = (msg) => {
    const el = $('fv-toast');
    const txt = $('fv-toast-text');
    if (!el || !txt) return;
    txt.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add('hidden'), 3000);
  };

  /* ===================================================================
     MOTION HELPERS: SCROLL PROGRESS, COUNT-UP, REVEAL & 3D TILT
  =================================================================== */
  const updateScrollProgress = () => {
    const bar = $('scroll-progress');
    if (!bar) return;
    const h = document.documentElement.scrollHeight - window.innerHeight;
    const pct = h > 0 ? Math.min(100, (window.scrollY / h) * 100) : 0;
    bar.style.width = `${pct.toFixed(1)}%`;
  };
  window.addEventListener('scroll', updateScrollProgress, { passive: true });

  const animateCount = (el, target) => {
    if (!el) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce || target <= 0) {
      el.textContent = target.toLocaleString();
      return;
    }
    const duration = 900;
    const start = performance.now();
    const tick = (now) => {
      const p = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - p, 3);
      el.textContent = Math.round(eased * target).toLocaleString();
      if (p < 1) requestAnimationFrame(tick);
      else el.textContent = target.toLocaleString();
    };
    requestAnimationFrame(tick);
  };

  let revealObserver = null;
  const bindScrollReveals = () => {
    if (revealObserver) revealObserver.disconnect();
    const items = [...document.querySelectorAll('.reveal-item:not(.is-visible)')];
    if (!items.length) return;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce || !('IntersectionObserver' in window)) {
      items.forEach((el) => el.classList.add('is-visible'));
      return;
    }
    revealObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            const idx = Math.min(entry.target.dataset.revealDelay || 0, 8);
            entry.target.style.transitionDelay = `${idx * 45}ms`;
            entry.target.classList.add('is-visible');
            revealObserver.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.08, rootMargin: '40px 0px' }
    );
    items.forEach((el, i) => {
      el.dataset.revealDelay = String(i % 8);
      revealObserver.observe(el);
    });
  };

  // Interactive magnetic 3D cover tilt on card hover
  const bindCardTilts = () => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    document.querySelectorAll('.book-card-stage').forEach((stage) => {
      if (stage.dataset.tiltBound === '1') return;
      stage.dataset.tiltBound = '1';
      const book3d = stage.querySelector('.book-3d');
      if (!book3d) return;
      stage.addEventListener('pointermove', (e) => {
        if (e.pointerType === 'touch') return;
        const r = stage.getBoundingClientRect();
        const nx = (e.clientX - r.left) / r.width - 0.5; // -0.5..0.5
        const ny = (e.clientY - r.top) / r.height - 0.5;
        book3d.style.setProperty('--rx', `${(5 - ny * 18).toFixed(1)}deg`);
        book3d.style.setProperty('--ry', `${(-20 + nx * 34).toFixed(1)}deg`);
      });
      stage.addEventListener('pointerleave', () => {
        book3d.style.setProperty('--rx', '5deg');
        book3d.style.setProperty('--ry', '-20deg');
      });
    });
  };

  const triggerPageTurnAnim = (direction) => {
    const host = state.pdfActive ? $('pdf-pages-host') : $('text-sheet');
    if (!host) return;
    host.classList.remove('page-turn-next', 'page-turn-prev');
    // Force reflow so rapid consecutive turns replay cleanly
    void host.offsetWidth;
    host.classList.add(direction < 0 ? 'page-turn-prev' : 'page-turn-next');
  };

  /* ===================================================================
     THEMES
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
        <span>${book.pdfUrl || book.isUploaded ? 'FULL PDF' : esc(book.category)}</span>
        <span>${esc(pagesLabel)}</span>
      </div>
      ${book.coverImage ? '' : `<div class="cover-motif">${coverMotifSVG(book)}</div>`}
      <div class="cover-title-block">
        <div class="cover-title" style="font-size:${titleSz};">${esc(book.title)}</div>
        <div class="cover-author" style="font-size:${authorSz};">${esc(book.author)}</div>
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
          <div style="font-family:var(--font-mono); font-size:7.5px; letter-spacing:0.14em; color:${esc(book.accentColor || '#d9a45b')}; margin-bottom:8px;">ABOUT</div>
          <p class="font-serif" style="margin:0; font-size:10.5px; line-height:1.42; color:rgba(250,245,238,0.9);">${esc(book.synopsis || book.overview)}</p>
        </div>
        <div style="padding-top:8px; border-top:1px solid rgba(255,248,232,0.22); display:flex; align-items:center; justify-content:space-between;">
          <span style="font-family:var(--font-mono); font-size:8px; opacity:0.8;">${esc(book.pages ? `${book.pages} pages` : formatBytes(book.fileSize))}</span>
          <span style="font-family:var(--font-mono); font-size:7.5px; padding:2px 6px; border-radius:4px; background:rgba(255,248,232,0.16);">FREE</span>
        </div>
      </div>
      <div class="book-face book-spine" style="background:${esc(book.spineBg || '#241517')};">
        <span style="font-family:var(--font-mono); font-size:7px; opacity:0.7;">FV</span>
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

  const computeStudioInfo = (book, ry) => {
    const a = ((ry % 360) + 360) % 360;
    if (a >= 135 && a <= 225) return { label: 'Back Cover', text: book.synopsis || book.overview };
    if (a > 225 && a < 315) return { label: 'Pages', text: `${book.pages || 'Full'} searchable pages ready to stream smoothly.` };
    if (a >= 45 && a < 135) return { label: 'Spine', text: `${book.title} by ${book.author}.` };
    return { label: 'Front Cover', text: book.overview };
  };

  const syncHero3D = () => {
    const el = $('hero-book-3d');
    if (!el) return;
    el.style.setProperty('--rx', `${state.heroRx.toFixed(1)}deg`);
    el.style.setProperty('--ry', `${state.heroRy.toFixed(1)}deg`);
  };

  const syncStudio3D = () => {
    const el = $('studio-book-3d');
    const book = getBook(state.studioBookId);
    if (!el || !book) return;
    el.style.setProperty('--rx', `${state.studioRx.toFixed(1)}deg`);
    el.style.setProperty('--ry', `${state.studioRy.toFixed(1)}deg`);
    const t = computeStudioInfo(book, state.studioRy);
    if ($('studio-face-label')) $('studio-face-label').textContent = t.label;
    if ($('studio-face-desc')) $('studio-face-desc').textContent = t.text;
  };

  const bindDrag3D = (elId, getFn, setFn, onToggleDrag) => {
    const el = $(elId);
    if (!el) return;
    let active = false, lx = 0, ly = 0;
    el.addEventListener('pointerdown', (e) => {
      active = true;
      lx = e.clientX;
      ly = e.clientY;
      onToggleDrag?.(true);
      el.setPointerCapture?.(e.pointerId);
    });
    el.addEventListener('pointermove', (e) => {
      if (!active) return;
      const cur = getFn();
      setFn(Math.max(-32, Math.min(32, cur.rx - (e.clientY - ly) * 0.4)), cur.ry + (e.clientX - lx) * 0.65);
      lx = e.clientX;
      ly = e.clientY;
    });
    const end = () => {
      if (!active) return;
      active = false;
      onToggleDrag?.(false);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  };

  const openStudio = (bookId) => {
    const book = getBook(bookId);
    if (!book) return;
    state.studioBookId = book.id;
    state.studioRx = 6;
    state.studioRy = -24;
    $('studio-title').textContent = book.title;
    $('studio-author').textContent = `by ${book.author}`;
    $('studio-book-3d').innerHTML = buildBook3DFaces(book, false);
    $('studio-zoom-range').value = '1';
    $('studio-zoom-box').style.transform = 'scale(1)';
    $('studio-zoom-pct').textContent = '100%';
    syncStudio3D();
    $('studio-modal').classList.remove('hidden');
  };

  /* ===================================================================
     CATALOG & SHELF RENDERERS
  =================================================================== */
  const renderBookCard = (book) => {
    const prog = state.library[book.id];
    const hasPdf = !!(book.pdfUrl || book.isUploaded);
    const total = hasPdf ? (book.pages || 1) : (book.chapters?.length || 1);
    const curPage = prog ? (hasPdf ? (prog.pdfPage || 1) : Math.min((prog.chapterIdx || 0) + 1, total)) : 0;
    const pct = prog ? Math.min(100, Math.round((curPage / Math.max(1, total)) * 100)) : 0;

    const topBadge = book.isUploaded
      ? `<span class="badge badge-pdf">My PDF</span>`
      : book.section === 'manga'
      ? `<span class="badge badge-pdf">Manga PDF</span>`
      : book.section === 'study'
      ? `<span class="badge badge-pdf">Study PDF</span>`
      : hasPdf
      ? `<span class="badge badge-pdf">Full PDF</span>`
      : `<span class="badge badge-free">${esc(book.category)}</span>`;

    const progressHtml = prog
      ? `<div class="book-card-progress">
          <div style="display:flex; justify-content:space-between; font-family:var(--font-mono); font-size:10px; color:var(--ink-muted);">
            <span>${hasPdf ? `Page ${curPage} / ${total}` : `Ch ${curPage} / ${total}`}</span>
            <span>${pct}%</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${pct}%;"></div></div>
        </div>`
      : '';

    const secondaryBtn = book.isUploaded
      ? `<button type="button" data-delete-upload="${esc(book.id)}" class="btn btn-ghost btn-sm" style="color:var(--accent);" title="Remove uploaded PDF">&times;</button>`
      : `<button type="button" data-inspect-book="${esc(book.id)}" class="btn btn-secondary btn-sm" title="Spin 3D Cover">3D</button>`;

    return `
      <article class="book-card reveal-item">
        <div class="book-card-stage" data-read-book="${esc(book.id)}">
          <div class="book-card-badges">
            <span></span>
            ${topBadge}
          </div>
          <div class="book-scene" style="--bw: 132px; --bh: 192px; --bt: 26px; margin-top:14px;">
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
            <span>${book.isUploaded ? esc(formatBytes(book.fileSize)) : `${esc(book.pages)} pages`}</span>
            <span>${prog?.bookmarked ? 'Bookmarked' : 'Free'}</span>
          </div>
          ${progressHtml}
          <div class="book-card-actions">
            <button type="button" data-read-book="${esc(book.id)}" class="btn btn-primary btn-sm">
              ${prog ? 'Continue' : 'Read Now'}
            </button>
            ${secondaryBtn}
          </div>
        </div>
      </article>
    `;
  };

  const renderCatalogs = () => {
    const list = allBooks();

    const eq = state.ebooksQuery.trim().toLowerCase();
    const ebooks = list.filter((b) => {
      if (state.ebooksFilter === 'uploaded') return !!b.isUploaded;
      if (b.section !== 'ebooks' && !b.isUploaded) return false;
      if (state.ebooksFilter.startsWith('genre:')) {
        const g = state.ebooksFilter.slice(6);
        if (g === 'scifi') {
          if (b.genre !== 'scifi' && b.genre !== 'adventure') return false;
        } else if (b.genre !== g) {
          return false;
        }
      }
      return !eq || `${b.title} ${b.author} ${b.overview} ${b.genre || ''}`.toLowerCase().includes(eq);
    });
    $('ebooks-grid').innerHTML = ebooks.length
      ? ebooks.map(renderBookCard).join('')
      : `<div class="empty-state" style="grid-column:1/-1;"><h3>No books found</h3><p>${state.ebooksFilter === 'uploaded' ? 'Drop a PDF anywhere on this page or click Add PDF above.' : 'Try another title or switch genre.'}</p></div>`;

    const sq = state.studyQuery.trim().toLowerCase();
    const streams = ['Class 12', 'Engineering', 'Medicine', 'Exam Essentials'];
    const study = list.filter((b) => {
      if (!streams.includes(b.category)) return false;
      if (state.studyTab !== 'All' && b.category !== state.studyTab) return false;
      return !sq || `${b.title} ${b.author} ${b.overview}`.toLowerCase().includes(sq);
    });
    $('study-grid').innerHTML = study.length
      ? study.map(renderBookCard).join('')
      : `<div class="empty-state" style="grid-column:1/-1;"><h3>No matching study notes</h3></div>`;

    $('manga-grid').innerHTML = list.filter((b) => b.category === 'Manga').map(renderBookCard).join('');

    // Live metrics (count-up animation once on first boot)
    const pdfBooks = list.filter((b) => b.pdfUrl || b.isUploaded);
    const totalPages = pdfBooks.reduce((s, b) => s + (Number(b.pages) || 0), 0);
    if (!state.hasCountedStats) {
      state.hasCountedStats = true;
      animateCount($('stat-total-pdfs'), pdfBooks.length);
      animateCount($('stat-total-pages'), totalPages);
      animateCount($('stat-saved-words'), state.vocab.length);
      animateCount($('stat-saved-notes'), state.notes.length);
    } else {
      if ($('stat-total-pdfs')) $('stat-total-pdfs').textContent = pdfBooks.length.toLocaleString();
      if ($('stat-total-pages')) $('stat-total-pages').textContent = totalPages.toLocaleString();
      if ($('stat-saved-words')) $('stat-saved-words').textContent = state.vocab.length.toLocaleString();
      if ($('stat-saved-notes')) $('stat-saved-notes').textContent = state.notes.length.toLocaleString();
    }

    const libIds = [...new Set([...state.uploadedBooks.map((b) => b.id), ...Object.keys(state.library)])].filter((id) =>
      allBooks().some((b) => b.id === id)
    );
    $('library-badge').textContent = String(libIds.length);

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
    bindScrollReveals();
    bindCardTilts();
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
      <div class="vocab-card reveal-item is-visible">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <div class="font-display" style="font-size:1.2rem; font-weight:600;">${esc(v.word)}</div>
            ${v.phonetic ? `<span class="font-mono" style="font-size:11px; color:var(--ink-muted);">${esc(v.phonetic)}</span>` : ''}
          </div>
          <div style="display:flex; gap:5px;">
            <button type="button" data-speak-word="${esc(v.word)}" data-speak-audio="${esc(v.audio || '')}" class="btn btn-secondary btn-sm" style="padding:4px 9px;">Listen</button>
            <button type="button" data-remove-vocab="${i}" class="btn-icon" style="width:28px; height:28px;" title="Remove">&times;</button>
          </div>
        </div>
        <p class="font-serif" style="margin:4px 0 0; font-size:0.98rem; line-height:1.48;">${esc(v.def)}</p>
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
      <div class="note-card reveal-item is-visible">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
          <span class="badge badge-member">${esc(n.bookTitle)} &bull; p.${esc(n.page)}</span>
          <button type="button" data-remove-note="${esc(n.id)}" class="btn-icon" style="width:28px; height:28px;" title="Remove highlight">&times;</button>
        </div>
        <blockquote class="note-quote">${esc(n.text)}</blockquote>
        <button type="button" data-jump-note="${esc(n.id)}" class="btn btn-secondary btn-sm" style="align-self:flex-start; margin-top:auto;">Open page ${esc(n.page)}</button>
      </div>
    `).join('');
  };

  /* ===================================================================
     NAVIGATION
  =================================================================== */
  const switchView = (view) => {
    state.activeView = view;
    ['ebooks', 'study', 'library'].forEach((v) => {
      const sec = $(`view-${v}`);
      if (!sec) return;
      const show = v === view;
      sec.classList.toggle('hidden', !show);
      if (show) {
        sec.classList.remove('view-enter');
        void sec.offsetWidth;
        sec.classList.add('view-enter');
      }
    });
    document.querySelectorAll('.nav-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.nav === view));
    document.querySelectorAll('.mob-tab').forEach((btn) => btn.classList.toggle('active', btn.dataset.nav === view));
    window.scrollTo({ top: 0, behavior: 'smooth' });
    setTimeout(bindScrollReveals, 80);
  };

  const switchLibTab = (tab) => {
    state.libTab = tab;
    document.querySelectorAll('[data-lib-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.libTab === tab));
    ['books', 'words', 'notes'].forEach((t) => $(`lib-panel-${t}`)?.classList.toggle('hidden', t !== tab));
  };

  /* ===================================================================
     READER CORE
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
    $('rdr-bm-icon')?.setAttribute('fill', bm ? 'currentColor' : 'none');
  };

  const syncPdfProgressUI = (page, total) => {
    const safeTotal = Math.max(1, total || 1);
    const safePage = Math.max(1, Math.min(safeTotal, page || 1));
    const pct = Math.round((safePage / safeTotal) * 100);
    $('rdr-sub').textContent = `Page ${safePage} of ${safeTotal}`;
    $('rdr-scrubber').max = String(safeTotal);
    $('rdr-scrubber').value = String(safePage);
    $('rdr-page-input').max = String(safeTotal);
    $('rdr-page-input').value = String(safePage);
    $('rdr-page-total').textContent = `/ ${safeTotal}`;
    $('rdr-percent').textContent = `${pct}%`;
    $('rdr-prev-btn').disabled = safePage <= 1;
    $('rdr-next-btn').disabled = safePage >= safeTotal;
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
    // Show one-time clear reader guide bar until dismissed
    const seen = readStore(TIP_KEY, false);
    $('reader-tip-bar')?.classList.toggle('hidden', !!seen);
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

  const showTextMode = () => {
    const book = getBook(state.readerBookId);
    if (!book) return;
    state.pdfActive = false;
    $('pdf-pages-host').classList.add('hidden');
    $('text-sheet').classList.remove('hidden');
    $('r-pdf-mode-wrap').classList.add('hidden');
    $('r-zoom-wrap').classList.add('hidden');
    $('r-font-wrap').classList.remove('hidden');

    const chapters = book.chapters?.length
      ? book.chapters
      : [{ title: book.title, paragraphs: [book.synopsis || book.overview || ''] }];
    if (state.readerChapterIdx >= chapters.length) state.readerChapterIdx = 0;
    const ch = chapters[state.readerChapterIdx] || chapters[0];
    state.currentPlainText = (ch.paragraphs || [ch.summary || book.overview || '']).join(' ');

    $('rdr-title').textContent = book.title;
    $('rdr-sub').textContent = `Chapter ${state.readerChapterIdx + 1} of ${chapters.length}`;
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

  const activatePdfUI = (book, startPage) => {
    state.pdfActive = true;
    $('text-sheet').classList.add('hidden');
    $('pdf-pages-host').classList.remove('hidden');
    $('r-pdf-mode-wrap').classList.remove('hidden');
    $('r-zoom-wrap').classList.remove('hidden');
    $('r-font-wrap').classList.add('hidden');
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

    $('global-search-results').classList.add('hidden');
    $('dict-card').classList.add('hidden');
    $('lens-sheet').classList.add('hidden');
    state.searchMatches = [];
    state.searchMatchIdx = -1;
    state.searchQuery = '';
    $('pdf-search-input').value = '';
    $('pdf-search-results').innerHTML = '';
    $('pdf-search-status').textContent = 'Searches every page automatically';
    $('search-prev-btn').disabled = true;
    $('search-next-btn').disabled = true;

    state.readerBookId = book.id;
    const saved = state.library[book.id];
    state.readerChapterIdx = saved?.chapterIdx || 0;
    const startPdfPage = targetPageOverride || saved?.pdfPage || 1;

    openReaderShell();
    syncBookmarkUI();

    if (book.isUploaded) {
      let fileBlob = sessionFiles.get(book.id) || null;
      if (!fileBlob) fileBlob = await getPdfBlob(book.id);
      if (!fileBlob) {
        toast('Please drop or pick that large PDF again.');
        closeReaderShell();
        return;
      }
      setReaderStatus(`Opening ${book.title}…`, true);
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
        setReaderStatus('Could not read this PDF file. Check if it is password-locked or corrupted.', true);
        return;
      }
    }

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
      setReaderStatus(`Loading ${book.title}…`, true);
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
        setReaderStatus('Could not stream the PDF right now. Showing quick overview.', true);
      }
      return;
    }

    pdfEngine.destroy();
    setReaderStatus(null, false);
    showTextMode();
  };

  const handlePdfUpload = async (file) => {
    if (!file) return;
    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      toast('Please select a PDF (.pdf) file.');
      return;
    }
    const cleanTitle = file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const id = `upload-${file.size}-${cleanTitle.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24)}`;
    sessionFiles.set(id, file);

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
        author: 'Your PDF',
        section: 'ebooks',
        category: 'My PDFs',
        pages: 0,
        fileSize: file.size,
        coverBg: pal.bg,
        spineBg: pal.spine,
        accentColor: pal.accent,
        isUploaded: true,
        overview: `Added from your device (${formatBytes(file.size)}). Streams smoothly page by page.`,
        synopsis: `Local PDF saved privately in your browser (${formatBytes(file.size)}).`,
        vocabWords: ['sanctuary', 'perspicacity', 'verisimilitude'],
        chapters: []
      };
      state.uploadedBooks.unshift(meta);
      writeStore(KEYS.UPLOADED_META, state.uploadedBooks);
    }

    toast(`Opening “${cleanTitle}”…`);
    await openBookReader(id);

    savePdfBlob(id, file, { title: cleanTitle }).then((res) => {
      if (res.persisted) toast(`Saved “${cleanTitle}” in My Shelf.`);
    });
    renderCatalogs();
  };

  /* Sidebar: Pages / Chapters / Notes */
  const renderSidebarContents = () => {
    const thEl = $('sb-panel-thumbs');
    if (thEl) {
      if (state.thumbObserver) { state.thumbObserver.disconnect(); state.thumbObserver = null; }
      if (!state.pdfActive || !pdfEngine.numPages) {
        thEl.innerHTML = `<p style="grid-column:1/-1; font-family:var(--font-serif); color:var(--r-muted); font-size:0.92rem; padding:8px;">Page previews appear when reading a PDF.</p>`;
      } else if (state.sidebarTab === 'thumbs') {
        const maxThumbs = Math.min(pdfEngine.numPages, 400);
        thEl.innerHTML = Array.from({ length: maxThumbs }, (_, i) => {
          const p = i + 1;
          return `<button type="button" class="thumb-item ${p === pdfEngine.currentPage ? 'is-active' : ''}" data-thumb-page="${p}">
            <div class="thumb-canvas-wrap" data-thumb-slot="${p}"><span>${p}</span></div>
            <span class="thumb-num">${p}</span>
          </button>`;
        }).join('');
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

    const tocEl = $('sb-panel-toc');
    if (tocEl) {
      if (state.pdfActive) {
        tocEl.innerHTML = state.outlineItems.length
          ? state.outlineItems.map((it) => `
              <button type="button" class="toc-item ${it.page === pdfEngine.currentPage ? 'is-active' : ''}" data-toc-page="${it.page || 1}" style="padding-left:${10 + (it.level || 0) * 14}px;">
                <span>${esc(it.title)}</span>
                ${it.page ? `<span class="toc-pg">${it.page}</span>` : ''}
              </button>`).join('')
          : `<p style="font-family:var(--font-serif); color:var(--r-muted); font-size:0.95rem; padding:8px;">No chapter list inside this PDF. Use <strong>Pages</strong> or <strong>Search</strong>.</p>`;
      } else {
        const chs = getBook(state.readerBookId)?.chapters || [];
        tocEl.innerHTML = chs.map((c, i) => `
          <button type="button" class="toc-item ${i === state.readerChapterIdx ? 'is-active' : ''}" data-toc-ch="${i}">
            <span>${esc(c.title)}</span>
            <span class="toc-pg">${i + 1}</span>
          </button>`).join('');
      }
    }

    const notesEl = $('sb-panel-notes');
    if (notesEl) {
      const bookNotes = state.notes.filter((n) => n.bookId === state.readerBookId);
      notesEl.innerHTML = bookNotes.length
        ? bookNotes.map((n) => `
            <div class="sidebar-note-card" data-sb-jump-page="${esc(n.page)}">
              <div style="font-family:var(--font-mono); font-size:10px; color:var(--r-accent); margin-bottom:4px;">Page ${esc(n.page)}</div>
              <div class="font-serif" style="font-size:0.92rem; line-height:1.45;">“${esc(n.text.slice(0, 140))}${n.text.length > 140 ? '…' : ''}”</div>
            </div>`).join('')
        : `<p style="font-family:var(--font-serif); color:var(--r-muted); font-size:0.95rem; padding:8px;">Use <strong>Circle Search</strong> to save highlights here.</p>`;
    }
  };

  /* ===================================================================
     AUTO-SEARCH IN BOOK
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
        ? `<div style="font-family:var(--font-serif); color:var(--r-muted); font-size:0.95rem; padding:8px 0;">No matches for “${esc(state.searchQuery)}”.</div>`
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
    $('pdf-search-status').textContent = `${state.searchMatchIdx + 1} of ${len} matches`;
    renderSearchMatches();
    document.querySelector(`[data-search-idx="${state.searchMatchIdx}"]`)?.scrollIntoView({ block: 'nearest' });

    if (state.pdfActive) {
      if (pdfEngine.currentPage !== m.page) {
        state.lastPageDir = m.page > pdfEngine.currentPage ? 1 : -1;
        await pdfEngine.goToPage(m.page);
        triggerPageTurnAnim(state.lastPageDir);
      }
      pdfEngine.setActiveSearchMatch(state.searchQuery, m.page, m.occurrence);
    } else {
      state.readerChapterIdx = Math.max(0, m.page - 1);
      showTextMode();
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
      $('pdf-search-status').textContent = 'Type 2+ letters to search';
      renderSearchMatches();
      return;
    }

    if (state.pdfActive) {
      progWrap.classList.remove('hidden');
      progFill.style.width = '5%';
      $('pdf-search-status').textContent = 'Searching…';
      pdfEngine.searchBook(q, ({ done, indexed, total, matches }) => {
        if (state.searchQuery !== q) return;
        state.searchMatches = matches;
        progFill.style.width = `${Math.round((indexed / Math.max(1, total)) * 100)}%`;
        if (done) {
          progWrap.classList.add('hidden');
          $('pdf-search-status').textContent = matches.length
            ? `${matches.length}${matches.length >= 250 ? '+' : ''} match${matches.length === 1 ? '' : 'es'}`
            : 'No matches';
        } else {
          $('pdf-search-status').textContent = `Checking page ${indexed}/${total}… (${matches.length} found)`;
        }
        renderSearchMatches();
      });
    } else {
      const chs = getBook(state.readerBookId)?.chapters || [];
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      const matches = [];
      chs.forEach((c, ci) => {
        const txt = (c.paragraphs || []).join(' ');
        rx.lastIndex = 0;
        let m, occ = 0;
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
      $('pdf-search-status').textContent = matches.length ? `${matches.length} match${matches.length === 1 ? '' : 'es'}` : 'No matches';
      renderSearchMatches();
      if (matches.length) jumpToSearchMatch(0);
    }
  };

  /* ===================================================================
     CRYSTAL-CLEAR TAP DICTIONARY
  =================================================================== */
  const renderDictSuggestions = (book) => {
    const box = $('dict-panel-suggestions');
    if (!box) return;
    const words = book?.vocabWords || ['sanctuary', 'sleuth', 'wainscoting', 'alibi', 'inquest'];
    box.innerHTML = words.map((w) => `<button type="button" class="lens-word-chip" data-dict-lookup="${esc(w)}">${esc(w)}</button>`).join('');
  };

  const renderEntryHTML = (entry) => {
    const defs = (entry.definitions || [])
      .map((d) => `<li>${esc(d.text)}</li>`)
      .join('');
    const ex = entry.example
      ? `<div class="dict-example"><span class="dict-section-label" style="display:block;">${esc(entry.contextLabel || 'Example')}</span>&ldquo;${esc(entry.example)}&rdquo;</div>`
      : '';
    const syns = entry.synonyms?.length
      ? `<div class="dict-syn-row"><span class="dict-section-label" style="margin:0 4px 0 0;">Similar:</span>${entry.synonyms.map((s) => `<button type="button" class="dict-syn-chip" data-dict-lookup="${esc(s)}">${esc(s)}</button>`).join('')}</div>`
      : '';
    return `<div class="dict-section-label">Meaning</div><ol class="dict-def-list">${defs}</ol>${ex}${syns}`;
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
    const left = Math.max(12, Math.min(window.innerWidth - cardW - 12, r.left + r.width / 2 - cardW / 2));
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
    $('dc-source').textContent = '';
    $('dc-body').innerHTML = `<p style="font-family:var(--font-serif); color:var(--r-muted); margin:4px 0;">Finding meaning…</p>`;
    $('dc-web-link').href = `https://en.wiktionary.org/wiki/${encodeURIComponent(cleaned.toLowerCase())}`;
    card.classList.remove('hidden');
    positionDictCard(anchorEl);

    const pageText = state.pdfActive ? pdfEngine.getPagePlainText(pdfEngine.currentPage) : state.currentPlainText;
    const entry = await lookupWord(cleaned, pageText);
    if (!entry) return;
    state.activeDictEntry = entry;

    $('dc-term').textContent = entry.word;
    $('dc-phonetic').textContent = entry.phonetic || '';
    $('dc-pos').textContent = entry.pos || 'word';
    $('dc-source').textContent = entry.source === 'Vault Glossary' ? 'Instant' : entry.source;
    $('dc-body').innerHTML = renderEntryHTML(entry);
    $('dc-web-link').href = entry.wikiUrl || `https://en.wiktionary.org/wiki/${encodeURIComponent(entry.lemma.toLowerCase())}`;
    $('dc-save-btn').textContent = state.vocab.some((v) => v.word.toLowerCase() === entry.word.toLowerCase()) ? 'Saved ✓' : 'Save Word';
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
    resBox.innerHTML = 'Finding meaning…';
    const pageText = state.pdfActive ? pdfEngine.getPagePlainText(pdfEngine.currentPage) : state.currentPlainText;
    const entry = await lookupWord(cleaned, pageText);
    if (!entry) return;
    state.activeDictEntry = entry;
    resBox.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:10px;">
        <div>
          <div class="font-display" style="font-size:1.25rem; font-weight:600;">${esc(entry.word)}</div>
          <div style="display:flex; gap:6px; align-items:center; margin-top:2px;">
            <span class="dict-pos">${esc(entry.pos)}</span>
            ${entry.phonetic ? `<span class="font-mono" style="font-size:11px; color:var(--r-muted);">${esc(entry.phonetic)}</span>` : ''}
          </div>
        </div>
        <button type="button" data-speak-word="${esc(entry.word)}" data-speak-audio="${esc(entry.audio || '')}" class="dict-listen-btn">Listen</button>
      </div>
      ${renderEntryHTML(entry)}
      <div style="margin-top:12px; display:flex; gap:6px;">
        <button type="button" id="dp-save-word-btn" class="r-btn is-active" style="height:30px;">Save Word</button>
        <button type="button" data-find-in-book="${esc(entry.word)}" class="r-btn" style="height:30px; border:1px solid var(--r-border);">Find in Book</button>
      </div>
    `;
    $('dp-save-word-btn')?.addEventListener('click', saveCurrentDictWord);
  };

  const saveCurrentDictWord = () => {
    const entry = state.activeDictEntry;
    if (!entry) return;
    if (state.vocab.some((v) => v.word.toLowerCase() === entry.word.toLowerCase())) {
      toast(`“${entry.word}” is already saved.`);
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
    if ($('stat-saved-words')) $('stat-saved-words').textContent = state.vocab.length.toLocaleString();
    toast(`Saved “${entry.word}” to My Shelf → Saved Words.`);
  };

  /* ===================================================================
     CRYSTAL-CLEAR CIRCLE SEARCH (3 simple tabs)
  =================================================================== */
  const renderLensTabContent = async (tab, overrideQuery = null) => {
    state.activeLensTab = tab;
    document.querySelectorAll('[data-ls-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.lsTab === tab));
    const text = $('ls-text').value.trim();
    const body = $('ls-body');

    if (tab === 'summary') {
      const s = summarizeSelection(text, 'summary');
      const k = summarizeSelection(text, 'keys');
      const entityRow = s.entities?.length
        ? `<div style="margin-top:10px; padding-top:10px; border-top:1px solid var(--r-border);">
             <div class="dict-section-label" style="margin-bottom:6px;">Names &amp; Places</div>
             <div style="display:flex; flex-wrap:wrap; gap:6px;">${s.entities.map((en) => `<button type="button" class="lens-word-chip" data-lens-wiki="${esc(en)}">${esc(en)}</button>`).join('')}</div>
           </div>`
        : '';
      const showPoints = s.sentenceCount >= 4 || (s.sentenceCount >= 2 && text.length > 320);
      const pointsBlock = showPoints
        ? `<div style="margin-top:10px; padding-top:10px; border-top:1px solid var(--r-border);"><div class="dict-section-label">Main Points</div>${k.html}</div>`
        : '';
      body.innerHTML = `<div class="dict-section-label">${esc(s.meta)}</div>${s.html}${pointsBlock}${entityRow}`;
    } else if (tab === 'words') {
      const kws = extractKeywords(text, 12);
      body.innerHTML = kws.length
        ? `<div class="dict-section-label" style="margin-bottom:8px;">Tap any word to see its meaning</div>
           <div style="display:flex; flex-wrap:wrap; gap:6px;">${kws.map((w) => `<button type="button" class="lens-word-chip" data-lens-define="${esc(w)}">${esc(w)}</button>`).join('')}</div>`
        : '<p style="margin:0; color:var(--r-muted);">Circle a longer sentence to pull out key words.</p>';
    } else if (tab === 'wiki') {
      const entities = extractEntities(text);
      const query = overrideQuery || entities[0] || extractKeywords(text, 1)[0] || text.slice(0, 40);
      body.innerHTML = `<p style="margin:0; color:var(--r-muted);">Checking background info for “${esc(query)}”…</p>`;
      const wiki = await lookupWikipedia(query);
      if (state.activeLensTab !== 'wiki') return;
      body.innerHTML = wiki
        ? `<div style="font-family:var(--font-display); font-weight:600; font-size:1.05rem; margin-bottom:4px;">${esc(wiki.title)}</div>
           <p style="margin:0 0 8px;">${esc(wiki.extract)}</p>
           <a href="${esc(wiki.url)}" target="_blank" rel="noopener noreferrer" style="font-family:var(--font-mono); font-size:11px;">Read more on Wikipedia ↗</a>`
        : `<p style="margin:0; color:var(--r-muted);">No encyclopedia entry found for “${esc(query)}”. Try <strong>Google ↗</strong> below.</p>`;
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
      onCancel: () => $('rdr-circle-btn').classList.remove('is-active'),
      onComplete: ({ hits, text, boxWidth, boxHeight }) => {
        $('rdr-circle-btn').classList.remove('is-active');
        hits.forEach((h) => h.el.classList.add('is-circled-word'));
        state.activeLensHits = hits;

        // Small circle over 1–2 words goes straight to plain-English Word Card
        if (hits.length > 0 && hits.length <= 2 && boxWidth < 260 && boxHeight < 110) {
          openDictCard(hits[0].word, hits[0].el);
          return;
        }

        const fallback = state.pdfActive ? pdfEngine.getPagePlainText(pdfEngine.currentPage) : state.currentPlainText;
        const captured = text && text.length >= 3 ? text : fallback;
        $('ls-text').value = captured;
        const wc = captured.split(/\s+/).filter(Boolean).length;
        $('ls-scope').textContent = hits.length ? `${wc} word${wc === 1 ? '' : 's'}` : 'This page';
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
    const bookHits = allBooks().filter((b) => `${b.title} ${b.author} ${b.category} ${b.genre || ''}`.toLowerCase().includes(q)).slice(0, 6);
    if (!bookHits.length) {
      box.innerHTML = `<div style="padding:14px; text-align:center; font-family:var(--font-serif); color:var(--ink-muted);">No books matched “${esc(qRaw)}”.</div>`;
      box.classList.remove('hidden');
      return;
    }
    box.innerHTML = bookHits.map((b) => `
      <div class="search-hit">
        <div style="min-width:0;">
          <div class="font-display" style="font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${esc(b.title)}</div>
          <div class="font-serif" style="font-size:12px; color:var(--ink-muted);">${esc(b.author)}${b.pages ? ` · ${b.pages}p` : ''}</div>
        </div>
        <button type="button" data-read-book="${esc(b.id)}" class="btn btn-primary btn-sm">Read</button>
      </div>
    `).join('');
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
     EVENTS
  =================================================================== */
  document.body.addEventListener('click', async (e) => {
    const t = e.target;

    if (!t.closest('#global-search-wrap')) $('global-search-results').classList.add('hidden');
    if (!t.closest('#reader-settings-popover') && !t.closest('#rdr-settings-btn')) {
      $('reader-settings-popover')?.classList.add('hidden');
    }

    const closeModal = t.closest('[data-close-modal]');
    if (closeModal) { $(closeModal.dataset.closeModal)?.classList.add('hidden'); return; }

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
      toast('Removed PDF from My Shelf.');
      return;
    }

    const wordEl = t.closest('.pdf-word, .tap-word');
    if (wordEl && state.readerOpen) {
      const sel = window.getSelection()?.toString().trim() || '';
      if (sel.includes(' ')) return;
      openDictCard(wordEl.dataset.word || wordEl.textContent, wordEl);
      return;
    }

    const dictLookup = t.closest('[data-dict-lookup]');
    if (dictLookup) { openDictPanelLookup(dictLookup.dataset.dictLookup); return; }

    const lensDef = t.closest('[data-lens-define]');
    if (lensDef) { openDictCard(lensDef.dataset.lensDefine, null); return; }

    const lensWiki = t.closest('[data-lens-wiki]');
    if (lensWiki) { renderLensTabContent('wiki', lensWiki.dataset.lensWiki); return; }

    const speakBtn = t.closest('[data-speak-word]');
    if (speakBtn) { speakWord(speakBtn.dataset.speakWord, speakBtn.dataset.speakAudio || ''); return; }

    const findBook = t.closest('[data-find-in-book]');
    if (findBook) { openSearchPanel(findBook.dataset.findInBook); return; }

    const navEl = t.closest('[data-nav]');
    if (navEl) { switchView(navEl.dataset.nav); return; }

    const genrePill = t.closest('[data-genre-pill]');
    if (genrePill) {
      state.ebooksFilter = genrePill.dataset.genrePill;
      document.querySelectorAll('[data-genre-pill]').forEach((b) => b.classList.toggle('is-active', b === genrePill));
      renderCatalogs();
      return;
    }

    const studyTab = t.closest('[data-study-tab]');
    if (studyTab) {
      state.studyTab = studyTab.dataset.studyTab;
      document.querySelectorAll('[data-study-tab]').forEach((b) => b.classList.toggle('is-active', b === studyTab));
      renderCatalogs();
      return;
    }

    const libTab = t.closest('[data-lib-tab]');
    if (libTab) { switchLibTab(libTab.dataset.libTab); return; }

    const readEl = t.closest('[data-read-book]');
    if (readEl && !t.closest('[data-inspect-book]') && !t.closest('[data-delete-upload]')) {
      openBookReader(readEl.dataset.readBook);
      return;
    }

    const inspEl = t.closest('[data-inspect-book]');
    if (inspEl) { e.stopPropagation(); openStudio(inspEl.dataset.inspectBook); return; }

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
      navigator.clipboard?.writeText(copyEl.dataset.copy).catch(() => {});
      toast(`Copied: ${copyEl.dataset.copy}`);
      return;
    }

    const sbTab = t.closest('[data-sb-tab]');
    if (sbTab) {
      state.sidebarTab = sbTab.dataset.sbTab;
      document.querySelectorAll('[data-sb-tab]').forEach((b) => b.classList.toggle('is-active', b.dataset.sbTab === state.sidebarTab));
      ['thumbs', 'toc', 'notes'].forEach((k) => $(`sb-panel-${k}`).classList.toggle('hidden', k !== state.sidebarTab));
      renderSidebarContents();
      return;
    }

    const thumb = t.closest('[data-thumb-page]');
    if (thumb) { pdfEngine.goToPage(parseInt(thumb.dataset.thumbPage, 10)); return; }

    const tocPg = t.closest('[data-toc-page]');
    if (tocPg) { pdfEngine.goToPage(parseInt(tocPg.dataset.tocPage, 10)); return; }

    const tocCh = t.closest('[data-toc-ch]');
    if (tocCh) { state.readerChapterIdx = parseInt(tocCh.dataset.tocCh, 10); showTextMode(); return; }

    const sbNote = t.closest('[data-sb-jump-page]');
    if (sbNote) {
      const pg = parseInt(sbNote.dataset.sbJumpPage, 10) || 1;
      if (state.pdfActive) pdfEngine.goToPage(pg);
      else { state.readerChapterIdx = Math.max(0, pg - 1); showTextMode(); }
      return;
    }

    const searchIdxEl = t.closest('[data-search-idx]');
    if (searchIdxEl) { jumpToSearchMatch(parseInt(searchIdxEl.dataset.searchIdx, 10)); return; }

    const lsTab = t.closest('[data-ls-tab]');
    if (lsTab) { renderLensTabContent(lsTab.dataset.lsTab); return; }

    const rTheme = t.closest('[data-r-theme]');
    if (rTheme) { applyReaderTheme(rTheme.dataset.rTheme); return; }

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
    }
  });

  // Header, Hero, Filters & Exports
  $('theme-toggle-btn').addEventListener('click', () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'));
  $('global-search-input').addEventListener('input', (e) => renderGlobalSearch(e.target.value));
  $('global-search-clear').addEventListener('click', () => { $('global-search-input').value = ''; renderGlobalSearch(''); });
  $('ebooks-filter-input').addEventListener('input', (e) => { state.ebooksQuery = e.target.value; renderCatalogs(); });
  $('study-filter-input').addEventListener('input', (e) => { state.studyQuery = e.target.value; renderCatalogs(); });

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

  ['header-open-pdf-btn', 'lib-upload-btn', 'empty-upload-btn', 'rdr-open-pdf-btn'].forEach((id) => {
    $(id)?.addEventListener('click', () => {
      $('reader-settings-popover')?.classList.add('hidden');
      $('pdf-file-input').click();
    });
  });
  $('pdf-file-input').addEventListener('change', (e) => {
    if (e.target.files?.[0]) handlePdfUpload(e.target.files[0]);
    e.target.value = '';
  });

  // Global drag-and-drop PDF import
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      dragDepth++;
      $('global-drop-overlay').classList.remove('hidden');
      $('shelf-dropzone')?.classList.add('is-dragover');
    }
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      $('global-drop-overlay').classList.add('hidden');
      $('shelf-dropzone')?.classList.remove('is-dragover');
    }
  });
  window.addEventListener('drop', (e) => {
    if (e.dataTransfer?.files?.length) {
      e.preventDefault();
      dragDepth = 0;
      $('global-drop-overlay').classList.add('hidden');
      $('shelf-dropzone')?.classList.remove('is-dragover');
      handlePdfUpload(e.dataTransfer.files[0]);
    }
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
    const rows = [['Word', 'Meaning', 'Example', 'Book'].join(',')];
    state.vocab.forEach((v) => rows.push([v.word, v.def, v.example, v.bookTitle].map(csvCell).join(',')));
    downloadFile('foliovault-words.csv', rows.join('\n'), 'text/csv;charset=utf-8');
    toast('Downloaded word list CSV.');
  });
  $('export-notes-btn').addEventListener('click', () => {
    if (!state.notes.length) return toast('No highlights to export.');
    const md = ['# FolioVault Highlights', ''].concat(state.notes.map((n) => `### ${n.bookTitle} (Page ${n.page})\n> ${n.text}\n`)).join('\n');
    downloadFile('foliovault-highlights.md', md, 'text/markdown;charset=utf-8');
    toast('Downloaded highlights Markdown.');
  });

  // Reader Controls
  $('exit-reader-btn').addEventListener('click', closeReaderShell);
  $('dismiss-tip-btn').addEventListener('click', () => {
    writeStore(TIP_KEY, true);
    $('reader-tip-bar').classList.add('hidden');
  });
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
    else { panel.classList.add('hidden'); $('rdr-search-btn').classList.remove('is-active'); }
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

  // Zoom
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

  // Page Turn with Smooth Directional Animation
  const stepPage = async (delta) => {
    state.lastPageDir = delta >= 0 ? 1 : -1;
    if (state.pdfActive) {
      const jump = state.readerMode === 'spread' && pdfEngine.currentPage > 1 ? delta * 2 : delta;
      await pdfEngine.goToPage(pdfEngine.currentPage + jump);
      triggerPageTurnAnim(state.lastPageDir);
    } else {
      const len = getBook(state.readerBookId)?.chapters?.length || 1;
      const next = Math.max(0, Math.min(len - 1, state.readerChapterIdx + delta));
      if (next !== state.readerChapterIdx) {
        state.readerChapterIdx = next;
        showTextMode();
        triggerPageTurnAnim(state.lastPageDir);
      }
    }
  };
  $('rdr-prev-btn').addEventListener('click', () => stepPage(-1));
  $('rdr-next-btn').addEventListener('click', () => stepPage(1));
  $('rdr-page-input').addEventListener('change', async (e) => {
    const pg = parseInt(e.target.value, 10) || 1;
    if (state.pdfActive) {
      const dir = pg >= pdfEngine.currentPage ? 1 : -1;
      await pdfEngine.goToPage(pg);
      triggerPageTurnAnim(dir);
    } else {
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
      else { state.readerChapterIdx = Math.max(0, pg - 1); showTextMode(); }
    }, 90);
  });

  // Live Auto-Search as user types (320ms debounce)
  let searchDebounce;
  $('pdf-search-input').addEventListener('input', (e) => {
    clearTimeout(searchDebounce);
    const val = e.target.value;
    searchDebounce = setTimeout(() => runBookSearch(val), 320);
  });
  $('pdf-search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(searchDebounce);
    runBookSearch($('pdf-search-input').value);
  });
  $('search-prev-btn').addEventListener('click', () => jumpToSearchMatch(state.searchMatchIdx - 1));
  $('search-next-btn').addEventListener('click', () => jumpToSearchMatch(state.searchMatchIdx + 1));

  // Dictionary & Circle Search events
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
    $('ls-google-link').href = `https://www.google.com/search?q=${encodeURIComponent(e.target.value.trim().slice(0, 180))}`;
    renderLensTabContent(state.activeLensTab);
  });
  $('ls-copy-btn').addEventListener('click', () => {
    navigator.clipboard?.writeText($('ls-text').value).catch(() => {});
    toast('Copied selection.');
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
    toast(`Saved note on page ${page}.`);
  });

  // Keyboard shortcuts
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

  let resizeTimer;
  window.addEventListener('resize', () => {
    if (!state.readerOpen || !state.pdfActive) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => pdfEngine.renderView(pdfEngine.currentPage), 240);
  });

  /* ===================================================================
     INIT
  =================================================================== */
  applyTheme(state.theme);
  $('hero-book-3d').innerHTML = buildBook3DFaces(getBook(state.heroBookId), false);
  syncHero3D();
  renderCatalogs();
  updateScrollProgress();

  bindDrag3D(
    'hero-book-3d',
    () => ({ rx: state.heroRx, ry: state.heroRy }),
    (rx, ry) => { state.heroRx = rx; state.heroRy = ry; syncHero3D(); },
    (dragging) => $('hero-float-wrap')?.classList.toggle('is-dragging', dragging)
  );
  bindDrag3D(
    'studio-book-3d',
    () => ({ rx: state.studioRx, ry: state.studioRy }),
    (rx, ry) => { state.studioRx = rx; state.studioRy = ry; syncStudio3D(); }
  );

  const spinLoop = () => {
    if (state.heroAutoSpin && !state.readerOpen) {
      state.heroRy = (state.heroRy + 0.38) % 360;
      syncHero3D();
    }
    requestAnimationFrame(spinLoop);
  };
  requestAnimationFrame(spinLoop);
})();
