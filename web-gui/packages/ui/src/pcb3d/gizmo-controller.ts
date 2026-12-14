import * as THREE from 'three';
import type {
  Pcb3dFootprint,
  Pcb3dModelSpec,
  PcbModelTransformUpdate,
  Vec3,
} from '@kicad-web-gui/protocol';
import {
  computeSelectionCentroidMm,
  kicadModelSpecToThreeTransform,
  radToDeg,
  roundMm,
  sideSurfaceY,
} from './coords';
import type { Pcb3dSnapGuideLine } from './coords';
import type { Pcb3dSceneSnapshot } from '@kicad-web-gui/protocol';

export type Pcb3dToolMode =
  | 'select-move'
  | 'rotate'
  | 'model-offset'
  | 'model-rotate'
  | 'model-scale';

export type GizmoAxis = 'x' | 'y' | 'z';

export interface GizmoHandleInfo {
  gizmoMode: Exclude<Pcb3dToolMode, 'select-move'>;
  axis: GizmoAxis;
  footprintId: string;
  modelIndex: number;
  worldOrigin: THREE.Vector3;
  worldAxisDir: THREE.Vector3;
}

export interface BuiltGizmoOverlay {
  group: THREE.Group;
  pickables: THREE.Object3D[];
  handles: Map<GizmoAxis, { object: THREE.Object3D; worldPos: THREE.Vector3; worldDir: THREE.Vector3 }>;
  originWorld: THREE.Vector3;
  axisDirsWorld: Record<GizmoAxis, THREE.Vector3>;
}

const AXIS_COLORS: Record<GizmoAxis, number> = {
  x: 0xe05b5b,
  y: 0x66c97a,
  z: 0x5c9ce6,
};

// Mapping from KiCad 3D local axis (x, y, z) to Three.js direction in sideFlipGroup:
// +X_k -> (+1, 0, 0), +Y_k -> (0, 0, -1), +Z_k -> (0, +1, 0)
const KICAD_AXIS_IN_SIDE_FLIP: Record<GizmoAxis, THREE.Vector3> = {
  x: new THREE.Vector3(1, 0, 0),
  y: new THREE.Vector3(0, 0, -1),
  z: new THREE.Vector3(0, 1, 0),
};

/**
 * Closest scalar parameter `s` along axis `(axisOrigin, axisDir)` to ray `(rayOrigin, rayDir)`.
 * Both `rayDir` and `axisDir` should be unit vectors.
 */
export function projectRayOntoAxis(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  axisOrigin: THREE.Vector3,
  axisDir: THREE.Vector3,
): number | null {
  const w = new THREE.Vector3().subVectors(rayOrigin, axisOrigin);
  const b = rayDir.dot(axisDir);
  const denom = 1 - b * b;
  if (denom < 1e-4) return null;
  const d = rayDir.dot(w);
  const e = axisDir.dot(w);
  return (e - b * d) / denom;
}

/**
 * Intersect ray `(rayOrigin, rayDir)` with plane `(planeOrigin, planeNormal)` and
 * return the hit vector relative to `planeOrigin`.
 */
export function intersectRayWithPlaneNormal(
  rayOrigin: THREE.Vector3,
  rayDir: THREE.Vector3,
  planeOrigin: THREE.Vector3,
  planeNormal: THREE.Vector3,
): THREE.Vector3 | null {
  const denom = rayDir.dot(planeNormal);
  if (Math.abs(denom) < 1e-5) return null;
  const diff = new THREE.Vector3().subVectors(planeOrigin, rayOrigin);
  const t = diff.dot(planeNormal) / denom;
  if (!Number.isFinite(t) || t < 0) return null;
  return new THREE.Vector3()
    .copy(rayOrigin)
    .addScaledVector(rayDir, t)
    .sub(planeOrigin);
}

/**
 * Signed angle (radians) from `vStart` to `vCurrent` around `axisNormal`.
 */
export function computeSignedAngleAroundAxisRad(
  vStart: THREE.Vector3,
  vCurrent: THREE.Vector3,
  axisNormal: THREE.Vector3,
): number {
  const a = vStart.clone().normalize();
  const b = vCurrent.clone().normalize();
  if (a.lengthSq() < 1e-6 || b.lengthSq() < 1e-6) return 0;
  const cross = new THREE.Vector3().crossVectors(a, b);
  const sin = cross.dot(axisNormal);
  const cos = THREE.MathUtils.clamp(a.dot(b), -1, 1);
  return Math.atan2(sin, cos);
}

/**
 * Compute snapped or continuous rotation delta in degrees on the XZ board plane
 * for the `rotate` tool ring gizmo (matching `rotation.y = +angleDeg * π/180`).
 */
