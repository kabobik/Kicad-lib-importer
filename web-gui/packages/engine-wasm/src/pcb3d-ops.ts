import type {
  Pcb3dEmbeddedFile,
  Pcb3dFootprint,
  Pcb3dGraphic,
  Pcb3dModelSpec,
  Pcb3dPadSpec,
  Pcb3dSceneSnapshot,
  Pcb3dTrack,
  Pcb3dVia,
  Pcb3dZone,
  PcbAlignMode,
  PcbFootprintTransformOp,
  PcbModelTransformUpdate,
} from '@kicad-web-gui/protocol';
import type { SceneItem, SceneModel } from './mock-data';

export function roundMm(value: number, decimals = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

export function normalizeAngleDeg(angle: number): number {
  if (!Number.isFinite(angle)) return 0;
  const norm = ((angle % 360) + 360) % 360;
  const rounded = Math.round(norm * 10000) / 10000;
  return rounded === 360 || rounded === 0 ? 0 : rounded;
}

export function flipLayerName(layer: string): string {
  if (layer.startsWith('F.')) return 'B.' + layer.slice(2);
  if (layer.startsWith('B.')) return 'F.' + layer.slice(2);
  return layer;
}

export function localToWorldMm(
  fpXMm: number,
  fpYMm: number,
  angleDeg: number,
  localXMm: number,
  localYMm: number,
): [number, number] {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [
    roundMm(fpXMm + localXMm * cos + localYMm * sin),
    roundMm(fpYMm - localXMm * sin + localYMm * cos),
  ];
}

export function worldToLocalMm(
  fpXMm: number,
  fpYMm: number,
  angleDeg: number,
  worldXMm: number,
  worldYMm: number,
): [number, number] {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = worldXMm - fpXMm;
  const dy = worldYMm - fpYMm;
  return [
    roundMm(dx * cos - dy * sin),
    roundMm(dx * sin + dy * cos),
  ];
}

function expandBoundsFromGraphic(
  g: Pcb3dGraphic,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
): void {
  const expandPt = (x: number, y: number) => {
    if (x < bounds.minX) bounds.minX = x;
    if (y < bounds.minY) bounds.minY = y;
    if (x > bounds.maxX) bounds.maxX = x;
    if (y > bounds.maxY) bounds.maxY = y;
  };
  if (g.kind === 'circle' && g.pointsMm.length >= 2) {
    const [cx, cy] = g.pointsMm[0];
    const [ex, ey] = g.pointsMm[1];
    const r = Math.hypot(ex - cx, ey - cy);
    expandPt(cx - r, cy - r);
    expandPt(cx + r, cy + r);
    return;
  }
  for (const [x, y] of g.pointsMm) {
    expandPt(x, y);
  }
}

export function computeFootprintLocalBounds(
  pads: ReadonlyArray<{
    xMm: number;
    yMm: number;
    angle: number;
    widthMm: number;
    heightMm: number;
  }> = [],
  graphics: ReadonlyArray<Pcb3dGraphic> = [],
  fallbackWidthMm = 2,
  fallbackHeightMm = 2,
  fpAngleDeg = 0,
): { minX: number; minY: number; maxX: number; maxY: number } {
  const crtydGraphics = graphics.filter((g) => g.layer === 'F.CrtYd' || g.layer === 'B.CrtYd');
  if (crtydGraphics.length > 0) {
    const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const g of crtydGraphics) {
      expandBoundsFromGraphic(g, b);
    }
    if (Number.isFinite(b.minX)) {
      return {
        minX: roundMm(b.minX),
        minY: roundMm(b.minY),
        maxX: roundMm(b.maxX),
        maxY: roundMm(b.maxY),
      };
    }
  }

  const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  const expandPad = (
    px: number,
    py: number,
    pw: number,
    ph: number,
    pAngle: number,
  ) => {
    const rad = (pAngle * Math.PI) / 180;
    const hw = pw / 2;
    const hh = ph / 2;
    const extX = Math.abs(hw * Math.cos(rad)) + Math.abs(hh * Math.sin(rad));
    const extY = Math.abs(hw * Math.sin(rad)) + Math.abs(hh * Math.cos(rad));
    if (px - extX < b.minX) b.minX = px - extX;
    if (py - extY < b.minY) b.minY = py - extY;
    if (px + extX > b.maxX) b.maxX = px + extX;
    if (py + extY > b.maxY) b.maxY = py + extY;
  };

  for (const pad of pads) {
    expandPad(pad.xMm, pad.yMm, pad.widthMm, pad.heightMm, pad.angle - fpAngleDeg);
  }
  for (const g of graphics) {
    if (
      g.layer === 'F.Fab' ||
      g.layer === 'B.Fab' ||
      g.layer === 'F.SilkS' ||
      g.layer === 'B.SilkS'
    ) {
      expandBoundsFromGraphic(g, b);
    }
  }

  if (Number.isFinite(b.minX)) {
    return {
      minX: roundMm(b.minX),
      minY: roundMm(b.minY),
      maxX: roundMm(b.maxX),
      maxY: roundMm(b.maxY),
    };
  }

  const hw = Math.max(0.25, fallbackWidthMm / 2);
  const hh = Math.max(0.25, fallbackHeightMm / 2);
  return {
    minX: roundMm(-hw),
    minY: roundMm(-hh),
    maxX: roundMm(hw),
    maxY: roundMm(hh),
  };
}

