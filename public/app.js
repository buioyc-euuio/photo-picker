'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

const fmtSize = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const timeOf = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const baseName = (p) => (p || '').split(/[/\\]/).filter(Boolean).pop() || p;

let S = { tags: [], files: [], assigned: {}, sources: [] }; // last state from the server
let from = '';        // id of the source folder shown alone, '' = all of them
let view = [];        // files shown in the strip
let cells = [];       // strip elements, parallel to `view`
let cur = -1;
let filter = 'all';   // 'all' | 'none' | tag id
let BIN = '垃圾桶';
let kind = 'all';     // 'all' | 'image' | 'video'
let back = null;      // where "返回" goes after opening a tag folder

async function api(url, body) {
  const r = await fetch(url, body ? { method: 'POST', body: JSON.stringify(body) } : undefined);
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
// f.key identifies a photo ("<folder id>/<name>"); f.name is only for showing, two folders can share it.
const fileUrl = (kind, f) => `/${kind}?t=${f.time}-${f.size}&key=${encodeURIComponent(f.key)}`;
let sourceAt = new Map(); // source id -> its position in S.sources; a lookup, because there can be thousands
const sourceOf = (f) => S.sources[sourceAt.get(f.src)];
const ORDER = {
  old: (a, b) => a.time - b.time || a.name.localeCompare(b.name, 'en') || a.key.localeCompare(b.key),
  new: (a, b) => ORDER.old(b, a),
  folder: (a, b) => sourceAt.get(a.src) - sourceAt.get(b.src) || ORDER.old(a, b),
};
const order = () => (S.sort === 'folder' && S.sources.length < 2 ? ORDER.old : ORDER[S.sort] || ORDER.old);
// Photos marked with → before its folder was chosen. Not a real tag: it has no folder and can't be moved yet.
const PENDING = { id: 'pending', keys: [], name: '待選資料夾', color: '#8e8e93' };
const tagById = (id) => (id === PENDING.id ? PENDING : S.tags.find((t) => t.id === id));
const keyLabel = (k) => (k === 'Backspace' ? (S.mac ? '⌫' : 'Del') : k.toUpperCase());
const keysFor = (t) => [...(t === PENDING || t.id === S.first ? ['→'] : []), ...t.keys.map(keyLabel)]; // keys that give this tag
const idsOf = (f) => (f && S.assigned[f.key]) || []; // a photo can have several tags
const tagsOf = (f) => idsOf(f).map(tagById).filter(Boolean);
const keysOf = (id) => S.files.filter((f) => idsOf(f).includes(id)).map((f) => f.key);
const openTag = () => S.sources.length === 1 && S.tags.find((t) => t.path.toLowerCase() === S.sources[0].path.toLowerCase()); // the tag whose folder is being browsed

let toastTimer = 0;
function toast(msg, err) {
  $('toast').textContent = msg;
  $('toast').className = `toast show${err ? ' err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').className = 'toast'), err ? 6000 : 2600);
}
const guard = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

// ================= loading =================
async function load() {
  const old = view[cur];
  const oldSrc = S.srcId, oldSet = S.set;
  S = await api('/api/state');
  if (oldSet !== S.set) { kind = S.kind; filter = 'all'; }
  $('advance').checked = S.advance;
  $('sets').replaceChildren(...S.sets.map((s) => {
    const b = el('button', s.id === S.set ? 'on' : '', s.name);
    b.onclick = guard(async () => { await api('/api/set', { id: s.id }); await load(); });
    return b;
  }));
  if (filter !== 'all' && filter !== 'none' && !tagById(filter)) filter = 'all';
  if (oldSrc !== S.srcId) { filter = 'all'; from = ''; images.clear(); }
  sourceAt = new Map(S.sources.map((s, i) => [s.id, i]));
  S.files.sort(order());
  $('pickFiles').hidden = !S.mac && !S.win;
  BIN = S.win ? '資源回收筒' : '垃圾桶';
  $('delKey').textContent = keyLabel('Backspace');
  $('delHint').hidden = S.tags.some((t) => t.keys.includes('Backspace')); // the key belongs to a tag: the Trash is the button's job
  for (const e of document.querySelectorAll('[data-bin]')) e.textContent = `移到${BIN}`;
  $('reveal').textContent = S.mac ? '在 Finder 中顯示' : '在檔案總管中顯示';
  const many = S.sources.length > 1, hidden = S.sources.reduce((n, s) => n + s.hidden, 0), gone = S.sources.filter((s) => s.missing);
  $('srcName').textContent = S.missing ? '' : many ? `${S.sources.length} 個資料夾` : S.sources[0].name;
  $('srcName').title = S.sources.map((s) => s.path).join('\n');
  $('srcInfo').textContent = S.missing ? '' : `${S.files.length} 個項目${S.sources.some((s) => s.partial) ? '（已選範圍）' : ''}${hidden ? `，另有 ${hidden} 張 HEIC 只能在 Mac 上看` : ''}${gone.length ? `，找不到「${gone.map((s) => s.name).join('、')}」` : ''}`;
  $('back').hidden = !(openTag() && back);
  build(oldSrc === S.srcId && old ? old.key : S.last, old);
}

function build(keep, near) {
  for (const b of $('kinds').children) b.classList.toggle('on', b.dataset.k === kind);
  const many = S.sources.length > 1, grouped = many && S.sort === 'folder';
  for (const b of $('sorts').children) { b.classList.toggle('on', b.dataset.s === S.sort || (!many && S.sort === 'folder' && b.dataset.s === 'old')); b.hidden = b.dataset.s === 'folder' && !many; }
  view = S.files.filter((f) => (kind === 'all' || f.kind === kind) && (!from || f.src === from))
    .filter((f) => filter === 'all' || (filter === 'none' ? !idsOf(f).length : idsOf(f).includes(filter)));
  const frag = document.createDocumentFragment();
  let day = '', src = '';
  cells = view.map((f, i) => {
    if (grouped && f.src !== src) { src = f.src; day = ''; frag.append(el('div', 'day', `📁 ${sourceOf(f).name}`)); }
    if (dayOf(f.time) !== day) frag.append(el('div', 'day', (day = dayOf(f.time))));
    const c = el('div', 'th');
    c.title = many ? `${f.name}\n${sourceOf(f).path}` : f.name;
    const img = el('img');
    img.loading = 'lazy';
    img.alt = '';
    img.src = fileUrl('thumb', f);
    img.onerror = () => { // no tool on this computer could read it: let the browser draw the video's first frame
      if (f.kind !== 'video') return;
      const v = el('video');
      v.muted = true;
      v.preload = 'metadata';
      v.src = `${fileUrl('media', f)}#t=0.5`;
      img.replaceWith(v);
    };
    c.append(img);
    if (many) c.append(el('span', 'src', sourceOf(f).name));
    if (f.kind === 'video') c.append(el('span', 'v', '▶'));
    c.onclick = () => go(i);
    frag.append(c);
    paint(f, c);
    return c;
  });
  $('strip').replaceChildren(frag);
  let i = view.findIndex((f) => f.key === keep);
  if (i < 0 && near) i = view.findIndex((f) => order()(f, near) >= 0); // current photo is gone: the next one
  if (i < 0 && near) i = view.length - 1;
  cur = -1;
  renderSources();
  renderSide();
  if (view.length) go(Math.max(0, i)); else showEmpty();
}

