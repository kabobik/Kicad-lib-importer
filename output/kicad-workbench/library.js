/* Review data. Each row and its details describe the same library record. */
window.WorkbenchLibrary = (() => {
  const parts = [
    ['LibSql:MBRD835LG', 'MBRD835LG', 'Диод Шоттки, 35 В, 8 А', 'Диоды', 'Шоттки', 'DPAK', '35 В / 8 А', 'D', 'schDiode', 'diodeTab', 'Package_TO_SOT_SMD:TO-252-3_TabPin2'],
    ['LibSql:BAS40', 'BAS40', 'Диод Шоттки, 40 В', 'Диоды', 'Шоттки', 'SOT-23', '40 В', 'D', 'schDiode', 'diodeSot', 'Package_TO_SOT_SMD:SOT-23'],
    ['Device:R', '10 kΩ', 'Резистор, 10 кОм', 'Пассивные', 'Резисторы', '0603', '', 'R', 'schRes', 'res', 'Resistor_SMD:R_0603_1608Metric'],
    ['Device:C', '100 nF', 'Конденсатор, 100 нФ', 'Пассивные', 'Конденсаторы', '0603', '', 'C', 'schCap', 'cap', 'Capacitor_SMD:C_0603_1608Metric'],
    ['Regulator_Linear:AP2112K-3.3', 'AP2112K-3.3', 'Стабилизатор 3,3 В', 'Полупроводники', 'Стабилизаторы', 'SOT-23-5', '3,3 В', 'U', 'regulator', 'ic', 'Package_TO_SOT_SMD:SOT-23-5']
  ].map(([id, name, description, ElementType, ElementSubType, Type, rating, ref, sch, board, footprint]) => ({
    id, name, ref, sch, board, footprint, fields: {
      Description: description, 'Part Number': id.split(':')[1], ElementType, ElementSubType, Type, 'Power/Voltage': rating
    }
  }));

  function mount(host, {h, icon, icons, place, target}) {
    let columns = Object.keys(parts[0].fields), groups = ['ElementType', 'ElementSubType'];
    const visible = new Set(['Description', 'Part Number']), folded = new Set();
    let current = parts[0], details = true, menu = false, query = '';
    function rows(items, depth, key, fields) {
      const group = groups[depth];
      if (!group)
        return items.map(part => '<tr data-part="' + h(part.id) + '" tabindex="0" draggable="' +
          Boolean(part[target()]) + '" class="' + (part === current ? 'selected' : '') + '">' +
          fields.map(field => '<td title="' + h(part.fields[field] || part.name) + '">' +
            h(field ? part.fields[field] || '—' : part.name) + '</td>').join('') + '</tr>').join('');
      const byValue = new Map();
      for (const part of items) {
        const name = part.fields[group] || 'Без значения';
        if (!byValue.has(name)) byValue.set(name, []);
        byValue.get(name).push(part);
      }
      return Array.from(byValue, ([name, children]) => {
        const path = JSON.stringify([...key, group, name]), open = !folded.has(path);
        return '<tr><td colspan="' + fields.length + '"><button class="lib-group" data-branch="' +
          h(path) + '" style="padding-left:' + (5 + depth * 12) + 'px" aria-expanded="' + open + '">' +
          icon(open ? 'chevronDown' : 'chevronRight') + h(name) + '<small>' + children.length + '</small></button></td></tr>' +
          (open ? rows(children, depth + 1, [...key, group, name], fields) : '');
      }).join('');
    }
    function table() {
      const fields = columns.filter(field => visible.has(field) && !groups.includes(field));
      if (!fields.length) fields.push('');
      const items = parts.filter(part => Object.values(part.fields).join(' ').toLocaleLowerCase().includes(query.toLocaleLowerCase()));
      return '<table class="lib-table"><thead><tr>' + fields.map(field => '<th>' +
        h(field || 'Компонент') + '</th>').join('') + '</tr></thead><tbody>' + rows(items, 0, [], fields) +
        '</tbody></table>' + (items.length ? '' : '<p class="helper">Совпадений нет</p>');
    }
    function settings() {
      const groupRows = groups.map((field, i) => '<div class="lib-option"><span>' + h(field) +
        '</span><button data-up="' + h(field) + '" aria-label="Поднять ' + h(field) + '"' + (i ? '' : ' disabled') +
        '>↑</button><button data-remove="' + h(field) + '" aria-label="Удалить уровень ' + h(field) + '">×</button></div>').join('');
      return '<div class="lib-settings"><strong>Отображаемые поля</strong>' +
        columns.map(field => '<label draggable="true" data-field="' + h(field) + '"><input type="checkbox" data-column="' +
          h(field) + '"' + (visible.has(field) ? ' checked' : '') + '> ' + h(field) + '</label>').join('') +
        '<strong>Группировать по</strong>' + groupRows + '<select aria-label="Добавить уровень" data-add-group>' +
        '<option value="">Добавить поле…</option>' + columns.filter(f => !groups.includes(f)).map(f =>
          '<option>' + h(f) + '</option>').join('') + '</select></div>';
    }
    function render() {
      const scroll = host.querySelector('.lib-scroll')?.scrollTop || 0;
      host.innerHTML = '<div class="lib-tools"><input type="search" aria-label="Поиск компонентов" placeholder="Поиск компонентов" value="' +
        h(query) + '"><button data-columns aria-expanded="' + menu + '">Столбцы</button></div>' + (menu ? settings() : '') +
        '<div class="lib-caption">Пример библиотеки</div><div class="lib-scroll">' + table() + '</div>' +
        '<section class="lib-detail"><button class="section-toggle" data-details aria-expanded="' + details + '">' +
        icon(details ? 'chevronDown' : 'chevronRight') + 'Сведения о компоненте</button>' +
        (details ? '<strong>' + h(current.name) + '</strong><dl class="file-info">' +
          Object.entries({...current.fields, 'Библиотечная запись': current.id, 'Футпринт': current.footprint}).filter(([, v]) => v)
          .map(([key, value]) => '<dt>' + h(key) + '</dt><dd>' + h(value) + '</dd>').join('') +
          '</dl><button class="sample-link" data-place' + (current[target()] ? '' : ' disabled') +
          '>Разместить</button>' : '') + '</section>';
      host.querySelector('.lib-scroll').scrollTop = scroll;
      icons(host);
    }
    host.addEventListener('input', event => {
      if (event.target.type !== 'search') return;
      query = event.target.value;
      host.querySelector('.lib-scroll').innerHTML = table();
      icons(host);
    });
    host.addEventListener('click', event => {
      const row = event.target.closest('[data-part]'), button = event.target.closest('button');
      if (row) current = parts.find(part => part.id === row.dataset.part);
      else if (!button) return;
      else if (button.hasAttribute('data-columns')) menu = !menu;
      else if (button.hasAttribute('data-details')) details = !details;
      else if (button.hasAttribute('data-place')) { place(current); return; }
      else if (button.dataset.up) {
        const i = groups.indexOf(button.dataset.up);
        if (i > 0) [groups[i - 1], groups[i]] = [groups[i], groups[i - 1]];
      } else if (button.dataset.remove) groups = groups.filter(f => f !== button.dataset.remove);
      else if (button.dataset.branch) {
        const key = button.dataset.branch;
        if (folded.has(key)) folded.delete(key);
        else folded.add(key);
      } else return;
      render();
      if (row) host.querySelector('tr.selected')?.focus({preventScroll: true});
    });
    host.addEventListener('keydown', event => {
      if (event.target.matches('tr[data-part]') && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        event.target.click();
      }
    });
    host.addEventListener('change', event => {
      const field = event.target.dataset.column;
      if (field) {
        if (event.target.checked) visible.add(field);
        else visible.delete(field);
      } else if (event.target.hasAttribute('data-add-group') && event.target.value) groups.push(event.target.value);
      else return;
      render();
    });
    host.addEventListener('dragstart', event => {
      const part = event.target.closest('[data-part]'), field = event.target.closest('[data-field]');
      if (part?.draggable) event.dataTransfer.setData('application/x-kicad-workbench-part', part.dataset.part);
      else if (field) event.dataTransfer.setData('application/x-kicad-column', field.dataset.field);
    });
    host.addEventListener('dragover', event => {
      if (event.target.closest('[data-field]') && event.dataTransfer.types.includes('application/x-kicad-column')) event.preventDefault();
    });
    host.addEventListener('drop', event => {
      const from = event.dataTransfer.getData('application/x-kicad-column'), to = event.target.closest('[data-field]')?.dataset.field;
      if (!columns.includes(from) || !to || from === to) return;
      event.preventDefault();
      columns = columns.filter(f => f !== from);
      columns.splice(columns.indexOf(to), 0, from);
      render();
    });
    return render;
  }
  return {parts, mount};
})();