export interface WorldAabb {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  centerX: number;
  centerY: number;
}

export function computeFootprintWorldAabb(item: SceneItem): WorldAabb {
  const local =
    item.boundsLocalMm ??
    computeFootprintLocalBounds(
      item.pads ?? [],
      item.footprintGraphics ?? [],
      item.widthMm,
      item.heightMm,
      item.angle,
    );
  const corners: Array<[number, number]> = [
    [local.minX, local.minY],
    [local.maxX, local.minY],
    [local.maxX, local.maxY],
    [local.minX, local.maxY],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [lx, ly] of corners) {
    const [wx, wy] = localToWorldMm(item.xMm, item.yMm, item.angle, lx, ly);
    if (wx < minX) minX = wx;
    if (wy < minY) minY = wy;
    if (wx > maxX) maxX = wx;
    if (wy > maxY) maxY = wy;
  }
  return {
    minX: roundMm(minX),
    minY: roundMm(minY),
    maxX: roundMm(maxX),
    maxY: roundMm(maxY),
    centerX: roundMm((minX + maxX) / 2),
    centerY: roundMm((minY + maxY) / 2),
  };
}

export function rotateFootprintItem(item: SceneItem, deltaAngleDeg: number): void {
  if (!Number.isFinite(deltaAngleDeg)) return;
  item.angle = normalizeAngleDeg(item.angle + deltaAngleDeg);
  if (item.pads) {
    for (const pad of item.pads) {
      pad.angle = normalizeAngleDeg(pad.angle + deltaAngleDeg);
    }
  }
}

export function setFootprintAngle(item: SceneItem, nextAngleDeg: number): void {
  if (!Number.isFinite(nextAngleDeg)) return;
  const normalizedTarget = normalizeAngleDeg(nextAngleDeg);
  const delta = normalizedTarget - item.angle;
  rotateFootprintItem(item, delta);
  item.angle = normalizedTarget;
}

