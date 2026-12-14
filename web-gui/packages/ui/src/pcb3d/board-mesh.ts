import * as THREE from 'three';
import type {
  AppearanceState,
  Pcb3dFootprint,
  Pcb3dGraphic,
  Pcb3dPadSpec,
  Pcb3dSceneSnapshot,
} from '@kicad-web-gui/protocol';
import {
  computeBoardBoundsMm,
  footprintRotationYRad,
  padLocalRotationYRad,
  sideSurfaceY,
} from './coords';
import {
  buildFootprintModelsGroup,
  type ModelBytesResolver,
} from './model-geometry';

export interface FootprintSceneNode {
  footprint: Pcb3dFootprint;
  group: THREE.Group;
  sideFlipGroup: THREE.Group;
  modelPivots: Map<number, THREE.Group>;
  selectionBox: THREE.LineSegments | null;
}

export interface BuiltBoardScene {
  root: THREE.Group;
  boardMesh: THREE.Mesh;
  footprintNodes: Map<string, FootprintSceneNode>;
  pickables: THREE.Object3D[];
  dispose: () => void;
}

export function disposeThreeObjectTree(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();

  root.traverse((obj) => {
    const anyObj = obj as unknown as {
      geometry?: THREE.BufferGeometry;
      material?: THREE.Material | THREE.Material[];
    };
    if (anyObj.geometry) geometries.add(anyObj.geometry);
    if (anyObj.material) {
      if (Array.isArray(anyObj.material)) {
        for (const m of anyObj.material) materials.add(m);
      } else {
        materials.add(anyObj.material);
      }
    }
  });

  for (const g of geometries) g.dispose();
  for (const m of materials) m.dispose();
}

function getLayerVisibility(
  appearance: AppearanceState | null | undefined,
  layerId: string,
): { visible: boolean; opacity: number } {
  if (!appearance) return { visible: true, opacity: 1 };
  const found = appearance.layers.find((l) => l.id === layerId);
  const visible = found ? found.visible : true;
  if (!visible) return { visible: false, opacity: 0 };

  if (
    appearance.activeLayerId &&
    appearance.inactiveLayerMode &&
    appearance.inactiveLayerMode !== 'normal' &&
    layerId !== appearance.activeLayerId &&
    layerId !== 'Edge.Cuts'
  ) {
    if (appearance.inactiveLayerMode === 'hide') {
      return { visible: false, opacity: 0 };
    }
    return { visible: true, opacity: 0.28 };
  }
  return { visible: true, opacity: 1 };
}

function getObjectVisibility(
  appearance: AppearanceState | null | undefined,
  objectId: string,
): boolean {
  if (!appearance) return true;
  const found = appearance.objects.find((o) => o.id === objectId);
  return found ? found.visible : true;
}

function makeRoundedRectShape(w: number, h: number, radius: number): THREE.Shape {
  const hw = w / 2;
  const hh = h / 2;
  const r = Math.min(radius, hw, hh);
  const shape = new THREE.Shape();
  if (r <= 1e-4) {
    shape.moveTo(-hw, -hh);
    shape.lineTo(hw, -hh);
    shape.lineTo(hw, hh);
    shape.lineTo(-hw, hh);
    shape.closePath();
    return shape;
  }
  shape.moveTo(-hw + r, -hh);
  shape.lineTo(hw - r, -hh);
  shape.quadraticCurveTo(hw, -hh, hw, -hh + r);
  shape.lineTo(hw, hh - r);
  shape.quadraticCurveTo(hw, hh, hw - r, hh);
  shape.lineTo(-hw + r, hh);
  shape.quadraticCurveTo(-hw, hh, -hw, hh - r);
  shape.lineTo(-hw, -hh + r);
  shape.quadraticCurveTo(-hw, -hh, -hw + r, -hh);
  return shape;
}

