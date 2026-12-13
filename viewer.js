// Thesis viewer (PDF.js): pages rendered as they come into view, selectable text, search, internal links,
// chapter drawer from the PDF bookmarks, zoom (buttons, Ctrl+wheel, pinch), resume reading, share, full screen,
// and a multi-connection download (parallel HTTP range requests, retries, live speed). Motion follows the
// DynArch app (Carbon motion tokens in style.css).
import * as pdfjsLib from "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";

const CDN = "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/";
pdfjsLib.GlobalWorkerOptions.workerSrc = CDN + "build/pdf.worker.min.mjs";

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const pagesEl = $("pages"), pageInput = $("page");
const PDF_URL = "DynArch-thesis.pdf";
const MAX_PIXELS = 4.5e6;                 // per canvas, so phones keep memory
const STORE = "dynarch-thesis:page";
let pdf, pdfSize = 0, zoom = 1, current = 1;
const slots = [];                         // { n, el, size, canvas, text, rendered, busy, linked }

const viewerEl = $("viewer");
const fitWidth = () => {                  // the reading area's content width (it already excludes the scrollbar)
  const cs = getComputedStyle(viewerEl);
  return Math.min(viewerEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight), 920);
};
const stickyBottom = () => document.querySelector(".sticky").getBoundingClientRect().bottom;
const replay = (el, cls) => { el.classList.remove(cls); void el.offsetWidth; el.classList.add(cls); };

// ------------------------------------------------------------------ cache between visits
// Per published version (the ?v= the workflow stamps on viewer.js), the browser's Cache Storage keeps the PDF's
// 64 KB pieces as they are read and a picture of every page drawn. A return visit opens without downloading those
// pieces again and shows the pages already seen at once, without drawing them. Older versions are deleted.
const VERSION = new URL(import.meta.url).searchParams.get("v") || "dev";
const PDF_URL_V = VERSION === "dev" ? PDF_URL : PDF_URL + "?v=" + VERSION;
const CHUNK = 65536;
const LEN_KEY = "dynarch-thesis:len:" + VERSION;
const META_KEY = "dynarch-thesis:meta:" + VERSION;      // page count and page size of this version
let pdfReady;
let chunkCache = null, snapCache = null;
const snapKeys = new Set();
const chunkURL = (i) => new URL("__pdf/" + VERSION + "/" + i, location.href).href;
const snapURL = (name) => new URL("__pages/" + VERSION + "/" + name, location.href).href;

async function openCaches() {
  if (!("caches" in window) || !isSecureContext) return;
  try {
    for (const k of await caches.keys()) if (k.startsWith("dynarch-") && !k.endsWith("-" + VERSION)) caches.delete(k);
    for (const k of Object.keys(localStorage))
      if (/^dynarch-thesis:(len|meta):/.test(k) && !k.endsWith(":" + VERSION)) localStorage.removeItem(k);
    [chunkCache, snapCache] = await Promise.all([caches.open("dynarch-pdf-" + VERSION), caches.open("dynarch-pages-" + VERSION)]);
    for (const r of await snapCache.keys()) snapKeys.add(r.url.split("/").pop());
  } catch { chunkCache = snapCache = null; }
}