export function flipFootprintItem(item: SceneItem): void {
  item.layer = item.layer === 'B.Cu' ? 'F.Cu' : 'B.Cu';
  item.angle = normalizeAngleDeg(180 - item.angle);

  if (item.pads) {
    for (const pad of item.pads) {
      pad.yMm = roundMm(-pad.yMm);
      pad.angle = normalizeAngleDeg(180 - pad.angle);
      pad.layers = pad.layers.map(flipLayerName);
    }
  }

  if (item.footprintGraphics) {
    for (const g of item.footprintGraphics) {
      g.layer = flipLayerName(g.layer);
      g.pointsMm = g.pointsMm.map(([x, y]) => [x, roundMm(-y)]);
    }
  }

  if (item.footprintTexts) {
    for (const t of item.footprintTexts) {
      t.layer = flipLayerName(t.layer);
      t.yMm = roundMm(-t.yMm);
      t.angle = normalizeAngleDeg(180 - t.angle);
      t.justifyMirror = !t.justifyMirror;
    }
  }

  item.boundsLocalMm = computeFootprintLocalBounds(
    item.pads ?? [],
    item.footprintGraphics ?? [],
    item.widthMm,
    item.heightMm,
    item.angle,
  );
  item.widthMm = Math.max(0.5, roundMm(item.boundsLocalMm.maxX - item.boundsLocalMm.minX));
  item.heightMm = Math.max(0.5, roundMm(item.boundsLocalMm.maxY - item.boundsLocalMm.minY));
}

export function applyFootprintTransformOp(
  item: SceneItem,
  op: PcbFootprintTransformOp,
): void {
  if (typeof op.xMm === 'number' && Number.isFinite(op.xMm)) {
    item.xMm = roundMm(op.xMm);
  }
  if (typeof op.yMm === 'number' && Number.isFinite(op.yMm)) {
    item.yMm = roundMm(op.yMm);
  }
  if (op.flipSide) {
    flipFootprintItem(item);
  }
  if (typeof op.angleDeg === 'number' && Number.isFinite(op.angleDeg)) {
    setFootprintAngle(item, op.angleDeg);
  } else if (typeof op.deltaAngleDeg === 'number' && Number.isFinite(op.deltaAngleDeg)) {
    rotateFootprintItem(item, op.deltaAngleDeg);
  }
}

export function computeAlignedMoves(
  items: ReadonlyArray<SceneItem>,
  ids: ReadonlyArray<string>,
  mode: PcbAlignMode,
): Array<{ id: string; xMm: number; yMm: number }> {
  const idSet = new Set(ids);
  const targets = items.filter((it) => idSet.has(it.id));
  if (targets.length < 2) return [];
  if ((mode === 'distribute-x' || mode === 'distribute-y') && targets.length < 3) {
    return [];
  }

  const entries = targets.map((item) => ({
    item,
    aabb: computeFootprintWorldAabb(item),
  }));

  if (mode === 'left') {
    const targetMinX = Math.min(...entries.map((e) => e.aabb.minX));
    return entries.map(({ item, aabb }) => ({
      id: item.id,
      xMm: roundMm(item.xMm + (targetMinX - aabb.minX)),
      yMm: item.yMm,
    }));
  }
  if (mode === 'right') {
    const targetMaxX = Math.max(...entries.map((e) => e.aabb.maxX));
    return entries.map(({ item, aabb }) => ({
      id: item.id,
      xMm: roundMm(item.xMm + (targetMaxX - aabb.maxX)),
      yMm: item.yMm,
    }));
  }
  if (mode === 'top') {
    const targetMinY = Math.min(...entries.map((e) => e.aabb.minY));
    return entries.map(({ item, aabb }) => ({
      id: item.id,
      xMm: item.xMm,
      yMm: roundMm(item.yMm + (targetMinY - aabb.minY)),
    }));
  }
  if (mode === 'bottom') {
    const targetMaxY = Math.max(...entries.map((e) => e.aabb.maxY));
    return entries.map(({ item, aabb }) => ({
      id: item.id,
      xMm: item.xMm,
      yMm: roundMm(item.yMm + (targetMaxY - aabb.maxY)),
    }));
  }
  if (mode === 'center-x') {
    const globalMinX = Math.min(...entries.map((e) => e.aabb.minX));
    const globalMaxX = Math.max(...entries.map((e) => e.aabb.maxX));
    const targetCenterX = (globalMinX + globalMaxX) / 2;
    return entries.map(({ item, aabb }) => ({
      id: item.id,
      xMm: roundMm(item.xMm + (targetCenterX - aabb.centerX)),
      yMm: item.yMm,
    }));
  }
  if (mode === 'center-y') {
    const globalMinY = Math.min(...entries.map((e) => e.aabb.minY));
    const globalMaxY = Math.max(...entries.map((e) => e.aabb.maxY));
    const targetCenterY = (globalMinY + globalMaxY) / 2;
    return entries.map(({ item, aabb }) => ({
      id: item.id,
      xMm: item.xMm,
      yMm: roundMm(item.yMm + (targetCenterY - aabb.centerY)),
    }));
  }
  if (mode === 'distribute-x') {
    const sorted = [...entries].sort((a, b) => a.aabb.centerX - b.aabb.centerX);
    const first = sorted[0].aabb.centerX;
    const last = sorted[sorted.length - 1].aabb.centerX;
    const step = (last - first) / (sorted.length - 1);
    return sorted.map(({ item, aabb }, idx) => {
      if (idx === 0 || idx === sorted.length - 1) {
        return { id: item.id, xMm: item.xMm, yMm: item.yMm };
      }
      const targetCenter = first + step * idx;
      return {
        id: item.id,
        xMm: roundMm(item.xMm + (targetCenter - aabb.centerX)),
        yMm: item.yMm,
      };
    });
  }
  // 'distribute-y'
  const sorted = [...entries].sort((a, b) => a.aabb.centerY - b.aabb.centerY);
  const first = sorted[0].aabb.centerY;
  const last = sorted[sorted.length - 1].aabb.centerY;
  const step = (last - first) / (sorted.length - 1);
  return sorted.map(({ item, aabb }, idx) => {
    if (idx === 0 || idx === sorted.length - 1) {
      return { id: item.id, xMm: item.xMm, yMm: item.yMm };
    }
    const targetCenter = first + step * idx;
    return {
      id: item.id,
      xMm: item.xMm,
      yMm: roundMm(item.yMm + (targetCenter - aabb.centerY)),
    };
  });
}