export function computeBoardRotationDeltaDeg(
  centerMm: { xMm: number; yMm: number },
  startMm: { xMm: number; yMm: number },
  currentMm: { xMm: number; yMm: number },
  options: { freeAngle?: boolean; stepDeg?: number } = {},
): number {
  const a0 = Math.atan2(-(startMm.yMm - centerMm.yMm), startMm.xMm - centerMm.xMm);
  const a1 = Math.atan2(-(currentMm.yMm - centerMm.yMm), currentMm.xMm - centerMm.xMm);
  let delta = radToDeg(a1 - a0);
  while (delta > 180) delta -= 360;
  while (delta < -180) delta += 360;

  if (options.freeAngle) {
    return roundMm(delta, 1);
  }
  const step = options.stepDeg ?? 15;
  return roundMm(Math.round(delta / step) * step, 2);
}

export function getActiveModelForFootprint(
  fp: Pcb3dFootprint,
  preferredModelIndex?: number,
): Pcb3dModelSpec {
  if (typeof preferredModelIndex === 'number') {
    const exact = fp.models.find((m) => m.index === preferredModelIndex);
    if (exact) return exact;
  }
  const visible = fp.models.find((m) => !m.hidden);
  if (visible) return visible;
  if (fp.models[0]) return fp.models[0];
  return {
    index: 0,
    path: '',
    offsetMm: { x: 0, y: 0, z: 0 },
    scale: { x: 1, y: 1, z: 1 },
    rotateDeg: { x: 0, y: 0, z: 0 },
  };
}

/**
 * Compute world origin and KiCad X/Y/Z unit axis vectors for a footprint's active
 * 3D model origin inside `sideFlipGroup`.
 */
export function computeModelGizmoFrame(
  fp: Pcb3dFootprint,
  model: Pcb3dModelSpec,
  boardThicknessMm: number,
): {
  originWorld: THREE.Vector3;
  sideFlipQuat: THREE.Quaternion;
  axisDirsWorld: Record<GizmoAxis, THREE.Vector3>;
} {
  const fpGroup = new THREE.Group();
  fpGroup.position.set(fp.xMm, 0, fp.yMm);
  fpGroup.rotation.y = (fp.angleDeg * Math.PI) / 180;

  const sideFlipGroup = new THREE.Group();
  sideFlipGroup.position.y = sideSurfaceY(fp.layer, boardThicknessMm, 0);
  sideFlipGroup.rotation.x = fp.layer === 'B.Cu' ? Math.PI : 0;
  fpGroup.add(sideFlipGroup);

  const modelPivot = new THREE.Group();
  const tx = kicadModelSpecToThreeTransform(model);
  modelPivot.position.copy(tx.position);
  sideFlipGroup.add(modelPivot);

  fpGroup.updateMatrixWorld(true);
  const originWorld = new THREE.Vector3();
  modelPivot.getWorldPosition(originWorld);
  const sideFlipQuat = new THREE.Quaternion();
  sideFlipGroup.getWorldQuaternion(sideFlipQuat);

  return {
    originWorld,
    sideFlipQuat,
    axisDirsWorld: {
      x: KICAD_AXIS_IN_SIDE_FLIP.x.clone().applyQuaternion(sideFlipQuat).normalize(),
      y: KICAD_AXIS_IN_SIDE_FLIP.y.clone().applyQuaternion(sideFlipQuat).normalize(),
      z: KICAD_AXIS_IN_SIDE_FLIP.z.clone().applyQuaternion(sideFlipQuat).normalize(),
    },
  };
}

/**
 * Compute a `PcbModelTransformUpdate` from an axis drag delta (`deltaUnits`:
 * mm for `model-offset`, degrees for `model-rotate`, multiplier units for `model-scale`).
 */
export function computeModelTransformFromAxisDrag(
  mode: 'model-offset' | 'model-rotate' | 'model-scale',
  axis: GizmoAxis,
  footprintId: string,
  model: Pcb3dModelSpec,
  deltaUnits: number,
  options: { freeStep?: boolean } = {},
): PcbModelTransformUpdate {
  if (mode === 'model-offset') {
    const step = options.freeStep ? 0.01 : 0.1;
    const snapped = Math.round(deltaUnits / step) * step;
    const next: Vec3 = { ...model.offsetMm };
    next[axis] = roundMm(model.offsetMm[axis] + snapped, 3);
    return {
      footprintId,
      modelIndex: model.index,
      offsetMm: { [axis]: next[axis] },
    };
  }

  if (mode === 'model-rotate') {
    const step = options.freeStep ? 1 : 15;
    const snapped = Math.round(deltaUnits / step) * step;
    const nextVal = roundMm(model.rotateDeg[axis] + snapped, 2);
    return {
      footprintId,
      modelIndex: model.index,
      rotateDeg: { [axis]: nextVal },
    };
  }

  // 'model-scale'
  const step = options.freeStep ? 0.01 : 0.05;
  const snapped = Math.round(deltaUnits / step) * step;
  const nextScale = Math.max(0.05, roundMm(model.scale[axis] + snapped, 3));
  return {
    footprintId,
    modelIndex: model.index,
    scale: { [axis]: nextScale },
  };
}

