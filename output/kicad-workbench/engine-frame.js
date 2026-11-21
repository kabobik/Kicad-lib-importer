/* One iframe owns one native KiCad process, its wx event loop and its project files. */
window.KiCadFrame = (() => {
  const root = '/home/kicad/documents/kicad/10.0/projects/work/';
  const config = '/home/kicad/.config/kicad/kicad/10.0';
  const resources = '/workspace/build-wasm/sysroot/share/kicad/resources';
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
  const loading = document.getElementById('loading');
  const asset = name => new URL(name, location.href).href;
  let ready = false, started = false, fault = '', kind, currentFile;
  let revision = 0;
  const transient = name => name.startsWith('~') || name.startsWith('#') ||
    name.endsWith('.lck') || name.endsWith('.kicad_prl') || name.endsWith('-backups');
  const mod = () => window.Module;
  const fs = () => window.FS || mod().FS;
  function check() {
    if (fault) throw new Error(fault);
    if (!ready || mod().kicadOpenFileBusy() || inputDialog())
      throw new Error('Завершите действие в окне KiCad.');
  }
  function inputDialog() {
    return window.wxElementRegistry?.findAll({visible:true}).some(e => /Dialog/.test(e.typeName));
  }
  async function until(predicate, message, timeout = 45000) {
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      if (fault) throw new Error(fault);
      if (predicate()) return;
      await delay(70);
    }
    throw new Error(message);
  }
  function script(name) {
    return new Promise((resolve, reject) => {
      const tag = document.createElement('script');
      tag.onload = resolve;
      tag.onerror = () => reject(new Error('Не удалось загрузить ' + name));
      tag.src = asset(name);
      document.head.appendChild(tag);
    });
  }
  function relative(path) {
    if (typeof path !== 'string' || !path || /[\\\x00-\x1f]/.test(path) ||
        path.split('/').some(p => !p || p === '.' || p === '..'))
      throw new Error('Некорректный путь в проекте.');
    return path;
  }
  async function boot(files, path, editorKind) {
    if (started) throw new Error('Сессия KiCad уже открыта.');
    started = true;
    kind = editorKind;
    currentFile = relative(path);
    if (!window.crossOriginIsolated || typeof WebAssembly.Suspending !== 'function')
      throw new Error('Для запуска KiCad нужен браузер с WebAssembly JSPI и изолированной страницей (HTTPS или localhost).');
    const imageResponse = await fetch(asset('images.tar.gz'));
    if (!imageResponse.ok) throw new Error('Не удалось загрузить ресурсы KiCad.');
    const images = new Uint8Array(await imageResponse.arrayBuffer());
    window.mainWindow = document.getElementById('main-window');
    window.kicadCollab = {
      onItems() { revision++; },
      onSave() { revision++; }
    };
    const canvas = document.getElementById('canvas');
    canvas.style.width = innerWidth + 'px';
    canvas.style.height = innerHeight + 'px';
    canvas.oncontextmenu = e => e.preventDefault();
    const board = kind === 'board';
    window.Module = {
      canvas, thisProgram: board ? '/usr/bin/pcbnew' : '/usr/bin/eeschema',
      arguments: [board ? '--frame=pcb' : '--frame=sch'],
      locateFile: asset,
      preRun: [() => {
        const disk = fs();
        disk.mkdirTree(config);
        disk.writeFile(config + '/kicad_common.json', JSON.stringify({
          do_not_show_again: {update_check_prompt: true, data_collection_prompt: true}
        }));
        for (const [file, table] of [['sym-lib-table', 'sym_lib_table'], ['fp-lib-table', 'fp_lib_table'],
                                     ['design-block-lib-table', 'design_block_lib_table']])
          disk.writeFile(config + '/' + file, '(' + table + '\n (version 7)\n)\n');
        disk.mkdirTree(resources);
        disk.writeFile(resources + '/images.tar.gz', images);
        for (const [name, bytes] of files) {
          const dest = root + relative(name);
          disk.mkdirTree(dest.slice(0, dest.lastIndexOf('/')));
          disk.writeFile(dest, bytes);
        }
      }],
      onAbort: message => {
        fault = 'KiCad остановился: ' + String(message);
        loading.textContent = fault;
        loading.hidden = false;
      }
    };
    await script('wx.js');
    await script('wx-dom.js');
    await script('kicad_editor.js');
    await until(() => window.wxElementRegistry?.findAll({visible:true}).some(e =>
      /Frame$/.test(e.typeName) || e.name?.endsWith('Frame')), 'KiCad не открыл окно редактора.');
    loading.textContent = 'Открытие ' + path;
    const opened = await mod().kicadOpenFile(root + path);
    if (!opened) throw new Error('KiCad не открыл ' + path);
    await until(() => !mod().kicadOpenFileBusy(), 'KiCad не закончил загрузку проекта.', 300000);
    ready = true;
    loading.hidden = true;
  }
  function state() {
    check();
    const m = mod();
    const tree = kind === 'board' ? {sheets: [], current: ''} : JSON.parse(m.kicadSheetsGetTree());
    const symbols = kind === 'board' ? [] : JSON.parse(m.kicadSheetSymbols());
    const selected = JSON.parse(m.kicadCollabGetSelection());
    return {tree, symbols, selected, modified: document.title.startsWith('*'), revision};
  }
  async function enterSheet(path) {
    check();
    if (!mod().kicadSheetsEnter(path)) throw new Error('KiCad не нашёл экземпляр листа.');
    await until(() => JSON.parse(mod().kicadSheetsGetTree()).current === path, 'Переход на лист не завершён.');
  }
  async function select(uuid) {
    check();
    const result = JSON.parse(mod().kicadPluginSelectItems(JSON.stringify([uuid])));
    if (!result.selected?.includes(uuid)) throw new Error('Объект недоступен для выделения.');
    await until(() => JSON.parse(mod().kicadCollabGetSelection()).includes(uuid), 'KiCad не выделил объект.');
  }
  async function setValue(sheetPath, uuid, previous, value) {
    const {tree, symbols, selected} = state();
    const symbol = symbols.find(item => item.uuid === uuid);
    if (tree.current !== sheetPath || selected.length !== 1 || selected[0] !== uuid ||
        !symbol || symbol.ref.startsWith('#') || symbol.value !== previous)
      throw new Error('Выделение или исходное значение изменилось. Проверьте объект.');
    if (value === previous) return;
    const sheet = tree.sheets.find(s => s.path === sheetPath);
    // PCBJam v0.3.0: scoped edit on SCH_SCREEN, SCH_COMMIT and native undo.
    const count = mod().kicadCollabTestAuditFields(JSON.stringify([{sheet: sheet.file, uuid, value}]));
    if (count !== 1) throw new Error('KiCad отклонил изменение номинала.');
    await until(() => JSON.parse(mod().kicadSheetSymbols()).some(s => s.uuid === uuid && s.value === value),
      'Не удалось подтвердить номинал в KiCad.', 5000);
  }
  function action(name) {
    check();
    const native = {undo:'common.Interactive.undo', redo:'common.Interactive.redo', save:'common.Control.save'}[name];
    return new Promise((resolve, reject) => {
      const done = event => {
        if (event.detail.name === native) finish();
      };
      const finish = error => {
        clearTimeout(timer);
        window.removeEventListener('pcbjam:test-action-done', done);
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finish(new Error('KiCad не подтвердил команду.')), 30000);
      window.addEventListener('pcbjam:test-action-done', done);
      if (!native || !mod().kicadTestRunAction(native)) finish(new Error('Команда KiCad недоступна.'));
    });
  }
  async function snapshot(original) {
    check();
    if (document.title.startsWith('*')) {
      await action('save');
      check();
      if (document.title.startsWith('*')) throw new Error('KiCad не сохранил ' + currentFile);
    }
    const disk = fs(), changes = new Map(), present = new Set();
    function visit(dir) {
      for (const name of disk.readdir(root + dir)) {
        if (name === '.' || name === '..') continue;
        const path = dir + name;
        if (transient(name) && !original.has(path)) continue;
        const mode = disk.lstat(root + path).mode;
        if (disk.isDir(mode)) { visit(path + '/'); continue; }
        if (!disk.isFile(mode)) continue;
        present.add(path);
        const bytes = disk.readFile(root + path), before = original.get(path);
        if (!before || before.length !== bytes.length || !bytes.every((v,i) => v === before[i]))
          changes.set(path, bytes);
      }
    }
    visit('');
    for (const name of original.keys()) if (!present.has(name)) changes.set(name, null);
    return changes;
  }
  return {root, boot, state, select, enterSheet, setValue, action, snapshot,
    properties() {
      check();
      const prefix = kind === 'board' ? 'pcbnew' : 'eeschema';
      if (!mod().kicadTestRunAction(prefix + '.InteractiveEdit.properties'))
        throw new Error('Штатные свойства KiCad недоступны.');
    },
    chrome(show) { check(); return mod().kicadSetChrome(show); },
    get problem() { return fault; },
    get busy() { return !ready || Boolean(fault) || mod().kicadOpenFileBusy() || inputDialog(); },
    get ready() { return ready && !fault; }};
})();
