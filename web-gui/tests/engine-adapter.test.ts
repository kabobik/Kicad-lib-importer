import { describe, expect, it } from 'vitest';
import type { EditorKind, KiCadLibraryPayload } from '@kicad-web-gui/protocol';
import {
  MockEngineAdapter,
  WasmRuntimeUnavailableError,
  createEngineAdapter,
  decodeUtf8,
  encodeUtf8,
  parsePcbAst,
  parseSExpr,
  parseSchematicAst,
  serializeSceneToSExpr,
} from '@kicad-web-gui/engine-wasm';
import { DemoProvider, NewProjectProvider } from '@kicad-web-gui/providers';

const enc = new TextEncoder();
const dec = new TextDecoder();

describe('MockEngineAdapter and EngineAdapter contract', () => {
  it('boots cleanly across all 4 EditorKinds (sch, pcb, sym, fp)', async () => {
    const demo = new DemoProvider();
    const snapshot = await demo.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });

    const cases: Array<{ kind: EditorKind; path: string; expectLayers: boolean }> = [
      { kind: 'sch', path: 'control.kicad_sch', expectLayers: false },
      { kind: 'pcb', path: 'atlas.kicad_pcb', expectLayers: true },
      { kind: 'sym', path: 'MCU.kicad_sym', expectLayers: false },
      { kind: 'fp', path: 'LQFP-48.kicad_mod', expectLayers: true },
    ];

    for (const c of cases) {
      const adapter = createEngineAdapter('mock', { kind: c.kind });
      const readyEvents: string[] = [];
      adapter.on('ready', ({ documentPath }) => readyEvents.push(documentPath));

      await adapter.boot(snapshot.files, c.path, c.kind, snapshot.ref.manifestPath);
      expect(adapter.ready).toBe(true);
      expect(adapter.kind).toBe(c.kind);
      expect(readyEvents).toEqual([c.path]);

      const appearance = await adapter.getAppearance();
      expect(appearance.editorKind).toBe(c.kind);
      expect(appearance.supportsLayers).toBe(c.expectLayers);
      expect(adapter.getOutline().length).toBeGreaterThan(0);

      adapter.dispose();
      expect(adapter.ready).toBe(false);
    }
  });

  it('enforces strict parse-over-fallback precedence for valid empty KiCad files', async () => {
    const newProj = new NewProjectProvider().createProjectSnapshot('BlankBoard');
    const schPath = 'BlankBoard.kicad_sch';
    const pcbPath = 'BlankBoard.kicad_pcb';

    const schEngine = new MockEngineAdapter({ kind: 'sch' });
    await schEngine.boot(newProj.files, schPath, 'sch', newProj.ref.manifestPath);
    expect(schEngine.getOutline()).toEqual([]);
    const schProps = await schEngine.getProperties();
    expect(schProps.target).toBe('document');
    expect(schProps.title).toBe('BlankBoard.kicad_sch');
    schEngine.dispose();

    const pcbEngine = new MockEngineAdapter({ kind: 'pcb' });
    await pcbEngine.boot(newProj.files, pcbPath, 'pcb', newProj.ref.manifestPath);
    expect(pcbEngine.getOutline()).toEqual([]);
    pcbEngine.dispose();
  });

  it('supports selection, multi-selection mixed:true, document/selection/tool targets, undo/redo, save and syncFile', async () => {
    const demo = new DemoProvider();
    const snapshot = await demo.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });

    const adapter = new MockEngineAdapter({ kind: 'sch' });
    await adapter.boot(snapshot.files, 'power.kicad_sch', 'sch', snapshot.ref.manifestPath);

    // Document target when selection cleared
    await adapter.select([]);
    const docCtx = await adapter.getProperties('document');
    expect(docCtx.target).toBe('document');
    const docGroup = docCtx.groups.find((g) => g.id === 'document')!;
    expect(docGroup.fields.some((f) => f.id === 'title')).toBe(true);

    // Tool target & tool param mutation
    await adapter.setTool('line');
    const toolCtx = await adapter.getProperties('tool');
    expect(toolCtx.target).toBe('tool');
    await adapter.setToolParam('wireWidthMm', 0.32);
    const toolParams = await adapter.getToolParams();
    expect(toolParams.find((p) => p.id === 'wireWidthMm')?.value).toBe(0.32);
    await adapter.cancelTool();
    expect(adapter.getStatus().activeTool).toBe('select');

    // Multi-selection mixed detection (R5 = 1 kΩ vs C1 = 1 µF)
    const outline = adapter.getOutline();
    const r5 = outline.find((o) => o.ref === 'R5')!;
    const c1 = outline.find((o) => o.ref === 'C1')!;
    expect(r5).toBeDefined();
    expect(c1).toBeDefined();

    await adapter.select([r5.id, c1.id]);
    const multiCtx = await adapter.getProperties('selection');
    expect(multiCtx.target).toBe('selection');
    const propGroup = multiCtx.groups.find((g) => g.id === 'properties')!;
    const valueField = propGroup.fields.find((f) => f.id === 'value')!;
    expect(valueField.mixed).toBe(true);

    // Single selection edit + undo + redo
    await adapter.select([r5.id]);
    await adapter.setProperty('value', '4.7 kΩ', 'selection');
    expect(adapter.isDirty()).toBe(true);
    expect(adapter.canUndo()).toBe(true);
    expect(adapter.getOutline().find((o) => o.id === r5.id)?.value).toBe('4.7 kΩ');

    await adapter.undo();
    expect(adapter.getOutline().find((o) => o.id === r5.id)?.value).toBe('1 kΩ');
    expect(adapter.canRedo()).toBe(true);

    await adapter.redo();
    expect(adapter.getOutline().find((o) => o.id === r5.id)?.value).toBe('4.7 kΩ');

    // syncFile on .kicad_pro preserves active undo/redo & dirty state
    await adapter.syncFile('atlas-control.kicad_pro', enc.encode('{"meta":{"version":3}}'));
    expect(adapter.canUndo()).toBe(true);
    expect(adapter.isDirty()).toBe(true);

    const deltas = await adapter.save();
    expect(deltas.some((d) => d.path === 'power.kicad_sch')).toBe(true);
    const savedDelta = deltas.find((d) => d.path === 'power.kicad_sch')!;
    expect(dec.decode(savedDelta.bytes!)).toContain('4.7 kΩ');
    expect(adapter.isDirty()).toBe(false);

    adapter.dispose();
  });

  it('navigates hierarchical sheets with colliding parent paths and resolves per-instance refs (R201 vs R301)', async () => {
    const demo = new DemoProvider();
    const snapshot = await demo.openProject({
      providerId: 'demo',
      id: 'complex-hierarchy',
      name: 'Complex Hierarchy',
    });

    const adapter = new MockEngineAdapter({ kind: 'sch' });
    await adapter.boot(
      snapshot.files,
      'complex_hierarchy.kicad_sch',
      'sch',
      snapshot.ref.manifestPath,
    );

    const tree = await adapter.getSheetTree();
    expect(tree.length).toBe(1);
    const children = tree[0].children;
    expect(children.length).toBe(2);
    expect(children[0].instancePath).not.toBe(children[1].instancePath);
    expect(children[0].file).toBe('ampli_ht.kicad_sch');
    expect(children[1].file).toBe('ampli_ht.kicad_sch');

    const verticalNode = children.find((n) => n.name === 'ampli_ht_vertical')!;
    const horizontalNode = children.find((n) => n.name === 'ampli_ht_horizontal')!;

    await adapter.enterSheet(verticalNode.instancePath);
    expect(adapter.getOutline().some((o) => o.ref === 'R201')).toBe(true);
    expect(adapter.getOutline().some((o) => o.ref === 'R301')).toBe(false);

    await adapter.enterSheet(horizontalNode.instancePath);
    expect(adapter.getOutline().some((o) => o.ref === 'R301')).toBe(true);
    expect(adapter.getOutline().some((o) => o.ref === 'R201')).toBe(false);

    // Editing a shared value propagates across both instances while keeping instance refs distinct
    const r301 = adapter.getOutline().find((o) => o.ref === 'R301')!;
    await adapter.select([r301.id]);
    await adapter.setProperty('value', '47K', 'selection');

    await adapter.enterSheet(verticalNode.instancePath);
    const r201 = adapter.getOutline().find((o) => o.ref === 'R201')!;
    expect(r201.value).toBe('47K');

    adapter.dispose();
  });

  it('supports appearance controls across all 4 modes including Pads opacity and inactiveLayerMode', async () => {
    const demo = new DemoProvider();
    const snapshot = await demo.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });

    // PCB appearance: layers, activeLayer, inactiveLayerMode, objects, nets
    const pcb = new MockEngineAdapter({ kind: 'pcb' });
    await pcb.boot(snapshot.files, 'atlas.kicad_pcb', 'pcb', snapshot.ref.manifestPath);
    await pcb.setActiveLayer('B.Cu');
    await pcb.setLayerVisible('F.SilkS', false);
    for (const mode of ['normal', 'dim', 'hide'] as const) {
      await pcb.setInactiveLayerMode(mode);
      expect((await pcb.getAppearance()).inactiveLayerMode).toBe(mode);
    }
    await pcb.setObjectVisible('vias', false);
    await pcb.setNetAppearance('+3V3', { color: '#ff5500', ratsnestVisible: false });
    const pcbState = await pcb.getAppearance();
    expect(pcbState.activeLayerId).toBe('B.Cu');
    expect(pcbState.layers.find((l) => l.id === 'F.SilkS')?.visible).toBe(false);
    expect(pcbState.objects.find((o) => o.id === 'vias')?.visible).toBe(false);
    expect(pcbState.nets.find((n) => n.name === '+3V3')?.color).toBe('#ff5500');
    pcb.dispose();

    // Footprint appearance: Pads opacity
    const fp = new MockEngineAdapter({ kind: 'fp' });
    await fp.boot(snapshot.files, 'LQFP-48.kicad_mod', 'fp', snapshot.ref.manifestPath);
    const fpInit = await fp.getAppearance();
    expect(fpInit.supportsOpacity).toBe(true);
    expect(fpInit.objects.find((o) => o.id === 'pads')?.opacity).toBe(80);
    await fp.setObjectOpacity('pads', 45);
    expect((await fp.getAppearance()).objects.find((o) => o.id === 'pads')?.opacity).toBe(45);
    fp.dispose();

    // Schematic & Symbol appearance
    const sch = new MockEngineAdapter({ kind: 'sch' });
    await sch.boot(snapshot.files, 'control.kicad_sch', 'sch', snapshot.ref.manifestPath);
    await sch.setObjectVisible('ercWarnings', false);
    expect((await sch.getAppearance()).objects.find((o) => o.id === 'ercWarnings')?.visible).toBe(
      false,
    );
    sch.dispose();

    const sym = new MockEngineAdapter({ kind: 'sym' });
    await sym.boot(snapshot.files, 'MCU.kicad_sym', 'sym', snapshot.ref.manifestPath);
    await sym.setObjectVisible('pinTypes', false);
    expect((await sym.getAppearance()).objects.find((o) => o.id === 'pinTypes')?.visible).toBe(
      false,
    );
    sym.dispose();
  });

  it('handles nets, cross-probing, screenToWorldMm, placement, ERC/DRC markers, and non-blocking concurrent calls', async () => {
    const demo = new DemoProvider();
    const snapshot = await demo.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });

    const sch = new MockEngineAdapter({ kind: 'sch' });
    await sch.boot(snapshot.files, 'power.kicad_sch', 'sch', snapshot.ref.manifestPath);

    const crossProbes: Array<{ targetKind: EditorKind; itemIds: string[]; netName?: string }> = [];
    sch.on('crossProbe', (payload) => crossProbes.push(payload));

    const world = sch.screenToWorldMm(400, 300);
    expect(world).not.toBeNull();
    expect(Number.isFinite(world!.x)).toBe(true);
    expect(Number.isFinite(world!.y)).toBe(true);

    const payload: KiCadLibraryPayload = {
      recordId: 'LibSql:MBRD835LG',
      name: 'MBRD835LG',
      refPrefix: 'D',
      symbolLibId: 'Device:D_Schottky',
      footprintLibId: 'Package_TO_SOT_SMD:TO-252-3_TabPin2',
      fields: { Description: 'Schottky Diode' },
    };

    const beforeCount = sch.getOutline().length;
    await sch.placeSymbol(payload, world!);
    expect(sch.getOutline().length).toBe(beforeCount + 1);
    const placed = sch.getOutline().find((o) => o.value === 'MBRD835LG');
    expect(placed).toBeDefined();
    expect(placed?.ref.startsWith('D')).toBe(true);

    // Concurrent non-blocking queries resolve cleanly together
    const [nets, ercMarkers, appearance] = await Promise.all([
      sch.getNets(),
      sch.runERC(),
      sch.getAppearance(),
    ]);
    expect(nets.some((n) => n.name === '+3V3')).toBe(true);
    expect(ercMarkers.length).toBeGreaterThan(0);
    expect(appearance.editorKind).toBe('sch');

    await sch.focusMarker(ercMarkers[0].id);
    await sch.crossProbeToCounterpart([placed!.id], '+3V3');
    expect(crossProbes).toEqual([
      {
        targetKind: 'pcb',
        documentPath: 'atlas.kicad_pcb',
        itemIds: [placed!.id],
        netName: '+3V3',
      },
    ]);
    sch.dispose();

    const pcb = new MockEngineAdapter({ kind: 'pcb' });
    await pcb.boot(snapshot.files, 'atlas.kicad_pcb', 'pcb', snapshot.ref.manifestPath);
    const pcbBefore = pcb.getOutline().length;
    await pcb.placeFootprint(payload, { x: 120, y: 95 });
    expect(pcb.getOutline().length).toBe(pcbBefore + 1);
    const drcMarkers = await pcb.runDRC();
    expect(drcMarkers.length).toBeGreaterThan(0);
    expect(pcb.getMarkers().length).toBe(drcMarkers.length);
    await pcb.focusMarker(drcMarkers[0].id);
    pcb.dispose();
  });

  it('rejects wasm mode cleanly with WasmRuntimeUnavailableError without legacy external CDN', () => {
    const forbiddenVendor = ['pcb', 'jam'].join('');
    let caught: unknown;
    try {
      createEngineAdapter('wasm');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WasmRuntimeUnavailableError);
    expect((caught as Error).message.toLowerCase()).not.toContain(forbiddenVendor);
  });

  it('does not duplicate footprints, vias, or pads across save() and fresh reboot on Atlas Control', async () => {
    const demo = new DemoProvider();
    const snapshot = await demo.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });

    // PCB footprints + vias round-trip without duplication
    const pcb1 = new MockEngineAdapter({ kind: 'pcb' });
    await pcb1.boot(snapshot.files, 'atlas.kicad_pcb', 'pcb', snapshot.ref.manifestPath);
    const initialOutline = pcb1.getOutline();
    const u1 = initialOutline.find((o) => o.ref === 'U1')!;
    const via1 = initialOutline.find((o) => o.kind === 'Via')!;
    expect(u1).toBeDefined();
    expect(via1).toBeDefined();

    await pcb1.select([u1.id]);
    await pcb1.setProperty('value', 'STM32F072-REV2', 'selection');
    await pcb1.select([via1.id]);
    await pcb1.setProperty('x', 130.5, 'selection');

    const pcbDeltas = await pcb1.save();
    expect(pcbDeltas.some((d) => d.path === 'atlas.kicad_pcb')).toBe(true);
    const updatedPcbFiles = new Map(snapshot.files);
    for (const d of pcbDeltas) {
      if (d.bytes) updatedPcbFiles.set(d.path, d.bytes);
    }
    pcb1.dispose();

    const pcb2 = new MockEngineAdapter({ kind: 'pcb' });
    await pcb2.boot(updatedPcbFiles, 'atlas.kicad_pcb', 'pcb', snapshot.ref.manifestPath);
    expect(pcb2.getOutline().length).toBe(initialOutline.length);
    expect(pcb2.getOutline().find((o) => o.ref === 'U1')?.value).toBe('STM32F072-REV2');
    pcb2.dispose();

    // Footprint pads round-trip without duplication
    const fp1 = new MockEngineAdapter({ kind: 'fp' });
    await fp1.boot(snapshot.files, 'LQFP-48.kicad_mod', 'fp', snapshot.ref.manifestPath);
    const initialFpOutline = fp1.getOutline();
    const pad1 = initialFpOutline.find((o) => o.ref === '1')!;
    expect(pad1).toBeDefined();
    await fp1.select([pad1.id]);
    await fp1.setProperty('x', -4.25, 'selection');

    const fpDeltas = await fp1.save();
    const updatedFpFiles = new Map(snapshot.files);
    for (const d of fpDeltas) {
      if (d.bytes) updatedFpFiles.set(d.path, d.bytes);
    }
    fp1.dispose();

    const fp2 = new MockEngineAdapter({ kind: 'fp' });
    await fp2.boot(updatedFpFiles, 'LQFP-48.kicad_mod', 'fp', snapshot.ref.manifestPath);
    expect(fp2.getOutline().length).toBe(initialFpOutline.length);
    fp2.dispose();
  });

  it('persists deleted or edited parsed wires and segments in serialized output even with zero user- lines', () => {
    const schText =
      '(kicad_sch (version 20260306) (uuid "root") (wire (pts (xy 10 10) (xy 20 10)) (stroke (width 0) (type default))))';
    const schAst = parseSExpr(schText)!;
    const parsedSch = parseSchematicAst(schAst);
    expect(parsedSch.model.lines).toHaveLength(1);
    // Delete the parsed wire without adding any 'user-' line
    parsedSch.model.lines = [];
    const serializedSch = decodeUtf8(serializeSceneToSExpr('sch', parsedSch.model, schAst, '/'));
    expect(serializedSch).not.toContain('(wire');

    const pcbText =
      '(kicad_pcb (version 20260206) (net 1 "+3V3") (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1)))';
    const pcbAst = parseSExpr(pcbText)!;
    const parsedPcb = parsePcbAst(pcbAst);
    expect(parsedPcb.model.lines).toHaveLength(1);
    // Edit parsed segment coordinates without any 'user-' prefix
    parsedPcb.model.lines[0].pointsMm = [
      [12, 12],
      [25, 12],
    ];
    const serializedPcb = decodeUtf8(serializeSceneToSExpr('pcb', parsedPcb.model, pcbAst, '/'));
    expect(serializedPcb).toContain('(start 12 12)');
    expect(serializedPcb).not.toContain('(start 10 10)');
  });

  it('invalidates non-active subsheet cache on syncFile so re-entering subsheet loads updated geometry', async () => {
    const demo = new DemoProvider();
    const snapshot = await demo.openProject({
      providerId: 'demo',
      id: 'atlas-control',
      name: 'Atlas Control',
    });

    const adapter = new MockEngineAdapter({ kind: 'sch' });
    await adapter.boot(snapshot.files, 'control.kicad_sch', 'sch', snapshot.ref.manifestPath);

    const tree = await adapter.getSheetTree();
    const powerNode = tree[0].children.find((n) => n.file === 'power.kicad_sch')!;
    const controlNode = tree[0];

    // Enter power subsheet first so its model gets cached in modelByFile
    await adapter.enterSheet(powerNode.instancePath);
    expect(adapter.getOutline().some((o) => o.ref === 'R5')).toBe(true);

    // Return to root sheet
    await adapter.enterSheet(controlNode.instancePath);

    // Sync updated power.kicad_sch while on control.kicad_sch
    const updatedPower = dec
      .decode(snapshot.files.get('power.kicad_sch')!)
      .replace('(property "Value" "1 kΩ"', '(property "Value" "2.2 kΩ"');
    await adapter.syncFile('power.kicad_sch', encodeUtf8(updatedPower));

    // Re-enter power subsheet and confirm fresh geometry is loaded
    await adapter.enterSheet(powerNode.instancePath);
    expect(adapter.getOutline().find((o) => o.ref === 'R5')?.value).toBe('2.2 kΩ');

    adapter.dispose();
  });
});