async function readChunks(i0, i1) {       // pieces i0..i1: cached ones from Cache Storage, missing runs in one request each
  const out = Array.from({ length: i1 - i0 + 1 });   // (not new Array(n): map() skips its empty slots)
  if (chunkCache) await Promise.all(out.map(async (_, k) => {
    const r = await chunkCache.match(chunkURL(i0 + k)).catch(() => null);
    if (r) out[k] = new Uint8Array(await r.arrayBuffer());
  }));
  for (let k = 0; k < out.length;) {
    if (out[k]) { k++; continue; }
    let e = k; while (e + 1 < out.length && !out[e + 1]) e++;
    const start = (i0 + k) * CHUNK, end = Math.min(pdfSize, (i0 + e + 1) * CHUNK) - 1;
    const res = await fetch(PDF_URL_V, { headers: { Range: `bytes=${start}-${end}` } });
    if (res.status !== 206) throw new Error("range request: HTTP " + res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    for (let j = k; j <= e; j++) {
      out[j] = buf.subarray((j - k) * CHUNK, (j - k + 1) * CHUNK);
      chunkCache?.put(chunkURL(i0 + j), new Response(out[j].slice())).catch(() => {});
    }
    k = e + 1;
  }
  return out;
}

class CachedRange extends pdfjsLib.PDFDataRangeTransport {   // PDF.js asks for byte ranges; we answer from the cache first
  requestDataRange(begin, end, tries = 0) {
    const i0 = Math.floor(begin / CHUNK), i1 = Math.floor((end - 1) / CHUNK);
    readChunks(i0, i1).then((parts) => {
      const all = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
      let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
      this.onDataRange(begin, all.subarray(begin - i0 * CHUNK, end - i0 * CHUNK));
    }).catch((e) => {
      console.warn(e);
      if (tries < 5) setTimeout(() => this.requestDataRange(begin, end, tries + 1), 800 * (tries + 1));
    });
  }
}

async function allCachedPdf() {           // the whole file, if every piece is already cached (instant download)
  if (!chunkCache || !pdfSize) return null;
  const n = Math.ceil(pdfSize / CHUNK);
  const rs = await Promise.all(Array.from({ length: n }, (_, i) => chunkCache.match(chunkURL(i)).catch(() => null)));
  if (rs.some((r) => !r)) return null;
  const blob = new Blob(await Promise.all(rs.map((r) => r.arrayBuffer())), { type: "application/pdf" });
  return blob.size === pdfSize ? blob : null;
}

// page pictures: keyed by page and pixel width, so a different screen or zoom simply draws the page
const pixelScale = (s) => {
  let scale = s.el.clientWidth / s.size.w * Math.min(devicePixelRatio || 1, 2.5);
  const px = s.size.w * s.size.h * scale * scale;
  if (px > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / px);
  return scale;
};
const snapName = (n, w) => `${n}-${w}.img`;
function saveSnap(s, canvas) {
  if (!snapCache || zoom !== 1) return;
  const name = snapName(s.n, canvas.width);
  if (snapKeys.has(name)) return;
  snapKeys.add(name);
  (window.requestIdleCallback || setTimeout)(() => {
    if (!canvas.width) { snapKeys.delete(name); return; }         // dropped meanwhile
    canvas.toBlob((b) => {
      if (b) snapCache.put(snapURL(name), new Response(b, { headers: { "Content-Type": b.type } })).catch(() => snapKeys.delete(name));
      else snapKeys.delete(name);
    }, "image/webp", 0.85);
  }, { timeout: 2000 });
}
async function loadSnap(s) {
  if (!snapCache || zoom !== 1) return null;
  const name = snapName(s.n, Math.floor(s.size.w * pixelScale(s)));
  if (!snapKeys.has(name)) return null;
  const r = await snapCache.match(snapURL(name)).catch(() => null);
  if (!r) return null;
  const img = new Image();
  img.className = "snap"; img.alt = ""; img.decoding = "async";
  img.src = URL.createObjectURL(await r.blob());
  try { await img.decode(); } catch { URL.revokeObjectURL(img.src); return null; }
  return img;
}

// ------------------------------------------------------------------ layout and rendering
// Page geometry is measured once per layout (tops[]), so scrolling never measures the 118 pages. Drawing is
// scheduled: only pages around the screen, nearest first, at most RENDER_JOBS at a time; pages far away are
// dropped (canvas memory freed) and a page scrolled past before it finished drawing is cancelled.
const RENDER_JOBS = 2;
let tops = [], heights = [], running = 0, stickyH = 98;   // stickyH: header + toolbar (+ search)

function layout() {
  const size = () => {
    const w = Math.round(fitWidth() * zoom);
    for (const s of slots) {
      s.el.style.width = w + "px"; s.el.style.height = Math.round(w * s.size.h / s.size.w) + "px";
      s.el.style.setProperty("--scale-factor", w / s.size.w);
      s.rendered = false;                 // sharper re-render when it is next in view
    }
    return w;
  };
  // sizing the pages can make the page scroll, and the scrollbar then takes room: measure again once
  if (size() !== Math.round(fitWidth() * zoom)) size();
  measure();
  $("zoom-val").textContent = Math.round(zoom * 100) + "%";
  $("zoom-out").disabled = zoom <= 0.5; $("zoom-in").disabled = zoom >= 3;
  schedule();
}

function measure() {                      // one layout read for all pages
  stickyH = stickyBottom();
  tops = slots.map((s) => s.el.getBoundingClientRect().top + scrollY);
  heights = slots.map((s) => s.el.offsetHeight);
}

function pageAt(y) {                      // last page whose top is at or above y (binary search)
  let lo = 0, hi = tops.length - 1, n = 0;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (tops[m] <= y) { n = m; lo = m + 1; } else hi = m - 1; }
  return n;                               // 0-based
}

function inWindow(i, before, after) {     // page i overlaps [screen - before, screen + after] (in screens)
  const top = tops[i], bottom = top + heights[i];
  return bottom > scrollY - innerHeight * before && top < scrollY + innerHeight * (1 + after);
}
const near = (s) => tops.length && inWindow(s.n - 1, 1, 1.5);

function schedule() {
  if (!tops.length) return;
  // drop pages well outside the window (hysteresis: drawn pages are kept a little longer than they are wanted)
  for (const s of slots) if ((s.canvas || s.busy) && !inWindow(s.n - 1, 2.5, 3)) unrender(s);
  if (running >= RENDER_JOBS) return;
  const mid = pageAt(scrollY + innerHeight / 2);
  const want = [];
  for (let d = 0; d < 6; d++) for (const i of d ? [mid + d, mid - d] : [mid]) {
    const s = slots[i];
    if (s && !s.rendered && !s.busy && near(s)) want.push(s);
  }
  for (const s of want.slice(0, RENDER_JOBS - running)) render(s);
}