export function snapToGridMm(coordMm: number, stepMm: number): number {
  const step = Math.max(0.01, stepMm);
  return roundMm(Math.round(coordMm / step) * step);
}

export interface PadTargetPoint {
  xMm: number;
  yMm: number;
  itemId: string;
  padNumber?: string;
}

export function collectUnselectedPadTargets(
  items: ReadonlyArray<SceneItem>,
  selectedIds: ReadonlyArray<string>,
): PadTargetPoint[] {
  const selectedSet = new Set(selectedIds);
  const targets: PadTargetPoint[] = [];
  for (const it of items) {
    if (selectedSet.has(it.id)) continue;
    if (it.shape === 'via') {
      targets.push({ xMm: it.xMm, yMm: it.yMm, itemId: it.id });
      continue;
    }
    if (it.pads && it.pads.length > 0) {
      for (const pad of it.pads) {
        const [wx, wy] = localToWorldMm(it.xMm, it.yMm, it.angle, pad.xMm, pad.yMm);
        targets.push({ xMm: wx, yMm: wy, itemId: it.id, padNumber: pad.number });
      }
    } else {
      targets.push({ xMm: it.xMm, yMm: it.yMm, itemId: it.id });
    }
  }
  return targets;
}

export interface SnapGuideLine {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  kind: 'pad-center' | 'pad-axis-x' | 'pad-axis-y';
}

export interface SnapDragResult {
  dxMm: number;
  dyMm: number;
  snappedTo: 'pad' | 'grid' | 'none';
  targetXMm: number | null;
  targetYMm: number | null;
  guideLines: SnapGuideLine[];
}

