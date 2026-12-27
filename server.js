// Photo Picker — local server: browse photos/videos, tag them with keys, then move/copy each tag to its folder.
// Zero dependencies: Node >= 18. ffmpeg is optional: on Windows it makes thumbnails lighter and converts
// videos the browser can't play; macOS uses its built-in tools instead.
// Usage: node server.js [config.json] [--open]
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

const ROOT = __dirname;
const OPEN = process.argv.includes('--open'); // open the browser once ready
const CONFIG_FILE = path.resolve(process.argv.slice(2).find((a) => !a.startsWith('--')) || path.join(ROOT, 'config.json'));
const STATE_FILE = path.join(path.dirname(CONFIG_FILE), 'state.json'); // tags given to photos live next to the config
const readJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
const config = readJSON(CONFIG_FILE);
const PORT = config.port || 8765;
const CACHE = path.join(ROOT, '.cache');
const THUMB_DIR = path.join(CACHE, 'thumbs');
const TRANS_DIR = path.join(CACHE, 'transcoded');
for (const d of [THUMB_DIR, TRANS_DIR]) fs.mkdirSync(d, { recursive: true });

// ---------- settings ----------
const idOf = (p) => sha(path.resolve(p).toLowerCase()); // short stable id for a path: cache file names, photo keys
function sha(s) { return crypto.createHash('sha1').update(s).digest('hex').slice(0, 12); }
// Folders being browsed. `only` holds file names when just some photos of a folder were picked.
// A photo is identified by its key "<folder id>/<file name>", because two folders can hold the same file name.
const asSource = (dir, only) => ({ dir: path.resolve(dir), only: only || null, id: idOf(dir) });
let SOURCES = (config.sources || (config.sourceDir ? [{ dir: config.sourceDir, only: config.sourceFiles }] : [])).map((s) => asSource(s.dir, s.only));
delete config.sourceDir; delete config.sourceFiles; // replaced by `sources` in 2.2
const selection = () => sha(SOURCES.map((s) => s.id).join());
config.base ||= (config.defaults && config.defaults.targetDir) || [path.join(os.homedir(), 'Pictures'), os.homedir()].find((p) => fs.existsSync(p)); // tag folders are created here
// Three workflows, each with its own tags, its own answers per photo, and its own move/copy choice.
// A tag's name is its folder name; `dir` overrides the location with an existing folder.
const tag = (id, key, name, color) => ({ id, key, name, color, dir: '' });
const DELETE = () => tag('delete', 'd', 'delete', '#ff5a52');
config.sets ||= [
  { id: 'pick', name: '挑選', kind: 'all', mode: 'copy', tags: [tag('highlight', '', 'highlight', '#f5a623'), DELETE(),
    tag('people', 'p', '人物', '#af52de'), tag('view', 's', '風景', '#34a853'), tag('food', 'f', '美食', '#0071e3')] },
  { id: 'print', name: '列印', kind: 'image', mode: 'copy', tags: [tag('print', '', '列印', '#f5a623'),
    tag('maybe', 'm', '列印_再考慮', '#0071e3'), DELETE()] },
  { id: 'vlog', name: 'Vlog', kind: 'video', mode: 'copy', tags: [tag('main', '', 'vlog_主畫面', '#f5a623'),
    tag('broll', 'b', 'vlog_空景', '#34a853'), tag('open', 'o', 'vlog_開場', '#0071e3'), tag('end', 'e', 'vlog_結尾', '#af52de'), DELETE()] },
];
// `set.first` is the tag that → gives: a tag id, 'later' (mark now, choose the folder before moving), or
// undefined (never asked). Before 2.4 → was an ordinary shortcut of one tag.
// Before 2.7 a tag had one shortcut (`key`); now `keys` holds any number: letters, digits and Backspace.
const keysOf = (t) => (Array.isArray(t.keys) ? t.keys.map(String) : t.key && t.key !== 'ArrowRight' ? [String(t.key), ...(t.id === 'delete' ? ['Backspace'] : [])] : []);
for (const s of config.sets) for (const t of s.tags) { t.keys = keysOf(t).filter((k, i, all) => all.indexOf(k) === i && !s.tags.some((o) => o !== t && Array.isArray(o.keys) && o.keys.includes(k))); delete t.key; }
// A tag can stand alone (`single`): giving it removes the other tags, and the other way round. Only "delete" does by default.
const isSingle = (t) => t.single ?? t.id === 'delete';
const PENDING = 'pending'; // stands in for a tag id while the folder is not chosen yet
const activeSet = () => config.sets.find((s) => s.id === config.set) || config.sets[0];
const tagDir = (t) => t.dir || path.join(config.base, t.name);

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', ...(IS_MAC ? ['.heic', '.heif'] : [])]);
const VIDEO_EXT = new Set(['.mov', '.mp4', '.m4v', '.webm']);
const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
  // Chrome only plays QuickTime when it is labelled as mp4 (same ISO-BMFF container).
  '.mov': 'video/mp4', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
};
const kindOf = (name) => {
  if (name.startsWith('.')) return null; // includes "._x.jpg", macOS metadata companions on exFAT drives
  const ext = path.extname(name).toLowerCase();
  return IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : null;
};
const isHeic = (name) => /\.hei[cf]$/i.test(name);

const isDir = async (p) => { try { return (await fsp.stat(p)).isDirectory(); } catch { return false; } };
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

// ---------- persistent state (per browsed folder: tag of each photo + last position) ----------
const state = { folders: {}, recent: [], ...readJSON(STATE_FILE) };
// Writes go through a temp file and one queue, so a crash or two quick key presses can't corrupt them.
let writes = Promise.resolve();
const save = (file, obj) => (writes = writes.catch(() => {}).then(async () => {
  await fsp.writeFile(file + '.tmp', JSON.stringify(obj(), null, 2));
  await fsp.rename(file + '.tmp', file);
}));
const saveState = () => save(STATE_FILE, () => state);
const saveConfig = () => save(CONFIG_FILE, () => ({ ...config, port: PORT, sources: SOURCES.map(({ dir, only }) => ({ dir, only })) }));
function folder(dir) {
  const f = (state.folders[dir] ||= {});
  f.sets ||= {};
  if (f.stash) { f.sets.pick = Object.fromEntries(f.stash.map((n) => [n, 'highlight'])); delete f.stash; } // from the first version
  return f;
}
const answers = (dir) => (folder(dir).sets[activeSet().id] ||= {}); // photo name -> [tag ids], for the active workflow
const idsOf = (mine, name) => [mine[name] || []].flat(); // before 2.5 a photo had a single tag id
const setIds = (mine, name, ids) => { if (ids.length) mine[name] = ids; else delete mine[name]; };

// ---------- listing ----------
const srcSizes = new Map(); // path -> size from the last listing (lets the cache skip touching the drive)
// When a photo was taken: from a YYYYMMDD_HHMMSS name, else the camera's EXIF date, else the file date.
const shotTimes = new Map();
const exifLimit = limiter(16);
async function timeOf(file, name, st) {
  const m = name.match(/^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/);
  if (m) return +new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  if (!/\.(jpe?g|hei[cf])$/i.test(name)) return st.mtimeMs;
  const id = `${file}|${st.size}|${st.mtimeMs}`;
  if (!shotTimes.has(id)) shotTimes.set(id, await exifLimit(() => exifTime(file)).catch(() => 0));
  return shotTimes.get(id) || st.mtimeMs;
}
async function exifTime(file) {
  const fh = await fsp.open(file);
  let b;
  try { const r = await fh.read(Buffer.alloc(256 << 10), 0, 256 << 10, 0); b = r.buffer.subarray(0, r.bytesRead); } finally { await fh.close(); }
  for (let at = b.indexOf('Exif\0\0'); at >= 0; at = b.indexOf('Exif\0\0', at + 6)) {
    const t = b.subarray(at + 6), mark = t.toString('latin1', 0, 4);
    if (mark !== 'II*\0' && mark !== 'MM\0*') continue;
    const u16 = (o) => (mark[0] === 'I' ? t.readUInt16LE(o) : t.readUInt16BE(o)), u32 = (o) => (mark[0] === 'I' ? t.readUInt32LE(o) : t.readUInt32BE(o));
    const find = (ifd, id) => { for (let i = 0, n = u16(ifd); i < n; i++) if (u16(ifd + 2 + i * 12) === id) return u32(ifd + 10 + i * 12); return 0; };
    const exif = find(u32(4), 0x8769), date = exif && (find(exif, 0x9003) || find(exif, 0x9004));
    const d = date && /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(t.toString('latin1', date, date + 19));
    if (d && +d[1]) return +new Date(+d[1], d[2] - 1, +d[3], +d[4], +d[5], +d[6]);
  }
  return 0;
}
async function listMedia(dir, only) {
  // USB devices sometimes fail a directory read outright: retry once.
  let names = await fsp.readdir(dir).catch(() => new Promise((r) => setTimeout(r, 800)).then(() => fsp.readdir(dir)));
  names = names.filter(kindOf);
  if (only) { const set = new Set(only); names = names.filter((n) => set.has(n)); }
  const files = await Promise.all(names.map(async (name) => {
    try {
      const st = await fsp.stat(path.join(dir, name));
      if (!st.isFile()) return null;
      srcSizes.set(path.join(dir, name), st.size);
      return { name, kind: kindOf(name), size: st.size, time: await timeOf(path.join(dir, name), name, st) };
    } catch { return null; } // locked or vanished mid-scan
  }));
  return files.filter(Boolean).sort((a, b) => a.time - b.time || a.name.localeCompare(b.name, 'en'));
}
const countHeic = async (dir) => (await fsp.readdir(dir).catch(() => [])).filter((n) => !n.startsWith('.') && isHeic(n)).length;
const countMedia = async (dir) => (await fsp.readdir(dir).catch(() => [])).filter(kindOf).length;

