'use strict';
// ---------- tuning ----------
const AHEAD = 10;           // preload this many files after the current one
const BEHIND = 5;           // ...and this many before it
const MAX_INFLIGHT = 4;     // parallel downloads (browser allows 6 per host; keep 2 for the current video)
const VIDEO_BUFFER = 2;     // upcoming videos that buffer real data; the rest only fetch metadata + first frame
const SSD_AHEAD = 40;       // next N files (photos + videos) the server copies to the local SSD (server caps it at ~1.5 GB)
const SSD_BEHIND = 3;       // ...plus this many before the current one

const $ = (id) => document.getElementById(id);
const esc = encodeURIComponent;
let dirs = { srcId: '', dstId: '' }; // folder ids from the server; part of every media URL so switching folders never hits a stale browser cache
const srcUrl = (n) => `/media/src?d=${dirs.srcId}&name=${esc(n)}`;
const thumbUrl = (which, n) => `/thumb/${which}?d=${which === 'src' ? dirs.srcId : dirs.dstId}&name=${esc(n)}`;

let all = [];               // every source file, time order
let view = [];              // filtered subset being navigated
let target = [];            // files already in the target folder
let stash = new Set();
let filter = 'all';
let cur = -1;
let rows = [];              // list row elements, parallel to `view`
let muted = false;

// ================= data =================
async function fetchState() {
  const s = await fetch('/api/state').then((r) => r.json());
  lastState = s;
  showDirs(s);
  if (s.needsSetup) return s;
  dirs = { srcId: s.srcId, dstId: s.dstId };
  all = s.source;
  target = s.target;
  stash = new Set(s.stash);
  return s;
}

