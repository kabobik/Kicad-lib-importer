import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import type {
  AppearanceState,
  Pcb3dFootprint,
  Pcb3dSceneSnapshot,
} from '@kicad-web-gui/protocol';
import { MockEngineAdapter } from '@kicad-web-gui/engine-wasm';
import {
  buildBoardSceneObjects,
  buildFootprintModelsGroup,
  buildGizmoOverlay,
  buildProceduralComponentGroup,
  buildSnapGuidesGroup,
  classifyProceduralPackage,
  computeBoardBoundsMm,
  computeBoardRotationDeltaDeg,
  computeModelGizmoFrame,
  computeModelTransformFromAxisDrag,
  computeSignedAngleAroundAxisRad,
  footprintRotationYRad,
  getActiveModelForFootprint,
  intersectRayWithHorizontalPlane,
  intersectRayWithPlaneNormal,
  kicadModelSpecToThreeTransform,
  localToWorldMm,
  padLocalRotationYRad,
  parseVrml2ToGroup,
  projectRayOntoAxis,
  resolvePlainVrmlSource,
  resolveProceduralAnchorMode,
  sideSurfaceY,
  snapPcb3dDragDelta,
  transformModelOffsetToWorld,
} from '../packages/ui/src/pcb3d';

const PANEL_POWER_DIR = '/home/anton/EDA Projects/Home/Electra/Panel/Panel-Power';
const hasPanelPowerFixture = fs.existsSync(path.join(PANEL_POWER_DIR, 'panel-bp.kicad_pcb'));