// A client-supplied file name must be a plain name inside `root`.
function safeJoin(root, name) {
  if (!root || typeof name !== 'string' || !name || name.startsWith('.') || /[/\\]/.test(name)) return null;
  return path.join(root, name);
}

// Photo key -> { source, name, file }, or null unless it names a file directly inside an opened folder.
function find(key) {
  const [id, ...rest] = String(key).split('/');
  const source = SOURCES.find((s) => s.id === id), name = rest.join('/');
  const file = source && safeJoin(source.dir, name);
  return file ? { source, name, file } : null;
}

// ---------- native Windows folder dialog ----------
// PowerShell needs 3–4 s to start here, so one helper process (pick-folder.ps1 -Serve) is kept warm
// and reused; each request is one Base64 line in, one Base64 line out.
let picker = null;
function startPicker() {
  const proc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA',
    '-File', path.join(ROOT, 'pick-folder.ps1'), '-Serve'], { windowsHide: true });
  const p = { proc, lines: [], waiters: [], dead: false };
  let buf = '';
  proc.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      const w = p.waiters.shift();
      if (w) w.resolve(line); else p.lines.push(line);
    }
  });
  proc.stderr.on('data', (d) => console.error('[picker]', String(d).trim()));
  proc.on('exit', () => {
    p.dead = true;
    for (const w of p.waiters.splice(0)) w.reject(new Error('資料夾選擇程式意外結束'));
    if (picker === p) picker = null;
  });
  p.next = () => (p.lines.length ? Promise.resolve(p.lines.shift())
    : new Promise((resolve, reject) => p.waiters.push({ resolve, reject })));
  p.ready = p.next().then((l) => { if (l !== 'READY') throw new Error(`picker: ${l}`); });
  p.ready.catch((e) => console.error('[picker] failed to start:', e.message));
  return p;
}

// macOS: the standard "choose folder" panel through osascript. Values go in as argv, never as script text.
const MAC_PICK = `on run argv
  set {msg, start, what} to argv
  if start is "" then set start to POSIX path of (path to home folder)
  activate
  try
    if what is "files" then
      set picked to choose file with prompt msg of type {"public.image", "public.movie"} default location (POSIX file start) with multiple selections allowed
    else if what is "folders" then
      set picked to choose folder with prompt msg default location (POSIX file start) with multiple selections allowed
    else
      set picked to {choose folder with prompt msg default location (POSIX file start)}
    end if
  on error number -128
    return ""
  end try
  set out to ""
  repeat with f in picked
    set out to out & POSIX path of f & linefeed
  end repeat
  return out
end run`;
// Returns newline-separated paths; null when cancelled.
async function pickNativeMac({ title, initial, files, multi }) {
  const out = await run('/usr/bin/osascript', ['-e', MAC_PICK, title, initial || '', files ? 'files' : multi ? 'folders' : 'folder']);
  return out.split('\n').filter(Boolean).map((p) => path.resolve(p)).join('\n') || null; // resolve() drops the trailing slash
}

const winHelper = (mode, req) => run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File',
  path.join(ROOT, 'win-helper.ps1'), '-Mode', mode], { input: Buffer.from(JSON.stringify(req), 'utf8').toString('base64') });

let pickBusy = false;
async function pickNative({ title, ok, initial, files, multi }) {
  if (pickBusy) throw new Error('選擇資料夾視窗已經開著了');
  pickBusy = true;
  try {
    if (IS_MAC) return await pickNativeMac({ title, initial, files, multi });
    if (files) {
      const ext = [...IMAGE_EXT, ...VIDEO_EXT].map((e) => `*${e}`).join(';');
      const out = (await winHelper('files', { title, initial: path.resolve(initial || os.homedir()), filter: `照片與影片|${ext}` })).trim();
      return Buffer.from(out, 'base64').toString('utf8') || null;
    }
    if (!picker || picker.dead) picker = startPicker();
    const p = picker;
    await p.ready;
    const req = Buffer.from(JSON.stringify({ title, ok, initial: initial || '', multi: !!multi }), 'utf8').toString('base64');
    p.proc.stdin.write(req + '\n');
    const line = await p.next();
    if (line.startsWith('ERR ')) throw new Error(Buffer.from(line.slice(4), 'base64').toString('utf8'));
    return line ? Buffer.from(line, 'base64').toString('utf8') : null;
  } finally {
    pickBusy = false;
  }
}
if (process.platform === 'win32') picker = startPicker(); // warm it up now, so the first click is instant

// ---------- choosing what to browse ----------
// list: [{ dir, only }]
async function openSources(list) {
  const next = new Map();
  for (const { dir, only } of list) {
    if (!dir || !(await isDir(dir))) throw new Error(`找不到資料夾：${dir}`);
    const s = asSource(dir, only), had = next.get(s.id);
    if (!had) next.set(s.id, s); // the same folder twice counts once; the whole folder wins over a few of its photos
    else had.only = had.only && s.only ? [...new Set([...had.only, ...s.only])] : null;
  }
  if (!next.size) throw new Error('沒有選到資料夾');
  SOURCES = [...next.values()];
  const dirs = SOURCES.map((s) => s.dir);
  state.recent = [...dirs, ...state.recent.filter((p) => !dirs.includes(p))].slice(0, 8);
  await Promise.all([saveConfig(), saveState()]);
}
// A chosen folder brings its subfolders along: every one that holds photos becomes a source of its own.
// Tag folders inside it are left out (already sorted), and so are hidden folders and macOS packages.

const PACKAGE = /\.(app|photoslibrary|photolibrary|aplibrary|lrdata|bundle|fcpbundle|imovielibrary)$/i;
async function withSubfolders(root) {
  const tagDirs = new Set(config.sets.flatMap((s) => s.tags.map((t) => path.resolve(tagDir(t)).toLowerCase())));
  const found = [];
  const visit = async (dir) => {
    const list = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []); // no permission: skip it
    if (list.some((e) => !e.isDirectory() && !e.name.startsWith('.') && (kindOf(e.name) || isHeic(e.name)))) found.push(dir);

    const subs = list.filter((e) => e.isDirectory() && !PACKAGE.test(e.name) && !/^([.$]|System Volume Information$)/.test(e.name))
      .map((e) => path.join(dir, e.name)).filter((p) => !tagDirs.has(p.toLowerCase()))
      .sort((a, b) => a.localeCompare(b, 'zh-Hant', { numeric: true }));
    for (const sub of subs) await visit(sub);
  };
  await visit(path.resolve(root));
  return found.length ? found : [root];
}
// Whole folders (with their subfolders) plus single photos, wherever they are.
const openPaths = async (roots, files) => {
  const dirs = [];
  for (const r of roots) dirs.push(...await withSubfolders(r));
  const by = new Map();
  for (const f of files) by.set(path.dirname(f), [...(by.get(path.dirname(f)) || []), path.basename(f)]);
  return openSources([...dirs.map((dir) => ({ dir })), ...[...by].map(([dir, only]) => ({ dir, only }))]);
};
async function apiPick({ what, initial }) {
  const last = SOURCES[0]?.dir;
  const start = [initial, what === 'files' && last, last && path.dirname(last), config.base].filter(Boolean);
  let from = '';
  for (const p of start) if (await isDir(p)) { from = p; break; }
  const title = { folder: `選擇要整理的照片資料夾（按住 ${IS_MAC ? '⌘' : 'Ctrl'} 可選多個）`, files: `選擇要整理的照片（可按住 ${IS_MAC ? '⌘ 或 ⇧' : 'Ctrl 或 Shift'} 多選）`,
    base: '選擇標籤資料夾要放在哪裡', tag: '選擇這個標籤要存到哪個資料夾' }[what];
  if (!title) throw new Error('bad request');
  const picked = await pickNative({ title, ok: '選擇', initial: from, files: what === 'files', multi: what === 'folder' });
  if (!picked) return { cancelled: true };
  const list = picked.split('\n').filter(Boolean);
  if (what === 'folder') await openPaths(list, []);
  else if (what === 'files') await openPaths([], list);
  return { path: picked };
}