async function render(s) {
  if (s.rendered || s.busy) return;
  s.busy = true; running++;
  if (!s.canvas) s.el.classList.add("loading");
  try {
    // seen before (this version, this screen): show its saved picture at once, no drawing
    const snap = await loadSnap(s);
    if (snap) {
      if (!near(s)) { URL.revokeObjectURL(snap.src); return; }
      show(s, snap);
    }
    const page = await (await pdfReady).getPage(s.n);
    if (!near(s)) return;                 // scrolled away while its data arrived
    const vp1 = page.getViewport({ scale: 1 });
    const cssScale = s.el.clientWidth / vp1.width;
    if (!snap) {
      let scale = cssScale * Math.min(devicePixelRatio || 1, 2.5);
      const px = vp1.width * vp1.height * scale * scale;
      if (px > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / px);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
      s.task = page.render({ canvasContext: canvas.getContext("2d", { alpha: false }), viewport: vp });
      await s.task.promise;
      s.task = null;
      if (!near(s)) { canvas.width = canvas.height = 0; return; }
      show(s, canvas);
      saveSnap(s, canvas);
    }
    if (!s.linked) { s.linked = true; addLinks(s, page); }
    if (!s.text) {                        // selectable text: after the picture is up, when the browser is idle
      await new Promise((r) => (window.requestIdleCallback || setTimeout)(r, { timeout: 300 }));
      if (!s.canvas || s.text) return;
      const box = document.createElement("div"); box.className = "textLayer";
      const tl = new pdfjsLib.TextLayer({ textContentSource: page.streamTextContent(), container: box, viewport: page.getViewport({ scale: cssScale }) });
      await tl.render();
      if (!s.canvas) return;
      s.text = box; s.el.append(box); markHits(s);
    }
  } catch (e) {
    if (e?.name !== "RenderingCancelledException") console.error(e);
  } finally {
    s.busy = false; s.task = null; running--;
    if (!s.rendered) s.el.classList.remove("loading");
    schedule();                           // next page in line
  }
}

function show(s, el) {                    // put a drawn page (canvas) or a saved picture (img) on the page
  const old = s.canvas;
  s.canvas = el; s.el.prepend(el); s.rendered = true;
  if (old) { el.classList.add("shown"); drop(old); }                 // re-render (zoom): swap without a blink
  else requestAnimationFrame(() => el.classList.add("shown"));      // first paint: fade in
  s.el.classList.remove("loading"); s.el.classList.add("ready");
}
function drop(el) {
  if (el.tagName === "IMG") URL.revokeObjectURL(el.src); else el.width = el.height = 0;
  el.remove();
}

function unrender(s) {
  s.task?.cancel(); s.task = null;
  if (s.canvas) { drop(s.canvas); s.canvas = null; }
  s.text?.remove(); s.text = null; s.rendered = false; s.el.classList.remove("ready", "loading");
}

async function destToPage(dest) {
  const d = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
  if (!Array.isArray(d)) return null;
  return typeof d[0] === "object" ? (await pdf.getPageIndex(d[0])) + 1 : d[0] + 1;
}

async function addLinks(s, page) {
  const anns = await page.getAnnotations({ intent: "display" });
  const vp = page.getViewport({ scale: 1 });
  const box = document.createElement("div"); box.className = "links";
  for (const a of anns) {
    if (a.subtype !== "Link" || (!a.dest && !a.url)) continue;
    const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
    const link = document.createElement("a");
    Object.assign(link.style, {
      left: Math.min(x1, x2) / vp.width * 100 + "%", top: Math.min(y1, y2) / vp.height * 100 + "%",
      width: Math.abs(x2 - x1) / vp.width * 100 + "%", height: Math.abs(y2 - y1) / vp.height * 100 + "%",
    });
    if (a.url) { link.href = a.url; link.target = "_blank"; link.rel = "noopener"; link.title = a.url; }
    else {
      link.href = "#"; link.setAttribute("aria-label", "انتقال داخل المذكرة");
      link.addEventListener("click", async (e) => { e.preventDefault(); const n = await destToPage(a.dest); if (n) go(n); });
    }
    box.append(link);
  }
  if (box.children.length) s.el.append(box);
}

// ------------------------------------------------------------------ navigation
function trackPage() {
  if (!tops.length) return;
  const n = pageAt(scrollY + stickyH + (innerHeight - stickyH) * 0.3) + 1;
  if (n !== current) {
    current = n; pageInput.value = n;
    $("prev").disabled = n <= 1; $("next").disabled = n >= slots.length;
    history.replaceState(null, "", "#page=" + n);
    try { localStorage.setItem(STORE, n); } catch {}
    markToc();
  }
}

// near pages scroll smoothly; far jumps land instantly and the page flashes a blue ring, so the eye finds it
function go(n, { el } = {}) {
  n = Math.max(1, Math.min(slots.length, n | 0));
  const s = slots[n - 1]; if (!s) return;
  stickyH = stickyBottom();
  const top = el ? el.getBoundingClientRect().top + scrollY : tops[n - 1];
  const y = Math.max(0, top - stickyH - (el ? innerHeight * 0.3 : 8));
  const smooth = !el && !reduced && Math.abs(n - current) <= 2 && current > 0;
  scrollTo({ top: y, behavior: smooth ? "smooth" : "instant" });
  if (!smooth) {
    current = 0; trackPage(); schedule();
    if (!el && s.el.classList.contains("ready")) { replay(s.el, "ring"); s.el.addEventListener("animationend", () => s.el.classList.remove("ring"), { once: true }); }
  }
}

