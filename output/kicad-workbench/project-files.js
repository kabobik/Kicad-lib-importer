/* The original bytes stay immutable while native editors own their in-memory working copies. */
window.ProjectFiles = (() => {
  const maxBytes = 128 * 1024 * 1024, maxFiles = 4096;
  function path(name) {
    if (typeof name !== 'string' || !name || /[\\:\x00-\x1f]/.test(name) ||
        name.split('/').some(p => ['', '.', '..', '__proto__', 'constructor', 'prototype'].includes(p)))
      throw new Error('Недопустимый путь файла в проекте.');
    return name;
  }
  function budget() {
    let size = 0, count = 0;
    return bytes => {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || ++count > maxFiles || (size += bytes) > maxBytes)
        throw new Error('Предел рабочей копии — 128 МиБ и 4096 файлов.');
    };
  }
  function include(name) {
    return !name.split('/').some(p => p === '.git' || /^~.*\.lck$/.test(p));
  }
  function unzip(bytes) {
    if (bytes.length > maxBytes) throw new Error('Архив превышает 128 МиБ.');
    const check = budget(), seen = new Set();
    const data = fflate.unzipSync(bytes, {filter: entry => {
      if (entry.name.endsWith('/')) return false;
      const name = path(entry.name);
      if (!include(name)) return false;
      if (seen.has(name)) throw new Error('Повтор пути в архиве: ' + name);
      seen.add(name);
      check(entry.originalSize);
      return true;
    }});
    return new Map(Object.entries(data));
  }
  async function folder(files) {
    const data = new Map(), check = budget();
    for (const file of files) {
      const parts = file.webkitRelativePath.split('/');
      const name = path(parts.slice(1).join('/'));
      if (!include(name)) continue;
      check(file.size);
      data.set(name, new Uint8Array(await file.arrayBuffer()));
    }
    return data;
  }
  function kind(path) {
    if (/\.kicad_sch$/i.test(path)) return 'sch';
    if (/\.kicad_pcb$/i.test(path)) return 'board';
    return null;
  }
  function documents(files) {
    const list = [...files.keys()].filter(kind).sort();
    const manifests = [...files.keys()].filter(p => /\.kicad_pro$/i.test(p));
    const root = manifests.map(p => p.replace(/\.kicad_pro$/i, '.kicad_sch')).find(p => files.has(p));
    return {list, first: root || list[0]};
  }
  function same(left, right) {
    return left === right || (left && right && left.length === right.length && left.every((v,i) => v === right[i]));
  }
  function merge(original, changes) {
    const combined = new Map(), result = new Map(original);
    for (const delta of changes) {
      for (const [name, bytes] of delta) {
        if (combined.has(name) && !same(combined.get(name), bytes))
          throw new Error('Две открытые модели изменили один файл: ' + name + '. Сохраните изменения отдельно.');
        combined.set(name, bytes);
        if (bytes === null) result.delete(name); else result.set(name, bytes);
      }
    }
    return result;
  }
  function download(files, name) {
    // fflate distinguishes directories by instanceof Uint8Array in this window.
    const entries = Object.create(null);
    for (const [path, bytes] of files)
      entries[path] = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const bytes = fflate.zipSync(entries, {level: 3});
    const url = URL.createObjectURL(new Blob([bytes], {type: 'application/zip'}));
    const link = document.createElement('a');
    link.download = name.replace(/[^\p{L}\p{N}._-]/gu, '_') + '.zip';
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  return {path, budget, unzip, folder, kind, documents, merge, download};
})();