// ---------- drag and drop ----------
// A browser never tells the page where a dropped folder is. macOS keeps the file URLs of the last drag on the
// "drag" pasteboard, so ask there and accept the answer only if the names match what the page received.
const MAC_DRAG = `ObjC.import('AppKit');
function run() {
  const pb = $.NSPasteboard.pasteboardWithName('Apple CFPasteboard drag');
  const r = pb.readObjectsForClassesOptions($([$.NSURL.class]), $({ NSPasteboardURLReadingFileURLsOnlyKey: true }));
  return JSON.stringify(r.isNil() ? [] : ObjC.unwrap(r).map((u) => ObjC.unwrap(u.path)));
}`;
// Elsewhere: look in the usual places for each dropped folder (same name and contents), and for one folder
// holding all the dropped files. Returns the matches per item; more than one means we must not guess.
const SKIP_DIRS = /^([.$].*|windows|program files.*|programdata|appdata|node_modules|library|system volume information|recovery)$/i;
async function searchDropped(folders, files) {
  const wanted = [...folders.map((f) => ({ ...f, found: [] })), ...(files.length ? [{ files, found: [] }] : [])];
  const home = os.homedir(), seen = new Set();
  let until = Date.now() + 8000, all = false;
  const drives = IS_WIN ? [...'CDEFGHIJKLMNOPQRSTUVWXYZAB'].map((c) => `${c}:\\`) : [];
  let level = [...SOURCES.flatMap((s) => [path.dirname(s.dir), s.dir]), config.base,
    ...['Desktop', 'Pictures', 'Downloads', 'Documents', 'OneDrive'].map((d) => path.join(home, d)), home, ...drives].map((p) => path.resolve(p));
  const visit = async (dir) => {
    const id = dir.toLowerCase();
    if (seen.has(id) || Date.now() > until) return [];
    seen.add(id);
    // A drive that doesn't answer (sleeping network share) must not hold up the rest.
    const list = await Promise.race([fsp.readdir(dir, { withFileTypes: true }).catch(() => []), new Promise((r) => setTimeout(r, 2000, []))]);
    const names = new Set(list.map((e) => e.name));
    for (const w of wanted) {
      if (w.files ? !w.files.every((f) => names.has(f.name)) : path.basename(dir) !== w.name || !w.sample.every((n) => names.has(n))) continue;
      const sizes = await Promise.all((w.files || []).slice(0, 50).map((f) => fsp.stat(path.join(dir, f.name)).then((st) => st.size === f.size, () => false)));
      if (sizes.every(Boolean)) w.found.push(dir);
    }
    if (!all && wanted.every((w) => w.found.length)) { all = true; until = Math.min(until, Date.now() + 1500); } // a little longer, to notice duplicates
    return list.filter((e) => e.isDirectory() && !SKIP_DIRS.test(e.name)).map((e) => path.join(dir, e.name));
  };
  for (let depth = 0; depth < 6 && level.length && Date.now() < until; depth++) {
    const next = [];
    for (let i = 0; i < level.length; i += 32) next.push(...(await Promise.all(level.slice(i, i + 32).map(visit))).flat());
    level = next;
  }
  return wanted;
}
// folders: [{ name, sample: [names inside] }], files: [{ name, size }]
async function apiDrop({ folders = [], files = [] }) {
  const str = (x) => typeof x === 'string' && x !== '';
  if (!Array.isArray(folders) || !Array.isArray(files) || !(folders.length + files.length)
    || !folders.every((f) => f && str(f.name) && Array.isArray(f.sample) && f.sample.every(str)) || !files.every((f) => f && str(f.name))) throw new Error('bad request');
  if (IS_MAC) {
    const names = (list) => list.map((n) => n.normalize('NFC')).sort().join('/');
    const wanted = names([...folders, ...files].map((f) => f.name));
    let paths;
    for (let tries = 1; ; tries++) { // the pasteboard can lag a moment behind the drop
      paths = JSON.parse(await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_DRAG], { timeout: 5000 }));
      if (names(paths.map((p) => path.basename(p))) === wanted) break;
      console.log(`[drop] try ${tries}: expected ${folders.length + files.length} items, the pasteboard has ${paths.length}`);
      if (tries === 4) throw new Error('讀不到拖曳的位置，請從 Finder 拖曳，或按「選擇資料夾…」');
      await new Promise((r) => setTimeout(r, 250));
    }
    const dirs = [], single = [];
    for (const p of paths) ((await isDir(p)) ? dirs : single).push(p);
    await openPaths(dirs, single);
  } else {
    const wanted = await searchDropped(folders, files);
    const label = (w) => (w.files ? '這些照片' : `「${w.name}」`);
    const none = wanted.find((w) => !w.found.length), many = wanted.find((w) => w.found.length > 1);
    if (none) throw new Error(`找不到${label(none)}的位置，請改按「選擇資料夾…」`);
    if (many) throw new Error(`${label(many)}有不只一個相同的資料夾（${many.found.join('、')}），請改按「選擇資料夾…」`);
    await openPaths(wanted.filter((w) => !w.files).map((w) => w.found[0]), wanted.filter((w) => w.files).flatMap((w) => w.files.map((f) => path.join(w.found[0], f.name))));
  }
  return { paths: SOURCES.map((s) => s.dir) };
}