// reading progress line + page pill while scrolling
let pillTimer, booted = false, scrollQueued = false;
function onScroll() {
  scrollQueued = false;
  trackPage(); schedule();
  const max = document.documentElement.scrollHeight - innerHeight;
  $("readbar").style.transform = `scaleX(${max > 0 ? Math.min(1, scrollY / max) : 0})`;
  if (!booted) return;
  const pill = $("pill");
  pill.textContent = `${current} / ${slots.length}`;
  pill.classList.add("show");
  clearTimeout(pillTimer); pillTimer = setTimeout(() => pill.classList.remove("show"), 900);
}

// ------------------------------------------------------------------ chapter drawer (PDF bookmarks)
const tocItems = [];
async function buildToc() {
  const outline = await pdf.getOutline();
  if (!outline?.length) return;
  const list = (items, depth) => {
    const ol = document.createElement("ol");
    items.forEach((it, i) => {
      const li = document.createElement("li"), a = document.createElement("a");
      if (!depth) li.style.setProperty("--i", Math.min(i, 12));
      a.textContent = it.title; a.href = "#";
      destToPage(it.dest).then((n) => { if (n) { a.dataset.page = n; tocItems.push(a); tocItems.sort((x, y) => x.dataset.page - y.dataset.page); markToc(); } });
      a.addEventListener("click", (e) => { e.preventDefault(); if (a.dataset.page) go(+a.dataset.page); if (innerWidth < 1100) toggleToc(false); });
      li.append(a);
      if (depth < 1 && it.items?.length) li.append(list(it.items, depth + 1));
      ol.append(li);
    });
    return ol;
  };
  $("toc-list").replaceWith(Object.assign(list(outline, 0), { id: "toc-list" }));
  $("toc-btn").hidden = false;
}
let tocOn = null;
function markToc() {
  let on = null;
  for (const a of tocItems) if (+a.dataset.page <= current) on = a;
  if (on === tocOn) return;
  tocOn?.classList.remove("on"); on?.classList.add("on"); tocOn = on;
  placeIndicator();
}
function placeIndicator() {             // the selected chapter's background travels between items (as in the app's side nav)
  const ind = $("toc-ind"), body = ind.parentElement;
  if (!tocOn) { ind.classList.remove("on"); return; }
  const r = tocOn.getBoundingClientRect(), b = body.getBoundingClientRect();
  ind.style.top = r.top - b.top + body.scrollTop + "px"; ind.style.height = r.height + "px";
  ind.classList.add("on");
}
function toggleToc(open) {
  const t = $("toc"); open = open ?? !t.classList.contains("open");
  t.classList.toggle("open", open); $("scrim").classList.toggle("open", open); t.inert = !open;
  $("toc-btn").setAttribute("aria-expanded", String(open));
  if (open) {
    placeIndicator();
    const body = t.querySelector(".toc-body");
    if (tocOn) body.scrollTo({ top: parseFloat($("toc-ind").style.top) - body.clientHeight / 3, behavior: "instant" });
  }
}

