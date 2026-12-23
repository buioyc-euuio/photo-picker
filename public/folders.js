'use strict';
// Folder picker dialog: choose the input (browse) and output (save-to) folders.
// Browsers never reveal real paths from their own folder picker, so the server lists the folders.

// The server only listens on this computer, so the browser's platform is the server's platform.
const IS_MAC = /Mac/.test(navigator.platform);
const SEP = IS_MAC ? '/' : '\\';
const FILE_MANAGER = IS_MAC ? ' Finder ' : '檔案總管';

const FolderDialog = (() => {
  const $ = (id) => document.getElementById(id);
  const dlg = $('folderDlg');
  const fields = { source: $('fSource'), target: $('fTarget') };
  let active = 'source';   // which field the browser is choosing for
  let here = '';           // folder currently shown in the browser ('' = drive list)
  let resolveOpen = null;

  const api = (url, body) => fetch(url, body ? { method: 'POST', body: JSON.stringify(body) } : undefined)
    .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j.error || r.statusText); return j; });

  function setError(msg) { $('fdError').textContent = msg || ''; }

  function setActive(which) {
    active = which;
    for (const [k, el] of Object.entries(fields)) el.closest('.fd-field').classList.toggle('active', k === which);
    $('fdFor').textContent = which === 'source' ? '輸入資料夾' : '輸出資料夾';
    $('fdMkdir').hidden = which !== 'target';
    browse(fields[which].value.trim());
  }

  function crumbs(p) {
    const box = $('fdCrumbs');
    box.replaceChildren();
    const add = (label, target) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.onclick = () => browse(target);
      box.appendChild(b);
    };
    add('本機', '');
    if (!p) return;
    const parts = p.split(SEP).filter(Boolean);
    let acc = '';
    parts.forEach((part, i) => {
      if (IS_MAC) acc += `/${part}`;
      else acc = i === 0 ? `${part}\\` : `${acc}${i > 1 ? '\\' : ''}${part}`;
      box.appendChild(Object.assign(document.createElement('span'), { textContent: '›' }));
      add(part, acc);
    });
  }

  async function browse(p) {
    setError('');
    let data;
    try { data = await api(`/api/dirs?path=${encodeURIComponent(p || '')}`); }
    catch (e) {
      // Typed path doesn't exist (yet)? Fall back to the drive list rather than a dead end.
      if (p) { setError(e.message); data = await api('/api/dirs?path='); } else { setError(e.message); return; }
    }
    here = data.path;
    crumbs(here);
    $('fdUp').disabled = data.parent === null;
    $('fdUp').onclick = () => browse(data.parent);
    const list = $('fdList');
    list.replaceChildren(...data.dirs.map((d) => {
      const row = document.createElement('div');
      row.className = 'fd-row';
      row.innerHTML = `<span class="fd-ico">${here ? '📁' : '💽'}</span><span></span>`;
      row.lastChild.textContent = d.name;
      row.title = d.path;
      row.onclick = () => browse(d.path);
      return row;
    }));
    if (!data.dirs.length) list.innerHTML = '<div class="fd-empty">（沒有子資料夾）</div>';
    $('fdCount').textContent = here ? `此資料夾有 ${data.media} 個照片 / 影片` : IS_MAC ? '請選擇位置或磁碟' : '請選擇磁碟';
    $('fdPick').disabled = !here;
  }

  function pickHere() {
    if (!here) return;
    fields[active].value = here;
    if (active === 'source' && !fields.target.value.trim()) setActive('target');
  }

  async function mkdir() {
    const box = $('fdNewName');
    const name = box.value.trim();
    if (!name) { box.focus(); return; }
    try {
      const { path } = await api('/api/mkdir', { parent: here, name });
      box.value = '';
      await browse(path);
    } catch (e) { setError(e.message); }
  }

  // Native "Select folder" dialog (Windows or macOS), opened by the server (the browser can't reveal real paths).
  async function nativePick(which) {
    setActive(which);
    const box = dlg.querySelector('.fd');
    const note = $('fdNote');
    const prevNote = note.textContent;
    note.textContent = '請在跳出的系統視窗中選擇資料夾…（如果沒看到，可能在瀏覽器後面）';
    box.classList.add('busy');
    try {
      const r = await api('/api/pick-native', { which, initial: fields[which].value.trim() });
      if (r.path) {
        fields[which].value = r.path;
        await browse(r.path);
        if (which === 'source' && !fields.target.value.trim()) setActive('target');
      }
    } catch (e) { setError(e.message); }
    finally { box.classList.remove('busy'); note.textContent = prevNote; }
  }

  let defaults = {};
  function renderDefaults() {
    const box = $('fdDefPaths');
    box.replaceChildren(...[['輸入', defaults.sourceDir], ['輸出', defaults.targetDir]].map(([k, v]) => {
      const d = document.createElement('div');
      d.textContent = `${k}：${v || '（未設定）'}`;
      d.title = v || '';
      return d;
    }));
    $('fdUseDef').disabled = !(defaults.sourceDir && defaults.targetDir);
  }
  $('fdUseDef').onclick = () => {
    fields.source.value = defaults.sourceDir;
    fields.target.value = defaults.targetDir;
    browse(fields[active].value);
  };
  $('fdSaveDef').onclick = async () => {
    setError('');
    try {
      const r = await api('/api/defaults', { sourceDir: fields.source.value.trim(), targetDir: fields.target.value.trim() });
      defaults = r.defaults;
      renderDefaults();
      $('fdNote').textContent = '已設為預設，下次啟動會自動開啟這兩個資料夾。';
    } catch (e) { setError(e.message); }
  };

  async function apply() {
    setError('');
    try {
      await api('/api/config', { sourceDir: fields.source.value.trim(), targetDir: fields.target.value.trim() });
      close(true);
    } catch (e) { setError(e.message); }
  }

  function renderRecent(recent) {
    const box = $('fdRecent');
    box.replaceChildren(...(recent || []).map((p) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = p;
      b.title = `填入${active === 'source' ? '輸入' : '輸出'}資料夾`;
      b.onclick = () => { fields[active].value = p; browse(p); };
      return b;
    }));
    box.parentElement.hidden = !(recent && recent.length);
  }

  function close(applied) {
    dlg.classList.remove('open');
    if (resolveOpen) resolveOpen(applied);
    resolveOpen = null;
  }

  if (IS_MAC) { // the markup carries the Windows wording
    fields.source.placeholder = '例如 /Volumes/我的硬碟/旅行照片（可直接貼上路徑）';
    fields.target.placeholder = '例如 /Users/你的名字/Pictures/精選';
    for (const b of dlg.querySelectorAll('.fd-native')) {
      b.textContent = '📂 用 Finder 選擇…';
      b.title = '用 macOS 內建的選擇資料夾視窗';
    }
  }

  // Wire up
  for (const [k, el] of Object.entries(fields)) {
    el.addEventListener('focus', () => { if (active !== k) setActive(k); });
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); browse(el.value.trim()); } });
    el.closest('.fd-field').querySelector('.fd-native').onclick = (e) => { e.preventDefault(); nativePick(k); };
  }
  $('fdPick').onclick = pickHere;
  $('fdMkdirBtn').onclick = mkdir;
  $('fdNewName').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); mkdir(); } });
  $('fdApply').onclick = apply;
  $('fdCancel').onclick = () => close(false);
  dlg.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('fdCancel').hidden) close(false); });

  return {
    isOpen: () => dlg.classList.contains('open'),
    /** Opens the dialog; resolves true if new folders were applied. `required` hides Cancel. */
    open({ sourceDir = '', targetDir = '', recent = [], defaults: defs = {}, required = false, focus = 'source' } = {}) {
      defaults = { ...defs };
      renderDefaults();
      fields.source.value = sourceDir;
      fields.target.value = targetDir;
      $('fdCancel').hidden = required;
      $('fdNote').textContent = !required ? ''
        : sourceDir || targetDir ? '上次的資料夾找不到了（磁碟沒接上？），請重新選擇。'
        : '第一次使用：請選擇要瀏覽的輸入資料夾，以及儲存精選照片的輸出資料夾。';
      renderRecent(recent);
      dlg.classList.add('open');
      setActive(focus);
      return new Promise((r) => (resolveOpen = r));
    },
  };
})();