function parseTime(name) {
  const m = name.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/);
  return m ? { day: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}:${m[6]}` } : null;
}
const fmtSize = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);

// ================= list =================
function applyFilter(keepName) {
  const test = {
    all: () => true,
    image: (f) => f.kind === 'image',
    video: (f) => f.kind === 'video',
    unsaved: (f) => !f.saved,
  }[filter];
  view = all.filter(test);
  renderList();
  let i = view.findIndex((f) => f.name === keepName);
  if (i < 0 && keepName) i = view.findIndex((f) => f.name > keepName); // nearest later file
  cur = -1;
  go(i < 0 ? 0 : i);
}

function renderList() {
  const list = $('list');
  const frag = document.createDocumentFragment();
  rows = [];
  let lastDay = null;
  view.forEach((f, i) => {
    const t = parseTime(f.name);
    if (t && t.day !== lastDay) {
      lastDay = t.day;
      const d = document.createElement('div');
      d.className = 'day';
      d.textContent = t.day;
      frag.appendChild(d);
    }
    const r = document.createElement('div');
    r.className = 'row';
    r.dataset.name = f.name;
    r.innerHTML = `<span class="ico">${f.kind === 'video' ? '▶' : '■'}</span><span class="nm"></span><span class="mk"></span>`;
    r.querySelector('.nm').textContent = f.name;
    r.title = f.name;
    r.onclick = () => go(i);
    frag.appendChild(r);
    rows.push(r);
    paintRow(f, r);
  });
  list.replaceChildren(frag);
}

function paintRow(f, r = rows[view.indexOf(f)]) {
  if (!r) return;
  r.classList.toggle('stashed', stash.has(f.name));
  r.classList.toggle('saved', !!f.saved);
  const e = cache.get(f.name);
  r.classList.toggle('loaded', !!e && e.state === 'ready');
  r.classList.toggle('ssd', vStat.cached.has(f.name));
  r.classList.toggle('caching', vStat.active === f.name);
}

function updateFoot() {
  const ready = [...cache.values()].filter((e) => e.state === 'ready').length;
  const v = vStat.wanted ? `  ·  SSD 快取 ${vStat.cached.size}/${vStat.wanted}${vStat.active ? `（複製中 ${vStat.pct}%）` : ''}` : '';
  $('listFoot').textContent = `${cur + 1} / ${view.length}  ·  已預載 ${ready}${v}`;
}

// ================= preloader =================
// Window = [cur-BEHIND, cur+AHEAD]. Priority is distance, with "behind" counting double because you
// mostly move forward: cur, +1, +2, -1, +3, +4, -2, ... The current file is always loaded first.
const cache = new Map(); // name -> { f, el, state: loading|ready|transcoding|error, slot }
let inflight = 0;
let wanted = [];

function schedule() {
  const cand = [];
  for (let d = -BEHIND; d <= AHEAD; d++) {
    const i = cur + d;
    if (i >= 0 && i < view.length) cand.push({ f: view[i], cost: d < 0 ? -2 * d - 0.5 : d });
  }
  cand.sort((a, b) => a.cost - b.cost);
  wanted = cand.map((c) => c.f);

  // Evict anything outside the window to cap memory and free connections.
  const keep = new Set(wanted.map((f) => f.name));
  for (const [name, e] of cache) if (!keep.has(name)) evict(e);

  // Only the next few videos buffer real data.
  const bufferSet = new Set(view.slice(cur, cur + AHEAD + 1).filter((f) => f.kind === 'video').slice(0, VIDEO_BUFFER + 1).map((f) => f.name));
  for (const e of cache.values()) if (e.f.kind === 'video' && bufferSet.has(e.f.name)) e.el.preload = 'auto';
  pump(bufferSet);
  prefetchVideos();
}

// ================= video SSD cache (server side) =================
// Tell the server which videos to copy from the (slow) input drive to the local SSD:
// current, then the next VIDEO_CACHE_AHEAD, then the previous one. The server copies one at a time.
let vStat = { cached: new Set(), active: null, pct: 0, wanted: 0 };
let vSent = '';
let vPoll = 0;

function applyVStat(s) {
  const before = [...vStat.cached].join('|') + vStat.active;
  vStat = { cached: new Set(s.cached), active: s.active && s.active.name, pct: s.active ? s.active.pct : 0, wanted: s.wanted };
  if ([...vStat.cached].join('|') + vStat.active !== before) view.forEach((f, i) => paintRow(f, rows[i]));
  updateFoot();
  clearTimeout(vPoll);
  if (vStat.active) vPoll = setTimeout(() => fetch('/api/vcache').then((r) => r.json()).then(applyVStat).catch(() => {}), 1000);
}

function prefetchVideos() {
  // Priority: current, then forward in viewing order, then a few behind.
  const names = [];
  for (let i = cur; i < view.length && i <= cur + SSD_AHEAD; i++) names.push(view[i].name);
  for (let i = cur - 1; i >= 0 && i >= cur - SSD_BEHIND; i--) names.push(view[i].name);
  const key = names.join('|');
  if (key === vSent) return;
  vSent = key;
  fetch('/api/prefetch', { method: 'POST', body: JSON.stringify({ names }) }).then((r) => r.json()).then(applyVStat).catch(() => {});
}

function pump(bufferSet = new Set()) {
  for (const f of wanted) {
    if (inflight >= MAX_INFLIGHT) break;
    if (!cache.has(f.name)) start(f, bufferSet.has(f.name));
  }
  updateFoot();
}

function start(f, buffer) {
  const e = { f, el: null, state: 'loading', slot: true };
  cache.set(f.name, e);
  inflight++;
  if (f.kind === 'image') {
    const img = new Image();
    img.decoding = 'async';
    img.src = srcUrl(f.name);
    e.el = img;
    img.decode().then(() => settle(e, 'ready'), () => settle(e, 'error'));
  } else {
    const v = document.createElement('video');
    v.controls = true;
    v.playsInline = true;
    v.loop = false;
    v.preload = buffer ? 'auto' : 'metadata';
    e.el = v;
    v.addEventListener('loadedmetadata', () => {
      // Chrome without HEVC support plays the audio track only: videoWidth stays 0.
      if (v.videoWidth === 0) fallback(e);
    }, { once: true });
    v.addEventListener('loadeddata', () => { if (e.state === 'loading') settle(e, 'ready'); });
    v.addEventListener('error', () => fallback(e), { once: true });
    v.src = srcUrl(f.name);
  }
  return e;
}

function settle(e, state) {
  if (e.dead) return;
  e.state = state;
  if (e.slot) { e.slot = false; inflight--; }
  paintRow(e.f);
  if (view[cur] === e.f && state === 'error') showMessage(`Could not load ${e.f.name}`);
  pump();
}

async function fallback(e) {
  if (e.dead || e.state === 'transcoding' || e.fellBack) return;
  e.fellBack = true;
  e.state = 'transcoding';
  if (e.slot) { e.slot = false; inflight--; pump(); } // server does the work; free the slot
  if (view[cur] === e.f) show(e.f);
  try {
    const r = await fetch(`/api/transcode?name=${esc(e.f.name)}`, { method: 'POST' }).then((r) => r.json());
    if (e.dead) return;
    e.state = 'loading';
    e.el.addEventListener('error', () => settle(e, 'error'), { once: true });
    e.el.src = r.url;
    if (view[cur] === e.f) show(e.f);
  } catch {
    settle(e, 'error');
  }
}

function evict(e) {
  e.dead = true;
  if (e.slot) { e.slot = false; inflight--; }
  cache.delete(e.f.name);
  if (e.el) {
    if (e.f.kind === 'video') { e.el.pause(); e.el.removeAttribute('src'); e.el.load(); }
    else e.el.removeAttribute('src'); // aborts the download (src='' would re-request the page)
    e.el.remove();
  }
  paintRow(e.f);
}

// ================= viewer =================
function showMessage(html) {
  $('stage').innerHTML = `<div class="msg">${html}</div>`;
}

function show(f) {
  const stage = $('stage');
  for (const v of stage.querySelectorAll('video')) v.pause();
  let e = cache.get(f.name);
  if (!e) e = start(f, true); // current file jumps the queue
  if (e.state === 'transcoding') {
    stage.replaceChildren();
    showMessage('<div class="spinner"></div>This video is HEVC and your browser can\'t decode it.<br>Converting to H.264 (first time only)…');
  } else if (stage.firstChild !== e.el) {
    stage.replaceChildren(e.el);
  }
  if (f.kind === 'video' && e.state !== 'transcoding') {
    e.el.preload = 'auto';
    e.el.muted = muted;
    e.el.play().catch(() => {});
  }
  const t = parseTime(f.name);
  const badge = $('badge');
  badge.className = 'badge';
  badge.textContent = '';
  if (f.saved) { badge.textContent = 'SAVED'; badge.classList.add('saved'); }
  else if (stash.has(f.name)) { badge.textContent = 'STASHED'; badge.classList.add('stashed'); }
  $('fname').textContent = f.name;
  $('meta').textContent = [t && `${t.day} ${t.time}`, fmtSize(f.size), `${cur + 1} / ${view.length}`].filter(Boolean).join('  ·  ');
}

let schedTimer = 0;
let posTimer = 0;
function go(i, fastRepeat = false) {
  if (!view.length) { showMessage('No files'); return; }
  i = Math.max(0, Math.min(view.length - 1, i));
  if (i === cur) return;
  if (rows[cur]) rows[cur].classList.remove('cur');
  cur = i;
  rows[cur].classList.add('cur');
  rows[cur].scrollIntoView({ block: 'nearest' });
  show(view[cur]);
  markTile();
  // While a key is held down, don't thrash the preloader on every step.
  clearTimeout(schedTimer);
  if (fastRepeat) schedTimer = setTimeout(schedule, 120); else schedule();
  clearTimeout(posTimer);
  posTimer = setTimeout(() => fetch('/api/position', { method: 'POST', body: JSON.stringify({ name: view[cur].name }) }), 600);
}

// ================= stash / save =================
function setStash(f, on) {
  if (f.saved) { toast('Already in the target folder'); return; }
  if (on === stash.has(f.name)) return;
  if (on) stash.add(f.name); else stash.delete(f.name);
  paintRow(f);
  renderStash();
  if (view[cur] === f) {
    show(f);
    const st = $('stage');
    st.classList.remove('flash'); void st.offsetWidth;
    if (on) st.classList.add('flash');
  }
  fetch('/api/stash', { method: 'POST', body: JSON.stringify({ name: f.name, on }) })
    .catch(() => toast('Could not save stash state', true));
}

async function commit() {
  if (!stash.size) { toast('Nothing stashed'); return; }
  const btn = $('commitBtn');
  btn.disabled = true;
  toast(`Copying ${stash.size} file(s)…`);
  try {
    const { results } = await fetch('/api/commit', { method: 'POST' }).then((r) => r.json());
    const copied = results.filter((r) => r.status === 'copied').length;
    const errors = results.filter((r) => r.status === 'error');
    await fetchState();
    const byName = new Map(all.map((f) => [f.name, f]));
    view = view.map((f) => byName.get(f.name) || f);
    view.forEach((f) => paintRow(f));
    renderStash();
    renderSaved();
    show(view[cur]);
    toast(errors.length ? `Copied ${copied}, ${errors.length} failed: ${errors[0].error}` : `已儲存並確認 ${copied} 個檔案（右鍵縮圖可在${FILE_MANAGER}中查看）`, !!errors.length);
  } catch (err) {
    toast(`Save failed: ${err.message}`, true);
  }
  btn.disabled = !stash.size;
}

// ================= right pane =================
function tile(which, name, thumbUrl, isVideo, onClick, onRemove) {
  const t = document.createElement('div');
  t.className = 'tile';
  t.dataset.name = name;
  t.dataset.which = which; // 'src' = stashed (still only in the input folder), 'dst' = in the output folder
  t.title = name;
  t.innerHTML = `<img loading="lazy" alt="">${isVideo ? '<span class="vid">▶</span>' : ''}`;
  t.querySelector('img').src = thumbUrl;
  t.onclick = onClick;
  if (onRemove) {
    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = 'Unstash';
    x.onclick = (ev) => { ev.stopPropagation(); onRemove(); };
    t.appendChild(x);
  }
  return t;
}

function jumpTo(name) {
  let i = view.findIndex((f) => f.name === name);
  if (i < 0) { setFilter('all', name); return; }
  go(i);
}

function renderStash() {
  const names = [...stash].sort();
  $('stashCount').textContent = names.length;
  $('commitBtn').disabled = !names.length;
  $('stashGrid').replaceChildren(...names.map((n) => {
    const f = all.find((x) => x.name === n);
    return tile('src', n, thumbUrl('src', n), f && f.kind === 'video', () => jumpTo(n), () => f && setStash(f, false));
  }));
  markTile();
}

function renderSaved() {
  $('savedCount').textContent = target.length;
  const byKey = new Map(all.map((f) => [f.key, f]));
  $('savedGrid').replaceChildren(...target.map((t) => {
    const src = byKey.get(t.key);
    return tile('dst', t.name, thumbUrl('dst', t.name), t.kind === 'video', () => src ? jumpTo(src.name) : toast('Not in the source folder'));
  }));
}

function markTile() {
  const f = view[cur];
  document.querySelectorAll('.tile.cur').forEach((t) => t.classList.remove('cur'));
  if (!f) return;
  document.querySelectorAll('.tile').forEach((t) => {
    if (t.dataset.name === f.name || t.dataset.name.startsWith(f.key)) t.classList.add('cur');
  });
}

// ================= right-click menu (file list + right-pane tiles) =================
const ctx = $('ctxMenu');
function closeCtx() { ctx.classList.remove('open'); }

async function reveal(which, name) {
  closeCtx();
  try {
    const r = await fetch('/api/reveal', { method: 'POST', body: JSON.stringify({ which, name }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error);
    toast(`已在${FILE_MANAGER}中開啟`);
  } catch (e) { toast(e.message, true); }
}

// One menu for both panes. which = 'src' (file in the input folder: list rows and stashed tiles)
// or 'dst' (file in the output folder).
async function openCtx(ev, which, name) {
  ev.preventDefault();
  const inOutput = which === 'dst';
  const f = inOutput ? null : all.find((x) => x.name === name);
  ctx.innerHTML = `
    <div class="ctx-title"></div>
    <div class="ctx-status">檢查中…</div>
    <button data-act="reveal">📂 在${FILE_MANAGER}中顯示${inOutput ? '' : '（原始檔）'}</button>
    <button data-act="revealBackup" hidden>📂 在${FILE_MANAGER}中顯示（備份檔）</button>
    ${f && !f.saved ? `<button data-act="stash">${stash.has(name) ? '✕ 取消標記' : '★ 標記'}</button>` : ''}`;
  ctx.querySelector('.ctx-title').textContent = name;
  ctx.querySelector('[data-act=reveal]').onclick = () => reveal(which, name);
  const st = ctx.querySelector('[data-act=stash]');
  if (st) st.onclick = () => { closeCtx(); setStash(f, !stash.has(name)); };
  // Position inside the viewport.
  ctx.classList.add('open');
  const place = () => {
    ctx.style.left = `${Math.min(ev.clientX, innerWidth - ctx.offsetWidth - 8)}px`;
    ctx.style.top = `${Math.min(ev.clientY, innerHeight - ctx.offsetHeight - 8)}px`;
  };
  place();
  // Verify on disk, so "saved" is proven rather than assumed.
  const status = ctx.querySelector('.ctx-status');
  const set = (cls, text) => { status.className = `ctx-status ${cls}`; status.textContent = text; };
  try {
    const info = await fetch(`/api/fileinfo?which=${which}&name=${esc(name)}`).then((r) => r.json());
    ctx.querySelector('.ctx-title').title = info.path || name;
    if (!info.exists) return set('bad', '✕ 檔案不存在（可能已被刪除，按 R 重新讀取）');
    if (inOutput) {
      if (info.sizeMatches === false) set('bad', `⚠ 大小與來源不同（${fmtSize(info.size)} / 來源 ${fmtSize(info.sourceSize)}）`);
      else set('ok', `✓ 已存在於輸出資料夾 · ${fmtSize(info.size)}${info.sizeMatches ? ' · 與來源大小一致' : ''}`);
      return;
    }
    if (info.backupName) {
      const b = ctx.querySelector('[data-act=revealBackup]');
      b.hidden = false;
      b.onclick = () => reveal('dst', info.backupName);
      if (info.sizeMatches) set('ok', `✓ 已備份到輸出資料夾 · ${fmtSize(info.size)} · 大小一致`);
      else set('bad', `⚠ 備份檔大小不同（${fmtSize(info.backupSize)} / 原檔 ${fmtSize(info.size)}）`);
    } else if (stash.has(name)) set('warn', `★ 已標記，尚未儲存（按 S 儲存）· ${fmtSize(info.size)}`);
    else set('', `尚未備份 · ${fmtSize(info.size)}`);
    place();
  } catch { set('bad', '無法檢查'); }
}

$('savedGrid').parentElement.addEventListener('contextmenu', (ev) => {
  const t = ev.target.closest('.tile');
  if (t) openCtx(ev, t.dataset.which, t.dataset.name);
});
$('list').addEventListener('contextmenu', (ev) => {
  const r = ev.target.closest('.row');
  if (r) openCtx(ev, 'src', r.dataset.name);
});
$('list').addEventListener('scroll', closeCtx);
document.addEventListener('mousedown', (ev) => { if (!ctx.contains(ev.target)) closeCtx(); });
window.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') closeCtx(); });
window.addEventListener('blur', closeCtx);
$('savedGrid').parentElement.addEventListener('scroll', closeCtx);

// ================= misc UI =================
let toastTimer = 0;
function toast(msg, err = false) {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast show${err ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = 'toast'), 2600);
}

function setFilter(f, keepName = view[cur] && view[cur].name) {
  filter = f;
  document.querySelectorAll('#filters button').forEach((b) => b.classList.toggle('on', b.dataset.f === f));
  applyFilter(keepName);
}
document.querySelectorAll('#filters button').forEach((b) => (b.onclick = () => { setFilter(b.dataset.f); b.blur(); }));
$('commitBtn').onclick = () => { $('commitBtn').blur(); commit(); };

window.addEventListener('keydown', (ev) => {
  if (FolderDialog.isOpen() || ev.ctrlKey || ev.altKey || ev.metaKey) return;
  const f = view[cur];
  const video = $('stage').querySelector('video');
  let handled = true;
  switch (ev.key) {
    case 'ArrowDown': case 'j': go(cur + 1, ev.repeat); break;
    case 'ArrowUp': case 'k': go(cur - 1, ev.repeat); break;
    case 'PageDown': go(cur + 10, ev.repeat); break;
    case 'PageUp': go(cur - 10, ev.repeat); break;
    case 'Home': go(0); break;
    case 'End': go(view.length - 1); break;
    case 'ArrowRight': if (f && !ev.repeat) setStash(f, true); break;
    case 'ArrowLeft': if (f && !ev.repeat) setStash(f, false); break;
    case ' ': if (video) (video.paused ? video.play() : video.pause()); break;
    case 'm': case 'M':
      muted = !muted;
      if (video) video.muted = muted;
      toast(muted ? 'Muted' : 'Sound on');
      break;
    case 's': case 'S': if (!ev.repeat) commit(); break;
    case 'r': case 'R': if (!ev.repeat) refresh(); break;
    default: handled = false;
  }
  if (handled) { ev.preventDefault(); ev.stopPropagation(); }
}, true); // capture: beat the <video> element's own arrow-key seeking

// Clicking video controls moves focus into the video; give it back so arrows keep working.
document.addEventListener('mouseup', () => setTimeout(() => {
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
}, 0));

// ================= folders =================
let lastState = null;

// Show the last two path segments in the header chips; the full path is in the tooltip.
function showDirs(s) {
  const short = (p) => {
    if (!p) return '（未選擇）';
    const parts = p.split(SEP).filter(Boolean);
    return parts.length > 2 ? `…${SEP}` + parts.slice(-2).join(SEP) : p;
  };
  $('srcPath').textContent = short(s.sourceDir);
  $('dstPath').textContent = short(s.targetDir);
  $('srcChip').title = `輸入資料夾：${s.sourceDir || '未選擇'}\n點擊更換`;
  $('dstChip').title = `輸出資料夾：${s.targetDir || '未選擇'}\n點擊更換`;
}

async function chooseFolders(focus = 'source', required = false) {
  const s = lastState || {};
  const applied = await FolderDialog.open({ sourceDir: s.sourceDir, targetDir: s.targetDir, recent: s.recent, defaults: s.defaults, required, focus });
  if (applied) await load();
}
$('srcChip').onclick = () => { $('srcChip').blur(); chooseFolders('source'); };
$('dstChip').onclick = () => { $('dstChip').blur(); chooseFolders('target'); };

// (Re)load everything for the current folders. Also used after switching folders.
async function load() {
  for (const e of [...cache.values()]) evict(e);
  $('stage').replaceChildren();
  cur = -1; view = []; rows = [];
  vSent = ''; // folders may have changed: resend the video prefetch list
  const s = await fetchState();
  if (s.needsSetup) {
    showMessage('請先選擇輸入 / 輸出資料夾');
    return chooseFolders('source', true);
  }
  renderStash();
  renderSaved();
  applyFilter(s.last);
}

// Re-read both folders (e.g. after deleting originals in Explorer). Stays on the current file,
// or the next later one if it was deleted, and keeps whatever is already preloaded.
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  $('refreshBtn').classList.add('spin');
  try {
    const keep = view[cur] && view[cur].name;
    const before = all.length;
    const s = await fetchState();
    if (s.needsSetup) { await load(); return; }
    const byName = new Map(all.map((f) => [f.name, f]));
    for (const e of [...cache.values()]) {
      if (byName.has(e.f.name)) e.f = byName.get(e.f.name); // rebind to the fresh file object
      else evict(e);
    }
    renderStash();
    renderSaved();
    applyFilter(keep);
    const diff = all.length - before;
    toast(`已重新讀取：${all.length} 個檔案${diff ? `（${diff > 0 ? '+' : ''}${diff}）` : '（沒有變化）'}`);
  } catch (e) {
    toast(`重新讀取失敗：${e.message}`, true);
  } finally {
    refreshing = false;
    $('refreshBtn').classList.remove('spin');
  }
}
$('refreshBtn').onclick = () => { $('refreshBtn').blur(); refresh(); };

// ================= boot =================
load().catch((e) => showMessage(`Failed to start: ${e.message}`));