// ------------------------------------------------------------------ search
// Arabic-aware: ignores diacritics and tatweel, treats أ إ آ ٱ as ا, ى as ي, ة as ه; case-insensitive.
const norm = (t) => t.normalize("NFKC").toLowerCase()
  .replace(/[ً-ٰٟـ‌-‏]/g, "").replace(/[أإآٱ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه")
  .replace(/\s+/g, " ");
let index = null, hits = [], hitAt = -1, query = "";

async function buildIndex() {
  if (index) return index;
  $("hits").textContent = "…";
  index = await Promise.all(slots.map(async (s) => {
    const tc = await (await (await pdfReady).getPage(s.n)).getTextContent();
    return norm(tc.items.map((i) => i.str).join(" "));
  }));
  return index;
}

async function search(q) {
  query = norm(q.trim());
  hits = []; hitAt = -1;
  if (query.length < 2) { showHits(); markAll(); return; }
  const idx = await buildIndex();
  if (norm(q.trim()) !== query) return;   // a newer query started meanwhile
  idx.forEach((text, i) => {
    for (let at = text.indexOf(query), k = 0; at !== -1; at = text.indexOf(query, at + query.length), k++) hits.push({ n: i + 1, k });
  });
  markAll();
  if (hits.length) { hitAt = Math.max(0, hits.findIndex((h) => h.n >= current)); showHit(); } else showHits();
}

function showHits() {
  const el = $("hits");
  const text = !query || query.length < 2 ? "" : hits.length ? `${hitAt + 1} / ${hits.length}` : "لا نتائج";
  el.classList.toggle("none", !!query && query.length >= 2 && !hits.length);
  if (text !== el.textContent) { el.textContent = text; if (text) replay(el, "bump"); }
  $("hit-prev").disabled = $("hit-next").disabled = hits.length < 2;
}

function step(d) {
  if (!hits.length) return;
  hitAt = (hitAt + d + hits.length) % hits.length; showHit();
}

async function showHit() {
  showHits();
  const h = hits[hitAt]; if (!h) return;
  go(h.n);
  const s = slots[h.n - 1];
  for (let i = 0; i < 40 && !s.text; i++) await sleep(50);
  markAll();
  const cur = s.text?.querySelector(".hit.current") || s.text?.querySelector(".hit");
  if (cur) go(h.n, { el: cur });
}

function markHits(s) {
  if (!s.text) return;
  const spans = [...s.text.querySelectorAll("span:not(.markedContent)")];
  spans.forEach((sp) => sp.classList.remove("hit", "current"));
  if (!query || query.length < 2) return;
  let found = spans.filter((sp) => norm(sp.textContent).includes(query));
  if (!found.length && index?.[s.n - 1]?.includes(query)) {          // the match crosses text runs: mark its rarest word
    const word = query.split(" ").sort((a, b) => b.length - a.length)[0];
    found = spans.filter((sp) => norm(sp.textContent).includes(word));
  }
  found.forEach((sp) => sp.classList.add("hit"));
  const h = hits[hitAt];
  if (h?.n === s.n) (found[h.k] || found[0])?.classList.add("current");
}
const markAll = () => slots.forEach(markHits);

function toggleSearch(open) {
  const wrap = $("search-wrap"); open = open ?? !wrap.classList.contains("open");
  wrap.classList.toggle("open", open); wrap.inert = !open;
  $("search-btn").setAttribute("aria-expanded", String(open));
  if (open) { $("q").focus({ preventScroll: true }); $("q").select(); } else { $("q").value = ""; search(""); }
  setTimeout(() => (stickyH = stickyBottom()), 300);    // the bar's height changed
}

// ------------------------------------------------------------------ zoom
// Zoom keeps the point under the cursor or between the fingers where it is (the screen centre for the buttons).
// A pinch is previewed with a cheap CSS scale around that point; the pages are re-laid out once it ends.
const clampZoom = (z) => Math.round(Math.max(0.5, Math.min(3, z)) * 100) / 100;
const centre = () => [innerWidth / 2, stickyH + (innerHeight - stickyH) / 2];
function setZoom(z, cx, cy) {
  const next = clampZoom(z);
  if (next === zoom) return;
  if (cx === undefined) [cx, cy] = centre();
  // remember which point of which page is under (cx, cy) ...
  const i = Math.min(slots.length - 1, pageAt(scrollY + cy)), r = slots[i].el.getBoundingClientRect();
  const rx = (cx - r.left) / r.width, ry = (cy - r.top) / r.height;
  zoom = next; layout();
  // ... and scroll so that the same point is back under it
  const n = slots[i].el.getBoundingClientRect();
  viewerEl.scrollBy({ left: n.left + rx * n.width - cx, behavior: "instant" });   // sideways: inside the reading area
  const m = slots[i].el.getBoundingClientRect();
  scrollBy({ top: m.top + ry * m.height - cy, behavior: "instant" });
  trackPage(); schedule(); replay($("zoom-fit"), "bump");
}
let gest = null, gestTimer;
function gesture(f, cx, cy, absolute) {     // live preview of a pinch (touchpad or touch screen)
  if (!gest) {
    const pr = pagesEl.getBoundingClientRect();
    gest = { f: 1, cx, cy };
    pagesEl.style.transformOrigin = `${cx - pr.left}px ${cy - pr.top}px`;
    pagesEl.style.willChange = "transform";
  }
  gest.f = Math.max(0.5 / zoom, Math.min(3 / zoom, absolute ? f : gest.f * f));
  pagesEl.style.transform = `scale(${gest.f})`;
}
function gestureEnd() {
  if (!gest) return;
  const g = gest; gest = null;
  pagesEl.style.transform = ""; pagesEl.style.transformOrigin = ""; pagesEl.style.willChange = "";
  if (Math.abs(g.f - 1) > 0.01) setZoom(zoom * g.f, g.cx, g.cy);
}
let pinch = null;
pagesEl.addEventListener("touchstart", (e) => {
  if (e.touches.length === 2) {
    const [a, b] = e.touches;
    pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), cx: (a.clientX + b.clientX) / 2, cy: (a.clientY + b.clientY) / 2 };
  }
}, { passive: true });
pagesEl.addEventListener("touchmove", (e) => {
  if (!pinch || e.touches.length !== 2) return;
  e.preventDefault();
  const [a, b] = e.touches;
  gesture(Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / pinch.d, pinch.cx, pinch.cy, true);
}, { passive: false });
pagesEl.addEventListener("touchend", () => { if (pinch) { pinch = null; gestureEnd(); } });
// touchpad pinch arrives as Ctrl+wheel (deltaY = -100 * ln(scale)); a mouse Ctrl+wheel notch is about 100: 10 % per notch
addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  const d = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
  gesture(Math.abs(d) >= 50 ? (d < 0 ? 1.1 : 1 / 1.1) : Math.exp(-d / 100), e.clientX, e.clientY);
  clearTimeout(gestTimer); gestTimer = setTimeout(gestureEnd, 150);
}, { passive: false });

