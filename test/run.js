// End-to-end test: starts the real server on a temporary folder and checks tagging, copy, move, Trash and previews.
// Run with `npm test`. Uses only generated files; your own photos and settings are never touched.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), { spawn, execFileSync } = require('child_process');
const T = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), '.photo-picker-test-')));
const SRC = path.join(T, '旅行 照片'), PORT = 8790, B = `http://127.0.0.1:${PORT}`;
const WIN = process.platform === 'win32', MAC = process.platform === 'darwin';
let failed = 0;
const ok = (name, cond, info) => { if (!cond) failed++; console.log(cond ? 'PASS' : 'FAIL', name, cond ? '' : JSON.stringify(info)); };
const api = async (url, body, headers) => {
  const r = await fetch(B + url, body ? { method: 'POST', body: JSON.stringify(body), headers } : undefined);
  const text = await r.text();
  try { return { http: r.status, ...JSON.parse(text) }; } catch { return { http: r.status, text }; }
};
const read = (...p) => fs.readFileSync(path.join(T, ...p), 'utf8');
const has = (...p) => fs.existsSync(path.join(T, ...p));

(async () => {
  fs.mkdirSync(SRC);
  // A real 1200x800 photo, made by the system's own tools, plus plain files to move around.
  const photo = path.join(SRC, '20260715_100000-1.jpg');
  if (WIN) execFileSync('powershell.exe', ['-NoProfile', '-Command', `Add-Type -AssemblyName System.Drawing; $b = New-Object Drawing.Bitmap 1200,800; $g=[Drawing.Graphics]::FromImage($b); $g.Clear('SteelBlue'); $b.Save($env:PP_OUT,[Drawing.Imaging.ImageFormat]::Jpeg)`], { env: { ...process.env, PP_OUT: photo } });
  else if (MAC) {
    // 1x1 BMP scaled up by sips
    fs.writeFileSync(path.join(T, 'p.bmp'), Buffer.from('424d3a0000000000000036000000280000000100000001000000010018000000000004000000130b0000130b00000000000000000000b4824600', 'hex'));
    execFileSync('/usr/bin/sips', ['-z', '800', '1200', '-s', 'format', 'jpeg', path.join(T, 'p.bmp'), '--out', photo]);
  }
  for (const n of ["a..b c'd.jpg", 'copy.jpg', 'clash.jpg', 'bin1.jpg', '刪除 我.jpg', '._hidden.jpg']) fs.writeFileSync(path.join(SRC, n), `data ${n}`);
  for (let i = 0; i < 40; i++) for (const n of [`p${i}.jpg`, `p${i} (2).jpg`]) fs.writeFileSync(path.join(SRC, n), `src ${n}`);
  fs.mkdirSync(path.join(T, 'keep'));
  fs.writeFileSync(path.join(T, 'keep', 'clash.jpg'), 'different');
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(T, 'keep', `p${i}.jpg`), `old ${i}`);
  fs.writeFileSync(path.join(T, 'config.json'), JSON.stringify({ port: PORT, base: T, copyJobs: 4 }));

  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), path.join(T, 'config.json')], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((res, rej) => { server.stdout.on('data', (d) => { if (/\[drop\]/.test(d)) console.log(String(d).trim()); if (/running at/.test(d)) res(); }); server.on('exit', (c) => rej(new Error(`server exited ${c}`))); });
    ok('blocks other websites', (await api('/api/open', { path: SRC }, { Origin: 'https://evil.example' })).http === 403);
    const open = (...dirs) => api('/api/open', { sources: dirs.map((p) => ({ path: p })) });
    await open(SRC);
    let s = await api('/api/state');
    let id = s.sources[0].id;
    const k = (n) => `${id}/${n}`;
    ok('lists photos, skips ._ files', s.files.length === fs.readdirSync(SRC).length - 1, s.files.length);

    const url = (what, n) => `${B}/${what}?key=${encodeURIComponent(k(n))}`;
    if (WIN || MAC) {
      for (const [what, max] of [['thumb', 360], ['preview', 2560]]) {
        const t = Date.now();
        const r = await fetch(url(what, path.basename(photo)));
        const b = Buffer.from(await r.arrayBuffer());
        const dir = path.join(__dirname, '..', '.cache', what === 'thumb' ? 'thumbs' : 'previews');
        const made = fs.existsSync(dir) && fs.readdirSync(dir).some((n) => fs.readFileSync(path.join(dir, n)).equals(b));
        ok(`${what} made by the fast helper (${b.length} bytes, ${Date.now() - t} ms)`, r.status === 200 && b[0] === 0xff && made && (max > 1200 || b.length < fs.statSync(photo).size), [r.status, b.length, made]);
      }
    }
    const tag = (id, key, name) => ({ id, key, name, dir: '', color: '#112233' });
    ok('rejects a duplicate shortcut', (await api('/api/settings', { base: T, tags: [tag('a', 'd', 'x'), tag('b', 'd', 'y')] })).http === 400);
    ok('rejects a name that is a path', (await api('/api/settings', { base: T, tags: [tag('a', 'd', '../x')] })).http === 400);
    await api('/api/settings', { base: T, tags: [tag('k', 'k', 'keep'), tag('n', 'n', '新資料夾')] });
    await api('/api/tag', { key: k('copy.jpg'), tag: 'n' });
    s = await api('/api/state');
    ok('tagging moves nothing', s.assigned[k('copy.jpg')] === 'n' && !has('新資料夾'), s.assigned);

    let r = await api('/api/transfer', { mode: 'copy', plan: { n: [k('copy.jpg')] } });
    ok('copy keeps the original', r.results?.[0].status === 'done' && read('新資料夾', 'copy.jpg') === 'data copy.jpg' && has('旅行 照片', 'copy.jpg'), r);
    r = await api('/api/transfer', { mode: 'copy', plan: { n: [k('copy.jpg')] } });
    ok('copying again makes no duplicate', r.results?.[0].status === 'exists', r);
    r = await api('/api/transfer', { mode: 'move', plan: { k: [k('clash.jpg')] } });
    ok('never overwrites', read('keep', 'clash.jpg') === 'different' && read('keep', 'clash (2).jpg') === 'data clash.jpg' && !has('旅行 照片', 'clash.jpg'), r);
    const many = fs.readdirSync(SRC).filter((n) => /^p\d/.test(n));
    r = await api('/api/transfer', { mode: 'move', plan: { k: many.map(k) } });
    const all = [...fs.readdirSync(path.join(T, 'keep')).map((n) => read('keep', n)), ...fs.readdirSync(SRC).map((n) => fs.readFileSync(path.join(SRC, n), 'utf8'))];
    ok('80 parallel moves with name clashes lose nothing', new Set(all.filter((x) => /^(src|old) /.test(x))).size === 120, r.results?.find((x) => x.error));

    if (WIN || MAC) {
      ok('Trash refuses paths', (await api('/api/trash', { keys: [k('../keep/clash.jpg')] })).http === 400);
      r = await api('/api/trash', { keys: ['bin1.jpg', '刪除 我.jpg'].map(k) });
      ok('Trash removes both', r.trashed === 2 && !has('旅行 照片', 'bin1.jpg'), r);
      if (WIN) {
        const n = execFileSync('powershell.exe', ['-NoProfile', '-Command', "@((New-Object -ComObject Shell.Application).Namespace(10).Items() | Where-Object { $_.Path -and (Get-Content -LiteralPath $_.Path -Raw -ErrorAction SilentlyContinue) -like 'data*' }).Count"]).toString().trim();
        ok('both files are really in the Recycle Bin', +n >= 2, n);
      }
    }

    // Several folders at once, holding files with the same name.
    const A = path.join(T, 'camera A', '旅行'), C = path.join(T, 'camera B', '旅行');
    for (const [d, n, body] of [[A, 'IMG_1.jpg', 'from A'], [A, '20260102_000000.jpg', 'a2'], [C, 'IMG_1.jpg', 'from B'], [C, 'bin.jpg', 'data B']]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, n), body); }
    // Smallest EXIF block that says "taken 2026-01-01 08:09:10".
    const exif = Buffer.alloc(64);
    exif.write('II*\0', 0, 'latin1'); exif.writeUInt32LE(8, 4);
    exif.writeUInt16LE(1, 8); exif.writeUInt16LE(0x8769, 10); exif.writeUInt32LE(26, 18);
    exif.writeUInt16LE(1, 26); exif.writeUInt16LE(0x9003, 28); exif.writeUInt32LE(44, 36);
    exif.write('2026:01:01 08:09:10\0', 44, 'latin1');
    fs.writeFileSync(path.join(A, 'exif.jpg'), Buffer.concat([Buffer.from('ffd8ffe1', 'hex'), Buffer.from('\0\x60Exif\0\0', 'latin1'), exif]));
    await open(A, C, A);
    s = await api('/api/state');
    ok('two folders open together, a repeated one counts once', s.sources.length === 2 && s.files.length === 5, s.sources);
    ok('same-named folders are told apart', s.sources.map((x) => x.name).join() === 'camera A/旅行,camera B/旅行', s.sources);
    ok('capture time is read from the photo', s.files.find((f) => f.name === 'exif.jpg')?.time === +new Date(2026, 0, 1, 8, 9, 10));
    const [ka, kb] = s.sources.map((x) => `${x.id}/IMG_1.jpg`);
    const text = async (key) => (await fetch(`${B}/media?key=${encodeURIComponent(key)}`)).text();
    ok('same-named photos are not mixed up', (await text(ka)) === 'from A' && (await text(kb)) === 'from B');
    await api('/api/tag', { key: kb, tag: 'k' });
    s = await api('/api/state');
    ok('tagging one leaves the other alone', s.assigned[kb] === 'k' && !s.assigned[ka], s.assigned);
    r = await api('/api/transfer', { mode: 'move', plan: { k: [ka, kb] } });
    ok('moving both keeps both', ['IMG_1.jpg', 'IMG_1 (2).jpg'].map((n) => read('keep', n)).sort().join() === 'from A,from B' && !fs.existsSync(path.join(A, 'IMG_1.jpg')) && !fs.existsSync(path.join(C, 'IMG_1.jpg')), r);
    ok('a photo of a closed folder is not served', (await fetch(url('media', 'copy.jpg'))).status === 410);

    // Dropped folders and files: the page only knows names, the server must find the right places.
    const D1 = path.join(T, '拖曳 一'), D2 = path.join(T, '拖曳 二');
    for (const [d, n, body] of [[D1, 'd1.jpg', 'one'], [D2, 'd2.jpg', 'two!'], [D2, 'd3.jpg', 'three']]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, n), body); }
    const drag = (...paths) => MAC && execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit');
      function run(a) { const pb = $.NSPasteboard.pasteboardWithName('Apple CFPasteboard drag'); pb.clearContents; const ok = pb.writeObjects($(a.map((p) => $.NSURL.fileURLWithPath(p)))); return 'wrote ' + ok + ', items ' + pb.pasteboardItems.count; }`, ...paths], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    const names = async () => (await api('/api/state')).files.map((f) => f.name).sort().join();
    const wrote = drag(D1, D2);
    if (wrote) console.log('drag pasteboard:', wrote);
    r = await api('/api/drop', { folders: [{ name: '拖曳 一', sample: ['d1.jpg'] }, { name: '拖曳 二', sample: ['d2.jpg', 'd3.jpg'] }] });
    ok('dropping two folders opens both', r.paths?.join() === [D1, D2].join() && (await names()) === 'd1.jpg,d2.jpg,d3.jpg', r);
    drag(D1, path.join(D2, 'd3.jpg'));
    r = await api('/api/drop', { folders: [{ name: '拖曳 一', sample: ['d1.jpg'] }], files: [{ name: 'd3.jpg', size: 5 }] });
    ok('dropping a folder and one photo', (await names()) === 'd1.jpg,d3.jpg', r);
    // A big folder with folders inside; its tag folder and hidden folders must stay out.
    const big = path.join(T, '大資料夾');
    for (const p of ['top.jpg', 'day 2/a.jpg', 'day 10/a.jpg', 'day 10/深/b.jpg', '空的/說明.txt', '.hidden/x.jpg', 'keep/sorted.jpg']) { fs.mkdirSync(path.dirname(path.join(big, p)), { recursive: true }); fs.writeFileSync(path.join(big, p), p); }
    await api('/api/settings', { base: big, tags: [tag('k', 'k', 'keep')] });
    drag(big);
    r = await api('/api/drop', { folders: [{ name: '大資料夾', sample: ['top.jpg'] }] });
    s = await api('/api/state');
    ok('a big folder opens with its subfolders', s.sources.map((x) => x.name).join() === '大資料夾,day 2,day 10,深' && s.files.length === 4, s.sources);
    await api('/api/settings', { base: T, tags: [tag('k', 'k', 'keep'), tag('n', 'n', '新資料夾')] });
    drag(D1, path.join(D2, 'd3.jpg'));
    await api('/api/drop', { folders: [{ name: '拖曳 一', sample: ['d1.jpg'] }], files: [{ name: 'd3.jpg', size: 5 }] });
    r = await api('/api/drop', { folders: [{ name: '沒有這個資料夾', sample: [] }] });
    ok('an unknown folder is refused and nothing changes', r.http === 400 && (await names()) === 'd1.jpg,d3.jpg', r);
    if (WIN) {
      fs.cpSync(D1, path.join(T, 'copy', '拖曳 一'), { recursive: true });
      r = await api('/api/drop', { folders: [{ name: '拖曳 一', sample: ['d1.jpg'] }] });
      ok('two identical folders: asks instead of guessing', r.http === 400 && /不只一個/.test(r.error), r);
      const check = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', path.join(__dirname, '..', 'pick-folder.ps1'), '-CompileOnly']).toString().trim();
      ok('Windows folder dialog supports several folders', check === 'ok', check);
    }
  } finally {
    server.kill();
    await new Promise((res) => setTimeout(res, 800));
    fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
