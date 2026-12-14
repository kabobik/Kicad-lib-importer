import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  EngineAdapter,
  Pcb3dSceneSnapshot,
  ProjectSnapshot,
  WorkspaceServices,
} from '@kicad-web-gui/protocol';
import { useWorkspaceStore } from '@kicad-web-gui/core';
import {
  MockEngineAdapter,
  computeFootprintWorldAabb,
  createEngineAdapter,
  decodeUtf8,
  encodeUtf8,
  localToWorldMm,
  parsePcbAst,
  parseSExpr,
  snapDragDelta,
} from '@kicad-web-gui/engine-wasm';
import { DemoProvider } from '@kicad-web-gui/providers';

const PANEL_POWER_DIR = '/home/anton/EDA Projects/Home/Electra/Panel/Panel-Power';
const hasPanelPowerFixture = fs.existsSync(path.join(PANEL_POWER_DIR, 'panel-bp.kicad_pcb'));

function loadPanelPowerSnapshot(): ProjectSnapshot {
  const files = new Map<string, Uint8Array>();
  for (const name of ['panel-bp.kicad_pcb', 'panel-bp.kicad_sch', 'panel-bp.kicad_pro']) {
    const buf = fs.readFileSync(path.join(PANEL_POWER_DIR, name));
    files.set(name, new Uint8Array(buf));
  }
  return {
    ref: {
      providerId: 'memory',
      id: 'panel-power-copy',
      name: 'Panel-Power',
      manifestPath: 'panel-bp.kicad_pro',
    },
    files,
    readOnly: true,
  };
}