// ------------------------------------------------------------------ toasts (Carbon toast, like the app)
const ICON = {
  info: '<svg viewBox="0 0 32 32"><path d="M16 2a14 14 0 1 0 14 14A14 14 0 0 0 16 2zm0 6a1.5 1.5 0 1 1-1.5 1.5A1.5 1.5 0 0 1 16 8zm4 16.13h-8v-2.25h2.88v-5.75H13v-2.25h4.13v8H20z"/></svg>',
  success: '<svg viewBox="0 0 32 32"><path d="M16 2a14 14 0 1 0 14 14A14 14 0 0 0 16 2zm-2 19.59-5-5L10.59 15 14 18.41 21.41 11l1.6 1.59z"/></svg>',
};
const CLOSE = '<svg viewBox="0 0 32 32"><path d="M24 9.4 22.6 8 16 14.6 9.4 8 8 9.4l6.6 6.6L8 22.6 9.4 24l6.6-6.6 6.6 6.6 1.4-1.4-6.6-6.6L24 9.4z"/></svg>';
function toast(text, { kind = "info", action, ms = action ? 10000 : 4000 } = {}) {
  const t = document.createElement("div");
  t.className = "toast " + kind; t.setAttribute("role", "status");
  t.innerHTML = ICON[kind] + '<span class="msg"></span>';            // static icon markup; the message is set as text below
  t.querySelector(".msg").textContent = text;
  if (action) {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "act", textContent: action.label });
    b.addEventListener("click", () => { leave(); action.run(); }); t.append(b);
  }
  const x = Object.assign(document.createElement("button"), { type: "button", className: "icon", innerHTML: CLOSE });
  x.setAttribute("aria-label", "إغلاق"); x.addEventListener("click", () => leave()); t.append(x);
  const timer = document.createElement("span"); timer.className = "timer"; timer.style.animationDuration = ms + "ms";
  timer.addEventListener("animationend", () => leave()); t.append(timer);
  $("toasts").append(t);
  function leave() {
    if (t.classList.contains("leaving")) return;
    t.classList.add("leaving"); t.addEventListener("animationend", () => t.remove(), { once: true });
    setTimeout(() => t.remove(), 300);
  }
  return leave;
}

// ------------------------------------------------------------------ share, full screen
$("share").addEventListener("click", async () => {
  const url = location.origin + location.pathname + "#page=" + current;
  if (navigator.share) {
    try { await navigator.share({ title: document.title, text: "مذكرة DynArch، صفحة " + current, url }); } catch {}
    return;
  }
  try { await navigator.clipboard.writeText(url); toast("تم نسخ رابط الصفحة " + current, { kind: "success" }); }
  catch { prompt("رابط هذه الصفحة:", url); }
});
if (document.fullscreenEnabled && matchMedia("(hover: hover) and (pointer: fine)").matches) {   // not on phones and tablets
  $("fullscreen").hidden = false;
  $("fullscreen").addEventListener("click", () => document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
}

// ------------------------------------------------------------------ fast download (multi-connection, like a download manager)
// The file is split into parts fetched in parallel with HTTP Range requests; a part that drops resumes from the
// byte where it stopped (up to 5 tries). The parts are joined in memory and saved. Without range support it
// falls back to one stream with progress; on any failure, to the browser's normal download.
const DL = { abort: null, closeTimer: 0 };
const fmtMB = (b) => (b / 1048576).toFixed(1) + " MB";
const fmtSec = (s) => s < 60 ? Math.max(1, Math.round(s)) + " ث" : Math.round(s / 60) + " د";

function dlPanel(open) {
  const p = $("dl"); p.classList.toggle("open", open); p.inert = !open;
  if (open) p.classList.remove("done");
}
function plainDownload(url, name) {
  const a = Object.assign(document.createElement("a"), { href: url, download: name, rel: "noopener" });
  a.dataset.plain = "1"; document.body.append(a); a.click(); a.remove();
}

async function fastDownload(url, name) {
  clearTimeout(DL.closeTimer);
  const ctl = new AbortController(); DL.abort = ctl;
  dlPanel(true);
  // every piece already read in this viewer (or a past visit): the file is here, save it at once
  const local = await allCachedPdf().catch(() => null);
  if (local && !ctl.signal.aborted) {
    const href = URL.createObjectURL(local);
    plainDownload(href, name); setTimeout(() => URL.revokeObjectURL(href), 60000);
    const bar = document.createElement("i"), fill = document.createElement("b"); bar.append(fill); bar.classList.add("done");
    $("dl-segs").replaceChildren(bar); requestAnimationFrame(() => (fill.style.width = "100%"));
    $("dl").classList.add("done"); $("dl-pct").textContent = "100%"; $("dl-speed").textContent = ""; $("dl-eta").textContent = "";
    $("dl-sub").textContent = `اكتمل التنزيل: ${fmtMB(local.size)}`;
    DL.closeTimer = setTimeout(() => dlPanel(false), 3000);
    DL.abort = null; return;
  }
  $("dl-sub").textContent = "يجري التحضير…"; $("dl-pct").textContent = "0%"; $("dl-speed").textContent = ""; $("dl-eta").textContent = "";
  // probe: size and range support with a 1-byte request
  let size = pdfSize, ranges = false;
  try {
    const r = await fetch(url, { headers: { Range: "bytes=0-0" }, cache: "no-store", signal: ctl.signal });
    const m = (r.headers.get("content-range") || "").match(/\/(\d+)$/);
    if (r.status === 206 && m) { size = +m[1]; ranges = true; } else size = +r.headers.get("content-length") || size;
    r.body?.cancel();
  } catch (e) { if (ctl.signal.aborted) return; }
  const parts = ranges ? (size > 4 << 20 ? 6 : size > 1 << 20 ? 4 : 1) : 1;
  const per = Math.ceil(size / parts);
  const segs = $("dl-segs"), bar = document.createElement("i"), fill = document.createElement("b");
  bar.append(fill); segs.replaceChildren(bar);
  $("dl-sub").textContent = size ? fmtMB(size) : "";
  const got = new Array(parts).fill(0);
  const showProgress = () => { if (size) fill.style.width = (got.reduce((a, b) => a + b, 0) / size * 100).toFixed(1) + "%"; };
  const t0 = performance.now(); let lastT = t0, lastB = 0, speed = 0;
  const tick = setInterval(() => {
    const done = got.reduce((a, b) => a + b, 0), now = performance.now();
    const inst = (done - lastB) / ((now - lastT) / 1000); speed = speed ? speed * 0.6 + inst * 0.4 : inst; lastT = now; lastB = done;
    $("dl-pct").textContent = size ? Math.floor(done / size * 100) + "%" : fmtMB(done);
    $("dl-speed").textContent = speed > 0 ? (speed / 1048576).toFixed(2) + " MB/s" : "";
    $("dl-eta").textContent = size && speed > 0 ? "متبقٍ " + fmtSec((size - done) / speed) : "";
  }, 250);

  async function part(i) {
    const start = i * per, end = Math.min(size, (i + 1) * per) - 1, want = ranges ? end - start + 1 : 0;
    const chunks = [];
    for (let attempt = 0; ; attempt++) {
      try {
        const headers = ranges ? { Range: `bytes=${start + got[i]}-${end}` } : {};
        const res = await fetch(url, { headers, cache: "no-store", signal: ctl.signal });
        if (ranges ? res.status !== 206 : !res.ok) throw new Error("HTTP " + res.status);
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); got[i] += value.length; showProgress();
        }
        if (want && got[i] < want) throw new Error("short read");
        return chunks;
      } catch (e) {
        if (ctl.signal.aborted || attempt >= 4 || !ranges) throw e;
        await sleep(400 * (attempt + 1));                  // resume this part from the byte where it stopped
      }
    }
  }

  try {
    const all = await Promise.all(got.map((_, i) => part(i)));
    clearInterval(tick); fill.style.width = "100%"; bar.classList.add("done");
    const blob = new Blob(all.flat(), { type: "application/pdf" });
    if (size && blob.size !== size) throw new Error(`size ${blob.size} != ${size}`);
    const href = URL.createObjectURL(blob);
    plainDownload(href, name);
    setTimeout(() => URL.revokeObjectURL(href), 60000);
    const secs = (performance.now() - t0) / 1000;
    $("dl").classList.add("done");
    $("dl-pct").textContent = "100%"; $("dl-eta").textContent = "";
    $("dl-speed").textContent = (blob.size / 1048576 / Math.max(secs, 0.001)).toFixed(2) + " MB/s";
    $("dl-sub").textContent = `اكتمل التنزيل: ${fmtMB(blob.size)} في ${secs.toFixed(1)} ث`;
    DL.closeTimer = setTimeout(() => dlPanel(false), 3500);
  } catch (e) {
    clearInterval(tick);
    if (ctl.signal.aborted) return;
    console.warn("fast download failed, using the normal download", e);
    dlPanel(false);
    toast("بدأ التنزيل عبر المتصفح");
    plainDownload(url, name);
  } finally { if (DL.abort === ctl) DL.abort = null; }
}

