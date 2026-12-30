/* =========================================================================
   FOLIOVAULT LARGE-BOOK PDF ENGINE
   Crash-proof streaming via FileRangeTransport (local huge files) &
   HTTP 206 Byte-Range requests (server books). Supports Single, Two-Page
   Spread, and Virtualized Continuous Scroll with LRU canvas recycling,
   pixel-aligned tap text layer, TOC outline, lazy thumbnails, and
   non-blocking progressive full-text search.
   ========================================================================= */

const MAX_CANVAS_PIXELS = 14_000_000;
const MAX_ACTIVE_SCROLL_CANVASES = 7;
const RANGE_CHUNK_SIZE = 65536; // 64 KB chunks

const measureCanvas = document.createElement('canvas');
const measureCtx = measureCanvas.getContext('2d');

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export class PdfEngine {
  constructor(callbacks = {}) {
    this.cb = callbacks; // { onStatus, onProgress, onPageChange, onLoading }
    this.doc = null;
    this.loadingTask = null;
    this.numPages = 0;
    this.sourceLabel = '';
    this.sourceMode = ''; // 'stream-http' | 'stream-file' | 'memory'
    this.fileSize = 0;

    this.pageAspect = 0.72; // width / height default estimate
    this.baseWidth = 612;
    this.baseHeight = 792;

    this.renderGen = 0;
    this.activeRenderTasks = new Map(); // pageNum -> renderTask
    this.renderedSlots = new Map(); // pageNum -> { slot, rendered, lastUsed }
    this.textCache = new Map(); // pageNum -> string (plain text)
    this.itemsCache = new Map(); // pageNum -> pdfjs textContent items
    this.thumbCache = new Map(); // pageNum -> dataURL
    this.thumbQueue = new Set();
    this.thumbRunning = false;

    this.scrollObserver = null;
    this.visibleTracker = null;
    this.searchAbortId = 0;
    this.activeSearchQuery = '';
    this.activeSearchPage = 0;
    this.activeSearchOccurrence = 0;

    this.currentPage = 1;
    this.mode = 'single'; // 'single' | 'spread' | 'scroll'
    this.zoom = 1.0;
    this.fitMode = 'width'; // 'width' | 'page' | 'manual'
    this.hostEl = null;
    this.viewportEl = null;
  }

  getLib() {
    const lib = window.pdfjsLib;
    if (!lib || !lib.getDocument) return null;
    if (lib.GlobalWorkerOptions) {
      lib.GlobalWorkerOptions.workerSrc = 'vendor/pdf.worker.min.js?v=2';
    }
    return lib;
  }

  destroy() {
    this.renderGen++;
    this.searchAbortId++;
    this._cancelAllRenders();
    this._disconnectObservers();
    this._clearAllSlots();
    this.textCache.clear();
    this.itemsCache.clear();
    this.thumbCache.clear();
    this.thumbQueue.clear();
    if (this.loadingTask) {
      try { this.loadingTask.destroy(); } catch {}
      this.loadingTask = null;
    }
    if (this.doc) {
      try { this.doc.destroy(); } catch {}
      this.doc = null;
    }
    this.numPages = 0;
  }

  _cancelAllRenders() {
    for (const task of this.activeRenderTasks.values()) {
      try { task.cancel(); } catch {}
    }
    this.activeRenderTasks.clear();
  }

  _disconnectObservers() {
    if (this.scrollObserver) {
      this.scrollObserver.disconnect();
      this.scrollObserver = null;
    }
    if (this.visibleTracker) {
      this.visibleTracker.disconnect();
      this.visibleTracker = null;
    }
  }

  _clearAllSlots() {
    for (const entry of this.renderedSlots.values()) {
      this._releaseSlotCanvas(entry.slot);
    }
    this.renderedSlots.clear();
    if (this.hostEl) this.hostEl.innerHTML = '';
  }

  _releaseSlotCanvas(slot) {
    if (!slot) return;
    const c = slot.querySelector('canvas');
    if (c) {
      // Explicitly zero GPU/RAM backing store for large books
      c.width = 0;
      c.height = 0;
      c.remove();
    }
    const tl = slot.querySelector('.pdf-text-layer');
    if (tl) tl.remove();
    const sk = slot.querySelector('.pdf-page-skeleton');
    if (sk) sk.classList.remove('hidden');
    slot.dataset.rendered = '0';
  }

  async _createDocumentWithFallback(params) {
    const lib = this.getLib();
    const attempt = async (opts) => {
      const task = lib.getDocument(opts);
      this.loadingTask = task;
      task.onProgress = ({ loaded, total }) => {
        if (total > 0) {
          this.fileSize = total;
          this.cb.onProgress?.(loaded, total);
        }
      };
      return await task.promise;
    };

    try {
      return await attempt(params);
    } catch (firstErr) {
      console.warn('PDF worker attempt 1 failed, trying blob-wrapped fallback worker:', firstErr?.message || firstErr);
      // Fallback: try same-origin fetch into main-thread worker OR CDN importScripts blob worker
      // Only if a proxy/CSP blocks the local worker URL.
      try {
        const resp = await fetch('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js');
        if (resp.ok) {
          const workerCode = await resp.text();
          const blob = new Blob([workerCode], { type: 'application/javascript' });
          const blobUrl = URL.createObjectURL(blob);
          lib.GlobalWorkerOptions.workerSrc = blobUrl;
          return await attempt(params);
        }
      } catch (e2) {
        console.warn('PDF CDN blob worker fallback failed:', e2?.message || e2);
      }
      throw firstErr;
    }
  }

  async loadFromUrl(url, label) {
    const lib = this.getLib();
    if (!lib) throw new Error('PDF.js runtime failed to load.');
    this.destroy();
    this.sourceLabel = label;
    this.sourceMode = 'stream-http';
    this.fileSize = 0;
    this.cb.onLoading?.(true);

    try {
      const doc = await this._createDocumentWithFallback({
        url,
        rangeChunkSize: RANGE_CHUNK_SIZE,
        disableAutoFetch: true,
        disableStream: false,
        isEvalSupported: false,
        cMapPacked: true
      });
      this.doc = doc;
      this.numPages = doc.numPages;
      await this._primeDimensions();
      return { numPages: this.numPages, mode: this.sourceMode, size: this.fileSize };
    } finally {
      this.cb.onLoading?.(false);
    }
  }

  async loadFromFile(file, label) {
    const lib = this.getLib();
    if (!lib) throw new Error('PDF.js runtime failed to load.');
    this.destroy();
    this.sourceLabel = label || file.name.replace(/\.pdf$/i, '');
    this.fileSize = file.size || 0;
    this.cb.onLoading?.(true);

    try {
      const initEnd = Math.min(RANGE_CHUNK_SIZE, file.size);
      const initialBuf = await file.slice(0, initEnd).arrayBuffer();
      const initialData = new Uint8Array(initialBuf);

      class FileRangeTransport extends lib.PDFDataRangeTransport {
        constructor(length, initBytes) {
          super(length, initBytes);
          this._aborted = false;
        }
        requestDataRange(begin, end) {
          if (this._aborted) return;
          file
            .slice(begin, Math.min(end, file.size))
            .arrayBuffer()
            .then((buf) => {
              if (!this._aborted) {
                this.onDataRange(begin, new Uint8Array(buf));
              }
            })
            .catch(() => {});
        }
        abort() {
          this._aborted = true;
        }
      }

      const transport = new FileRangeTransport(file.size, initialData);
      this.sourceMode = 'stream-file';
      const doc = await this._createDocumentWithFallback({
        length: file.size,
        range: transport,
        rangeChunkSize: RANGE_CHUNK_SIZE,
        disableAutoFetch: true,
        disableStream: true,
        isEvalSupported: false,
        cMapPacked: true
      });
      this.doc = doc;
      this.numPages = doc.numPages;
      await this._primeDimensions();
      return { numPages: this.numPages, mode: this.sourceMode, size: this.fileSize };
    } catch (err) {
      // Safe fallback only for moderately sized files (<40MB)
      if (file.size <= 40 * 1024 * 1024) {
        const buf = await file.arrayBuffer();
        const doc = await this._createDocumentWithFallback({ data: buf, isEvalSupported: false });
        this.sourceMode = 'memory';
        this.doc = doc;
        this.numPages = doc.numPages;
        await this._primeDimensions();
        return { numPages: this.numPages, mode: this.sourceMode, size: this.fileSize };
      }
      throw err;
    } finally {
      this.cb.onLoading?.(false);
    }
  }

  async _primeDimensions() {
    if (!this.doc) return;
    try {
      const p1 = await this.doc.getPage(1);
      const vp = p1.getViewport({ scale: 1 });
      this.baseWidth = vp.width || 612;
      this.baseHeight = vp.height || 792;
      this.pageAspect = this.baseWidth / this.baseHeight;
    } catch {
      this.pageAspect = 0.72;
    }
  }

  async getOutline() {
    if (!this.doc) return [];
    try {
      const outline = await this.doc.getOutline();
      if (!outline || !outline.length) return [];
      const flat = [];
      const walk = async (items, level) => {
        for (const item of items) {
          if (flat.length >= 250) break;
          let page = null;
          try {
            let dest = item.dest;
            if (typeof dest === 'string') dest = await this.doc.getDestination(dest);
            if (Array.isArray(dest) && dest[0]) {
              const idx = await this.doc.getPageIndex(dest[0]);
              page = idx + 1;
            }
          } catch {}
          flat.push({ title: item.title || 'Section', page, level });
          if (item.items && item.items.length) {
            await walk(item.items, Math.min(level + 1, 3));
          }
        }
      };
      await walk(outline, 0);
      return flat;
    } catch {
      return [];
    }
  }

  computeTargetWidth(pageWidth = this.baseWidth, pageHeight = this.baseHeight) {
    if (!this.viewportEl) return Math.min(760, pageWidth);
    const vpW = Math.max(260, (this.viewportEl.clientWidth || 760) - 48);
    const vpH = Math.max(360, (this.viewportEl.clientHeight || 680) - 56);
    if (this.mode === 'spread' && vpW >= 920) {
      const spreadW = (vpW - 20) / 2;
      return Math.floor(Math.min(spreadW, vpH * (pageWidth / pageHeight)) * this.zoom);
    }
    if (this.fitMode === 'page') {
      const byH = vpH * (pageWidth / pageHeight);
      return Math.floor(Math.min(vpW, byH) * this.zoom);
    }
    return Math.floor(Math.min(820, vpW) * this.zoom);
  }

  mount(hostEl, viewportEl, options = {}) {
    this.hostEl = hostEl;
    this.viewportEl = viewportEl;
    if (options.mode) this.mode = options.mode;
    if (options.zoom) this.zoom = options.zoom;
    if (options.fitMode) this.fitMode = options.fitMode;
  }

  async renderView(pageNum = this.currentPage) {
    if (!this.doc || !this.hostEl) return;
    const clamped = Math.max(1, Math.min(this.numPages, Math.round(pageNum) || 1));
    this.currentPage = clamped;
    this.renderGen++;
    const gen = this.renderGen;
    this._cancelAllRenders();
    this._disconnectObservers();
    this._clearAllSlots();

    const isWideSpread = this.mode === 'spread' && (this.viewportEl?.clientWidth || 0) >= 920;
    this.hostEl.classList.toggle('is-spread', isWideSpread);

    if (this.mode === 'scroll') {
      this._buildVirtualScroll(clamped, gen);
      return;
    }

    const pagesToShow = [];
    if (isWideSpread) {
      if (clamped === 1) {
        pagesToShow.push(1);
      } else {
        const left = clamped % 2 === 0 ? clamped : clamped - 1;
        pagesToShow.push(left);
        if (left + 1 <= this.numPages) pagesToShow.push(left + 1);
      }
    } else {
      pagesToShow.push(clamped);
    }

    const estW = this.computeTargetWidth();
    const estH = Math.round(estW / this.pageAspect);
    for (const p of pagesToShow) {
      const slot = this._createSlot(p, estW, estH);
      this.hostEl.appendChild(slot);
      this.renderedSlots.set(p, { slot, rendered: false, lastUsed: Date.now() });
    }

    if (this.viewportEl) this.viewportEl.scrollTop = 0;

    for (const p of pagesToShow) {
      if (gen !== this.renderGen) return;
      await this._renderPageIntoSlot(p, gen);
    }

    // Quietly prefetch neighbor text for fast instant search & tap
    if (gen === this.renderGen) {
      const lastP = pagesToShow[pagesToShow.length - 1];
      this._prefetchNeighbors([clamped - 1, lastP + 1], gen);
    }
  }

  _buildVirtualScroll(startPage, gen) {
    const estW = this.computeTargetWidth();
    const estH = Math.round(estW / this.pageAspect);

    const frag = document.createDocumentFragment();
    for (let p = 1; p <= this.numPages; p++) {
      const slot = this._createSlot(p, estW, estH);
      frag.appendChild(slot);
      this.renderedSlots.set(p, { slot, rendered: false, lastUsed: 0 });
    }
    this.hostEl.appendChild(frag);

    // Jump straight to target page placeholder
    const target = this.renderedSlots.get(startPage)?.slot;
    if (target && this.viewportEl) {
      target.scrollIntoView({ behavior: 'auto', block: 'start' });
    }

    // Observe slots near viewport for lazy rendering + recycling
    this.scrollObserver = new IntersectionObserver(
      (entries) => {
        if (gen !== this.renderGen) return;
        for (const entry of entries) {
          const p = parseInt(entry.target.dataset.page, 10);
          if (!p) continue;
          if (entry.isIntersecting) {
            const rec = this.renderedSlots.get(p);
            if (rec) rec.lastUsed = Date.now();
            if (entry.target.dataset.rendered !== '1') {
              this._renderPageIntoSlot(p, gen);
            }
          }
        }
        this._evictDistantCanvases();
      },
      { root: this.viewportEl, rootMargin: '600px 0px', threshold: 0.01 }
    );

    // Track active current page on scroll
    this.visibleTracker = new IntersectionObserver(
      (entries) => {
        if (gen !== this.renderGen) return;
        let best = null;
        for (const entry of entries) {
          if (entry.isIntersecting && (!best || entry.intersectionRatio > best.intersectionRatio)) {
            best = entry;
          }
        }
        if (best) {
          const p = parseInt(best.target.dataset.page, 10);
          if (p && p !== this.currentPage) {
            this.currentPage = p;
            this.cb.onPageChange?.(p, this.numPages);
          }
        }
      },
      { root: this.viewportEl, threshold: [0.35, 0.65] }
    );

    for (const { slot } of this.renderedSlots.values()) {
      this.scrollObserver.observe(slot);
      this.visibleTracker.observe(slot);
    }
  }

  _evictDistantCanvases() {
    const active = [];
    for (const [p, rec] of this.renderedSlots.entries()) {
      if (rec.slot.dataset.rendered === '1' && Math.abs(p - this.currentPage) > 3) {
        active.push({ p, rec });
      }
    }
    const totalRendered = [...this.renderedSlots.values()].filter((r) => r.slot.dataset.rendered === '1').length;
    if (totalRendered <= MAX_ACTIVE_SCROLL_CANVASES) return;
    active.sort((a, b) => Math.abs(b.p - this.currentPage) - Math.abs(a.p - this.currentPage));
    let remaining = totalRendered;
    for (const item of active) {
      if (remaining <= MAX_ACTIVE_SCROLL_CANVASES) break;
      const task = this.activeRenderTasks.get(item.p);
      if (task) {
        try { task.cancel(); } catch {}
        this.activeRenderTasks.delete(item.p);
      }
      this._releaseSlotCanvas(item.rec.slot);
      item.rec.rendered = false;
      remaining--;
    }
  }

  _createSlot(pageNum, width, height) {
    const slot = document.createElement('div');
    slot.className = 'pdf-page-slot';
    slot.dataset.page = String(pageNum);
    slot.dataset.rendered = '0';
    slot.style.width = `${width}px`;
    slot.style.height = `${height}px`;
    slot.innerHTML = `
      <div class="pdf-page-skeleton"><span>Loading page ${pageNum}…</span></div>
      <div class="pdf-page-badge">${pageNum} / ${this.numPages}</div>
    `;
    return slot;
  }

  async _renderPageIntoSlot(pageNum, gen) {
    if (!this.doc || gen !== this.renderGen) return;
    const rec = this.renderedSlots.get(pageNum);
    if (!rec) return;
    const slot = rec.slot;

    // Cancel any existing task for this same page
    if (this.activeRenderTasks.has(pageNum)) {
      try { this.activeRenderTasks.get(pageNum).cancel(); } catch {}
      this.activeRenderTasks.delete(pageNum);
    }

    try {
      const page = await this.doc.getPage(pageNum);
      if (gen !== this.renderGen) return;

      const baseVp = page.getViewport({ scale: 1 });
      const targetW = this.computeTargetWidth(baseVp.width, baseVp.height);
      const scale = targetW / baseVp.width;
      const viewport = page.getViewport({ scale });

      const cssW = Math.floor(viewport.width);
      const cssH = Math.floor(viewport.height);
      slot.style.width = `${cssW}px`;
      slot.style.height = `${cssH}px`;

      // Cap HiDPI pixels to keep huge pages crash-proof on mobile & desktop
      let dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (cssW * cssH * dpr * dpr > MAX_CANVAS_PIXELS) {
        dpr = Math.max(0.75, Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, cssW * cssH)));
      }

      const oldCanvas = slot.querySelector('canvas');
      if (oldCanvas) {
        oldCanvas.width = 0;
        oldCanvas.height = 0;
        oldCanvas.remove();
      }
      const oldLayer = slot.querySelector('.pdf-text-layer');
      if (oldLayer) oldLayer.remove();

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(cssW * dpr));
      canvas.height = Math.max(1, Math.floor(cssH * dpr));
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      slot.insertBefore(canvas, slot.firstChild);

      const renderTask = page.render({ canvasContext: ctx, viewport });
      this.activeRenderTasks.set(pageNum, renderTask);
      await renderTask.promise;
      this.activeRenderTasks.delete(pageNum);

      if (gen !== this.renderGen) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }

      const sk = slot.querySelector('.pdf-page-skeleton');
      if (sk) sk.classList.add('hidden');
      slot.dataset.rendered = '1';
      rec.rendered = true;
      rec.lastUsed = Date.now();

      // Build crisp proportional word-tap & search-highlight layer
      await this._buildTextLayer(page, pageNum, viewport, scale, slot, gen);
    } catch (err) {
      this.activeRenderTasks.delete(pageNum);
      if (err?.name === 'RenderingCancelledException') return;
      const sk = slot.querySelector('.pdf-page-skeleton');
      if (sk) {
        sk.innerHTML = `<span>Could not render page ${pageNum}. Try refreshing this page.</span>`;
      }
    }
  }

  async _getPageTextItems(page, pageNum) {
    if (this.itemsCache.has(pageNum)) {
      return this.itemsCache.get(pageNum);
    }
    const content = await page.getTextContent();
    const items = content.items || [];
    // Bound cache size for huge 1,500+ page books
    if (this.itemsCache.size > 80) {
      const oldestKey = this.itemsCache.keys().next().value;
      this.itemsCache.delete(oldestKey);
    }
    this.itemsCache.set(pageNum, items);
    if (!this.textCache.has(pageNum)) {
      this.textCache.set(pageNum, items.map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim());
    }
    return items;
  }

  async _buildTextLayer(page, pageNum, viewport, scale, slot, gen) {
    const lib = this.getLib();
    const items = await this._getPageTextItems(page, pageNum);
    if (gen !== this.renderGen) return;

    const layer = document.createElement('div');
    layer.className = 'pdf-text-layer';
    layer.dataset.page = String(pageNum);
    const frag = document.createDocumentFragment();

    items.forEach((item) => {
      if (!item || !item.str || !item.str.trim()) return;
      const tx = lib.Util.transform(viewport.transform, item.transform);
      const fontH = Math.max(8, Math.hypot(tx[2], tx[3]) || item.height * scale || 11);
      const angle = Math.atan2(tx[1], tx[0]);
      const baseX = tx[4];
      const baseY = tx[5] - fontH * 0.9;
      const totalW = Math.max(fontH * 0.4, (item.width || 0) * scale || item.str.length * fontH * 0.48);

      // Proportional width measurement via offscreen canvas for pixel-accurate word hits
      if (measureCtx) {
        measureCtx.font = `${fontH}px Georgia, serif`;
      }
      const tokens = item.str.split(/(\s+)/);
      const measured = tokens.map((tok) => (measureCtx ? Math.max(0.5, measureCtx.measureText(tok).width) : tok.length));
      const sumM = measured.reduce((a, b) => a + b, 0) || 1;
      const ratio = totalW / sumM;
      let cursor = 0;

      tokens.forEach((tok, idx) => {
        const w = Math.max(2, measured[idx] * ratio);
        const clean = tok.replace(/[^a-zA-Z0-9'-]/g, '');
        if (!/^\s+$/.test(tok) && clean.length >= 2) {
          const span = document.createElement('span');
          span.className = 'pdf-word';
          span.dataset.word = clean;
          span.dataset.page = String(pageNum);
          span.textContent = tok;
          span.style.left = `${baseX + cursor * Math.cos(angle)}px`;
          span.style.top = `${baseY + cursor * Math.sin(angle)}px`;
          span.style.width = `${w}px`;
          span.style.height = `${fontH * 1.18}px`;
          span.style.fontSize = `${fontH}px`;
          if (Math.abs(angle) > 0.01) {
            span.style.transform = `rotate(${angle}rad)`;
          }
          frag.appendChild(span);
        }
        cursor += w;
      });
    });

    layer.appendChild(frag);
    slot.appendChild(layer);

    // Reapply search highlights if a search is active
    if (this.activeSearchQuery) {
      this._applySearchHighlightsToLayer(layer, pageNum);
    }
  }

  async _prefetchNeighbors(pages, gen) {
    for (const p of pages) {
      if (gen !== this.renderGen || p < 1 || p > this.numPages) continue;
      if (this.textCache.has(p)) continue;
      try {
        const page = await this.doc.getPage(p);
        if (gen !== this.renderGen) return;
        const tc = await page.getTextContent();
        this.textCache.set(p, (tc.items || []).map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim());
      } catch {}
    }
  }

  getPagePlainText(pageNum = this.currentPage) {
    return this.textCache.get(pageNum) || '';
  }

  async ensurePageText(pageNum) {
    if (!this.doc) return '';
    if (this.textCache.has(pageNum)) return this.textCache.get(pageNum);
    try {
      const page = await this.doc.getPage(pageNum);
      const tc = await page.getTextContent();
      const txt = (tc.items || []).map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
      this.textCache.set(pageNum, txt);
      return txt;
    } catch {
      return '';
    }
  }

  /* Jump smoothly to page in any view mode */
  async goToPage(pageNum) {
    if (!this.doc) return;
    const target = Math.max(1, Math.min(this.numPages, Math.round(pageNum) || 1));
    if (this.mode === 'scroll') {
      this.currentPage = target;
      const slot = this.renderedSlots.get(target)?.slot;
      if (slot) {
        slot.scrollIntoView({ behavior: 'auto', block: 'start' });
        this.cb.onPageChange?.(target, this.numPages);
      }
      return;
    }
    await this.renderView(target);
    this.cb.onPageChange?.(target, this.numPages);
  }

  /* Lazy sidebar thumbnails */
  requestThumbnail(pageNum, onReady) {
    if (this.thumbCache.has(pageNum)) {
      onReady(this.thumbCache.get(pageNum));
      return;
    }
    this.thumbQueue.add({ pageNum, onReady });
    this._drainThumbs();
  }

  async _drainThumbs() {
    if (this.thumbRunning || !this.doc) return;
    this.thumbRunning = true;
    const gen = this.renderGen;
    while (this.thumbQueue.size > 0 && this.doc && gen === this.renderGen) {
      const job = this.thumbQueue.values().next().value;
      this.thumbQueue.delete(job);
      if (this.thumbCache.has(job.pageNum)) {
        job.onReady(this.thumbCache.get(job.pageNum));
        continue;
      }
      try {
        const page = await this.doc.getPage(job.pageNum);
        const vp1 = page.getViewport({ scale: 1 });
        const scale = Math.min(0.24, 130 / vp1.width);
        const vp = page.getViewport({ scale });
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.floor(vp.width));
        c.height = Math.max(1, Math.floor(vp.height));
        const ctx = c.getContext('2d', { alpha: false });
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const url = c.toDataURL('image/jpeg', 0.65);
        c.width = 0;
        c.height = 0;
        // Keep thumb cache bounded
        if (this.thumbCache.size > 120) {
          this.thumbCache.delete(this.thumbCache.keys().next().value);
        }
        this.thumbCache.set(job.pageNum, url);
        job.onReady(url);
      } catch {}
      await new Promise((r) => setTimeout(r, 12));
    }
    this.thumbRunning = false;
  }

  /* Non-blocking progressive full-text search across 100s–1,000s of pages */
  cancelSearch() {
    this.searchAbortId++;
    this.activeSearchQuery = '';
    this.clearSearchHighlights();
  }

  clearSearchHighlights() {
    document.querySelectorAll('.pdf-word.is-search-match, .pdf-word.is-search-current').forEach((el) => {
      el.classList.remove('is-search-match', 'is-search-current');
    });
  }

  setActiveSearchMatch(query, pageNum, occurrence = 0) {
    this.activeSearchQuery = String(query || '').trim();
    this.activeSearchPage = pageNum;
    this.activeSearchOccurrence = occurrence;
    document.querySelectorAll('.pdf-text-layer').forEach((layer) => {
      this._applySearchHighlightsToLayer(layer, parseInt(layer.dataset.page, 10));
    });
  }

  _applySearchHighlightsToLayer(layer, pageNum) {
    layer.querySelectorAll('.is-search-match, .is-search-current').forEach((el) => {
      el.classList.remove('is-search-match', 'is-search-current');
    });
    const q = this.activeSearchQuery.toLowerCase();
    if (!q || q.length < 2) return;
    const words = [...layer.querySelectorAll('.pdf-word')];
    const qTokens = q.split(/\s+/).filter(Boolean);
    let matchCount = 0;

    if (qTokens.length === 1) {
      words.forEach((w) => {
        if ((w.dataset.word || '').toLowerCase().includes(qTokens[0]) || w.textContent.toLowerCase().includes(qTokens[0])) {
          w.classList.add('is-search-match');
          if (pageNum === this.activeSearchPage && matchCount === this.activeSearchOccurrence) {
            w.classList.add('is-search-current');
            if (this.mode !== 'scroll') {
              w.scrollIntoView({ behavior: 'smooth', block: 'center' });
            }
          }
          matchCount++;
        }
      });
    } else {
      // Multi-word phrase match across sequential spans
      for (let i = 0; i <= words.length - qTokens.length; i++) {
        let ok = true;
        for (let k = 0; k < qTokens.length; k++) {
          const wt = (words[i + k].dataset.word || '').toLowerCase();
          if (!wt.includes(qTokens[k])) {
            ok = false;
            break;
          }
        }
        if (ok) {
          for (let k = 0; k < qTokens.length; k++) {
            words[i + k].classList.add('is-search-match');
            if (pageNum === this.activeSearchPage && matchCount === this.activeSearchOccurrence) {
              words[i + k].classList.add('is-search-current');
            }
          }
          matchCount++;
        }
      }
    }
  }

  async searchBook(query, onUpdate) {
    if (!this.doc) return;
    const q = String(query || '').trim();
    const abortId = ++this.searchAbortId;
    this.activeSearchQuery = q;

    if (!q || q.length < 2) {
      this.clearSearchHighlights();
      onUpdate({ done: true, indexed: 0, total: this.numPages, matches: [] });
      return;
    }

    const rx = new RegExp(escapeRegex(q), 'gi');
    const matches = [];
    const total = this.numPages;

    for (let p = 1; p <= total; p++) {
      if (abortId !== this.searchAbortId || !this.doc) return;
      const txt = await this.ensurePageText(p);
      if (abortId !== this.searchAbortId) return;

      rx.lastIndex = 0;
      let m;
      let occ = 0;
      while ((m = rx.exec(txt)) !== null) {
        const start = Math.max(0, m.index - 42);
        const end = Math.min(txt.length, m.index + m[0].length + 52);
        const rawSnip = `${start > 0 ? '…' : ''}${txt.slice(start, end)}${end < txt.length ? '…' : ''}`;
        const snipRx = new RegExp(`(${escapeRegex(q)})`, 'gi');
        const snippetHtml = escapeHtml(rawSnip).replace(snipRx, '<mark>$1</mark>');
        matches.push({ page: p, occurrence: occ, snippetHtml, matchText: m[0] });
        occ++;
        if (matches.length >= 250) break;
      }

      if (p % 4 === 0 || p === total || matches.length >= 250) {
        onUpdate({ done: p === total || matches.length >= 250, indexed: p, total, matches: matches.slice() });
        // Yield cooperatively so scrolling/tapping stays silky smooth
        await new Promise((r) => setTimeout(r, 0));
      }
      if (matches.length >= 250) break;
    }

    // Highlight matches on currently visible page(s)
    if (abortId === this.searchAbortId && matches.length) {
      this.setActiveSearchMatch(q, matches[0].page, matches[0].occurrence);
    }
  }
}
