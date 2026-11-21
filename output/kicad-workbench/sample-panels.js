/* Panel content for the bundled UI examples. A real workspace supplies this data from KiCad. */
window.WorkbenchSamplePanels = (() => {
  const parts = [
    {id: 'Device:R', name: '10 kΩ', ElementType: 'Пассивные', ElementSubType: 'Резисторы',
     ref: 'R', sch: 'schRes', board: 'res', footprint: 'Resistor_SMD:R_0603_1608Metric'},
    {id: 'Device:C', name: '100 nF', ElementType: 'Пассивные', ElementSubType: 'Конденсаторы',
     ref: 'C', sch: 'schCap', board: 'cap', footprint: 'Capacitor_SMD:C_0603_1608Metric'},
    {id: 'Regulator_Linear:AP2112K-3.3', name: 'AP2112K-3.3', ElementType: 'Полупроводники',
     ElementSubType: 'Стабилизаторы', ref: 'U', sch: 'regulator', board: 'ic',
     footprint: 'Package_TO_SOT_SMD:SOT-23-5'}
  ];
  const orders = [['ElementType', 'ElementSubType'], ['ElementSubType', 'ElementType'], []];

  function library(order, folded, canPlace, h, icon) {
    function rows(items, depth, path) {
      const field = orders[order][depth];
      if (!field)
        return items.map(part =>
            '<button class="sample-part" data-part="' + h(part.id) + '" draggable="' + canPlace +
            '" ' + (canPlace ? '' : 'disabled') + ' title="' + h(part.id + ' · ' + part.footprint) + '">' +
            icon('sym') + '<span>' + h(part.name) + '</span></button>').join('');
      const groups = new Map();
      for (const part of items) {
        const value = part[field] || 'Без значения';
        if (!groups.has(value))
          groups.set(value, []);
        groups.get(value).push(part);
      }
      let html = '';
      for (const [label, children] of groups) {
        const key = path + '/' + label, open = !folded.has(key);
        html += '<button class="tree-group" data-group="' + h(key) + '" aria-expanded="' + open + '">' +
            icon(open ? 'chevronDown' : 'chevronRight', 'chev') + icon('folder') + h(label) +
            '</button>' + (open ? '<div class="sample-children">' + rows(children, depth + 1, key) +
                                     '</div>' : '');
      }
      return html;
    }
    const options = orders.map((fields, i) => '<option value="' + i + '"' +
        (i === order ? ' selected' : '') + '>' + h(fields.join(' → ') || 'Без группировки') + '</option>');
    return '<label class="sample-label">Группировка<select id="library-order">' +
        options.join('') + '</select></label><div class="sample-caption">Библиотека примера</div>' +
        rows(parts, 0, 'component-groups:' + order) + '<p class="helper">' +
        (canPlace ? 'Перетащите компонент на чертёж или выберите его и укажите точку.' :
                    'Размещение доступно на схеме или плате из примеров.') + '</p>';
  }

  function nets(doc, project, name, sessionFor, h, icon, num) {
    if (!project?.nets || !['sch', 'board'].includes(doc?.kind))
      return '<p class="helper">Пример цепей доступен на плате и схемах Atlas Control.</p>' +
          '<button class="sample-link" data-net-example>Открыть пример Atlas Control</button>';
    const current = project.nets.find(net => net.name === name) || project.nets[0];
    const choices = project.nets.map(net => '<option' + (net === current ? ' selected' : '') +
        '>' + h(net.name) + '</option>').join('');
    let html = '<div class="sample-caption">' + h(project.name) +
        ' · данные примера</div><label class="sample-label">Цепь<select id="sample-net">' +
        choices + '</select></label>';
    const board = project.documents.find(d => d.kind === 'board');
    if (doc.kind === 'board') {
      const metrics = [['Класс цепи', current.netClass], ['Длина дорожек', num(current.length) + ' мм'],
                       ['Переходные отверстия', current.vias], ['Площадки', current.pads]];
      html += '<h3 class="sample-heading">Разводка</h3><dl class="net-metrics">' +
          metrics.map(([key, val]) => '<dt>' + h(key) + '</dt><dd>' + h(val) + '</dd>').join('') +
          '</dl>';
    } else {
      html += '<h3 class="sample-heading">Подключения</h3>';
      for (const sheet of project.documents.filter(d => d.kind === 'sch')) {
        const pins = current.pins.filter(pin => pin.sheet === sheet.scene);
        if (!pins.length)
          continue;
        html += '<div class="net-sheet">' + icon('sch') + h(sheet.name) + '</div>';
        for (const pin of pins) {
          const item = sessionFor(sheet.id).model.items.find(i => i.id === pin.item);
          if (item)
            html += '<button class="net-pin" data-net-doc="' + h(sheet.id) + '" data-pin-item="' +
                h(item.id) + '">' + icon('pin') + '<span>' + h(item.ref + '.' + pin.number) +
                '</span><small>' + h(pin.signal || '') + '</small></button>';
        }
      }
    }
    const target = doc.kind === 'board' ?
        project.documents.find(d => d.scene === current.pins[0].sheet) : board;
    if (target)
      html += '<button class="sample-link" data-net-doc="' + h(target.id) + '">' +
          (doc.kind === 'board' ? 'Показать на схеме' : 'Показать на плате') + '</button>';
    return html;
  }
  return {parts, library, nets};
})();
