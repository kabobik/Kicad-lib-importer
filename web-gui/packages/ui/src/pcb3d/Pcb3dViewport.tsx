import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import type {
  AppearanceState,
  Pcb3dSceneSnapshot,
  PcbFootprintTransformOp,
  PcbModelTransformUpdate,
} from '@kicad-web-gui/protocol';
import {
  buildBoardSceneObjects,
  disposeThreeObjectTree,
  type BuiltBoardScene,
} from './board-mesh';
import {
  computeBoardBoundsMm,
  computeSelectionCentroidMm,
  degToRad,
  intersectRayWithHorizontalPlane,
  kicadModelSpecToThreeTransform,
  localToWorldMm,
  normalizeAngleDeg,
  roundMm,
  sideSurfaceY,
  snapPcb3dDragDelta,
} from './coords';
import {
  buildGizmoOverlay,
  buildSnapGuidesGroup,
  computeBoardRotationDeltaDeg,
  computeModelGizmoFrame,
  computeModelTransformFromAxisDrag,
  getActiveModelForFootprint,
  intersectRayWithPlaneNormal,
  projectRayOntoAxis,
  computeSignedAngleAroundAxisRad,
  type BuiltGizmoOverlay,
  type GizmoAxis,
  type Pcb3dToolMode,
} from './gizmo-controller';
import type { ModelBytesResolver } from './model-geometry';

export type Pcb3dCameraPreset = 'top' | 'bottom' | 'iso' | 'fit';

export interface Pcb3dViewportHandle {
  setCameraPreset: (preset: Pcb3dCameraPreset) => void;
  zoomBy: (factor: number) => void;
  zoomFit: () => void;
  focusPoints: (pointsMm: ReadonlyArray<{ xMm: number; yMm: number }>) => void;
  getZoom: () => number;
}

export interface Pcb3dViewportProps {
  scene: Pcb3dSceneSnapshot;
  appearance?: AppearanceState | null;
  toolMode?: Pcb3dToolMode;
  snapToGrid?: boolean;
  snapToPads?: boolean;
  selectedModelIndex?: number;
  resolveModelBytes?: ModelBytesResolver;
  onSelect?: (ids: string[]) => void | Promise<void>;
  onMoveFootprints?: (moves: Array<{ id: string; xMm: number; yMm: number }>) => void | Promise<void>;
  onTransformFootprints?: (ops: PcbFootprintTransformOp[]) => void | Promise<void>;
  onSetModelTransform?: (update: PcbModelTransformUpdate) => void | Promise<void>;
  onZoomChange?: (zoom: number) => void;
  onHoverCoords?: (coordsMm: { x: number; y: number } | null) => void;
  onContextLostChange?: (lost: boolean) => void;
  className?: string;
}

interface DebugScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
  centerX: number;
  centerY: number;
  visible: boolean;
}

interface DebugHandleScreenPos {
  x: number;
  y: number;
  visible: boolean;
}

export interface Pcb3dDebugApi {
  getFootprintScreenRect: (refOrId: string) => DebugScreenRect | null;
  getGizmoHandleScreenPos: (axis: GizmoAxis) => DebugHandleScreenPos | null;
  getState: () => {
    documentPath: string;
    footprintCount: number;
    selectedIds: string[];
    toolMode: Pcb3dToolMode;
    cameraPreset: Pcb3dCameraPreset;
    zoom: number;
    contextLost: boolean;
  };
}

declare global {
  interface Window {
    __kicadPcb3dDebug?: Pcb3dDebugApi;
  }
}

type DragSession =
  | {
      kind: 'board-move';
      moved: boolean;
      shiftKey: boolean;
      clickedFpId: string;
      startClientX: number;
      startClientY: number;
      planeY: number;
      startHitMm: { xMm: number; yMm: number };
      dragIds: string[];
      initialPositions: Map<string, { xMm: number; yMm: number }>;
      lastMoves: Array<{ id: string; xMm: number; yMm: number }>;
    }
  | {
      kind: 'rotate-ring';
      moved: boolean;
      centerMm: { xMm: number; yMm: number };
      planeY: number;
      startHitMm: { xMm: number; yMm: number };
      initialFootprints: Array<{ id: string; xMm: number; yMm: number; angleDeg: number }>;
      lastOps: PcbFootprintTransformOp[];
    }
  | {
      kind: 'model-gizmo';
      mode: 'model-offset' | 'model-rotate' | 'model-scale';
      axis: GizmoAxis;
      footprintId: string;
      modelIndex: number;
      axisOriginWorld: THREE.Vector3;
      axisDirWorld: THREE.Vector3;
      startAxisScalar: number | null;
      startPlaneVec: THREE.Vector3 | null;
      baseModel: ReturnType<typeof getActiveModelForFootprint>;
      lastUpdate: PcbModelTransformUpdate | null;
    }
  | {
      kind: 'empty-click';
      moved: boolean;
      shiftKey: boolean;
      startClientX: number;
      startClientY: number;
    };

