// Photo Picker — local server for browsing trip photos/videos and copying picks.
// Zero dependencies: Node >= 18. Windows also needs ffmpeg on PATH (thumbnails, HEVC fallback);
// macOS uses its built-in tools (sips, qlmanage, avconvert) and only prefers ffmpeg for video if present.
'use strict';
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawn } = require('child_process');
const IS_MAC = process.platform === 'darwin';

const ROOT = __dirname;
const CONFIG_FILE = path.resolve(process.argv[2] || path.join(ROOT, 'config.json'));
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch {}
// Default folders are opened on every start (if they exist); otherwise the last used ones.
// Folders chosen in the UI apply until the next restart, unless saved as the new default.
const defaults = config.defaults || {};
const useDefaults = defaults.sourceDir && defaults.targetDir && fs.existsSync(defaults.sourceDir) && fs.existsSync(defaults.targetDir);
let SRC = (useDefaults ? defaults.sourceDir : config.sourceDir) || '';   // input folder
let DST = (useDefaults ? defaults.targetDir : config.targetDir) || '';   // output folder
const PORT = config.port || 8765;
const CACHE = path.join(ROOT, '.cache');
const THUMB_DIR = path.join(CACHE, 'thumbs');
const TRANS_DIR = path.join(CACHE, 'transcoded');
const STATE_FILE = path.join(path.dirname(CONFIG_FILE), 'state.json'); // stash lives next to its config
for (const d of [THUMB_DIR, TRANS_DIR]) fs.mkdirSync(d, { recursive: true });

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXT = new Set(['.mov', '.mp4', '.m4v', '.webm']);
const MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp',
  // Chrome only plays QuickTime when it is labelled as mp4 (same ISO-BMFF container).
  '.mov': 'video/mp4', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
};

const kindOf = (name) => {
  if (name.startsWith('._')) return null; // macOS metadata companions on exFAT/FAT drives, not real photos
  const ext = path.extname(name).toLowerCase();
  return IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : null;
};
// "20260715_062917-48637761.mov" -> "20260715_062917-48637761". Lets us recognise files that
// were renamed after copying (e.g. "...-5402935走樓梯.mov") as already saved.
const keyOf = (name) => (name.match(/^(\d{8}_\d{6}-\d+)/) || [null, path.parse(name).name])[1];
// Short stable id for a path: used for cache file names and in media URLs, so same-named files
// from different folders never collide in the disk cache or the browser cache.
const idOf = (p) => crypto.createHash('sha1').update(path.resolve(p).toLowerCase()).digest('hex').slice(0, 12);
const isDir = async (p) => { try { return (await fsp.stat(p)).isDirectory(); } catch { return false; } };

// ---------- persistent state ----------
// Stash and last position are kept per input folder, so switching folders never loses picks.
let state = { folders: {}, recent: [] };
try { state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) }; } catch {}
if (state.stash) { // migrate the old single-folder format
  state.folders[SRC] = { stash: state.stash, last: state.last };
  delete state.stash; delete state.last;
}
const saveState = () => fsp.writeFile(STATE_FILE, JSON.stringify(state, null, 2));
const saveConfig = () => fsp.writeFile(CONFIG_FILE, JSON.stringify({ ...config, sourceDir: SRC, targetDir: DST, defaults, port: PORT }, null, 2));
const folder = () => (state.folders[SRC] ||= { stash: [], last: null });

// ---------- directory listings ----------
const srcSizes = new Map(); // input file path -> size from the last listing (lets the cache skip touching the drive)
async function listMedia(dir) {
  // The USB input device sometimes fails a directory read outright ("UNKNOWN" error): retry once.
  const names = (await fsp.readdir(dir).catch(() => new Promise((r) => setTimeout(r, 800)).then(() => fsp.readdir(dir))))
    .filter(kindOf);
  names.sort((a, b) => a.localeCompare(b, 'en')); // names start with a timestamp → chronological
  const files = await Promise.all(names.map(async (name) => {
    // A file being moved/synced by another program can be locked (EPERM) or vanish mid-scan: skip it.
    try {
      const st = await fsp.stat(path.join(dir, name));
      if (dir === SRC) srcSizes.set(path.join(dir, name), st.size);
      return { name, kind: kindOf(name), size: st.size, key: keyOf(name) };
    } catch { return null; }
  }));
  return files.filter(Boolean);
}

