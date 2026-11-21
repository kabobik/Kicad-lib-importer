(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const projects = new Map(), tabs = new Map(), collapsed = new Set();
  let active, host, running = false, panelKey = '', treeKey = '', sequence = 0;
  function el(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(text, callback, title) {
    const node = el('button', text);
    node.type = 'button';
    if (title) node.title = title;
    node.onclick = () => run(callback);
    return node;
  }
  const basename = p => p.slice(p.lastIndexOf('/') + 1);
  function message(text, error = false) {
    $('status').textContent = text;
    $('status').classList.toggle('error', error);
  }
  async function run(operation) {
    if (running) return;
    running = true;
    try { await operation(); }
    catch (error) { message(error.message || String(error), true); }
    finally { running = false; refresh(); }
  }
  function docKey(session, sheet) { return JSON.stringify([session.project.id, session.file, sheet || '']); }
  function showTabs() {
    const list = $('tabs');
    list.replaceChildren();
    for (const tab of tabs.values()) {
      const row = el('div'); row.className = 'tab' + (tab === active ? ' active' : '');
      const name = button(tab.label, () => activate(tab), tab.session.project.name + ' / ' + tab.session.file);
      name.setAttribute('role','tab'); name.setAttribute('aria-selected', String(tab === active));
      if ([...tabs.values()].some(t => t !== tab && t.label === tab.label)) name.append(el('small', tab.session.project.name));
      const close = button('×', () => closeTab(tab), 'Закрыть вкладку');
      close.setAttribute('aria-label','Закрыть ' + tab.label);
      row.append(name, close); list.append(row);
    }
    $('welcome').hidden = !!active;
    document.querySelectorAll('[data-native]').forEach(b => { b.disabled = !active?.session.api?.ready; });
    $('context').textContent = active ? active.session.project.name : '';
  }
  function closeTab(tab) {
    tabs.delete(tab.key);
    if (tab !== active) { showTabs(); return; }
    tab.session.frame.hidden = true;
    active = null;
    const last = [...tabs.values()].pop();
    if (last) return activate(last);
    showTabs();
    message('Вкладка закрыта. Рабочая копия доступна в проводнике.');
  }
  function tabFor(session, sheet = '') {
    const root = session.tree?.sheets.find(s => s.depth === 0);
    if (sheet === root?.path) sheet = '';
    const key = docKey(session, sheet);
    if (!tabs.has(key)) {
      const label = sheet ? session.tree.sheets.find(s => s.path === sheet).name : basename(session.file);
      tabs.set(key, {key, session, sheet, label});
    }
    return tabs.get(key);
  }
  async function activate(tab) {
    if (active) active.session.frame.hidden = true;
    active = tab;
    const session = tab.session;
    session.frame.hidden = false;
    props(session,null);
    showTabs();
    const path = tab.sheet || session.tree?.sheets.find(s => s.depth === 0)?.path;
    if (path && !session.api.busy) await session.api.enterSheet(path);
    treeKey = ''; panelKey = '';
    message(session.file);
  }
  async function open(project, file, sheet) {
    let session = project.sessions.get(file);
    if (session) return activate(tabFor(session, sheet));
    const frame = el('iframe');
    frame.title = 'KiCad — ' + project.name + ' / ' + file;
    // Register before navigation, even when the container serves from the browser cache.
    const loaded = new Promise((resolve,reject) => {
      frame.onload = resolve;
      frame.onerror = () => reject(new Error('Не удалось открыть окно KiCad.'));
    });
    frame.src = 'engine-frame.html';
    session = {project, file, frame, api:null, tree:null, chrome:true, modified:false, revision:0};
    project.sessions.set(file, session);
    $('frames').append(frame);
    await activate(tabFor(session));
    message('KiCad открывает ' + file + '…');
    try {
      await loaded;
      session.api = frame.contentWindow.KiCadFrame;
      if (!session.api) throw new Error('Сервис не вернул окно KiCad. Проверьте вход в EDA Core.');
      await session.api.boot(project.files, file, ProjectFiles.kind(file));
      showTabs(); message('Открыт ' + file);
    } catch (error) {
      project.sessions.delete(file);
      frame.remove();
      await closeTab(active);
      throw error;
    }
  }
  async function addProject(id, name, files) {
    const {list, first} = ProjectFiles.documents(files);
    if (!first) throw new Error('В проекте нет .kicad_sch или .kicad_pcb.');
    const project = {id, name, files, list, sessions:new Map(), pending:false};
    projects.set(id, project);
    treeKey = '';
    showTree();
    await open(project, first);
  }
  function showTree() {
    const key = JSON.stringify([[...projects.keys()], active?.key,
      [...projects.values()].flatMap(p => [...p.sessions.values()].map(s => [s.file,s.tree?.sheets]))]);
    if (key === treeKey) return;
    treeKey = key;
    $('projects').replaceChildren();
    function group(parent, key, title) {
      const details = el('details'), summary = el('summary', title);
      details.open = !collapsed.has(key);
      details.ontoggle = () => {
        if (!details.isConnected) return;
        if (details.open) collapsed.delete(key); else collapsed.add(key);
      };
      details.append(summary); parent.append(details);
      return details;
    }
    for (const p of projects.values()) {
      const root = group($('projects'), p.id, p.name);
      const claimed = new Set();
      const doc = (parent, file, sheet, title, depth) => {
        const row = button(title, () => open(p, file, sheet), file);
        row.className = 'doc ' + ProjectFiles.kind(file);
        row.style.paddingLeft = (14 + depth * 13) + 'px';
        if (active?.session.project === p && active.session.file === file && active.sheet === (sheet || ''))
          row.classList.add('current');
        parent.append(row);
      };
      for (const session of p.sessions.values()) {
        if (!session.tree?.sheets.length) continue;
        const put = (leaf, depth, parent) => {
          if (leaf.file.startsWith(session.api.root)) claimed.add(leaf.file.slice(session.api.root.length));
          const children = session.tree.sheets.filter(s => s.parent === leaf.path);
          const row = el('div'); row.className = 'sheet-row'; parent.append(row);
          const branch = el('div');
          if (children.length) {
            const key = docKey(session, leaf.path);
            const expand = button('', () => {
              if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key);
              treeKey = ''; showTree();
            }, 'Свернуть или развернуть лист');
            expand.textContent = collapsed.has(key) ? '▸' : '▾';
            expand.setAttribute('aria-expanded', String(!collapsed.has(key)));
            expand.style.marginLeft = (depth * 13) + 'px';
            expand.className = 'disclosure'; row.append(expand);
            branch.hidden = collapsed.has(key);
          }
          doc(row, session.file, depth ? leaf.path : '', depth ? leaf.name : basename(session.file), children.length ? 0 : depth);
          if (children.length) {
            parent.append(branch);
            for (const child of children) put(child, depth+1, branch);
          }
        };
        const first = session.tree.sheets.find(s => s.depth === 0);
        if (first) put(first, 0, root);
      }
      for (const file of p.list) if (!claimed.has(file)) doc(root, file, '', file, 0);
    }
  }
  function props(session, s) {
    const area = $('fields');
    const symbol = s?.selected.length === 1 && s.symbols.find(x => x.uuid === s.selected[0]);
    const sheet = s?.tree.sheets.find(n => n.path === s.tree.current);
    const key = JSON.stringify([active?.key,s?.selected,sheet?.path,symbol,s?.symbols.map(x => [x.uuid,x.ref]),!!s]);
    if (key === panelKey) return;
    panelKey = key;
    area.replaceChildren();
    if (!session) return;
    if (!s) { area.append(el('p','Завершите действие в окне KiCad.')); return; }
    const fields = el('dl');
    function field(label, value) {
      const row = el('div'); row.append(el('dt',label), el('dd',value || '—')); fields.append(row);
    }
    if (symbol) {
      area.append(el('h3',symbol.ref));
      field('Символ',symbol.libId); field('Футпринт',symbol.footprint);
      if (symbol.ref.startsWith('#')) field('Значение',symbol.value);
      field('Угол',symbol.angle + '°');
    } else {
      area.append(el('h3',s.selected.length ? 'Выделение' : 'Документ'));
      field('Проект',session.project.name);
      field('Файл',sheet ? sheet.file.slice(session.api.root.length) : session.file);
      if (sheet) field('Лист',sheet.name);
      if (s.selected.length) field('Объектов',String(s.selected.length));
    }
    area.append(fields);
    if (symbol && !symbol.ref.startsWith('#')) {
      const form = el('form'), label = el('label','Номинал'), input = el('input'), submit = el('button','Применить');
      label.htmlFor = input.id = 'value'; input.value = symbol.value; input.autocomplete = 'off';
      form.append(label,input,submit); area.append(form);
      form.onsubmit = event => {
        event.preventDefault();
        run(async () => {
          if (active?.session !== session) throw new Error('Активный документ изменился.');
          await session.api.setValue(sheet.path,symbol.uuid,symbol.value,input.value);
          session.project.pending = true;
          message('KiCad изменил номинал ' + symbol.ref + '.');
        });
      };
    }
    if (s.symbols.length) {
      const label = el('label','Символы листа'), select = el('select');
      label.htmlFor = select.id = 'sheet-symbols';
      select.append(new Option('Выбрать на схеме…',''));
      for (const item of [...s.symbols].sort((a,b) => a.ref.localeCompare(b.ref,undefined,{numeric:true})))
        select.append(new Option(item.ref,item.uuid));
      select.value = symbol?.uuid || '';
      select.onchange = () => { if (select.value) run(() => session.api.select(select.value)); };
      area.append(label,select);
    }
    if (s.selected.length) area.append(button('Свойства в KiCad…', () => session.api.properties()));
  }
  function refresh() {
    if (running || document.hidden) return;
    const session = active?.session;
    if (!session?.api?.ready || session.api.busy) {
      props(session,null);
      if (session?.api?.problem) message(session.api.problem, true);
      showTree(); return;
    }
    try {
      const state = session.api.state();
      session.tree = state.tree;
      if (state.modified || state.revision !== session.revision) session.project.pending = true;
      session.revision = state.revision; session.modified = state.modified;
      if (state.tree.sheets.length) {
        const actual = tabFor(session,state.tree.current);
        if (actual !== active) { active = actual; showTabs(); }
      }
      showTree(); props(session,state);
    } catch (error) { message(error.message, true); }
  }
  async function download(onlyActive = false) {
    const project = active.session.project;
    const changes = [];
    const sessions = onlyActive ? [active.session] : [...project.sessions.values()];
    for (const session of sessions) {
      try { changes.push(await session.api.snapshot(project.files)); }
      catch (error) { throw new Error(session.file + ' — ' + error.message); }
    }
    const files = ProjectFiles.merge(project.files,changes);
    ProjectFiles.download(files, onlyActive ? project.name + '-' + basename(active.session.file) : project.name);
    for (const session of sessions) session.revision = session.api.state().revision;
    if (sessions.length === project.sessions.size) project.pending = false;
    message('Копия проекта передана браузеру для скачивания.');
  }
  async function example() {
    const existing = projects.get('sample');
    if (existing) return open(existing,ProjectFiles.documents(existing.files).first);
    const response = await fetch('complex-hierarchy.zip');
    if (!response.ok) throw new Error('Не удалось открыть контрольный проект.');
    await addProject('sample','complex_hierarchy',ProjectFiles.unzip(new Uint8Array(await response.arrayBuffer())));
  }
  async function catalog() {
    $('catalog').showModal();
    const rows = $('catalog-rows'); rows.textContent = 'Загрузка каталога…';
    try {
      const sources = await host.catalog();
      rows.textContent = sources.length ? '' : 'Нет доступных проектов.';
      for (const source of sources) rows.append(button(source.name,async () => {
        $('catalog').close();
        const key = 'eda-' + source.id;
        if (projects.has(key)) {
          const p = projects.get(key); return open(p, ProjectFiles.documents(p.files).first);
        }
        message('Загрузка версии проекта ' + source.name + '…');
        const files = await host.readProject(source.id);
        await addProject(key,source.name,files);
      }, source.hint));
    } catch (error) { rows.textContent = error.message; throw error; }
  }
  const actions = {
    open() { $('file-menu').open = true; },
    folder() { $('folder-input').click(); }, zip() { $('zip-input').click(); },
    tree() { $('explorer').hidden = !$('explorer').hidden; },
    properties() { $('inspector').hidden = !$('inspector').hidden; },
    swap() { $('workspace').classList.toggle('swapped'); },
    chrome() { const s = active.session; if (s.api.chrome(!s.chrome)) s.chrome = !s.chrome; },
    undo() { return active.session.api.action('undo'); }, redo() { return active.session.api.action('redo'); },
    'close-catalog'() { $('catalog').close(); }, 'download-active'() { return download(true); },
    catalog, example, download
  };
  document.querySelectorAll('[data-do]').forEach(node => {
    node.onclick = () => {
      document.querySelectorAll('details.menu').forEach(menu => { menu.open = false; });
      run(actions[node.dataset.do]);
    };
  });
  document.addEventListener('click', event => {
    if (!event.target.closest('details.menu') && !event.target.closest('[data-do="open"]'))
      document.querySelectorAll('details.menu').forEach(menu => { menu.open = false; });
  });
  $('folder-input').onchange = event => {
    const files = [...event.target.files]; event.target.value = '';
    if (files.length) run(async () => addProject('local-' + ++sequence, files[0].webkitRelativePath.split('/')[0], await ProjectFiles.folder(files)));
  };
  $('zip-input').onchange = event => {
    const file = event.target.files[0]; event.target.value = '';
    if (file) run(async () => {
      ProjectFiles.budget()(file.size);
      await addProject('local-' + ++sequence, file.name.replace(/\.zip$/i,''), ProjectFiles.unzip(new Uint8Array(await file.arrayBuffer())));
    });
  };
  window.addEventListener('beforeunload', event => {
    if ([...projects.values()].some(p => p.pending || [...p.sessions.values()].some(s => s.frame.contentDocument?.title.startsWith('*')))) {
      event.preventDefault(); event.returnValue = true;
    }
  });
  showTabs();
  WorkbenchCore.connect().then(core => {
    host = core;
    document.querySelectorAll('[data-do="catalog"]').forEach(b => { b.hidden = !host; });
  }).catch(error => message(error.message,true));
  setInterval(refresh,400);
})();