function tessellateArcPoints2d(
  start: [number, number],
  mid: [number, number],
  end: [number, number],
  segments = 16,
): Array<[number, number]> {
  const [x1, y1] = start;
  const [x2, y2] = mid;
  const [x3, y3] = end;
  const d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(d) < 1e-6) {
    return [start, mid, end];
  }
  const ux =
    ((x1 * x1 + y1 * y1) * (y2 - y3) +
      (x2 * x2 + y2 * y2) * (y3 - y1) +
      (x3 * x3 + y3 * y3) * (y1 - y2)) /
    d;
  const uy =
    ((x1 * x1 + y1 * y1) * (x3 - x2) +
      (x2 * x2 + y2 * y2) * (x1 - x3) +
      (x3 * x3 + y3 * y3) * (x2 - x1)) /
    d;
  const r = Math.hypot(x1 - ux, y1 - uy);
  const a1 = Math.atan2(y1 - uy, x1 - ux);
  const a2 = Math.atan2(y2 - uy, x2 - ux);
  const a3 = Math.atan2(y3 - uy, x3 - ux);

  const norm = (ang: number) => ((ang % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  const ccwMid = norm(a2 - a1);
  const ccwEnd = norm(a3 - a1);
  let sweep = ccwEnd;
  if (ccwMid > ccwEnd) {
    sweep = ccwEnd - 2 * Math.PI;
  }

  const pts: Array<[number, number]> = [];
  for (let i = 0; i <= segments; i++) {
    const a = a1 + (sweep * i) / segments;
    pts.push([ux + r * Math.cos(a), uy + r * Math.sin(a)]);
  }
  return pts;
}

function buildGraphicLinePositions(g: Pcb3dGraphic, yHeight: number): number[] {
  const pos: number[] = [];
  const pushSeg = (ax: number, ay: number, bx: number, by: number) => {
    pos.push(ax, yHeight, ay, bx, yHeight, by);
  };

  if (g.kind === 'line' && g.pointsMm.length >= 2) {
    pushSeg(g.pointsMm[0][0], g.pointsMm[0][1], g.pointsMm[1][0], g.pointsMm[1][1]);
  } else if (g.kind === 'rect' && g.pointsMm.length >= 2) {
    const [x1, y1] = g.pointsMm[0];
    const [x2, y2] = g.pointsMm[1];
    pushSeg(x1, y1, x2, y1);
    pushSeg(x2, y1, x2, y2);
    pushSeg(x2, y2, x1, y2);
    pushSeg(x1, y2, x1, y1);
  } else if (g.kind === 'circle' && g.pointsMm.length >= 2) {
    const [cx, cy] = g.pointsMm[0];
    const [ex, ey] = g.pointsMm[1];
    const r = Math.hypot(ex - cx, ey - cy);
    const segs = 28;
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      pushSeg(
        cx + r * Math.cos(a0),
        cy + r * Math.sin(a0),
        cx + r * Math.cos(a1),
        cy + r * Math.sin(a1),
      );
    }
  } else if (g.kind === 'arc' && g.pointsMm.length >= 3) {
    const pts = tessellateArcPoints2d(g.pointsMm[0], g.pointsMm[1], g.pointsMm[2], 14);
    for (let i = 0; i + 1 < pts.length; i++) {
      pushSeg(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
    }
  } else if (g.kind === 'poly' && g.pointsMm.length >= 2) {
    for (let i = 0; i < g.pointsMm.length; i++) {
      const p0 = g.pointsMm[i];
      const p1 = g.pointsMm[(i + 1) % g.pointsMm.length];
      pushSeg(p0[0], p0[1], p1[0], p1[1]);
    }
  }

  return pos;
}

function layerColorHex(layer: string): number {
  if (layer === 'F.SilkS') return 0xd8e6cf;
  if (layer === 'B.SilkS') return 0x8fb5c9;
  if (layer === 'F.CrtYd' || layer === 'B.CrtYd') return 0xb3a0c4;
  if (layer === 'F.Fab' || layer === 'B.Fab') return 0x8792a2;
  if (layer === 'Edge.Cuts') return 0xe5c07b;
  if (layer === 'F.Cu') return 0xe17e73;
  if (layer === 'B.Cu') return 0x7cb6e8;
  return 0x9aa4b2;
}

function buildPadMesh(
  pad: Pcb3dPadSpec,
  fp: Pcb3dFootprint,
  boardThicknessMm: number,
  color: number,
  opacity: number,
  isSelected: boolean,
  isNetHighlighted: boolean,
): THREE.Object3D {
  const padGroup = new THREE.Group();
  padGroup.position.set(pad.xMm, 0, pad.yMm);
  padGroup.rotation.y = padLocalRotationYRad(pad.angleDeg, fp.angleDeg);

  const w = Math.max(0.1, pad.widthMm);
  const d = Math.max(0.1, pad.heightMm);
  const isTht = pad.padType === 'thru_hole' || pad.padType === 'np_thru_hole';
  const isNp = pad.padType === 'np_thru_hole';

  const copperMat = new THREE.MeshStandardMaterial({
    color: isSelected ? 0x81e1bf : isNetHighlighted ? 0xf0c674 : color,
    emissive: isSelected ? 0x164a38 : isNetHighlighted ? 0x4b380f : 0x000000,
    roughness: 0.25,
    metalness: 0.85,
    transparent: opacity < 1,
    opacity,
  });

  const makePadGeo = (thickness: number): THREE.BufferGeometry => {
    if (pad.shape === 'circle') {
      if (Math.abs(w - d) < 1e-3) {
        return new THREE.CylinderGeometry(w / 2, w / 2, thickness, 20);
      }
      const cyl = new THREE.CylinderGeometry(0.5, 0.5, thickness, 20);
      cyl.scale(w, 1, d);
      return cyl;
    }
    if (pad.shape === 'oval') {
      const r = Math.min(w, d) / 2;
      const shape = makeRoundedRectShape(w, d, r);
      const geo = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false });
      geo.rotateX(-Math.PI / 2);
      geo.translate(0, -thickness / 2, 0);
      return geo;
    }
    if (pad.shape === 'roundrect') {
      const ratio = pad.roundrectRatio ?? 0.25;
      const r = Math.min(w, d) * Math.min(0.5, Math.max(0, ratio));
      const shape = makeRoundedRectShape(w, d, r);
      const geo = new THREE.ExtrudeGeometry(shape, { depth: thickness, bevelEnabled: false });
      geo.rotateX(-Math.PI / 2);
      geo.translate(0, -thickness / 2, 0);
      return geo;
    }
    return new THREE.BoxGeometry(w, thickness, d);
  };

  if (isTht) {
    if (!isNp) {
      const topPad = new THREE.Mesh(makePadGeo(0.035), copperMat);
      topPad.position.y = boardThicknessMm / 2 + 0.02;
      topPad.userData = { kind: 'pad', footprintId: fp.id, padNumber: pad.number };
      padGroup.add(topPad);

      const botPad = new THREE.Mesh(makePadGeo(0.035), copperMat);
      botPad.position.y = -boardThicknessMm / 2 - 0.02;
      botPad.userData = { kind: 'pad', footprintId: fp.id, padNumber: pad.number };
      padGroup.add(botPad);
    }

    const drillR = Math.max(0.08, (pad.drillMm || 0.8) / 2);
    if (!isNp) {
      const barrelGeo = new THREE.CylinderGeometry(drillR + 0.06, drillR + 0.06, boardThicknessMm + 0.04, 16);
      const barrelMesh = new THREE.Mesh(barrelGeo, copperMat);
      barrelMesh.userData = { kind: 'pad', footprintId: fp.id, padNumber: pad.number };
      padGroup.add(barrelMesh);
    }
    const boreMat = new THREE.MeshBasicMaterial({ color: 0x0b0f14 });
    const boreGeo = new THREE.CylinderGeometry(drillR, drillR, boardThicknessMm + 0.08, 16);
    const boreMesh = new THREE.Mesh(boreGeo, boreMat);
    boreMesh.userData = { kind: 'pad', footprintId: fp.id, padNumber: pad.number };
    padGroup.add(boreMesh);
  } else {
    const onBottom = pad.layers.includes('B.Cu') || (!pad.layers.includes('F.Cu') && fp.layer === 'B.Cu');
    const side: 'F.Cu' | 'B.Cu' = onBottom ? 'B.Cu' : 'F.Cu';
    const mesh = new THREE.Mesh(makePadGeo(0.035), copperMat);
    mesh.position.y = sideSurfaceY(side, boardThicknessMm, 0.02);
    mesh.userData = { kind: 'pad', footprintId: fp.id, padNumber: pad.number };
    padGroup.add(mesh);
  }

  return padGroup;
}