async function loadPanelPowerScene(): Promise<{
  scene: Pcb3dSceneSnapshot;
  appearance: AppearanceState;
  dispose: () => void;
}> {
  const files = new Map<string, Uint8Array>();
  for (const name of ['panel-bp.kicad_pcb', 'panel-bp.kicad_sch', 'panel-bp.kicad_pro']) {
    files.set(name, new Uint8Array(fs.readFileSync(path.join(PANEL_POWER_DIR, name))));
  }
  const adapter = new MockEngineAdapter({ kind: 'pcb' });
  await adapter.boot(files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');
  const scene = adapter.getPcb3dScene()!;
  const appearance = await adapter.getAppearance();
  return {
    scene,
    appearance,
    dispose: () => adapter.dispose(),
  };
}

describe('Milestone M2: Three.js PCB 3D Coordinates, Models & Gizmos', () => {
  it('matches KiCad B.Cu & F.Cu Euler hierarchy against Panel-Power UG1 pad 14 and model offset', async () => {
    const ug1Mock: Pcb3dFootprint = {
      id: 'ug1-id',
      ref: 'UG1',
      value: 'SCWN03A-05',
      footprintLibId: 'Ki-Modules:SCWN03',
      xMm: 117.98,
      yMm: 65.86,
      angleDeg: -90,
      layer: 'B.Cu',
      boundsLocalMm: { minX: -2.75, minY: -30.05, maxX: 18.05, maxY: 2.25 },
      pads: [
        {
          number: '14',
          padType: 'thru_hole',
          shape: 'circle',
          xMm: 15.24,
          yMm: -25.4,
          angleDeg: 270,
          widthMm: 1.6,
          heightMm: 1.6,
          drillMm: 0.9,
          layers: ['*.Cu', '*.Mask'],
          netName: '+5V',
        },
      ],
      graphics: [],
      models: [
        {
          index: 0,
          path: '${KICAD_3DMODEL_DIR}/Module/SCWN03.wrl',
          offsetMm: { x: 7.6, y: -14, z: 0 },
          scale: { x: 1, y: 1, z: 1 },
          rotateDeg: { x: 0, y: 0, z: 0 },
        },
      ],
    };

    // 1) Verify Three.js footprintGroup Ry(+angleDeg) places Pad 14 at (143.38, 81.10)
    const fpGroup = new THREE.Group();
    fpGroup.position.set(ug1Mock.xMm, 0, ug1Mock.yMm);
    fpGroup.rotation.y = footprintRotationYRad(ug1Mock.angleDeg);

    const pad14 = ug1Mock.pads[0];
    const padObj = new THREE.Object3D();
    padObj.position.set(pad14.xMm, -0.8, pad14.yMm);
    padObj.rotation.y = padLocalRotationYRad(pad14.angleDeg, ug1Mock.angleDeg);
    fpGroup.add(padObj);
    fpGroup.updateMatrixWorld(true);

    const padWorld = new THREE.Vector3();
    padObj.getWorldPosition(padWorld);
    expect(padWorld.x).toBeCloseTo(143.38, 2);
    expect(padWorld.z).toBeCloseTo(81.1, 2);
    expect(padWorld.y).toBeCloseTo(-0.8, 4);

    // Verify 2D localToWorldMm agrees 100%
    const [wx2d, wy2d] = localToWorldMm(
      ug1Mock.xMm,
      ug1Mock.yMm,
      ug1Mock.angleDeg,
      pad14.xMm,
      pad14.yMm,
    );
    expect(wx2d).toBeCloseTo(padWorld.x, 4);
    expect(wy2d).toBeCloseTo(padWorld.z, 4);

    // 2) Verify sideFlipGroup Rx(π) ONLY on child wrapping modelPivot places UG1 model at (131.98, 73.46)
    const modelProj = transformModelOffsetToWorld(ug1Mock, ug1Mock.models[0].offsetMm, 1.6);
    expect(modelProj.xMm).toBeCloseTo(131.98, 2);
    expect(modelProj.yMm).toBeCloseTo(73.46, 2);
    expect(modelProj.heightMm).toBeCloseTo(-0.8, 4);

    // Also verify procedural fallback for UG1 sits at that exact model center in Three.js world
    const { sideFlipGroup, modelPivots } = buildFootprintModelsGroup(ug1Mock, 1.6, []);
    fpGroup.add(sideFlipGroup);
    fpGroup.updateMatrixWorld(true);
    const pivotWorld = new THREE.Vector3();
    modelPivots.get(0)!.getWorldPosition(pivotWorld);
    expect(pivotWorld.x).toBeCloseTo(131.98, 2);
    expect(pivotWorld.z).toBeCloseTo(73.46, 2);
    expect(pivotWorld.y).toBeCloseTo(-0.8, 4);

    // 3) Verify KiCad model rotation order Ry(rz)*Rz(-ry)*Rx(rx)
    const tx = kicadModelSpecToThreeTransform({
      index: 0,
      path: 'test.wrl',
      offsetMm: { x: 1, y: 2, z: 3 },
      scale: { x: 1.5, y: 2.0, z: 0.5 },
      rotateDeg: { x: 0, y: 0, z: 90 },
    });
    expect(tx.position.toArray()).toEqual([1, 3, -2]);
    expect(tx.scale.toArray()).toEqual([1.5, 0.5, 2.0]);
    const v = new THREE.Vector3(1, 0, 0).applyEuler(tx.rotation);
    expect(v.x).toBeCloseTo(0, 5);
    expect(v.z).toBeCloseTo(-1, 5); // +X rotated +90 deg around +Z_k (+Y_3d) -> +Y_k (-Z_3d)
  });

  it('parses plain-text VRML 2.0 (.wrl) files and gracefully falls back for zstd |KLUv/...| & missing models', () => {
    const vrmlSource = `#VRML V2.0 utf8
      DEF BODY Transform {
        translation 0 0 0.5
        children [
          Shape {
            appearance Appearance {
              material Material {
                diffuseColor 0.8 0.2 0.1
                transparency 0.2
                shininess 0.4
              }
            }
            geometry IndexedFaceSet {
              coord Coordinate {
                point [
                  -1 -1 0, 1 -1 0, 1 1 0, -1 1 0
                ]
              }
              coordIndex [ 0, 1, 2, 3, -1 ]
            }
          }
          Shape {
            appearance Appearance { material Material { diffuseColor 0.2 0.6 0.9 } }
            geometry Box { size 1 1 0.5 }
          }
        ]
      }
      Transform {
        translation 1 0 0
        children [ USE BODY ]
      }
    `;

    const group = parseVrml2ToGroup(vrmlSource, 2.54);
    expect(group).not.toBeNull();
    let meshCount = 0;
    let totalVertices = 0;
    group!.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.isMesh) {
        meshCount++;
        const pos = m.geometry.getAttribute('position');
        expect(pos.count).toBeGreaterThan(0);
        totalVertices += pos.count;
      }
    });
    expect(meshCount).toBe(4); // 2 shapes x 2 transforms (DEF + USE)
    expect(totalVertices).toBeGreaterThan(12);

    // Embedded plain VRML vs zstd |KLUv/...|
    const embedded = [
      { name: 'plain.wrl', type: 'model', dataRaw: vrmlSource },
      { name: 'Diode_bridge_ABScase.STEP', type: 'model', dataRaw: '|KLUv/QBYX5wI...|' },
    ];
    expect(resolvePlainVrmlSource('kicad-embed://plain.wrl', embedded)).toContain('#VRML V2.0');
    expect(resolvePlainVrmlSource('kicad-embed://Diode_bridge_ABScase.STEP', embedded)).toBeNull();
    expect(resolvePlainVrmlSource('${KICAD9_3DMODEL_DIR}/Missing.step', embedded)).toBeNull();
    expect(
      resolvePlainVrmlSource('${KICAD_3DMODEL_DIR}/Custom.wrl', embedded, () => vrmlSource),
    ).toContain('#VRML V2.0');
  });

  it('generates procedural KiCad-accurate 3D geometry for all package classes', () => {
    const samples: Array<{ fp: Pcb3dFootprint; expectedKind: string }> = [
      {
        expectedKind: 'resistor',
        fp: {
          id: 'r1',
          ref: 'R1',
          value: '10k',
          footprintLibId: 'Resistor_SMD:R_0805',
          xMm: 10,
          yMm: 10,
          angleDeg: 0,
          layer: 'F.Cu',
          boundsLocalMm: { minX: -1.6, minY: -0.9, maxX: 1.6, maxY: 0.9 },
          pads: [
            { number: '1', padType: 'smd', shape: 'roundrect', xMm: -0.95, yMm: 0, angleDeg: 0, widthMm: 0.9, heightMm: 1.25, layers: ['F.Cu'] },
            { number: '2', padType: 'smd', shape: 'roundrect', xMm: 0.95, yMm: 0, angleDeg: 0, widthMm: 0.9, heightMm: 1.25, layers: ['F.Cu'] },
          ],
          graphics: [],
          models: [],
        },
      },
      {
        expectedKind: 'electrolytic',
        fp: {
          id: 'c1',
          ref: 'C1',
          value: '100uF',
          footprintLibId: 'Ki-Capacitors:CP_Elec_10x10.5',
          xMm: 20,
          yMm: 10,
          angleDeg: 0,
          layer: 'F.Cu',
          boundsLocalMm: { minX: -5.3, minY: -5.3, maxX: 5.3, maxY: 5.3 },
          pads: [
            { number: '1', padType: 'smd', shape: 'rect', xMm: -4, yMm: 0, angleDeg: 0, widthMm: 4, heightMm: 2, layers: ['F.Cu'] },
            { number: '2', padType: 'smd', shape: 'rect', xMm: 4, yMm: 0, angleDeg: 0, widthMm: 4, heightMm: 2, layers: ['F.Cu'] },
          ],
          graphics: [],
          models: [],
        },
      },
      {
        expectedKind: 'ic',
        fp: {
          id: 'u1',
          ref: 'U1',
          value: 'STM32',
          footprintLibId: 'Package_QFP:LQFP-48_7x7mm',
          xMm: 30,
          yMm: 20,
          angleDeg: 0,
          layer: 'F.Cu',
          boundsLocalMm: { minX: -5, minY: -5, maxX: 5, maxY: 5 },
          pads: [
            { number: '1', padType: 'smd', shape: 'rect', xMm: -4.2, yMm: -1, angleDeg: 0, widthMm: 1.2, heightMm: 0.3, layers: ['F.Cu'] },
            { number: '2', padType: 'smd', shape: 'rect', xMm: -4.2, yMm: 1, angleDeg: 0, widthMm: 1.2, heightMm: 0.3, layers: ['F.Cu'] },
            { number: '3', padType: 'smd', shape: 'rect', xMm: 4.2, yMm: -1, angleDeg: 0, widthMm: 1.2, heightMm: 0.3, layers: ['F.Cu'] },
            { number: '4', padType: 'smd', shape: 'rect', xMm: 4.2, yMm: 1, angleDeg: 0, widthMm: 1.2, heightMm: 0.3, layers: ['F.Cu'] },
          ],
          graphics: [],
          models: [],
        },
      },
      {
        expectedKind: 'connector',
        fp: {
          id: 'j1',
          ref: 'J1',
          value: 'Conn_1x03',
          footprintLibId: 'Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical',
          xMm: 40,
          yMm: 10,
          angleDeg: 0,
          layer: 'F.Cu',
          boundsLocalMm: { minX: -1.3, minY: -1.3, maxX: 1.3, maxY: 6.4 },
          pads: [
            { number: '1', padType: 'thru_hole', shape: 'rect', xMm: 0, yMm: 0, angleDeg: 0, widthMm: 1.7, heightMm: 1.7, drillMm: 1.0, layers: ['*.Cu'] },
            { number: '2', padType: 'thru_hole', shape: 'circle', xMm: 0, yMm: 2.54, angleDeg: 0, widthMm: 1.7, heightMm: 1.7, drillMm: 1.0, layers: ['*.Cu'] },
            { number: '3', padType: 'thru_hole', shape: 'circle', xMm: 0, yMm: 5.08, angleDeg: 0, widthMm: 1.7, heightMm: 1.7, drillMm: 1.0, layers: ['*.Cu'] },
          ],
          graphics: [],
          models: [
            {
              index: 0,
              path: 'PinHeader.step',
              offsetMm: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
              rotateDeg: { x: 0, y: 0, z: 0 },
            },
          ],
        },
      },
    ];

    for (const { fp, expectedKind } of samples) {
      expect(classifyProceduralPackage(fp)).toBe(expectedKind);
      const group = buildProceduralComponentGroup(fp);
      let meshCount = 0;
      group.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          meshCount++;
          const pos = mesh.geometry.getAttribute('position');
          expect(pos.count).toBeGreaterThan(0);
          expect(Number.isFinite(pos.getX(0))).toBe(true);
        }
      });
      expect(meshCount).toBeGreaterThanOrEqual(2);
    }

    // Asymmetric pin header at (0,0) keeps footprint-local anchor
    const j1 = samples[3].fp;
    expect(resolveProceduralAnchorMode(j1, j1.models[0])).toBe(false);

    // 0-model footprint mounts procedural geometry inside modelPivot[0] for live gizmo preview
    const zeroModelFp: Pcb3dFootprint = { ...samples[0].fp, models: [] };
    const zeroCache = new Map<string, boolean>();
    const zeroBuilt = buildFootprintModelsGroup(zeroModelFp, 1.6, [], { anchorCache: zeroCache });
    const zeroPivot = zeroBuilt.modelPivots.get(0);
    expect(zeroPivot).toBeDefined();
    expect(zeroPivot!.position.toArray()).toEqual([0, 0, 0]);
    expect(zeroPivot!.scale.toArray()).toEqual([1, 1, 1]);
    let zeroChildModelIdx: number | undefined;
    zeroPivot!.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        zeroChildModelIdx = obj.userData.modelIndex as number;
      }
    });
    expect(zeroChildModelIdx).toBe(0);
  });

  it.skipIf(!hasPanelPowerFixture)(
    'builds full Three.js board scene on real-world Panel-Power and respects Appearance visibility & disposal',
    async () => {
      const { scene, appearance, dispose } = await loadPanelPowerScene();
      try {
        const ug1 = scene.footprints.find((f) => f.ref === 'UG1')!;
        const c14 = scene.footprints.find((f) => f.ref === 'C14')!;
        scene.selectedIds = [ug1.id];
        scene.crossProbedIds = [c14.id];
        scene.highlightedNetName = '+5V';

        const built = buildBoardSceneObjects(scene, { appearance });
        expect(built.footprintNodes.size).toBe(30);
        expect(built.pickables.length).toBeGreaterThan(60);

        const ug1Node = built.footprintNodes.get(ug1.id)!;
        expect(ug1Node.selectionBox).not.toBeNull();
        expect(ug1Node.sideFlipGroup.position.y).toBeCloseTo(-0.8, 4);
        expect(ug1Node.sideFlipGroup.rotation.x).toBeCloseTo(Math.PI, 5);
        expect(ug1Node.group.rotation.y).toBeCloseTo(footprintRotationYRad(ug1.angleDeg), 5);

        const c14Node = built.footprintNodes.get(c14.id)!;
        expect(c14Node.sideFlipGroup.position.y).toBeCloseTo(0.8, 4);
        expect(c14Node.sideFlipGroup.rotation.x).toBe(0);

        const bounds = computeBoardBoundsMm(scene);
        expect(bounds.width).toBeCloseTo(62.26, 2);
        expect(bounds.height).toBeCloseTo(21.72, 2);

        built.dispose();
      } finally {
        dispose();
      }
    },
  );

  it('computes board-plane ray intersection, grid/pad snapping, rotation ring, and model axis gizmos accurately', () => {
    expect(sideSurfaceY('F.Cu', 1.6, 0)).toBeCloseTo(0.8, 4);
    expect(sideSurfaceY('B.Cu', 1.6, 0)).toBeCloseTo(-0.8, 4);

    // 1) Ray-plane intersection on Top (+0.8) and Bottom (-0.8) surfaces
    const topHit = intersectRayWithHorizontalPlane(
      new THREE.Vector3(10, 20, 15),
      new THREE.Vector3(0, -1, 0),
      0.8,
    );
    expect(topHit).toEqual({ xMm: 10, yMm: 15 });

    const bottomHit = intersectRayWithHorizontalPlane(
      new THREE.Vector3(25, -20, 30),
      new THREE.Vector3(0, 1, 0),
      -0.8,
    );
    expect(bottomHit).toEqual({ xMm: 25, yMm: 30 });

    // 2) Grid snap & Pad snap priority
    const scene: Pcb3dSceneSnapshot = {
      documentPath: 'test.kicad_pcb',
      boardThicknessMm: 1.6,
      boardOutlineMm: [
        [0, 0],
        [60, 0],
        [60, 40],
        [0, 40],
      ],
      hasExplicitOutline: true,
      footprints: [
        {
          id: 'fp-a',
          ref: 'R1',
          value: '10k',
          footprintLibId: 'R_0805',
          xMm: 10,
          yMm: 10,
          angleDeg: 0,
          layer: 'F.Cu',
          boundsLocalMm: { minX: -1.5, minY: -0.8, maxX: 1.5, maxY: 0.8 },
          pads: [
            { number: '1', padType: 'smd', shape: 'rect', xMm: -1, yMm: 0, angleDeg: 0, widthMm: 0.9, heightMm: 1.2, layers: ['F.Cu'] },
            { number: '2', padType: 'smd', shape: 'rect', xMm: 1, yMm: 0, angleDeg: 0, widthMm: 0.9, heightMm: 1.2, layers: ['F.Cu'] },
          ],
          graphics: [],
          models: [
            {
              index: 0,
              path: 'r.step',
              offsetMm: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
              rotateDeg: { x: 0, y: 0, z: 0 },
            },
          ],
        },
        {
          id: 'fp-b',
          ref: 'R2',
          value: '10k',
          footprintLibId: 'R_0805',
          xMm: 20,
          yMm: 15,
          angleDeg: 0,
          layer: 'B.Cu',
          boundsLocalMm: { minX: -1.5, minY: -0.8, maxX: 1.5, maxY: 0.8 },
          pads: [
            { number: '1', padType: 'smd', shape: 'rect', xMm: -1, yMm: 0, angleDeg: 0, widthMm: 0.9, heightMm: 1.2, layers: ['B.Cu'] },
          ],
          graphics: [],
          models: [
            {
              index: 0,
              path: 'r.step',
              offsetMm: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
              rotateDeg: { x: 0, y: 0, z: 0 },
            },
          ],
        },
      ],
      tracks: [],
      vias: [],
      zones: [],
      boardGraphics: [],
      embeddedFiles: [],
      selectedIds: ['fp-a'],
      highlightedNetName: null,
      crossProbedIds: [],
      gridVisible: true,
      gridStepMm: 0.5,
    };

    // Drag fp-a pad 2 (at 11, 10) near fp-b pad 1 (at 19, 15) -> rawDx = 8.12, rawDy = 4.9 -> snaps to pad (8, 5)
    const padSnap = snapPcb3dDragDelta(scene, ['fp-a'], 8.12, 4.9, {
      snapToGrid: true,
      snapToPads: true,
      gridStepMm: 0.5,
    });
    expect(padSnap.snappedTo).toBe('pad');
    expect(padSnap.dxMm).toBeCloseTo(8, 3);
    expect(padSnap.dyMm).toBeCloseTo(5, 3);
    expect(padSnap.guideLines.length).toBeGreaterThan(0);

    const guidesGroup = buildSnapGuidesGroup(padSnap.guideLines, 0.84);
    expect(guidesGroup.children).toHaveLength(1);

    // Grid snap when far from pads
    const gridSnap = snapPcb3dDragDelta(scene, ['fp-a'], 1.37, -1.62, {
      snapToGrid: true,
      snapToPads: true,
      gridStepMm: 0.5,
    });
    expect(gridSnap.snappedTo).toBe('grid');
    expect(gridSnap.dxMm).toBeCloseTo(1.5, 3);
    expect(gridSnap.dyMm).toBeCloseTo(-1.5, 3);

    // 3) Rotation ring delta: stepped 15 deg vs free Shift angle
    const stepped = computeBoardRotationDeltaDeg(
      { xMm: 10, yMm: 10 },
      { xMm: 15, yMm: 10 },
      { xMm: 10 + 5 * Math.cos(Math.PI / 5), yMm: 10 - 5 * Math.sin(Math.PI / 5) },
      { freeAngle: false, stepDeg: 15 },
    );
    expect(stepped).toBe(30); // 36 deg snaps to 30 deg
    const free = computeBoardRotationDeltaDeg(
      { xMm: 10, yMm: 10 },
      { xMm: 15, yMm: 10 },
      { xMm: 10 + 5 * Math.cos(Math.PI / 5), yMm: 10 - 5 * Math.sin(Math.PI / 5) },
      { freeAngle: true },
    );
    expect(free).toBeCloseTo(36, 1);

    // 4) Gizmo overlays & B.Cu axis directions
    const rotGizmo = buildGizmoOverlay(scene, 'rotate');
    expect(rotGizmo).not.toBeNull();
    expect(rotGizmo!.handles.has('y')).toBe(true);

    scene.selectedIds = ['fp-b']; // B.Cu footprint
    const offsetGizmo = buildGizmoOverlay(scene, 'model-offset');
    expect(offsetGizmo).not.toBeNull();
    expect(offsetGizmo!.axisDirsWorld.z.y).toBeCloseTo(-1, 4); // B.Cu +Z_k points downward (-Y_3d)

    // Ray-axis projection solver
    const s = projectRayOntoAxis(
      new THREE.Vector3(5, 10, 0),
      new THREE.Vector3(0, -1, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(1, 0, 0),
    );
    expect(s).toBeCloseTo(5, 4);

    // Plane-normal rotation solver
    const hitVec = intersectRayWithPlaneNormal(
      new THREE.Vector3(0, 10, 4),
      new THREE.Vector3(0, -1, 0),
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(0, 1, 0),
    )!;
    const rotRad = computeSignedAngleAroundAxisRad(
      new THREE.Vector3(4, 0, 0),
      hitVec,
      new THREE.Vector3(0, 1, 0),
    );
    expect((rotRad * 180) / Math.PI).toBeCloseTo(-90, 2);

    // Model transform updates (offset, rotate, scale clamped > 0)
    const fpB = scene.footprints[1];
    const modelB = getActiveModelForFootprint(fpB);
    const frameB = computeModelGizmoFrame(fpB, modelB, 1.6);
    expect(frameB.originWorld.y).toBeCloseTo(-0.8, 4);

    const updOff = computeModelTransformFromAxisDrag('model-offset', 'x', fpB.id, modelB, 1.24);
    expect(updOff.offsetMm?.x).toBeCloseTo(1.2, 2);

    const updRot = computeModelTransformFromAxisDrag('model-rotate', 'z', fpB.id, modelB, 42);
    expect(updRot.rotateDeg?.z).toBe(45);

    const updScale = computeModelTransformFromAxisDrag('model-scale', 'y', fpB.id, modelB, -5);
    expect(updScale.scale?.y).toBeGreaterThanOrEqual(0.05);
  });
});
