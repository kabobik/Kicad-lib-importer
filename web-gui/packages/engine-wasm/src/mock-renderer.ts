import type {
  AppearanceState,
  EditorKind,
  ErcDrcMarker,
  ToolId,
} from '@kicad-web-gui/protocol';
import type { SceneItem, SceneLine, SceneModel } from './mock-data';

export interface RendererStateSnapshot {
  kind: EditorKind;
  model: SceneModel;
  selectedIds: string[];
  highlightedNetName: string | null;
  crossProbedIds: string[];
  markers: ErcDrcMarker[];
  appearance: AppearanceState;
  tool: ToolId;
  gridVisible: boolean;
  gridStepMm: number;
  zoom: number;
  activeLayerId: string;
}

export interface RendererCallbacks {
  getState(): RendererStateSnapshot;
  onSelect(ids: string[]): void;
  onMoveItems(deltas: Array<{ id: string; xMm: number; yMm: number }>): void;
  onAddLine(pointsMm: Array<[number, number]>): void;
  onPlaceAt(tool: ToolId, pointMm: { x: number; y: number }): void;
  onCoordinates(pointMm: { x: number; y: number } | null): void;
  onZoomChanged(zoom: number): void;
  onHint(text: string): void;
}

interface ViewportGeometry {
  width: number;
  height: number;
  scale: number;
  ox: number;
  oy: number;
  centerXMm: number;
  centerYMm: number;
}

export class MockViewportRenderer {
  private readonly callbacks: RendererCallbacks;
  private container: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private rafId = 0;

  private widthPx = 800;
  private heightPx = 600;
  private zoom = 1;
  private panDxPx = 0;
  private panDyPx = 0;

  private gesture:
    | { mode: 'pan'; startPx: [number, number]; startDx: number; startDy: number }
    | {
        mode: 'drag';
        anchorWorld: [number, number];
        startPx: [number, number];
        originals: Array<{ id: string; xMm: number; yMm: number }>;
      }
    | null = null;

  private dragPreview: Map<string, { xMm: number; yMm: number }> | null = null;
  private lineStartMm: [number, number] | null = null;
  private pointerSnappedMm: [number, number] | null = null;
  private measurement: [[number, number], [number, number]] | null = null;
  private cleanups: Array<() => void> = [];

  constructor(callbacks: RendererCallbacks) {
    this.callbacks = callbacks;
  }