export function snapDragDelta(
  items: ReadonlyArray<SceneItem>,
  selectedIds: ReadonlyArray<string>,
  rawDxMm: number,
  rawDyMm: number,
  options: {
    snapToGrid: boolean;
    snapToPads: boolean;
    gridStepMm: number;
    padSnapThresholdMm?: number;
  },
): SnapDragResult {
  const selectedSet = new Set(selectedIds);
  const selectedItems = items.filter((it) => selectedSet.has(it.id));
  if (selectedItems.length === 0) {
    return {
      dxMm: rawDxMm,
      dyMm: rawDyMm,
      snappedTo: 'none',
      targetXMm: null,
      targetYMm: null,
      guideLines: [],
    };
  }

  const step = Math.max(0.01, options.gridStepMm || 0.5);
  const threshold =
    options.padSnapThresholdMm ?? Math.min(0.6, Math.max(0.25, step));

  if (options.snapToPads) {
    const staticTargets = collectUnselectedPadTargets(items, selectedIds);
    if (staticTargets.length > 0) {
      const draggedPoints: Array<{ xMm: number; yMm: number }> = [];
      for (const fp of selectedItems) {
        draggedPoints.push({ xMm: fp.xMm + rawDxMm, yMm: fp.yMm + rawDyMm });
        if (fp.pads) {
          for (const pad of fp.pads) {
            const [wx, wy] = localToWorldMm(fp.xMm, fp.yMm, fp.angle, pad.xMm, pad.yMm);
            draggedPoints.push({ xMm: wx + rawDxMm, yMm: wy + rawDyMm });
          }
        }
      }

      // Priority 1: 2D pad-center snap
      let bestDist = threshold;
      let bestCenterMatch: { dp: { xMm: number; yMm: number }; tp: PadTargetPoint } | null = null;
      for (const dp of draggedPoints) {
        for (const tp of staticTargets) {
          const dist = Math.hypot(tp.xMm - dp.xMm, tp.yMm - dp.yMm);
          if (dist <= bestDist) {
            bestDist = dist;
            bestCenterMatch = { dp, tp };
          }
        }
      }
      if (bestCenterMatch) {
        const dxMm = roundMm(rawDxMm + (bestCenterMatch.tp.xMm - bestCenterMatch.dp.xMm));
        const dyMm = roundMm(rawDyMm + (bestCenterMatch.tp.yMm - bestCenterMatch.dp.yMm));
        return {
          dxMm,
          dyMm,
          snappedTo: 'pad',
          targetXMm: bestCenterMatch.tp.xMm,
          targetYMm: bestCenterMatch.tp.yMm,
          guideLines: [
            {
              x1Mm: bestCenterMatch.tp.xMm - 1.5,
              y1Mm: bestCenterMatch.tp.yMm,
              x2Mm: bestCenterMatch.tp.xMm + 1.5,
              y2Mm: bestCenterMatch.tp.yMm,
              kind: 'pad-center',
            },
            {
              x1Mm: bestCenterMatch.tp.xMm,
              y1Mm: bestCenterMatch.tp.yMm - 1.5,
              x2Mm: bestCenterMatch.tp.xMm,
              y2Mm: bestCenterMatch.tp.yMm + 1.5,
              kind: 'pad-center',
            },
          ],
        };
      }

      // Priority 2: independent X / Y pad-axis alignment
      let bestXDist = threshold;
      let bestXMatch: { dp: { xMm: number; yMm: number }; tp: PadTargetPoint } | null = null;
      let bestYDist = threshold;
      let bestYMatch: { dp: { xMm: number; yMm: number }; tp: PadTargetPoint } | null = null;

      for (const dp of draggedPoints) {
        for (const tp of staticTargets) {
          const dx = Math.abs(tp.xMm - dp.xMm);
          if (dx <= bestXDist) {
            bestXDist = dx;
            bestXMatch = { dp, tp };
          }
          const dy = Math.abs(tp.yMm - dp.yMm);
          if (dy <= bestYDist) {
            bestYDist = dy;
            bestYMatch = { dp, tp };
          }
        }
      }

      if (bestXMatch || bestYMatch) {
        const anchor = selectedItems[0];
        let dxMm = rawDxMm;
        let dyMm = rawDyMm;
        const guideLines: SnapGuideLine[] = [];

        if (bestXMatch) {
          dxMm = roundMm(rawDxMm + (bestXMatch.tp.xMm - bestXMatch.dp.xMm));
        } else if (options.snapToGrid) {
          dxMm = roundMm(snapToGridMm(anchor.xMm + rawDxMm, step) - anchor.xMm);
        }

        if (bestYMatch) {
          dyMm = roundMm(rawDyMm + (bestYMatch.tp.yMm - bestYMatch.dp.yMm));
        } else if (options.snapToGrid) {
          dyMm = roundMm(snapToGridMm(anchor.yMm + rawDyMm, step) - anchor.yMm);
        }

        const shiftX = dxMm - rawDxMm;
        const shiftY = dyMm - rawDyMm;
        if (bestXMatch) {
          guideLines.push({
            x1Mm: bestXMatch.tp.xMm,
            y1Mm: bestXMatch.dp.yMm + shiftY,
            x2Mm: bestXMatch.tp.xMm,
            y2Mm: bestXMatch.tp.yMm,
            kind: 'pad-axis-x',
          });
        }
        if (bestYMatch) {
          guideLines.push({
            x1Mm: bestYMatch.dp.xMm + shiftX,
            y1Mm: bestYMatch.tp.yMm,
            x2Mm: bestYMatch.tp.xMm,
            y2Mm: bestYMatch.tp.yMm,
            kind: 'pad-axis-y',
          });
        }

        return {
          dxMm,
          dyMm,
          snappedTo: 'pad',
          targetXMm: bestXMatch ? bestXMatch.tp.xMm : null,
          targetYMm: bestYMatch ? bestYMatch.tp.yMm : null,
          guideLines,
        };
      }
    }
  }

  if (options.snapToGrid) {
    const anchor = selectedItems[0];
    const snappedX = snapToGridMm(anchor.xMm + rawDxMm, step);
    const snappedY = snapToGridMm(anchor.yMm + rawDyMm, step);
    return {
      dxMm: roundMm(snappedX - anchor.xMm),
      dyMm: roundMm(snappedY - anchor.yMm),
      snappedTo: 'grid',
      targetXMm: snappedX,
      targetYMm: snappedY,
      guideLines: [],
    };
  }

  return {
    dxMm: roundMm(rawDxMm),
    dyMm: roundMm(rawDyMm),
    snappedTo: 'none',
    targetXMm: null,
    targetYMm: null,
    guideLines: [],
  };
}

