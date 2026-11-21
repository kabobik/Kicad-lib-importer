/* Panel content for the bundled UI examples. A real workspace supplies this data from KiCad. */
window.WorkbenchSamplePanels = (() => {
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
  return {nets};
})();