$("download").addEventListener("click", (e) => {
  if (e.button || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;      // modified clicks: browser's own behaviour
  if (!window.ReadableStream || !window.AbortController) return;                  // very old browsers: normal link
  e.preventDefault();
  if (DL.abort) { dlPanel(true); return; }                                       // already downloading: show progress
  const a = e.currentTarget;
  fastDownload(new URL(a.getAttribute("href"), location.href).href, a.getAttribute("download"));
});
$("dl-cancel").addEventListener("click", () => {
  if (DL.abort) { DL.abort.abort(); DL.abort = null; toast("أُلغي التنزيل"); }
  dlPanel(false);
});

// ------------------------------------------------------------------ start
async function main() {
  await openCaches();
  // file size: remembered for this version, else a 1-byte range request (it also tells whether ranges work)
  let len = 0;
  try { len = +localStorage.getItem(LEN_KEY) || 0; } catch {}
  if (!len) {
    try {
      const r = await fetch(PDF_URL_V, { headers: { Range: "bytes=0-0" } });
      const m = (r.headers.get("content-range") || "").match(/\/(\d+)$/);
      r.body?.cancel();
      if (r.status === 206 && m) { len = +m[1]; try { localStorage.setItem(LEN_KEY, len); } catch {} }
    } catch {}
  }
  if (len) { pdfSize = len; $("size").textContent = fmtMB(len); }
  const common = { cMapUrl: CDN + "cmaps/", cMapPacked: true, standardFontDataUrl: CDN + "standard_fonts/",
    disableAutoFetch: true, rangeChunkSize: CHUNK };                   // fetch only the parts being read, in small blocks
  const task = len ? pdfjsLib.getDocument({ ...common, range: new CachedRange(len, null) })
                   : pdfjsLib.getDocument({ ...common, url: PDF_URL, disableStream: true });   // no range support: plain loading
  pdfReady = task.promise;
  // return visit: the page count and size are known, so the pages (and the saved pictures) come up while PDF.js starts
  let meta = null;
  try { meta = JSON.parse(localStorage.getItem(META_KEY) || "null"); } catch {}
  if (!meta) {
    pdf = await pdfReady;
    const v = (await pdf.getPage(1)).getViewport({ scale: 1 });
    meta = { pages: pdf.numPages, w: v.width, h: v.height };
    try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch {}
  } else pdfReady.then((d) => (pdf = d));
  $("count").textContent = meta.pages; pageInput.max = meta.pages;
  for (let n = 1; n <= meta.pages; n++) {
    const el = document.createElement("div");
    el.className = "page"; el.dataset.n = n; el.setAttribute("aria-label", "صفحة " + n);
    pagesEl.append(el);
    slots.push({ n, el, size: { w: meta.w, h: meta.h } });
  }
  const splash = $("loading");
  splash.classList.add("out");
  await sleep(reduced ? 0 : 110);
  splash.remove();
  layout();
  const m = location.hash.match(/page=(\d+)/);
  let saved = 0; try { saved = +localStorage.getItem(STORE) || 0; } catch {}
  if (m) go(+m[1]);
  else {
    trackPage();
    if (saved > 2 && saved <= meta.pages) toast(`آخر صفحة قرأتها: ${saved}`, { action: { label: "متابعة القراءة", run: () => go(saved) } });
  }
  // the pages in view enter one after another (choreography)
  slots.filter((s) => inWindow(s.n - 1, 0, 0)).slice(0, 3)
    .forEach((s, i) => { s.el.style.setProperty("--i", i); s.el.classList.add("enter"); s.el.addEventListener("animationend", () => s.el.classList.remove("enter"), { once: true }); });
  setTimeout(() => (booted = true), 800);
  pdf = await pdfReady;
  buildToc();
}

addEventListener("scroll", () => { if (!scrollQueued) { scrollQueued = true; requestAnimationFrame(onScroll); } }, { passive: true });
// re-fit when the reading area's width changes (window resize, rotation, the scrollbar appearing), staying on the same page
let rz, lastW = 0;
new ResizeObserver(() => {
  const w = viewerEl.clientWidth;
  if (!tops.length || w === lastW) { lastW = w; return; }      // nothing laid out yet: the first layout measures itself
  lastW = w;
  clearTimeout(rz);
  rz = setTimeout(() => { const keep = current; layout(); go(keep, {}); placeIndicator(); }, 120);   // the page shown now
}).observe(viewerEl);
addEventListener("hashchange", () => { const m = location.hash.match(/page=(\d+)/); if (m && +m[1] !== current) go(+m[1]); });
pageInput.addEventListener("change", () => go(+pageInput.value));
$("prev").addEventListener("click", () => go(current - 1));
$("next").addEventListener("click", () => go(current + 1));
$("zoom-in").addEventListener("click", () => setZoom(zoom + 0.25));
$("zoom-out").addEventListener("click", () => setZoom(zoom - 0.25));
$("zoom-fit").addEventListener("click", () => setZoom(1));
$("toc-btn").addEventListener("click", () => toggleToc());
$("home").addEventListener("click", (e) => { e.preventDefault(); toggleToc(false); go(1); });
$("toc-close").addEventListener("click", () => toggleToc(false));
$("scrim").addEventListener("click", () => toggleToc(false));
$("search-btn").addEventListener("click", () => toggleSearch());
$("search-close").addEventListener("click", () => toggleSearch(false));
let st; $("q").addEventListener("input", (e) => { clearTimeout(st); st = setTimeout(() => search(e.target.value), 250); });
$("searchbar").addEventListener("submit", (e) => { e.preventDefault(); norm($("q").value.trim()) !== query ? search($("q").value) : step(1); });
$("hit-prev").addEventListener("click", () => step(-1));
$("q").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); step(-1); }
  if (e.key === "Escape") toggleSearch(false);
});
addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") { e.preventDefault(); toggleSearch(true); return; }
  if (e.target.tagName === "INPUT") return;
  if (e.key === "Escape") { toggleToc(false); return; }
  if (e.key === "PageDown" || e.key === "ArrowLeft") { e.preventDefault(); go(current + 1); }
  if (e.key === "PageUp" || e.key === "ArrowRight") { e.preventDefault(); go(current - 1); }
  if (e.key === "Home" && e.ctrlKey) { e.preventDefault(); go(1); }
  if (e.key === "End" && e.ctrlKey) { e.preventDefault(); go(slots.length); }
  if ((e.ctrlKey || e.metaKey) && (e.key === "+" || e.key === "=")) { e.preventDefault(); setZoom(zoom + 0.25); }
  if ((e.ctrlKey || e.metaKey) && e.key === "-") { e.preventDefault(); setZoom(zoom - 0.25); }
  if ((e.ctrlKey || e.metaKey) && e.key === "0") { e.preventDefault(); setZoom(1); }
});

main().catch((e) => {
  console.error(e);
  const p = document.createElement("p");
  p.append("تعذّر عرض المذكرة هنا. ");
  const a = Object.assign(document.createElement("a"), { href: PDF_URL, textContent: "افتح ملف PDF مباشرة" });
  a.style.color = "#78a9ff"; p.append(a, ".");
  $("loading")?.replaceChildren(p);
});
