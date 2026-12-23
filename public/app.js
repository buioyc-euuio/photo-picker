'use strict';
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const keyLabel = (k) => (k === 'ArrowRight' ? '→' : k ? k.toUpperCase() : '按鍵');
const fmtSize = (b) => (b >= 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const pad = (n) => String(n).padStart(2, '0');
const dayOf = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const timeOf = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const baseName = (p) => (p || '').split(/[/\\]/).filter(Boolean).pop() || p;

let S = { tags: [], files: [], assigned: {} }; // last state from the server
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
const fileUrl = (kind, f) => `/${kind}?d=${S.srcId}&t=${f.time}-${f.size}&name=${encodeURIComponent(f.name)}`;
const tagById = (id) => S.tags.find((t) => t.id === id);
const tagOf = (f) => f && tagById(S.assigned[f.name]);
const namesOf = (id) => S.files.filter((f) => S.assigned[f.name] === id).map((f) => f.name);
const openTag = () => S.tags.find((t) => t.path.toLowerCase() === (S.source || '').toLowerCase()); // the tag whose folder is being browsed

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
  if (oldSrc !== S.srcId) { filter = 'all'; images.clear(); }
  $('pickFiles').hidden = !S.mac && !S.win;
  BIN = S.win ? '資源回收筒' : '垃圾桶';
  $('delKey').textContent = S.mac ? '⌫' : 'Del';
  for (const e of document.querySelectorAll('[data-bin]')) e.textContent = `移到${BIN}`;
  $('reveal').textContent = S.mac ? '在 Finder 中顯示' : '在檔案總管中顯示';
  $('srcName').textContent = S.missing ? '' : baseName(S.source);
  $('srcName').title = S.source || '';
  $('srcInfo').textContent = S.missing ? '' : `${S.files.length} 個項目${S.partial ? '（已選範圍）' : ''}${S.hidden ? `，另有 ${S.hidden} 張 HEIC 只能在 Mac 上看` : ''}`;
  $('back').hidden = !(openTag() && back);
  build(oldSrc === S.srcId && old ? old.name : S.last, old);
}

function build(keep, near) {
  for (const b of $('kinds').children) b.classList.toggle('on', b.dataset.k === kind);
  view = S.files.filter((f) => kind === 'all' || f.kind === kind).filter((f) => filter === 'all' || (filter === 'none' ? !S.assigned[f.name] : S.assigned[f.name] === filter));
  const frag = document.createDocumentFragment();
  let day = '';
  cells = view.map((f, i) => {
    if (dayOf(f.time) !== day) frag.append(el('div', 'day', (day = dayOf(f.time))));
    const c = el('div', 'th');
    c.title = f.name;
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
    if (f.kind === 'video') c.append(el('span', 'v', '▶'));
    c.onclick = () => go(i);
    frag.append(c);
    paint(f, c);
    return c;
  });
  $('strip').replaceChildren(frag);
  let i = view.findIndex((f) => f.name === keep);
  if (i < 0 && near) i = view.findIndex((f) => f.time >= near.time); // current photo is gone: next one in time
  if (i < 0 && near) i = view.length - 1;
  cur = -1;
  renderSide();
  if (view.length) go(Math.max(0, i)); else showEmpty();
}

function paint(f, c = cells[view.indexOf(f)]) {
  if (!c) return;
  c.querySelector('.k')?.remove();
  const t = tagOf(f);
  if (t) { const k = el('span', 'k', keyLabel(t.key)); k.style.background = t.color; c.append(k); }
}

