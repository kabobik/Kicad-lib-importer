window.WorkbenchViewport = class {
  constructor(canvas, hooks) {
    this.canvas = canvas;
    this.hooks = hooks;
    this.ctx = canvas.getContext('2d');
    this.frame = 0;
    this.gesture = null;
    this.preview = null;
    this.pointer = null;
    this.start = null;
    this.measurement = null;
    new ResizeObserver(() => this.paint()).observe(canvas);
    canvas.addEventListener('pointerdown', e => this.down(e));
    canvas.addEventListener('pointermove', e => this.move(e));
    canvas.addEventListener('pointerup', e => this.up(e));
    canvas.addEventListener('pointercancel', () => this.cancel());
    canvas.addEventListener('wheel', e => {
      e.preventDefault();
      this.zoom(Math.exp(-Math.sign(e.deltaY) * .14), this.local(e));
    }, {passive: false});
    canvas.addEventListener('auxclick', e => {
      if (e.button === 1)
        e.preventDefault();
    });
  }
  geometry() {
    const s = this.hooks.state(), w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    const ext = {board: [585, 385], sch: [548, 320], sym: [300, 285], fp: [355, 325]};
    const [ww, wh] = ext[s.kind], margin = w < 450 ? 12 : 35;
    const scale = Math.max(.05, Math.min((w - margin) / ww, (h - 45) / wh)) * s.view.zoom;
    return {w, h, scale, ox: w / 2 + s.view.dx - 270 * scale, oy: h / 2 + s.view.dy - 160 * scale};
  }
  local(e) {
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  world(pos) {
    const {ox, oy, scale} = this.geometry();
    return [(pos[0] - ox) / scale, (pos[1] - oy) / scale];
  }
  snapped(pos) {
    const step = this.hooks.state().gridStep * 10;
    return pos.map(n => Math.round(n / step) * step);
  }
  zoom(factor, anchor) {
    const s = this.hooks.state();
    if (!s)
      return;
    const geo = this.geometry(), p = anchor || [geo.w / 2, geo.h / 2], world = this.world(p);
    s.view.zoom = Math.max(.25, Math.min(8, s.view.zoom * factor));
    const next = this.geometry();
    s.view.dx += p[0] - (next.ox + world[0] * next.scale);
    s.view.dy += p[1] - (next.oy + world[1] * next.scale);
    this.hooks.zoom(s.view.zoom);
    this.paint();
  }
  fit() {
    const s = this.hooks.state();
    if (!s)
      return;
    Object.assign(s.view, {zoom: 1, dx: 0, dy: 0});
    this.hooks.zoom(1);
    this.paint();
  }
  cancel() {
    this.gesture = null;
    this.preview = null;
    this.pointer = null;
    this.start = null;
    this.measurement = null;
    this.paint();
  }
  paint() {
    if (this.frame)
      return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }
  draw() {
    const s = this.hooks.state();
    if (!s || !this.canvas.clientWidth)
      return;
    const {w, h, scale, ox, oy} = this.geometry(), dpr = window.devicePixelRatio || 1;
    const c = this.ctx;
    if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
      this.canvas.width = Math.round(w * dpr);
      this.canvas.height = Math.round(h * dpr);
    }
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#10161b';
    c.fillRect(0, 0, w, h);
    if (s.grid) {
      let interval = s.gridStep * 10 * scale;
      while (interval < 10)
        interval *= 2;
      for (let level = 0; level < 2; level++) {
        const gap = interval * (level ? 5 : 1);
        c.fillStyle = level ? '#38464c' : '#29353c';
        for (let x = (ox % gap + gap) % gap; x < w; x += gap)
          for (let y = (oy % gap + gap) % gap; y < h; y += gap)
            c.fillRect(Math.round(x), Math.round(y), level ? 1.5 : 1, level ? 1.5 : 1);
      }
    }
    c.translate(ox, oy);
    c.scale(scale, scale);
    let model = s.model;
    if (this.preview)
      model = {
        ...model,
        items: model.items.map(p => p.id === this.preview.id ? {...p, ...this.preview} : p)
      };
    WorkbenchDraw.render(c, s.id, model, s.selected, s.visible);
    const pending = this.start && this.pointer;
    const measure = s.tool === 'measure';
    if (pending || this.measurement) {
      const [a, b] = pending ? [this.start, this.pointer] : this.measurement;
      const points = measure ? [a, b] : this.route(a, b, s.kind === 'board');
      c.save();
      c.strokeStyle = '#86e9ca';
      c.lineWidth = 1.4 / scale;
      c.setLineDash([5 / scale, 3 / scale]);
      c.beginPath();
      c.moveTo(...points[0]);
      points.slice(1).forEach(p => c.lineTo(...p));
      c.stroke();
      c.setLineDash([]);
      [a, b].forEach(p => {
        c.beginPath();
        c.arc(...p, 3 / scale, 0, Math.PI * 2);
        c.stroke();
      });
      if (measure) {
        const length = (Math.hypot(b[0] - a[0], b[1] - a[1]) /
                        10).toLocaleString('ru-RU', {maximumFractionDigits: 2}) +
            ' мм';
        c.font = (12 / scale) + 'px monospace';
        c.textAlign = 'center';
        c.textBaseline = 'bottom';
        c.fillStyle = '#c2f5df';
        c.fillText(length, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 6 / scale);
      }
      c.restore();
    }
    this.canvas.style.cursor = s.tool === 'pan' ? (this.gesture ? 'grabbing' : 'grab') :
        s.tool === 'select'                     ? 'default' :
                                                  'crosshair';
  }
  route(a, b, pcb) {
    if (!pcb)
      return [a, [b[0], a[1]], b];
    const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.min(Math.abs(dx), Math.abs(dy));
    return [a, [a[0] + Math.sign(dx) * d, a[1] + Math.sign(dy) * d], b];
  }
  down(e) {
    const s = this.hooks.state();
    if (!s || e.button > 1 || !e.isPrimary)
      return;
    this.canvas.focus({preventScroll: true});
    e.preventDefault();
    const pos = this.local(e), world = this.world(pos);
    this.canvas.setPointerCapture(e.pointerId);
    if (e.button === 1 || s.tool === 'pan') {
      this.gesture = {mode: 'pan', pos, dx: s.view.dx, dy: s.view.dy};
      this.paint();
      return;
    }
    if (s.tool === 'select') {
      const item = WorkbenchDraw.hit(s.model.items, ...world);
      this.hooks.select(item?.id || null);
      this.gesture = item ? {mode: 'drag', item, world, pos} : null;
      return;
    }
    const point = this.snapped(world);
    if (s.tool === 'line' || s.tool === 'measure') {
      if (!this.start) {
        this.start = point;
        this.pointer = point;
        this.measurement = null;
        this.hooks.hint('Укажите конечную точку');
      } else if (this.start[0] !== point[0] || this.start[1] !== point[1]) {
        if (s.tool === 'measure')
          this.measurement = [this.start, point];
        else
          this.hooks.line(this.route(this.start, point, s.kind === 'board'));
        this.start = null;
        this.hooks.hint('');
      }
    } else
      this.hooks.place(s.tool, point);
    this.paint();
  }
  move(e) {
    const s = this.hooks.state();
    if (!s || !e.isPrimary)
      return;
    const pos = this.local(e), g = this.gesture;
    if (g?.mode === 'pan') {
      s.view.dx = g.dx + pos[0] - g.pos[0];
      s.view.dy = g.dy + pos[1] - g.pos[1];
      this.paint();
    }
    const world = this.world(pos);
    this.hooks.coordinates(world);
    this.pointer = this.snapped(world);
    if (g?.mode === 'drag' && Math.hypot(pos[0] - g.pos[0], pos[1] - g.pos[1]) > 3) {
      const [x, y] = this.snapped([g.item.x + world[0] - g.world[0], g.item.y + world[1] - g.world[1]]);
      this.preview = {id: g.item.id, x, y};
      this.paint();
    }
    if (this.start)
      this.paint();
  }
  up(e) {
    if (!e.isPrimary)
      return;
    if (this.gesture?.mode === 'drag' && this.preview)
      this.hooks.move(this.preview);
    this.preview = null;
    this.gesture = null;
    this.paint();
  }
};