// ---------- settings ----------
async function apiSettings({ tags, base, first }) { // `first`: position in `tags` of the one → gives, or nothing to keep it
  if (!Array.isArray(tags) || !tags.length) throw new Error('至少需要一個標籤');
  if (typeof base !== 'string' || !(await isDir(base))) throw new Error(`找不到存放位置：${base}（硬碟沒接上？）`);
  const keys = new Set(), names = new Set(), ids = new Set();
  const clean = tags.map((t) => {
    const name = String(t.name || '').trim();
    const mine = [...new Set(keysOf(t))];
    if (!name || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /^\.|[. ]$/.test(name)) throw new Error(`標籤名稱不能當資料夾名稱：「${name}」`);
    if (names.has(name.toLowerCase())) throw new Error(`標籤名稱重複：${name}`);
    for (const key of mine) { // none is fine: the → menu reaches every tag
      if (!/^([a-z0-9]|Backspace)$/.test(key)) throw new Error(`「${name}」的快速鍵只能是英文字母、數字或刪除鍵`);
      if (keys.has(key)) throw new Error(`快速鍵重複：${key === 'Backspace' ? '⌫' : key.toUpperCase()}`);
      keys.add(key);
    }
    let id = String(t.id || '');
    if (!/^[\w-]{1,40}$/.test(id) || ids.has(id)) id = crypto.randomUUID();
    names.add(name.toLowerCase()); ids.add(id);
    const dir = t.dir ? path.resolve(String(t.dir)) : '';
    return { id, keys: mine, name, dir, single: isSingle({ id, single: typeof t.single === 'boolean' ? t.single : undefined }), color: /^#[0-9a-f]{6}$/i.test(t.color) ? t.color : '#8e8e93' };
  });
  const set = activeSet();
  set.tags = clean;
  if (clean[first]) set.first = clean[first].id;
  else if (set.first !== 'later' && !ids.has(set.first)) delete set.first;
  config.base = path.resolve(base);
  await saveConfig();
}

// The tag for a folder picked in Finder: the one that already goes there, or a new one named after it.
async function apiAddTag({ dir }) {
  if (typeof dir !== 'string' || !(await isDir(dir))) throw new Error(`找不到資料夾：${dir}`);
  const set = activeSet(), full = path.resolve(dir);
  let t = set.tags.find((x) => samePath(tagDir(x), full));
  if (!t) {
    const base = path.basename(full).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+|[. ]+$/g, '') || '資料夾';
    let name = base;
    for (let i = 2; set.tags.some((x) => x.name.toLowerCase() === name.toLowerCase()); i++) name = `${base} (${i})`;
    const colors = ['#34a853', '#0071e3', '#af52de', '#ff6ba9', '#00a3a3', '#a2845e'];
    t = { id: crypto.randomUUID(), keys: [], name, color: colors[set.tags.length % colors.length], dir: full };
    set.tags.push(t);
    await saveConfig();
  }
  return { id: t.id };
}
// Choose what → means. Photos of the open folders that were waiting for this choice get the tag.
async function apiFirst({ tag: id }) {
  const set = activeSet();
  if (id !== 'later' && !set.tags.some((t) => t.id === id)) throw new Error('bad tag');
  set.first = id;
  if (id !== 'later') {
    for (const s of SOURCES) {
      const mine = answers(s.dir);
      for (const n of Object.keys(mine)) if (idsOf(mine, n).includes(PENDING) && (!s.only || s.only.includes(n))) mine[n] = [...new Set(idsOf(mine, n).map((x) => (x === PENDING ? id : x)))];
    }
  }
  await Promise.all([saveConfig(), saveState()]);
  return {};
}

// ---------- move / copy ----------
const hashFile = (file) => new Promise((resolve, reject) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(file, { highWaterMark: 4 << 20 }).on('error', reject).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex')));
});
const sameContent = async (a, b) => {
  const [x, y] = await Promise.all([fsp.stat(a), fsp.stat(b)]);
  return x.size === y.size && (await hashFile(a)) === (await hashFile(b));
};
const exists = (p) => fsp.lstat(p).then(() => true, (e) => { if (e.code === 'ENOENT') return false; throw e; });

// Never overwrites: an identical file is reported, a different one with the same name gets "name (2).jpg".
// `claimed` holds the names taken by files being copied at the same time, so two can never pick the same one.
// `verify`: compare a copy byte for byte, because the original is about to leave.
async function transferOne(src, dir, mode, claimed, verify = mode === 'move') {
  const { name, ext } = path.parse(src);
  let dst = path.join(dir, name + ext);
  for (let i = 2; ; i++) {
    const there = await exists(dst);
    if (!there && !claimed.has(dst.toLowerCase())) { claimed.add(dst.toLowerCase()); break; } // no await in between
    if (there && !claimed.has(dst.toLowerCase()) && await sameContent(src, dst)) return 'exists';
    dst = path.join(dir, `${name} (${i})${ext}`);
  }
  if (mode === 'move') {
    try { await fsp.rename(src, dst); return 'done'; }
    catch (e) { if (e.code !== 'EXDEV') throw e; } // another drive: copy, verify, then remove the original
  }
  try {
    await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE); // instant clone where the disk supports it
    const st = await fsp.stat(src);
    await fsp.utimes(dst, st.atime, st.mtime); // keep the original date
    const ok = verify ? await sameContent(src, dst) : (await fsp.stat(dst)).size === st.size;
    if (!ok) throw new Error('複製後檢查不一致，原檔已保留');
  } catch (e) {
    if (e.code !== 'EEXIST') await fsp.rm(dst, { force: true }).catch(() => {}); // our own incomplete copy
    throw e;
  }
  if (mode === 'move') await fsp.unlink(src);
  return 'done';
}

// Four copies at once: measured 3.7 GB/s against 2.2 GB/s one by one on a Thunderbolt SSD, and a USB SSD is already full at four.
const COPY_JOBS = config.copyJobs || 4;
let job = null; // one file operation at a time: { done, total }
async function exclusive(total, fn) {
  if (job) throw new Error('上一個動作還在進行中');
  job = { done: 0, total };
  try { return await fn(job); } finally { job = null; }
}

async function apiTransfer({ mode, plan }) {
  if (mode !== 'move' && mode !== 'copy') throw new Error('bad mode');
  // `plan` is exactly what the confirmation showed: { tagId: [photo keys] }.
  const todo = new Map(); // photo key -> { key, f, mine, tags }; a photo can go to several folders
  const set = activeSet();
  // Resolved now, so choosing other folders meanwhile can't change what is moved.
  for (const t of set.tags) for (const key of (plan && plan[t.id]) || []) {
    const f = find(key);
    if (!todo.has(key)) todo.set(key, { key, f, mine: f && answers(f.source.dir), tags: [] });
    if (!todo.get(key).tags.includes(t)) todo.get(key).tags.push(t);
  }
  const photos = [...todo.values()];
  for (const dir of new Set(photos.map((x) => x.f?.source.dir).filter(Boolean))) if (!(await isDir(dir))) throw new Error(`找不到 ${dir}（硬碟沒接上？）`);
  return exclusive(photos.reduce((n, p) => n + p.tags.length, 0), async (j) => {
    set.mode = mode;
    const ready = new Map(); // tag id -> promise of its folder
    const claimed = new Set();
    const results = [];
    // Moving to several folders: copy to all but the last, then move. If any copy fails the original stays.
    const photo = async ({ key, f, mine, tags }) => {
      let failed = false;
      for (const [i, t] of tags.entries()) {
        const last = i === tags.length - 1;
        if (!(await one(t, key, f, mine, mode === 'move' && last ? 'move' : 'copy', failed))) failed = true;
      }
    };
    const one = async (t, key, f, mine, how, failed) => {
      const dir = tagDir(t);
      let ok = false;
      try {
        if (how === 'move' && failed) throw new Error('另一個資料夾沒有成功，所以原檔先不移動');
        if (!f) throw new Error('bad name');
        if (samePath(dir, f.source.dir)) throw new Error('照片已經在這個資料夾裡');
        if (!ready.has(t.id)) {
          // Only the tag folder itself is created; a missing parent means the drive is not connected.
          ready.set(t.id, fsp.mkdir(dir).catch((e) => { if (e.code !== 'EEXIST') throw new Error(e.code === 'ENOENT' ? `找不到 ${path.dirname(dir)}（硬碟沒接上？）` : e.message); }));
        }
        await ready.get(t.id);
        const status = await transferOne(f.file, dir, how, claimed, mode === 'move');
        results.push({ key, tag: t.id, status });
        setIds(mine, f.name, idsOf(mine, f.name).filter((x) => x !== t.id));
        ok = true;
      } catch (e) { results.push({ key, tag: t.id, status: 'error', error: e.message }); }
      j.done++;
      return ok;
    };
    let next = 0;
    await Promise.all(Array.from({ length: COPY_JOBS }, async () => { while (next < photos.length) await photo(photos[next++]); }));
    await Promise.all([saveState(), saveConfig()]);
    return results;
  });
}

// ---------- Trash ----------
// Files always go to the system Trash (recoverable); this program never deletes a photo permanently.
async function trashFiles(files) {
  if (IS_WIN) {
    return winHelper('trash', { files }).catch((e) => {
      const why = { NO_RECYCLE_BIN: '這個磁碟沒有資源回收筒，為了避免永久刪除，沒有刪除任何檔案', RECYCLE_BIN_OFF: '資源回收筒被設定為直接刪除，為了避免永久刪除，沒有刪除任何檔案',
        TOO_LARGE_FOR_BIN: '有檔案比資源回收筒的容量還大，為了避免永久刪除，這一批沒有刪除' };
      const k = Object.keys(why).find((x) => e.message.includes(x));
      throw k ? new Error(why[k]) : e;
    });
  }
  if (!IS_MAC) throw new Error('移到垃圾桶只支援 Mac 與 Windows');
  if (fs.existsSync('/usr/bin/trash')) return run('/usr/bin/trash', files);
  return run('/usr/bin/osascript', ['-e', `on run argv
    set fs to {}
    repeat with a in argv
      set end of fs to (POSIX file a) as alias
    end repeat
    tell application "Finder" to delete fs
  end run`, ...files]);
}
async function apiTrash({ keys }) {
  const found = (keys || []).map(find);
  if (!found.length || found.some((f) => !f || !kindOf(f.name))) throw new Error('bad name');
  const files = found.map((f) => f.file), mine = found.map((f) => answers(f.source.dir));
  return exclusive(files.length, async (j) => {
    let error = '';
    for (let i = 0; i < files.length; i += 50) {
      try { await trashFiles(files.slice(i, i + 50)); } catch (e) { error = e.message; }
      j.done = Math.min(files.length, i + 50);
      if (error) break;
    }
    let trashed = 0; // count what is really gone rather than trusting the exit code
    for (const [i, f] of found.entries()) if (!(await exists(f.file))) { trashed++; delete mine[i][f.name]; }
    await saveState();
    return { trashed, failed: files.length - trashed, error };
  });
}

