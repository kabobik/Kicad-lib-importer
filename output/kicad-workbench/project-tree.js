/* File membership for the explorer. The live schematic hierarchy comes from eeschema. */
window.ProjectTree = (() => {
  const decode = bytes => new TextDecoder().decode(bytes);
  const directory = path => path.slice(0, path.lastIndexOf('/') + 1);
  const tokens = bytes => decode(bytes).matchAll(/"(?:\\.|[^"\\])*"|[()]|[^\s()"]+/gs);
  const tables = [
    ['sym-lib-table', 'Символы', 'sym_lib_table', /^[^.~#/][^/]*\.kicad_sym$/i],
    ['fp-lib-table', 'Футпринты', 'fp_lib_table', /^[^.~#/][^/]*\.kicad_mod$/i],
    ['design-block-lib-table', 'Блоки схем', 'design_block_lib_table', /^[^.~#/][^/]*\.kicad_block\/[^/]+\.kicad_(sch|pcb)$/i]
  ];

  function visible(path) {
    return !path.split('/').some(part => part.startsWith('.') || /^[~#]|^_autosave-/i.test(part) ||
      /-backups$|\.pretty$|\.kicad_(?:block|blocks|symdir)$/i.test(part));
  }

  function choices(files) {
    const paths = [...files.keys()].filter(visible).sort();
    const manifests = paths.filter(path => /\.kicad_pro$/i.test(path));
    return manifests.length ? manifests : paths.filter(ProjectFiles.kind);
  }

  // Only resolve references into the supplied working copy. Keep other URIs as declarations.
  function resolve(dir, uri, projectDir = dir) {
    const raw = uri.replaceAll('\\', '/');
    const ref = raw.replace(/^\$\{KIPRJMOD\}(?:\/|$)/, '');
    if (!ref || /^(?:\/|[a-z][\w+.-]*:)|\$\{|\$\(/i.test(ref)) return null;
    const parts = (raw === ref ? dir : projectDir).split('/').filter(Boolean);
    for (const part of ref.split('/')) {
      if (part === '..') {
        if (!parts.length) return null;
        parts.pop();
      } else if (part && part !== '.') parts.push(part);
    }
    return parts.join('/');
  }

  function libraryRows(bytes, expectedType) {
    // Only the small library table is read here, never a symbol or schematic model.
    const stack = [], rows = [];
    let form, row, root;
    for (const [token] of tokens(bytes)) {
      if (token === '(') {
        form = [];
        stack.push(form);
      } else if (token === ')') {
        if (!stack.length) throw new Error();
        if (stack.length === 3 && row) row.set(form[0], form[1] ?? true);
        if (stack.length === 2 && row) {
          if (typeof row.get('name') !== 'string' || typeof row.get('uri') !== 'string') throw new Error();
          rows.push(row);
          row = null;
        }
        stack.pop();
        form = stack.at(-1);
      } else {
        if (!form) throw new Error();
        const value = token.startsWith('"') ? token.slice(1, -1).replace(/\\(["\\])/g, '$1') : token;
        form.push(value);
        if (form.length === 1 && stack.length === 1) root = value;
        if (form.length === 1 && stack.length === 2 && value === 'lib') row = new Map();
      }
    }
    if (stack.length || root !== expectedType) throw new Error();
    return rows;
  }

  function libraries(files, dir) {
    const result = [];
    for (const [name, label, type, memberPattern] of tables) {
      const path = dir + name;
      if (!files.has(path)) continue;
      const table = {path, label, entries: []};
      result.push(table);
      const seen = new Set([path]);
      function read(path, target) {
        let rows;
        try { rows = libraryRows(files.get(path), type); }
        catch { target.error = 'Не удалось прочитать таблицу'; return; }
        for (const row of rows) {
          const uri = row.get('uri'), isTable = row.get('type') === 'Table';
          const local = resolve(isTable ? directory(path) : dir, uri, dir);
          const members = local ? [...files.keys()].filter(p => p.startsWith(local + '/') &&
            memberPattern.test(p.slice(local.length + 1))).sort() : [];
          const status = !local ? 'Внешняя ссылка' : !files.has(local) && !members.length ? 'Нет в рабочей копии' : '';
          const lib = {name: row.get('name'), uri, local, members, status, disabled: row.has('disabled')};
          target.entries.push(lib);
          if (isTable && local && files.has(local)) {
            if (seen.has(local)) lib.status = 'Таблица уже включена';
            else {
              seen.add(local);
              lib.entries = [];
              read(local, lib);
            }
          }
        }
      }
      read(path, table);
    }
    return result;
  }

  function describe(files, entry) {
    if (ProjectFiles.kind(entry)) return {roots: [entry], first: entry, settings: [], libraries: []};
    let config;
    try { config = JSON.parse(decode(files.get(entry))); }
    catch { throw new Error('Не удалось прочитать файл проекта ' + entry); }
    const dir = directory(entry), stem = entry.slice(0, -'.kicad_pro'.length);
    const conventional = stem + '.kicad_sch', board = stem + '.kicad_pcb';
    const declared = (config.schematic?.top_level_sheets || []).filter(s => typeof s?.filename === 'string');
    const roots = [...new Set(declared.map(s => resolve(dir, s.filename)).filter(Boolean))];
    if (!roots.length && files.has(conventional)) roots.push(conventional);
    // KiCad also falls back to the project name for stale template filenames.
    if (!roots.some(p => files.has(p)) && files.has(conventional) && !roots.includes(conventional)) roots.push(conventional);
    if (files.has(board)) roots.push(board);
    const settings = new Set([entry]);
    if (files.has(stem + '.kicad_dru')) settings.add(stem + '.kicad_dru');
    for (const ref of [config.schematic?.page_layout_descr_file, config.pcbnew?.page_layout_descr_file,
                      config.schematic?.ngspice?.workbook_filename]) {
      const local = typeof ref === 'string' && resolve(dir, ref);
      if (local && files.has(local)) settings.add(local);
    }
    const first = roots.includes(conventional) && files.has(conventional) ? conventional : roots.find(p => files.has(p));
    return {roots, first, settings: [...settings], libraries: libraries(files, dir)};
  }
  // In this port the native parent path "/" is shared by all top-level sheets.
  // If two candidates have the same path, the direct sheet UUID in the parent file identifies its owner.
  function childIds(bytes) {
    const ids = new Set(), fields = [];
    if (!bytes) return ids;
    for (const [token] of tokens(bytes)) {
      if (token === '(') fields.push('');
      else if (token === ')') fields.pop();
      else if (!fields.at(-1)) fields[fields.length - 1] = token;
      else if (fields.length === 3 && fields[0] === 'kicad_sch' && fields[1] === 'sheet' && fields[2] === 'uuid')
        ids.add(token.replace(/^"|"$/g, ''));
    }
    return ids;
  }

  function hierarchy(sheets, idsForFile) {
    const roots = [], unresolved = [], byPath = new Map();
    const nodes = sheets.map(sheet => ({...sheet, children: []}));
    for (const row of nodes) {
      if (!byPath.has(row.path)) byPath.set(row.path, []);
      byPath.get(row.path).push(row);
    }
    for (const row of nodes) {
      row.ambiguous = byPath.get(row.path).some(s => s !== row && s.file === row.file);
      if (!row.parent) { roots.push(row); continue; }
      let parents = (byPath.get(row.parent) || []).filter(p => p.depth === row.depth - 1);
      if (parents.length > 1) {
        const uuid = row.path.split('/').filter(Boolean).at(-1);
        parents = parents.filter(p => idsForFile(p.file).has(uuid));
      }
      if (parents.length === 1) parents[0].children.push(row);
      else unresolved.push(row);
    }
    return {roots, unresolved};
  }
  return {choices, describe, childIds, hierarchy};
})();