describe('Milestone M1: KiCad Core 3D Scene, Transformations, Undo/Redo & Persistence', () => {
  afterEach(() => {
    useWorkspaceStore.getState().resetWorkspace();
  });

  it('parses gr_line, gr_arc, gr_circle, and gr_poly Edge.Cuts outlines accurately', () => {
    const lineBoard = `
      (kicad_pcb (version 20260206)
        (gr_line (start 10 10) (end 50 10) (layer "Edge.Cuts"))
        (gr_line (start 50 10.01) (end 50 30) (layer "Edge.Cuts"))
        (gr_line (start 50 30) (end 10 30) (layer "Edge.Cuts"))
        (gr_line (start 10 30) (end 10 10) (layer "Edge.Cuts"))
      )`;
    const parsedLine = parsePcbAst(parseSExpr(lineBoard)!);
    expect(parsedLine.model.boardOutlineMm).toHaveLength(5);

    const arcBoard = `
      (kicad_pcb (version 20260206)
        (gr_line (start 10 0) (end 40 0) (layer "Edge.Cuts"))
        (gr_arc (start 40 0) (mid 47.0711 2.9289) (end 50 10) (layer "Edge.Cuts"))
        (gr_line (start 50 10) (end 50 30) (layer "Edge.Cuts"))
        (gr_line (start 50 30) (end 0 30) (layer "Edge.Cuts"))
        (gr_line (start 0 30) (end 0 10) (layer "Edge.Cuts"))
        (gr_arc (start 0 10) (mid 2.9289 2.9289) (end 10 0) (layer "Edge.Cuts"))
      )`;
    const parsedArc = parsePcbAst(parseSExpr(arcBoard)!);
    expect(parsedArc.model.boardOutlineMm).not.toBeNull();
    expect(parsedArc.model.boardOutlineMm!.length).toBeGreaterThan(20);

    const circleBoard = `
      (kicad_pcb (version 20260206)
        (gr_circle (center 25 25) (end 45 25) (layer "Edge.Cuts"))
      )`;
    const parsedCircle = parsePcbAst(parseSExpr(circleBoard)!);
    expect(parsedCircle.model.boardOutlineMm).not.toBeNull();
    expect(parsedCircle.model.boardOutlineMm!.length).toBeGreaterThan(30);

    const polyBoard = `
      (kicad_pcb (version 20260206)
        (gr_poly (pts (xy 0 0) (xy 30 0) (xy 40 15) (xy 0 20)) (layer "Edge.Cuts"))
      )`;
    const parsedPoly = parsePcbAst(parseSExpr(polyBoard)!);
    expect(parsedPoly.model.boardOutlineMm).toEqual([
      [0, 0],
      [30, 0],
      [40, 15],
      [0, 20],
      [0, 0],
    ]);
  });

  it.skipIf(!hasPanelPowerFixture)(
    'parses real-world Panel-Power (panel-bp.kicad_pcb) completely including UG1, D3, models, nets, and embedded_files',
    async () => {
      const snapshot = loadPanelPowerSnapshot();
      const adapter = new MockEngineAdapter({ kind: 'pcb' });
      await adapter.boot(snapshot.files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

      const scene = adapter.getPcb3dScene();
      expect(scene).not.toBeNull();
      expect(scene!.footprints).toHaveLength(30);
      const totalPads = scene!.footprints.reduce((sum, fp) => sum + fp.pads.length, 0);
      expect(totalPads).toBe(106);
      expect(scene!.tracks).toHaveLength(76);
      expect(scene!.vias).toHaveLength(20);
      expect(scene!.zones).toHaveLength(7);
      expect(scene!.hasExplicitOutline).toBe(true);
      expect(scene!.boardOutlineMm).toHaveLength(5);
      expect(scene!.boardThicknessMm).toBe(1.6);

      const totalModels = scene!.footprints.reduce((sum, fp) => sum + fp.models.length, 0);
      expect(totalModels).toBe(31);
      expect(scene!.embeddedFiles).toHaveLength(3);
      expect(scene!.embeddedFiles.some((ef) => ef.name === 'Diode_bridge_ABScase.STEP' && ef.dataRaw.startsWith('|KLUv/'))).toBe(true);

      // Verify UG1 B.Cu coordinates & Pad 14 world transform
      const ug1 = scene!.footprints.find((fp) => fp.ref === 'UG1')!;
      expect(ug1).toBeDefined();
      expect(ug1.layer).toBe('B.Cu');
      expect(ug1.xMm).toBeCloseTo(117.98, 3);
      expect(ug1.yMm).toBeCloseTo(65.86, 3);
      expect(ug1.angleDeg).toBeCloseTo(-90, 3);
      const ug1Pad14 = ug1.pads.find((p) => p.number === '14')!;
      expect(ug1Pad14).toBeDefined();
      expect(ug1Pad14.netName).toBe('+5V');
      const [p14Wx, p14Wy] = localToWorldMm(ug1.xMm, ug1.yMm, ug1.angleDeg, ug1Pad14.xMm, ug1Pad14.yMm);
      expect(p14Wx).toBeCloseTo(143.38, 2);
      expect(p14Wy).toBeCloseTo(81.1, 2);

      // Verify D3 hidden model + embedded model
      const d3 = scene!.footprints.find((fp) => fp.ref === 'D3')!;
      expect(d3.layer).toBe('B.Cu');
      expect(d3.models).toHaveLength(2);
      expect(d3.models[0].hidden).toBe(true);
      expect(d3.models[1].path).toBe('kicad-embed://Diode_bridge_ABScase.STEP');

      // Verify C14 schematicPath UUID
      const c14 = scene!.footprints.find((fp) => fp.ref === 'C14')!;
      expect(c14.schematicPath).toBe('/13fdd2b2-0081-47fa-99c4-b0a25977e3b2');

      // Verify inline string nets loaded into nets list
      const nets = await adapter.getNets();
      expect(nets.some((n) => n.name === '+12V')).toBe(true);
      expect(nets.some((n) => n.name === '+5V')).toBe(true);
      expect(nets.some((n) => n.name === 'GND')).toBe(true);

      adapter.dispose();
    },
  );

  it.skipIf(!hasPanelPowerFixture)(
    'supports moveItems, rotation, Top<->Bottom flip idempotency, single-step Undo/Redo, and .kicad_pcb round-trip persistence on Panel-Power',
    async () => {
      const snapshot = loadPanelPowerSnapshot();
      const adapter = new MockEngineAdapter({ kind: 'pcb' });
      await adapter.boot(snapshot.files, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');

      const scenes: Pcb3dSceneSnapshot[] = [];
      adapter.on('pcb3dSceneChanged', ({ scene }) => scenes.push(scene));

      const initialScene = adapter.getPcb3dScene()!;
      const c14Init = initialScene.footprints.find((fp) => fp.ref === 'C14')!;
      const c16Init = initialScene.footprints.find((fp) => fp.ref === 'C16')!;

      // 1) Atomic multi-footprint move
      await adapter.moveItems([
        { id: c14Init.id, xMm: c14Init.xMm + 5, yMm: c14Init.yMm - 2 },
        { id: c16Init.id, xMm: c16Init.xMm - 3, yMm: c16Init.yMm + 4 },
      ]);
      expect(adapter.canUndo()).toBe(true);
      let curScene = adapter.getPcb3dScene()!;
      expect(curScene.footprints.find((f) => f.id === c14Init.id)!.xMm).toBeCloseTo(c14Init.xMm + 5, 3);
      expect(curScene.footprints.find((f) => f.id === c16Init.id)!.xMm).toBeCloseTo(c16Init.xMm - 3, 3);

      // Single-step Undo reverts BOTH moves at once
      await adapter.undo();
      curScene = adapter.getPcb3dScene()!;
      expect(curScene.footprints.find((f) => f.id === c14Init.id)!.xMm).toBeCloseTo(c14Init.xMm, 3);
      expect(curScene.footprints.find((f) => f.id === c16Init.id)!.xMm).toBeCloseTo(c16Init.xMm, 3);
      expect(adapter.canRedo()).toBe(true);
      await adapter.redo();

      // 2) Rotation updates footprint angle AND child pad angles
      await adapter.transformFootprints([{ id: c14Init.id, deltaAngleDeg: 45 }]);
      const c14Rotated = adapter.getPcb3dScene()!.footprints.find((f) => f.id === c14Init.id)!;
      expect(c14Rotated.angleDeg).toBeCloseTo(45, 3);
      expect(c14Rotated.pads[0].angleDeg).toBeCloseTo((c14Init.pads[0].angleDeg + 45) % 360, 3);
      expect(c14Rotated.pads[0].xMm).toBeCloseTo(c14Init.pads[0].xMm, 4);
      expect(c14Rotated.pads[0].yMm).toBeCloseTo(c14Init.pads[0].yMm, 4);

      // 3) Flip Top <-> Bottom idempotency on C14 (F.Cu -> B.Cu -> F.Cu)
      await adapter.transformFootprints([{ id: c14Init.id, flipSide: true }]);
      const c14Flipped = adapter.getPcb3dScene()!.footprints.find((f) => f.id === c14Init.id)!;
      expect(c14Flipped.layer).toBe('B.Cu');
      expect(c14Flipped.angleDeg).toBeCloseTo(135, 3);
      expect(c14Flipped.pads[0].layers).toEqual(['B.Cu', 'B.Mask', 'B.Paste']);
      expect(c14Flipped.graphics.every((g) => g.layer.startsWith('B.'))).toBe(true);

      // Flip back
      await adapter.transformFootprints([{ id: c14Init.id, flipSide: true }]);
      const c14Restored = adapter.getPcb3dScene()!.footprints.find((f) => f.id === c14Init.id)!;
      expect(c14Restored.layer).toBe('F.Cu');
      expect(c14Restored.angleDeg).toBeCloseTo(45, 3);
      expect(c14Restored.pads[0].layers).toEqual(c14Init.pads[0].layers);
      expect(c14Restored.pads[0].angleDeg).toBeCloseTo(c14Rotated.pads[0].angleDeg, 3);
      expect(c14Restored.graphics).toEqual(c14Init.graphics);

      // 4) Model transform + Properties sync on UG1
      const ug1 = adapter.getPcb3dScene()!.footprints.find((f) => f.ref === 'UG1')!;
      await adapter.select([ug1.id]);
      const ug1Props = await adapter.getProperties('selection');
      const modelGroup = ug1Props.groups.find((g) => g.id === 'model3d')!;
      expect(modelGroup).toBeDefined();
      expect(modelGroup.fields.find((f) => f.id === 'modelOffsetX')?.value).toBeCloseTo(7.6, 3);
      expect(modelGroup.fields.find((f) => f.id === 'modelOffsetY')?.value).toBeCloseTo(-14, 3);
      expect(modelGroup.fields.find((f) => f.id === 'modelOffsetZ')?.value).toBeCloseTo(0, 3);

      await adapter.setProperty('modelOffsetX', 8.2, 'selection');
      await adapter.setModelTransform({
        footprintId: ug1.id,
        modelIndex: 0,
        rotateDeg: { z: 180 },
        scale: { x: 1.1, y: 1.1, z: 1.1 },
      });

      // Flip C14 one final time and save to verify persistence round-trip
      await adapter.transformFootprints([{ id: c14Init.id, flipSide: true }]);
      const deltas = await adapter.save();
      const savedBytes = deltas.find((d) => d.path === 'panel-bp.kicad_pcb')?.bytes;
      expect(savedBytes).toBeDefined();
      const savedText = decodeUtf8(savedBytes!);
      expect(savedText).toContain('(embedded_files');
      expect(savedText).toContain('(path "/13fdd2b2-0081-47fa-99c4-b0a25977e3b2")');
      expect(savedText).toContain('(uuid "21a68632-c145-419b-aa27-e69959d0ef9a")');
      expect(savedText).toContain('(net "+12V")');
      expect(savedText).toContain('(justify mirror)');

      // Reboot fresh engine from saved bytes (isolated copy in memory)
      const savedFiles = new Map(snapshot.files);
      savedFiles.set('panel-bp.kicad_pcb', savedBytes!);
      const reloaded = new MockEngineAdapter({ kind: 'pcb' });
      await reloaded.boot(savedFiles, 'panel-bp.kicad_pcb', 'pcb', 'panel-bp.kicad_pro');
      const reloadedScene = reloaded.getPcb3dScene()!;
      expect(reloadedScene.footprints).toHaveLength(30);
      expect(reloadedScene.tracks).toHaveLength(76);
      expect(reloadedScene.vias).toHaveLength(20);
      expect(reloadedScene.zones).toHaveLength(7);

      const reloadedC14 = reloadedScene.footprints.find((f) => f.ref === 'C14')!;
      expect(reloadedC14.layer).toBe('B.Cu');
      expect(reloadedC14.xMm).toBeCloseTo(c14Init.xMm + 5, 3);
      expect(reloadedC14.yMm).toBeCloseTo(c14Init.yMm - 2, 3);
      expect(reloadedC14.angleDeg).toBeCloseTo(135, 3);
      expect(reloadedC14.pads[0].layers).toEqual(['B.Cu', 'B.Mask', 'B.Paste']);

      const reloadedUg1 = reloadedScene.footprints.find((f) => f.ref === 'UG1')!;
      expect(reloadedUg1.models[0].offsetMm.x).toBeCloseTo(8.2, 3);
      expect(reloadedUg1.models[0].rotateDeg.z).toBeCloseTo(180, 2);
      expect(reloadedUg1.models[0].scale.x).toBeCloseTo(1.1, 3);

      expect(scenes.length).toBeGreaterThan(0);
      adapter.dispose();
      reloaded.dispose();
    },
  );

  it('supports all 8 alignFootprints modes, grid/pad snap math, and Properties side/model3d multi-select', async () => {
    const pcbContent = `
      (kicad_pcb (version 20260206)
        (general (thickness 1.6))
        (footprint "R_0805" (layer "F.Cu") (uuid "fp-1") (at 10 10 0)
          (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS") (effects (font (size 1 1))))
          (property "Value" "10k" (at 0 0 0) (layer "F.Fab") (effects (font (size 1 1))))
          (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
          (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
          (model "R_0805.step" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))
        )
        (footprint "R_0805" (layer "F.Cu") (uuid "fp-2") (at 20 18 0)
          (property "Reference" "R2" (at 0 0 0) (layer "F.SilkS") (effects (font (size 1 1))))
          (property "Value" "10k" (at 0 0 0) (layer "F.Fab") (effects (font (size 1 1))))
          (pad "1" smd rect (at -1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
          (pad "2" smd rect (at 1 0) (size 1 1) (layers "F.Cu" "F.Mask"))
          (model "R_0805.step" (offset (xyz 1 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))
        )
        (footprint "R_0805" (layer "B.Cu") (uuid "fp-3") (at 34 28 0)
          (property "Reference" "R3" (at 0 0 0) (layer "B.SilkS") (effects (font (size 1 1)) (justify mirror)))
          (property "Value" "22k" (at 0 0 0) (layer "B.Fab") (effects (font (size 1 1)) (justify mirror)))
          (pad "1" smd rect (at -2 0) (size 2 2) (layers "B.Cu" "B.Mask"))
          (pad "2" smd rect (at 2 0) (size 2 2) (layers "B.Cu" "B.Mask"))
        )
      )`;

    const adapter = new MockEngineAdapter({ kind: 'pcb' });
    await adapter.boot(new Map([['test.kicad_pcb', encodeUtf8(pcbContent)]]), 'test.kicad_pcb', 'pcb');

    const ids = ['fp-1', 'fp-2', 'fp-3'];

    const getAabbs = (sc: Pcb3dSceneSnapshot) =>
      sc.footprints.map((fp) =>
        computeFootprintWorldAabb({
          ...fp,
          uuid: fp.id,
          shape: 'res',
          kind: 'Resistor',
          angle: fp.angleDeg,
          widthMm: 3,
          heightMm: 1,
          pads: fp.pads.map((p) => ({ ...p, angle: p.angleDeg })),
        }),
      );

    // Align Left -> all minX match fp-1 minX (8.5)
    await adapter.alignFootprints({ ids, mode: 'left' });
    let scene = adapter.getPcb3dScene()!;
    let aabbs = getAabbs(scene);
    expect(aabbs[0].minX).toBeCloseTo(8.5, 3);
    expect(aabbs[1].minX).toBeCloseTo(8.5, 3);
    expect(aabbs[2].minX).toBeCloseTo(8.5, 3);
    await adapter.undo();

    // Align Right, Top, Bottom, Center-X, Center-Y, Distribute-X, Distribute-Y
    for (const mode of [
      'right',
      'top',
      'bottom',
      'center-x',
      'center-y',
      'distribute-x',
      'distribute-y',
    ] as const) {
      await adapter.alignFootprints({ ids, mode });
      scene = adapter.getPcb3dScene()!;
      aabbs = getAabbs(scene);
      if (mode === 'right') {
        expect(aabbs[0].maxX).toBeCloseTo(37, 3);
        expect(aabbs[1].maxX).toBeCloseTo(37, 3);
        expect(aabbs[2].maxX).toBeCloseTo(37, 3);
      } else if (mode === 'top') {
        expect(aabbs[0].minY).toBeCloseTo(9.5, 3);
        expect(aabbs[1].minY).toBeCloseTo(9.5, 3);
        expect(aabbs[2].minY).toBeCloseTo(9.5, 3);
      } else if (mode === 'bottom') {
        expect(aabbs[0].maxY).toBeCloseTo(29, 3);
        expect(aabbs[1].maxY).toBeCloseTo(29, 3);
        expect(aabbs[2].maxY).toBeCloseTo(29, 3);
      } else if (mode === 'center-x') {
        expect(aabbs[0].centerX).toBeCloseTo(22.75, 3);
        expect(aabbs[1].centerX).toBeCloseTo(22.75, 3);
        expect(aabbs[2].centerX).toBeCloseTo(22.75, 3);
      } else if (mode === 'center-y') {
        expect(aabbs[0].centerY).toBeCloseTo(19.25, 3);
        expect(aabbs[1].centerY).toBeCloseTo(19.25, 3);
        expect(aabbs[2].centerY).toBeCloseTo(19.25, 3);
      } else if (mode === 'distribute-x') {
        const xs = aabbs.map((a) => a.centerX).sort((a, b) => a - b);
        expect(xs[1] - xs[0]).toBeCloseTo(xs[2] - xs[1], 2);
      } else if (mode === 'distribute-y') {
        const ys = aabbs.map((a) => a.centerY).sort((a, b) => a - b);
        expect(ys[1] - ys[0]).toBeCloseTo(ys[2] - ys[1], 2);
      }
      await adapter.undo();
    }

    // Pad snap takes priority over grid snap within threshold
    const parsed = parsePcbAst(parseSExpr(pcbContent)!);
    // fp-1 pad 2 is at (11, 10); fp-2 pad 1 is at (19, 18).
    // Moving fp-1 by rawDx = 7.85, rawDy = 7.9 puts fp-1 pad 2 at (18.85, 17.9), distance ~0.18mm to fp-2 pad 1 (19, 18).
    const padSnapRes = snapDragDelta(parsed.model.items, ['fp-1'], 7.85, 7.9, {
      snapToGrid: true,
      snapToPads: true,
      gridStepMm: 0.5,
      padSnapThresholdMm: 0.4,
    });
    expect(padSnapRes.snappedTo).toBe('pad');
    expect(padSnapRes.dxMm).toBeCloseTo(8, 3);
    expect(padSnapRes.dyMm).toBeCloseTo(8, 3);
    expect(padSnapRes.guideLines.length).toBeGreaterThan(0);

    // Grid snap when snapToPads is false
    const gridSnapRes = snapDragDelta(parsed.model.items, ['fp-1'], 1.24, 2.76, {
      snapToGrid: true,
      snapToPads: false,
      gridStepMm: 0.5,
    });
    expect(gridSnapRes.snappedTo).toBe('grid');
    expect(gridSnapRes.dxMm).toBeCloseTo(1, 3);
    expect(gridSnapRes.dyMm).toBeCloseTo(3, 3);

    // Properties: side flip & multi-select mixed detection
    await adapter.select(['fp-1', 'fp-2', 'fp-3']);
    const multiProps = await adapter.getProperties('selection');
    const sideField = multiProps.groups.find((g) => g.id === 'position')!.fields.find((f) => f.id === 'side')!;
    expect(sideField.mixed).toBe(true);
    const modelGroup = multiProps.groups.find((g) => g.id === 'model3d')!;
    expect(modelGroup.fields.find((f) => f.id === 'modelOffsetX')?.mixed).toBe(true);

    // Changing 'side' on fp-1 invokes full KiCad flip
    await adapter.select(['fp-1']);
    await adapter.setProperty('side', 'B.Cu', 'selection');
    const fp1Flipped = adapter.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-1')!;
    expect(fp1Flipped.layer).toBe('B.Cu');
    expect(fp1Flipped.angleDeg).toBe(180);
    expect(fp1Flipped.pads[0].layers).toEqual(['B.Cu', 'B.Mask']);

    // setModelTransform on fp-3 (which had no model in baseAst) creates synthetic slot 0 cleanly without crash
    await adapter.setModelTransform({ footprintId: 'fp-3', modelIndex: 0, offsetMm: { z: 0.25 } });
    const fp3Model = adapter.getPcb3dScene()!.footprints.find((f) => f.id === 'fp-3')!.models[0];
    expect(fp3Model.offsetMm.z).toBeCloseTo(0.25, 3);

    adapter.dispose();
  });

  it('performs bidirectional SCH <-> PCB cross-probing by Reference fallback (Atlas Control) and UUID (Panel-Power)', async () => {
    const services: WorkspaceServices = {
      engineFactory: (kind) => createEngineAdapter('mock', { kind }),
      workspaceProviders: [],
      libraryProviders: [],
    };
    const store = useWorkspaceStore.getState();
    store.registerServices(services);

    // 1) Atlas Control (Reference fallback + multi-sheet schematic)
    const demo = new DemoProvider();
    const atlasSnap = await demo.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });
    const atlasEntry = await store.openProject(atlasSnap);
    const pcbDoc = atlasEntry.documents.find((d) => d.kind === 'pcb')!;
    const pcbEngine = (await store.openDocument(pcbDoc))!;

    const focusEvents: Array<{ xMm: number; yMm: number; itemIds?: string[] }> = [];
    const c1Fp = pcbEngine.getOutline().find((o) => o.ref === 'C1')!;
    await pcbEngine.crossProbeToCounterpart([c1Fp.id], '+3V3');

    // Wait for async cross-probe handler
    await new Promise((r) => setTimeout(r, 40));
    const afterSchState = useWorkspaceStore.getState();
    const activeTab = afterSchState.tabs.find((t) => t.id === afterSchState.activeTabId)!;
    expect(activeTab.kind).toBe('sch');
    const schEngine = afterSchState.engines.get(activeTab.id)!;
    const selectedSch = schEngine.getOutline().filter((o) => o.selected);
    expect(selectedSch.some((o) => o.ref === 'C1')).toBe(true);

    // Listen for viewportFocus on PCB engine when probing back SCH -> PCB
    pcbEngine.on('viewportFocus', (ev) => focusEvents.push(ev));
    await schEngine.crossProbeToCounterpart([selectedSch[0].id], '+3V3');
    await new Promise((r) => setTimeout(r, 40));
    const afterPcbState = useWorkspaceStore.getState();
    expect(afterPcbState.tabs.find((t) => t.id === afterPcbState.activeTabId)?.kind).toBe('pcb');
    expect(pcbEngine.getOutline().some((o) => o.ref === 'C1' && o.selected)).toBe(true);
    expect(focusEvents.length).toBeGreaterThan(0);

    // 2) Panel-Power (UUID via schematicPath)
    if (hasPanelPowerFixture) {
      const panelSnap = loadPanelPowerSnapshot();
      const panelEntry = await useWorkspaceStore.getState().openProject(panelSnap);
      const panelPcbDoc = panelEntry.documents.find((d) => d.kind === 'pcb')!;
      const panelSchDoc = panelEntry.documents.find((d) => d.kind === 'sch')!;
      const panelPcbEngine = (await useWorkspaceStore.getState().openDocument(panelPcbDoc))!;
      const panelSchEngine = (await useWorkspaceStore.getState().openDocument(panelSchDoc))!;

      const panelPcbFocus: Array<{ xMm: number; yMm: number; itemIds?: string[] }> = [];
      panelPcbEngine.on('viewportFocus', (ev) => panelPcbFocus.push(ev));

      // Cross-probe C14 from PCB -> SCH via UUID
      const c14Pcb = panelPcbEngine.getOutline().find((o) => o.ref === 'C14')!;
      await panelPcbEngine.crossProbeToCounterpart([c14Pcb.id], '+12V');
      await new Promise((r) => setTimeout(r, 40));
      const c14Sch = panelSchEngine.getOutline().find((o) => o.ref === 'C14');
      expect(c14Sch?.selected).toBe(true);
      expect(c14Sch?.id).toBe('13fdd2b2-0081-47fa-99c4-b0a25977e3b2');

      // Cross-probe C14 back from SCH -> PCB via schematicPath tail UUID
      await panelSchEngine.crossProbeToCounterpart([c14Sch!.id], '+12V');
      await new Promise((r) => setTimeout(r, 40));
      expect(panelPcbEngine.getOutline().find((o) => o.ref === 'C14')?.selected).toBe(true);
      expect(panelPcbFocus.length).toBeGreaterThan(0);
    }

    // Confirm MockEngineAdapter satisfies EngineAdapter optional methods cleanly
    const typedCheck: EngineAdapter = pcbEngine;
    expect(typeof typedCheck.getPcb3dScene).toBe('function');
  });
});