// Resolve a client-supplied name inside a root directory, refusing path traversal.
function safeJoin(root, name) {
  if (!root || !name || name.includes('/') || name.includes('\\') || name.includes('..')) return null;
  return path.join(root, name);
}

// ---------- folder picker ----------
async function listDrives() {
  if (IS_MAC) return listMacPlaces();
  const letters = 'CDEFGHIJKLMNOPQRSTUVWXYZAB'.split('');
  const found = await Promise.all(letters.map(async (l) => ((await isDir(`${l}:\\`)) ? `${l}:\\` : null)));
  return found.filter(Boolean).map((p) => ({ name: p, path: p }));
}

// macOS has no drive letters: offer the usual home folders plus every mounted volume.
async function listMacPlaces() {
  const home = os.homedir();
  const places = [
    ['個人專屬', home], ['桌面', path.join(home, 'Desktop')], ['圖片', path.join(home, 'Pictures')],
    ['下載項目', path.join(home, 'Downloads')], ['文件', path.join(home, 'Documents')],
  ].map(([name, p]) => ({ name, path: p }));
  const volumes = (await fsp.readdir('/Volumes').catch(() => []))
    .filter((n) => !n.startsWith('.'))
    .map((n) => ({ name: n, path: path.join('/Volumes', n) }));
  const all = [...places, ...volumes];
  const ok = await Promise.all(all.map((d) => isDir(d.path)));
  return all.filter((_, i) => ok[i]);
}

