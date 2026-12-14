import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  MockEngineAdapter,
  computeAlignedMoves,
  computeFootprintLocalBounds,
  computeFootprintWorldAabb,
  createEngineAdapter,
  decodeUtf8,
  encodeUtf8,
  localToWorldMm as opsLocalToWorldMm,
  parsePcbAst,
  parseSExpr,
  snapDragDelta,
  worldToLocalMm as opsWorldToLocalMm,
} from '@kicad-web-gui/engine-wasm';
import {
  buildBoardSceneObjects,
  buildFootprintModelsGroup,
  buildGizmoOverlay,
  localToWorldMm as uiLocalToWorldMm,
  snapPcb3dDragDelta,
  transformModelOffsetToWorld,
  worldToLocalMm as uiWorldToLocalMm,
} from '../packages/ui/src/pcb3d';

const PANEL_POWER_DIR = '/home/anton/EDA Projects/Home/Electra/Panel/Panel-Power';
const hasPanelPowerFixture = fs.existsSync(path.join(PANEL_POWER_DIR, 'panel-bp.kicad_pcb'));
const DIST_DIR = path.resolve(__dirname, '../apps/web/dist');

function copyPanelPowerToTempDir(): { tmpDir: string; files: Map<string, Uint8Array> } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pcb3d-challenger-'));
  const files = new Map<string, Uint8Array>();
  for (const name of ['panel-bp.kicad_pcb', 'panel-bp.kicad_sch', 'panel-bp.kicad_pro']) {
    const src = path.join(PANEL_POWER_DIR, name);
    const dst = path.join(tmpDir, name);
    fs.copyFileSync(src, dst);
    files.set(name, new Uint8Array(fs.readFileSync(dst)));
  }
  return { tmpDir, files };
}

