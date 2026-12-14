import * as THREE from 'three';
import type {
  Pcb3dFootprint,
  Pcb3dModelSpec,
  Pcb3dSceneSnapshot,
  Vec3,
} from '@kicad-web-gui/protocol';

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

export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function radToDeg(rad: number): number {
  return (rad * 180) / Math.PI;
}

/**
 * Map KiCad 2D board coordinates (mm, +X right, +Y down) and height (mm, +Y_3d up)
 * into Three.js right-handed world space.
 */
export function kicadToThreeWorld(xMm: number, yMm: number, heightMm = 0): THREE.Vector3 {
  return new THREE.Vector3(xMm, heightMm, yMm);
}

/**
 * Map a Three.js world position back onto KiCad 2D board coordinates (mm).
 */
export function threeWorldToKicad(pos: THREE.Vector3): { xMm: number; yMm: number } {
  return {
    xMm: roundMm(pos.x),
    yMm: roundMm(pos.z),
  };
}

/**
 * KiCad footprint-local (lx, ly) -> KiCad board-world (wx, wy).
 * Matches engine-wasm/src/pcb3d-ops.ts localToWorldMm 100%.
 */
export function localToWorldMm(
  fpXMm: number,
  fpYMm: number,
  angleDeg: number,
  localXMm: number,
  localYMm: number,
): [number, number] {
  const rad = degToRad(angleDeg);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  return [
    roundMm(fpXMm + localXMm * cos + localYMm * sin),
    roundMm(fpYMm - localXMm * sin + localYMm * cos),
  ];
}

/**
 * KiCad board-world (wx, wy) -> footprint-local (lx, ly).
 */
export function worldToLocalMm(
  fpXMm: number,
  fpYMm: number,
  angleDeg: number,
  worldXMm: number,
  worldYMm: number,
): [number, number] {
  const rad = degToRad(angleDeg);
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = worldXMm - fpXMm;
  const dy = worldYMm - fpYMm;
  return [
    roundMm(dx * cos - dy * sin),
    roundMm(dx * sin + dy * cos),
  ];
}

export function sideSurfaceY(
  layer: 'F.Cu' | 'B.Cu',
  boardThicknessMm: number,
  offsetMm = 0,
): number {
  const halfT = boardThicknessMm / 2;
  return layer === 'B.Cu' ? -halfT - offsetMm : halfT + offsetMm;
}

export function footprintRotationYRad(angleDeg: number): number {
  return degToRad(angleDeg);
}

export function padLocalRotationYRad(padAngleDeg: number, fpAngleDeg: number): number {
  return degToRad(padAngleDeg - fpAngleDeg);
}

/**
 * Convert KiCad 3D model spec (offset/rotate/scale in KiCad local 3D frame:
 * +X right, +Y up/away = -Y_2d, +Z outward normal) into Three.js local
 * position/euler/scale inside `sideFlipGroup`.
 */
export function kicadModelSpecToThreeTransform(spec: Pcb3dModelSpec): {
  position: THREE.Vector3;
  rotation: THREE.Euler;
  scale: THREE.Vector3;
} {
  const sx = Math.abs(spec.scale.x) > 1e-4 ? spec.scale.x : 1;
  const sy = Math.abs(spec.scale.y) > 1e-4 ? spec.scale.y : 1;
  const sz = Math.abs(spec.scale.z) > 1e-4 ? spec.scale.z : 1;
  return {
    position: new THREE.Vector3(
      spec.offsetMm.x || 0,
      spec.offsetMm.z || 0,
      spec.offsetMm.y === 0 ? 0 : -spec.offsetMm.y,
    ),
    // KiCad applies Rx(rx) -> Ry(ry) -> Rz(rz) in (X_k, Y_k=-Z, Z_k=+Y),
    // which equals Ry(+rz) * Rz(-ry) * Rx(+rx) = Three.js Euler(rx, rz, -ry, 'YZX').
    rotation: new THREE.Euler(
      degToRad(spec.rotateDeg.x),
      degToRad(spec.rotateDeg.z),
      spec.rotateDeg.y === 0 ? 0 : degToRad(-spec.rotateDeg.y),
      'YZX',
    ),
    scale: new THREE.Vector3(sx, sz, sy),
  };
}

/**
 * Apply KiCad footprint + sideFlipGroup + modelPivot hierarchy to project a
 * KiCad 3D model offset `(ox, oy, oz)` into Three.js world coordinates and
 * KiCad 2D `(xMm, yMm)`.
 *
 * Hierarchy:
 * - `footprintGroup`: position `(fp.xMm, 0, fp.yMm)`, rotation.y = `+fp.angleDeg * π/180`
 * - `sideFlipGroup`: position.y = `B.Cu ? -t/2 : +t/2`, rotation.x = `B.Cu ? π : 0`
 * - `modelPivot`: position `(offset.x, offset.z, -offset.y)`
 */