async function apiDirs(dir) {
  if (!dir) return { path: '', parent: null, dirs: await listDrives(), media: 0 };
  dir = path.resolve(dir);
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !/^[$.]/.test(e.name) && e.name !== 'System Volume Information')
    .map((e) => ({ name: e.name, path: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
  const media = entries.filter((e) => e.isFile() && kindOf(e.name)).length;
  const parent = path.dirname(dir) === dir ? '' : path.dirname(dir); // '' = drive list
  return { path: dir, parent, dirs, media };
}

async function apiSetConfig({ sourceDir, targetDir }) {
  if (!sourceDir || !(await isDir(sourceDir))) throw new Error(`找不到輸入資料夾：${sourceDir || '(未選擇)'}`);
  if (!targetDir || !(await isDir(targetDir))) throw new Error(`找不到輸出資料夾：${targetDir || '(未選擇)'}`);
  const src = path.resolve(sourceDir);
  const dst = path.resolve(targetDir);
  if (src.toLowerCase() === dst.toLowerCase()) throw new Error('輸入和輸出不能是同一個資料夾');
  SRC = src; DST = dst;
  state.recent = [src, dst, ...state.recent.filter((p) => p !== src && p !== dst)].slice(0, 10);
  await Promise.all([saveConfig(), saveState()]);
  console.log(`[config] input : ${SRC}\n[config] output: ${DST}`);
}

async function apiSetDefaults({ sourceDir, targetDir }) {
  if (!sourceDir || !(await isDir(sourceDir))) throw new Error(`找不到輸入資料夾：${sourceDir || '(未選擇)'}`);
  if (!targetDir || !(await isDir(targetDir))) throw new Error(`找不到輸出資料夾：${targetDir || '(未選擇)'}`);
  defaults.sourceDir = path.resolve(sourceDir);
  defaults.targetDir = path.resolve(targetDir);
  await saveConfig();
  console.log(`[config] default input : ${defaults.sourceDir}\n[config] default output: ${defaults.targetDir}`);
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
  activate
  try
    if (item 2 of argv) is "" then
      set f to choose folder with prompt (item 1 of argv)
    else
      set f to choose folder with prompt (item 1 of argv) default location (POSIX file (item 2 of argv))
    end if
  on error number -128
    return ""
  end try
  return POSIX path of f
end run`;
async function pickNativeMac({ title, initial }) {
  const start = initial && (await isDir(initial)) ? path.resolve(initial) : '';
  const out = (await run('/usr/bin/osascript', ['-e', MAC_PICK, title, start])).replace(/\n$/, '');
  return out ? path.resolve(out) : null; // resolve() drops the trailing slash
}

let pickBusy = false;
async function pickNative({ title, ok, initial }) {
  if (pickBusy) throw new Error('選擇資料夾視窗已經開著了');
  pickBusy = true;
  try {
    if (IS_MAC) return await pickNativeMac({ title, initial });
    if (!picker || picker.dead) picker = startPicker();
    const p = picker;
    await p.ready;
    const req = Buffer.from(JSON.stringify({ title, ok, initial: initial || '' }), 'utf8').toString('base64');
    p.proc.stdin.write(req + '\n');
    const line = await p.next();
    if (line.startsWith('ERR ')) throw new Error(Buffer.from(line.slice(4), 'base64').toString('utf8'));
    return line ? Buffer.from(line, 'base64').toString('utf8') : null;
  } finally {
    pickBusy = false;
  }
}
if (process.platform === 'win32') picker = startPicker(); // warm it up now, so the first click is instant

async function apiMkdir({ parent, name }) {
  name = (name || '').trim();
  if (!parent || !name || /[<>:"/\\|?*]/.test(name) || name === '.' || name === '..') throw new Error('資料夾名稱不合法');
  const target = path.join(parent, name);
  try { await fsp.mkdir(target); } catch (e) { throw new Error(e.code === 'EEXIST' ? '資料夾已存在' : e.message); }
  return target;
}

// ---------- "show in Explorer / Finder" + verification ----------
// Checks a file on disk; for an output file also compares it with its source (matched by timestamp key).
async function apiFileInfo(which, name) {
  const file = safeJoin(which === 'src' ? SRC : DST, name);
  if (!file) throw new Error('bad name');
  let st;
  try { st = await fsp.stat(file); } catch { return { path: file, exists: false }; }
  const info = { path: file, exists: true, size: st.size, mtime: st.mtimeMs };
  // Find the counterpart in the other folder (same timestamp key, so renamed copies still match).
  const otherDir = which === 'dst' ? SRC : DST;
  const other = (await fsp.readdir(otherDir).catch(() => [])).find((n) => kindOf(n) && keyOf(n) === keyOf(name));
  const otherSt = other && (await fsp.stat(path.join(otherDir, other)).catch(() => null));
  if (otherSt && which === 'dst') {
    info.sourceSize = otherSt.size;
    info.sizeMatches = otherSt.size === st.size;
  } else if (otherSt) { // input file: is it backed up?
    info.backupName = other;
    info.backupSize = otherSt.size;
    info.sizeMatches = otherSt.size === st.size;
  }
  return info;
}

function revealFile(file) {
  if (IS_MAC) return run('/usr/bin/open', ['-R', file]);
  // explorer.exe needs the exact form /select,"C:\path" — so bypass Node's argument quoting.
  spawn('explorer.exe', [`/select,"${file}"`], { windowsVerbatimArguments: true, detached: true, stdio: 'ignore' }).unref();
}

// ---------- media helpers ----------
// Resolves with stdout. `timeout` (ms) kills a stuck tool; 0 = wait forever.
function run(cmd, args, { timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, timeout });
    let err = '';
    const out = [];
    p.stdout.on('data', (d) => out.push(d));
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

// macOS thumbnails without ffmpeg: sips for photos, Quick Look for videos.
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

function thumbnail(src) {
  const out = path.join(THUMB_DIR, `${idOf(src)}.jpg`);
  if (fs.existsSync(out)) return Promise.resolve(out);
  if (thumbJobs.has(out)) return thumbJobs.get(out);
  const isVideo = kindOf(src) === 'video';
  const tmp = out + '.tmp.jpg';
  const viaFfmpeg = () => run('ffmpeg', [
    '-v', 'error', ...(isVideo ? ['-ss', '0.5'] : []), '-i', src,
    '-frames:v', '1', '-vf', 'scale=360:360:force_original_aspect_ratio=decrease', '-q:v', '5',
    '-y', tmp,
  ]);
  const make = async () => (IS_MAC && !(isVideo && await hasFfmpeg()) ? macThumb(src, tmp, isVideo) : viaFfmpeg());
  const job = thumbLimit(() => make().then(() => fsp.rename(out + '.tmp.jpg', out)).then(() => out))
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

function vSetWanted(names) {
  // Keep priority order, but stop once READ_AHEAD_BYTES worth of files is wanted (the first always stays).
  vWanted = [];
  let bytes = 0;
  for (const p of names.map((n) => safeJoin(SRC, n)).filter((p) => p && kindOf(p))) {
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
  const base = { sourceDir: SRC, targetDir: DST, recent: state.recent, defaults };
  // The UI opens the folder picker when either folder is missing (first run, unplugged drive…).
  if (!SRC || !(await isDir(SRC))) return { ...base, needsSetup: true };
  if (!DST || !(await isDir(DST))) return { ...base, needsSetup: true };
  const [source, target] = await Promise.all([listMedia(SRC), listMedia(DST)]);
  const savedKeys = new Set(target.map((f) => f.key));
  for (const f of source) f.saved = savedKeys.has(f.key);
  // Drop stash entries that no longer exist or are already saved.
  const srcNames = new Set(source.map((f) => f.name));
  const fo = folder();
  fo.stash = fo.stash.filter((n) => srcNames.has(n) && !savedKeys.has(keyOf(n)));
  return { ...base, srcId: idOf(SRC), dstId: idOf(DST), source, target, stash: fo.stash, last: fo.last };
}

async function apiCommit() {
  if (!SRC || !DST) throw new Error('尚未選擇輸入 / 輸出資料夾');
  const target = await listMedia(DST);
  const savedKeys = new Set(target.map((f) => f.key));
  const fo = folder();
  const results = [];
  for (const name of [...fo.stash]) {
    const src = safeJoin(SRC, name);
    const dst = safeJoin(DST, name);
    if (savedKeys.has(keyOf(name))) { results.push({ name, status: 'exists' }); continue; }
    try {
      await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL); // never overwrite
      const st = await fsp.stat(src);
      await fsp.utimes(dst, st.atime, st.mtime); // keep original timestamp
      // Read the copy back from disk: only report success if it is really there with the full size.
      const out = await fsp.stat(dst);
      if (out.size !== st.size) throw new Error(`複製不完整（${out.size} / ${st.size} bytes）`);
      results.push({ name, status: 'copied' });
    } catch (e) {
      results.push({ name, status: 'error', error: e.message });
    }
  }
  const done = new Set(results.filter((r) => r.status !== 'error').map((r) => r.name));
  fo.stash = fo.stash.filter((n) => !done.has(n));
  await saveState();
  return results;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = decodeURIComponent(url.pathname);
    const name = url.searchParams.get('name');
    const post = req.method === 'POST';

    if (p === '/api/state') return sendJSON(res, 200, await apiState());
    if (p === '/api/dirs') {
      try { return sendJSON(res, 200, await apiDirs(url.searchParams.get('path') || '')); }
      catch (e) { return sendJSON(res, 400, { error: `無法開啟：${e.message}` }); }
    }
    if (p === '/api/config' && post) {
      try { await apiSetConfig(await readBody(req)); return sendJSON(res, 200, { ok: true }); }
      catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (p === '/api/defaults' && post) {
      try { await apiSetDefaults(await readBody(req)); return sendJSON(res, 200, { defaults }); }
      catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (p === '/api/pick-native' && post) {
      const b = await readBody(req);
      try {
        const picked = await pickNative({
          title: b.which === 'target' ? '選擇輸出資料夾（挑選的照片要複製到這裡）' : '選擇輸入資料夾（要瀏覽的照片 / 影片）',
          ok: '選擇此資料夾',
          initial: b.initial,
        });
        return sendJSON(res, 200, picked ? { path: picked } : { cancelled: true });
      } catch (e) { return sendJSON(res, 500, { error: e.message }); }
    }
    if (p === '/api/mkdir' && post) {
      try { return sendJSON(res, 200, { path: await apiMkdir(await readBody(req)) }); }
      catch (e) { return sendJSON(res, 400, { error: e.message }); }
    }
    if (p === '/api/stash' && post) {
      const { name: n, on } = await readBody(req);
      if (!safeJoin(SRC, n)) return sendJSON(res, 400, { error: 'bad name' });
      const fo = folder();
      fo.stash = fo.stash.filter((x) => x !== n);
      if (on) fo.stash.push(n);
      await saveState();
      return sendJSON(res, 200, { stash: fo.stash });
    }
    if (p === '/api/position' && post) {
      folder().last = (await readBody(req)).name || null;
      await saveState();
      return sendJSON(res, 200, { ok: true });
    }
    if (p === '/api/fileinfo') {
      const which = url.searchParams.get('which') === 'src' ? 'src' : 'dst';
      return sendJSON(res, 200, await apiFileInfo(which, name));
    }
    if (p === '/api/reveal' && post) {
      const { which, name: n } = await readBody(req);
      const info = await apiFileInfo(which === 'src' ? 'src' : 'dst', n);
      if (!info.exists) return sendJSON(res, 404, { ...info, error: `檔案不存在：${info.path}` });
      await revealFile(info.path);
      return sendJSON(res, 200, info);
    }
    if (p === '/api/commit' && post) return sendJSON(res, 200, { results: await apiCommit() });
    if (p === '/api/transcode' && post) {
      const src = safeJoin(SRC, name);
      if (!src) return sendJSON(res, 400, { error: 'bad name' });
      await transcode(src);
      return sendJSON(res, 200, { url: `/transcoded?d=${idOf(SRC)}&name=${encodeURIComponent(name)}` });
    }

    if (p === '/api/prefetch' && post) {
      vSetWanted((await readBody(req)).names || []);
      return sendJSON(res, 200, vStatus());
    }
    if (p === '/api/vcache') return sendJSON(res, 200, vStatus());

    if (p === '/media/src' || p === '/media/dst') {
      const file = safeJoin(p === '/media/src' ? SRC : DST, name);
      if (!file) return sendJSON(res, 400, { error: 'bad name' });
      const cached = p === '/media/src' && cachedFile(file);
      return sendFile(req, res, cached || file);
    }
    if (p === '/transcoded') {
      const src = safeJoin(SRC, name);
      if (!src) return sendJSON(res, 400, { error: 'bad name' });
      return sendFile(req, res, transcodedPath(src));
    }
    if (p === '/thumb/src' || p === '/thumb/dst') {
      const file = safeJoin(p === '/thumb/src' ? SRC : DST, name);
      if (!file) return sendJSON(res, 400, { error: 'bad name' });
      try { return sendFile(req, res, await thumbnail(file), 'private, max-age=86400'); }
      catch (e) { res.writeHead(500); return res.end(String(e.message)); }
    }

    // static
    const rel = p === '/' ? 'index.html' : p.slice(1);
    const file = path.join(ROOT, 'public', rel);
    if (!file.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end(); }
    return sendFile(req, res, file, 'no-cache');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJSON(res, 500, { error: e.message });
    else res.destroy();
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Photo Picker running at http://localhost:${PORT}`);
  console.log(`  input : ${SRC || '(not set — choose in the browser)'}`);
  console.log(`  output: ${DST || '(not set — choose in the browser)'}`);
});