/**
 * Build the active interactive Three.js gizmo overlay for the current tool mode
 * and selection. Returns `null` when in `select-move` or nothing is selected.
 */
export function buildGizmoOverlay(
  scene: Pcb3dSceneSnapshot,
  toolMode: Pcb3dToolMode,
  preferredModelIndex?: number,
): BuiltGizmoOverlay | null {
  if (toolMode === 'select-move' || scene.selectedIds.length === 0) {
    return null;
  }

  const group = new THREE.Group();
  group.name = `pcb3d-gizmo:${toolMode}`;
  const pickables: THREE.Object3D[] = [];
  const handles = new Map<
    GizmoAxis,
    { object: THREE.Object3D; worldPos: THREE.Vector3; worldDir: THREE.Vector3 }
  >();

  const t = Math.max(0.2, scene.boardThicknessMm || 1.6);

  if (toolMode === 'rotate') {
    const centroid = computeSelectionCentroidMm(scene, scene.selectedIds);
    if (!centroid) return null;
    const yPlane = sideSurfaceY(centroid.dominantLayer, t, 0.35);
    const originWorld = new THREE.Vector3(centroid.xMm, yPlane, centroid.yMm);

    const selectedSet = new Set(scene.selectedIds);
    const selectedFps = scene.footprints.filter((fp) => selectedSet.has(fp.id));
    let maxSpan = 3.5;
    for (const fp of selectedFps) {
      const dist = Math.hypot(fp.xMm - centroid.xMm, fp.yMm - centroid.yMm);
      const b = fp.boundsLocalMm;
      const fpR = Math.hypot(b.maxX - b.minX, b.maxY - b.minY) / 2;
      maxSpan = Math.max(maxSpan, dist + fpR + 1.2);
    }
    const radius = Math.min(18, Math.max(3.2, maxSpan));

    const ringGeo = new THREE.TorusGeometry(radius, 0.12, 10, 56);
    ringGeo.rotateX(Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: 0x81e1bf,
      depthTest: false,
      transparent: true,
      opacity: 0.92,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.position.copy(originWorld);
    ringMesh.renderOrder = 999;

    // Invisible wider pick torus so pointer clicks/drags on ring hit cleanly
    const pickGeo = new THREE.TorusGeometry(radius, 0.65, 8, 40);
    pickGeo.rotateX(Math.PI / 2);
    const pickMat = new THREE.MeshBasicMaterial({ visible: false });
    const pickMesh = new THREE.Mesh(pickGeo, pickMat);
    pickMesh.position.copy(originWorld);
    pickMesh.userData = {
      kind: 'gizmo',
      gizmoMode: 'rotate',
      axis: 'y',
    };

    // Handle knob at +X on ring
    const knobGeo = new THREE.SphereGeometry(0.45, 14, 12);
    const knobMat = new THREE.MeshBasicMaterial({
      color: 0x81e1bf,
      depthTest: false,
    });
    const knobMesh = new THREE.Mesh(knobGeo, knobMat);
    knobMesh.position.set(originWorld.x + radius, originWorld.y, originWorld.z);
    knobMesh.renderOrder = 1000;
    knobMesh.userData = {
      kind: 'gizmo',
      gizmoMode: 'rotate',
      axis: 'y',
    };

    group.add(ringMesh, pickMesh, knobMesh);
    pickables.push(pickMesh, knobMesh);
    handles.set('y', {
      object: knobMesh,
      worldPos: knobMesh.position.clone(),
      worldDir: new THREE.Vector3(0, 1, 0),
    });

    return {
      group,
      pickables,
      handles,
      originWorld,
      axisDirsWorld: {
        x: new THREE.Vector3(1, 0, 0),
        y: new THREE.Vector3(0, 1, 0),
        z: new THREE.Vector3(0, 0, 1),
      },
    };
  }

  // Model transform modes: 'model-offset' | 'model-rotate' | 'model-scale'
  const primaryId = scene.selectedIds[0];
  const fp = scene.footprints.find((f) => f.id === primaryId);
  if (!fp) return null;
  const model = getActiveModelForFootprint(fp, preferredModelIndex);
  const frame = computeModelGizmoFrame(fp, model, t);

  const axisLength = 5.2;
  const axes: GizmoAxis[] = ['x', 'y', 'z'];

  for (const axis of axes) {
    const dir = frame.axisDirsWorld[axis];
    const color = AXIS_COLORS[axis];
    const mat = new THREE.MeshBasicMaterial({
      color,
      depthTest: false,
      transparent: true,
      opacity: 0.95,
    });

    const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);

    if (toolMode === 'model-rotate') {
      const ringR = 3.6;
      const ringGeo = new THREE.TorusGeometry(ringR, 0.1, 8, 44);
      const ringQuat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir);
      const ring = new THREE.Mesh(ringGeo, mat);
      ring.position.copy(frame.originWorld);
      ring.quaternion.copy(ringQuat);
      ring.renderOrder = 999;

      const pickGeo = new THREE.TorusGeometry(ringR, 0.55, 8, 32);
      const pickMat = new THREE.MeshBasicMaterial({ visible: false });
      const pick = new THREE.Mesh(pickGeo, pickMat);
      pick.position.copy(frame.originWorld);
      pick.quaternion.copy(ringQuat);
      pick.userData = {
        kind: 'gizmo',
        gizmoMode: toolMode,
        axis,
        footprintId: fp.id,
        modelIndex: model.index,
      };

      // Handle marker on ring perimeter
      const perp = new THREE.Vector3(1, 0, 0);
      if (Math.abs(dir.dot(perp)) > 0.9) perp.set(0, 0, 1);
      perp.crossVectors(dir, perp).normalize().multiplyScalar(ringR);
      const markerPos = frame.originWorld.clone().add(perp);
      const marker = new THREE.Mesh(new THREE.SphereGeometry(0.36, 12, 10), mat);
      marker.position.copy(markerPos);
      marker.renderOrder = 1000;
      marker.userData = {
        kind: 'gizmo',
        gizmoMode: toolMode,
        axis,
        footprintId: fp.id,
        modelIndex: model.index,
      };

      group.add(ring, pick, marker);
      pickables.push(pick, marker);
      handles.set(axis, {
        object: marker,
        worldPos: markerPos,
        worldDir: dir.clone(),
      });
    } else {
      // 'model-offset' (cones) or 'model-scale' (cubes)
      const shaftGeo = new THREE.CylinderGeometry(0.08, 0.08, axisLength, 10);
      const shaft = new THREE.Mesh(shaftGeo, mat);
      shaft.position.copy(frame.originWorld).addScaledVector(dir, axisLength / 2);
      shaft.quaternion.copy(quat);
      shaft.renderOrder = 999;

      const tipGeo =
        toolMode === 'model-scale'
          ? new THREE.BoxGeometry(0.68, 0.68, 0.68)
          : new THREE.ConeGeometry(0.34, 0.95, 14);
      const tip = new THREE.Mesh(tipGeo, mat);
      const tipPos = frame.originWorld.clone().addScaledVector(dir, axisLength + 0.35);
      tip.position.copy(tipPos);
      tip.quaternion.copy(quat);
      tip.renderOrder = 1000;
      tip.userData = {
        kind: 'gizmo',
        gizmoMode: toolMode,
        axis,
        footprintId: fp.id,
        modelIndex: model.index,
      };

      const pickGeo = new THREE.CylinderGeometry(0.6, 0.6, axisLength + 1.1, 8);
      const pickMat = new THREE.MeshBasicMaterial({ visible: false });
      const pick = new THREE.Mesh(pickGeo, pickMat);
      pick.position.copy(frame.originWorld).addScaledVector(dir, (axisLength + 0.8) / 2);
      pick.quaternion.copy(quat);
      pick.userData = {
        kind: 'gizmo',
        gizmoMode: toolMode,
        axis,
        footprintId: fp.id,
        modelIndex: model.index,
      };

      group.add(shaft, tip, pick);
      pickables.push(pick, tip);
      handles.set(axis, {
        object: tip,
        worldPos: tipPos,
        worldDir: dir.clone(),
      });
    }
  }

  return {
    group,
    pickables,
    handles,
    originWorld: frame.originWorld,
    axisDirsWorld: frame.axisDirsWorld,
  };
}

/**
 * Build visual snap guide lines (pad-center crosshairs & X/Y axis alignment lines)
 * rendered during live 3D board-plane dragging.
 */
export function buildSnapGuidesGroup(
  guideLines: ReadonlyArray<Pcb3dSnapGuideLine>,
  yHeight: number,
): THREE.Group {
  const group = new THREE.Group();
  group.name = 'pcb3d-snap-guides';
  if (guideLines.length === 0) return group;

  const positions: number[] = [];
  for (const g of guideLines) {
    positions.push(g.x1Mm, yHeight, g.y1Mm, g.x2Mm, yHeight, g.y2Mm);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const mat = new THREE.LineBasicMaterial({
    color: 0x81e1bf,
    depthTest: false,
    transparent: true,
    opacity: 0.95,
  });
  const lines = new THREE.LineSegments(geo, mat);
  lines.renderOrder = 998;
  group.add(lines);
  return group;
}