function paint(f, c = cells[view.indexOf(f)]) {
  if (!c) return;
  c.querySelector('.ks')?.remove();
  const tags = tagsOf(f);
  if (!tags.length) return;
  const box = el('span', 'ks');
  for (const t of tags) { const k = el('span', 'k', keysFor(t)[0] || [...t.name][0]); k.title = t.name; k.style.background = t.color; box.append(k); }
  c.append(box);
}

// ================= sidebar + toolbar =================
function sideItem(id, name, n, tag) {
  const d = el('div', `item${filter === id ? ' on' : ''}`);
  if (tag) { const dot = el('span', 'dot'); dot.style.background = tag.color; d.append(dot); }
  d.append(el('span', 'nm', name));
  if (tag) for (const k of keysFor(tag)) d.append(el('kbd', '', k));
  d.append(el('span', 'n', n));
  d.onclick = () => { filter = id; build(view[cur]?.key, view[cur]); };
  return d;
}
function sourceItem(s, n) {
  const d = el('div', `item${from === s.id ? ' on' : ''}`);
  d.title = s.path;
  d.append(el('span', '', '📁'), el('span', 'nm', s.name), el('span', 'n', s.missing ? '找不到' : n));
  d.onclick = () => { from = from === s.id ? '' : s.id; build(view[cur]?.key, view[cur]); }; // click again: all folders
  return d;
}
function renderSources() { // not part of renderSide: tagging doesn't change it, and there can be thousands
  const n = new Map();
  for (const f of S.files) if (kind === 'all' || f.kind === kind) n.set(f.src, (n.get(f.src) || 0) + 1);
  const box = $('sources'), top = box.scrollTop;
  $('sourceBox').hidden = S.sources.length < 2;
  box.replaceChildren(...S.sources.map((s) => sourceItem(s, n.get(s.id) || 0)));
  box.scrollTop = top;
}
function renderSide() {
  const tagged = Object.keys(S.assigned).length;
  const shown = S.files.filter((f) => (kind === 'all' || f.kind === kind) && (!from || f.src === from));
  const count = {};
  for (const f of shown) for (const t of idsOf(f)) count[t] = (count[t] || 0) + 1;
  $('filters').replaceChildren(sideItem('all', '全部', shown.length), sideItem('none', '未標記', shown.filter((f) => !idsOf(f).length).length));
  $('tags').replaceChildren(...S.tags.flatMap((t) => {
    const out = [sideItem(t.id, t.name, count[t.id] || 0, t)];
    if (t.count) {
      const b = el('button', 'link dest', `📁 資料夾裡有 ${t.count}`);
      b.title = `瀏覽 ${t.path}`;
      b.onclick = guard(async () => {
        if (!openTag() && !S.missing) back = { sources: S.sources.map((s) => ({ path: s.path, names: s.partial ? S.files.filter((f) => f.src === s.id).map((f) => f.name) : null })) };
        await api('/api/open', { sources: [{ path: t.path }] });
        await load();
      });
      out.push(b);
    }
    return out;
  }), ...(keysOf(PENDING.id).length ? [sideItem(PENDING.id, PENDING.name, count[PENDING.id] || 0, PENDING)] : []));
  $('apply').disabled = !tagged;
  $('apply').textContent = tagged ? `開始整理 ${tagged} 張` : '開始整理';
  const n = bulkKeys().length;
  $('bulkTrash').hidden = !n;
  $('bulkTrash').textContent = `這 ${n} 張移到${BIN}`;
}
// Bulk trash is offered only for one tag, or everything in a tag's folder: exactly the photos in the strip.
function bulkKeys() {
  return (filter !== PENDING.id && tagById(filter)) || (openTag() && filter === 'all' && kind === 'all') ? view.map((f) => f.key) : [];
}

// ================= viewer =================
const images = new Map(); // key -> preloaded <img>
function image(f) {
  let img = images.get(f.key);
  if (!img) { img = new Image(); img.decoding = 'async'; img.alt = f.name; img.src = fileUrl('preview', f); images.set(f.key, img); }
  return img;
}
function preload() {
  const near = [0, 1, 2, 3, -1, 4, 5, 6, -2, 7, 8, 9, 10, 11, 12, -3, -4].map((d) => view[cur + d]).filter((f) => f && f.kind === 'image');
  const keep = new Set(near.map((f) => f.key));
  for (const [n, img] of images) if (!keep.has(n)) { img.removeAttribute('src'); images.delete(n); }
  near.forEach(image);
  if (S.readAhead) api('/api/prefetch', { keys: view.slice(cur, cur + 40).map((f) => f.key) }).catch(() => {});
}
// Photos appear in three steps: thumbnail (already loaded) → 2560 px preview → original once you pause,
// so holding ↓ stays smooth and a photo you look at is always full quality.
let sharpen = 0;
function showImage(f) {
  const stage = $('stage');
  const here = () => view[cur] === f;
  const img = image(f);
  const failed = () => { if (here()) message('無法顯示這張照片', f.name); };
  img.onerror = failed;
  if (img.complete && img.naturalWidth) stage.replaceChildren(img);
  else {
    const small = cells[cur].querySelector('img');
    if (small && small.complete && small.naturalWidth) {
      const tmp = el('img', 'soft');
      tmp.src = small.src;
      const box = Math.min((stage.clientWidth - 40) / small.naturalWidth, (stage.clientHeight - 40) / small.naturalHeight);
      tmp.width = small.naturalWidth * box; // same size as the real photo, so nothing jumps
      stage.replaceChildren(tmp);
    } else stage.replaceChildren();
    img.onload = () => { if (here() && !stage.querySelector('.full')) stage.replaceChildren(img); };
  }
  sharpen = setTimeout(async () => {
    const full = new Image();
    full.className = 'full';
    full.alt = f.name;
    full.src = fileUrl('media', f);
    try { await full.decode(); } catch { return; } // the preview stays
    if (!here()) return;
    stage.replaceChildren(full);
    const w = full.naturalWidth, h = full.naturalHeight, cm = (px) => Math.round((px / 300) * 2.54);
    $('meta').textContent += ` · ${w}×${h}${S.set === 'print' ? ` · 可清晰印到約 ${cm(w)}×${cm(h)} 公分` : ''}`;
  }, 250);
}
function toggleZoom(ev) { // actual pixels, to check sharpness before printing
  const stage = $('stage'), img = stage.querySelector('img');
  if (!img || img.classList.contains('soft')) return;
  const r = img.getBoundingClientRect();
  const fx = ev ? (ev.clientX - r.left) / r.width : 0.5, fy = ev ? (ev.clientY - r.top) / r.height : 0.5;
  if (stage.classList.toggle('zoom')) {
    img.style.width = `${img.naturalWidth / devicePixelRatio}px`;
    stage.scrollTo(fx * img.offsetWidth - stage.clientWidth / 2, fy * img.offsetHeight - stage.clientHeight / 2);
  } else img.style.width = '';
}
$('stage').onclick = (ev) => { if (ev.target.tagName === 'IMG') toggleZoom(ev); };