// ---------- cutting a video ----------
// `keep`: the pieces to keep, [[start, end], ...] in seconds. They are joined into one video, re-encoded so that
// every cut is exact. The result is made and checked in .cache first; the original is only read.
const CUT_EXT = new Set(['.mov', '.mp4', '.m4v']);
let cancelCut = null; // stops the encoder of the cut in progress
const canCut = async () => IS_MAC || hasFfmpeg();
async function cutVideo(src, out, keep, tmp, onProgress) {
  const total = keep.reduce((n, [a, b]) => n + b - a, 0);
  let stopped = false;
  const encode = (cmd, args, onOut) => run(cmd, args, { onOut, onStart: (p) => { cancelCut = () => { stopped = true; p.kill('SIGKILL'); }; } })
    .catch((e) => { throw stopped ? new Error('已取消，沒有改變任何檔案') : e; }).finally(() => { cancelCut = null; });
  if (IS_MAC) {
    const helper = async (...args) => JSON.parse(await run('/usr/bin/osascript', ['-l', 'JavaScript', path.join(ROOT, 'mac-cut.js'), ...args], { timeout: 120000 }));
    const list = path.join(tmp, 'list.mov');
    const made = await helper('make', src, list, JSON.stringify(keep)).catch(() => null);
    if (made) {
      await encode('/usr/bin/avconvert', ['--preset', 'PresetHEVCHighestQuality', '--source', list, '--output', out, '--disableMetadataFilter', '--progress'],
        (d) => { const m = /([\d.]+)% complete\s*$/.exec(d); if (m) onProgress(+m[1]); });
      const got = await helper('info', out).catch(() => ({}));
      if (!got.video || Math.abs(got.seconds - made.seconds) > 0.5) throw new Error('剪出來的影片長度不對，沒有儲存');
      return;
    }
    if (!(await hasFfmpeg())) throw new Error('這部影片的格式沒辦法剪輯');
  }
  const probe = async (file) => JSON.parse(await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name:format=duration', '-of', 'json', file], { timeout: 60000 }));
  const { streams } = await probe(src);
  const audio = streams.some((s) => s.codec_type === 'audio'), video = streams.find((s) => s.codec_type === 'video');
  if (!video) throw new Error('這部影片的格式沒辦法剪輯');
  const pieces = keep.map((_, i) => `[${i}:v:0]${audio ? `[${i}:a:0]` : ''}`).join('');
  await encode('ffmpeg', ['-v', 'error', '-nostats', '-progress', 'pipe:1', ...keep.flatMap(([a, b]) => ['-ss', a.toFixed(3), '-t', (b - a).toFixed(3), '-i', src]),
    '-filter_complex', `${pieces}concat=n=${keep.length}:v=1:a=${audio ? 1 : 0}[v]${audio ? '[a]' : ''}`, '-map', '[v]', ...(audio ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '256k'] : []),
    ...(video.codec_name === 'hevc' ? ['-c:v', 'libx265', '-preset', 'fast', '-crf', '18', '-tag:v', 'hvc1', '-x265-params', 'log-level=error'] : ['-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p']),
    '-map_metadata', '0', '-movflags', '+faststart+use_metadata_tags', '-y', out],
  (d) => { const m = /out_time_us=(\d+)/.exec(d); if (m) onProgress(Math.min(100, m[1] / 1e4 / total)); });
  const got = await probe(out);
  if (!(Math.abs(got.format.duration - total) <= 0.5)) throw new Error('剪出來的影片長度不對，沒有儲存');
}
async function apiCut({ key, keep, replace }) {
  const f = find(key);
  if (!f || kindOf(f.name) !== 'video') throw new Error('bad name');
  if (!Array.isArray(keep) || !keep.length || keep.length > 100
    || !keep.every((k, i) => Array.isArray(k) && k.length === 2 && k.every(Number.isFinite) && k[0] >= (i ? keep[i - 1][1] : 0) && k[1] - k[0] >= 0.05)) throw new Error('bad pieces');
  const { name, ext } = path.parse(f.name), dir = f.source.dir;
  const outExt = CUT_EXT.has(ext.toLowerCase()) ? ext : '.mp4';
  if (replace && outExt !== ext) throw new Error('這個格式只能存成新片段');
  return exclusive(100, async (j) => {
    const tmp = await fsp.mkdtemp(path.join(CACHE, 'cut-'));
    try {
      const st = await fsp.stat(f.file), made = path.join(tmp, `out${outExt.toLowerCase()}`);
      await cutVideo(f.file, made, keep, tmp, (p) => { j.done = Math.max(j.done, Math.floor(p * 0.95)); });
      // Put it next to the original under a free name, and compare it with what was made.
      const base = name.replace(/_剪輯( \(\d+\))?$/, '');
      let clip = '';
      for (let i = 1; ; i++) {
        clip = `${base}_剪輯${i > 1 ? ` (${i})` : ''}${outExt}`;
        try { await fsp.copyFile(made, path.join(dir, clip), fs.constants.COPYFILE_EXCL); break; }
        catch (e) { if (e.code !== 'EEXIST') { await fsp.rm(path.join(dir, clip), { force: true }).catch(() => {}); throw e; } }
      }
      const file = path.join(dir, clip);
      if (!(await sameContent(made, file))) { await fsp.rm(file, { force: true }); throw new Error('存檔後檢查不一致，原檔已保留'); }
      // Keeps the original's date, a little later: it stays near the original in the list, and previews of the old version are not reused.
      const date = new Date(+st.mtime + Math.max(2000, replace ? 0 : keep[0][0] * 1000));
      await fsp.utimes(file, date, date);
      if (replace) {
        const now = await fsp.stat(f.file);
        let error = now.size !== st.size || now.mtimeMs !== st.mtimeMs ? '原檔在剪輯時被改過' : '';
        if (!error) await trashFiles([f.file]).catch((e) => { error = e.message; });
        if (await exists(f.file)) {
          await fsp.rm(file, { force: true }); // our own new file: the original is still there
          throw new Error(`原檔沒有移到垃圾桶，所以沒有改變任何檔案。${error}`);
        }
        await fsp.rename(file, f.file);
        await fsp.rm(transcodedPath(f.file), { force: true });
        clip = f.name;
      } else if (f.source.only) { f.source.only.push(clip); await saveConfig(); }
      return { key: `${f.source.id}/${clip}`, name: clip };
    } finally { await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {}); }
  });
}