export function applyModelTransformUpdate(
  item: SceneItem,
  update: PcbModelTransformUpdate,
): boolean {
  if (!item.models) item.models = [];
  let model = item.models.find((m) => m.index === update.modelIndex);
  if (!model && update.modelIndex === 0) {
    model = {
      index: 0,
      path: '',
      offsetMm: { x: 0, y: 0, z: 0 },
      scale: { x: 1, y: 1, z: 1 },
      rotateDeg: { x: 0, y: 0, z: 0 },
    };
    item.models.push(model);
  }
  if (!model) return false;

  if (update.offsetMm) {
    if (typeof update.offsetMm.x === 'number' && Number.isFinite(update.offsetMm.x)) {
      model.offsetMm.x = roundMm(update.offsetMm.x);
    }
    if (typeof update.offsetMm.y === 'number' && Number.isFinite(update.offsetMm.y)) {
      model.offsetMm.y = roundMm(update.offsetMm.y);
    }
    if (typeof update.offsetMm.z === 'number' && Number.isFinite(update.offsetMm.z)) {
      model.offsetMm.z = roundMm(update.offsetMm.z);
    }
  }
  if (update.rotateDeg) {
    if (typeof update.rotateDeg.x === 'number' && Number.isFinite(update.rotateDeg.x)) {
      model.rotateDeg.x = roundMm(update.rotateDeg.x, 2);
    }
    if (typeof update.rotateDeg.y === 'number' && Number.isFinite(update.rotateDeg.y)) {
      model.rotateDeg.y = roundMm(update.rotateDeg.y, 2);
    }
    if (typeof update.rotateDeg.z === 'number' && Number.isFinite(update.rotateDeg.z)) {
      model.rotateDeg.z = roundMm(update.rotateDeg.z, 2);
    }
  }
  if (update.scale) {
    if (typeof update.scale.x === 'number' && Number.isFinite(update.scale.x) && update.scale.x > 0) {
      model.scale.x = roundMm(update.scale.x);
    }
    if (typeof update.scale.y === 'number' && Number.isFinite(update.scale.y) && update.scale.y > 0) {
      model.scale.y = roundMm(update.scale.y);
    }
    if (typeof update.scale.z === 'number' && Number.isFinite(update.scale.z) && update.scale.z > 0) {
      model.scale.z = roundMm(update.scale.z);
    }
  }
  return true;
}