function message(title, text) {
  const d = el('div', 'empty');
  d.append(el('b', '', title), text);
  $('stage').replaceChildren(d);
}
function stopVideo() {
  const v = $('stage').querySelector('video');
  if (v) { v.dataset.dead = 1; v.pause(); v.removeAttribute('src'); v.load(); }
}
function showEmpty() {
  stopVideo();
  if (S.missing) message(S.sources.length ? '找不到上次的資料夾' : '選擇要整理的照片', S.sources.length ? '硬碟可能沒接上。接上後按 ↻，或重新選擇。' : `從${S.win ? '檔案總管' : ' Finder '}把一個或多個資料夾拖進來，或按上方的「選擇資料夾…」。`);
  else message('這裡沒有照片', filter === 'all' ? '這個資料夾沒有照片或影片。' : '左側點「全部」可以回到所有照片。');
  for (const id of ['pill', 'from', 'reveal', 'trash', 'edit']) $(id).hidden = true;
  $('fname').textContent = $('meta').textContent = '';
}
function showVideo(f) {
  const v = el('video');
  v.controls = v.playsInline = v.autoplay = true;
  let fell = false;
  const fallback = async () => { // the browser can't decode it (HEVC): the server converts it once
    if (v.dataset.dead) return;
    if (fell) return message('無法播放這部影片', f.name);
    fell = true;
    message('正在轉換影片…', '瀏覽器不支援這個格式，只有第一次需要等待。');
    try {
      const { url } = await api('/api/transcode', { key: f.key });
      if (view[cur] !== f) return;
      v.src = url;
      $('stage').replaceChildren(v);
    } catch { if (view[cur] === f) message('無法播放這部影片', S.win ? `${f.name}。安裝 ffmpeg 後就能播放：在終端機執行 winget install ffmpeg，再重新啟動。` : f.name); }
  };
  v.onloadedmetadata = () => {
    if (!v.videoWidth) return fallback();
    if (view[cur] === f) $('meta').textContent += ` · ${Math.floor(v.duration / 60)}:${pad(Math.round(v.duration % 60))} · ${v.videoWidth}×${v.videoHeight}`;
  };
  v.onerror = fallback;
  v.src = fileUrl('media', f);
  $('stage').replaceChildren(v);
}
function renderPill() {
  const tags = tagsOf(view[cur]);
  $('pill').hidden = !tags.length;
  $('pill').replaceChildren(...tags.map((t) => { const p = el('span', 'pill', t.name); p.style.background = t.color; return p; }));
}
function renderInfo() {
  const f = view[cur];
  renderPill();
  $('fname').textContent = f.name;
  $('from').hidden = S.sources.length < 2;
  $('from').textContent = `📁 ${sourceOf(f).name}`;
  $('from').title = sourceOf(f).path;
  $('meta').textContent = `${dayOf(f.time)} ${timeOf(f.time)} · ${fmtSize(f.size)} · ${cur + 1} / ${view.length}`;
  $('reveal').hidden = false;
  $('trash').hidden = !S.mac && !S.win;
  $('edit').hidden = f.kind !== 'video';
}
let slow = 0, posTimer = 0;
function go(i, repeat) {
  i = Math.max(0, Math.min(view.length - 1, i));
  if (i === cur || !view[i]) return;
  cells[cur]?.classList.remove('cur');
  cur = i;
  cells[cur].classList.add('cur');
  cells[cur].scrollIntoView({ block: 'nearest' });
  const f = view[cur];
  stopVideo();
  clearTimeout(sharpen);
  $('stage').classList.remove('zoom');
  for (const img of images.values()) img.style.width = '';
  renderInfo();
  if (f.kind === 'video') showVideo(f); else showImage(f);
  clearTimeout(slow);
  slow = setTimeout(preload, repeat ? 150 : 0); // don't thrash while a key is held down
  clearTimeout(posTimer);
  posTimer = setTimeout(() => api('/api/position', { key: f.key }).catch(() => {}), 600);
}

// ================= tagging =================
let saving = Promise.resolve(); // one at a time, so two quick changes to a photo can't arrive in the wrong order
const setTags = guard(async (ids, advance) => {
  const f = view[cur];
  if (!f) return;
  const before = idsOf(f);
  const put = (list) => { if (list.length) S.assigned[f.key] = list; else delete S.assigned[f.key]; paint(f); renderSide(); renderPill(); drawTicks(); };
  const same = before.length === ids.length && ids.every((id) => before.includes(id));
  if (!same) put(ids);
  if (advance) go(cur + 1);
  if (same) return;
  const job = saving.then(() => api('/api/tag', { key: f.key, tags: ids }));
  saving = job.catch(() => {});
  try { await job; } catch (e) { put(before); throw e; }
});
// Tags add up, with two exceptions: a tag set to 唯一 (like delete) never goes together with another, and choosing a folder settles "待選".
function plus(ids, id) {
  if (ids.includes(id)) return ids;
  return tagById(id)?.single ? [id] : [...ids.filter((x) => x !== PENDING.id && !tagById(x)?.single), id];
}
const addTag = (id, advance = S.advance) => setTags(plus(idsOf(view[cur]), id), advance);
function toggleTag(id) { // letter keys: press again to take the tag off
  const ids = idsOf(view[cur]);
  return ids.includes(id) ? setTags(ids.filter((x) => x !== id), false) : addTag(id);
}

