/* The site supplies its own routes. Project data stays in the signed-in tab. */
window.WorkbenchCore = (() => {
  function sitePath(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//'))
      throw new Error('Неверный адрес в настройках редактора.');
    const url = new URL(path, location.origin);
    if (url.origin !== location.origin)
      throw new Error('Неверный адрес в настройках редактора.');
    return url.pathname;
  }

  async function read(path, signal) {
    const response = await fetch(path, {
      signal, mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
      headers: {Accept: 'application/json'}
    });
    if (response.status === 403)
      throw new Error('Нет доступа к проекту.');
    if (response.status === 401 || response.redirected)
      throw new Error('Войдите в EDA Core и откройте редактор снова.');
    if (!response.ok || !response.headers.get('Content-Type')?.includes('application/json'))
      throw new Error('Сайт не вернул данные. Попробуйте ещё раз.');
    return response.json();
  }

  function sourcePath(template, id) {
    if (!Number.isSafeInteger(id) || id <= 0 || !template.includes('/0/'))
      throw new Error('Неверный адрес проекта.');
    return template.replace('/0/', '/' + id + '/');
  }

  async function connect() {
    if (location.protocol === 'file:')
      return null;
    const config = await read('site.json');
    if (!Object.keys(config).length)
      return null;
    const catalog = sitePath(config.catalog), files = sitePath(config.files), viewer = sitePath(config.viewer);
    const raw = config.raw && sitePath(config.raw);
    async function index(id, signal) {
      const data = await read(sourcePath(files, id), signal);
      if (data.source?.id !== id || !Array.isArray(data.files))
        throw new Error('Не удалось прочитать состав проекта.');
      return data;
    }
    return {
      async catalog(signal) {
        const data = await read(catalog, signal);
        if (!Array.isArray(data.roots))
          throw new Error('Не удалось прочитать каталог проектов.');
        const rows = [];
        function collect(nodes, parents) {
          for (const node of nodes) {
            if (node.node_type === 'project' && Number.isSafeInteger(node.source_id))
              rows.push({id: node.source_id, name: node.name, hint: parents.join(' / ')});
            else if (Array.isArray(node.children))
              collect(node.children, [...parents, node.name]);
          }
        }
        collect(data.roots, []);
        return rows;
      },
      async open(id, signal) {
        const data = await index(id, signal);
        const paths = [...new Set(data.files.map(file => file.relative_path).filter(path => typeof path === 'string'))];
        return {
          id: 'eda-' + id, name: data.source.name, manifest: paths.find(path => /\.kicad_pro$/i.test(path)) || '',
          viewer: data.latest_snapshot ? sourcePath(viewer, id) : null,
          files: paths.filter(WorkbenchProjects.kindOf).map(path => ({path}))
        };
      },
      async readProject(id, signal) {
        if (!raw) throw new Error('Обновите контейнер сайта для чтения файлов проекта.');
        const data = await index(id, signal), snapshot = data.latest_snapshot?.id;
        if (!Number.isSafeInteger(snapshot) || snapshot <= 0)
          throw new Error('У проекта нет проиндексированной версии. Выполните синхронизацию в EDA Core.');
        const unavailable = data.files.find(f => !f.viewer && (
          ['project', 'schematic', 'board', 'symbol_library', 'footprint', 'model'].includes(f.entry_type) ||
          /(?:^|\/)(?:sym-lib-table|fp-lib-table|design-block-lib-table)$|\.kicad_(?:dru|wks|jobset)$/i.test(f.relative_path)));
        if (unavailable)
          throw new Error('В рабочую копию не удалось включить файл проекта: ' + unavailable.relative_path);
        const entries = data.files.filter(f => f.viewer);
        const expected = ProjectFiles.budget(), actual = ProjectFiles.budget(), result = new Map();
        for (const f of entries) {
          if (f.snapshot_id !== snapshot || f.source_id !== id)
            throw new Error('Версия проекта изменилась. Откройте проект ещё раз.');
          ProjectFiles.path(f.relative_path);
          expected(f.size_bytes ?? 0);
        }
        for (const f of entries) {
          const path = f.relative_path;
          if (result.has(path)) throw new Error('Повтор пути в индексе: ' + path);
          const url = sourcePath(raw, f.id) + '?remote_snapshot=' + snapshot;
          const response = await fetch(url, {signal, mode:'same-origin', credentials:'same-origin',
            cache:'no-store', redirect:'error'});
          if (response.status === 403) throw new Error('Нет доступа к файлу ' + path);
          if (!response.ok) {
            const reason = await response.json().catch(() => ({}));
            throw new Error(path + ' — ' + (reason.error || 'ошибка чтения версии ' + response.status));
          }
          const bytes = new Uint8Array(await response.arrayBuffer());
          actual(bytes.length);
          if (Number.isSafeInteger(f.size_bytes) && bytes.length !== f.size_bytes)
            throw new Error('Размер файла не совпал с индексом: ' + path);
          result.set(path, bytes);
        }
        return result;
      }
    };
  }
  return {connect};
})();