function revealFile(file) {
  if (IS_MAC) return run('/usr/bin/open', ['-R', file]);
  // explorer.exe needs the exact form /select,"C:\path" — so bypass Node's argument quoting.
  spawn('explorer.exe', [`/select,"${file}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
}

// ---------- media helpers ----------
// Resolves with stdout. `timeout` (ms) kills a stuck tool; 0 = wait forever.
function run(cmd, args, { timeout = 0, input, onOut, onStart } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, timeout });
    let err = '';
    const out = [];
    if (input !== undefined) { p.stdin.on('error', () => {}); p.stdin.end(input); }
    onStart?.(p);
    p.stdout.on('data', (d) => (onOut ? onOut(String(d)) : out.push(d)));
    p.stderr.on('data', (d) => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(Buffer.concat(out).toString('utf8')) : reject(new Error(`${cmd} exited ${code}: ${err.slice(-600)}`))));
  });
}

// Tiny FIFO limiter so thumbnail bursts don't spawn 80 ffmpegs at once.
function limiter(max) {
  let active = 0; const q = [];
  const next = () => {
    if (active >= max || !q.length) return;
    active++;
    const { fn, res, rej } = q.shift();
    fn().then(res, rej).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}
let ffmpegCheck = null;
const hasFfmpeg = () => (ffmpegCheck ||= run('ffmpeg', ['-version']).then(() => true, () => false));

// ---------- preview helper pool (mac-media.js / win-media.ps1) ----------
// Making previews is limited by decoding and by starting programs, not by the SSD. mac-media.js helpers stay
// running, so 8 of them make ~200 thumbnails/s where one sips per photo made ~35/s (M5 Pro, 5 MB JPEGs).
const HELPERS = config.helpers || Math.max(2, Math.min(8, Math.floor(os.cpus().length / 2)));
const HELPER_PIXELS = IS_MAC ? 40e6 : Infinity; // macOS only: replace a helper after this much output: it keeps ~5 bytes per pixel in memory
const mediaQueue = [];      // { job, prio, res, rej }: 0 = photo on screen soon, 1 = visible thumbnail, 2 = background
const helpers = new Set();
let idleTimer = 0;
function startHelper() {
  const proc = IS_MAC ? spawn('/usr/bin/osascript', ['-l', 'JavaScript', path.join(ROOT, 'mac-media.js')])
    : spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', path.join(ROOT, 'win-media.ps1')], { windowsHide: true });
  const h = { proc, task: null, pixels: 0, timer: 0 };
  helpers.add(h);
  let buf = '';
  const finish = (err, value) => { const t = h.task; h.task = null; clearTimeout(h.timer); if (t) err ? t.rej(err) : t.res(value); };
  proc.stdout.on('data', (d) => {
    buf += d;
    if (!buf.endsWith('\n')) return;
    const line = buf.trim(); buf = '';
    finish(line.startsWith('OK') ? null : new Error(line), line);
    if (h.pixels > HELPER_PIXELS) { helpers.delete(h); proc.stdin.end(); }
    pumpMedia();
  });
  proc.stderr.on('data', () => {});
  proc.stdin.on('error', () => {});
  const gone = () => { helpers.delete(h); finish(new Error('preview helper stopped')); pumpMedia(); };
  proc.on('error', gone);
  proc.on('exit', gone);
}
function pumpMedia() {
  for (const h of helpers) {
    if (h.task || !mediaQueue.length) continue;
    let best = 0;
    for (let i = 1; i < mediaQueue.length; i++) if (mediaQueue[i].prio < mediaQueue[best].prio) best = i;
    const [t] = mediaQueue.splice(best, 1);
    h.task = t;
    h.pixels += t.job.size * t.job.size * 0.7;
    h.timer = setTimeout(() => h.proc.kill('SIGKILL'), 45000);
    // ASCII-only JSON, as the helpers expect.
    h.proc.stdin.write(JSON.stringify(t.job).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n');
  }
  for (let n = Math.min(HELPERS - helpers.size, mediaQueue.length); n > 0; n--) startHelper(), queueMicrotask(pumpMedia);
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { for (const h of helpers) if (!h.task) { helpers.delete(h); h.proc.stdin.end(); } }, 60000);
  idleTimer.unref();
}
const makeMedia = (job, prio) => new Promise((res, rej) => {
  if (!IS_MAC && !IS_WIN) return rej(new Error('no preview helper on this system')); mediaQueue.push({ job, prio, res, rej }); pumpMedia(); });

// Fast screen-size version of a photo; the browser swaps in the original when you pause on it.
const PREVIEW_DIR = path.join(CACHE, 'previews');
fs.mkdirSync(PREVIEW_DIR, { recursive: true });
const previewJobs = new Map();
async function preview(src) {
  const st = await fsp.stat(src);
  const out = path.join(PREVIEW_DIR, `${idOf(src)}-${Math.round(st.mtimeMs)}.jpg`);
  if (fs.existsSync(out)) return out;
  if (!previewJobs.has(out)) {
    previewJobs.set(out, makeMedia({ src, out: out + '.tmp.jpg', size: 2560, quality: 0.85 }, 0)
      .then(() => fsp.rename(out + '.tmp.jpg', out)).then(() => out).finally(() => previewJobs.delete(out)));
  }
  return previewJobs.get(out);
}
(async () => { // keep previews under 5 GB, oldest out first
  const list = await Promise.all((await fsp.readdir(PREVIEW_DIR)).map(async (n) => { const p = path.join(PREVIEW_DIR, n); return { p, st: await fsp.stat(p) }; }));
  let total = list.reduce((a, f) => a + f.st.size, 0);
  for (const f of list.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs)) { if (total < 5e9) break; await fsp.rm(f.p, { force: true }); total -= f.st.size; }
})().catch(() => {});

// Make every thumbnail of the opened folder in the background, so scrolling never waits.
let warmed = '';
function warmThumbs(files) {
  const sel = selection(), key = `${sel}|${files.length}`;
  if (key === warmed) return;
  warmed = key;
  for (let i = mediaQueue.length - 1; i >= 0; i--) if (mediaQueue[i].prio === 2) mediaQueue.splice(i, 1)[0].rej(new Error('cancelled'));
  const paths = files.map((f) => find(f.key)?.file);
  (async () => {
    let i = 0;
    await Promise.all(Array.from({ length: HELPERS }, async () => {
      while (i < paths.length && selection() === sel) await thumbnail(paths[i++], 2).catch(() => {});
    }));
  })();
}

// Fallback when a helper fails: sips for photos, Quick Look for videos.
async function macThumb(src, out, isVideo) {
  const toJpeg = (from) => run('/usr/bin/sips', ['-Z', '360', '-s', 'format', 'jpeg', '-s', 'formatOptions', '70', from, '--out', out], { timeout: 60000 });
  if (!isVideo) return toJpeg(src);
  const tmp = await fsp.mkdtemp(path.join(CACHE, 'ql-'));
  try {
    await run('/usr/bin/qlmanage', ['-t', '-s', '360', '-o', tmp, src], { timeout: 60000 });
    const png = (await fsp.readdir(tmp)).find((n) => n.endsWith('.png')); // qlmanage exits 0 even when it made nothing
    if (!png) throw new Error(`Quick Look could not read ${path.basename(src)}`);
    await toJpeg(path.join(tmp, png));
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

const thumbLimit = limiter(3);
const thumbJobs = new Map();

// Chrome cannot show HEIC: serve a full-size JPEG made once by sips.
const heicLimit = limiter(2);
const heicJobs = new Map();
async function heicJpeg(src) {
  const st = await fsp.stat(src);
  const out = path.join(TRANS_DIR, `${idOf(src)}-${Math.round(st.mtimeMs)}.jpg`);
  if (fs.existsSync(out)) return out;
  if (!heicJobs.has(out)) {
    heicJobs.set(out, heicLimit(async () => {
      await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', src, '--out', out + '.tmp.jpg'], { timeout: 60000 });
      await fsp.rename(out + '.tmp.jpg', out);
      return out;
    }).finally(() => heicJobs.delete(out)));
  }
  return heicJobs.get(out);
}

async function thumbnail(src, prio = 1) {
  const st = await fsp.stat(src);
  const out = path.join(THUMB_DIR, `${idOf(src)}-${Math.round(st.mtimeMs)}.jpg`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (thumbJobs.has(out)) {
    const queued = mediaQueue.find((t) => t.job.out === out + '.tmp.jpg'); // now visible: ahead of the background ones
    if (queued) queued.prio = Math.min(queued.prio, prio);
    return thumbJobs.get(out);
  }
  const isVideo = kindOf(src) === 'video';
  const tmp = out + '.tmp.jpg';
  const viaFfmpeg = () => run('ffmpeg', [
    '-v', 'error', ...(isVideo ? ['-ss', '0.5'] : []), '-i', src,
    '-frames:v', '1', '-vf', 'scale=360:360:force_original_aspect_ratio=decrease', '-q:v', '5',
    '-y', tmp,
  ]);
  // Fast helper → macOS command-line tools → ffmpeg if installed. If all fail, the browser draws the file itself.
  const make = () => makeMedia({ src, out: tmp, size: 360, video: isVideo }, prio)
    .catch((e) => { if (e.message === 'cancelled' || !IS_MAC) throw e; return thumbLimit(() => macThumb(src, tmp, isVideo)); })
    .catch(async (e) => { if (e.message !== 'cancelled' && await hasFfmpeg()) return thumbLimit(viaFfmpeg); throw e; });
  const job = Promise.resolve(make().then(() => fsp.rename(out + '.tmp.jpg', out)).then(() => out))
    .finally(() => thumbJobs.delete(out));
  thumbJobs.set(out, job);
  return job;
}

// HEVC fallback: only used when the browser reports it cannot decode the original.
let encoderArgs = null;
async function pickEncoder() {
  if (encoderArgs) return encoderArgs;
  const candidates = IS_MAC ? [['h264_videotoolbox', '-q:v', '60']] : [
    ['h264_nvenc', '-preset', 'p4', '-cq', '23'],
    ['h264_qsv', '-global_quality', '23'],
    ['h264_amf', '-quality', 'balanced'],
  ];
  for (const [enc, ...opts] of candidates) {
    try {
      await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=256x256:d=0.2', '-c:v', enc, '-f', 'null', '-']);
      console.log(`[transcode] using hardware encoder ${enc}`);
      return (encoderArgs = ['-c:v', enc, ...opts]);
    } catch {}
  }
  console.log('[transcode] using libx264 (software)');
  return (encoderArgs = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23']);
}
const transLimit = limiter(1);
const transJobs = new Map();
const transcodedPath = (src) => path.join(TRANS_DIR, `${idOf(src)}.mp4`);
function transcode(src) {
  const out = transcodedPath(src);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (transJobs.has(out)) return transJobs.get(out);
  const job = transLimit(async () => {
    const t0 = Date.now();
    if (IS_MAC && !(await hasFfmpeg())) {
      await run('/usr/bin/avconvert', ['--preset', 'Preset1920x1080', '--source', src, '--output', out + '.tmp.mp4', '--replace']);
      await fsp.rename(out + '.tmp.mp4', out);
      console.log(`[transcode] ${path.basename(src)} done in ${((Date.now() - t0) / 1000).toFixed(1)}s (avconvert)`);
      return out;
    }
    const enc = await pickEncoder();
    // No HDR tone-mapping: it made conversion ~2.5x slower, and a preview only needs to be recognisable.
    await run('ffmpeg', ['-v', 'error', '-hwaccel', 'auto', '-i', src, '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', "scale='min(1920,iw)':-2,format=yuv420p", ...enc, '-c:a', 'aac', '-b:a', '160k',
      '-movflags', '+faststart', '-y', out + '.tmp.mp4']);
    await fsp.rename(out + '.tmp.mp4', out);
    console.log(`[transcode] ${path.basename(src)} done in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    return out;
  }).finally(() => transJobs.delete(out));
  transJobs.set(out, job);
  return job;
}