// ================= folder menu (→) =================
// → gives the default folder and stays on the photo; → again opens this menu to tick folders, until ← closes it.
let menu = null; // { items, at, keys: { ArrowLeft, Escape, Backspace }, ticks: true when folders are ticked on and off }
function closeMenu() { menu = null; $('menu').hidden = true; }
function moveMenu(at) {
  const opts = [...$('menu').querySelectorAll('.opt')];
  menu.at = (at + opts.length) % opts.length;
  opts.forEach((o, i) => { o.classList.toggle('on', i === menu.at); o.setAttribute('aria-selected', i === menu.at); });
  opts[menu.at].scrollIntoView({ block: 'nearest' });
}
const pickMenu = guard(async (i) => { const it = menu.items[i]; closeMenu(); await it.run(); });
// Choosing a line: ticks it on or off and stays open, or (in a menu with one answer) takes it and closes.
function useMenu(i, off) { // off: only ever take the tick away
  const { id } = menu.items[i];
  if (!menu.ticks || !id) return off ? undefined : pickMenu(i);
  moveMenu(i);
  const ids = idsOf(view[cur]);
  if (ids.includes(id)) setTags(ids.filter((x) => x !== id), false);
  else if (!off) setTags(plus(ids, id), false);
}
function drawTicks() {
  if (!menu?.ticks) return;
  const ids = idsOf(view[cur]);
  $('menu').querySelectorAll('.opt').forEach((o, i) => {
    const t = o.querySelector('.tick'), yes = ids.includes(menu.items[i].id);
    t.classList.toggle('yes', yes); t.textContent = yes ? '✓' : '';
  });
}
// extra: items after the folders. keys: what ←, Esc and ⌫ do besides closing. hint: the line at the bottom.
// ticks: show the photo's tags as ticks. Without it the menu has one answer, given to choose(id).
function openMenu({ title, at, extra = [], keys = {}, hint, choose, ticks }) {
  const again = () => openMenu({ title, at, extra, keys, hint, choose, ticks });
  const items = [
    ...S.tags.map((t) => ({ id: t.id, name: t.name, sub: t.path, color: t.color, keys: t.keys, note: ticks && t.single ? '唯一' : '', run: () => choose(t.id) })),
    { name: '選擇其他資料夾…', sub: '加到標籤清單，之後也能直接選', run: async () => {
      const dir = await pick('tag', S.base);
      if (!dir) return again();
      const { id } = await api('/api/addtag', { dir });
      await load();
      if (!ticks) return choose(id);
      setTags(plus(idsOf(view[cur]), id), false);
      again();
    } },
    ...extra,
  ];
  const list = el('div', 'list');
  items.forEach((it, i) => {
    const o = el('div', 'opt'), dot = el('span', 'dot'), d = el('div', '', it.name);
    o.setAttribute('role', 'option');
    dot.style.background = it.color || 'transparent';
    if (it.sub) { const s = el('small', '', it.sub); s.title = it.sub; d.append(s); }
    if (ticks) { const t = el('span', 'tick'); if (!it.id) t.style.visibility = 'hidden'; o.append(t); }
    o.append(dot, d);
    if (it.note) o.append(el('small', 'note', it.note));
    for (const k of it.keys || []) if (k !== 'Backspace') o.append(el('kbd', '', keyLabel(k))); // ⌫ takes ticks away in this menu
    o.onmousemove = () => { if (menu && menu.at !== i) moveMenu(i); };
    o.onclick = () => useMenu(i);
    list.append(o);
  });
  const m = $('menu');
  m.replaceChildren(el('b', '', title), list, el('small', 'keys', hint));
  if (ticks) { const b = el('button', 'primary done', '完成'); b.onclick = closeMenu; m.append(b); }
  m.hidden = false;
  menu = { items, at: 0, keys, ticks };
  drawTicks();
  // Next to the current thumbnail, kept inside the window.
  const r = cells[cur].getBoundingClientRect();
  m.style.left = `${Math.max(12, Math.min(r.right + 14, innerWidth - m.offsetWidth - 12))}px`;
  m.style.top = `${Math.max(12, Math.min(r.top, innerHeight - m.offsetHeight - 12))}px`;
  moveMenu(Math.max(0, S.tags.findIndex((t) => t.id === at)));
}
function menuKey(ev) {
  const act = ev.key === 'Delete' ? 'Backspace' : ev.key;
  if (act === 'ArrowDown') moveMenu(menu.at + 1);
  else if (act === 'ArrowUp') moveMenu(menu.at - 1);
  else if (ev.repeat) return; // a held key must not run through the menu
  else if (act === 'Enter' || act === ' ') useMenu(menu.at);
  else if (act === 'Backspace' && menu.ticks) useMenu(menu.at, true);
  else if (['ArrowLeft', 'Escape', 'Backspace'].includes(act)) { const fn = menu.keys[act]; closeMenu(); fn?.(); }
  else { const i = menu.items.findIndex((it) => it.keys?.includes(shortcutOf(ev))); if (i >= 0) useMenu(i); }
}
document.addEventListener('mousedown', (e) => { if (menu && !$('menu').contains(e.target)) closeMenu(); });

function pressRight() {
  const f = view[cur];
  if (!f) return;
  if (idsOf(f).length) {
    return openMenu({ title: '放到哪些資料夾？', at: idsOf(f)[0], ticks: true, hint: '↑ ↓ 移動　↩ 打勾或取消打勾　⌫ 取消打勾　← 完成，回到照片' });
  }
  if (S.first === 'later') return addTag(PENDING.id, false);
  if (S.first) return addTag(S.first, false);
  const first = async (tag, mark) => { await api('/api/first', { tag }); S.first = tag; renderSide(); await addTag(mark, false); };
  const later = guard(() => first('later', PENDING.id));
  openMenu({ title: '按 → 預設放進哪個資料夾？', choose: (id) => first(id, id),
    extra: [{ name: '之後再選', sub: '先標記起來，開始整理時再決定', run: later }],
    hint: '↑ ↓ 選擇　↩ 確認　← 之後再選　⌫ 取消。之後可在「編輯…」更改。', keys: { ArrowLeft: later, Escape: later } });
}

// ================= confirm dialog (transfer + trash) =================
let busy = false;
// `stop`: lets 取消 stop the work while it runs. `now`: start without waiting for a click. `run` may return what to do after reloading.
function ask({ title, yes, red, modes, render, run, stop, now }) {
  $('cTitle').textContent = title;
  $('cMode').hidden = !modes;
  $('cYes').className = `primary${red ? ' red' : ''}`;
  $('cYes').disabled = $('cNo').disabled = false;
  $('cProg').hidden = true;
  let mode = S.mode;
  const draw = () => {
    for (const b of $('cMode').children) b.classList.toggle('on', b.dataset.m === mode);
    $('cSub').textContent = render(mode);
    $('cYes').textContent = yes(mode);
  };
  for (const b of $('cMode').children) b.onclick = () => { if (!busy) { mode = b.dataset.m; draw(); } };
  $('cNo').onclick = () => { if (busy) stop?.(); else $('confirm').close(); };
  $('cYes').onclick = async () => {
    if (busy) return;
    busy = true;
    $('cYes').disabled = true;
    $('cNo').disabled = !stop;
    $('cProg').hidden = false;
    $('cProg').removeAttribute('value');
    const poll = setInterval(() => api('/api/progress').then((p) => { if (p.total) { $('cProg').max = p.total; $('cProg').value = p.done; } }).catch(() => {}), 400);
    let after;
    try { after = await run(mode); } catch (e) { toast(e.message, true); }
    clearInterval(poll);
    busy = false;
    $('confirm').close();
    if (cut) return; // the editor is still open because saving failed: keep the edits
    await load().catch((e) => toast(e.message, true));
    after?.();
  };
  draw();
  $('confirm').showModal();
  $('cYes').focus();
  if (now) $('cYes').click();
}
$('confirm').addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });

function askTransfer() {
  const waiting = keysOf(PENDING.id).length;
  if (waiting) {
    if (!view.length) { filter = 'all'; from = ''; kind = 'all'; build(); } // the menu sits next to a photo
    return openMenu({ title: `${waiting} 張還沒選資料夾，要放到哪裡？`, hint: '↑ ↓ 選擇　↩ 確認　← 先不整理。之後按 → 也會放進這裡。',
      choose: async (tag) => { await api('/api/first', { tag }); await load(); askTransfer(); } });
  }
  const plan = {};
  for (const t of S.tags) { const n = keysOf(t.id); if (n.length) plan[t.id] = n; }
  const all = Object.values(plan).flat(), total = new Set(all).size;
  if (!total) return;
  const several = S.files.filter((f) => idsOf(f).length > 1).length;
  const note = several ? `有 ${several} 張選了多個資料夾，每個資料夾各放一份。` : '';
  $('cList').replaceChildren(...S.tags.filter((t) => plan[t.id]).map((t) => {
    const l = el('div', 'line'), dot = el('span', 'dot'), d = el('div', '', t.name);
    dot.style.background = t.color;
    d.append(el('small', '', t.path + (t.exists ? '' : '（會建立新資料夾）')));
    l.append(dot, d, el('b', '', `${plan[t.id].length} 張`));
    return l;
  }));
  ask({
    title: `整理 ${total} 張照片？`, modes: true,
    yes: (m) => (m === 'move' ? `移動 ${total} 張` : `拷貝 ${total} 張`),
    render: (m) => note + (m === 'move' ? '照片會從原本的資料夾移到下面的資料夾。' : '原本的照片會留著，另外拷貝一份到下面的資料夾。'),
    run: async (mode) => {
      const { results } = await api('/api/transfer', { mode, plan });
      const by = new Map(); // photo -> its worst result: error, then done, then exists
      const rank = { error: 2, done: 1, exists: 0 };
      for (const r of results) if (!by.has(r.key) || rank[r.status] > rank[by.get(r.key)]) by.set(r.key, r.status);
      const n = (s) => [...by.values()].filter((x) => x === s).length;
      const bad = results.find((r) => r.status === 'error');
      const same = n('exists') ? `，${n('exists')} 張資料夾裡已經有了（原檔保留）` : '';
      if (bad) toast(`完成 ${n('done')} 張${same}；${n('error')} 張失敗：${bad.error}`, true);
      else toast(`已${mode === 'move' ? '移動' : '拷貝'} ${n('done')} 張${same}`);
    },
  });
}

function askTrash(keys) {
  const one = keys.length === 1 && S.files.find((f) => f.key === keys[0]);
  if (!keys.length || !(S.mac || S.win)) return;
  $('cList').replaceChildren();
  ask({
    title: one ? `把這張移到${BIN}？` : `把 ${keys.length} 張移到${BIN}？`, red: true,
    yes: () => `移到${BIN}`,
    render: () => `${one ? `${one.name}${S.sources.length > 1 ? `（${sourceOf(one).name}）` : ''}。` : ''}清空${BIN}之前，都可以從${BIN}放回原處。`,
    run: async () => {
      const r = await api('/api/trash', { keys });
      if (r.failed) toast(`${r.trashed} 張已移到${BIN}，${r.failed} 張失敗${r.error ? `：${r.error}` : ''}`, true);
      else toast(`${r.trashed} 張已移到${BIN}`);
    },
  });
}

// ================= video editor =================
// The timeline shows the original. `keep` is null until something is kept or cut, then the pieces that stay.
// A selection alone already counts as "only this part", so the simplest edit is: drag, save.
let cut = null; // { f, v, dur, sel: [start, end] | null, keep: [[start, end], ...] | null, past: [], raf }
const clock = (t) => `${Math.floor(t / 60)}:${(Math.floor(t * 10 + 1e-6) / 10 % 60).toFixed(1).padStart(4, '0')}`;
const lengthOf = (list) => list.reduce((n, [a, b]) => n + b - a, 0);
const kept = () => cut.keep || (cut.sel ? [cut.sel] : [[0, cut.dur]]);
const MIN_PIECE = 0.1;

function without(list, [a, b]) {
  return list.flatMap(([s, e]) => [[s, Math.min(e, a)], [Math.max(s, b), e]].filter(([x, y]) => y - x >= MIN_PIECE));
}
function joined(list) {
  const out = [];
  for (const [a, b] of [...list].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + 0.02) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}