export const Pcb3dViewport = forwardRef<Pcb3dViewportHandle, Pcb3dViewportProps>(
  function Pcb3dViewport(
    {
      scene,
      appearance,
      toolMode = 'select-move',
      snapToGrid = true,
      snapToPads = true,
      selectedModelIndex,
      resolveModelBytes,
      onSelect,
      onMoveFootprints,
      onTransformFootprints,
      onSetModelTransform,
      onZoomChange,
      onHoverCoords,
      onContextLostChange,
      className,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [contextLost, setContextLost] = useState(false);

    // Keep latest props accessible inside WebGL / pointer handlers without tearing down renderer
    const propsRef = useRef({
      scene,
      appearance,
      toolMode,
      snapToGrid,
      snapToPads,
      selectedModelIndex,
      resolveModelBytes,
      onSelect,
      onMoveFootprints,
      onTransformFootprints,
      onSetModelTransform,
      onZoomChange,
      onHoverCoords,
      onContextLostChange,
    });
    propsRef.current = {
      scene,
      appearance,
      toolMode,
      snapToGrid,
      snapToPads,
      selectedModelIndex,
      resolveModelBytes,
      onSelect,
      onMoveFootprints,
      onTransformFootprints,
      onSetModelTransform,
      onZoomChange,
      onHoverCoords,
      onContextLostChange,
    };

    const threeRef = useRef<{
      renderer: THREE.WebGLRenderer;
      threeScene: THREE.Scene;
      camera: THREE.PerspectiveCamera;
      controls: OrbitControls;
      boardScene: BuiltBoardScene | null;
      gizmoOverlay: BuiltGizmoOverlay | null;
      snapGuidesGroup: THREE.Group | null;
      anchorCache: Map<string, boolean>;
      preset: Pcb3dCameraPreset;
      baseSpanMm: number;
      lastDocPath: string | null;
      drag: DragSession | null;
      contextLost: boolean;
    } | null>(null);

    const applyCameraPreset = useCallback((preset: Pcb3dCameraPreset) => {
      const ctx = threeRef.current;
      if (!ctx) return;
      const curScene = propsRef.current.scene;
      const bounds = computeBoardBoundsMm(curScene);
      const span = Math.max(20, Math.hypot(bounds.width, bounds.height));
      ctx.baseSpanMm = span;
      ctx.preset = preset;

      const dist = span * 1.18;
      ctx.controls.target.set(bounds.centerX, 0, bounds.centerY);

      if (preset === 'top') {
        ctx.camera.up.set(0, 1, 0);
        ctx.camera.position.set(bounds.centerX, dist, bounds.centerY + 0.01);
      } else if (preset === 'bottom') {
        ctx.camera.up.set(0, 1, 0);
        ctx.camera.position.set(bounds.centerX, -dist, bounds.centerY + 0.01);
      } else {
        ctx.camera.up.set(0, 1, 0);
        ctx.camera.position.set(
          bounds.centerX + span * 0.42,
          span * 0.92,
          bounds.centerY + span * 0.65,
        );
      }
      ctx.camera.lookAt(ctx.controls.target);
      ctx.controls.update();

      const curDist = ctx.camera.position.distanceTo(ctx.controls.target);
      const zoom = curDist > 1e-4 ? roundMm(ctx.baseSpanMm / curDist, 3) : 1;
      propsRef.current.onZoomChange?.(zoom);
    }, []);

    const zoomBy = useCallback((factor: number) => {
      const ctx = threeRef.current;
      if (!ctx || !Number.isFinite(factor) || factor <= 0) return;
      const offset = ctx.camera.position.clone().sub(ctx.controls.target);
      const nextLen = THREE.MathUtils.clamp(offset.length() / factor, 4, 1400);
      offset.setLength(nextLen);
      ctx.camera.position.copy(ctx.controls.target).add(offset);
      ctx.controls.update();
      const zoom = roundMm(ctx.baseSpanMm / nextLen, 3);
      propsRef.current.onZoomChange?.(zoom);
    }, []);

    const focusPoints = useCallback((pointsMm: ReadonlyArray<{ xMm: number; yMm: number }>) => {
      const ctx = threeRef.current;
      if (!ctx || pointsMm.length === 0) return;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of pointsMm) {
        if (p.xMm < minX) minX = p.xMm;
        if (p.yMm < minY) minY = p.yMm;
        if (p.xMm > maxX) maxX = p.xMm;
        if (p.yMm > maxY) maxY = p.yMm;
      }
      const cx = (minX + maxX) / 2;
      const cy = (minY + maxY) / 2;
      const delta = new THREE.Vector3(cx - ctx.controls.target.x, 0, cy - ctx.controls.target.z);
      ctx.controls.target.add(delta);
      ctx.camera.position.add(delta);
      const span = Math.max(8, Math.hypot(maxX - minX, maxY - minY));
      const offset = ctx.camera.position.clone().sub(ctx.controls.target);
      if (offset.length() > span * 4) {
        offset.setLength(Math.max(22, span * 2.4));
        ctx.camera.position.copy(ctx.controls.target).add(offset);
      }
      ctx.controls.update();
    }, []);

    const getZoom = useCallback(() => {
      const ctx = threeRef.current;
      if (!ctx) return 1;
      const d = ctx.camera.position.distanceTo(ctx.controls.target);
      return d > 1e-4 ? roundMm(ctx.baseSpanMm / d, 3) : 1;
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        setCameraPreset: applyCameraPreset,
        zoomBy,
        zoomFit: () => applyCameraPreset('fit'),
        focusPoints,
        getZoom,
      }),
      [applyCameraPreset, zoomBy, focusPoints, getZoom],
    );

    const rebuildGizmos = useCallback(() => {
      const ctx = threeRef.current;
      if (!ctx) return;
      if (ctx.gizmoOverlay) {
        ctx.threeScene.remove(ctx.gizmoOverlay.group);
        disposeThreeObjectTree(ctx.gizmoOverlay.group);
        ctx.gizmoOverlay = null;
      }
      const nextGizmo = buildGizmoOverlay(
        propsRef.current.scene,
        propsRef.current.toolMode,
        propsRef.current.selectedModelIndex,
      );
      if (nextGizmo) {
        ctx.threeScene.add(nextGizmo.group);
        ctx.gizmoOverlay = nextGizmo;
      }
    }, []);

    const updateSnapGuides = useCallback(
      (guideLines: ReadonlyArray<Parameters<typeof buildSnapGuidesGroup>[0][number]>, yHeight: number) => {
        const ctx = threeRef.current;
        if (!ctx) return;
        if (ctx.snapGuidesGroup) {
          ctx.threeScene.remove(ctx.snapGuidesGroup);
          disposeThreeObjectTree(ctx.snapGuidesGroup);
          ctx.snapGuidesGroup = null;
        }
        if (guideLines.length > 0) {
          const guides = buildSnapGuidesGroup(guideLines, yHeight);
          ctx.threeScene.add(guides);
          ctx.snapGuidesGroup = guides;
        }
      },
      [],
    );

    // 1) Mount WebGLRenderer, Scene, Camera, Lights, OrbitControls, ResizeObserver, & Debug Helper
    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const width = Math.max(1, container.clientWidth || 800);
      const height = Math.max(1, container.clientHeight || 600);

      const renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: 'high-performance',
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(width, height);
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;

      const canvas = renderer.domElement;
      canvas.style.width = '100%';
      canvas.style.height = '100%';
      canvas.style.display = 'block';
      canvas.setAttribute('data-pcb3d-canvas', 'true');
      canvas.setAttribute('data-selected-ids', propsRef.current.scene.selectedIds.join(','));
      canvas.setAttribute('data-footprint-count', String(propsRef.current.scene.footprints.length));
      canvas.setAttribute('data-tool-mode', propsRef.current.toolMode);
      container.appendChild(canvas);

      const threeScene = new THREE.Scene();
      threeScene.background = new THREE.Color(0x10161b);

      const camera = new THREE.PerspectiveCamera(38, width / height, 0.2, 2500);
      const controls = new OrbitControls(camera, canvas);
      controls.enableDamping = true;
      controls.dampingFactor = 0.09;
      controls.minDistance = 4;
      controls.maxDistance = 1400;
      controls.mouseButtons = {
        LEFT: THREE.MOUSE.ROTATE,
        MIDDLE: THREE.MOUSE.PAN,
        RIGHT: THREE.MOUSE.ROTATE,
      };

      // Lighting from both Top (+Y) and Bottom (-Y) so B.Cu components are well-lit
      const hemi = new THREE.HemisphereLight(0xf6f8fc, 0x26313d, 0.9);
      const keyLight = new THREE.DirectionalLight(0xffffff, 1.15);
      keyLight.position.set(120, 180, 90);
      const bottomFill = new THREE.DirectionalLight(0xd9e6f2, 0.72);
      bottomFill.position.set(-90, -160, -80);
      const rimLight = new THREE.DirectionalLight(0xb8d4f0, 0.45);
      rimLight.position.set(-100, 90, -110);
      threeScene.add(hemi, keyLight, bottomFill, rimLight);

      const anchorCache = new Map<string, boolean>();
      threeRef.current = {
        renderer,
        threeScene,
        camera,
        controls,
        boardScene: null,
        gizmoOverlay: null,
        snapGuidesGroup: null,
        anchorCache,
        preset: 'iso',
        baseSpanMm: 60,
        lastDocPath: null,
        drag: null,
        contextLost: false,
      };

      const raycaster = new THREE.Raycaster();
      const pointerNdc = new THREE.Vector2();

      const getRayFromClient = (clientX: number, clientY: number) => {
        const rect = canvas.getBoundingClientRect();
        const w = Math.max(1, rect.width);
        const h = Math.max(1, rect.height);
        pointerNdc.x = ((clientX - rect.left) / w) * 2 - 1;
        pointerNdc.y = -((clientY - rect.top) / h) * 2 + 1;
        raycaster.setFromCamera(pointerNdc, camera);
        return raycaster;
      };

      const findFootprintIdFromObject = (obj: THREE.Object3D | null): string | null => {
        let cur: THREE.Object3D | null = obj;
        while (cur) {
          if (cur.userData && typeof cur.userData.footprintId === 'string') {
            return cur.userData.footprintId as string;
          }
          cur = cur.parent;
        }
        return null;
      };

      const onPointerDown = (e: PointerEvent) => {
        const ctx = threeRef.current;
        if (!ctx || e.button !== 0 || ctx.contextLost) return;
        const p = propsRef.current;
        const rc = getRayFromClient(e.clientX, e.clientY);

        // 1) Gizmo handle hit-test takes priority
        if (ctx.gizmoOverlay && ctx.gizmoOverlay.pickables.length > 0) {
          const hits = rc.intersectObjects(ctx.gizmoOverlay.pickables, false);
          const hit = hits[0];
          if (hit && hit.object.userData?.kind === 'gizmo') {
            const gizmoMode = hit.object.userData.gizmoMode as Pcb3dToolMode;
            const axis = hit.object.userData.axis as GizmoAxis;
            ctx.controls.enabled = false;
            canvas.setPointerCapture?.(e.pointerId);

            if (gizmoMode === 'rotate') {
              const centroid = computeSelectionCentroidMm(p.scene, p.scene.selectedIds);
              if (centroid) {
                const t = Math.max(0.2, p.scene.boardThicknessMm || 1.6);
                const planeY = sideSurfaceY(centroid.dominantLayer, t, 0.35);
                const startHitMm =
                  intersectRayWithHorizontalPlane(rc.ray.origin, rc.ray.direction, planeY) ?? {
                    xMm: centroid.xMm + 5,
                    yMm: centroid.yMm,
                  };
                const selectedSet = new Set(p.scene.selectedIds);
                const initialFootprints = p.scene.footprints
                  .filter((f) => selectedSet.has(f.id))
                  .map((f) => ({ id: f.id, xMm: f.xMm, yMm: f.yMm, angleDeg: f.angleDeg }));

                ctx.drag = {
                  kind: 'rotate-ring',
                  moved: false,
                  centerMm: { xMm: centroid.xMm, yMm: centroid.yMm },
                  planeY,
                  startHitMm,
                  initialFootprints,
                  lastOps: [],
                };
                return;
              }
            } else if (
              gizmoMode === 'model-offset' ||
              gizmoMode === 'model-rotate' ||
              gizmoMode === 'model-scale'
            ) {
              const fpId = hit.object.userData.footprintId as string;
              const modelIdx = hit.object.userData.modelIndex as number;
              const fp = p.scene.footprints.find((f) => f.id === fpId);
              if (fp) {
                const model = getActiveModelForFootprint(fp, modelIdx);
                const t = Math.max(0.2, p.scene.boardThicknessMm || 1.6);
                const frame = computeModelGizmoFrame(fp, model, t);
                const axisDirWorld = frame.axisDirsWorld[axis];
                const startAxisScalar =
                  gizmoMode === 'model-rotate'
                    ? null
                    : projectRayOntoAxis(
                        rc.ray.origin,
                        rc.ray.direction,
                        frame.originWorld,
                        axisDirWorld,
                      );
                const startPlaneVec =
                  gizmoMode === 'model-rotate'
                    ? intersectRayWithPlaneNormal(
                        rc.ray.origin,
                        rc.ray.direction,
                        frame.originWorld,
                        axisDirWorld,
                      )
                    : null;

                ctx.drag = {
                  kind: 'model-gizmo',
                  mode: gizmoMode,
                  axis,
                  footprintId: fp.id,
                  modelIndex: model.index,
                  axisOriginWorld: frame.originWorld,
                  axisDirWorld,
                  startAxisScalar,
                  startPlaneVec,
                  baseModel: {
                    ...model,
                    offsetMm: { ...model.offsetMm },
                    scale: { ...model.scale },
                    rotateDeg: { ...model.rotateDeg },
                  },
                  lastUpdate: null,
                };
                return;
              }
            }
          }
        }

        // 2) Footprint / pad picking & board-plane drag
        if (ctx.boardScene && ctx.boardScene.pickables.length > 0) {
          const hits = rc.intersectObjects(ctx.boardScene.pickables, false);
          for (const h of hits) {
            const fpId = findFootprintIdFromObject(h.object);
            if (!fpId) continue;
            const fp = p.scene.footprints.find((f) => f.id === fpId);
            if (!fp) continue;

            const t = Math.max(0.2, p.scene.boardThicknessMm || 1.6);
            const planeY = sideSurfaceY(fp.layer, t, 0);
            const hitMm =
              intersectRayWithHorizontalPlane(rc.ray.origin, rc.ray.direction, planeY) ?? {
                xMm: fp.xMm,
                yMm: fp.yMm,
              };

            const alreadySelected = p.scene.selectedIds.includes(fpId);
            const dragIds = alreadySelected && p.scene.selectedIds.length > 0
              ? [...p.scene.selectedIds]
              : [fpId];
            const initialPositions = new Map<string, { xMm: number; yMm: number }>();
            for (const id of dragIds) {
              const item = p.scene.footprints.find((f) => f.id === id);
              if (item) initialPositions.set(id, { xMm: item.xMm, yMm: item.yMm });
            }

            if (!e.shiftKey && p.toolMode === 'select-move') {
              ctx.controls.enabled = false;
              canvas.setPointerCapture?.(e.pointerId);
            }

            ctx.drag = {
              kind: 'board-move',
              moved: false,
              shiftKey: e.shiftKey,
              clickedFpId: fpId,
              startClientX: e.clientX,
              startClientY: e.clientY,
              planeY,
              startHitMm: hitMm,
              dragIds,
              initialPositions,
              lastMoves: [],
            };
            return;
          }
        }

        // 3) Empty background click (lets OrbitControls orbit on drag; clears selection on pure click)
        ctx.drag = {
          kind: 'empty-click',
          moved: false,
          shiftKey: e.shiftKey,
          startClientX: e.clientX,
          startClientY: e.clientY,
        };
      };

      const onPointerMove = (e: PointerEvent) => {
        const ctx = threeRef.current;
        if (!ctx || ctx.contextLost) return;
        const p = propsRef.current;
        const rc = getRayFromClient(e.clientX, e.clientY);

        // Hover coordinate readout on board top plane
        if (!ctx.drag) {
          const topY = (p.scene.boardThicknessMm || 1.6) / 2;
          const hover = intersectRayWithHorizontalPlane(rc.ray.origin, rc.ray.direction, topY);
          p.onHoverCoords?.(hover ? { x: hover.xMm, y: hover.yMm } : null);
          return;
        }

        if (ctx.drag.kind === 'empty-click') {
          if (
            Math.hypot(e.clientX - ctx.drag.startClientX, e.clientY - ctx.drag.startClientY) > 4
          ) {
            ctx.drag.moved = true;
          }
          return;
        }

        if (ctx.drag.kind === 'board-move') {
          const distPx = Math.hypot(
            e.clientX - ctx.drag.startClientX,
            e.clientY - ctx.drag.startClientY,
          );
          if (ctx.drag.shiftKey || p.toolMode !== 'select-move') {
            if (distPx > 4) ctx.drag.moved = true;
            return;
          }
          if (!ctx.drag.moved && distPx < 4) return;
          ctx.drag.moved = true;

          const curHit = intersectRayWithHorizontalPlane(
            rc.ray.origin,
            rc.ray.direction,
            ctx.drag.planeY,
          );
          if (!curHit) return;

          const rawDx = curHit.xMm - ctx.drag.startHitMm.xMm;
          const rawDy = curHit.yMm - ctx.drag.startHitMm.yMm;
          const snapped = snapPcb3dDragDelta(p.scene, ctx.drag.dragIds, rawDx, rawDy, {
            snapToGrid: p.snapToGrid,
            snapToPads: p.snapToPads,
            gridStepMm: p.scene.gridStepMm || 0.5,
          });

          const moves: Array<{ id: string; xMm: number; yMm: number }> = [];
          for (const id of ctx.drag.dragIds) {
            const init = ctx.drag.initialPositions.get(id);
            if (!init) continue;
            const nx = roundMm(init.xMm + snapped.dxMm);
            const ny = roundMm(init.yMm + snapped.dyMm);
            moves.push({ id, xMm: nx, yMm: ny });
            const node = ctx.boardScene?.footprintNodes.get(id);
            if (node) {
              node.group.position.set(nx, 0, ny);
            }
          }
          ctx.drag.lastMoves = moves;
          updateSnapGuides(snapped.guideLines, ctx.drag.planeY + (ctx.drag.planeY >= 0 ? 0.04 : -0.04));
          p.onHoverCoords?.({ x: curHit.xMm, y: curHit.yMm });
          return;
        }

        if (ctx.drag.kind === 'rotate-ring') {
          const curHit = intersectRayWithHorizontalPlane(
            rc.ray.origin,
            rc.ray.direction,
            ctx.drag.planeY,
          );
          if (!curHit) return;
          ctx.drag.moved = true;

          const deltaDeg = computeBoardRotationDeltaDeg(
            ctx.drag.centerMm,
            ctx.drag.startHitMm,
            curHit,
            { freeAngle: e.shiftKey, stepDeg: 15 },
          );
          const rad = degToRad(deltaDeg);
          const cos = Math.cos(rad);
          const sin = Math.sin(rad);
          const { xMm: cx, yMm: cy } = ctx.drag.centerMm;

          const ops: PcbFootprintTransformOp[] = [];
          for (const item of ctx.drag.initialFootprints) {
            const nextAngle = normalizeAngleDeg(item.angleDeg + deltaDeg);
            let nextX = item.xMm;
            let nextY = item.yMm;
            if (ctx.drag.initialFootprints.length > 1) {
              const rx = item.xMm - cx;
              const ry = item.yMm - cy;
              nextX = roundMm(cx + rx * cos + ry * sin);
              nextY = roundMm(cy - rx * sin + ry * cos);
            }
            ops.push({ id: item.id, xMm: nextX, yMm: nextY, angleDeg: nextAngle });
            const node = ctx.boardScene?.footprintNodes.get(item.id);
            if (node) {
              node.group.position.set(nextX, 0, nextY);
              node.group.rotation.y = degToRad(nextAngle);
            }
          }
          ctx.drag.lastOps = ops;
          return;
        }

        if (ctx.drag.kind === 'model-gizmo') {
          let deltaUnits = 0;
          if (ctx.drag.mode === 'model-rotate') {
            if (!ctx.drag.startPlaneVec) return;
            const curVec = intersectRayWithPlaneNormal(
              rc.ray.origin,
              rc.ray.direction,
              ctx.drag.axisOriginWorld,
              ctx.drag.axisDirWorld,
            );
            if (!curVec) return;
            const angleRad = computeSignedAngleAroundAxisRad(
              ctx.drag.startPlaneVec,
              curVec,
              ctx.drag.axisDirWorld,
            );
            deltaUnits = (angleRad * 180) / Math.PI;
          } else {
            if (ctx.drag.startAxisScalar === null) return;
            const curScalar = projectRayOntoAxis(
              rc.ray.origin,
              rc.ray.direction,
              ctx.drag.axisOriginWorld,
              ctx.drag.axisDirWorld,
            );
            if (curScalar === null) return;
            const rawDelta = curScalar - ctx.drag.startAxisScalar;
            deltaUnits = ctx.drag.mode === 'model-scale' ? rawDelta * 0.2 : rawDelta;
          }

          const update = computeModelTransformFromAxisDrag(
            ctx.drag.mode,
            ctx.drag.axis,
            ctx.drag.footprintId,
            ctx.drag.baseModel,
            deltaUnits,
            { freeStep: e.shiftKey },
          );
          ctx.drag.lastUpdate = update;

          // Live preview on Three.js modelPivot
          const node = ctx.boardScene?.footprintNodes.get(ctx.drag.footprintId);
          const pivot = node?.modelPivots.get(ctx.drag.modelIndex);
          if (pivot) {
            const previewSpec = {
              ...ctx.drag.baseModel,
              offsetMm: { ...ctx.drag.baseModel.offsetMm, ...update.offsetMm },
              rotateDeg: { ...ctx.drag.baseModel.rotateDeg, ...update.rotateDeg },
              scale: { ...ctx.drag.baseModel.scale, ...update.scale },
            };
            const tx = kicadModelSpecToThreeTransform(previewSpec);
            pivot.position.copy(tx.position);
            pivot.rotation.copy(tx.rotation);
            pivot.scale.copy(tx.scale);
          }
        }
      };

      const onPointerUp = (e: PointerEvent) => {
        const ctx = threeRef.current;
        if (!ctx) return;
        const p = propsRef.current;
        const drag = ctx.drag;
        ctx.drag = null;
        ctx.controls.enabled = true;
        if (canvas.hasPointerCapture?.(e.pointerId)) {
          canvas.releasePointerCapture?.(e.pointerId);
        }
        updateSnapGuides([], 0);
        if (!drag) return;

        if (drag.kind === 'empty-click') {
          if (!drag.moved && !drag.shiftKey) {
            void p.onSelect?.([]);
          }
          return;
        }

        if (drag.kind === 'board-move') {
          if (drag.moved && drag.lastMoves.length > 0) {
            if (!p.scene.selectedIds.includes(drag.clickedFpId)) {
              void p.onSelect?.([drag.clickedFpId]);
            }
            void p.onMoveFootprints?.(drag.lastMoves);
          } else {
            // Click selection
            if (drag.shiftKey) {
              const cur = new Set(p.scene.selectedIds);
              if (cur.has(drag.clickedFpId)) cur.delete(drag.clickedFpId);
              else cur.add(drag.clickedFpId);
              void p.onSelect?.(Array.from(cur));
            } else {
              void p.onSelect?.([drag.clickedFpId]);
            }
          }
          return;
        }

        if (drag.kind === 'rotate-ring') {
          if (drag.moved && drag.lastOps.length > 0) {
            void p.onTransformFootprints?.(drag.lastOps);
          }
          return;
        }

        if (drag.kind === 'model-gizmo' && drag.lastUpdate) {
          void p.onSetModelTransform?.(drag.lastUpdate);
        }
      };

      const onContextLost = (e: Event) => {
        e.preventDefault();
        if (threeRef.current) threeRef.current.contextLost = true;
        setContextLost(true);
        propsRef.current.onContextLostChange?.(true);
      };

      const onContextRestored = () => {
        if (threeRef.current) threeRef.current.contextLost = false;
        setContextLost(false);
        propsRef.current.onContextLostChange?.(false);
      };

      canvas.addEventListener('pointerdown', onPointerDown);
      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      canvas.addEventListener('webglcontextlost', onContextLost);
      canvas.addEventListener('webglcontextrestored', onContextRestored);

      const handleResize = (w: number, h: number) => {
        if (w <= 0 || h <= 0) return;
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
        renderer.setSize(w, h);
      };

      let ro: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry) return;
          handleResize(entry.contentRect.width, entry.contentRect.height);
        });
        ro.observe(container);
      }

      // Expose read-only E2E debug projection API
      const projectWorldToCanvas = (vec: THREE.Vector3) => {
        const rect = canvas.getBoundingClientRect();
        const projected = vec.clone().project(camera);
        return {
          x: roundMm(rect.left + ((projected.x + 1) / 2) * rect.width, 2),
          y: roundMm(rect.top + ((-projected.y + 1) / 2) * rect.height, 2),
          visible: projected.z >= -1 && projected.z <= 1,
        };
      };

      window.__kicadPcb3dDebug = {
        getFootprintScreenRect: (refOrId: string) => {
          const cur = propsRef.current.scene;
          const fp = cur.footprints.find((f) => f.id === refOrId || f.ref === refOrId);
          if (!fp) return null;
          const t = Math.max(0.2, cur.boardThicknessMm || 1.6);
          const ySurf = sideSurfaceY(fp.layer, t, 0);
          const b = fp.boundsLocalMm;
          const corners: Array<[number, number]> = [
            [b.minX, b.minY],
            [b.maxX, b.minY],
            [b.maxX, b.maxY],
            [b.minX, b.maxY],
          ];
          let minX = Infinity;
          let minY = Infinity;
          let maxX = -Infinity;
          let maxY = -Infinity;
          let anyVis = false;
          for (const [lx, ly] of corners) {
            const [wx, wy] = localToWorldMm(fp.xMm, fp.yMm, fp.angleDeg, lx, ly);
            const pt = projectWorldToCanvas(new THREE.Vector3(wx, ySurf, wy));
            if (pt.visible) anyVis = true;
            if (pt.x < minX) minX = pt.x;
            if (pt.y < minY) minY = pt.y;
            if (pt.x > maxX) maxX = pt.x;
            if (pt.y > maxY) maxY = pt.y;
          }
          const center = projectWorldToCanvas(new THREE.Vector3(fp.xMm, ySurf, fp.yMm));
          return {
            x: roundMm(minX, 2),
            y: roundMm(minY, 2),
            width: roundMm(Math.max(1, maxX - minX), 2),
            height: roundMm(Math.max(1, maxY - minY), 2),
            centerX: center.x,
            centerY: center.y,
            visible: anyVis,
          };
        },
        getGizmoHandleScreenPos: (axis: GizmoAxis) => {
          const ctx = threeRef.current;
          const handle = ctx?.gizmoOverlay?.handles.get(axis);
          if (!handle) return null;
          return projectWorldToCanvas(handle.worldPos);
        },
        getState: () => {
          const cur = propsRef.current;
          const ctx = threeRef.current;
          return {
            documentPath: cur.scene.documentPath,
            footprintCount: cur.scene.footprints.length,
            selectedIds: [...cur.scene.selectedIds],
            toolMode: cur.toolMode,
            cameraPreset: ctx?.preset ?? 'iso',
            zoom: getZoom(),
            contextLost: Boolean(ctx?.contextLost),
          };
        },
      };

      let rafId = 0;
      const animate = () => {
        rafId = requestAnimationFrame(animate);
        const ctx = threeRef.current;
        if (!ctx || ctx.contextLost) return;
        ctx.controls.update();
        ctx.renderer.render(ctx.threeScene, ctx.camera);
      };
      animate();

      return () => {
        cancelAnimationFrame(rafId);
        ro?.disconnect();
        canvas.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        canvas.removeEventListener('webglcontextlost', onContextLost);
        canvas.removeEventListener('webglcontextrestored', onContextRestored);

        if (window.__kicadPcb3dDebug) {
          delete window.__kicadPcb3dDebug;
        }

        const ctx = threeRef.current;
        if (ctx) {
          if (ctx.boardScene) {
            ctx.threeScene.remove(ctx.boardScene.root);
            ctx.boardScene.dispose();
          }
          if (ctx.gizmoOverlay) {
            ctx.threeScene.remove(ctx.gizmoOverlay.group);
            disposeThreeObjectTree(ctx.gizmoOverlay.group);
          }
          if (ctx.snapGuidesGroup) {
            ctx.threeScene.remove(ctx.snapGuidesGroup);
            disposeThreeObjectTree(ctx.snapGuidesGroup);
          }
          ctx.controls.dispose();
          ctx.renderer.dispose();
          threeRef.current = null;
        }
        canvas.remove();
      };
    }, [getZoom, updateSnapGuides]);

    // 2) Rebuild board meshes whenever `scene`, `appearance`, or `resolveModelBytes` updates
    useEffect(() => {
      const ctx = threeRef.current;
      if (!ctx) return;

      if (ctx.boardScene) {
        ctx.threeScene.remove(ctx.boardScene.root);
        ctx.boardScene.dispose();
        ctx.boardScene = null;
      }

      const nextBoard = buildBoardSceneObjects(scene, {
        appearance,
        resolveModelBytes,
        anchorCache: ctx.anchorCache,
      });
      ctx.threeScene.add(nextBoard.root);
      ctx.boardScene = nextBoard;

      const canvas = ctx.renderer.domElement;
      canvas.setAttribute('data-selected-ids', scene.selectedIds.join(','));
      canvas.setAttribute('data-footprint-count', String(scene.footprints.length));

      if (ctx.lastDocPath !== scene.documentPath) {
        ctx.lastDocPath = scene.documentPath;
        applyCameraPreset('iso');
      }

      rebuildGizmos();
    }, [scene, appearance, resolveModelBytes, applyCameraPreset, rebuildGizmos]);

    // 3) Rebuild gizmo overlay whenever `toolMode` or `selectedModelIndex` changes
    useEffect(() => {
      const ctx = threeRef.current;
      if (!ctx) return;
      ctx.renderer.domElement.setAttribute('data-tool-mode', toolMode);
      rebuildGizmos();
    }, [toolMode, selectedModelIndex, rebuildGizmos]);

    return (
      <div
        ref={containerRef}
        className={className}
        style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden' }}
      >
        {contextLost && (
          <div
            role="status"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(16, 22, 27, 0.88)',
              color: '#e6edf3',
              fontSize: '13px',
              zIndex: 10,
            }}
          >
            WebGL context lost — waiting for GPU restore
          </div>
        )}
      </div>
    );
  },
);