export function transformModelOffsetToWorld(
  fp: Pick<Pcb3dFootprint, 'xMm' | 'yMm' | 'angleDeg' | 'layer'>,
  offsetMm: Vec3,
  boardThicknessMm: number,
): { world3d: THREE.Vector3; xMm: number; yMm: number; heightMm: number } {
  const fpGroup = new THREE.Group();
  fpGroup.position.set(fp.xMm, 0, fp.yMm);
  fpGroup.rotation.y = footprintRotationYRad(fp.angleDeg);

  const sideFlipGroup = new THREE.Group();
  sideFlipGroup.position.y = sideSurfaceY(fp.layer, boardThicknessMm, 0);
  sideFlipGroup.rotation.x = fp.layer === 'B.Cu' ? Math.PI : 0;
  fpGroup.add(sideFlipGroup);

  const modelPivot = new THREE.Group();
  modelPivot.position.set(offsetMm.x, offsetMm.z, -offsetMm.y);
  sideFlipGroup.add(modelPivot);

  fpGroup.updateMatrixWorld(true);
  const world3d = new THREE.Vector3();
  modelPivot.getWorldPosition(world3d);

  return {
    world3d,
    xMm: roundMm(world3d.x),
    yMm: roundMm(world3d.z),
    heightMm: roundMm(world3d.y),
  };
}

/**
 * Intersect a 3D ray with a horizontal board plane at `Y_3d = planeY`.
 */
export function intersectRayWithHorizontalPlane(
  origin: THREE.Vector3,
  direction: THREE.Vector3,
  planeY: number,
): { xMm: number; yMm: number } | null {
  if (Math.abs(direction.y) < 1e-6) return null;
  const t = (planeY - origin.y) / direction.y;
  if (!Number.isFinite(t) || t < 0) return null;
  return {
    xMm: roundMm(origin.x + direction.x * t),
    yMm: roundMm(origin.z + direction.z * t),
  };
}

export function snapToGridMm(coordMm: number, stepMm: number): number {
  const step = Math.max(0.01, stepMm);
  return roundMm(Math.round(coordMm / step) * step);
}

export interface Pcb3dSnapTarget {
  xMm: number;
  yMm: number;
  itemId: string;
  padNumber?: string;
}

export interface Pcb3dSnapGuideLine {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  kind: 'pad-center' | 'pad-axis-x' | 'pad-axis-y';
}

export interface Pcb3dSnapDragResult {
  dxMm: number;
  dyMm: number;
  snappedTo: 'pad' | 'grid' | 'none';
  targetXMm: number | null;
  targetYMm: number | null;
  guideLines: Pcb3dSnapGuideLine[];
}

export function collectUnselectedPcb3dPadTargets(
  scene: Pcb3dSceneSnapshot,
  selectedIds: ReadonlyArray<string>,
): Pcb3dSnapTarget[] {
  const selectedSet = new Set(selectedIds);
  const targets: Pcb3dSnapTarget[] = [];
  for (const fp of scene.footprints) {
    if (selectedSet.has(fp.id)) continue;
    if (fp.pads.length > 0) {
      for (const pad of fp.pads) {
        const [wx, wy] = localToWorldMm(fp.xMm, fp.yMm, fp.angleDeg, pad.xMm, pad.yMm);
        targets.push({ xMm: wx, yMm: wy, itemId: fp.id, padNumber: pad.number });
      }
    } else {
      targets.push({ xMm: fp.xMm, yMm: fp.yMm, itemId: fp.id });
    }
  }
  for (const via of scene.vias) {
    if (selectedSet.has(via.id)) continue;
    targets.push({ xMm: via.xMm, yMm: via.yMm, itemId: via.id });
  }
  return targets;
}

/**
 * Snap a dragged footprint selection delta `(rawDxMm, rawDyMm)` using the
 * exact priority and guide-line rules of `engine-wasm/src/pcb3d-ops.ts`.
 */