function openCut() {
  const f = view[cur], v = $('stage').querySelector('video');
  if (cut || !f || f.kind !== 'video') return;
  if (!v || !(v.duration > 0) || !Number.isFinite(v.duration)) return toast('影片還在準備，等一下再試');
  if (!S.canCut) return toast('Windows 要先安裝 ffmpeg 才能剪輯：在終端機執行 winget install ffmpeg，再重新啟動', true);
  v.pause();
  v.controls = false;
  v.onclick = () => playCut();
  cut = { f, v, dur: v.duration, sel: null, keep: null, past: [], raf: 0 };
  document.body.classList.add('cutting');
  $('cut').hidden = false;
  $('cReplace').hidden = !/\.(mov|mp4|m4v)$/i.test(f.name);
  drawCut();
  film(cut);
  const tick = () => {
    if (!cut) return;
    const t = v.currentTime;
    if (cut.keep && !v.paused) { // play what the result will look like
      const next = cut.keep.find(([, b]) => t < b - 0.02);
      if (!next) { v.pause(); v.currentTime = cut.keep.at(-1)[1]; } else if (t < next[0] - 0.02 && !v.seeking) v.currentTime = next[0];
    }
    $('head').style.left = `${(Math.min(t, cut.dur) / cut.dur) * 100}%`;
    $('cTime').textContent = `${clock(t)} / ${clock(cut.dur)}`;
    $('cPlay').textContent = v.paused ? '▶' : '❚❚';
    cut.raf = requestAnimationFrame(tick);
  };
  tick();
}
function closeCut() {
  if (!cut) return;
  const { v, raf } = cut;
  cancelAnimationFrame(raf);
  cut = null;
  v.controls = true;
  v.onclick = null;
  document.body.classList.remove('cutting');
  $('cut').hidden = true;
}
async function film(mine) { // small frames along the timeline, from a second copy of the video
  const c = $('film'), box = $('line').getBoundingClientRect(), x = c.getContext('2d');
  c.width = box.width * devicePixelRatio; c.height = box.height * devicePixelRatio;
  const v = el('video');
  v.muted = true; v.preload = 'auto'; v.src = mine.v.currentSrc;
  const seek = (t) => new Promise((ok, no) => { v.onseeked = ok; v.onerror = no; v.currentTime = t; });
  try {
    await new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = no; });
    const w = Math.max(30, box.height * (v.videoWidth / v.videoHeight)), n = Math.ceil(box.width / w);
    for (let i = 0; i < n && cut === mine; i++) {
      await seek(Math.min(mine.dur - 0.05, ((i + 0.5) / n) * mine.dur));
      if (cut === mine) x.drawImage(v, i * w * devicePixelRatio, 0, w * devicePixelRatio, c.height);
    }
  } catch { /* the plain grey timeline works too */ }
  v.removeAttribute('src'); v.load();
}
function drawCut() {
  const { sel, keep, dur, past } = cut, pct = (t) => `${(t / dur) * 100}%`;
  $('sel').hidden = !sel;
  if (sel) { $('sel').style.left = pct(sel[0]); $('sel').style.width = pct(sel[1] - sel[0]); }
  const gone = keep ? [...keep, [dur, dur]].map(([a], i) => [i ? keep[i - 1][1] : 0, a]).filter(([a, b]) => b - a > 0.001) : [];
  $('gone').replaceChildren(...gone.map(([a, b]) => { const g = el('i'); g.style.left = pct(a); g.style.width = pct(b - a); return g; }));
  const len = lengthOf(kept()), changed = dur - len > 0.05;
  $('cLen').textContent = changed ? `剪輯後 ${clock(len)}` : '';
  $('cHint').textContent = sel ? `選取 ${clock(sel[0])} – ${clock(sel[1])}（${(sel[1] - sel[0]).toFixed(1)} 秒）` : keep ? '灰色的部分不會存進去。可以繼續拖拉選下一段。' : '在下面拖拉選一段，或播放時按 I 設開頭、O 設結尾';
  $('cKeep').disabled = $('cDrop').disabled = !sel;
  $('cUndo').disabled = !past.length;
  $('cSave').disabled = $('cReplace').disabled = !changed;
}
function editCut(drop) {
  const { sel, keep, dur } = cut;
  if (!sel) return;
  const next = drop ? without(keep || [[0, dur]], sel) : joined([...(keep || []), sel]);
  if (!next.length) return toast('這樣整部影片都刪掉了', true);
  cut.past.push(keep);
  cut.keep = next;
  cut.sel = null;
  drawCut();
}
function undoCut() { if (cut.past.length) { cut.keep = cut.past.pop(); cut.sel = null; drawCut(); } }
function markCut(end) { // I / O: start or end of the selection at the playhead
  const t = Math.min(cut.v.currentTime, cut.dur), s = cut.sel;
  const a = end ? (s && s[0] < t ? s[0] : 0) : t, b = end ? t : s && s[1] > t ? s[1] : cut.dur;
  if (b - a >= MIN_PIECE) { cut.sel = [a, b]; drawCut(); }
}
function playCut() {
  const { v, keep } = cut;
  if (!v.paused) return v.pause();
  const end = keep ? keep.at(-1)[1] : cut.dur;
  if (v.currentTime >= end - 0.05) v.currentTime = keep ? keep[0][0] : 0;
  v.play().catch(() => {});
}
const timeAt = (e) => { const r = $('line').getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * cut.dur; };
$('line').onpointerdown = (e) => {
  if (!cut || e.button) return;
  const edge = e.target.dataset.e;
  // Dragging an edge keeps the other one still; dragging elsewhere starts a new selection there.
  const from = edge ? cut.sel[edge === '0' ? 1 : 0] : timeAt(e), x = e.clientX;
  let moved = !!edge;
  cut.v.pause();
  if (!edge) cut.v.currentTime = from;
  $('line').setPointerCapture(e.pointerId);
  $('line').onpointermove = (m) => {
    if (!cut || (!moved && Math.abs(m.clientX - x) < 4)) return;
    moved = true;
    const t = timeAt(m);
    if (Math.abs(t - from) >= MIN_PIECE) { cut.sel = [Math.min(from, t), Math.max(from, t)]; drawCut(); }
    if (!cut.v.seeking) cut.v.currentTime = t; // show the frame being chosen
  };
};
$('line').onlostpointercapture = () => { $('line').onpointermove = null; };
function saveCut(replace) {
  const { f } = cut, keep = kept(), len = lengthOf(keep);
  if (cut.dur - len <= 0.05) return;
  cut.v.pause();
  $('cList').replaceChildren();
  ask({
    title: replace ? '存回原檔？' : '正在存成新片段…', now: !replace,
    yes: () => (replace ? '存回原檔' : '儲存中'),
    render: () => (replace ? `${f.name} 會變成 ${clock(len)} 的版本，檔名和標籤不變。原本 ${clock(cut.dur)} 的影片會移到${BIN}，清空前都可以找回來。` : `${f.name} 不會改變，新片段會放在同一個資料夾。`),
    stop: () => api('/api/cut/cancel', {}).catch(() => {}),
    run: async () => {
      const r = await api('/api/cut', { key: f.key, keep, replace });
      closeCut();
      toast(replace ? `已存回 ${r.name}，原本的影片在${BIN}` : `已存成 ${r.name}`);
      return () => { const i = view.findIndex((x) => x.key === r.key); if (i >= 0) go(i); };
    },
  });
}
$('edit').onclick = openCut;
$('cPlay').onclick = playCut;
$('cKeep').onclick = () => editCut(false);
$('cDrop').onclick = () => editCut(true);
$('cUndo').onclick = undoCut;
$('cExit').onclick = closeCut;
$('cSave').onclick = () => saveCut(false);
$('cReplace').onclick = () => saveCut(true);
function cutKey(ev) {
  const k = ev.key, { v } = cut;
  if (ev.metaKey || ev.ctrlKey) { if (k.toLowerCase() !== 'z') return; undoCut(); }
  else if (k === ' ') { if (!ev.repeat) playCut(); }
  else if (k === 'ArrowLeft' || k === 'ArrowRight') { v.pause(); v.currentTime = Math.max(0, Math.min(cut.dur, v.currentTime + (k === 'ArrowLeft' ? -1 : 1) * (ev.shiftKey ? 1 : 1 / 30))); }
  else if (ev.repeat) { /* held keys only play and move */ }
  else if (ev.code === 'KeyI') markCut(false);
  else if (ev.code === 'KeyO') markCut(true);
  else if (k === 'Enter') editCut(false);
  else if (k === 'Backspace' || k === 'Delete') editCut(true);
  else if (k === 'Escape') { if (cut.sel) { cut.sel = null; drawCut(); } else if (cut.keep) toast('還有沒存的剪輯。要離開請按「取消」。'); else closeCut(); }
  ev.preventDefault(); ev.stopPropagation(); // nothing here may tag or trash the video
}