// ---------- SSD read-ahead cache (photos + videos) ----------
// The input drive is a USB device that reads 2–75 MB/s and sometimes FREEZES for 10–40 s.
// The client sends the files around the current position (current, next 40, previous 3) in
// priority order; we copy them ONE AT A TIME (sequential reads are fastest on flash) into
// .cache/videos on the local SSD while the drive is responsive, up to READ_AHEAD_BYTES ahead,
// so a freeze is absorbed by files already copied. /media/src serves the copy once complete —
// without touching the input drive at all.
// Off by default on macOS, where photos usually live on a fast SSD already ("readAhead": true in config.json turns it on).
const READ_AHEAD = config.readAhead ?? !IS_MAC;
const VCACHE_DIR = path.join(CACHE, 'videos');
const VCACHE_MAX = (config.cacheGB || config.videoCacheGB || 8) * 1e9;
const READ_AHEAD_BYTES = (config.readAheadGB || 1.5) * 1e9;
fs.mkdirSync(VCACHE_DIR, { recursive: true });
const vcache = new Map(); // cache file -> { size, used }
for (const n of fs.readdirSync(VCACHE_DIR)) {
  const p = path.join(VCACHE_DIR, n);
  if (n.endsWith('.part')) { fs.rmSync(p, { force: true }); continue; } // interrupted copy
  const st = fs.statSync(p);
  vcache.set(p, { size: st.size, used: st.mtimeMs });
}
const vcachePath = (src) => path.join(VCACHE_DIR, idOf(src) + path.extname(src).toLowerCase());
let vWanted = [];            // source paths, highest priority first
let vActive = null;          // copy in progress: { src, total, copied, abort }
const vFailed = new Set();   // don't retry files that failed to copy this session

function vDrop(p) { vcache.delete(p); fsp.rm(p, { force: true }).catch(() => {}); }

// Serve from cache only if the copy matches the source size from the last listing. Deliberately no
// stat() on the input drive here: when that drive freezes, the stat froze too and cached files stalled.
function cachedFile(src) {
  const p = vcachePath(src);
  const e = vcache.get(p);
  if (!e) return null;
  const size = srcSizes.get(src);
  if (size !== undefined && size !== e.size) { vDrop(p); return null; }
  e.used = Date.now();
  return p;
}

function vMakeRoom(need) {
  const keep = new Set(vWanted.map(vcachePath));
  let total = [...vcache.values()].reduce((a, e) => a + e.size, 0);
  const lru = [...vcache.entries()].filter(([p]) => !keep.has(p)).sort((a, b) => a[1].used - b[1].used);
  for (const [p, e] of lru) {
    if (total + need <= VCACHE_MAX) break;
    vDrop(p);
    total -= e.size;
  }
  return total + need <= VCACHE_MAX;
}

function vSetWanted(keys) {
  if (!READ_AHEAD) return;
  // Keep priority order, but stop once READ_AHEAD_BYTES worth of files is wanted (the first always stays).
  vWanted = [];
  let bytes = 0;
  for (const p of keys.map((k) => find(k)?.file).filter((p) => p && kindOf(path.basename(p)))) {
    bytes += srcSizes.get(p) || 0;
    if (vWanted.length && bytes > READ_AHEAD_BYTES) break;
    vWanted.push(p);
  }
  if (vActive && !vWanted.includes(vActive.src)) vActive.abort(); // user jumped away: free the drive
  vPump();
}

function vPump() {
  if (vActive) return;
  const src = vWanted.find((p) => !vcache.has(vcachePath(p)) && !vFailed.has(p));
  if (src) vCopy(src);
}

async function vCopy(src) {
  const dst = vcachePath(src);
  const part = dst + '.part';
  const job = { src, total: 0, copied: 0, aborted: false, rs: null };
  job.abort = () => { job.aborted = true; if (job.rs) job.rs.destroy(new Error('aborted')); };
  vActive = job;
  const t0 = Date.now();
  try {
    job.total = (await fsp.stat(src)).size;
    if (job.aborted) throw new Error('aborted'); // jumped away while we were still stat-ing
    if (!vMakeRoom(job.total)) throw new Error('larger than the video cache');
    const rs = (job.rs = fs.createReadStream(src, { highWaterMark: 4 << 20 }));
    const ws = fs.createWriteStream(part);
    rs.on('data', (c) => { job.copied += c.length; });
    await require('stream/promises').pipeline(rs, ws);
    await fsp.rename(part, dst);
    vcache.set(dst, { size: job.total, used: Date.now() });
    const sec = (Date.now() - t0) / 1000;
    // Log videos and anything slow (a drive freeze), not every photo.
    if (kindOf(src) === 'video' || sec > 2) console.log(`[cache] ${path.basename(src)} ${(job.total / 1e6).toFixed(0)} MB in ${sec.toFixed(1)}s (${(job.total / 1e6 / Math.max(sec, 0.01)).toFixed(0)} MB/s)`);
  } catch (e) {
    await fsp.rm(part, { force: true }).catch(() => {});
    if (!job.aborted) { vFailed.add(src); console.log(`[vcache] skip ${path.basename(src)}: ${e.message}`); }
  } finally {
    vActive = null;
    vPump();
  }
}

function vStatus() {
  return {
    cached: vWanted.filter((p) => vcache.has(vcachePath(p))).map((p) => path.basename(p)),
    active: vActive && { name: path.basename(vActive.src), pct: vActive.total ? Math.round((vActive.copied / vActive.total) * 100) : 0 },
    wanted: vWanted.length,
  };
}

