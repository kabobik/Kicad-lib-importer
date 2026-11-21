/* Small, editable project used by the UI template. Coordinates are in tenths of a millimetre. */
window.WorkbenchDraw = (() => {
  const docs = {
    power: {name: 'power.kicad_sch', kind: 'sch', group: 'Схемы', view: 'Схема питания'},
    control: {name: 'control.kicad_sch', kind: 'sch', group: 'Схемы', view: 'Схема управления'},
    board: {name: 'atlas.kicad_pcb', kind: 'board', group: 'Платы', view: 'Плата · вид сверху'},
    symbol: {name: 'MCU.kicad_sym', kind: 'sym', group: 'Библиотеки', view: 'Редактор символов'},
    footprint:
        {name: 'LQFP-48.kicad_mod', kind: 'fp', group: 'Библиотеки', view: 'Редактор посадочных мест'}
  };
  const layers = [
    ['F.Cu', 'Верхняя медь', '#e17e73'], ['B.Cu', 'Нижняя медь', '#729fc8'],
    ['F.SilkS', 'Шелкография', '#c9d9bf'], ['Edge.Cuts', 'Контур', '#dac485']
  ];
  const ink = {
    silk: '#d0dabe',
    board: '#19362f',
    gold: '#d6bc7e',
    hole: '#10171a',
    wire: '#84cb9d',
    sym: '#e3c78a',
    label: '#b8d9e3'
  };
  const obj = (id, shape, ref, value, x, y, angle = 0) => ({id, shape, ref, value, x, y, angle});
  const boardParts = [
    obj('mcu', 'qfp', 'U1', 'STM32F072CBT6', 286, 157),
    obj('ldo', 'ic', 'U2', 'AP2112K-3.3', 128, 118),
    obj('usb', 'usb', 'J1', 'USB-C', 19, 144),
    obj('swd', 'header', 'J2', 'SWD · 2×5', 477, 149),
    obj('gpio', 'strip', 'J3', 'GPIO · 1×8', 289, 32),
    obj('xtal', 'xtal', 'Y1', '8 MHz', 211, 244),
    obj('r1', 'res', 'R1', '10 kΩ', 104, 77),
    obj('r2', 'res', 'R2', '5,1 kΩ', 78, 196),
    obj('c1', 'cap', 'C1', '1 µF', 159, 92),
    obj('c2', 'cap', 'C2', '1 µF', 161, 146),
    obj('c3', 'cap', 'C3', '100 nF', 240, 104),
    obj('c4', 'cap', 'C4', '100 nF', 346, 102),
    obj('r3', 'res', 'R3', '22 Ω', 374, 153),
    obj('r4', 'res', 'R4', '22 Ω', 374, 179),
    obj('c5', 'cap', 'C5', '18 pF', 174, 239, 90),
    obj('c6', 'cap', 'C6', '18 pF', 244, 242, 90),
    obj('led', 'led', 'D1', 'STATUS', 431, 62),
    obj('r5', 'res', 'R5', '1 kΩ', 399, 62),
    obj('flash', 'soic', 'U3', 'W25Q32', 385, 231),
    obj('c7', 'cap', 'C7', '100 nF', 431, 231)
  ];
  const powerParts = [
    obj('reg', 'regulator', 'U2', 'AP2112K-3.3', 266, 145),
    obj('jack', 'terminal', 'J1', 'USB-C', 65, 145), obj('cin', 'schCap', 'C1', '1 µF', 153, 199),
    obj('cout', 'schCap', 'C2', '1 µF', 385, 199), obj('res', 'schRes', 'R5', '1 kΩ', 467, 170),
    obj('led', 'schLed', 'D1', 'STATUS', 467, 222)
  ];
  const controlParts = [
    obj('control', 'symbolBody', 'U1', 'STM32F072CBT6', 264, 152),
    obj('crystal', 'schCrystal', 'Y1', '8 MHz', 91, 157), obj('load', 'schRes', 'R1', '10 kΩ', 454, 177)
  ];
  function padPosition(i, side) {
    const along = (i - 5.5) * 6;
    return [[-45, along, 0], [along, 45, 90], [45, -along, 0], [-along, -45, 90]][side];
  }
  const footprintPads = Array.from({length: 48}, (_, n) => {
    const [dx, dy, a] = padPosition(n % 12, Math.floor(n / 12));
    return obj('p' + n, 'pad', String(n + 1), 'SMD', 270 + dx * 2.45, 155 + dy * 2.45, a);
  });
  const symbolParts = [obj('sym', 'symbolBody', 'U', 'STM32F072CBT6', 270, 153)];
  function initial(id) {
    const parts = {
      board: boardParts,
      power: powerParts,
      control: controlParts,
      symbol: symbolParts,
      footprint: footprintPads
    };
    return {items: parts[id].map(p => ({...p})), lines: []};
  }
  function line(c, pts, color, width = 1) {
    if (pts.length < 2)
      return;
    c.beginPath();
    c.moveTo(...pts[0]);
    for (const p of pts.slice(1))
      c.lineTo(...p);
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
  }
  function rect(c, x, y, w, h, fill, stroke, width = 1) {
    if (fill) {
      c.fillStyle = fill;
      c.fillRect(x, y, w, h);
    }
    if (stroke) {
      c.strokeStyle = stroke;
      c.lineWidth = width;
      c.strokeRect(x, y, w, h);
    }
  }
  function round(c, x, y, w, h, r, fill, stroke, width = 1) {
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    if (fill) {
      c.fillStyle = fill;
      c.fill();
    }
    if (stroke) {
      c.strokeStyle = stroke;
      c.lineWidth = width;
      c.stroke();
    }
  }
  function circle(c, x, y, r, fill, stroke, width = 1) {
    c.beginPath();
    c.arc(x, y, r, 0, Math.PI * 2);
    if (fill) {
      c.fillStyle = fill;
      c.fill();
    }
    if (stroke) {
      c.strokeStyle = stroke;
      c.lineWidth = width;
      c.stroke();
    }
  }
  function label(c, t, x, y, size, color, align = 'left', bold = false) {
    c.font = (bold ? '600 ' : '') + size + 'px "IBM Plex Mono", "DejaVu Sans Mono", monospace';
    c.textAlign = align;
    c.textBaseline = 'middle';
    c.fillStyle = color;
    c.fillText(t, x, y);
  }
  function via(c, x, y, r = 2.5) {
    circle(c, x, y, r + 1, '#273d36');
    circle(c, x, y, r, ink.gold);
    circle(c, x, y, r * .48, ink.hole);
  }
  const edge = new Path2D('M15 0H403L415 12H516L540 36V301L521 320H20L0 300V18Z');
  function dimension(c, x, y, length, text, vertical = false) {
    c.save();
    c.translate(x, y);
    if (vertical)
      c.rotate(Math.PI / 2);
    c.strokeStyle = '#5c716c';
    c.lineWidth = .75;
    line(c, [[0, -4], [0, 6]], '#66817a');
    line(c, [[length, -4], [length, 6]], '#66817a');
    const w = text.length * 5.5 + 12;
    line(c, [[0, 0], [(length - w) / 2, 0]], '#58726c', .7);
    line(c, [[(length + w) / 2, 0], [length, 0]], '#58726c', .7);
    line(c, [[-3, 3], [3, -3]], '#8aa498');
    line(c, [[length - 3, 3], [length + 3, -3]], '#8aa498');
    label(c, text, length / 2, 0, 9, '#a0b3aa', 'center');
    c.restore();
  }
  function boardTracks(c, visible) {
    function trace(points, layer = 'F.Cu', width = 1.75) {
      if (visible.has(layer))
        line(c, points, layer === 'F.Cu' ? '#d57c6e' : '#638fb5', width);
    }
    function endVia(points, layer) {
      trace(points, layer);
      if (visible.has(layer))
        via(c, ...points.at(-1), 1.8);
    }
    [0, 1, 3, 4, 6, 7, 9, 11].forEach((pin, i) => {
      const x = 253 + 6 * pin, headerX = 219 + 20 * i;
      trace(
          [[headerX, 32], [headerX, 56], [x, 56 + Math.abs(x - headerX)], [x, 112]],
          i % 3 === 0 ? 'B.Cu' : 'F.Cu');
    });
    for (let i = 0; i < 5; i++) {
      const y = 124 + 12 * i, endY = 113 + 18 * i, turn = 405 + i * 3;
      trace(
          [[331, y], [turn, y], [turn + Math.abs(endY - y), endY], [468, endY]],
          i % 3 === 1 ? 'B.Cu' : 'F.Cu');
    }
    trace([[331, 130], [355, 130], [383, 102], [475, 102], [486, 113]], 'B.Cu');
    trace([[331, 181], [353, 181], [373, 201], [470, 201], [486, 185]], 'B.Cu');
    for (let i = 0; i < 4; i++) {
      const x = 289 - 6 * i, endY = 219 + 8 * i, turnY = 207 + i * 3;
      trace(
          [[x, 202], [x, turnY], [x + endY - turnY, endY], [369, endY]], i % 3 === 2 ? 'B.Cu' : 'F.Cu');
    }
    for (let i = 0; i < 3; i++) {
      const x = 295 + 6 * i, endX = 352 + i * 6, turnY = 249 + i * 5;
      endVia(
          [[x, 202], [x, turnY - 20], [x + 20, turnY], [endX - 8, turnY], [endX, turnY - 8]],
          i % 2 ? 'F.Cu' : 'B.Cu');
    }
    for (let i = 0; i < 5; i++) {
      const y = 139 + i * 6, end = 130 + i * 8;
      trace(
          [
            [241, y], [215 - i * 3, y], [203 - i * 3, y - 12], [178 - i * 3, y - 12],
            [end, 106 + i * 4], [130, 106 + i * 4]
          ],
          i % 2 ? 'B.Cu' : 'F.Cu');
    }
    trace([[27, 121], [64, 121], [78, 107], [98, 107], [105, 114], [118, 114]], 'F.Cu', 3);
    trace([[25, 130], [73, 130], [86, 143], [122, 143], [134, 131]], 'F.Cu', 2.6);
    trace(
        [[27, 151], [78, 151], [102, 175], [171, 175], [201, 145], [217, 145], [235, 163], [241, 163]],
        'B.Cu', 2.3);
    trace(
        [[27, 160], [74, 160], [101, 187], [175, 187], [203, 159], [217, 159], [233, 175], [241, 175]],
        'B.Cu', 2.3);
    trace([[93, 77], [82, 77], [69, 90], [69, 108], [55, 122], [28, 122]], 'B.Cu');
    trace(
        [[137, 105], [150, 92], [159, 92], [178, 92], [193, 107], [218, 107], [226, 115], [242, 115]],
        'F.Cu');
    trace([[138, 130], [154, 146], [169, 146], [187, 128], [222, 128], [236, 142]], 'F.Cu');
    trace([[199, 245], [192, 238], [178, 238]], 'F.Cu');
    trace([[222, 243], [244, 243], [255, 232], [255, 203]], 'F.Cu');
    trace([[437, 62], [455, 62], [460, 67], [489, 67], [501, 79], [501, 142], [486, 157]], 'F.Cu');
    trace(
        [[391, 62], [377, 62], [363, 76], [347, 76], [334, 89], [317, 89], [308, 98], [308, 112]],
        'B.Cu');
    trace([[376, 228], [352, 228], [338, 214], [326, 214], [312, 200]], 'F.Cu');
    trace([[394, 240], [422, 240], [431, 231]], 'F.Cu');
    if (visible.has('F.Cu') || visible.has('B.Cu')) {
      [[52, 56], [74, 65], [96, 96], [94, 178], [113, 206], [136, 189], [154, 67], [180, 113],
       [178, 155], [198, 135], [194, 210], [228, 181], [229, 218], [245, 87], [323, 82], [341, 120],
       [350, 202], [366, 94], [394, 126], [416, 199], [447, 180], [454, 212], [486, 221], [155, 260],
       [142, 278], [224, 278], [320, 273]]
          .forEach(p => via(c, ...p, 2.2));
    }
  }
  function boardBase(c, visible) {
    c.fillStyle = ink.board;
    c.fill(edge);
    c.save();
    c.clip(edge);
    c.lineJoin = c.lineCap = 'round';
    boardTracks(c, visible);
    c.restore();
    if (visible.has('Edge.Cuts')) {
      c.strokeStyle = '#b1b689';
      c.lineWidth = 1.9;
      c.stroke(edge);
    }
    [[22, 23], [510, 39], [23, 293], [510, 291]].forEach(([x, y]) => {
      circle(c, x, y, 11.6, '#34483c', '#a7a286', .75);
      circle(c, x, y, 8.4, ink.hole, '#c3aa74', 2);
      if (visible.has('F.SilkS'))
        circle(c, x, y, 14.2, null, '#8c9d7d', .8);
    });
    if (visible.has('F.SilkS')) {
      label(c, 'ATLAS', 41, 245, 25, ink.silk, 'left', true);
      label(c, 'CONTROL  /  REV B', 43, 268, 8.7, ink.silk);
      line(c, [[43, 254], [119, 254]], '#b1c6aa', .8);
      label(c, 'SWD', 466, 84, 8.3, ink.silk);
      label(c, 'USB', 11, 196, 7.5, ink.silk);
      for (let i = 0; i < 3; i++) {
        line(c, [[459 + i * 5, 269], [465 + i * 5, 263]], '#b3c4aa', 1.6);
      }
    }
    dimension(c, 0, -18, 540, '54,00 мм');
    dimension(c, 557, 0, 320, '32,00 мм', true);
  }
  const size = {
    qfp: [92, 92],
    ic: [36, 38],
    usb: [46, 67],
    header: [32, 94],
    strip: [151, 18],
    xtal: [32, 17],
    soic: [42, 40],
    res: [19, 9],
    cap: [17, 9],
    led: [16, 9],
    diodeSot: [17, 16],
    diodeTab: [30, 25],
    via: [9, 9],
    pad: [24, 8.5],
    regulator: [90, 68],
    terminal: [45, 45],
    schCap: [22, 29],
    schRes: [22, 42],
    schLed: [24, 34],
    schDiode: [24, 34],
    schCrystal: [38, 30],
    symbolBody: [156, 166],
    pin: [35, 12]
  };
  function body(c, p, visible) {
    const copper = visible.has('F.Cu'), silk = visible.has('F.SilkS'), pad = '#cbb17a';
    function lead(x, y, w, h) {
      if (copper)
        round(c, x, y, w, h, .7, pad, '#ad965f', .45);
    }
    function outline(w, h) {
      if (silk)
        rect(c, -w / 2, -h / 2, w, h, null, ink.silk, .85);
    }
    function silkText(y) {
      if (silk)
        label(c, p.ref, 0, y, 7.5, ink.silk, 'center');
    }
    switch (p.shape) {
      case 'qfp':
        for (let side = 0; side < 4; side++)
          for (let i = 0; i < 12; i++) {
            const [x, y, a] = padPosition(i, side);
            c.save();
            c.translate(x, y);
            c.rotate(a * Math.PI / 180);
            lead(-5.5, -1.6, 11, 3.2);
            c.restore();
          }
        round(c, -36, -36, 72, 72, 3, '#202a28', '#6d7865', 1.2);
        outline(77, 77);
        circle(c, -27, -27, 2.3, '#99a28b');
        label(c, 'STM32', 0, -3, 10.5, '#bdc8b5', 'center', true);
        label(c, 'F072CB', 0, 10, 6.8, '#90a392', 'center');
        silkText(-56);
        break;
      case 'usb':
        for (let i = 0; i < 10; i++)
          lead(16, -21 + i * 4.5, 8, 2.5);
        for (const y of [-28, 23]) {
          lead(-20, y, 11, 7);
          lead(7, y, 9, 7);
        }
        round(c, -22, -27, 38, 54, 3, '#566662', '#a9b4a5', 1.3);
        rect(c, -22, -26, 5, 52, '#81918a');
        rect(c, -17, -18, 22, 36, null, '#394c46', 1);
        for (const y of [-14, 8])
          round(c, -11, y, 9, 6, 1.4, '#263d35');
        silkText(-37);
        break;
      case 'header':
      case 'strip': {
        const strip = p.shape === 'strip', cols = strip ? 8 : 2, rows = strip ? 1 : 5,
              pitch = strip ? 20 : 18;
        const w = (cols - 1) * pitch + 17, h = (rows - 1) * pitch + 17;
        rect(c, -w / 2, -h / 2, w, h, '#202e28', silk ? ink.silk : null, 1);
        for (let j = 0; j < rows; j++)
          for (let i = 0; i < cols; i++) {
            const x = (i - (cols - 1) / 2) * pitch, y = (j - (rows - 1) / 2) * pitch;
            if (copper || visible.has('B.Cu')) {
              if (!i && !j)
                rect(c, x - 5.7, y - 5.7, 11.4, 11.4, ink.gold);
              else
                circle(c, x, y, 5.7, ink.gold);
            }
            circle(c, x, y, 2.8, ink.hole);
          }
        silkText(strip ? 18 : h / 2 + 10);
        break;
      }
      case 'diodeSot':
      case 'diodeTab': {
        const large = p.shape === 'diodeTab', w = large ? 22 : 11, h = large ? 18 : 10;
        lead(-w / 2 - 3, -h / 2, 5, 4);
        lead(-w / 2 - 3, h / 2 - 4, 5, 4);
        lead(w / 2 - 1, large ? -8 : -2, large ? 7 : 4, large ? 16 : 4);
        outline(w, h);
        silkText(-h / 2 - 3);
        break;
      }
      case 'soic':
      case 'ic': {
        const n = p.shape === 'ic' ? 3 : 4, w = p.shape === 'ic' ? 19 : 23,
              h = p.shape === 'ic' ? 29 : 36;
        for (let i = 0; i < n; i++) {
          const y = (i - (n - 1) / 2) * 8;
          lead(-w / 2 - 7, y - 2, 8, 4);
          lead(w / 2 - 1, y - 2, 8, 4);
        }
        round(c, -w / 2, -h / 2, w, h, 2, '#26312e', '#70806b');
        circle(c, -w / 2 + 4, -h / 2 + 4, 1.3, ink.silk);
        outline(w + 4, h + 3);
        silkText(-h / 2 - 7);
        break;
      }
      case 'xtal':
        lead(-19, -5, 10, 10);
        lead(9, -5, 10, 10);
        round(c, -14, -8, 28, 16, 4, '#7d887d', '#aeb5a0');
        rect(c, -9, -4, 18, 8, null, '#62716a');
        silkText(-15);
        break;
      case 'via':
        if (copper || visible.has('B.Cu'))
          via(c, 0, 0, 4);
        break;
      case 'pad':
        lead(-12, -4.25, 24, 8.5);
        if (copper)
          label(c, p.ref, 0, 0, 5.2, '#3f3423', 'center', true);
        break;
      default:
        lead(-9, -4.2, 6, 8.4);
        lead(3, -4.2, 6, 8.4);
        rect(
            c, -4.5, -3.6, 9, 7.2,
            p.shape === 'cap'     ? '#aa9268' :
                p.shape === 'led' ? '#9da977' :
                                    '#354546');
        if (silk) {
          line(c, [[-4, -6], [4, -6]], '#aebba0', .8);
          silkText(-11);
        }
    }
  }
  function ground(c, x, y) {
    line(c, [[x, y], [x, y + 6]], ink.wire, 1.4);
    for (let i = 0; i < 3; i++)
      line(c, [[x - 8 + i * 2.6, y + 6 + i * 3], [x + 8 - i * 2.6, y + 6 + i * 3]], ink.wire, 1.25);
  }
  function schBase(c, id) {
    const wire = pts => line(c, pts, ink.wire, 1.6);
    if (id === 'power') {
      wire([[87, 133], [224, 133]]);
      wire([[87, 156], [112, 156], [112, 252], [467, 252], [467, 237]]);
      wire([[153, 133], [153, 186]]);
      wire([[153, 212], [153, 252]]);
      wire([[269, 178], [269, 252]]);
      wire([[199, 133], [199, 157], [224, 157]]);
      wire([[308, 133], [467, 133], [467, 150]]);
      wire([[385, 133], [385, 186]]);
      wire([[385, 212], [385, 252]]);
      wire([[467, 190], [467, 206]]);
      ground(c, 269, 252);
      for (const p of [[153, 133], [199, 133], [153, 252], [269, 252], [385, 133], [385, 252]])
        circle(c, ...p, 2.7, ink.wire);
      label(c, 'VBUS', 113, 123, 10, ink.label);
      label(c, '+3V3', 423, 122, 10, ink.label);
    } else {
      wire([[111, 157], [136, 157], [136, 138], [186, 138]]);
      wire([[342, 138], [454, 138], [454, 156]]);
      wire([[454, 198], [454, 237]]);
      ground(c, 454, 237);
    }
  }
  function schematic(c, p) {
    const col = ink.sym, w = 1.7, wire = ink.wire;
    function name(x, y) {
      label(c, p.ref, x, y, 10, ink.label);
      label(c, p.value, x, y + 13, 8.7, '#a7b9be');
    }
    switch (p.shape) {
      case 'regulator':
        rect(c, -42, -32, 84, 64, '#2e302a', col, w);
        name(-40, -57);
        label(c, 'IN', -33, -12, 9, col);
        label(c, 'EN', -33, 12, 9, col);
        label(c, 'OUT', 32, -12, 9, col, 'right');
        label(c, 'GND', 3, 20, 9, col, 'center');
        break;
      case 'terminal':
        rect(c, -19, -22, 38, 44, '#29322e', col, w);
        name(-17, -46);
        for (const y of [-12, 11]) {
          circle(c, -1, y, 4, null, col, 1.6);
          line(c, [[4, y], [22, y]], wire, w);
        }
        break;
      case 'schCap':
        line(c, [[0, -15], [0, -3]], wire, w);
        line(c, [[-10, -3], [10, -3]], col, 2);
        line(c, [[-10, 3], [10, 3]], col, 2);
        line(c, [[0, 3], [0, 15]], wire, w);
        name(14, -4);
        break;
      case 'schRes':
        line(c, [[0, -20], [0, -12]], wire, w);
        rect(c, -5, -12, 10, 24, '#32352b', col, w);
        line(c, [[0, 12], [0, 20]], wire, w);
        name(11, -5);
        break;
      case 'schDiode':
      case 'schLed':
        line(c, [[0, -16], [0, -7]], wire, w);
        line(c, [[-8, -7], [8, -7], [0, 6], [-8, -7]], col, w);
        line(c, [[-8, 6], [8, 6]], col, w);
        line(c, [[0, 6], [0, 16]], wire, w);
        name(13, -5);
        break;
      case 'schCrystal':
        rect(c, -9, -9, 18, 18, '#31352b', col, w);
        line(c, [[-13, -10], [-13, 10]], col, w);
        line(c, [[13, -10], [13, 10]], col, w);
        line(c, [[-20, 0], [-13, 0]], wire, w);
        line(c, [[13, 0], [20, 0]], wire, w);
        name(-18, -31);
        break;
      case 'pin':
        line(c, [[-16, 0], [16, 0]], wire, w);
        circle(c, 16, 0, 2.5, null, col, 1);
        label(c, p.ref, -5, -7, 7, col);
        break;
      case 'symbolBody': {
        rect(c, -56, -75, 112, 150, '#32352c', col, w);
        const left = ['VDD', 'NRST', 'OSC_IN', 'OSC_OUT', 'PA0', 'PA1', 'VSS'],
              right = ['PB0', 'PB1', 'PA9', 'PA10', 'SWDIO', 'SWCLK', 'VSSA'];
        for (let i = 0; i < 7; i++) {
          const y = -51 + i * 17;
          line(c, [[-78, y], [-56, y]], wire, w);
          line(c, [[56, y], [78, y]], wire, w);
          circle(c, -78, y, 2, null, wire, 1);
          circle(c, 78, y, 2, null, wire, 1);
          label(c, left[i], -50, y, 8.3, col);
          label(c, right[i], 50, y, 8.3, col, 'right');
          label(c, String(i + 1), -66, y - 5, 6.8, ink.label, 'center');
          label(c, String(48 - i), 66, y - 5, 6.8, ink.label, 'center');
        }
        name(-54, -100);
        break;
      }
    }
  }
  function footprintBase(c, visible) {
    if (visible.has('F.SilkS')) {
      rect(c, 180, 65, 180, 180, null, ink.silk, 1.8);
      line(c, [[176, 94], [176, 61], [208, 61]], ink.silk, 2.5);
      label(c, 'REF**', 270, 10, 13, ink.silk, 'center');
      label(c, 'LQFP-48', 270, 300, 11, ink.silk, 'center');
    }
    if (visible.has('F.CrtYd')) {
      c.save();
      c.setLineDash([4, 4]);
      rect(c, 143, 28, 254, 254, null, '#b3a0c4', 1);
      c.restore();
    }
    line(c, [[258, 155], [282, 155]], '#a0acb1', 1);
    line(c, [[270, 143], [270, 167]], '#a0acb1', 1);
  }
  function bounds(p) {
    return size[p.shape] || [20, 15];
  }
  function selection(c, p) {
    const [w, h] = bounds(p), x = -w / 2 - 5, y = -h / 2 - 5;
    c.save();
    c.setLineDash([3, 3]);
    rect(c, x, y, w + 10, h + 10, null, '#82e3ba', .9);
    c.restore();
    for (const cx of [x, -x])
      for (const cy of [y, -y])
        rect(c, cx - 1.6, cy - 1.6, 3.2, 3.2, '#8be6bf');
  }
  function render(c, id, model, selected, visible) {
    const kind = docs[id].kind;
    c.save();
    c.lineJoin = c.lineCap = 'round';
    if (kind === 'board')
      boardBase(c, visible);
    if (kind === 'sch')
      schBase(c, id);
    if (kind === 'fp')
      footprintBase(c, visible);
    for (const seg of model.lines) {
      if (!seg.layer || visible.has(seg.layer))
        line(
            c, seg.points, seg.layer ? (seg.layer === 'F.Cu' ? layers[0][2] : layers[1][2]) : ink.wire,
            1.9);
    }
    for (const p of model.items) {
      c.save();
      c.translate(p.x, p.y);
      c.rotate(p.angle * Math.PI / 180);
      if (kind === 'board' || kind === 'fp')
        body(c, p, visible);
      else
        schematic(c, p);
      if (p.id === selected)
        selection(c, p);
      c.restore();
    }
    c.restore();
  }
  function hit(items, x, y) {
    return [...items].reverse().find(p => {
      const a = -p.angle * Math.PI / 180, dx = x - p.x, dy = y - p.y, [w, h] = bounds(p);
      return Math.abs(dx * Math.cos(a) - dy * Math.sin(a)) <= w / 2 + 3 &&
          Math.abs(dx * Math.sin(a) + dy * Math.cos(a)) <= h / 2 + 3;
    });
  }
  return {docs, layers, initial, render, hit, obj};
})();