export function extractSchematicUuidFromPath(schematicPath?: string): string | null {
  if (!schematicPath) return null;
  const trimmed = schematicPath.replace(/\/+$/, '');
  if (!trimmed) return null;
  const idx = trimmed.lastIndexOf('/');
  const tail = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return tail || null;
}

function cloneGraphic(g: Pcb3dGraphic): Pcb3dGraphic {
  return {
    kind: g.kind,
    layer: g.layer,
    widthMm: g.widthMm,
    ...(g.fill !== undefined ? { fill: g.fill } : {}),
    pointsMm: g.pointsMm.map(([x, y]) => [x, y]),
  };
}

function cloneModelSpec(m: Pcb3dModelSpec): Pcb3dModelSpec {
  return {
    index: m.index,
    path: m.path,
    ...(m.hidden ? { hidden: true } : {}),
    offsetMm: { ...m.offsetMm },
    scale: { ...m.scale },
    rotateDeg: { ...m.rotateDeg },
  };
}

function computeFallbackOutline(model: SceneModel): Array<[number, number]> {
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
  for (const it of model.items) {
    if (it.shape === 'via') {
      expand(it.xMm, it.yMm, Math.max(1, it.widthMm));
    } else {
      const aabb = computeFootprintWorldAabb(it);
      expand(aabb.minX, aabb.minY, 2);
      expand(aabb.maxX, aabb.maxY, 2);
    }
  }
  for (const ln of model.lines) {
    for (const [x, y] of ln.pointsMm) expand(x, y, 2);
  }
  if (!Number.isFinite(minX)) {
    return [
      [0, 0],
      [60, 0],
      [60, 40],
      [0, 40],
      [0, 0],
    ];
  }
  return [
    [roundMm(minX), roundMm(minY)],
    [roundMm(maxX), roundMm(minY)],
    [roundMm(maxX), roundMm(maxY)],
    [roundMm(minX), roundMm(maxY)],
    [roundMm(minX), roundMm(minY)],
  ];
}

