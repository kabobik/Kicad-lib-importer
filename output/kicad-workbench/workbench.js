(async () => {
  'use strict';
  const $ = id => document.getElementById(id);
  const {layers, initial, obj} = WorkbenchDraw;
  const workspace = WorkbenchProjects;
  const samplePanels = WorkbenchSamplePanels;
  let core, connectionError;
  try {
    core = await WorkbenchCore.connect();
  } catch (error) {
    connectionError = error;
  }
  const standalone = !core && !connectionError;
  const restored = standalone ? workspace.restore() : null;
  const projects = new Map(), docs = Object.create(null);
  function mountProject(project) {
    const documents = workspace.documents(project);
    const used = new Set(Array.from(projects.values(), p => p.name));
    let name = project.name;
    for (let n = 2; used.has(name); n++)
      name = project.name + ' (' + n + ')';
    projects.set(project.id, {...project, name, documents});
    for (const doc of documents)
      docs[doc.id] = doc;
  }
  for (const project of restored?.projects ?? (standalone ? workspace.examples.slice(0, 2) : []))
    mountProject(project);
  const app = $('app'), pop = $('popup'), dialog = $('dialog');
  const icons = root => WorkbenchIcons.mount(root || document);
  const h = value =>
      String(value ?? '')
          .replace(
              /[&<>"']/g,
              ch => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;'}[ch]));
  const icon = (name, kind = '') =>
      '<span class="' + kind + '" data-icon="' + name + '" aria-hidden="true"></span>';
  const fileIcon = kind => icon(kind, 'type-' + kind);
  const num = value => Number(value).toLocaleString('ru-RU', {maximumFractionDigits: 2});
  const titles = {
    board: 'Редактор платы',
    sch: 'Редактор схем',
    sym: 'Редактор символов',
    fp: 'Редактор посадочных мест'
  };
  const itemTypes = {
    qfp: 'Микроконтроллер',
    ic: 'Микросхема',
    soic: 'Микросхема памяти',
    res: 'Резистор',
    cap: 'Конденсатор',
    led: 'Светодиод',
    usb: 'Разъём',
    header: 'Разъём',
    strip: 'Разъём',
    xtal: 'Кварцевый резонатор',
    regulator: 'Стабилизатор',
    terminal: 'Разъём',
    schRes: 'Резистор',
    schCap: 'Конденсатор',
    schLed: 'Светодиод',
    schDiode: 'Диод',
    diodeTab: 'Футпринт',
    diodeSot: 'Футпринт',
    schCrystal: 'Кварцевый резонатор',
    symbolBody: 'Символ',
    pad: 'Контактная площадка',
    pin: 'Вывод',
    via: 'Переходное отверстие'
  };
  const fpLayers = [layers[0], layers[2], ['F.CrtYd', 'Габарит', '#b3a0c4']];
  const storageKey = 'kicad-workbench.atlas.v1.';
  const sessions = Object.create(null);
  function sessionFor(id) {
    const d = docs[id];
    if (!d?.scene)
      return null;
    if (sessions[id])
      return sessions[id];
    let model = initial(d.scene);
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey + id));
      if (saved && Array.isArray(saved.items) && Array.isArray(saved.lines))
        model = saved;
    } catch { /* A browser with local storage disabled still runs the workspace. */
    }
    return sessions[id] = {
      model,
      saved: JSON.stringify(model),
      undo: [],
      redo: [],
      selected: model.items[0]?.id || null,
      view: {zoom: 1, dx: 0, dy: 0},
      visible: new Set((d.kind === 'fp' ? fpLayers : layers).map(l => l[0])),
      grid: true,
      layer: 'F.Cu'
    };
  }
  const initialTabs =
      Array.isArray(restored?.tabs) ? restored.tabs : ['power', 'board', 'symbol', 'footprint'];
  let openIds = [...new Set(initialTabs)].filter(id => docs[id]);
  let active =
      openIds.includes(restored?.active) ? restored.active : (openIds.includes('board') && !restored ? 'board' : openIds[0]) || null;
  let leftOn = innerWidth > 760, rightOn = innerWidth > 980, mode = 'files', outlineOpen = true;
  let pendingPart = null, propertyScope = 'auto';
  const sideOf = {files: 'left', library: 'left', appearance: 'left', nets: 'left', properties: 'right'};
  const dock = {left: 'files', right: 'properties'};
  const otherSide = side => side === 'left' ? 'right' : 'left';
  const sideOpen = side => side === 'left' ? leftOn : rightOn;
  for (const panel of document.querySelectorAll('[data-panel]')) {
    const header = panel.querySelector('.panel-head');
    header.insertAdjacentHTML('beforeend', '<span class="dock-actions"><button class="icon-button" data-move-panel ' +
      'aria-label="Перенести панель на другую сторону" title="Перенести на другую сторону">' + icon('panelRight') +
      '</button><button class="icon-button" data-hide-panel aria-label="Скрыть панель" title="Скрыть панель">' +
      icon('close') + '</button></span>');
  }
  const netChoices = new Map();
  let gridStep = .5, tool = 'select', menuAnchor = null, noticeTimer;
  const folded = new Set(Array.isArray(restored?.folded) ? restored.folded : ['sensor']);
  const searchFolded = new Set();
  const remember = () => standalone && workspace.persist(projects.values(), openIds, active, folded);
  const session = () => sessionFor(active);
  const state = () => {
    const s = session();
    return s && {...s, id: docs[active].scene, kind: docs[active].kind, gridStep, tool};
  };
  const activeProject = () => projects.get(docs[active]?.projectId);
  const relatedDoc = kind => activeProject()?.documents.find(d => d.kind === kind && !d.parentSheet);
  const selected = () => session()?.model.items.find(p => p.id === session().selected);
  const dirty = id => !!sessions[id] && JSON.stringify(sessions[id].model) !== sessions[id].saved;
  const metal = () => docs[active]?.kind === 'board' || docs[active]?.kind === 'fp';
  const currentLayers = () => docs[active]?.kind === 'fp' ? fpLayers : layers;
  const canPlacePart = () => !!docs[active]?.scene && ['sch', 'board'].includes(docs[active].kind);
  const toolNames = {
    select: 'Выбор',
    pan: 'Панорама',
    line: 'Дорожка',
    via: 'Переходное отверстие',
    place: 'Разместить',
    measure: 'Измерение'
  };
  function toolName() {
    if (tool === 'line' && docs[active]?.kind === 'sch')
      return 'Провод';
    if (tool === 'place')
      return placeName();
    return toolNames[tool];
  }
  function placeName() {
    if (pendingPart && canPlacePart())
      return 'Разместить ' + pendingPart.name;
    return ({
             board: 'Добавить резистор',
             sch: 'Добавить резистор',
             sym: 'Добавить вывод',
             fp: 'Добавить площадку'
           })[docs[active]?.kind] ||
        'Разместить';
  }
  function notice(message) {
    $('notice').textContent = message;
    $('notice').hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => $('notice').hidden = true, 2400);
  }
  function coords(point) {
    $('coordinates').textContent =
        point ? 'X ' + num(point[0] / 10) + '   Y ' + num(point[1] / 10) + ' мм' : '';
  }
  function hint(text) {
    $('tool-status').textContent = session() ? (text || toolName()) : '';
  }
  const view = new WorkbenchViewport($('drawing'), {
    state,
    select: selectItem,
    coordinates: coords,
    hint,
    zoom: z => {
      $('zoom-text').textContent = Math.round(z * 100) + '%';
    },
    move: point => edit(model => Object.assign(model.items.find(p => p.id === point.id), point)),
    place: placeItem,
    line: points => edit(
        model =>
            model.lines.push({points, layer: docs[active].kind === 'board' ? session().layer : null}))
  });
  function edit(change, keepFields = false) {
    if (!session())
      return;
    const s = session(), before = JSON.stringify(s.model);
    change(s.model);
    if (JSON.stringify(s.model) === before)
      return;
    s.undo.push(before);
    if (s.undo.length > 70)
      s.undo.shift();
    s.redo.length = 0;
    if (keepFields)
      refreshPropertyEdit();
    else
      render();
  }
  // A field commits on blur. Keep other buttons in the DOM until their pending click arrives.
  function refreshPropertyEdit() {
    const p = selected(), changed = dirty(active),
          tab = $('tabs').querySelector('[data-close="' + active + '"]');
    const file = $('file-tree').querySelector('[data-doc="' + active + '"]');
    tab.classList.toggle('dirty', changed);
    for (const host of [tab, file]) {
      if (!host)
        continue;
      const dot = host.querySelector('.changed-dot');
      if (!changed)
        dot?.remove();
      else if (!dot) {
        const marker = document.createElement('i');
        marker.className = 'changed-dot';
        if (host === tab)
          host.prepend(marker);
        else
          host.append(marker);
      }
    }
    const row = [...$('outline-list').children].find(el => el.dataset.object === p.id);
    if (row) {
      row.querySelector('.ref').textContent = p.ref;
      row.querySelector('.item-value').textContent = p.value;
    }
    renderScopeTitle(p);
    updateSaveStatus();
    icons($('save-status'));
    view.paint();
  }
  function updateSaveStatus() {
    const changed = dirty(active);
    $('save-status').innerHTML =
        icon(changed ? 'files' : 'check') + (changed ? 'Есть изменения' : 'Сохранено');
  }
  function history(undo) {
    const s = session(), from = undo ? s.undo : s.redo, to = undo ? s.redo : s.undo;
    if (!from.length)
      return;
    to.push(JSON.stringify(s.model));
    s.model = JSON.parse(from.pop());
    if (!selected())
      s.selected = s.model.items[0]?.id || null;
    view.cancel();
    render();
  }
  function saveDoc(id) {
    const s = sessions[id];
    try {
      const data = JSON.stringify(s.model);
      localStorage.setItem(storageKey + id, data);
      s.saved = data;
    } catch {
      notice('Браузер запретил запись локальной копии');
      return false;
    }
    render();
    return true;
  }
  function openDoc(id) {
    if (!docs[id])
      return;
    if (!openIds.includes(id))
      openIds.push(id);
    active = id;
    propertyScope = 'auto';
    folded.delete(docs[id].projectId);
    folded.delete(docs[id].projectId + ':' + docs[id].group);
    if (docs[id].parentSheet)
      folded.delete(docs[id].projectId + ':sheet:' + docs[id].parentSheet);
    searchFolded.delete(docs[id].projectId);
    searchFolded.delete(docs[id].projectId + ':' + docs[id].group);
    tool = 'select';
    pendingPart = null;
    view.cancel();
    coords(null);
    if (innerWidth <= 760)
      leftOn = rightOn = false;
    remember();
    render();
    $('tabs').querySelector('[aria-selected=true]')?.scrollIntoView({
      block: 'nearest',
      inline: 'nearest'
    });
  }
  function finishClose(id) {
    const index = openIds.indexOf(id);
    if (index < 0)
      return;
    openIds.splice(index, 1);
    if (active === id) {
      active = openIds[Math.min(index, openIds.length - 1)] || null;
      tool = 'select';
      pendingPart = null;
      view.cancel();
      coords(null);
    }
    remember();
    render();
  }
  function confirmClose(ids, finish) {
    const changed = ids.filter(dirty);
    if (!changed.length) {
      finish();
      return;
    }
    showDialog(
        'Сохранить изменения?',
        '<p class="dialog-text">' + changed.map(id => h(docs[id].path)).join('<br>') +
            '</p><div class="dialog-actions"><button data-answer="cancel">Отмена</button><button data-answer="discard">Без сохранения</button><button class="primary" data-answer="save">Сохранить</button></div>');
    $('dialog-content').onclick = e => {
      const answer = e.target.closest('[data-answer]')?.dataset.answer;
      if (!answer)
        return;
      if (answer === 'save' && !changed.every(saveDoc))
        return;
      if (answer === 'discard') {
        for (const id of changed)
          delete sessions[id];
      }
      dialog.close();
      if (answer !== 'cancel')
        finish();
    };
  }
  function closeDoc(id) {
    if (id)
      confirmClose([id], () => finishClose(id));
  }
  function closeProject(id) {
    const project = projects.get(id);
    if (!project)
      return;
    confirmClose(project.documents.map(d => d.id), () => {
      const before = openIds.indexOf(active);
      openIds = openIds.filter(key => docs[key].projectId !== id);
      for (const d of project.documents) {
        delete docs[d.id];
        delete sessions[d.id];
      }
      for (const key of folded)
        if (key === id || key.startsWith(id + ':'))
          folded.delete(key);
      projects.delete(id);
      if (!docs[active]) {
        active = openIds[Math.max(0, Math.min(before, openIds.length - 1))] || null;
        tool = 'select';
        pendingPart = null;
        view.cancel();
        coords(null);
      }
      remember();
      render();
    });
  }
  function selectItem(id) {
    if (!active)
      return;
    session().selected = id;
    propertyScope = 'auto';
    renderInspector();
    renderOutline();
    view.paint();
  }
  function setTool(next, part = null) {
    if (!session())
      return;
    tool = next;
    propertyScope = 'auto';
    pendingPart = part;
    view.cancel();
    renderTools();
    renderInspector();
    hint('');
    if (['place', 'via'].includes(tool))
      hint('Укажите точку размещения');
    if (tool === 'line' || tool === 'measure')
      hint('Укажите начальную точку');
  }
  function placeItem(action, point, part = pendingPart) {
    const kind = docs[active].kind;
    const [shape, prefix, value] = part ? [part[kind], part.ref, part.name] :
        action === 'via' ? ['via', 'V', 'Via'] : ({
      board: ['res', 'R', '10 kΩ'],
      sch: ['schRes', 'R', '10 kΩ'],
      sym: ['pin', 'P', 'Вывод'],
      fp: ['pad', '', 'SMD']
    })[kind];
    const items = session().model.items;
    let index = 1;
    while (items.some(p => p.ref === prefix + index))
      index++;
    const id = 'item-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36));
    session().selected = id;
    const libraryFootprint = part && kind === 'board';
    const placed = obj(id, shape, libraryFootprint ? 'REF**' : prefix + index,
                       libraryFootprint ? part.footprint.split(':').at(-1) : value, ...point);
    if (part)
      placed.libraryId = libraryFootprint ? part.footprint : part.id;
    if (part && kind === 'sch')
      placed.footprint = part.footprint;
    edit(model => model.items.push(placed));
    setTool('select');
  }
  const renderLibrary = WorkbenchLibrary.mount($('library-body'), {
    h, icon, icons, target: () => canPlacePart() ? docs[active].kind : null,
    place(part) {
      setTool('place', part);
      if (innerWidth <= 760) toggleSide(sideOf.library, false);
      $('drawing').focus();
    }
  });
  function layout() {
    app.classList.toggle('left-off', !leftOn || !dock.left);
    app.classList.toggle('right-off', !rightOn || !dock.right);
    for (const [key, side] of Object.entries(sideOf)) {
      const panel = document.querySelector('[data-panel="' + key + '"]');
      panel.dataset.side = side;
      panel.hidden = !sideOpen(side) || dock[side] !== key;
    }
    for (const side of ['left', 'right']) {
      const button = $(side + '-toggle');
      button.setAttribute('aria-expanded', Boolean(dock[side] && sideOpen(side)));
      button.disabled = !dock[side];
    }
    document.querySelectorAll('.rail-btn[data-mode]').forEach(button => {
      const tab = button.dataset.mode, key = tab === 'search' ? 'files' : tab;
      const on = dock[sideOf[key]] === key && sideOpen(sideOf[key]) && (key !== 'files' || tab === mode);
      button.classList.toggle('selected', on);
      button.setAttribute('aria-pressed', on);
    });
    view.paint();
  }
  function toggleSide(side, force) {
    const open = force ?? !sideOpen(side);
    if (side === 'left') {
      leftOn = open;
      if (open && innerWidth <= 760) rightOn = false;
    } else {
      rightOn = open;
      if (open && innerWidth <= 760) leftOn = false;
    }
    layout();
  }
  function explore(next, force) {
    const key = next === 'search' ? 'files' : next, side = sideOf[key];
    const toggle = dock[side] === key && sideOpen(side) && (key !== 'files' || mode === next);
    if (key === 'files') mode = next;
    dock[side] = key;
    toggleSide(side, force ?? !toggle);
    if (key === 'files') renderTree();
    if (next === 'search' && sideOpen(side)) $('file-search').focus();
  }
  function movePanel(key) {
    const from = sideOf[key], to = otherSide(from);
    sideOf[key] = to;
    dock[from] = Object.keys(sideOf).find(panel => sideOf[panel] === from) || null;
    dock[to] = key;
    toggleSide(to, true);
  }
  function fileButton(project, d) {
    return '<button data-doc="' + h(d.id) + '" title="' + h(project.name + ' / ' + d.path) +
        '" class="file ' + (active === d.id ? 'current' : '') + '"' +
        (active === d.id ? ' aria-current="page"' : '') + '>' + fileIcon(d.kind) +
        '<span class="file-name">' + h(d.path) + '</span>' +
        (dirty(d.id) ? '<i class="changed-dot"></i>' : '') + '</button>';
  }
  function sheetTree(project, files, parent = null) {
    return files.filter(d => (d.parentSheet || null) === parent).map(d => {
      const row = fileButton(project, d);
      if (!files.some(child => child.parentSheet === d.path))
        return row;
      const key = project.id + ':sheet:' + d.path, open = !folded.has(key);
      return '<div class="sheet-row"><button class="sheet-fold" data-group="' + h(key) +
          '" aria-expanded="' + open + '" aria-label="' + h('Вложенные листы ' + d.name) + '">' +
          icon(open ? 'chevronDown' : 'chevronRight') + '</button>' + row + '</div>' +
          (open ? '<div class="nested-sheets">' + sheetTree(project, files, d.path) + '</div>' : '');
    }).join('');
  }
  function projectBranches(project, entries, searching) {
    let html = '';
    for (const group of ['Схемы', 'Платы', 'Библиотеки']) {
      const files = entries.filter(d => d.group === group);
      if (!files.length)
        continue;
      const key = project.id + ':' + group;
      const open = !(searching ? searchFolded : folded).has(key);
      html += '<button class="tree-group" aria-expanded="' + open + '" data-group="' + h(key) + '">' +
          icon(open ? 'chevronDown' : 'chevronRight', 'chev') + icon('folder') + group + '</button>';
      if (open)
        html += '<div class="tree-children">' +
            (group === 'Схемы' && !searching && files.some(d => d.parentSheet) ?
                 sheetTree(project, files) : files.map(d => fileButton(project, d)).join('')) +
            '</div>';
    }
    return html || '<p class="tree-empty">Нет схем, плат или библиотек</p>';
  }
  function renderTree() {
    $('explorer-title').textContent = mode === 'search' ? 'Поиск' : 'Проводник';
    $('search-row').hidden = mode !== 'search';
    $('project-count').textContent = projects.size;
    const query = mode === 'search' ? $('file-search').value.trim().toLocaleLowerCase() : '';
    let html = '';
    for (const project of projects.values()) {
      const nameMatches = project.name.toLocaleLowerCase().includes(query);
      const entries = project.documents.filter(d => nameMatches || d.path.toLocaleLowerCase().includes(query));
      if (!entries.length && query && !nameMatches)
        continue;
      const open = !(query ? searchFolded : folded).has(project.id);
      const current = activeProject()?.id === project.id;
      html += '<section class="project-root' + (current ? ' current-project' : '') + '">' +
          '<div class="project-heading"><button class="project-node" data-project="' + h(project.id) +
          '" aria-expanded="' + open + '" title="' + h(project.manifest) + '">' +
          icon(open ? 'chevronDown' : 'chevronRight', 'chev') + icon('project', 'root-icon') +
          '<span class="root-name"><strong>' + h(project.name) + '</strong><small>' +
          h(project.manifest.split('/').at(-1)) + '</small></span></button>' +
          '<button class="root-close icon-button" data-close-project="' + h(project.id) +
          '" aria-label="' + h('Закрыть проект ' + project.name) + '" title="Закрыть проект">' +
          icon('close') + '</button></div>' +
          (open ? '<div class="project-branches">' + projectBranches(project, entries, !!query) +
                   '</div>' :
                  '') +
          '</section>';
    }
    $('file-tree').innerHTML = html ||
        '<p class="helper">' + (!projects.size ? 'Нет открытых проектов' : 'Совпадений нет') + '</p>';
    icons($('file-tree'));
  }
  function renderOutline() {
    const items = session()?.model.items || [];
    $('outline-toggle').setAttribute('aria-expanded', outlineOpen);
    $('outline-toggle').firstElementChild.dataset.icon = outlineOpen ? 'chevronDown' : 'chevronRight';
    $('object-count').textContent = items.length;
    $('outline-list').hidden = !outlineOpen;
    $('outline-list').innerHTML =
        items
            .map(
                p => '<button data-object="' + h(p.id) + '" class="outline-item ' +
                    (p.id === session().selected ? 'chosen' : '') + '">' +
                    icon(p.shape === 'pad' || p.shape === 'via' ? 'via' : 'sym') +
                    '<span class="ref">' + h(p.ref) + '</span><span class="item-value">' + h(p.value) +
                    '</span></button>')
            .join('');
    icons($('outline-list'));
    icons($('outline-toggle'));
  }
  function renderTabs() {
    const names = new Set(), duplicateNames = new Set();
    for (const id of openIds) {
      const name = docs[id].name;
      if (names.has(name))
        duplicateNames.add(name);
      names.add(name);
    }
    $('tabs').innerHTML =
        openIds
            .map(id => {
              const d = docs[id], current = id === active, changed = dirty(id);
              const project = projects.get(d.projectId);
              const sameProject = project.documents.some(
                  other => other.id !== id && other.name === d.name && openIds.includes(other.id));
              const qualifier =
                  sameProject ? project.name + '/' + (workspace.dirname(d.path) || '.') : project.name;
              const fullPath = h(project.name + ' / ' + d.path);
              return '<div class="tab-shell ' + (current ? 'active' : '') +
                  '"><button class="tab" id="tab-' + h(id) + '" role="tab" title="' + fullPath +
                  '" aria-selected="' + current + '" aria-controls="document-pane" tabindex="' +
                  (current ? 0 : -1) + '" data-doc="' + h(id) + '">' + fileIcon(d.kind) + h(d.name) +
                  (duplicateNames.has(d.name) ?
                       '<small class="tab-project">' + h(qualifier) + '</small>' :
                       '') +
                  '</button>' +
                  '<button class="tab-close ' + (changed ? 'dirty' : '') + '" data-close="' + h(id) +
                  '" tabindex="-1" title="Закрыть ' + fullPath + '" aria-label="Закрыть ' + fullPath +
                  '">' + (changed ? '<i class="changed-dot"></i>' : '') + icon('close') +
                  '</button></div>';
            })
            .join('');
    $('document-pane').hidden = !active;
    $('empty-editor').hidden = !!active;
    if (active)
      $('document-pane').setAttribute('aria-labelledby', 'tab-' + active);
    icons($('tabs'));
  }
  function renderTools() {
    const kind = docs[active]?.kind;
    if (!kind)
      return;
    const buttons = [['select', 'cursor', 'Выбор (Esc)'], ['pan', 'hand', 'Панорама (H)'], null];
    if (kind === 'board' || kind === 'sch')
      buttons.push(
          ['line', 'route', kind === 'board' ? 'Провести дорожку (X)' : 'Провести провод (W)']);
    buttons.push(
        ['place',
         kind === 'sym'    ? 'pin' :
             kind === 'fp' ? 'fp' :
                             'sym',
         placeName() + ' (A)']);
    if (kind === 'board')
      buttons.push(['via', 'via', 'Переходное отверстие (V)']);
    buttons.push(null, ['measure', 'ruler', 'Измерить расстояние (M)']);
    $('canvas-tools').innerHTML =
        buttons
            .map(
                b => b ? '<button data-tool="' + b[0] + '" class="' +
                        (tool === b[0] ? 'selected' : '') + '" aria-pressed="' + (tool === b[0]) +
                        '" title="' + b[2] + '" aria-label="' + b[2] + '">' + icon(b[1]) + '</button>' :
                         '<i class="divider"></i>')
            .join('');
    icons($('canvas-tools'));
  }
  function selectionTitle(p) {
    return (itemTypes[p.shape] || 'Объект') + ' ' + p.ref;
  }
  function renderScopeTitle(p) {
    const option = $('inspector-body').querySelector('option[value="selection"]');
    if (option) option.textContent = selectionTitle(p);
  }
  function renderInspector() {
    const el = $('inspector-body'), p = selected(), doc = docs[active];
    if (!doc) {
      el.innerHTML = '<p class="helper">Откройте документ проекта.</p>';
      return;
    }
    const kind = doc.kind, project = activeProject(), scopes = {document: doc.name};
    if (p) scopes.selection = selectionTitle(p);
    if (['line', 'via', 'place'].includes(tool) && session()) scopes.command = toolName();
    const scope = Object.hasOwn(scopes, propertyScope) ? propertyScope :
        scopes.command ? 'command' : scopes.selection ? 'selection' : 'document';
    const header = '<div class="prop-context"><select aria-label="Контекст свойств" id="property-scope">' +
        Object.entries(scopes).map(([id, name]) => '<option value="' + id + '"' +
          (scope === id ? ' selected' : '') + '>' + h(name) + '</option>').join('') + '</select></div>';
    if (scope === 'document') {
      el.innerHTML = header + '<dl class="file-info prop-section"><dt>Проект</dt><dd>' + h(project.name) +
          '</dd><dt>Редактор</dt><dd>' + h(titles[kind]) + '</dd><dt>Путь</dt><dd>' + h(doc.path) + '</dd></dl>';
      return;
    }
    if (scope === 'command') {
      const layer = metal() && ['via', 'line'].includes(tool) ?
        '<button class="sample-link" data-action="work-layer">Рабочий слой · ' + h(session().layer) + '</button>' : '';
      el.innerHTML = header + '<section class="prop-section"><div class="doc-meta">' + h(doc.name) + '</div>' +
        layer + (pendingPart ? '<div class="doc-meta">' + h(pendingPart.id) + '</div>' : '') +
        '<p class="helper">' + (tool === 'line' ? 'Укажите начальную точку.' : 'Укажите точку размещения.') + '</p></section>';
      return;
    }
    const field = (key, title) => '<label class="prop-label">' + title +
        '<input class="prop-input" data-prop="' + key + '" maxlength="80" value="' + h(p[key]) +
        '"></label>';
    const numeric = (key, title, unit, factor) => '<label><span>' + title +
        '</span><span class="field"><input class="prop-input" type="number" step="' +
        (factor === 1 ? '1' : '.1') + '" data-prop="' + key + '" aria-label="' + title + '" value="' +
        Number((p[key] / factor).toFixed(3)) + '"><em>' + unit + '</em></span></label>';
    const html = header + '<section class="prop-section"><h3 class="prop-heading">Свойства</h3>' +
          field('ref', p.shape === 'pad' ? 'Номер площадки' : 'Обозначение') +
          field('value', 'Значение') +
          (p.libraryId ? '<dl class="file-info"><dt>Библиотека</dt><dd>' + h(p.libraryId) + '</dd>' +
               (p.footprint ? '<dt>Футпринт</dt><dd>' + h(p.footprint) + '</dd>' : '') + '</dl>' : '') +
          '</section>' +
          '<section class="prop-section"><h3 class="prop-heading">Положение</h3><div class="prop-pair">' +
          numeric('x', 'X', 'мм', 10) + numeric('y', 'Y', 'мм', 10) +
          '</div><label class="prop-inline">Поворот<span class="field"><input aria-label="Поворот" class="prop-input" type="number" step="1" data-prop="angle" value="' +
          p.angle + '"><em>°</em></span></label></section>';
    el.innerHTML = html;
    icons(el);
  }
  function renderAppearance() {
    const el = $('appearance-body'), doc = docs[active], current = session();
    if (!current) {
      el.innerHTML = '<p class="helper">' + (doc ? 'Параметры видимости появятся при подключении движка KiCad.' :
        'Откройте документ проекта.') + '</p>';
      return;
    }
    let html = '<section class="prop-section"><h3 class="prop-heading">' + h(titles[doc.kind]) +
        '</h3><button class="layer-row" data-action="grid" aria-pressed="' + current.grid +
        '"><span>Сетка</span>' + icon(current.grid ? 'eye' : 'eyeOff') + '</button>';
    if (metal()) {
      html += '<button class="sample-link" data-action="work-layer">Рабочий слой · ' + h(current.layer) + '</button>';
      html += currentLayers()
              .map(([id, name, color]) => {
                const on = session().visible.has(id);
                return '<button class="layer-row" data-visible="' + id + '" aria-pressed="' + on +
                    '" aria-label="' + h(id + ' · ' + name) +
                    '"><i class="swatch" style="background:' + color + '"></i><code>' + id +
                    '</code><span class="layer-desc">' + name + '</span>' +
                    icon(on ? 'eye' : 'eyeOff') + '</button>';
              })
              .join('');
    }
    el.innerHTML = html + '</section>';
    icons(el);
  }
  function editProperty(input) {
    const p = selected();
    if (!p)
      return;
    const key = input.dataset.prop;
    let value = input.value.trim();
    if (['x', 'y', 'angle'].includes(key)) {
      if (!value || !Number.isFinite(input.valueAsNumber)) {
        renderInspector();
        return;
      }
      value = input.valueAsNumber * (key === 'angle' ? 1 : 10);
    } else if (!value) {
      renderInspector();
      return;
    }
    edit(() => {
      p[key] = value;
    }, true);
  }
  function renderNets() {
    const project = activeProject(), el = $('nets-body');
    el.innerHTML = samplePanels.nets(docs[active], project, netChoices.get(project?.id), sessionFor, h, icon, num);
    icons(el);
  }
  function render() {
    renderTabs();
    renderTree();
    renderOutline();
    renderInspector();
    renderAppearance();
    renderLibrary();
    renderNets();
    renderMenus();
    layout();
    const project = activeProject(), s = session();
    $('status-project-name').textContent = project?.name || 'Рабочая область';
    const viewer = $('project-viewer');
    viewer.hidden = !project?.viewer;
    if (project?.viewer) viewer.href = project.viewer;
    else viewer.removeAttribute('href');
    $('stage').hidden = !s;
    $('file-preview').hidden = !active || !!s;
    $('grid-status').hidden = !s;
    $('layer-pick').hidden = !s || !metal();
    const emptyAction = $('empty-editor').querySelector('button');
    emptyAction.dataset.action = projects.size ? 'open' : 'open-project';
    emptyAction.textContent = projects.size ? 'Открыть файл проекта' : 'Открыть проект…';
    if (active) {
      const d = docs[active];
      $('breadcrumb').innerHTML = [project.name, d.group, ...d.path.split('/')]
                                      .map(part => '<span>' + h(part) + '</span>')
                                      .join(icon('chevronRight'));
      document.title = d.name + ' · ' + project.name + ' · KiCad';
      if (!s) {
        $('preview-icon').innerHTML = fileIcon(d.kind);
        $('preview-name').textContent = d.name;
        $('save-status').textContent = '';
      }
    } else {
      $('save-status').textContent = '';
      document.title = 'Рабочая область · KiCad';
    }
    if (s) {
      const d = docs[active];
      $('layer-pick').innerHTML = '<i class="swatch" style="background:' +
          (layers.find(l => l[0] === s.layer)?.[2] || layers[0][2]) + '"></i>' + s.layer +
          icon('chevronDown');
      $('view-caption').textContent = d.view;
      $('drawing').setAttribute('aria-label', titles[d.kind] + ' · ' + d.name);
      $('zoom-text').textContent = Math.round(s.view.zoom * 100) + '%';
      updateSaveStatus();
      renderTools();
    }
    $('grid-status').innerHTML = icon('grid') + 'Сетка ' + num(gridStep) + ' мм';
    hint('');
    icons(document);
    view.paint();
  }
  const actions = {
    'open-project': ['Открыть проект…', 'Ctrl+Alt+O'],
    'close-project': ['Закрыть проект', ''],
    open: ['Открыть файл проекта…', 'Ctrl+O'],
    save: ['Сохранить в браузере', 'Ctrl+S'],
    close: ['Закрыть вкладку', ''],
    undo: ['Отменить', 'Ctrl+Z'],
    redo: ['Повторить', 'Ctrl+Shift+Z'],
    rotate: ['Повернуть на 90°', 'R'],
    remove: ['Удалить объект', 'Del'],
    left: ['Левая панель', 'Ctrl+B'],
    right: ['Правая панель', 'Ctrl+Alt+B'],
    files: ['Проводник', ''],
    library: ['Библиотека', ''],
    appearance: ['Внешний вид', ''],
    'show-properties': ['Свойства', ''],
    nets: ['Цепи', ''],
    fit: ['Показать целиком', 'Home'],
    'zoom-in': ['Увеличить', '+'],
    'zoom-out': ['Уменьшить', '−'],
    grid: ['Показать сетку', 'G'],
    'grid-options': ['Шаг сетки…', ''],
    place: ['Разместить объект', 'A'],
    line: ['Провести дорожку', 'X'],
    via: ['Переходное отверстие', 'V'],
    measure: ['Измерить расстояние', 'M'],
    properties: ['Свойства объекта', ''],
    commands: ['Палитра команд…', 'Ctrl+K'],
    'goto-board': ['Открыть плату', ''],
    'goto-sch': ['Открыть схему проекта', ''],
    'goto-sym': ['Открыть редактор символов', ''],
    'goto-fp': ['Открыть редактор посадочных мест', ''],
    preferences: ['Настройки вида…', ''],
    shortcuts: ['Сочетания клавиш…', 'F1']
  };
  function menuMap() {
    const kind = docs[active]?.kind;
    const menus = {
      'Файл': ['open-project', 'open', 'save', null, 'close', 'close-project'],
      'Правка': ['undo', 'redo', null, 'rotate', 'remove'],
      'Вид': ['files', 'library', 'show-properties', 'appearance', 'nets', null, 'left', 'right', null, 'grid', 'grid-options', null, 'zoom-in', 'zoom-out', 'fit'],
      'Разместить': kind === 'sch' ? ['place', 'line'] : ['place']
    };
    if (kind === 'board')
      menus['Трассировка'] = ['line', 'via'];
    menus['Проверка'] = ['measure', 'properties'];
    if (kind !== 'sym')
      menus['Инструменты'] = ['goto-board', 'goto-sch', 'goto-sym', 'goto-fp', null, 'commands'];
    menus['Настройки'] = ['preferences', 'grid-options'];
    menus['Справка'] = ['shortcuts'];
    return menus;
  }
  function titleOf(action) {
    if (action === 'place')
      return [placeName(), 'A'];
    if (action === 'line' && docs[active]?.kind === 'sch')
      return ['Провести провод', 'W'];
    return actions[action];
  }
  function enabled(action) {
    if (action === 'close-project')
      return !!activeProject();
    if (action === 'close')
      return !!active;
    if (action.startsWith('goto-'))
      return !!relatedDoc(action.slice(5));
    if (action === 'undo')
      return !!session()?.undo.length;
    if (action === 'redo')
      return !!session()?.redo.length;
    if (['remove', 'rotate', 'properties'].includes(action))
      return !!selected();
    if (['save', 'grid', 'grid-options', 'preferences', 'fit', 'zoom-in', 'zoom-out', 'place', 'line', 'via', 'measure'].includes(action))
      return !!session();
    return true;
  }
  function renderMenus() {
    $('main-menu').innerHTML =
        Object.keys(menuMap())
            .map(
                m =>
                    '<button class="menu-item" aria-haspopup="menu" aria-expanded="false" data-menu="' +
                    m + '">' + m + '</button>')
            .join('');
  }
  function hidePop(focus = false) {
    pop.hidden = true;
    if (menuAnchor) {
      menuAnchor.setAttribute('aria-expanded', 'false');
      if (focus && menuAnchor.isConnected)
        menuAnchor.focus();
    }
    menuAnchor = null;
  }
  function popup(anchor, rows, handler) {
    if (!anchor)
      return;
    hidePop();
    menuAnchor = anchor;
    anchor.setAttribute('aria-expanded', 'true');
    pop.innerHTML = rows.map(
                            (r, i) => r ? '<button class="pop-entry" role="menuitem" data-index="' + i +
                                    '" ' + (r.disabled ? 'disabled' : '') + '><span>' + h(r.name) +
                                    '</span><small>' + h(r.hint || '') + '</small></button>' :
                                          '<hr>')
                        .join('');
    pop.hidden = false;
    const rect = anchor.getBoundingClientRect(), box = pop.getBoundingClientRect();
    pop.style.left = Math.max(4, Math.min(rect.left, innerWidth - box.width - 5)) + 'px';
    pop.style.top =
        (rect.bottom + box.height + 5 > innerHeight ? Math.max(4, rect.top - box.height - 2) :
                                                      rect.bottom + 3) +
        'px';
    pop.onclick = e => {
      const b = e.target.closest('[data-index]');
      if (!b || b.disabled)
        return;
      const row = rows[Number(b.dataset.index)];
      hidePop();
      handler(row);
    };
    pop.querySelector('button:not(:disabled)')?.focus({preventScroll: true});
  }
  function openMenu(name, anchor) {
    const entries = menuMap()[name];
    if (!entries)
      return;
    popup(
        anchor, entries.map(id => {
          if (!id)
            return null;
          const [label, key] = titleOf(id);
          const panel = id === 'show-properties' ? 'properties' : id;
          const check =
              (id === 'left' && leftOn) || (id === 'right' && rightOn) || (id === 'grid' && session()?.grid) ||
              (Object.hasOwn(sideOf, panel) && dock[sideOf[panel]] === panel && sideOpen(sideOf[panel]));
          return {id, name: (check ? '✓  ' : '') + label, hint: key, disabled: !enabled(id)};
        }),
        r => run(r.id));
  }
  function showDialog(title, html) {
    hidePop();
    $('dialog-title').textContent = title;
    const content = $('dialog-content');
    content.onclick = null;
    content.oninput = null;
    content.innerHTML = html;
    if (!dialog.open)
      dialog.showModal();
    icons(content);
    (content.querySelector('input,button') || $('close-dialog')).focus();
  }
  function picker(title, list, callback, placeholder) {
    showDialog(
        title,
        '<input class="dialog-query" type="search" aria-label="' + h(placeholder) + '" placeholder="' +
            h(placeholder) + '"><div class="pick-list"></div>');
    const content = $('dialog-content'), input = content.querySelector('input'),
          el = content.querySelector('.pick-list');
    function filter() {
      const q = input.value.trim().toLocaleLowerCase();
      const matches =
          list.filter(row => (row.name + ' ' + (row.hint || '')).toLocaleLowerCase().includes(q));
      el.innerHTML = matches
                         .map(
                             r => '<button class="pick-row" data-pick="' + h(r.id) + '">' +
                                 (r.icon ? fileIcon(r.icon) : '') + '<span>' + h(r.name) +
                                 '</span><small>' + h(r.hint || '') + '</small></button>')
                         .join('') ||
          '<p class="helper">Совпадений нет</p>';
      icons(el);
    }
    filter();
    content.oninput = filter;
    content.onclick = e => {
      const row = e.target.closest('[data-pick]');
      if (row) {
        dialog.close();
        callback(row.dataset.pick);
      }
    };
    input.onkeydown = e => {
      if (e.key === 'Enter') {
        e.preventDefault();
        el.querySelector('button')?.click();
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        el.querySelector('button')?.focus();
      }
    };
  }
  function commandList() {
    const ids = [...new Set(Object.values(menuMap()).flat().filter(Boolean))].filter(
        id => id !== 'commands' && enabled(id));
    return ids.map(id => ({id, name: titleOf(id)[0], hint: titleOf(id)[1]}));
  }
  function openFiles() {
    if (!Object.keys(docs).length) {
      chooseProject();
      return;
    }
    picker(
        'Открыть файл',
        Object.values(docs).map(
            d => ({id: d.id, name: d.path, icon: d.kind, hint: projects.get(d.projectId).name})),
        openDoc, 'Имя файла или проекта…');
  }
  function revealProject(project) {
    if (!projects.has(project.id))
      mountProject(project);
    const root = projects.get(project.id);
    folded.delete(root.id);
    mode = 'files';
    const current = docs[active]?.projectId === root.id ?
        active :
        openIds.find(id => docs[id].projectId === root.id);
    const first = current || root.documents[0]?.id;
    if (first)
      openDoc(first);
    else {
      remember();
      render();
    }
    explore('files', true);
    const node = $('file-tree').querySelector('[data-project="' + root.id + '"]');
    node?.focus({preventScroll: true});
    node?.scrollIntoView({block: 'nearest'});
  }
  function loadSiteCatalog(host) {
    const controller = new AbortController();
    dialog.addEventListener('close', () => controller.abort(), {once: true});
    const live = () => dialog.open && host.isConnected && !controller.signal.aborted;
    const fail = error => {
      if (!live()) return;
      host.innerHTML = '<p class="helper" role="alert">' + h(error.message) +
          '</p><button class="sample-link" data-retry>Повторить</button>';
      host.querySelector('[data-retry]').onclick = load;
    };
    async function load() {
      host.innerHTML = '<p class="helper" role="status">Загрузка каталога…</p>';
      try {
        if (!core) core = await WorkbenchCore.connect();
        if (!core) throw new Error('Каталог EDA Core не настроен.');
        const rows = await core.catalog(controller.signal);
        if (!live()) return;
        host.innerHTML = '<input class="dialog-query" type="search" aria-label="Поиск в каталоге" placeholder="Найти проект…">' +
            '<div class="site-projects pick-list"></div>';
        const input = host.querySelector('input'), list = host.querySelector('.site-projects');
        const filter = () => {
          const q = input.value.trim().toLocaleLowerCase();
          list.innerHTML = rows.filter(r => (r.name + ' ' + r.hint).toLocaleLowerCase().includes(q)).map(r =>
            '<button class="pick-row" data-source="' + r.id + '">' + icon('project') + '<span>' +
            h(r.name) + '</span><small>' + h(r.hint) + '</small></button>').join('') +
            (rows.length ? '' : '<p class="helper">Нет доступных проектов</p>');
          if (!list.children.length) list.textContent = 'Совпадений нет';
          icons(list);
        };
        input.oninput = filter;
        input.onkeydown = e => { if (e.key === 'Enter') list.querySelector('button')?.click(); };
        filter();
        list.onclick = async e => {
          const row = e.target.closest('[data-source]');
          if (!row) return;
          host.innerHTML = '<p class="helper" role="status">Загрузка состава проекта…</p>';
          try {
            const project = await core.open(Number(row.dataset.source), controller.signal);
            if (live()) {
              dialog.close();
              revealProject(project);
            }
          } catch (error) { fail(error); }
        };
      } catch (error) { fail(error); }
    }
    load();
  }
  function chooseProject() {
    showDialog(
        'Открыть проект',
        (standalone ? '' : '<div class="prop-heading grid-heading">Проекты EDA Core</div><div id="site-catalog"></div>') +
        '<button class="folder-choice" data-folder>' + icon('folderPlus') +
            '<span><strong>Выбрать папку…</strong><small>Папка проекта KiCad с файлом .kicad_pro</small></span></button>' +
            '<p id="folder-feedback" class="helper" role="status" hidden></p>' +
            '<div class="prop-heading grid-heading">Примеры проектов</div>' +
            workspace.examples
                .map(
                    project => '<button class="pick-row" data-example="' + project.id + '">' +
                        icon('project') + '<span>' + h(project.name) + '</span><small>' +
                        (projects.has(project.id) ? 'Открыт' : '') + '</small></button>')
                .join(''));
    if (!standalone) loadSiteCatalog($('site-catalog'));
    $('dialog-content').onclick = e => {
      if (e.target.closest('[data-folder]')) {
        $('project-folder').click();
        return;
      }
      const row = e.target.closest('[data-example]');
      if (row) {
        dialog.close();
        revealProject(workspace.examples.find(p => p.id === row.dataset.example));
      }
    };
  }
  function addLocalProject(project) {
    // A directory input exposes relative paths. Two different folders may have the same name.
    const existing =
        [...projects.values()].find(p => p.id.startsWith('local-') && p.manifest === project.manifest);
    if (!existing) {
      revealProject(project);
      return;
    }
    showDialog(
        'Проект уже есть в проводнике',
        '<p class="dialog-text">' + h(project.manifest) +
            '</p><div class="dialog-actions"><button data-separate>Открыть отдельно</button>' +
            '<button class="primary" data-existing>Перейти к открытому</button></div>');
    $('dialog-content').onclick = e => {
      const button = e.target.closest('[data-separate],[data-existing]');
      if (!button)
        return;
      dialog.close();
      revealProject(button.hasAttribute('data-separate') ? project : existing);
    };
  }
  $('project-folder').addEventListener('change', e => {
    const found = workspace.fromDirectory(e.target.files);
    e.target.value = '';
    if (!found.length) {
      const feedback = $('folder-feedback');
      feedback.textContent = 'В выбранной папке нет файла .kicad_pro.';
      feedback.hidden = false;
      return;
    }
    dialog.close();
    if (found.length === 1) {
      addLocalProject(found[0]);
      return;
    }
    picker(
        'Выберите проект из папки', found.map(p => ({id: p.id, name: p.name, hint: p.manifest})),
        id => addLocalProject(found.find(p => p.id === id)), 'Имя проекта…');
  });
  function gridOptions() {
    showDialog(
        'Настройки вида',
        '<button class="pick-row" data-grid-toggle>Сетка<small>' + (session().grid ? 'Включена' : 'Выключена') +
            '</small></button><div class="prop-heading grid-heading">Шаг сетки</div>' +
            [.25, .5, 1, 2.5]
                .map(
                    n => '<button class="pick-row" data-step="' + n + '">' + num(n) + ' мм<small>' +
                        (n === gridStep ? '✓' : '') + '</small></button>')
                .join(''));
    $('dialog-content').onclick = e => {
      const toggle = e.target.closest('[data-grid-toggle]'), step = e.target.closest('[data-step]');
      if (!toggle && !step)
        return;
      if (toggle)
        session().grid = !session().grid;
      else
        gridStep = Number(step.dataset.step);
      dialog.close();
      render();
    };
  }
  function run(action) {
    if (!enabled(action))
      return;
    switch (action) {
      case 'library':
      case 'appearance':
      case 'files':
      case 'show-properties':
      case 'nets':
        explore(action === 'show-properties' ? 'properties' : action);
        break;
      case 'work-layer':
        $('layer-pick').click();
        break;
      case 'open-project':
        chooseProject();
        break;
      case 'close-project':
        closeProject(activeProject().id);
        break;
      case 'open':
        openFiles();
        break;
      case 'close':
        closeDoc(active);
        break;
      case 'save':
        if (saveDoc(active))
          notice('Изменения сохранены в браузере');
        break;
      case 'undo':
      case 'redo':
        history(action === 'undo');
        break;
      case 'rotate':
        edit(() => {
          const p = selected();
          p.angle = (p.angle + 90) % 360;
        });
        break;
      case 'remove':
        edit(model => {
          model.items = model.items.filter(p => p.id !== session().selected);
          session().selected = null;
        });
        break;
      case 'left':
      case 'right':
        toggleSide(action);
        break;
      case 'grid':
        session().grid = !session().grid;
        render();
        break;
      case 'grid-options':
      case 'preferences':
        gridOptions();
        break;
      case 'fit':
        view.fit();
        break;
      case 'zoom-in':
      case 'zoom-out':
        view.zoom(action === 'zoom-in' ? 1.25 : .8);
        break;
      case 'place':
      case 'line':
      case 'via':
      case 'measure':
        setTool(action);
        break;
      case 'properties':
        propertyScope = 'selection';
        renderInspector();
        explore('properties', true);
        $('inspector-body').querySelector('input')?.focus();
        break;
      case 'commands':
        picker('Палитра команд', commandList(), run, 'Найти команду…');
        break;
      case 'goto-board':
      case 'goto-sch':
      case 'goto-sym':
      case 'goto-fp':
        openDoc(relatedDoc(action.slice(5)).id);
        break;
      case 'shortcuts': {
        const rows = [
          ['Открыть проект', 'Ctrl+Alt+O'], ['Открыть файл', 'Ctrl+O'],
          ['Сохранить в браузере', 'Ctrl+S'], ['Соседняя вкладка', 'Ctrl+PgUp / PgDn'],
          ['Проводник', 'Ctrl+B'], ['Свойства', 'Ctrl+Alt+B'], ['Выбор / завершить инструмент', 'Esc'],
          ['Панорама', 'H / средняя кнопка'], ['Измерение', 'M'], ['Показать целиком', 'Home'],
          ['Отменить', 'Ctrl+Z'], ['Палитра команд', 'Ctrl+K']
        ];
        showDialog(
            'Сочетания клавиш',
            rows.map(
                    ([a, b]) => '<div class="shortcut-row"><span>' + h(a) + '</span><kbd>' + h(b) +
                        '</kbd></div>')
                .join(''));
        break;
      }
    }
  }
  function stepTab(offset, focus = false) {
    if (!openIds.length)
      return;
    const index = (openIds.indexOf(active) + offset + openIds.length) % openIds.length;
    openDoc(openIds[index]);
    if (focus)
      $('tab-' + active)?.focus();
  }
  document.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || dialog.contains(b) || pop.contains(b))
      return;
    if (b.dataset.menu) {
      if (menuAnchor === b && !pop.hidden)
        hidePop(true);
      else
        openMenu(b.dataset.menu, b);
      return;
    }
    if (b.id === 'compact-menu') {
      popup(b, Object.keys(menuMap()).map(name => ({name})), r => openMenu(r.name, b));
      return;
    }
    if (b.dataset.action) {
      run(b.dataset.action);
      return;
    }
    if (b.hasAttribute('data-move-panel') || b.hasAttribute('data-hide-panel')) {
      const key = b.closest('[data-panel]').dataset.panel;
      if (b.hasAttribute('data-move-panel')) movePanel(key);
      else toggleSide(sideOf[key], false);
      return;
    }
    if (b.dataset.mode) {
      explore(b.dataset.mode);
      return;
    }
    if (b.hasAttribute('data-net-example')) {
      const example = workspace.examples.find(project => project.nets);
      if (!projects.has(example.id))
        mountProject(example);
      openDoc(projects.get(example.id).documents.find(doc => doc.kind === 'board').id);
      explore('nets', true);
      return;
    }
    if (b.dataset.netDoc) {
      openDoc(b.dataset.netDoc);
      if (b.dataset.pinItem)
        selectItem(b.dataset.pinItem);
      return;
    }
    if (b.dataset.doc) {
      const isTab = b.getAttribute('role') === 'tab';
      openDoc(b.dataset.doc);
      if (isTab)
        $('tab-' + active).focus({preventScroll: true});
      return;
    }
    if (b.dataset.close) {
      closeDoc(b.dataset.close);
      return;
    }
    if (b.dataset.closeProject) {
      closeProject(b.dataset.closeProject);
      return;
    }
    if (b.dataset.project || b.dataset.group) {
      const key = b.dataset.project || b.dataset.group;
      const branches = mode === 'search' && $('file-search').value.trim() ? searchFolded : folded;
      if (branches.has(key))
        branches.delete(key);
      else
        branches.add(key);
      if (branches === folded)
        remember();
      renderTree();
      const attr = b.dataset.project ? 'data-project' : 'data-group';
      $('file-tree').querySelector('[' + attr + '="' + CSS.escape(key) + '"]')?.focus({preventScroll: true});
      return;
    }
    if (b.dataset.tool) {
      setTool(b.dataset.tool);
      return;
    }
    if (b.dataset.object) {
      selectItem(b.dataset.object);
      return;
    }
    if (b.dataset.visible) {
      const v = session().visible, k = b.dataset.visible;
      if (v.has(k))
        v.delete(k);
      else
        v.add(k);
      renderAppearance();
      view.paint();
      return;
    }
    if (b.id === 'outline-toggle') {
      outlineOpen = !outlineOpen;
      renderOutline();
      return;
    }
    if (b.id === 'layer-pick') {
      const available = docs[active].kind === 'fp' ? [layers[0]] : layers.slice(0, 2);
      popup(
          b,
          available.map(
              ([id, name]) => ({id, name: id + ' · ' + name, hint: session().layer === id ? '✓' : ''})),
          r => {
            session().layer = r.id;
            session().visible.add(r.id);
            render();
          });
    }
  });
  document.addEventListener('pointerdown', e => {
    if (!pop.hidden && !pop.contains(e.target) && !menuAnchor?.contains(e.target))
      hidePop();
  });
  $('close-dialog').onclick = () => dialog.close();
  dialog.addEventListener('click', e => {
    if (e.target === dialog)
      dialog.close();
  });
  $('file-search').addEventListener('input', () => {
    searchFolded.clear();
    renderTree();
  });
  $('nets-body').addEventListener('change', e => {
    if (e.target.id === 'sample-net') {
      netChoices.set(activeProject().id, e.target.value);
      renderNets();
      $('sample-net').focus();
    }
  });
  const partType = 'application/x-kicad-workbench-part';
  $('drawing').addEventListener('dragover', e => {
    if (canPlacePart() && e.dataTransfer.types.includes(partType)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  });
  $('drawing').addEventListener('drop', e => {
    const id = e.dataTransfer.getData(partType);
    const part = WorkbenchLibrary.parts.find(p => p.id === id);
    if (canPlacePart() && part?.[docs[active].kind]) {
      e.preventDefault();
      placeItem('place', view.snapped(view.world(view.local(e))), part);
    }
  });
  $('main-menu').addEventListener('pointerover', e => {
    const b = e.target.closest('[data-menu]');
    if (!pop.hidden && menuAnchor?.dataset.menu && b && b !== menuAnchor)
      openMenu(b.dataset.menu, b);
  });
  $('inspector-body').addEventListener('change', e => {
    if (e.target.id === 'property-scope') {
      propertyScope = e.target.value;
      renderInspector();
      $('property-scope').focus();
    } else if (e.target.matches('[data-prop]'))
      editProperty(e.target);
  });
  $('tabs').addEventListener('auxclick', e => {
    const tab = e.target.closest('[data-doc]');
    if (e.button === 1 && tab) {
      e.preventDefault();
      closeDoc(tab.dataset.doc);
    }
  });
  pop.addEventListener('keydown', e => {
    const rows = [...pop.querySelectorAll('button:not(:disabled)')],
          index = rows.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hidePop(true);
      return;
    }
    if (['ArrowDown', 'ArrowUp'].includes(e.key) && rows.length) {
      e.preventDefault();
      rows[(index + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length].focus();
    }
    if (['ArrowLeft', 'ArrowRight'].includes(e.key) && menuAnchor?.dataset.menu) {
      e.preventDefault();
      const menus = [...$('main-menu').children], i = menus.indexOf(menuAnchor);
      const b = menus[(i + (e.key === 'ArrowRight' ? 1 : -1) + menus.length) % menus.length];
      openMenu(b.dataset.menu, b);
    }
  });
  document.addEventListener('keydown', e => {
    if (dialog.open || !pop.hidden)
      return;
    const input = e.target.matches?.('input,textarea,select'), mod = e.ctrlKey || e.metaKey;
    if (mod && e.code === 'KeyS') {
      e.preventDefault();
      if (input)
        e.target.blur();
      run('save');
      return;
    }
    if (input)
      return;
    if (e.target.closest?.('[role=tablist]') && !mod) {
      if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault();
        stepTab(e.key === 'ArrowRight' ? 1 : -1, true);
        return;
      }
      if (e.key === 'Delete') {
        e.preventDefault();
        closeDoc(active);
        return;
      }
    }
    if (mod) {
      if (['PageUp', 'PageDown'].includes(e.key)) {
        e.preventDefault();
        stepTab(e.key === 'PageDown' ? 1 : -1);
        return;
      }
      const a = {
        KeyO: e.altKey ? 'open-project' : 'open',
        KeyK: 'commands',
        KeyB: e.altKey ? 'right' : 'left',
        KeyZ: e.shiftKey ? 'redo' : 'undo',
        KeyY: 'redo'
      }[e.code];
      if (a) {
        e.preventDefault();
        run(a);
      }
      return;
    }
    if (e.altKey)
      return;
    const simple = {
      Home: 'fit',
      Delete: 'remove',
      F1: 'shortcuts',
      KeyR: 'rotate',
      KeyG: 'grid',
      Minus: 'zoom-out',
      Equal: 'zoom-in',
      NumpadAdd: 'zoom-in',
      NumpadSubtract: 'zoom-out'
    }[e.code];
    if (simple) {
      e.preventDefault();
      run(simple);
      return;
    }
    const kind = docs[active]?.kind;
    const chosen = {
      Escape: 'select',
      KeyH: 'pan',
      KeyM: 'measure',
      KeyA: 'place',
      KeyX: kind === 'board' ? 'line' : null,
      KeyW: kind === 'sch' ? 'line' : null,
      KeyV: kind === 'board' ? 'via' : null
    }[e.code];
    if (chosen) {
      e.preventDefault();
      setTool(chosen);
    }
  });
  let desktopLayout = null;
  matchMedia('(max-width:760px)').addEventListener('change', e => {
    if (e.matches) {
      desktopLayout = [leftOn, rightOn];
      leftOn = false;
      rightOn = false;
    } else {
      [leftOn, rightOn] = desktopLayout || [true, innerWidth > 980];
      desktopLayout = null;
    }
    layout();
  });
  window.addEventListener('resize', () => {
    hidePop();
    view.paint();
  });
  function openLinkedPanel() {
    const key = location.hash.slice(1);
    if (Object.hasOwn(sideOf, key)) explore(key, true);
    render();
  }
  window.addEventListener('hashchange', openLinkedPanel);
  openLinkedPanel();
})();