function buildBoardGrid(
  scene: Pcb3dSceneSnapshot,
  boardThicknessMm: number,
): THREE.LineSegments {
  const bounds = computeBoardBoundsMm(scene);
  const pad = 10;
  const minX = Math.floor(bounds.minX - pad);
  const maxX = Math.ceil(bounds.maxX + pad);
  const minY = Math.floor(bounds.minY - pad);
  const maxY = Math.ceil(bounds.maxY + pad);

  let step = Math.max(0.25, scene.gridStepMm || 1);
  const span = Math.max(maxX - minX, maxY - minY);
  while (span / step > 140) {
    step *= 2;
  }

  const startX = Math.floor(minX / step) * step;
  const startY = Math.floor(minY / step) * step;
  const positions: number[] = [];
  const topY = boardThicknessMm / 2 + 0.005;
  const botY = -boardThicknessMm / 2 - 0.005;

  for (const yH of [topY, botY]) {
    for (let x = startX; x <= maxX + 1e-4; x += step) {
      positions.push(x, yH, startY, x, yH, maxY);
    }
    for (let y = startY; y <= maxY + 1e-4; y += step) {
      positions.push(startX, yH, y, maxX, yH, y);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const mat = new THREE.LineBasicMaterial({
    color: 0x3b4856,
    transparent: true,
    opacity: 0.32,
  });
  return new THREE.LineSegments(geo, mat);
}

/**
 * Build the complete Three.js scene tree for a `Pcb3dSceneSnapshot`, respecting
 * `AppearanceState` layers/objects visibility, selection/cross-probing/net
 * highlighting, and KiCad `B.Cu` Euler placement rules.
 */
export function buildBoardSceneObjects(
  scene: Pcb3dSceneSnapshot,
  options: {
    appearance?: AppearanceState | null;
    resolveModelBytes?: ModelBytesResolver;
    anchorCache?: Map<string, boolean>;
  } = {},
): BuiltBoardScene {
  const root = new THREE.Group();
  root.name = 'pcb3d-board-root';

  const t = Math.max(0.2, scene.boardThicknessMm || 1.6);
  const appearance = options.appearance;
  const selectedSet = new Set(scene.selectedIds);
  const crossProbedSet = new Set(scene.crossProbedIds);
  const footprintNodes = new Map<string, FootprintSceneNode>();
  const pickables: THREE.Object3D[] = [];

  // 1) FR4 Substrate + Soldermask
  const outline = scene.boardOutlineMm.length >= 3
    ? scene.boardOutlineMm
    : [
        [0, 0],
        [60, 0],
        [60, 40],
        [0, 40],
      ] as Array<[number, number]>;

  const boardShape = new THREE.Shape();
  boardShape.moveTo(outline[0][0], -outline[0][1]);
  for (let i = 1; i < outline.length; i++) {
    boardShape.lineTo(outline[i][0], -outline[i][1]);
  }
  boardShape.closePath();

  const boardGeo = new THREE.ExtrudeGeometry(boardShape, {
    depth: t,
    bevelEnabled: true,
    bevelThickness: 0.03,
    bevelSize: 0.03,
    bevelSegments: 1,
  });
  boardGeo.rotateX(-Math.PI / 2);
  boardGeo.translate(0, -t / 2, 0);

  const fMaskVis = getLayerVisibility(appearance, 'F.Mask').visible;
  const bMaskVis = getLayerVisibility(appearance, 'B.Mask').visible;
  const hasMask = fMaskVis || bMaskVis;
  const boardMat = new THREE.MeshStandardMaterial({
    color: hasMask ? 0x154434 : 0x736c45,
    roughness: hasMask ? 0.42 : 0.75,
    metalness: 0.06,
  });
  const boardMesh = new THREE.Mesh(boardGeo, boardMat);
  boardMesh.name = 'pcb-substrate';
  boardMesh.receiveShadow = true;
  root.add(boardMesh);

  // Edge.Cuts border line on top and bottom
  if (getLayerVisibility(appearance, 'Edge.Cuts').visible && outline.length >= 2) {
    const edgePos: number[] = [];
    for (let i = 0; i < outline.length; i++) {
      const p0 = outline[i];
      const p1 = outline[(i + 1) % outline.length];
      edgePos.push(p0[0], t / 2 + 0.008, p0[1], p1[0], t / 2 + 0.008, p1[1]);
      edgePos.push(p0[0], -t / 2 - 0.008, p0[1], p1[0], -t / 2 - 0.008, p1[1]);
    }
    const edgeGeo = new THREE.BufferGeometry();
    edgeGeo.setAttribute('position', new THREE.Float32BufferAttribute(edgePos, 3));
    const edgeLines = new THREE.LineSegments(
      edgeGeo,
      new THREE.LineBasicMaterial({ color: 0xd9b86c }),
    );
    root.add(edgeLines);
  }

  // 2) Grid
  if (scene.gridVisible && getObjectVisibility(appearance, 'grid')) {
    root.add(buildBoardGrid(scene, t));
  }

  // 3) Zones
  if (getObjectVisibility(appearance, 'zones')) {
    for (const z of scene.zones) {
      if (z.pointsMm.length < 3) continue;
      const lVis = getLayerVisibility(appearance, z.layer);
      if (!lVis.visible) continue;
      const zShape = new THREE.Shape();
      zShape.moveTo(z.pointsMm[0][0], -z.pointsMm[0][1]);
      for (let i = 1; i < z.pointsMm.length; i++) {
        zShape.lineTo(z.pointsMm[i][0], -z.pointsMm[i][1]);
      }
      zShape.closePath();
      const zGeo = new THREE.ShapeGeometry(zShape);
      zGeo.rotateX(-Math.PI / 2);
      const isNet = Boolean(scene.highlightedNetName && z.netName === scene.highlightedNetName);
      const zMat = new THREE.MeshStandardMaterial({
        color: isNet ? 0xf0c674 : z.layer === 'B.Cu' ? 0x2b627f : 0x3b7a57,
        roughness: 0.45,
        metalness: 0.55,
        transparent: true,
        opacity: Math.min(lVis.opacity, isNet ? 0.68 : 0.34),
        side: THREE.DoubleSide,
      });
      const zMesh = new THREE.Mesh(zGeo, zMat);
      zMesh.position.y = z.layer === 'B.Cu' ? -t / 2 - 0.008 : t / 2 + 0.008;
      root.add(zMesh);
    }
  }

  // 4) Tracks
  if (getObjectVisibility(appearance, 'tracks')) {
    for (const tr of scene.tracks) {
      const lVis = getLayerVisibility(appearance, tr.layer);
      if (!lVis.visible) continue;
      const [x1, y1] = tr.startMm;
      const [x2, y2] = tr.endMm;
      const len = Math.hypot(x2 - x1, y2 - y1);
      const w = Math.max(0.08, tr.widthMm);
      const isNet = Boolean(scene.highlightedNetName && tr.netName === scene.highlightedNetName);
      const baseColor = isNet ? 0xf0c674 : tr.layer === 'B.Cu' ? 0x4ca1d9 : 0xdf6e5d;
      const mat = new THREE.MeshStandardMaterial({
        color: baseColor,
        emissive: isNet ? 0x4d390e : 0x000000,
        roughness: 0.35,
        metalness: 0.65,
        transparent: lVis.opacity < 1,
        opacity: lVis.opacity,
      });
      const yPos =
        tr.layer === 'B.Cu'
          ? -t / 2 - 0.014
          : tr.layer === 'F.Cu'
            ? t / 2 + 0.014
            : 0;

      if (len > 1e-4) {
        const segGeo = new THREE.BoxGeometry(len, 0.024, w);
        const segMesh = new THREE.Mesh(segGeo, mat);
        segMesh.position.set((x1 + x2) / 2, yPos, (y1 + y2) / 2);
        segMesh.rotation.y = -Math.atan2(y2 - y1, x2 - x1);
        root.add(segMesh);
      }
      const capGeo = new THREE.CylinderGeometry(w / 2, w / 2, 0.024, 10);
      const c1 = new THREE.Mesh(capGeo, mat);
      c1.position.set(x1, yPos, y1);
      const c2 = new THREE.Mesh(capGeo, mat);
      c2.position.set(x2, yPos, y2);
      root.add(c1, c2);
    }
  }

  // 5) Vias
  if (getObjectVisibility(appearance, 'vias')) {
    const boreMat = new THREE.MeshBasicMaterial({ color: 0x0b0f14 });
    for (const via of scene.vias) {
      const isNet = Boolean(scene.highlightedNetName && via.netName === scene.highlightedNetName);
      const viaMat = new THREE.MeshStandardMaterial({
        color: isNet ? 0xf0c674 : 0xd5a858,
        emissive: isNet ? 0x4d390e : 0x000000,
        roughness: 0.25,
        metalness: 0.85,
      });
      const outerR = Math.max(0.15, via.sizeMm / 2);
      const drillR = Math.max(0.06, Math.min(outerR * 0.85, via.drillMm / 2));

      const ringGeo = new THREE.CylinderGeometry(outerR, outerR, 0.03, 16);
      const topRing = new THREE.Mesh(ringGeo, viaMat);
      topRing.position.set(via.xMm, t / 2 + 0.018, via.yMm);
      const botRing = new THREE.Mesh(ringGeo, viaMat);
      botRing.position.set(via.xMm, -t / 2 - 0.018, via.yMm);
      const barrelGeo = new THREE.CylinderGeometry(drillR + 0.04, drillR + 0.04, t + 0.03, 12);
      const barrel = new THREE.Mesh(barrelGeo, viaMat);
      barrel.position.set(via.xMm, 0, via.yMm);
      const boreGeo = new THREE.CylinderGeometry(drillR, drillR, t + 0.06, 12);
      const bore = new THREE.Mesh(boreGeo, boreMat);
      bore.position.set(via.xMm, 0, via.yMm);
      root.add(topRing, botRing, barrel, bore);
    }
  }

  // 6) Board Graphics
  const showSilk = getObjectVisibility(appearance, 'silkscreen');
  for (const bg of scene.boardGraphics) {
    if (bg.layer === 'Edge.Cuts') continue;
    if ((bg.layer === 'F.SilkS' || bg.layer === 'B.SilkS') && !showSilk) continue;
    const lVis = getLayerVisibility(appearance, bg.layer);
    if (!lVis.visible) continue;
    const yH = bg.layer.startsWith('B.') ? -t / 2 - 0.025 : t / 2 + 0.025;
    const pos = buildGraphicLinePositions(bg, yH);
    if (pos.length === 0) continue;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const mat = new THREE.LineBasicMaterial({
      color: layerColorHex(bg.layer),
      transparent: lVis.opacity < 1,
      opacity: lVis.opacity,
    });
    root.add(new THREE.LineSegments(geo, mat));
  }

  // 7) Footprints (exact KiCad Euler hierarchy)
  const padsVisible = getObjectVisibility(appearance, 'pads');
  for (const fp of scene.footprints) {
    const isSelected = selectedSet.has(fp.id);
    const isCrossProbed = crossProbedSet.has(fp.id);

    const fpGroup = new THREE.Group();
    fpGroup.name = `footprint:${fp.ref}:${fp.id}`;
    fpGroup.position.set(fp.xMm, 0, fp.yMm);
    // Do NOT apply rotation.x = Math.PI to footprintGroup; B.Cu pads/graphics are already mirrored!
    fpGroup.rotation.y = footprintRotationYRad(fp.angleDeg);
    fpGroup.userData = { kind: 'footprint', footprintId: fp.id, ref: fp.ref };

    // Pads placed directly in footprintGroup
    if (padsVisible) {
      for (const pad of fp.pads) {
        const isNet = Boolean(scene.highlightedNetName && pad.netName === scene.highlightedNetName);
        const padObj = buildPadMesh(
          pad,
          fp,
          t,
          0xd49b4b,
          1,
          isSelected,
          isNet,
        );
        fpGroup.add(padObj);
      }
    }

    // Footprint graphics (F.SilkS, B.SilkS, F.CrtYd, B.CrtYd, F.Fab, B.Fab) directly in footprintGroup
    const graphicsByLayer = new Map<string, number[]>();
    for (const g of fp.graphics) {
      if ((g.layer === 'F.SilkS' || g.layer === 'B.SilkS') && !showSilk) continue;
      const lVis = getLayerVisibility(appearance, g.layer);
      if (!lVis.visible) continue;
      const yH = g.layer.startsWith('B.')
        ? -t / 2 - (g.layer.endsWith('SilkS') ? 0.028 : 0.023)
        : t / 2 + (g.layer.endsWith('SilkS') ? 0.028 : 0.023);
      const pts = buildGraphicLinePositions(g, yH);
      if (pts.length === 0) continue;
      const existing = graphicsByLayer.get(g.layer);
      if (existing) existing.push(...pts);
      else graphicsByLayer.set(g.layer, pts);
    }
    for (const [layer, pts] of graphicsByLayer.entries()) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      const lVis = getLayerVisibility(appearance, layer);
      const mat = new THREE.LineBasicMaterial({
        color: isSelected ? 0x81e1bf : layerColorHex(layer),
        transparent: lVis.opacity < 1,
        opacity: lVis.opacity,
      });
      fpGroup.add(new THREE.LineSegments(geo, mat));
    }

    // 3D Models inside child sideFlipGroup (ONLY sideFlipGroup gets Rx(π) for B.Cu)
    const { sideFlipGroup, modelPivots } = buildFootprintModelsGroup(
      fp,
      t,
      scene.embeddedFiles,
      {
        resolveModelBytes: options.resolveModelBytes,
        anchorCache: options.anchorCache,
        highlightSelected: isSelected,
        highlightCrossProbed: isCrossProbed,
      },
    );
    fpGroup.add(sideFlipGroup);

    // Selection / Cross-probe bounding box
    let selectionBox: THREE.LineSegments | null = null;
    if (isSelected || isCrossProbed) {
      const b = fp.boundsLocalMm;
      const ySurf = fp.layer === 'B.Cu' ? -t / 2 - 0.04 : t / 2 + 0.04;
      const yTop = fp.layer === 'B.Cu' ? -t / 2 - 1.6 : t / 2 + 1.6;
      const boxPts = [
        // Bottom rect
        b.minX, ySurf, b.minY, b.maxX, ySurf, b.minY,
        b.maxX, ySurf, b.minY, b.maxX, ySurf, b.maxY,
        b.maxX, ySurf, b.maxY, b.minX, ySurf, b.maxY,
        b.minX, ySurf, b.maxY, b.minX, ySurf, b.minY,
        // Top rect
        b.minX, yTop, b.minY, b.maxX, yTop, b.minY,
        b.maxX, yTop, b.minY, b.maxX, yTop, b.maxY,
        b.maxX, yTop, b.maxY, b.minX, yTop, b.maxY,
        b.minX, yTop, b.maxY, b.minX, yTop, b.minY,
        // Verticals
        b.minX, ySurf, b.minY, b.minX, yTop, b.minY,
        b.maxX, ySurf, b.minY, b.maxX, yTop, b.minY,
        b.maxX, ySurf, b.maxY, b.maxX, yTop, b.maxY,
        b.minX, ySurf, b.maxY, b.minX, yTop, b.maxY,
      ];
      const boxGeo = new THREE.BufferGeometry();
      boxGeo.setAttribute('position', new THREE.Float32BufferAttribute(boxPts, 3));
      const boxMat = new THREE.LineBasicMaterial({
        color: isSelected ? 0x81e1bf : 0xf0c674,
      });
      selectionBox = new THREE.LineSegments(boxGeo, boxMat);
      fpGroup.add(selectionBox);
    }

    // Register pickable meshes
    fpGroup.traverse((child) => {
      if ((child as THREE.Mesh).isMesh) {
        pickables.push(child);
      }
    });

    root.add(fpGroup);
    footprintNodes.set(fp.id, {
      footprint: fp,
      group: fpGroup,
      sideFlipGroup,
      modelPivots,
      selectionBox,
    });
  }

  return {
    root,
    boardMesh,
    footprintNodes,
    pickables,
    dispose: () => disposeThreeObjectTree(root),
  };
}