// ---------- HTTP ----------
function sendJSON(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

async function sendFile(req, res, file, cache = 'private, max-age=3600') {
  let st;
  try { st = await fsp.stat(file); } catch { res.writeHead(404); return res.end('not found'); }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache };
  if (range) {
    const start = range[1] ? +range[1] : st.size - +range[2];
    const end = range[1] && range[2] ? Math.min(+range[2], st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': st.size });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }
}

async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body ? JSON.parse(body) : {};
}

async function apiState() {
  const set = activeSet();
  const tags = await Promise.all(set.tags.map(async (t) => {
    const p = tagDir(t);
    return { ...t, single: isSingle(t), path: p, exists: await isDir(p), count: await countMedia(p) };
  }));
  const base = { mac: IS_MAC, win: IS_WIN, base: config.base, baseOk: await isDir(config.base), mode: set.mode, tags, first: set.first || null,
    set: set.id, kind: set.kind, sets: config.sets.map(({ id, name }) => ({ id, name })), advance: config.advance !== false,
    canCut: await canCut(), sort: config.sort || 'old', recent: state.recent, readAhead: READ_AHEAD };
  const list = SOURCES, srcId = selection();
  const lists = await Promise.all(list.map(async (s) => ((await isDir(s.dir)) ? listMedia(s.dir, s.only) : null)));
  // Folders with the same name are told apart by their parent.
  const label = (s) => { const n = path.basename(s.dir) || s.dir; return list.some((o) => o !== s && path.basename(o.dir) === n) ? `${path.basename(path.dirname(s.dir))}/${n}` : n; };
  const sources = await Promise.all(list.map(async (s, i) => ({ id: s.id, path: s.dir, name: label(s), partial: !!s.only, missing: !lists[i], hidden: IS_MAC ? 0 : await countHeic(s.dir) })));
  if (!lists.some(Boolean)) return { ...base, sources, missing: true, files: [], assigned: {} };
  const files = list.flatMap((s, i) => (lists[i] || []).map((f) => ({ key: `${s.id}/${f.name}`, src: s.id, ...f })));
  if (srcId === selection()) warmThumbs(files);
  // Only return tags for photos that are here; keep the rest (they may belong to a wider selection).
  const ids = new Set([PENDING, ...set.tags.map((t) => t.id)]);
  const assigned = {};
  const mine = new Map(list.map((s) => [s.id, answers(s.dir)]));
  for (const f of files) { const t = idsOf(mine.get(f.src), f.name).filter((x) => ids.has(x)); if (t.length) assigned[f.key] = t; }
  const before = list.length === 1 && folder(list[0].dir).last;
  const last = state.last?.selection === srcId ? state.last.key : before ? `${list[0].id}/${before}` : null;
  return { ...base, srcId, sources, files, assigned, last };
}

const POST = {
  '/api/pick': apiPick,
  '/api/drop': apiDrop,
  '/api/first': apiFirst,
  '/api/addtag': apiAddTag,
  '/api/open': async ({ sources }) => {
    if (!Array.isArray(sources)) throw new Error('bad request');
    await openSources(sources.map((s) => ({ dir: String(s?.path || ''), only: Array.isArray(s?.names) ? s.names.map(String) : null })));
    return {};
  },
  '/api/settings': async (b) => { await apiSettings(b); return {}; },
  '/api/transfer': async (b) => ({ results: await apiTransfer(b) }),
  '/api/trash': apiTrash,
  '/api/cut': apiCut,
  '/api/cut/cancel': async () => { cancelCut?.(); return {}; },
  '/api/tag': async ({ key, tags }) => { // the complete list of tags for one photo
    const f = find(key);
    if (!f || !Array.isArray(tags) || !tags.every((id) => id === PENDING || activeSet().tags.some((t) => t.id === id))) throw new Error('bad tag');
    setIds(answers(f.source.dir), f.name, [...new Set(tags)]);
    await saveState();
    return {};
  },
  '/api/set': async ({ id }) => {
    if (!config.sets.some((s) => s.id === id)) throw new Error('bad set');
    config.set = id;
    await saveConfig();
    return {};
  },
  '/api/advance': async ({ on }) => { config.advance = !!on; await saveConfig(); return {}; },
  '/api/sort': async ({ sort }) => {
    if (!['old', 'new', 'folder'].includes(sort)) throw new Error('bad sort');
    config.sort = sort;
    await saveConfig();
    return {};
  },
  '/api/position': async ({ key }) => {
    const f = find(key);
    if (!f) throw new Error('bad name');
    folder(f.source.dir).last = f.name;
    state.last = { selection: selection(), key };
    await saveState();
    return {};
  },
  '/api/reveal': async ({ key }) => {
    const file = find(key)?.file;
    if (!file || !(await exists(file))) throw new Error('檔案不存在');
    await revealFile(file);
    return {};
  },
  '/api/transcode': async ({ key }) => {
    const src = find(key)?.file;
    if (!src) throw new Error('bad name');
    await transcode(src);
    return { url: `/transcoded?key=${encodeURIComponent(key)}` };
  },
  '/api/prefetch': async ({ keys }) => { vSetWanted(keys || []); return vStatus(); },
};

// This server can move and trash files, so other websites open in the browser must not be able to call it:
// Host blocks DNS rebinding, Origin blocks cross-site requests.
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);
const allowed = (req) => HOSTS.has(req.headers.host)
  && (req.headers.origin ? HOSTS.has(req.headers.origin.replace(/^http:\/\//, '')) : req.method !== 'POST' || !req.headers['sec-fetch-site']);

const server = http.createServer(async (req, res) => {
  try {
    if (!allowed(req)) { res.writeHead(403); return res.end('forbidden'); }
    const url = new URL(req.url, 'http://localhost');
    const p = decodeURIComponent(url.pathname);


    if (req.method === 'POST') {
      if (!Object.hasOwn(POST, p)) { res.writeHead(404); return res.end(); }
      try { return sendJSON(res, 200, await POST[p](await readBody(req))); }
      catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (p === '/api/state') return sendJSON(res, 200, await apiState());
    if (p === '/api/progress') return sendJSON(res, 200, job || {});

    if (p === '/media' || p === '/preview' || p === '/thumb' || p === '/transcoded') {
      const f = find(url.searchParams.get('key'));
      if (!f) { res.writeHead(410); return res.end(); } // not a photo of the folders open now
      const { file, name } = f;
      if (p === '/transcoded') return sendFile(req, res, transcodedPath(file));
      try {
        if (p === '/thumb') {
          const small = await thumbnail(file).catch((e) => { if (kindOf(name) === 'image' && !isHeic(name)) return file; throw e; });
          return sendFile(req, res, small, 'no-cache');
        }
        if (p === '/preview' && kindOf(name) === 'image') {
          const small = await preview(file).catch(() => null); // unreadable by ImageIO: send the original instead
          if (small) return sendFile(req, res, small, 'no-cache');
        }
        return sendFile(req, res, isHeic(name) ? await heicJpeg(file) : cachedFile(file) || file, 'no-cache');
      } catch (e) { res.writeHead(500); return res.end(String(e.message)); }
    }

    const file = path.join(ROOT, 'public', p === '/' ? 'index.html' : p.slice(1));
    if (!file.startsWith(path.join(ROOT, 'public') + path.sep)) { res.writeHead(403); return res.end(); }
    return sendFile(req, res, file, 'no-cache');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJSON(res, 500, { error: e.message });
    else res.destroy();
  }
});

function openBrowser() {
  if (!OPEN) return;
  const url = `http://localhost:${PORT}`;
  const [cmd, args] = IS_MAC ? ['/usr/bin/open', [url]] : IS_WIN ? ['cmd.exe', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  spawn(cmd, args, { stdio: 'ignore', windowsHide: true }).on('error', () => console.log(`請在瀏覽器開啟 ${url}`));
}
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') openBrowser(); // started twice: show the one that is already running
  process.exitCode = 1;
  console.error(e.code === 'EADDRINUSE' ? `Photo Picker 已經開著了：http://localhost:${PORT}` : e.message);
  setTimeout(() => process.exit(1), 500);
});
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Photo Picker running at http://localhost:${PORT}`);
  console.log(`  photos : ${SOURCES.map((s) => s.dir).join(', ') || '(choose in the browser)'}`);
  console.log(`  folders: ${config.base}`);
  openBrowser();
});