// ================= sidebar + toolbar =================
function sideItem(id, name, n, tag) {
  const d = el('div', `item${filter === id ? ' on' : ''}`);
  if (tag) { const dot = el('span', 'dot'); dot.style.background = tag.color; d.append(dot); }
  d.append(el('span', 'nm', name));
  if (tag) d.append(el('kbd', '', keyLabel(tag.key)));
  d.append(el('span', 'n', n));
  d.onclick = () => { filter = id; build(view[cur]?.name, view[cur]); };
  return d;
}
function renderSide() {
  const tagged = Object.keys(S.assigned).length;
  const shown = S.files.filter((f) => kind === 'all' || f.kind === kind);
  $('filters').replaceChildren(sideItem('all', '全部', shown.length), sideItem('none', '未標記', shown.filter((f) => !S.assigned[f.name]).length));
  $('tags').replaceChildren(...S.tags.flatMap((t) => {
    const out = [sideItem(t.id, t.name, namesOf(t.id).length, t)];
    if (t.count) {
      const b = el('button', 'link dest', `📁 資料夾裡有 ${t.count}`);
      b.title = `瀏覽 ${t.path}`;
      b.onclick = guard(async () => {
        if (!openTag() && !S.missing) back = { path: S.source, names: S.partial ? S.files.map((f) => f.name) : null };
        await api('/api/open', { path: t.path });
        await load();
      });
      out.push(b);
    }
    return out;
  }));
  $('apply').disabled = !tagged;
  $('apply').textContent = tagged ? `開始整理 ${tagged} 張` : '開始整理';
  const n = bulkNames().length;
  $('bulkTrash').hidden = !n;
  $('bulkTrash').textContent = `這 ${n} 張移到${BIN}`;
}
// Bulk trash is offered only where the set is unambiguous: one tag, or everything in a tag's folder.
function bulkNames() {
  if (tagById(filter)) return namesOf(filter);
  return openTag() && filter === 'all' && kind === 'all' ? S.files.map((f) => f.name) : [];
}

// ================= viewer =================
const images = new Map(); // name -> preloaded <img>
function image(f) {
  let img = images.get(f.name);
  if (!img) { img = new Image(); img.decoding = 'async'; img.alt = f.name; img.src = fileUrl('preview', f); images.set(f.name, img); }
  return img;
}
function preload() {
  const near = [0, 1, 2, 3, -1, 4, 5, 6, -2, 7, 8, 9, 10, 11, 12, -3, -4].map((d) => view[cur + d]).filter((f) => f && f.kind === 'image');
  const keep = new Set(near.map((f) => f.name));
  for (const [n, img] of images) if (!keep.has(n)) { img.removeAttribute('src'); images.delete(n); }
  near.forEach(image);
  if (S.readAhead) api('/api/prefetch', { names: view.slice(cur, cur + 40).map((f) => f.name) }).catch(() => {});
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
  if (S.missing) message(S.source ? '找不到上次的資料夾' : '選擇要整理的照片', S.source ? '硬碟可能沒接上。接上後按 ↻，或重新選擇。' : '按上方的「選擇資料夾…」，或用「選擇照片…」挑一段範圍。');
  else message('這裡沒有照片', filter === 'all' ? '這個資料夾沒有照片或影片。' : '左側點「全部」可以回到所有照片。');
  for (const id of ['pill', 'reveal', 'trash']) $(id).hidden = true;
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
      const { url } = await api('/api/transcode', { name: f.name });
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
  const t = tagOf(view[cur]);
  $('pill').hidden = !t;
  if (t) { $('pill').textContent = t.name; $('pill').style.background = t.color; }
}
function renderInfo() {
  const f = view[cur];
  renderPill();
  $('fname').textContent = f.name;
  $('meta').textContent = `${dayOf(f.time)} ${timeOf(f.time)} · ${fmtSize(f.size)} · ${cur + 1} / ${view.length}`;
  $('reveal').hidden = false;
  $('trash').hidden = !S.mac && !S.win;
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
  posTimer = setTimeout(() => api('/api/position', { name: f.name }).catch(() => {}), 600);
}

// ================= tagging =================
const setTag = guard(async (tag) => {
  const f = view[cur];
  if (!f) return;
  const next = () => { if (tag && S.advance) go(cur + 1); };
  if ((S.assigned[f.name] || null) === tag) return next();
  const before = S.assigned[f.name];
  const put = (id) => { if (id) S.assigned[f.name] = id; else delete S.assigned[f.name]; paint(f); renderSide(); renderPill(); };
  put(tag);
  next();
  try { await api('/api/tag', { name: f.name, tag }); } catch (e) { put(before); throw e; }
});