function kicadWorldMm(
  fpX: number,
  fpY: number,
  angleDeg: number,
  lx: number,
  ly: number,
): [number, number] {
  const a = (angleDeg * Math.PI) / 180;
  return [
    fpX + lx * Math.cos(a) + ly * Math.sin(a),
    fpY - lx * Math.sin(a) + ly * Math.cos(a),
  ];
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

describe('Gate 2 Empirical Challenger Suite', () => {
  it.skipIf(!hasPanelPowerFixture)(
    'Probe 1A: Panel-Power save -> reload preserves 30 footprints, 106 pads, 76 segments, 20 vias, 7 zones, 31 models, 4 embedded_files blocks, nets, and paths',
    async () => {
      const { tmpDir, files } = copyPanelPowerToTempDir();
      try {
        const origText = decodeUtf8(files.get('panel-bp.kicad_pcb')!);
        const adapter = createEngineAdapter('mock', { kind: 'pcb' });
        await adapter.boot(files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

        const scene = adapter.getPcb3dScene!()!;
        expect(scene.footprints).toHaveLength(30);
        expect(scene.footprints.reduce((s, f) => s + f.pads.length, 0)).toBe(106);
        expect(scene.tracks).toHaveLength(76);
        expect(scene.vias).toHaveLength(20);
        expect(scene.zones).toHaveLength(7);
        expect(scene.footprints.reduce((s, f) => s + f.models.length, 0)).toBe(31);
        expect(countOccurrences(origText, '(embedded_files')).toBe(4);
        expect(scene.embeddedFiles).toHaveLength(3);

        const origPaths = scene.footprints.map((f) => ({ ref: f.ref, path: f.schematicPath }));
        const origPadNets = scene.footprints.map((f) => ({
          ref: f.ref,
          nets: f.pads.map((p) => `${p.number}:${p.netName ?? ''}`),
        }));
        const origTrackNets = scene.tracks.map((t) => t.netName ?? '');
        const origViaNets = scene.vias.map((v) => v.netName ?? '');
        const origZoneNets = scene.zones.map((z) => z.netName);

        const c14 = scene.footprints.find((f) => f.ref === 'C14')!;
        await adapter.moveItems!([{ id: c14.id, xMm: c14.xMm + 1, yMm: c14.yMm }]);
        const deltas = await adapter.save();
        const savedBytes = deltas.find((d) => d.path === 'panel-bp.kicad_pcb')!.bytes;
        const savedText = decodeUtf8(savedBytes);

        expect(countOccurrences(savedText, '(embedded_files')).toBe(4);

        const reloadedFiles = new Map(files);
        reloadedFiles.set('panel-bp.kicad_pcb', savedBytes);
        const reloaded = createEngineAdapter('mock', { kind: 'pcb' });
        await reloaded.boot(reloadedFiles, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');
        const rScene = reloaded.getPcb3dScene!()!;

        expect(rScene.footprints).toHaveLength(30);
        expect(rScene.footprints.reduce((s, f) => s + f.pads.length, 0)).toBe(106);
        expect(rScene.tracks).toHaveLength(76);
        expect(rScene.vias).toHaveLength(20);
        expect(rScene.zones).toHaveLength(7);
        expect(rScene.footprints.reduce((s, f) => s + f.models.length, 0)).toBe(31);
        expect(rScene.embeddedFiles).toHaveLength(3);

        expect(rScene.footprints.map((f) => ({ ref: f.ref, path: f.schematicPath }))).toEqual(origPaths);
        expect(
          rScene.footprints.map((f) => ({
            ref: f.ref,
            nets: f.pads.map((p) => `${p.number}:${p.netName ?? ''}`),
          })),
        ).toEqual(origPadNets);
        expect(rScene.tracks.map((t) => t.netName ?? '')).toEqual(origTrackNets);
        expect(rScene.vias.map((v) => v.netName ?? '')).toEqual(origViaNets);
        expect(rScene.zones.map((z) => z.netName)).toEqual(origZoneNets);

        adapter.dispose();
        reloaded.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!hasPanelPowerFixture)(
    'Probe 1B: Double-flip round-trip across C14 (0 deg & 37 deg), UG1 (-90 deg), D3 (justify left bottom mirror), and all 30 footprints',
    async () => {
      const { tmpDir, files } = copyPanelPowerToTempDir();
      try {
        const adapter = new MockEngineAdapter({ kind: 'pcb' });
        await adapter.boot(files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

        const findFp = (ref: string) =>
          adapter.getPcb3dScene()!.footprints.find((f) => f.ref === ref)!;

        // C14 at 0 deg and at 37 deg
        const c14Orig = structuredClone(findFp('C14'));
        await adapter.transformFootprints([{ id: c14Orig.id, flipSide: true }]);
        await adapter.transformFootprints([{ id: c14Orig.id, flipSide: true }]);
        const c14Restored = findFp('C14');
        expect(c14Restored.layer).toBe('F.Cu');
        expect(c14Restored.angleDeg).toBe(0);
        expect(c14Restored.pads).toEqual(c14Orig.pads);
        expect(c14Restored.graphics).toEqual(c14Orig.graphics);

        await adapter.transformFootprints([{ id: c14Orig.id, angleDeg: 37 }]);
        const c14At37 = structuredClone(findFp('C14'));
        await adapter.transformFootprints([{ id: c14Orig.id, flipSide: true }]);
        await adapter.transformFootprints([{ id: c14Orig.id, flipSide: true }]);
        const c14At37Restored = findFp('C14');
        expect(c14At37Restored.layer).toBe('F.Cu');
        expect(c14At37Restored.angleDeg).toBe(37);
        expect(c14At37Restored.pads).toEqual(c14At37.pads);
        expect(c14At37Restored.graphics).toEqual(c14At37.graphics);

        // Undo C14 rotation back to original state before testing all 30 footprints
        await adapter.undo();
        await adapter.undo();
        await adapter.undo();

        const origScene = structuredClone(adapter.getPcb3dScene()!);
        for (const fpOrig of origScene.footprints) {
          await adapter.transformFootprints([{ id: fpOrig.id, flipSide: true }]);
          await adapter.transformFootprints([{ id: fpOrig.id, flipSide: true }]);
          const fpAfter = findFp(fpOrig.ref);

          expect(fpAfter.layer).toBe(fpOrig.layer);
          expect((fpAfter.angleDeg - fpOrig.angleDeg + 720) % 360).toBe(0);
          expect(fpAfter.pads).toHaveLength(fpOrig.pads.length);

          for (let pi = 0; pi < fpOrig.pads.length; pi++) {
            const p0 = fpOrig.pads[pi];
            const p1 = fpAfter.pads[pi];
            expect(p1.layers).toEqual(p0.layers);
            expect(p1.xMm).toBeCloseTo(p0.xMm, 4);
            expect(p1.yMm).toBeCloseTo(p0.yMm, 4);
            expect((p1.angleDeg - p0.angleDeg + 720) % 360).toBe(0);
          }

          for (let gi = 0; gi < fpOrig.graphics.length; gi++) {
            const g0 = fpOrig.graphics[gi];
            const g1 = fpAfter.graphics[gi];
            expect(g1.layer).toBe(g0.layer);
            expect(g1.kind).toBe(g0.kind);
            for (let k = 0; k < g0.pointsMm.length; k++) {
              expect(g1.pointsMm[k][0]).toBeCloseTo(g0.pointsMm[k][0], 3);
              expect(g1.pointsMm[k][1]).toBeCloseTo(g0.pointsMm[k][1], 3);
            }
          }
        }

        const deltas = await adapter.save();
        const savedText = decodeUtf8(deltas.find((d) => d.path === 'panel-bp.kicad_pcb')!.bytes);

        const d3Start = savedText.indexOf('"D3"');
        const d3End = savedText.indexOf('(footprint ', d3Start);
        const d3Chunk = savedText.slice(d3Start - 200, d3End);
        expect(d3Chunk).toContain('(justify left bottom mirror)');

        const c14Start = savedText.indexOf('"C14"');
        const c14End = savedText.indexOf('(footprint ', c14Start);
        const c14Chunk = savedText.slice(c14Start - 200, c14End);
        expect(c14Chunk).not.toContain('(justify mirror)');

        adapter.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!hasPanelPowerFixture)(
    'Probe 1C: Rotating B.Cu footprint UG1 updates pad world positions matching KiCad formula and Three.js hierarchy',
    async () => {
      const { tmpDir, files } = copyPanelPowerToTempDir();
      try {
        const adapter = new MockEngineAdapter({ kind: 'pcb' });
        await adapter.boot(files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

        const ug1Init = adapter.getPcb3dScene()!.footprints.find((f) => f.ref === 'UG1')!;
        for (const delta of [45, 90, -135]) {
          await adapter.transformFootprints([{ id: ug1Init.id, deltaAngleDeg: delta }]);
          const ug1Cur = adapter.getPcb3dScene()!.footprints.find((f) => f.ref === 'UG1')!;
          const built = buildBoardSceneObjects(adapter.getPcb3dScene()!);
          const ug1Node = built.footprintNodes.get(ug1Cur.id)!;
          built.root.updateMatrixWorld(true);

          for (const pad of ug1Cur.pads) {
            const [kx, ky] = kicadWorldMm(
              ug1Cur.xMm,
              ug1Cur.yMm,
              ug1Cur.angleDeg,
              pad.xMm,
              pad.yMm,
            );
            const [ox, oy] = opsLocalToWorldMm(
              ug1Cur.xMm,
              ug1Cur.yMm,
              ug1Cur.angleDeg,
              pad.xMm,
              pad.yMm,
            );
            const [ux, uy] = uiLocalToWorldMm(
              ug1Cur.xMm,
              ug1Cur.yMm,
              ug1Cur.angleDeg,
              pad.xMm,
              pad.yMm,
            );
            expect(ox).toBeCloseTo(kx, 3);
            expect(oy).toBeCloseTo(ky, 3);
            expect(ux).toBeCloseTo(kx, 3);
            expect(uy).toBeCloseTo(ky, 3);

            const padGroup = ug1Node.group.children.find((ch) =>
              ch.children.some((c) => c.userData?.padNumber === pad.number),
            )!;
            const wp = new THREE.Vector3();
            padGroup.getWorldPosition(wp);
            expect(wp.x).toBeCloseTo(kx, 3);
            expect(wp.z).toBeCloseTo(ky, 3);
          }
          built.dispose();
        }
        adapter.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!hasPanelPowerFixture)(
    'Probe 1D: Editing model index 1 on D3 preserves hidden model 0, gizmo targets index 1, and Undo/Redo restores cleanly',
    async () => {
      const { tmpDir, files } = copyPanelPowerToTempDir();
      try {
        const adapter = new MockEngineAdapter({ kind: 'pcb' });
        await adapter.boot(files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

        const d3Init = adapter.getPcb3dScene()!.footprints.find((f) => f.ref === 'D3')!;
        expect(d3Init.models).toHaveLength(2);
        expect(d3Init.models[0].hidden).toBe(true);
        expect(d3Init.models[1].hidden).toBeUndefined();

        await adapter.select([d3Init.id]);
        const scene = adapter.getPcb3dScene()!;
        const built = buildBoardSceneObjects(scene);
        const d3Node = built.footprintNodes.get(d3Init.id)!;
        expect(d3Node.modelPivots.has(0)).toBe(false);
        expect(d3Node.modelPivots.has(1)).toBe(true);

        const gizmo = buildGizmoOverlay(scene, 'model-offset');
        expect(gizmo).not.toBeNull();
        expect(gizmo!.handles.get('x')!.object.userData.modelIndex).toBe(1);
        built.dispose();

        await adapter.setProperty('modelOffsetX', 1.75, 'selection');
        await adapter.setModelTransform({
          footprintId: d3Init.id,
          modelIndex: 1,
          rotateDeg: { z: 90 },
          scale: { y: 1.25 },
        });

        const d3After = adapter.getPcb3dScene()!.footprints.find((f) => f.ref === 'D3')!;
        expect(d3After.models[0]).toEqual(d3Init.models[0]);
        expect(d3After.models[1].offsetMm.x).toBeCloseTo(1.75, 4);
        expect(d3After.models[1].rotateDeg.z).toBeCloseTo(90, 2);
        expect(d3After.models[1].scale.y).toBeCloseTo(1.25, 4);

        await adapter.undo();
        await adapter.undo();
        expect(adapter.getPcb3dScene()!.footprints.find((f) => f.ref === 'D3')!.models).toEqual(
          d3Init.models,
        );

        await adapter.redo();
        await adapter.redo();

        const deltas = await adapter.save();
        const savedBytes = deltas.find((d) => d.path === 'panel-bp.kicad_pcb')!.bytes;
        const reloadedFiles = new Map(files);
        reloadedFiles.set('panel-bp.kicad_pcb', savedBytes);
        const reloaded = new MockEngineAdapter({ kind: 'pcb' });
        await reloaded.boot(reloadedFiles, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');
        const d3Reloaded = reloaded.getPcb3dScene()!.footprints.find((f) => f.ref === 'D3')!;
        expect(d3Reloaded.models[0].hidden).toBe(true);
        expect(d3Reloaded.models[0]).toEqual(d3Init.models[0]);
        expect(d3Reloaded.models[1].offsetMm.x).toBeCloseTo(1.75, 4);
        expect(d3Reloaded.models[1].rotateDeg.z).toBeCloseTo(90, 2);
        expect(d3Reloaded.models[1].scale.y).toBeCloseTo(1.25, 4);

        adapter.dispose();
        reloaded.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('Probe 2: coords.ts and pcb3d-ops.ts agree across angles & sides, snap edge cases, and align/distribute boundaries', async () => {
    const angles = [-135, 0, 45, 90, 180, 270];
    const layers: Array<'F.Cu' | 'B.Cu'> = ['F.Cu', 'B.Cu'];
    for (const layer of layers) {
      for (const angleDeg of angles) {
        const fp = { xMm: 117.98, yMm: 65.86, angleDeg, layer };
        const offset = { x: 7.6, y: -14, z: 2.5 };
        const [ox, oy] = opsLocalToWorldMm(fp.xMm, fp.yMm, angleDeg, offset.x, -offset.y);
        const [ux, uy] = uiLocalToWorldMm(fp.xMm, fp.yMm, angleDeg, offset.x, -offset.y);
        expect(ux).toBe(ox);
        expect(uy).toBe(oy);

        const [olx, oly] = opsWorldToLocalMm(fp.xMm, fp.yMm, angleDeg, ox, oy);
        const [ulx, uly] = uiWorldToLocalMm(fp.xMm, fp.yMm, angleDeg, ux, uy);
        expect(ulx).toBe(olx);
        expect(uly).toBe(oly);

        const local2dY = layer === 'B.Cu' ? offset.y : -offset.y;
        const [expectedX, expectedY] = opsLocalToWorldMm(
          fp.xMm,
          fp.yMm,
          angleDeg,
          offset.x,
          local2dY,
        );
        const proj = transformModelOffsetToWorld(fp, offset, 1.6);
        expect(proj.xMm).toBeCloseTo(expectedX, 3);
        expect(proj.yMm).toBeCloseTo(expectedY, 3);
      }
    }

    const pcbContent = `
      (kicad_pcb (version 20260206)
        (general (thickness 1.6))
        (footprint "R_0805" (layer "F.Cu") (uuid "fp-1") (at 10.1 10.1 0)
          (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
          (property "Value" "10k" (at 0 0 0) (layer "F.Fab"))
          (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
          (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
        )
        (footprint "R_0805" (layer "F.Cu") (uuid "fp-2") (at 20.3 15.2 45)
          (property "Reference" "R2" (at 0 0 0) (layer "F.SilkS"))
          (property "Value" "10k" (at 0 0 0) (layer "F.Fab"))
          (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
          (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
        )
        (footprint "R_0805" (layer "B.Cu") (uuid "fp-3") (at 35 25 -90)
          (property "Reference" "R3" (at 0 0 0) (layer "B.SilkS"))
          (property "Value" "10k" (at 0 0 0) (layer "B.Fab"))
          (pad "1" smd rect (at -1 0) (size 1 1) (layers "B.Cu" "B.Mask"))
        )
      )`;

    const adapter = new MockEngineAdapter({ kind: 'pcb' });
    await adapter.boot(new Map([['test.kicad_pcb', encodeUtf8(pcbContent)]]), 'test.kicad_pcb', 'pcb');
    const parsed = parsePcbAst(parseSExpr(pcbContent)!);
    const scene = adapter.getPcb3dScene()!;

    for (const sel of [['fp-1'], ['fp-2'], ['fp-1', 'fp-2'], ['fp-2', 'fp-1']]) {
      for (const [rawDx, rawDy] of [
        [0.12, 0.14],
        [9.25, 5.05],
        [25.7, 14.8],
        [3.33, -4.44],
      ]) {
        const resOps = snapDragDelta(parsed.model.items, sel, rawDx, rawDy, {
          snapToGrid: true,
          snapToPads: true,
          gridStepMm: 0.5,
        });
        const resUi = snapPcb3dDragDelta(scene, sel, rawDx, rawDy, {
          snapToGrid: true,
          snapToPads: true,
          gridStepMm: 0.5,
        });
        expect(resUi.snappedTo).toBe(resOps.snappedTo);
        expect(resUi.dxMm).toBe(resOps.dxMm);
        expect(resUi.dyMm).toBe(resOps.dyMm);
      }
    }

    expect(computeAlignedMoves(parsed.model.items, [], 'left')).toEqual([]);
    expect(computeAlignedMoves(parsed.model.items, ['fp-1'], 'left')).toEqual([]);
    expect(computeAlignedMoves(parsed.model.items, ['fp-1', 'fp-2'], 'distribute-x')).toEqual([]);
    expect(computeAlignedMoves(parsed.model.items, ['fp-1', 'fp-2'], 'distribute-y')).toEqual([]);
    expect(computeAlignedMoves(parsed.model.items, ['fp-1', 'fp-2', 'fp-3'], 'distribute-x')).toHaveLength(3);

    adapter.dispose();
  });

  it('Probe 3: Built dist assets contain zero forbidden vendor strings or v0.3.0 runtime references', () => {
    if (!fs.existsSync(DIST_DIR)) return;
    const forbiddenVendor = 'pcb' + 'jam';
    const forbiddenTokens = [
      forbiddenVendor,
      `cdn.${forbiddenVendor}.com`,
      'web-editor-runtime',
      'v0.3.0',
      'kicadShow3DViewer',
      'kicad.show3d',
    ];
    const stack = [DIST_DIR];
    const files: string[] = [];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) files.push(full);
      }
    }
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const text = fs.readFileSync(file).toString('utf-8').toLowerCase();
      for (const tok of forbiddenTokens) {
        expect(text).not.toContain(tok.toLowerCase());
      }
    }
  });

  it.skipIf(!hasPanelPowerFixture)(
    'REGRESSION (SPEC §4.2.1 rawAstByFile immutability): flip -> save -> undo -> save on Panel-Power C14 must NOT leak (justify mirror) into ki_fp_filters',
    async () => {
      const { tmpDir, files } = copyPanelPowerToTempDir();
      try {
        const adapter = new MockEngineAdapter({ kind: 'pcb' });
        await adapter.boot(files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

        const c14 = adapter.getPcb3dScene()!.footprints.find((f) => f.ref === 'C14')!;
        await adapter.transformFootprints([{ id: c14.id, flipSide: true }]);
        await adapter.save();

        await adapter.undo();
        const deltas2 = await adapter.save();
        const revertedText = decodeUtf8(deltas2.find((d) => d.path === 'panel-bp.kicad_pcb')!.bytes);

        const c14Start = revertedText.indexOf('"C14"');
        const c14End = revertedText.indexOf('(footprint ', c14Start);
        const c14Chunk = revertedText.slice(c14Start - 200, c14End);
        expect(c14Chunk).not.toContain('(justify mirror)');

        adapter.dispose();
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  );

  it('REGRESSION (SPEC §4.2.1 rawAstByFile immutability): synthetic setModelTransform -> save -> undo -> save must NOT persist undone (model ...)', async () => {
    const pcbContent = `
      (kicad_pcb (version 20260206)
        (general (thickness 1.6))
        (footprint "R_0805" (layer "F.Cu") (uuid "fp-nomodel") (at 10 10 0)
          (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
          (property "Value" "10k" (at 0 0 0) (layer "F.Fab"))
          (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
        )
      )`;

    const adapter = new MockEngineAdapter({ kind: 'pcb' });
    await adapter.boot(new Map([['test.kicad_pcb', encodeUtf8(pcbContent)]]), 'test.kicad_pcb', 'pcb');

    await adapter.setModelTransform({ footprintId: 'fp-nomodel', modelIndex: 0, offsetMm: { z: 0.5 } });
    await adapter.save();

    await adapter.undo();
    const deltas2 = await adapter.save();
    const revertedText = decodeUtf8(deltas2[0].bytes);

    const reloaded = new MockEngineAdapter({ kind: 'pcb' });
    await reloaded.boot(new Map([['test.kicad_pcb', encodeUtf8(revertedText)]]), 'test.kicad_pcb', 'pcb');
    expect(reloaded.getPcb3dScene()!.footprints[0].models).toHaveLength(0);

    adapter.dispose();
    reloaded.dispose();
  });

  it('Probe 4: computeFootprintLocalBounds/WorldAabb uses pad.angle - fpAngleDeg on rotated non-courtyard footprints, and 0-model footprints expose modelPivot[0]', async () => {
    const pcbContent = `
      (kicad_pcb (version 20260206)
        (general (thickness 1.6))
        (footprint "Custom_NoCrtYd" (layer "F.Cu") (uuid "fp-rot") (at 20 30 45)
          (property "Reference" "U1" (at 0 0 45) (layer "F.SilkS"))
          (property "Value" "TEST" (at 0 0 45) (layer "F.Fab"))
          (pad "1" smd rect (at -2 0 45) (size 4 1) (layers "F.Cu" "F.Mask"))
          (pad "2" smd rect (at 2 0 45) (size 4 1) (layers "F.Cu" "F.Mask"))
        )
      )`;

    const parsed = parsePcbAst(parseSExpr(pcbContent)!);
    const item = parsed.model.items[0];
    // Footprint-local pad angle = 45 - 45 = 0 -> pad span X: [-4, 4], Y: [-0.5, 0.5]
    expect(item.boundsLocalMm).toEqual({ minX: -4, minY: -0.5, maxX: 4, maxY: 0.5 });

    const directLocal = computeFootprintLocalBounds(item.pads!, [], 2, 2, item.angle);
    expect(directLocal).toEqual({ minX: -4, minY: -0.5, maxX: 4, maxY: 0.5 });

    // World AABB of [-4,4]x[-0.5,0.5] rotated 45 deg around (20, 30)
    const worldAabb = computeFootprintWorldAabb(item);
    const s = Math.SQRT1_2;
    const expectedHalfX = 4 * s + 0.5 * s;
    const expectedHalfY = 4 * s + 0.5 * s;
    expect(worldAabb.minX).toBeCloseTo(20 - expectedHalfX, 3);
    expect(worldAabb.maxX).toBeCloseTo(20 + expectedHalfX, 3);
    expect(worldAabb.minY).toBeCloseTo(30 - expectedHalfY, 3);
    expect(worldAabb.maxY).toBeCloseTo(30 + expectedHalfY, 3);

    // Also verify rotating by another +45 deg (to 90 deg) preserves local bounds identically
    const adapter = new MockEngineAdapter({ kind: 'pcb' });
    await adapter.boot(new Map([['test.kicad_pcb', encodeUtf8(pcbContent)]]), 'test.kicad_pcb', 'pcb');
    await adapter.transformFootprints([{ id: 'fp-rot', deltaAngleDeg: 45 }]);
    const fp90 = adapter.getPcb3dScene()!.footprints[0];
    expect(fp90.angleDeg).toBe(90);
    expect(fp90.boundsLocalMm).toEqual({ minX: -4, minY: -0.5, maxX: 4, maxY: 0.5 });

    // Verify 0-model footprint mounts modelPivot[0] for live gizmo preview
    expect(fp90.models).toHaveLength(0);
    const { modelPivots } = buildFootprintModelsGroup(fp90, 1.6, []);
    expect(modelPivots.has(0)).toBe(true);
    let hasModelIdx0Child = false;
    modelPivots.get(0)!.traverse((obj) => {
      if (obj.userData?.modelIndex === 0) hasModelIdx0Child = true;
    });
    expect(hasModelIdx0Child).toBe(true);

    const built = buildBoardSceneObjects(adapter.getPcb3dScene()!);
    expect(built.footprintNodes.get('fp-rot')!.modelPivots.has(0)).toBe(true);
    built.dispose();
    adapter.dispose();
  });
});