// ================= settings =================
let draft = null; // { base, tags, first: the tag → gives }
let waiting = null; // tag whose shortcut is being recorded
const COLORS = ['#34a853', '#0071e3', '#af52de', '#ff6ba9', '#00a3a3', '#a2845e'];
function renderSettings() {
  $('basePath').textContent = draft.base;
  $('tagRows').replaceChildren(...draft.tags.map((t) => {
    const r = el('div', 'row');
    const color = el('input'); color.type = 'color'; color.value = t.color; color.title = '顏色'; color.oninput = () => (t.color = color.value);
    const key = el('div', 'keyset');
    key.append(...t.keys.map((k) => {
      const b = el('button', 'key', keyLabel(k));
      b.type = 'button'; b.title = '點一下移除這個快速鍵'; b.setAttribute('aria-label', `移除快速鍵 ${keyLabel(k)}`);
      b.onclick = () => { t.keys = t.keys.filter((x) => x !== k); renderSettings(); };
      return b;
    }));
    const more = el('button', `key add${waiting === t ? ' wait' : ''}`, waiting === t ? '按一鍵' : '＋');
    more.type = 'button'; more.title = '點一下，再按想用的英文字母、數字或刪除鍵。可以設好幾個';
    more.onclick = () => { waiting = waiting === t ? null : t; $('setError').textContent = ''; renderSettings(); };
    key.append(more);
    const arrow = el('button', `arrow${draft.first === t ? ' on' : ''}`, '→');
    arrow.type = 'button'; arrow.title = '按 → 時放進這個資料夾'; arrow.setAttribute('aria-pressed', draft.first === t);
    arrow.onclick = () => { draft.first = t; renderSettings(); };
    const name = el('input'); name.type = 'text'; name.value = t.name; name.placeholder = '標籤名稱'; name.spellcheck = false;
    const dir = el('button', 'dir'); dir.type = 'button';
    const showDir = () => { dir.textContent = t.dir ? `📁 ${baseName(t.dir)}` : `📁 ${baseName(draft.base)}/${t.name || '…'}`; dir.title = `${t.dir || `${draft.base}/${t.name}`}\n點一下選擇其他資料夾`; };
    name.oninput = () => { t.name = name.value; showDir(); };
    showDir();
    dir.onclick = guard(async () => {
      if (t.dir) { t.dir = ''; return showDir(); } // second click goes back to the automatic folder
      const p = await pick('tag', draft.base);
      if (p) { t.dir = p; if (!t.name.trim()) t.name = name.value = baseName(p); showDir(); }
    });
    const single = el('button', 'single');
    single.type = 'button';
    const showSingle = () => { single.textContent = t.single ? '唯一' : '可複選'; single.classList.toggle('on', t.single); single.title = t.single ? '唯一：貼上它會拿掉其他標籤。點一下改成可複選' : '可複選：可以和其他標籤一起貼。點一下改成唯一'; };
    single.onclick = () => { t.single = !t.single; showSingle(); };
    showSingle();
    const del = el('button', 'del', '✕'); del.type = 'button'; del.title = '刪除這個標籤（不會刪除資料夾）';
    del.onclick = () => { draft.tags = draft.tags.filter((x) => x !== t); renderSettings(); };
    r.append(dragHandle(r, t), color, key, arrow, name, single, dir, del);
    return r;
  }));
}
// Drag a row (or focus its handle and press ↑ ↓) to change the order of the tags.
function dragHandle(row, t) {
  const h = el('button', 'grip', '⠿');
  h.type = 'button'; h.title = '拖拉可以換順序'; h.setAttribute('aria-label', `移動「${t.name}」的順序，按上下鍵`);
  // Only the neighbour moves in the page: moving the dragged row itself would end the drag.
  const step = (d) => {
    const other = d < 0 ? row.previousElementSibling : row.nextElementSibling;
    if (!other) return false;
    if (d < 0) row.after(other); else row.before(other);
    const i = draft.tags.indexOf(t);
    [draft.tags[i], draft.tags[i + d]] = [draft.tags[i + d], draft.tags[i]];
    return true;
  };
  h.onpointerdown = (e) => { if (e.button) return; h.setPointerCapture(e.pointerId); row.classList.add('moving'); };
  h.onpointermove = (e) => {
    if (!h.hasPointerCapture(e.pointerId)) return;
    const mid = (x) => { const b = x.getBoundingClientRect(); return b.top + b.height / 2; };
    while (row.previousElementSibling && e.clientY < mid(row.previousElementSibling)) step(-1);
    while (row.nextElementSibling && e.clientY > mid(row.nextElementSibling)) step(1);
  };
  h.onlostpointercapture = () => row.classList.remove('moving');
  h.onkeydown = (e) => { const d = { ArrowUp: -1, ArrowDown: 1 }[e.key]; if (d) { e.preventDefault(); step(d); } };
  return h;
}
function openSettings() {
  draft = { base: S.base, tags: S.tags.map(({ id, keys, name, color, dir, single }) => ({ id, keys, name, color, dir, single })) };
  draft.first = draft.tags.find((t) => t.id === S.first);
  waiting = null;
  $('setError').textContent = '';
  renderSettings();
  $('settings').showModal();
}
$('addTag').onclick = () => {
  const t = { id: '', keys: [], name: '', dir: '', single: false, color: COLORS[draft.tags.length % COLORS.length] };
  draft.tags.push(t);
  waiting = t;
  renderSettings();
};
$('pickBase').onclick = guard(async () => { const p = await pick('base', draft.base); if (p) { draft.base = p; renderSettings(); } });
$('setCancel').onclick = () => $('settings').close();
$('setSave').onclick = async () => {
  try { await api('/api/settings', { ...draft, first: draft.first ? draft.tags.indexOf(draft.first) : null }); $('settings').close(); await load(); toast('已儲存'); }
  catch (e) { $('setError').textContent = e.message; }
};