  mount(container: HTMLElement): () => void {
    this.unmount();
    this.container = container;

    if (typeof document === 'undefined') {
      return () => {};
    }

    const canvas = document.createElement('canvas');
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.style.outline = 'none';
    canvas.tabIndex = 0;
    container.innerHTML = '';
    container.appendChild(canvas);

    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.widthPx = container.clientWidth || 800;
    this.heightPx = container.clientHeight || 600;

    const onDown = (e: PointerEvent) => this.handlePointerDown(e);
    const onMove = (e: PointerEvent) => this.handlePointerMove(e);
    const onUp = (e: PointerEvent) => this.handlePointerUp(e);
    const onCancel = () => this.cancelInteraction();
    const onLeave = () => this.callbacks.onCoordinates(null);
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const local = this.localCoords(e);
      this.zoomBy(Math.exp(-Math.sign(e.deltaY) * 0.14), local);
    };
    const onAux = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    };
    const onContext = (e: MouseEvent) => e.preventDefault();

    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onCancel);
    canvas.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('auxclick', onAux);
    canvas.addEventListener('contextmenu', onContext);

    this.cleanups.push(
      () => canvas.removeEventListener('pointerdown', onDown),
      () => canvas.removeEventListener('pointermove', onMove),
      () => canvas.removeEventListener('pointerup', onUp),
      () => canvas.removeEventListener('pointercancel', onCancel),
      () => canvas.removeEventListener('pointerleave', onLeave),
      () => canvas.removeEventListener('wheel', onWheel),
      () => canvas.removeEventListener('auxclick', onAux),
      () => canvas.removeEventListener('contextmenu', onContext),
    );

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (entry) {
          this.resize(entry.contentRect.width, entry.contentRect.height);
        }
      });
      this.resizeObserver.observe(container);
    }

    this.schedulePaint();
    return () => this.unmount();
  }

  unmount(): void {
    if (this.rafId && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    for (const fn of this.cleanups) fn();
    this.cleanups = [];
    if (this.canvas && this.canvas.parentElement) {
      this.canvas.parentElement.removeChild(this.canvas);
    }
    this.canvas = null;
    this.ctx = null;
    this.container = null;
  }

  resize(width: number, height: number): void {
    if (width > 0) this.widthPx = width;
    if (height > 0) this.heightPx = height;
    this.schedulePaint();
  }

  getZoom(): number {
    return this.zoom;
  }

  zoomBy(factor: number, anchorPx?: [number, number]): void {
    const geo = this.computeGeometry();
    const anchor = anchorPx ?? [geo.width / 2, geo.height / 2];
    const world = [(anchor[0] - geo.ox) / geo.scale, (anchor[1] - geo.oy) / geo.scale];
    this.zoom = Math.max(0.25, Math.min(12, this.zoom * factor));
    const next = this.computeGeometry();
    this.panDxPx += anchor[0] - (next.ox + world[0] * next.scale);
    this.panDyPx += anchor[1] - (next.oy + world[1] * next.scale);
    this.callbacks.onZoomChanged(this.zoom);
    this.schedulePaint();
  }

  zoomFit(): void {
    this.zoom = 1;
    this.panDxPx = 0;
    this.panDyPx = 0;
    this.callbacks.onZoomChanged(this.zoom);
    this.schedulePaint();
  }

  focusPointMm(xMm: number, yMm: number): void {
    this.panDxPx = 0;
    this.panDyPx = 0;
    const geo = this.computeGeometry();
    this.panDxPx = (geo.centerXMm - xMm) * geo.scale;
    this.panDyPx = (geo.centerYMm - yMm) * geo.scale;
    this.schedulePaint();
  }

  cancelInteraction(): void {
    this.gesture = null;
    this.dragPreview = null;
    this.lineStartMm = null;
    this.pointerSnappedMm = null;
    this.measurement = null;
    this.schedulePaint();
  }

  screenToWorldMm(viewportX: number, viewportY: number): { x: number; y: number } | null {
    if (!Number.isFinite(viewportX) || !Number.isFinite(viewportY)) return null;
    const geo = this.computeGeometry();
    return {
      x: Number(((viewportX - geo.ox) / geo.scale).toFixed(3)),
      y: Number(((viewportY - geo.oy) / geo.scale).toFixed(3)),
    };
  }

  schedulePaint(): void {
    if (!this.ctx || !this.canvas) return;
    if (typeof requestAnimationFrame === 'undefined') {
      this.draw();
      return;
    }
    if (this.rafId) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = 0;
      this.draw();
    });
  }

  // ==========================================================================
  // Geometry & Hit Testing
  // ==========================================================================

  private computeBoundsMm(state: RendererStateSnapshot): {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  } {
    const { model, kind } = state;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const expand = (x: number, y: number, pad = 2) => {
      if (x - pad < minX) minX = x - pad;
      if (y - pad < minY) minY = y - pad;
      if (x + pad > maxX) maxX = x + pad;
      if (y + pad > maxY) maxY = y + pad;
    };

    if (model.boardOutlineMm) {
      for (const [x, y] of model.boardOutlineMm) expand(x, y, 2);
    }
    for (const it of model.items) {
      if (it.boundsLocalMm) {
        const span = Math.max(
          Math.abs(it.boundsLocalMm.minX),
          Math.abs(it.boundsLocalMm.maxX),
          Math.abs(it.boundsLocalMm.minY),
          Math.abs(it.boundsLocalMm.maxY),
        );
        expand(it.xMm, it.yMm, span + 2);
      } else {
        expand(it.xMm, it.yMm, Math.max(it.widthMm, it.heightMm) / 2 + 2);
      }
    }
    for (const ln of model.lines) {
      for (const [x, y] of ln.pointsMm) expand(x, y, 2);
    }
    for (const r of model.rects) {
      expand(r.xMm, r.yMm, 2);
      expand(r.xMm + r.widthMm, r.yMm + r.heightMm, 2);
    }

    if (!Number.isFinite(minX)) {
      if (kind === 'pcb') return { minX: 0, minY: 0, maxX: 60, maxY: 40 };
      if (kind === 'sch') return { minX: 0, minY: 0, maxX: 297, maxY: 210 };
      return { minX: -20, minY: -20, maxX: 20, maxY: 20 };
    }
    return { minX, minY, maxX, maxY };
  }

  private computeGeometry(): ViewportGeometry {
    const state = this.callbacks.getState();
    const w = this.canvas?.clientWidth || this.widthPx || 800;
    const h = this.canvas?.clientHeight || this.heightPx || 600;
    const bounds = this.computeBoundsMm(state);
    const spanX = Math.max(20, bounds.maxX - bounds.minX);
    const spanY = Math.max(15, bounds.maxY - bounds.minY);
    const margin = w < 450 ? 24 : 60;
    const baseScale = Math.max(0.5, Math.min((w - margin) / spanX, (h - margin) / spanY));
    const scale = baseScale * this.zoom;
    const centerXMm = (bounds.minX + bounds.maxX) / 2;
    const centerYMm = (bounds.minY + bounds.maxY) / 2;
    return {
      width: w,
      height: h,
      scale,
      ox: w / 2 + this.panDxPx - centerXMm * scale,
      oy: h / 2 + this.panDyPx - centerYMm * scale,
      centerXMm,
      centerYMm,
    };
  }

  private localCoords(e: PointerEvent | WheelEvent): [number, number] {
    if (!this.canvas) return [0, 0];
    const r = this.canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }

  private snapMm(pos: [number, number], stepMm: number): [number, number] {
    const step = Math.max(0.05, stepMm);
    return [
      Number((Math.round(pos[0] / step) * step).toFixed(3)),
      Number((Math.round(pos[1] / step) * step).toFixed(3)),
    ];
  }

  private routePoints(a: [number, number], b: [number, number], pcb: boolean): Array<[number, number]> {
    if (!pcb) return [a, [b[0], a[1]], b];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const d = Math.min(Math.abs(dx), Math.abs(dy));
    return [a, [a[0] + Math.sign(dx) * d, a[1] + Math.sign(dy) * d], b];
  }

  private hitTest(items: SceneItem[], xMm: number, yMm: number): SceneItem | undefined {
    for (let i = items.length - 1; i >= 0; i--) {
      const p = items[i];
      const rad = (p.angle * Math.PI) / 180;
      const dx = xMm - p.xMm;
      const dy = yMm - p.yMm;
      const lx = dx * Math.cos(rad) - dy * Math.sin(rad);
      const ly = dx * Math.sin(rad) + dy * Math.cos(rad);
      if (p.boundsLocalMm) {
        if (
          lx >= p.boundsLocalMm.minX - 0.6 &&
          lx <= p.boundsLocalMm.maxX + 0.6 &&
          ly >= p.boundsLocalMm.minY - 0.6 &&
          ly <= p.boundsLocalMm.maxY + 0.6
        ) {
          return p;
        }
      } else if (Math.abs(lx) <= p.widthMm / 2 + 0.6 && Math.abs(ly) <= p.heightMm / 2 + 0.6) {
        return p;
      }
    }
    return undefined;
  }

  // ==========================================================================
  // Pointer Events
  // ==========================================================================

  private handlePointerDown(e: PointerEvent): void {
    const state = this.callbacks.getState();
    if (e.button > 1 || !e.isPrimary) return;
    this.canvas?.focus({ preventScroll: true });
    e.preventDefault();

    const pos = this.localCoords(e);
    const geo = this.computeGeometry();
    const world: [number, number] = [(pos[0] - geo.ox) / geo.scale, (pos[1] - geo.oy) / geo.scale];
    this.canvas?.setPointerCapture?.(e.pointerId);

    if (e.button === 1 || state.tool === 'pan') {
      this.gesture = { mode: 'pan', startPx: pos, startDx: this.panDxPx, startDy: this.panDyPx };
      this.schedulePaint();
      return;
    }

    if (state.tool === 'select') {
      const hit = this.hitTest(state.model.items, world[0], world[1]);
      if (hit) {
        let nextIds: string[];
        if (e.shiftKey) {
          nextIds = state.selectedIds.includes(hit.id)
            ? state.selectedIds.filter((id) => id !== hit.id)
            : [...state.selectedIds, hit.id];
        } else {
          nextIds = state.selectedIds.includes(hit.id) ? state.selectedIds : [hit.id];
        }
        this.callbacks.onSelect(nextIds);
        const originals = state.model.items
          .filter((it) => nextIds.includes(it.id))
          .map((it) => ({ id: it.id, xMm: it.xMm, yMm: it.yMm }));
        this.gesture = {
          mode: 'drag',
          anchorWorld: world,
          startPx: pos,
          originals,
        };
      } else {
        if (!e.shiftKey) this.callbacks.onSelect([]);
        this.gesture = null;
      }
      this.schedulePaint();
      return;
    }

    const snapped = this.snapMm(world, state.gridStepMm);
    if (state.tool === 'line' || state.tool === 'measure') {
      if (!this.lineStartMm) {
        this.lineStartMm = snapped;
        this.pointerSnappedMm = snapped;
        this.measurement = null;
        this.callbacks.onHint('Select end point');
      } else if (this.lineStartMm[0] !== snapped[0] || this.lineStartMm[1] !== snapped[1]) {
        if (state.tool === 'measure') {
          this.measurement = [this.lineStartMm, snapped];
        } else {
          this.callbacks.onAddLine(this.routePoints(this.lineStartMm, snapped, state.kind === 'pcb'));
        }
        this.lineStartMm = null;
        this.callbacks.onHint('');
      }
    } else {
      this.callbacks.onPlaceAt(state.tool, { x: snapped[0], y: snapped[1] });
    }
    this.schedulePaint();
  }

  private handlePointerMove(e: PointerEvent): void {
    const state = this.callbacks.getState();
    if (!e.isPrimary) return;
    const pos = this.localCoords(e);
    const geo = this.computeGeometry();

    if (this.gesture?.mode === 'pan') {
      this.panDxPx = this.gesture.startDx + pos[0] - this.gesture.startPx[0];
      this.panDyPx = this.gesture.startDy + pos[1] - this.gesture.startPx[1];
      this.schedulePaint();
    }

    const world: [number, number] = [(pos[0] - geo.ox) / geo.scale, (pos[1] - geo.oy) / geo.scale];
    this.callbacks.onCoordinates({ x: Number(world[0].toFixed(2)), y: Number(world[1].toFixed(2)) });
    this.pointerSnappedMm = this.snapMm(world, state.gridStepMm);

    if (
      this.gesture?.mode === 'drag' &&
      Math.hypot(pos[0] - this.gesture.startPx[0], pos[1] - this.gesture.startPx[1]) > 3
    ) {
      const dx = world[0] - this.gesture.anchorWorld[0];
      const dy = world[1] - this.gesture.anchorWorld[1];
      const preview = new Map<string, { xMm: number; yMm: number }>();
      for (const orig of this.gesture.originals) {
        const [sx, sy] = this.snapMm([orig.xMm + dx, orig.yMm + dy], state.gridStepMm);
        preview.set(orig.id, { xMm: sx, yMm: sy });
      }
      this.dragPreview = preview;
      this.schedulePaint();
    }

    if (this.lineStartMm) {
      this.schedulePaint();
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (!e.isPrimary) return;
    if (this.gesture?.mode === 'drag' && this.dragPreview) {
      const deltas = [...this.dragPreview.entries()].map(([id, pos]) => ({
        id,
        xMm: pos.xMm,
        yMm: pos.yMm,
      }));
      if (deltas.length > 0) {
        this.callbacks.onMoveItems(deltas);
      }
    }
    this.dragPreview = null;
    this.gesture = null;
    this.schedulePaint();
  }

  // ==========================================================================
  // Canvas2D Rendering
  // ==========================================================================

  private isObjectVisible(appearance: AppearanceState, id: string): boolean {
    const obj = appearance.objects.find((o) => o.id === id);
    return obj ? obj.visible : true;
  }

  private getObjectOpacity(appearance: AppearanceState, id: string): number {
    const obj = appearance.objects.find((o) => o.id === id);
    return obj?.opacity !== undefined ? Math.max(0, Math.min(1, obj.opacity / 100)) : 1;
  }

  private getLayerOpacity(appearance: AppearanceState, layerId: string): number {
    if (!appearance.supportsLayers) return 1;
    const layer = appearance.layers.find((l) => l.id === layerId);
    if (layer && !layer.visible) return 0;
    if (!appearance.activeLayerId || appearance.activeLayerId === layerId) return 1;
    if (appearance.inactiveLayerMode === 'hide') return 0;
    if (appearance.inactiveLayerMode === 'dim') return 0.28;
    return 1;
  }

  draw(): void {
    const c = this.ctx;
    const canvas = this.canvas;
    if (!c || !canvas) return;
    const state = this.callbacks.getState();
    const geo = this.computeGeometry();
    const { width: w, height: h, scale, ox, oy } = geo;
    if (w <= 0 || h <= 0) return;

    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = '#10161b';
    c.fillRect(0, 0, w, h);

    // Multi-level grid
    const showGrid = state.gridVisible && this.isObjectVisible(state.appearance, 'grid');
    if (showGrid) {
      let interval = Math.max(0.05, state.gridStepMm) * scale;
      while (interval < 10) interval *= 2;
      for (let level = 0; level < 2; level++) {
        const gap = interval * (level ? 5 : 1);
        c.fillStyle = level ? '#38464c' : '#29353c';
        const startX = ((ox % gap) + gap) % gap;
        const startY = ((oy % gap) + gap) % gap;
        for (let x = startX; x < w; x += gap) {
          for (let y = startY; y < h; y += gap) {
            c.fillRect(Math.round(x), Math.round(y), level ? 1.5 : 1, level ? 1.5 : 1);
          }
        }
      }
    }

    c.save();
    c.translate(ox, oy);
    c.scale(scale, scale);
    c.lineJoin = 'round';
    c.lineCap = 'round';

    const { model, appearance, kind, highlightedNetName } = state;

    // Board outline & substrate
    if (kind === 'pcb' && model.boardOutlineMm && model.boardOutlineMm.length >= 3) {
      c.beginPath();
      c.moveTo(model.boardOutlineMm[0][0], model.boardOutlineMm[0][1]);
      for (let i = 1; i < model.boardOutlineMm.length; i++) {
        c.lineTo(model.boardOutlineMm[i][0], model.boardOutlineMm[i][1]);
      }
      c.closePath();
      c.fillStyle = '#19362f';
      c.fill();

      const edgeAlpha = this.getLayerOpacity(appearance, 'Edge.Cuts');
      if (edgeAlpha > 0) {
        c.save();
        c.globalAlpha = edgeAlpha;
        c.strokeStyle = '#dac485';
        c.lineWidth = Math.max(0.18, 1.5 / scale);
        c.stroke();
        c.restore();
      }
    }

    // Zones
    if (this.isObjectVisible(appearance, 'zones')) {
      for (const z of model.zones) {
        const alpha = this.getLayerOpacity(appearance, z.layer);
        if (alpha <= 0 || z.pointsMm.length < 3) continue;
        c.save();
        c.globalAlpha = alpha * 0.25;
        c.fillStyle = z.layer === 'B.Cu' ? '#729fc8' : '#e17e73';
        c.beginPath();
        c.moveTo(z.pointsMm[0][0], z.pointsMm[0][1]);
        for (let i = 1; i < z.pointsMm.length; i++) c.lineTo(z.pointsMm[i][0], z.pointsMm[i][1]);
        c.closePath();
        c.fill();
        c.restore();
      }
    }

    // Rects
    for (const r of model.rects) {
      const alpha = r.layer ? this.getLayerOpacity(appearance, r.layer) : 1;
      if (alpha <= 0) continue;
      if (r.layer === 'F.SilkS' && !this.isObjectVisible(appearance, 'silkscreen')) continue;
      c.save();
      c.globalAlpha = alpha;
      if (r.layer === 'F.CrtYd') c.setLineDash([0.4, 0.4]);
      if (r.fill) {
        c.fillStyle = '#32352c';
        c.fillRect(r.xMm, r.yMm, r.widthMm, r.heightMm);
      }
      c.strokeStyle =
        r.layer === 'F.CrtYd' ? '#b3a0c4' : r.layer === 'F.SilkS' ? '#c9d9bf' : '#e3c78a';
      c.lineWidth = Math.max(r.widthStrokeMm, 1 / scale);
      c.strokeRect(r.xMm, r.yMm, r.widthMm, r.heightMm);
      c.restore();
    }

    // Lines / Wires / Tracks
    for (const ln of model.lines) {
      if (ln.kind === 'track' && !this.isObjectVisible(appearance, 'tracks')) continue;
      if (ln.layer === 'F.SilkS' && !this.isObjectVisible(appearance, 'silkscreen')) continue;
      const alpha = ln.layer ? this.getLayerOpacity(appearance, ln.layer) : 1;
      if (alpha <= 0 || ln.pointsMm.length < 2) continue;

      const isNetHit = Boolean(highlightedNetName && ln.netName === highlightedNetName);
      c.save();
      c.globalAlpha = highlightedNetName && !isNetHit ? alpha * 0.35 : alpha;
      if (ln.dashed) c.setLineDash([0.4, 0.4]);
      c.strokeStyle = this.lineColor(ln, appearance, isNetHit);
      c.lineWidth = Math.max(ln.widthMm, 1.2 / scale);
      c.beginPath();
      c.moveTo(ln.pointsMm[0][0], ln.pointsMm[0][1]);
      for (let i = 1; i < ln.pointsMm.length; i++) {
        c.lineTo(ln.pointsMm[i][0], ln.pointsMm[i][1]);
      }
      c.stroke();
      c.restore();
    }

    // Circles
    for (const circ of model.circles) {
      const alpha = circ.layer ? this.getLayerOpacity(appearance, circ.layer) : 1;
      if (alpha <= 0) continue;
      c.save();
      c.globalAlpha = alpha;
      c.beginPath();
      c.arc(circ.xMm, circ.yMm, circ.radiusMm, 0, Math.PI * 2);
      if (circ.fill) {
        c.fillStyle = circ.fill;
        c.fill();
      }
      if (circ.stroke) {
        c.strokeStyle = circ.stroke;
        c.lineWidth = Math.max(circ.widthMm, 1 / scale);
        c.stroke();
      }
      c.restore();
    }

    // Labels
    for (const lbl of model.labels) {
      if (lbl.kind === 'hierarchical' && !this.isObjectVisible(appearance, 'directives')) continue;
      const alpha = lbl.layer ? this.getLayerOpacity(appearance, lbl.layer) : 1;
      if (alpha <= 0) continue;
      if (lbl.layer === 'F.SilkS' && !this.isObjectVisible(appearance, 'silkscreen')) continue;
      if (lbl.id === 'fp-ref' && !this.isObjectVisible(appearance, 'references')) continue;
      if (lbl.id === 'fp-val' && !this.isObjectVisible(appearance, 'values')) continue;

      const isNetHit = Boolean(highlightedNetName && lbl.text === highlightedNetName);
      c.save();
      c.globalAlpha = alpha;
      const fontSize = lbl.fontSizeMm ?? Math.max(1.0, 11 / scale);
      c.font = `${fontSize}px "IBM Plex Mono", monospace`;
      c.fillStyle = isNetHit ? '#81e1bf' : lbl.layer === 'F.SilkS' ? '#d0dabe' : '#b8d9e3';
      c.textAlign = 'left';
      c.textBaseline = 'middle';
      c.fillText(lbl.text, lbl.xMm, lbl.yMm);
      c.restore();
    }

    // Items
    const padOpacity = this.getObjectOpacity(appearance, 'pads');
    for (const rawItem of model.items) {
      if (rawItem.shape === 'via' && !this.isObjectVisible(appearance, 'vias')) continue;
      if (rawItem.shape === 'pad' && !this.isObjectVisible(appearance, 'pads')) continue;
      if (rawItem.shape === 'pin' && rawItem.value.startsWith('~') && !this.isObjectVisible(appearance, 'hiddenPins')) continue;

      const preview = this.dragPreview?.get(rawItem.id);
      const item = preview ? { ...rawItem, xMm: preview.xMm, yMm: preview.yMm } : rawItem;
      const layerAlpha = item.layer ? this.getLayerOpacity(appearance, item.layer) : 1;
      if (layerAlpha <= 0) continue;

      const isSelected = state.selectedIds.includes(item.id);
      const isCrossProbed = state.crossProbedIds.includes(item.id);
      const isNetHit = Boolean(highlightedNetName && item.netName === highlightedNetName);

      c.save();
      c.globalAlpha =
        item.shape === 'pad' ? layerAlpha * padOpacity : layerAlpha;
      c.translate(item.xMm, item.yMm);
      c.rotate((-item.angle * Math.PI) / 180);

      this.drawItem(c, item, kind, scale, appearance);

      if (isSelected || isCrossProbed || isNetHit) {
        this.drawSelectionBox(c, item, scale, isSelected ? '#82e3ba' : '#f0c674');
      }
      c.restore();
    }

    // ERC/DRC Markers
    for (const marker of state.markers) {
      if (marker.kind === 'erc') {
        if (marker.severity === 'error' && !this.isObjectVisible(appearance, 'ercErrors')) continue;
        if (marker.severity === 'warning' && !this.isObjectVisible(appearance, 'ercWarnings')) continue;
        if (marker.severity === 'exclusion' && !this.isObjectVisible(appearance, 'ercExclusions')) continue;
      }
      const r = Math.max(0.45, 5 / scale);
      c.save();
      c.fillStyle =
        marker.severity === 'error'
          ? '#f16c6c'
          : marker.severity === 'warning'
            ? '#e7b879'
            : '#84919d';
      c.beginPath();
      c.moveTo(marker.xMm, marker.yMm - r);
      c.lineTo(marker.xMm + r, marker.yMm + r);
      c.lineTo(marker.xMm - r, marker.yMm + r);
      c.closePath();
      c.fill();
      c.restore();
    }

    // Active line/measure preview
    const pending = this.lineStartMm && this.pointerSnappedMm;
    if (pending || this.measurement) {
      const [a, b] = pending
        ? [this.lineStartMm!, this.pointerSnappedMm!]
        : this.measurement!;
      const measure = state.tool === 'measure' || (!pending && this.measurement !== null);
      const pts = measure ? [a, b] : this.routePoints(a, b, state.kind === 'pcb');
      c.save();
      c.strokeStyle = '#86e9ca';
      c.lineWidth = Math.max(0.14, 1.4 / scale);
      c.setLineDash([5 / scale, 3 / scale]);
      c.beginPath();
      c.moveTo(pts[0][0], pts[0][1]);
      for (let i = 1; i < pts.length; i++) c.lineTo(pts[i][0], pts[i][1]);
      c.stroke();
      c.setLineDash([]);
      for (const p of [a, b]) {
        c.beginPath();
        c.arc(p[0], p[1], Math.max(0.25, 3 / scale), 0, Math.PI * 2);
        c.stroke();
      }
      if (measure) {
        const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
        c.font = `${Math.max(0.9, 12 / scale)}px monospace`;
        c.textAlign = 'center';
        c.textBaseline = 'bottom';
        c.fillStyle = '#c2f5df';
        c.fillText(`${dist.toFixed(2)} mm`, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - 4 / scale);
      }
      c.restore();
    }

    c.restore();

    canvas.style.cursor =
      state.tool === 'pan'
        ? this.gesture
          ? 'grabbing'
          : 'grab'
        : state.tool === 'select'
          ? 'default'
          : 'crosshair';
  }

  private lineColor(ln: SceneLine, appearance: AppearanceState, highlighted: boolean): string {
    if (highlighted) return '#81e1bf';
    if (!ln.layer) return '#84cb9d';
    const layer = appearance.layers.find((l) => l.id === ln.layer);
    return layer?.color ?? (ln.layer === 'B.Cu' ? '#729fc8' : '#e17e73');
  }

  private drawItem(
    c: CanvasRenderingContext2D,
    item: SceneItem,
    kind: EditorKind,
    scale: number,
    appearance: AppearanceState,
  ): void {
    const w = item.widthMm;
    const h = item.heightMm;
    const showSilk = this.isObjectVisible(appearance, 'silkscreen');
    const showRefs = this.isObjectVisible(appearance, 'references');
    const showVals = this.isObjectVisible(appearance, 'values');
    const lineW = Math.max(0.12, 1.1 / scale);

    if (item.shape === 'via') {
      const r = Math.max(0.3, w / 2);
      c.fillStyle = '#273d36';
      c.beginPath();
      c.arc(0, 0, r + 0.1, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#d6bc7e';
      c.beginPath();
      c.arc(0, 0, r, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#10171a';
      c.beginPath();
      c.arc(0, 0, r * 0.48, 0, Math.PI * 2);
      c.fill();
      return;
    }

    if (item.shape === 'pad') {
      c.fillStyle = '#cbb17a';
      c.strokeStyle = '#ad965f';
      c.lineWidth = Math.max(0.05, 0.5 / scale);
      c.fillRect(-w / 2, -h / 2, w, h);
      c.strokeRect(-w / 2, -h / 2, w, h);
      if (item.drillMm && item.drillMm > 0) {
        c.fillStyle = '#10171a';
        c.beginPath();
        c.arc(0, 0, item.drillMm / 2, 0, Math.PI * 2);
        c.fill();
      }
      c.font = `${Math.min(w, h) * 0.6}px monospace`;
      c.fillStyle = '#2a2216';
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillText(item.ref, 0, 0);
      return;
    }

    if (item.shape === 'sheetBox') {
      c.fillStyle = '#1f282d';
      c.strokeStyle = '#76b2e5';
      c.lineWidth = lineW;
      c.fillRect(-w / 2, -h / 2, w, h);
      c.strokeRect(-w / 2, -h / 2, w, h);
      c.font = `${Math.max(0.9, 10 / scale)}px monospace`;
      c.fillStyle = '#b8d9e3';
      c.textAlign = 'left';
      c.textBaseline = 'bottom';
      c.fillText(item.ref, -w / 2, -h / 2 - 0.3);
      c.fillStyle = '#a1adb8';
      c.textBaseline = 'top';
      c.fillText(item.value, -w / 2, h / 2 + 0.3);
      return;
    }

    if (kind === 'pcb') {
      const b = item.boundsLocalMm;
      const minX = b ? b.minX : -w / 2;
      const minY = b ? b.minY : -h / 2;
      const maxX = b ? b.maxX : w / 2;
      const maxY = b ? b.maxY : h / 2;
      const bw = maxX - minX;
      const bh = maxY - minY;
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const isBack = item.layer === 'B.Cu';

      // Draw courtyard / silkscreen bounds
      c.fillStyle = isBack ? 'rgba(42, 62, 82, 0.45)' : 'rgba(38, 49, 46, 0.55)';
      c.strokeStyle = showSilk ? (isBack ? '#89b4d4' : '#c9d9bf') : '#6d7865';
      c.lineWidth = Math.max(0.08, 0.8 / scale);

      if (item.pads && item.pads.length > 0) {
        c.fillRect(minX, minY, bw, bh);
        if (showSilk) {
          c.save();
          c.setLineDash([0.35, 0.35]);
          c.strokeStyle = isBack ? '#87a8c9' : '#b3a0c4';
          c.strokeRect(minX, minY, bw, bh);
          c.restore();
        }
        if (this.isObjectVisible(appearance, 'pads')) {
          for (const pad of item.pads) {
            const isTht = pad.padType === 'thru_hole' || pad.padType === 'np_thru_hole';
            const padBack = !isTht && pad.layers.includes('B.Cu') && !pad.layers.includes('F.Cu');
            c.save();
            c.translate(pad.xMm, pad.yMm);
            c.rotate(((item.angle - pad.angle) * Math.PI) / 180);
            c.fillStyle = isTht ? '#d6bc7e' : padBack ? '#729fc8' : '#cbb17a';
            c.strokeStyle = padBack ? '#4e78a0' : '#9c834c';
            c.lineWidth = Math.max(0.04, 0.4 / scale);
            if (pad.shape === 'circle') {
              c.beginPath();
              c.arc(0, 0, Math.min(pad.widthMm, pad.heightMm) / 2, 0, Math.PI * 2);
              c.fill();
              c.stroke();
            } else {
              c.fillRect(-pad.widthMm / 2, -pad.heightMm / 2, pad.widthMm, pad.heightMm);
              c.strokeRect(-pad.widthMm / 2, -pad.heightMm / 2, pad.widthMm, pad.heightMm);
            }
            if (pad.drillMm > 0) {
              c.fillStyle = '#10171a';
              c.beginPath();
              c.arc(0, 0, pad.drillMm / 2, 0, Math.PI * 2);
              c.fill();
            }
            c.restore();
          }
        }
      } else {
        if (this.isObjectVisible(appearance, 'pads')) {
          c.fillStyle = isBack ? '#729fc8' : '#cbb17a';
          c.fillRect(-w / 2, -h / 2, w * 0.25, h);
          c.fillRect(w / 2 - w * 0.25, -h / 2, w * 0.25, h);
        }
        c.fillStyle = item.shape === 'cap' ? '#aa9268' : item.shape === 'led' ? '#9da977' : '#26312e';
        c.fillRect(-w * 0.35, -h * 0.42, w * 0.7, h * 0.84);
        if (showSilk) {
          c.strokeRect(-w * 0.35, -h * 0.42, w * 0.7, h * 0.84);
        }
      }

      if (showSilk && showRefs) {
        c.font = `${Math.max(0.65, 7 / scale)}px monospace`;
        c.fillStyle = isBack ? '#9cc2e3' : '#d0dabe';
        c.textAlign = 'center';
        c.textBaseline = 'bottom';
        c.fillText(item.ref, cx, minY - 0.25);
      }
      return;
    }

    // Schematic & Symbol Editor rendering
    if (item.shape === 'pin') {
      c.strokeStyle = '#84cb9d';
      c.lineWidth = lineW;
      c.beginPath();
      c.moveTo(-w / 2, 0);
      c.lineTo(w / 2, 0);
      c.stroke();
      c.beginPath();
      c.arc(w / 2, 0, Math.max(0.2, 2 / scale), 0, Math.PI * 2);
      c.stroke();
      c.font = `${Math.max(0.7, 7 / scale)}px monospace`;
      c.fillStyle = '#e3c78a';
      c.textAlign = 'center';
      c.textBaseline = 'bottom';
      c.fillText(item.ref, 0, -0.35);
      if (this.isObjectVisible(appearance, 'pinTypes') && item.electricalType) {
        c.fillStyle = '#81e1bf';
        c.textBaseline = 'top';
        c.fillText(item.electricalType, 0, 0.4);
      }
      return;
    }

    if (item.shape === 'power') {
      c.strokeStyle = '#84cb9d';
      c.lineWidth = lineW;
      c.beginPath();
      c.moveTo(0, 0);
      c.lineTo(0, -1.2);
      c.moveTo(-0.8, -1.2);
      c.lineTo(0.8, -1.2);
      c.stroke();
      c.font = `${Math.max(0.7, 8 / scale)}px monospace`;
      c.fillStyle = '#b8d9e3';
      c.textAlign = 'center';
      c.textBaseline = 'bottom';
      c.fillText(item.value, 0, -1.4);
      return;
    }

    c.fillStyle = '#2e302a';
    c.strokeStyle = '#e3c78a';
    c.lineWidth = lineW;
    c.fillRect(-w / 2, -h / 2, w, h);
    c.strokeRect(-w / 2, -h / 2, w, h);

    if (showRefs) {
      c.font = `${Math.max(0.8, 9 / scale)}px monospace`;
      c.fillStyle = '#b8d9e3';
      c.textAlign = 'center';
      c.textBaseline = 'bottom';
      c.fillText(item.ref, 0, -h / 2 - 0.35);
    }
    if (showVals) {
      c.font = `${Math.max(0.7, 8 / scale)}px monospace`;
      c.fillStyle = '#a7b9be';
      c.textAlign = 'center';
      c.textBaseline = 'top';
      c.fillText(item.value, 0, h / 2 + 0.35);
    }
  }

  private drawSelectionBox(
    c: CanvasRenderingContext2D,
    item: SceneItem,
    scale: number,
    color: string,
  ): void {
    const pad = Math.max(0.5, 4 / scale);
    const b = item.boundsLocalMm;
    const x = (b ? b.minX : -item.widthMm / 2) - pad;
    const y = (b ? b.minY : -item.heightMm / 2) - pad;
    const w = (b ? b.maxX - b.minX : item.widthMm) + pad * 2;
    const h = (b ? b.maxY - b.minY : item.heightMm) + pad * 2;
    c.save();
    c.setLineDash([Math.max(0.3, 3 / scale), Math.max(0.3, 3 / scale)]);
    c.strokeStyle = color;
    c.lineWidth = Math.max(0.1, 1 / scale);
    c.strokeRect(x, y, w, h);
    c.setLineDash([]);
    const handle = Math.max(0.25, 3 / scale);
    c.fillStyle = '#8be6bf';
    for (const hx of [x, x + w]) {
      for (const hy of [y, y + h]) {
        c.fillRect(hx - handle / 2, hy - handle / 2, handle, handle);
      }
    }
    c.restore();
  }
}