// ================= confirm dialog (transfer + trash) =================
let busy = false;
function ask({ title, yes, red, modes, render, run }) {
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
  $('cNo').onclick = () => $('confirm').close();
  $('cYes').onclick = async () => {
    if (busy) return;
    busy = true;
    $('cYes').disabled = $('cNo').disabled = true;
    $('cProg').hidden = false;
    $('cProg').removeAttribute('value');
    const poll = setInterval(() => api('/api/progress').then((p) => { if (p.total) { $('cProg').max = p.total; $('cProg').value = p.done; } }).catch(() => {}), 400);
    try { await run(mode); } catch (e) { toast(e.message, true); }
    clearInterval(poll);
    busy = false;
    $('confirm').close();
    await load().catch((e) => toast(e.message, true));
  };
  draw();
  $('confirm').showModal();
  $('cYes').focus();
}
$('confirm').addEventListener('cancel', (e) => { if (busy) e.preventDefault(); });

function askTransfer() {
  const plan = {};
  for (const t of S.tags) { const n = namesOf(t.id); if (n.length) plan[t.id] = n; }
  const total = Object.values(plan).flat().length;
  if (!total) return;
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
    render: (m) => (m === 'move' ? '照片會從原本的資料夾移到下面的資料夾。' : '原本的照片會留著，另外拷貝一份到下面的資料夾。'),
    run: async (mode) => {
      const { results } = await api('/api/transfer', { mode, plan });
      const n = (s) => results.filter((r) => r.status === s).length;
      const bad = results.find((r) => r.status === 'error');
      const same = n('exists') ? `，${n('exists')} 張資料夾裡已經有了（原檔保留）` : '';
      if (bad) toast(`完成 ${n('done')} 張${same}；${n('error')} 張失敗：${bad.error}`, true);
      else toast(`已${mode === 'move' ? '移動' : '拷貝'} ${n('done')} 張${same}`);
    },
  });
}

function askTrash(names) {
  if (!names.length || !(S.mac || S.win)) return;
  $('cList').replaceChildren();
  ask({
    title: names.length === 1 ? `把這張移到${BIN}？` : `把 ${names.length} 張移到${BIN}？`, red: true,
    yes: () => `移到${BIN}`,
    render: () => `${names.length === 1 ? `${names[0]}。` : ''}清空${BIN}之前，都可以從${BIN}放回原處。`,
    run: async () => {
      const r = await api('/api/trash', { names });
      if (r.failed) toast(`${r.trashed} 張已移到${BIN}，${r.failed} 張失敗${r.error ? `：${r.error}` : ''}`, true);
      else toast(`${r.trashed} 張已移到${BIN}`);
    },
  });
}

