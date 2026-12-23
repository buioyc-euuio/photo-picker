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
    await new Promise((res, rej) => { server.stdout.on('data', (d) => /running at/.test(d) && res()); server.on('exit', (c) => rej(new Error(`server exited ${c}`))); });
    ok('blocks other websites', (await api('/api/open', { path: SRC }, { Origin: 'https://evil.example' })).http === 403);
    await api('/api/open', { path: SRC });
    let s = await api('/api/state');
    ok('lists photos, skips ._ files', s.files.length === fs.readdirSync(SRC).length - 1, s.files.length);

    const url = (k, n) => `${B}/${k}?d=${s.srcId}&name=${encodeURIComponent(n)}`;
    if (WIN || MAC) {
      for (const [k, max] of [['thumb', 360], ['preview', 2560]]) {
        const t = Date.now();
        const r = await fetch(url(k, path.basename(photo)));
        const b = Buffer.from(await r.arrayBuffer());
        const dir = path.join(__dirname, '..', '.cache', k === 'thumb' ? 'thumbs' : 'previews');
        const made = fs.existsSync(dir) && fs.readdirSync(dir).some((n) => fs.readFileSync(path.join(dir, n)).equals(b));
        ok(`${k} made by the fast helper (${b.length} bytes, ${Date.now() - t} ms)`, r.status === 200 && b[0] === 0xff && made && (max > 1200 || b.length < fs.statSync(photo).size), [r.status, b.length, made]);
      }
    }
    const tag = (id, key, name) => ({ id, key, name, dir: '', color: '#112233' });
    ok('rejects a duplicate shortcut', (await api('/api/settings', { base: T, tags: [tag('a', 'd', 'x'), tag('b', 'd', 'y')] })).http === 400);
    ok('rejects a name that is a path', (await api('/api/settings', { base: T, tags: [tag('a', 'd', '../x')] })).http === 400);
    await api('/api/settings', { base: T, tags: [tag('k', 'k', 'keep'), tag('n', 'n', '新資料夾')] });
    await api('/api/tag', { name: 'copy.jpg', tag: 'n' });
    s = await api('/api/state');
    ok('tagging moves nothing', s.assigned['copy.jpg'] === 'n' && !has('新資料夾'), s.assigned);

    let r = await api('/api/transfer', { mode: 'copy', plan: { n: ['copy.jpg'] } });
    ok('copy keeps the original', r.results?.[0].status === 'done' && read('新資料夾', 'copy.jpg') === 'data copy.jpg' && has('旅行 照片', 'copy.jpg'), r);
    r = await api('/api/transfer', { mode: 'copy', plan: { n: ['copy.jpg'] } });
    ok('copying again makes no duplicate', r.results?.[0].status === 'exists', r);
    r = await api('/api/transfer', { mode: 'move', plan: { k: ['clash.jpg'] } });
    ok('never overwrites', read('keep', 'clash.jpg') === 'different' && read('keep', 'clash (2).jpg') === 'data clash.jpg' && !has('旅行 照片', 'clash.jpg'), r);
    const many = fs.readdirSync(SRC).filter((n) => /^p\d/.test(n));
    r = await api('/api/transfer', { mode: 'move', plan: { k: many } });
    const all = [...fs.readdirSync(path.join(T, 'keep')).map((n) => read('keep', n)), ...fs.readdirSync(SRC).map((n) => fs.readFileSync(path.join(SRC, n), 'utf8'))];
    ok('80 parallel moves with name clashes lose nothing', new Set(all.filter((x) => /^(src|old) /.test(x))).size === 120, r.results?.find((x) => x.error));

    if (WIN || MAC) {
      ok('Trash refuses paths', (await api('/api/trash', { names: ['../keep/clash.jpg'] })).http === 400);
      r = await api('/api/trash', { names: ['bin1.jpg', '刪除 我.jpg'] });
      ok('Trash removes both', r.trashed === 2 && !has('旅行 照片', 'bin1.jpg'), r);
      if (WIN) {
        const n = execFileSync('powershell.exe', ['-NoProfile', '-Command', "@((New-Object -ComObject Shell.Application).Namespace(10).Items() | Where-Object { $_.Path -and (Get-Content -LiteralPath $_.Path -Raw -ErrorAction SilentlyContinue) -like 'data*' }).Count"]).toString().trim();
        ok('both files are really in the Recycle Bin', +n >= 2, n);
      }
    }
  } finally {
    server.kill();
    await new Promise((res) => setTimeout(res, 800));
    fs.rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  console.log(failed ? `${failed} FAILED` : 'ALL PASS');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
