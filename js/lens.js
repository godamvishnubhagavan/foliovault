/* =========================================================================
   FOLIOVAULT CIRCLE SEARCH LENS
   Smooth freehand lasso with ray-casting point-in-polygon hit detection,
   reading-order line reconstruction, key-word extraction & summary engine.
   ========================================================================= */

const STOP_WORDS = new Set([
  'the','and','for','that','this','with','from','have','were','been','they','their','there','when',
  'what','where','which','would','could','should','about','into','over','after','before','then',
  'than','just','only','also','very','some','more','most','such','like','said','will','your',
  'upon','here','them','does','did','was','are','but','not','you','his','her','she','him','had',
  'has','all','one','two','out','now','who','how','why','our','its','too','may','can','down'
]);

function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function extractKeywords(text, max = 10) {
  const words = String(text || '').match(/[A-Za-z][A-Za-z'-]{3,}/g) || [];
  const freq = new Map();
  words.forEach((raw) => {
    const w = raw.toLowerCase();
    if (STOP_WORDS.has(w) || w.length < 4) return;
    freq.set(w, (freq.get(w) || 0) + 1);
  });
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, max)
    .map(([w]) => w);
}

export function extractEntities(text) {
  const matches = String(text || '').match(/\b[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?\b/g) || [];
  const ignore = new Set([
    'The','When','After','Before','Outside','Inside','There','Walking','Facing','Behind',
    'However','Suddenly','Chapter','Page','Part','From','With','Into','While','Since','Until',
    'About','Above','Below','Under','Between','Through','Because','Although','Though','These',
    'Those','Without','Within','Against','Around','Across','Along','Among','Every','Other',
    'Another','Again','Never','Always','Being','Having','Could','Would','Should','Might','Shall',
    'Must','Then','They','Their','Were','Have','Some','Many','Most','Such','Only','Very','Even',
    'Just','Like','Also','Still','Here','This','That','What','Where','Which'
  ]);
  const seen = new Set();
  const out = [];
  for (const m of matches) {
    const first = m.split(/\s+/)[0];
    if (ignore.has(m) || ignore.has(first) || STOP_WORDS.has(m.toLowerCase()) || seen.has(m)) continue;
    seen.add(m);
    out.push(m);
    if (out.length >= 6) break;
  }
  return out;
}

export function summarizeSelection(text, mode = 'summary') {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return { title: 'No Text', html: '<p>Circle any words or passage on the page to inspect them.</p>', entities: [], sentenceCount: 0 };
  const wordCount = raw.split(/\s+/).filter(Boolean).length;
  const sentences = raw.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter((s) => s.length > 14);
  if (!sentences.length) sentences.push(raw);

  const scored = sentences.map((s, idx) => {
    let score = (idx === 0 ? 2.4 : 0) + (idx === sentences.length - 1 ? 1.2 : 0);
    const caps = s.match(/\b[A-Z][a-z]{2,}\b/g);
    if (caps) score += Math.min(3.5, caps.length * 0.7);
    if (/\b(because|therefore|however|secret|discovered|mystery|proved|reveal|escape|answer|result|found)\b/i.test(s)) {
      score += 2;
    }
    return { text: s, idx, score };
  });

  const maxPts = Math.min(4, sentences.length);
  const top = scored.slice().sort((a, b) => b.score - a.score).slice(0, maxPts).sort((a, b) => a.idx - b.idx);
  const entities = extractEntities(raw);

  if (mode === 'keys') {
    const items = top.map((item) => `<li style="margin-bottom:6px;">${escapeHtml(item.text)}</li>`).join('');
    return {
      meta: `${wordCount} words · Key takeaways`,
      entities,
      sentenceCount: sentences.length,
      html: `<ul style="margin:0; padding-left:18px;">${items}</ul>${entities.length ? `<div style="margin-top:10px; font-family:var(--font-mono); font-size:10.5px; color:var(--r-muted);">NAMES &amp; PLACES: ${escapeHtml(entities.join(' · '))}</div>` : ''}`
    };
  }

  return {
    meta: `${wordCount} words · ~${Math.max(1, Math.round(wordCount / 220))} min read`,
    entities,
    sentenceCount: sentences.length,
    html: `<p style="margin:0;">${escapeHtml(top.map((t) => t.text).join(' '))}</p>`
  };
}

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function launchCircleLens({ overlay, canvas, wordSelector, onComplete, onCancel }) {
  if (!overlay || !canvas) return;
  overlay.classList.remove('hidden');

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  canvas.style.width = `${window.innerWidth}px`;
  canvas.style.height = `${window.innerHeight}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

  let pts = [];
  let drawing = false;
  let active = true;

  const drawPath = () => {
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    if (pts.length < 2) return;

    // Soft interior tint closing the loop preview
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) / 2;
      const my = (pts[i].y + pts[i + 1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
    }
    ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(201, 136, 98, 0.14)';
    ctx.fill();
    ctx.restore();

    // Glowing smooth freehand ink stroke
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length - 1; i++) {
      const mx = (pts[i].x + pts[i + 1].x) / 2;
      const my = (pts[i].y + pts[i + 1].y) / 2;
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, mx, my);
    }
    ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y);
    ctx.strokeStyle = '#d9a45b';
    ctx.lineWidth = 3.5;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = 'rgba(140, 38, 53, 0.75)';
    ctx.shadowBlur = 12;
    ctx.stroke();
    ctx.restore();
  };

  const cleanup = () => {
    active = false;
    canvas.removeEventListener('pointerdown', onDown);
    canvas.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('keydown', onKey);
    overlay.classList.add('hidden');
  };

  const onKey = (e) => {
    if (e.key === 'Escape') {
      cleanup();
      if (onCancel) onCancel();
    }
  };

  const onDown = (e) => {
    if (!active) return;
    drawing = true;
    pts = [{ x: e.clientX, y: e.clientY }];
    drawPath();
  };

  const onMove = (e) => {
    if (!drawing || !active) return;
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(e.clientX - prev.x, e.clientY - prev.y) >= 3) {
      pts.push({ x: e.clientX, y: e.clientY });
      drawPath();
    }
  };

  const onUp = () => {
    if (!drawing || !active) return;
    drawing = false;
    const capturedPts = pts.slice();
    cleanup();
    if (capturedPts.length < 3) {
      if (onCancel) onCancel();
      return;
    }

    // Bounding box
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    capturedPts.forEach((p) => {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    });

    const wordEls = [...document.querySelectorAll(wordSelector)];
    const polyHits = [];
    const bboxHits = [];

    wordEls.forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return;
      // Ignore words completely outside viewport
      if (r.bottom < 0 || r.top > window.innerHeight) return;
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const insideBbox = !(r.right < minX - 6 || r.left > maxX + 6 || r.bottom < minY - 6 || r.top > maxY + 6);
      if (!insideBbox) return;
      bboxHits.push({ el, r, word: el.dataset.word || el.textContent.trim(), raw: el.textContent.trim() });
      if (pointInPolygon(cx, cy, capturedPts)) {
        polyHits.push({ el, r, word: el.dataset.word || el.textContent.trim(), raw: el.textContent.trim() });
      }
    });

    const hits = polyHits.length > 0 ? polyHits : bboxHits;

    // Sort in natural reading order (lines grouped by Y proximity, then left-to-right X)
    hits.sort((a, b) => {
      const lineTol = Math.max(8, Math.min(a.r.height, b.r.height) * 0.65);
      if (Math.abs(a.r.top - b.r.top) > lineTol) return a.r.top - b.r.top;
      return a.r.left - b.r.left;
    });

    onComplete({
      hits,
      text: hits.map((h) => h.raw).join(' ').replace(/\s+/g, ' ').trim(),
      boxWidth: maxX - minX,
      boxHeight: maxY - minY
    });
  };

  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('keydown', onKey);

  return () => {
    cleanup();
  };
}