// ================= Finder =================
async function pick(what, initial) {
  $('veil').hidden = false;
  const open = document.querySelector('dialog[open]');
  if (open) open.append($('veil')); // a modal dialog covers everything outside it
  try { return (await api('/api/pick', { what, initial })).path || null; }
  finally { $('veil').hidden = true; document.body.append($('veil')); }
}
const pickSource = (what) => guard(async () => { if (await pick(what)) { back = null; await load(); } });
$('pickFolder').onclick = pickSource('folder');
$('pickFiles').onclick = pickSource('files');
$('back').onclick = guard(async () => { await api('/api/open', back); back = null; await load(); });
$('reload').onclick = guard(async () => { await load(); toast('已重新讀取'); });
for (const f of document.forms) f.onsubmit = (e) => e.preventDefault(); // Enter in a text field must not close a dialog
$('editTags').onclick = openSettings;
for (const b of $('kinds').children) b.onclick = () => { kind = b.dataset.k; build(view[cur]?.key, view[cur]); };
for (const b of $('sorts').children) b.onclick = guard(async () => {
  S.sort = b.dataset.s;
  S.files.sort(order());
  build(view[cur]?.key, view[cur]);
  await api('/api/sort', { sort: S.sort });
});
$('advance').onchange = guard(async () => { S.advance = $('advance').checked; await api('/api/advance', { on: S.advance }); });
$('apply').onclick = askTransfer;
$('bulkTrash').onclick = () => askTrash(bulkKeys());
$('trash').onclick = () => view[cur] && askTrash([view[cur].key]);
$('reveal').onclick = guard(async () => { await api('/api/reveal', { key: view[cur].key }); });

// ================= drag and drop =================
// Dropping only chooses what to browse: no file is moved. The server works out the real paths.
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
const canDrop = () => !document.querySelector('dialog[open]') && $('veil').hidden && !menu && !cut;
let dropTimer = 0;
const hideDrop = () => { clearTimeout(dropTimer); $('drop').hidden = true; };
addEventListener('dragstart', (e) => e.preventDefault()); // our own thumbnails are not something to drop
addEventListener('dragover', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); // without this the browser would open the file and leave the app
  e.dataTransfer.dropEffect = canDrop() ? 'copy' : 'none';
  if (!canDrop()) return;
  $('drop').hidden = false;
  clearTimeout(dropTimer);
  dropTimer = setTimeout(hideDrop, 600); // dragover repeats while the pointer is inside; silence means it left
});
addEventListener('drop', guard(async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  hideDrop();
  if (!canDrop()) return;
  // The lists are emptied as soon as this handler waits, so read them first.
  const items = [...e.dataTransfer.items].filter((i) => i.kind === 'file').map((i) => ({ entry: i.webkitGetAsEntry?.(), file: i.getAsFile() }));
  const inside = (dir) => new Promise((res) => dir.createReader().readEntries((l) => res(l.map((x) => x.name)), () => res([])));
  const folders = await Promise.all(items.filter((i) => i.entry?.isDirectory).map(async ({ entry }) => ({ name: entry.name, sample: S.mac ? [] : (await inside(entry)).slice(0, 40) })));
  const files = items.filter((i) => i.file && !i.entry?.isDirectory).map(({ file }) => ({ name: file.name, size: file.size }));
  if (!folders.length && !files.length) throw new Error('請拖曳資料夾或照片');
  toast('正在打開…');
  await api('/api/drop', { folders, files });
  back = null;
  await load();
  toast(`已選擇${S.sources.length > 1 ? ` ${S.sources.length} 個資料夾` : `「${S.sources[0].name}」`}，共 ${S.files.length} 個項目`);
}));

// ================= keyboard =================
// Letters are read from the physical key, so shortcuts also work while a Chinese input method is on.
function shortcutOf(ev) {
  if (ev.key === 'Backspace' || ev.key === 'Delete') return 'Backspace';
  const m = /^(?:Key([A-Z])|(?:Digit|Numpad)(\d))$/.exec(ev.code);
  return m ? (m[1] || m[2]).toLowerCase() : '';
}
window.addEventListener('keydown', (ev) => {
  if (cut && !document.querySelector('dialog[open]')) return cutKey(ev);
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if ($('settings').open && waiting) {
    ev.preventDefault(); ev.stopPropagation();
    if (ev.key === 'Escape') waiting = null;
    else {
      const k = shortcutOf(ev);
      if (!k) { $('setError').textContent = '請用英文字母、數字或刪除鍵'; return; }
      const other = draft.tags.find((t) => t !== waiting && t.keys.includes(k));
      if (other) { $('setError').textContent = `${keyLabel(k)} 已經給「${other.name}」用了`; return; }
      if (!waiting.keys.includes(k)) waiting.keys = [...waiting.keys, k];
      waiting = null; $('setError').textContent = '';
    }
    return renderSettings();
  }
  if (document.querySelector('dialog[open]') || !$('veil').hidden) return;
  if (menu) { ev.preventDefault(); ev.stopPropagation(); return menuKey(ev); }
  const video = $('stage').querySelector('video');
  const letter = shortcutOf(ev), tag = letter && S.tags.find((t) => t.keys.includes(letter));
  if (video && ev.shiftKey && /^Arrow(Left|Right)$/.test(ev.key)) video.currentTime += ev.key === 'ArrowLeft' ? -3 : 3;
  else if (ev.key === 'ArrowDown') go(cur + 1, ev.repeat);
  else if (ev.key === 'ArrowUp') go(cur - 1, ev.repeat);
  else if (ev.key === 'PageDown') go(cur + 10, ev.repeat);
  else if (ev.key === 'PageUp') go(cur - 10, ev.repeat);
  else if (ev.key === 'Home') go(0);
  else if (ev.key === 'End') go(view.length - 1);
  else if (ev.key === 'ArrowLeft') { if (!ev.repeat) setTags([], false); }
  else if (ev.key === 'ArrowRight') { if (!ev.repeat) pressRight(); }
  else if (ev.key === ' ') { if (video) (video.paused ? video.play().catch(() => {}) : video.pause()); else toggleZoom(); }
  else if (letter === 'Backspace' && !tag) { if (!ev.repeat && view[cur]) askTrash([view[cur].key]); }
  else if (ev.key === 'Enter' && video) { if (!ev.repeat) openCut(); }
  else if (tag) { if (!ev.repeat) toggleTag(tag.id); }
  else return;
  ev.preventDefault(); ev.stopPropagation();
}, true); // capture: beat the <video> element's own arrow keys
// Clicking a button or video moves focus there; give it back so the space bar keeps meaning "play".
document.addEventListener('mouseup', () => setTimeout(() => { if (!document.querySelector('dialog[open]')) document.activeElement?.blur(); }, 0));

load().catch((e) => message('無法啟動', e.message));