// ================= settings =================
let draft = null; // { base, tags }
let waiting = null; // tag whose shortcut is being recorded
const COLORS = ['#34a853', '#0071e3', '#af52de', '#ff6ba9', '#00a3a3', '#a2845e'];
function renderSettings() {
  $('basePath').textContent = draft.base;
  $('tagRows').replaceChildren(...draft.tags.map((t) => {
    const r = el('div', 'row');
    const color = el('input'); color.type = 'color'; color.value = t.color; color.title = '顏色'; color.oninput = () => (t.color = color.value);
    const key = el('button', `key${waiting === t ? ' wait' : ''}`, waiting === t ? '按一鍵' : keyLabel(t.key));
    key.type = 'button'; key.title = '點一下，再按想用的鍵（英文字母、數字或 →）';
    key.onclick = () => { waiting = waiting === t ? null : t; renderSettings(); };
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
    const del = el('button', 'del', '✕'); del.type = 'button'; del.title = '刪除這個標籤（不會刪除資料夾）';
    del.onclick = () => { draft.tags = draft.tags.filter((x) => x !== t); renderSettings(); };
    r.append(color, key, name, dir, del);
    return r;
  }));
}
function openSettings() {
  draft = { base: S.base, tags: S.tags.map(({ id, key, name, color, dir }) => ({ id, key, name, color, dir })) };
  waiting = null;
  $('setError').textContent = '';
  renderSettings();
  $('settings').showModal();
}
$('addTag').onclick = () => {
  const t = { id: '', key: '', name: '', dir: '', color: COLORS[draft.tags.length % COLORS.length] };
  draft.tags.push(t);
  waiting = t;
  renderSettings();
};
$('pickBase').onclick = guard(async () => { const p = await pick('base', draft.base); if (p) { draft.base = p; renderSettings(); } });
$('setCancel').onclick = () => $('settings').close();
$('setSave').onclick = async () => {
  try { await api('/api/settings', draft); $('settings').close(); await load(); toast('已儲存'); }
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
for (const b of $('kinds').children) b.onclick = () => { kind = b.dataset.k; build(view[cur]?.name, view[cur]); };
$('advance').onchange = guard(async () => { S.advance = $('advance').checked; await api('/api/advance', { on: S.advance }); });
$('apply').onclick = askTransfer;
$('bulkTrash').onclick = () => askTrash(bulkNames());
$('trash').onclick = () => view[cur] && askTrash([view[cur].name]);
$('reveal').onclick = guard(async () => { await api('/api/reveal', { name: view[cur].name }); });

// ================= keyboard =================
// Letters are read from the physical key, so shortcuts also work while a Chinese input method is on.
function shortcutOf(ev) {
  const m = /^(?:Key([A-Z])|(?:Digit|Numpad)(\d))$/.exec(ev.code);
  return m ? (m[1] || m[2]).toLowerCase() : ev.key === 'ArrowRight' ? 'ArrowRight' : '';
}
window.addEventListener('keydown', (ev) => {
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
  if ($('settings').open && waiting) {
    ev.preventDefault(); ev.stopPropagation();
    if (ev.key === 'Escape') waiting = null;
    else {
      const k = shortcutOf(ev);
      if (!k) { $('setError').textContent = '請用英文字母、數字或 →'; return; }
      const other = draft.tags.find((t) => t !== waiting && t.key === k);
      if (other) { $('setError').textContent = `${keyLabel(k)} 已經給「${other.name}」用了`; return; }
      waiting.key = k; waiting = null; $('setError').textContent = '';
    }
    return renderSettings();
  }
  if (document.querySelector('dialog[open]') || !$('veil').hidden) return;
  const video = $('stage').querySelector('video');
  const tag = S.tags.find((t) => t.key === shortcutOf(ev));
  if (video && ev.shiftKey && /^Arrow(Left|Right)$/.test(ev.key)) video.currentTime += ev.key === 'ArrowLeft' ? -3 : 3;
  else if (ev.key === 'ArrowDown') go(cur + 1, ev.repeat);
  else if (ev.key === 'ArrowUp') go(cur - 1, ev.repeat);
  else if (ev.key === 'PageDown') go(cur + 10, ev.repeat);
  else if (ev.key === 'PageUp') go(cur - 10, ev.repeat);
  else if (ev.key === 'Home') go(0);
  else if (ev.key === 'End') go(view.length - 1);
  else if (ev.key === 'ArrowLeft') setTag(null);
  else if (ev.key === ' ') { if (video) (video.paused ? video.play().catch(() => {}) : video.pause()); else toggleZoom(); }
  else if (ev.key === 'Backspace' || ev.key === 'Delete') { if (!ev.repeat && view[cur]) askTrash([view[cur].name]); }
  else if (tag) { if (!ev.repeat) setTag(tag.id); }
  else return;
  ev.preventDefault(); ev.stopPropagation();
}, true); // capture: beat the <video> element's own arrow keys
// Clicking a button or video moves focus there; give it back so the space bar keeps meaning "play".
document.addEventListener('mouseup', () => setTimeout(() => { if (!document.querySelector('dialog[open]')) document.activeElement?.blur(); }, 0));

load().catch((e) => message('無法啟動', e.message));