export function snapPcb3dDragDelta(
  scene: Pcb3dSceneSnapshot,
  selectedIds: ReadonlyArray<string>,
  rawDxMm: number,
  rawDyMm: number,
  options: {
    snapToGrid: boolean;
    snapToPads: boolean;
    gridStepMm: number;
    padSnapThresholdMm?: number;
  },
): Pcb3dSnapDragResult {
  const selectedSet = new Set(selectedIds);
  const selectedFootprints = scene.footprints.filter((fp) => selectedSet.has(fp.id));
  if (selectedFootprints.length === 0) {
    return {
      dxMm: roundMm(rawDxMm),
      dyMm: roundMm(rawDyMm),
      snappedTo: 'none',
      targetXMm: null,
      targetYMm: null,
      guideLines: [],
    };
  }

  const step = Math.max(0.01, options.gridStepMm || 0.5);
  const threshold = options.padSnapThresholdMm ?? Math.min(0.6, Math.max(0.25, step));

  if (options.snapToPads) {
    const staticTargets = collectUnselectedPcb3dPadTargets(scene, selectedIds);
    if (staticTargets.length > 0) {
      const draggedPoints: Array<{ xMm: number; yMm: number }> = [];
      for (const fp of selectedFootprints) {
        draggedPoints.push({ xMm: fp.xMm + rawDxMm, yMm: fp.yMm + rawDyMm });
        for (const pad of fp.pads) {
          const [wx, wy] = localToWorldMm(fp.xMm, fp.yMm, fp.angleDeg, pad.xMm, pad.yMm);
          draggedPoints.push({ xMm: wx + rawDxMm, yMm: wy + rawDyMm });
        }
      }

      // Priority 1: 2D pad-center snap
      let bestDist = threshold;
      let bestCenter: { dp: { xMm: number; yMm: number }; tp: Pcb3dSnapTarget } | null = null;
      for (const dp of draggedPoints) {
        for (const tp of staticTargets) {
          const dist = Math.hypot(tp.xMm - dp.xMm, tp.yMm - dp.yMm);
          if (dist <= bestDist) {
            bestDist = dist;
            bestCenter = { dp, tp };
          }
        }
      }
      if (bestCenter) {
        const dxMm = roundMm(rawDxMm + (bestCenter.tp.xMm - bestCenter.dp.xMm));
        const dyMm = roundMm(rawDyMm + (bestCenter.tp.yMm - bestCenter.dp.yMm));
        return {
          dxMm,
          dyMm,
          snappedTo: 'pad',
          targetXMm: bestCenter.tp.xMm,
          targetYMm: bestCenter.tp.yMm,
          guideLines: [
            {
              x1Mm: bestCenter.tp.xMm - 1.5,
              y1Mm: bestCenter.tp.yMm,
              x2Mm: bestCenter.tp.xMm + 1.5,
              y2Mm: bestCenter.tp.yMm,
              kind: 'pad-center',
            },
            {
              x1Mm: bestCenter.tp.xMm,
              y1Mm: bestCenter.tp.yMm - 1.5,
              x2Mm: bestCenter.tp.xMm,
              y2Mm: bestCenter.tp.yMm + 1.5,
              kind: 'pad-center',
            },
          ],
        };
      }

      // Priority 2: independent X / Y pad-axis alignment
      let bestXDist = threshold;
      let bestXMatch: { dp: { xMm: number; yMm: number }; tp: Pcb3dSnapTarget } | null = null;
      let bestYDist = threshold;
      let bestYMatch: { dp: { xMm: number; yMm: number }; tp: Pcb3dSnapTarget } | null = null;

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
        const anchor = selectedFootprints[0];
        let dxMm = rawDxMm;
        let dyMm = rawDyMm;
        const guideLines: Pcb3dSnapGuideLine[] = [];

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
    const anchor = selectedFootprints[0];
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

export interface BoardBoundsMm {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  centerX: number;
  centerY: number;
  width: number;
  height: number;
}

export function computeBoardBoundsMm(scene: Pcb3dSceneSnapshot): BoardBoundsMm {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expand = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  for (const [x, y] of scene.boardOutlineMm) {
    expand(x, y);
  }
  for (const fp of scene.footprints) {
    expand(fp.xMm, fp.yMm);
  }

  if (!Number.isFinite(minX)) {
    return {
      minX: 0,
      minY: 0,
      maxX: 60,
      maxY: 40,
      centerX: 30,
      centerY: 20,
      width: 60,
      height: 40,
    };
  }

  const width = Math.max(5, maxX - minX);
  const height = Math.max(5, maxY - minY);
  return {
    minX,
    minY,
    maxX,
    maxY,
    centerX: (minX + maxX) / 2,
    centerY: (minY + maxY) / 2,
    width,
    height,
  };
}

export function computeSelectionCentroidMm(
  scene: Pcb3dSceneSnapshot,
  selectedIds: ReadonlyArray<string>,
): { xMm: number; yMm: number; dominantLayer: 'F.Cu' | 'B.Cu' } | null {
  const idSet = new Set(selectedIds);
  const fps = scene.footprints.filter((fp) => idSet.has(fp.id));
  if (fps.length === 0) return null;
  let sx = 0;
  let sy = 0;
  let bCuCount = 0;
  for (const fp of fps) {
    sx += fp.xMm;
    sy += fp.yMm;
    if (fp.layer === 'B.Cu') bCuCount++;
  }
  return {
    xMm: roundMm(sx / fps.length),
    yMm: roundMm(sy / fps.length),
    dominantLayer: bCuCount > fps.length / 2 ? 'B.Cu' : 'F.Cu',
  };
}