export function buildPcb3dSceneSnapshot(params: {
  documentPath: string;
  model: SceneModel;
  selectedIds: ReadonlyArray<string>;
  highlightedNetName: string | null;
  crossProbedIds: ReadonlyArray<string>;
  gridVisible: boolean;
  gridStepMm: number;
}): Pcb3dSceneSnapshot {
  const { model } = params;
  const hasExplicitOutline = Boolean(model.boardOutlineMm && model.boardOutlineMm.length >= 3);
  const boardOutlineMm = hasExplicitOutline
    ? model.boardOutlineMm!.map(([x, y]): [number, number] => [x, y])
    : computeFallbackOutline(model);

  const footprints: Pcb3dFootprint[] = [];
  const vias: Pcb3dVia[] = [];

  for (const it of model.items) {
    if (it.shape === 'via') {
      vias.push({
        id: it.id,
        xMm: it.xMm,
        yMm: it.yMm,
        sizeMm: it.widthMm,
        drillMm: it.drillMm ?? Math.max(0.2, it.widthMm * 0.5),
        layers: it.viaLayers ? [...it.viaLayers] : ['F.Cu', 'B.Cu'],
        ...(it.netName ? { netName: it.netName } : {}),
      });
      continue;
    }

    const pads: Pcb3dPadSpec[] = (it.pads ?? []).map((p) => ({
      number: p.number,
      padType: p.padType,
      shape: p.shape,
      xMm: p.xMm,
      yMm: p.yMm,
      angleDeg: p.angle,
      widthMm: p.widthMm,
      heightMm: p.heightMm,
      ...(p.roundrectRatio !== undefined ? { roundrectRatio: p.roundrectRatio } : {}),
      drillMm: p.drillMm,
      ...(p.drillHeightMm !== undefined ? { drillHeightMm: p.drillHeightMm } : {}),
      layers: [...p.layers],
      ...(p.netName ? { netName: p.netName } : {}),
    }));

    const graphics: Pcb3dGraphic[] = (it.footprintGraphics ?? []).map(cloneGraphic);
    const boundsLocalMm =
      it.boundsLocalMm
        ? { ...it.boundsLocalMm }
        : computeFootprintLocalBounds(it.pads ?? [], graphics, it.widthMm, it.heightMm, it.angle);
    const models: Pcb3dModelSpec[] = (it.models ?? []).map(cloneModelSpec);

    footprints.push({
      id: it.id,
      ref: it.ref,
      value: it.value,
      footprintLibId: it.footprint || it.libraryId || '',
      ...(it.schematicPath ? { schematicPath: it.schematicPath } : {}),
      xMm: it.xMm,
      yMm: it.yMm,
      angleDeg: it.angle,
      layer: it.layer === 'B.Cu' ? 'B.Cu' : 'F.Cu',
      ...(it.locked ? { locked: true } : {}),
      ...(it.dnp ? { dnp: true } : {}),
      ...(it.excludeFromBom ? { excludeFromBom: true } : {}),
      boundsLocalMm,
      pads,
      graphics,
      models,
    });
  }

  const tracks: Pcb3dTrack[] = [];
  const boardGraphics: Pcb3dGraphic[] = (model.boardGraphics ?? []).map(cloneGraphic);

  for (const ln of model.lines) {
    if (ln.kind === 'track' && ln.pointsMm.length >= 2) {
      for (let i = 0; i < ln.pointsMm.length - 1; i++) {
        tracks.push({
          id: ln.pointsMm.length === 2 ? ln.id : `${ln.id}:${i}`,
          startMm: [ln.pointsMm[i][0], ln.pointsMm[i][1]],
          endMm: [ln.pointsMm[i + 1][0], ln.pointsMm[i + 1][1]],
          widthMm: ln.widthMm,
          layer: ln.layer ?? 'F.Cu',
          ...(ln.netName ? { netName: ln.netName } : {}),
        });
      }
    } else if (ln.kind === 'graphic' && ln.pointsMm.length >= 2 && !model.boardGraphics) {
      for (let i = 0; i < ln.pointsMm.length - 1; i++) {
        boardGraphics.push({
          kind: 'line',
          layer: ln.layer ?? 'Dwgs.User',
          widthMm: ln.widthMm,
          pointsMm: [
            [ln.pointsMm[i][0], ln.pointsMm[i][1]],
            [ln.pointsMm[i + 1][0], ln.pointsMm[i + 1][1]],
          ],
        });
      }
    }
  }

  const zones: Pcb3dZone[] = model.zones.map((z) => ({
    id: z.id,
    layer: z.layer,
    netName: z.netName,
    pointsMm: z.pointsMm.map(([x, y]) => [x, y]),
  }));

  const embeddedFiles: Pcb3dEmbeddedFile[] = (model.embeddedFiles ?? []).map((ef) => ({
    name: ef.name,
    type: ef.type,
    dataRaw: ef.dataRaw,
  }));

  return {
    documentPath: params.documentPath,
    boardThicknessMm: model.meta.boardThicknessMm || 1.6,
    boardOutlineMm,
    hasExplicitOutline,
    footprints,
    tracks,
    vias,
    zones,
    boardGraphics,
    embeddedFiles,
    selectedIds: [...params.selectedIds],
    highlightedNetName: params.highlightedNetName,
    crossProbedIds: [...params.crossProbedIds],
    gridVisible: params.gridVisible,
    gridStepMm: params.gridStepMm,
  };
}
