import { create } from 'zustand';
import type {
  DocumentRef,
  EditorKind,
  EngineAdapter,
  EngineEventMap,
  ProjectDescriptor,
  ProjectRef,
  ProjectSnapshot,
  SheetTreeNode,
  WorkspaceProvider,
  WorkspaceServices,
} from '@kicad-web-gui/protocol';
import { describeProject, findProjectChoices, isExplorerVisiblePath } from '../project-tree.js';
import { computeProjectLocalStateKey } from '../profile.js';
import { ProjectVFSImpl } from '../vfs.js';
import { runBackgroundTask, useTaskStore } from './task-store.js';

const utf8Encoder = new TextEncoder();

export interface OpenProjectEntry {
  id: string;
  descriptor: ProjectDescriptor;
  ref: ProjectRef;
  vfs: ProjectVFSImpl;
  readOnly: boolean;
  lazyFiles: string[];
  documents: DocumentRef[];
}

export interface WorkspaceState {
  services: WorkspaceServices | null;
  projects: Map<string, OpenProjectEntry>;
  tabs: DocumentRef[];
  activeTabId: string | null;
  engines: Map<string, EngineAdapter>;
  dirtyDocs: Record<string, boolean>;
  dirtyProjects: Record<string, boolean>;

  registerServices: (services: WorkspaceServices) => void;
  openProject: (snapshot: ProjectSnapshot, entryPath?: string) => Promise<OpenProjectEntry>;
  openDocument: (doc: DocumentRef) => Promise<EngineAdapter | null>;
  setActiveTab: (tabId: string | null) => void;
  closeTab: (tabId: string) => void;
  closeProject: (projectId: string) => void;
  saveTab: (tabId?: string) => Promise<boolean>;
  saveProject: (projectId: string) => Promise<boolean>;
  markProjectSaved: (projectId: string, paths?: string[]) => void;
  handleCrossProbe: (
    projectId: string,
    payload: EngineEventMap['crossProbe'],
  ) => Promise<void>;
  resetWorkspace: () => void;
}

const engineUnsubs = new Map<string, Array<() => void>>();
const vfsUnsubs = new Map<string, () => void>();
const suppressedSyncSource = new Map<string, string>();
const bootingEngines = new Map<string, Promise<EngineAdapter | null>>();

function inferEditorKind(path: string): EditorKind | null {
  if (/\.kicad_sch$/i.test(path)) return 'sch';
  if (/\.kicad_pcb$/i.test(path)) return 'pcb';
  if (/\.kicad_sym$/i.test(path)) return 'sym';
  if (/\.kicad_mod$/i.test(path)) return 'fp';
  return null;
}

function basenameOf(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx >= 0 ? path.slice(idx + 1) : path;
}

function makeDocId(projectId: string, path: string, instancePath?: string): string {
  return instancePath ? `${projectId}::${path}::${instancePath}` : `${projectId}::${path}`;
}

function buildProjectDocuments(
  projectId: string,
  descriptor: ProjectDescriptor,
  files: ReadonlyMap<string, Uint8Array>,
): DocumentRef[] {
  const docs: DocumentRef[] = [];
  const seenPaths = new Set<string>();

  const pushPath = (path: string): void => {
    if (seenPaths.has(path)) {
      return;
    }
    const kind = inferEditorKind(path);
    if (!kind) {
      return;
    }
    seenPaths.add(path);
    docs.push({
      id: makeDocId(projectId, path),
      projectId,
      path,
      name: basenameOf(path),
      kind,
    });
  };

  for (const rootPath of descriptor.rootDocuments) {
    if (files.has(rootPath)) {
      pushPath(rootPath);
    }
  }

  for (const path of [...files.keys()].sort()) {
    if (!isExplorerVisiblePath(path) && !/\.kicad_(?:sym|mod)$/i.test(path)) {
      continue;
    }
    if (inferEditorKind(path)) {
      pushPath(path);
    }
  }

  return docs;
}

function disposeEngineForTab(tabId: string, engines: Map<string, EngineAdapter>): void {
  const unsubs = engineUnsubs.get(tabId);
  if (unsubs) {
    for (const unsub of unsubs) {
      unsub();
    }
    engineUnsubs.delete(tabId);
  }
  const adapter = engines.get(tabId);
  if (adapter) {
    adapter.dispose();
    engines.delete(tabId);
  }
  bootingEngines.delete(tabId);
}

function syncSiblingEngines(
  projectId: string,
  vfs: ProjectVFSImpl,
  tabs: DocumentRef[],
  engines: Map<string, EngineAdapter>,
  paths: string[],
  excludeEngineId?: string,
): void {
  if (paths.length === 0) {
    return;
  }
  for (const tab of tabs) {
    if (tab.projectId !== projectId) {
      continue;
    }
    const adapter = engines.get(tab.id);
    if (!adapter || !adapter.ready) {
      continue;
    }
    if (excludeEngineId && adapter.id === excludeEngineId) {
      continue;
    }
    for (const path of paths) {
      void adapter.syncFile(path, vfs.getFile(path) ?? null);
    }
  }
}

function findSheetNodeByFile(
  nodes: SheetTreeNode[],
  file: string,
): SheetTreeNode | undefined {
  for (const node of nodes) {
    if (node.file === file) {
      return node;
    }
    if (node.children.length > 0) {
      const nested = findSheetNodeByFile(node.children, file);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function flattenSheetTreeNodes(nodes: SheetTreeNode[]): SheetTreeNode[] {
  const out: SheetTreeNode[] = [];
  const visit = (list: SheetTreeNode[]) => {
    for (const n of list) {
      out.push(n);
      if (n.children.length > 0) visit(n.children);
    }
  };
  visit(nodes);
  return out;
}

function extractTailUuid(pathStr?: string): string | null {
  if (!pathStr) return null;
  const trimmed = pathStr.replace(/\/+$/, '');
  if (!trimmed) return null;
  const idx = trimmed.lastIndexOf('/');
  const tail = idx >= 0 ? trimmed.slice(idx + 1) : trimmed;
  return tail || null;
}

function resolveCrossProbeTargetIds(
  targetEngine: EngineAdapter,
  sourceItemIds: ReadonlyArray<string>,
  srcIdToRef: ReadonlyMap<string, string>,
): string[] {
  const outline = targetEngine.getOutline();
  if (outline.length === 0) {
    return [...sourceItemIds];
  }

  const outlineIdSet = new Set(outline.map((o) => o.id));
  const refToIds = new Map<string, string[]>();
  for (const item of outline) {
    if (!item.ref) continue;
    const list = refToIds.get(item.ref);
    if (list) list.push(item.id);
    else refToIds.set(item.ref, [item.id]);
  }

  const schUuidToFpIds = new Map<string, string[]>();
  const pcbScene = targetEngine.getPcb3dScene?.();
  if (pcbScene) {
    for (const fp of pcbScene.footprints) {
      const tail = extractTailUuid(fp.schematicPath);
      if (!tail) continue;
      const list = schUuidToFpIds.get(tail);
      if (list) list.push(fp.id);
      else schUuidToFpIds.set(tail, [fp.id]);
    }
  }

  const resolved: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string) => {
    if (!seen.has(id)) {
      seen.add(id);
      resolved.push(id);
    }
  };

  for (const srcId of sourceItemIds) {
    if (outlineIdSet.has(srcId)) {
      addId(srcId);
      continue;
    }
    const uuidMatches = schUuidToFpIds.get(srcId);
    if (uuidMatches && uuidMatches.length > 0) {
      for (const m of uuidMatches) addId(m);
      continue;
    }
    const srcRef = srcIdToRef.get(srcId);
    if (srcRef) {
      const refMatches = refToIds.get(srcRef);
      if (refMatches && refMatches.length > 0) {
        for (const m of refMatches) addId(m);
      }
    }
  }

  return resolved;
}

function findWorkspaceProvider(
  services: WorkspaceServices | null,
  providerId: string,
): WorkspaceProvider | undefined {
  return services?.workspaceProviders.find((p) => p.id === providerId);
}

function isValidJsonString(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return false;
  }
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function derivePrlPath(manifestPath: string | undefined, projectName: string): string {
  if (manifestPath && /\.kicad_pro$/i.test(manifestPath)) {
    return manifestPath.replace(/\.kicad_pro$/i, '.kicad_prl');
  }
  if (manifestPath) {
    const slashIdx = manifestPath.lastIndexOf('/');
    const dir = slashIdx >= 0 ? manifestPath.slice(0, slashIdx + 1) : '';
    const base = slashIdx >= 0 ? manifestPath.slice(slashIdx + 1) : manifestPath;
    const dotIdx = base.lastIndexOf('.');
    const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
    if (stem) {
      return `${dir}${stem}.kicad_prl`;
    }
  }
  return `${projectName || 'project'}.kicad_prl`;
}

function hasExistingPrlFile(
  files: ReadonlyMap<string, Uint8Array>,
  expectedPrlPath: string,
): boolean {
  const expectedLower = expectedPrlPath.toLowerCase();
  const slashIdx = expectedPrlPath.lastIndexOf('/');
  const expectedDir = slashIdx >= 0 ? expectedPrlPath.slice(0, slashIdx + 1).toLowerCase() : '';
  for (const path of files.keys()) {
    const lower = path.toLowerCase();
    if (!lower.endsWith('.kicad_prl')) {
      continue;
    }
    if (lower === expectedLower || !path.includes('/')) {
      return true;
    }
    if (expectedDir && lower.startsWith(expectedDir) && !lower.slice(expectedDir.length).includes('/')) {
      return true;
    }
  }
  return false;
}

function persistProjectLocalStateSync(
  project: OpenProjectEntry,
  adapter: EngineAdapter,
  services: WorkspaceServices | null,
): void {
  const profileProvider = services?.profileProvider;
  if (!profileProvider) {
    return;
  }
  let localState: { path: string; json: string } | null | undefined;
  try {
    localState = adapter.getProjectLocalStateSync?.();
  } catch {
    return;
  }
  if (!localState || !isValidJsonString(localState.json)) {
    return;
  }
  const projectKey = computeProjectLocalStateKey(
    project.descriptor.manifestPath,
    project.descriptor.name,
    project.id,
  );
  void profileProvider.saveProjectLocalState(projectKey, localState.json).catch(() => {});
}

async function persistProjectLocalStateAsync(
  project: OpenProjectEntry,
  adapter: EngineAdapter,
  services: WorkspaceServices | null,
): Promise<void> {
  const profileProvider = services?.profileProvider;
  if (!profileProvider) {
    return;
  }
  let localState: { path: string; json: string } | null = null;
  try {
    localState = adapter.getProjectLocalStateSync?.() ?? null;
    if (!localState && adapter.getProjectLocalState) {
      localState = await adapter.getProjectLocalState();
    }
  } catch {
    localState = null;
  }
  if (!localState || !isValidJsonString(localState.json)) {
    return;
  }
  const projectKey = computeProjectLocalStateKey(
    project.descriptor.manifestPath,
    project.descriptor.name,
    project.id,
  );
  void profileProvider.saveProjectLocalState(projectKey, localState.json).catch(() => {});
}

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  services: null,
  projects: new Map<string, OpenProjectEntry>(),
  tabs: [],
  activeTabId: null,
  engines: new Map<string, EngineAdapter>(),
  dirtyDocs: {},
  dirtyProjects: {},

  registerServices: (services) => {
    set({ services });
  },

  openProject: async (snapshot, entryPath) => {
    const state = get();
    const projectId = snapshot.ref.id;

    // Close existing project with same ID if reopening cleanly
    if (state.projects.has(projectId)) {
      state.closeProject(projectId);
    }

    const chosenEntry =
      entryPath ??
      (snapshot.ref.manifestPath && snapshot.files.has(snapshot.ref.manifestPath)
        ? snapshot.ref.manifestPath
        : findProjectChoices(snapshot.files)[0]);

    if (!chosenEntry) {
      throw new Error(`No KiCad project manifest or document found in "${snapshot.ref.name}".`);
    }

    const usedNames = new Set(Array.from(get().projects.values(), (p) => p.descriptor.name));
    let displayName = snapshot.ref.name;
    for (let n = 2; usedNames.has(displayName); n += 1) {
      displayName = `${snapshot.ref.name} (${n})`;
    }

    const descriptor = describeProject(snapshot.files, chosenEntry, projectId, displayName);
    const vfs = new ProjectVFSImpl(projectId, snapshot.files);
    const documents = buildProjectDocuments(projectId, descriptor, snapshot.files);

    const vfsUnsub = vfs.subscribe((changedPaths) => {
      const current = get();
      const excludeEngineId = suppressedSyncSource.get(projectId);
      syncSiblingEngines(
        projectId,
        vfs,
        current.tabs,
        current.engines,
        changedPaths,
        excludeEngineId,
      );

      const nextDirtyDocs = { ...current.dirtyDocs };
      for (const tab of current.tabs) {
        if (tab.projectId === projectId) {
          const adapter = current.engines.get(tab.id);
          nextDirtyDocs[tab.id] = vfs.isDirty(tab.path) || Boolean(adapter?.isDirty());
        }
      }
      set({
        dirtyDocs: nextDirtyDocs,
        dirtyProjects: {
          ...current.dirtyProjects,
          [projectId]: vfs.isDirty(),
        },
      });
    });
    vfsUnsubs.set(projectId, vfsUnsub);

    const entry: OpenProjectEntry = {
      id: projectId,
      descriptor,
      ref: snapshot.ref,
      vfs,
      readOnly: Boolean(snapshot.readOnly),
      lazyFiles: snapshot.lazyFiles ? [...snapshot.lazyFiles] : [],
      documents,
    };

    const nextProjects = new Map(get().projects);
    nextProjects.set(projectId, entry);
    set({
      projects: nextProjects,
      dirtyProjects: {
        ...get().dirtyProjects,
        [projectId]: false,
      },
    });

    if (descriptor.firstDocument) {
      const firstDoc = documents.find((d) => d.path === descriptor.firstDocument);
      if (firstDoc) {
        await get().openDocument(firstDoc);
      }
    }

    return entry;
  },

  openDocument: async (doc) => {
    const state = get();
    const project = state.projects.get(doc.projectId);
    if (!project) {
      throw new Error(`Project "${doc.projectId}" is not open.`);
    }

    const existingTab = state.tabs.find(
      (t) =>
        t.id === doc.id ||
        (t.projectId === doc.projectId &&
          t.path === doc.path &&
          (t.instancePath ?? '') === (doc.instancePath ?? '')),
    );

    const targetTab = existingTab ?? doc;
    if (!existingTab) {
      const nextDocs = project.documents.some((d) => d.id === doc.id)
        ? project.documents
        : [...project.documents, doc];
      const nextProjects = new Map(state.projects);
      nextProjects.set(project.id, { ...project, documents: nextDocs });
      set({
        projects: nextProjects,
        tabs: [...state.tabs, doc],
        activeTabId: doc.id,
      });
    } else {
      set({ activeTabId: existingTab.id });
    }

    const existingEngine = get().engines.get(targetTab.id);
    if (existingEngine) {
      if (
        existingTab &&
        doc.kind === 'sch' &&
        (existingTab.path !== doc.path ||
          (doc.instancePath && existingTab.instancePath !== doc.instancePath))
      ) {
        let targetInstancePath = doc.instancePath;
        if (!targetInstancePath) {
          const sheetTree = await existingEngine.getSheetTree();
          targetInstancePath = findSheetNodeByFile(sheetTree, doc.path)?.instancePath;
        }
        if (targetInstancePath) {
          await existingEngine.enterSheet(targetInstancePath);
          set((current) => ({
            tabs: current.tabs.map((t) =>
              t.id === existingTab.id
                ? {
                    ...t,
                    path: doc.path,
                    name: basenameOf(doc.path),
                    instancePath: targetInstancePath,
                    sheetName: doc.sheetName ?? t.sheetName,
                  }
                : t,
            ),
          }));
        }
      }
      return existingEngine;
    }

    const pendingBoot = bootingEngines.get(targetTab.id);
    if (pendingBoot) {
      return pendingBoot;
    }

    const services = get().services;
    if (!services?.engineFactory) {
      return null;
    }

    const bootPromise = (async (): Promise<EngineAdapter | null> => {
      const adapter = services.engineFactory(targetTab.kind);
      const nextEngines = new Map(get().engines);
      nextEngines.set(targetTab.id, adapter);
      set({ engines: nextEngines });

      const unsubs: Array<() => void> = [];
      unsubs.push(
        adapter.on('dirtyChanged', ({ dirty }) => {
          const current = get();
          const proj = current.projects.get(targetTab.projectId);
          set({
            dirtyDocs: {
              ...current.dirtyDocs,
              [targetTab.id]: dirty || Boolean(proj?.vfs.isDirty(targetTab.path)),
            },
          });
        }),
      );

      unsubs.push(
        adapter.on('crossProbe', (payload) => {
          void get().handleCrossProbe(targetTab.projectId, payload);
        }),
      );

      unsubs.push(
        adapter.on('sheetChanged', (payload) => {
          set((current) => ({
            tabs: current.tabs.map((t) =>
              t.id === targetTab.id
                ? {
                    ...t,
                    instancePath: payload.instancePath,
                    path: payload.file,
                    name: basenameOf(payload.file),
                  }
                : t,
            ),
          }));
        }),
      );

      unsubs.push(
        adapter.on('fatalError', ({ message }) => {
          useTaskStore.getState().pushNotice(message, 'error');
        }),
      );

      engineUnsubs.set(targetTab.id, unsubs);

      try {
        await runBackgroundTask({
          id: `boot:${targetTab.id}`,
          label: targetTab.name,
          cancellable: true,
          run: async (signal) => {
            const filesToBoot = project.vfs.snapshot();
            const expectedPrlPath = derivePrlPath(
              project.descriptor.manifestPath,
              project.descriptor.name,
            );
            const profileProvider = get().services?.profileProvider;
            if (profileProvider && !hasExistingPrlFile(filesToBoot, expectedPrlPath)) {
              const projectKey = computeProjectLocalStateKey(
                project.descriptor.manifestPath,
                project.descriptor.name,
                project.id,
              );
              let cachedPrl: string | null = null;
              try {
                cachedPrl = await profileProvider.loadProjectLocalState(projectKey, signal);
              } catch {
                cachedPrl = null;
              }
              if (isValidJsonString(cachedPrl)) {
                filesToBoot.set(expectedPrlPath, utf8Encoder.encode(cachedPrl));
                adapter.setTransientProjectPaths?.([expectedPrlPath]);
              }
            }

            await adapter.boot(
              filesToBoot,
              targetTab.path,
              targetTab.kind,
              project.descriptor.manifestPath,
              signal,
            );
            if (targetTab.instancePath) {
              await adapter.enterSheet(targetTab.instancePath);
            }
          },
        });
        return adapter;
      } catch (err) {
        // Clean up failed boot without crashing the rest of the workspace
        disposeEngineForTab(targetTab.id, get().engines);
        set({ engines: new Map(get().engines) });
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          useTaskStore
            .getState()
            .pushNotice(err instanceof Error ? err.message : String(err), 'error');
        }
        throw err;
      } finally {
        bootingEngines.delete(targetTab.id);
      }
    })();

    bootingEngines.set(targetTab.id, bootPromise);
    return bootPromise;
  },

  setActiveTab: (tabId) => {
    set({ activeTabId: tabId });
  },

  closeTab: (tabId) => {
    const state = get();
    const index = state.tabs.findIndex((t) => t.id === tabId);
    if (index < 0) {
      return;
    }

    const tab = state.tabs[index];
    const project = state.projects.get(tab.projectId);
    const closingAdapter = state.engines.get(tabId);
    if (project && closingAdapter) {
      persistProjectLocalStateSync(project, closingAdapter, state.services);
    }

    const nextEngines = new Map(state.engines);
    disposeEngineForTab(tabId, nextEngines);

    const nextTabs = state.tabs.filter((t) => t.id !== tabId);
    let nextActive = state.activeTabId;
    if (nextActive === tabId) {
      nextActive = nextTabs[Math.min(index, nextTabs.length - 1)]?.id ?? null;
    }

    const nextDirtyDocs = { ...state.dirtyDocs };
    delete nextDirtyDocs[tabId];

    set({
      tabs: nextTabs,
      activeTabId: nextActive,
      engines: nextEngines,
      dirtyDocs: nextDirtyDocs,
    });
  },

  closeProject: (projectId) => {
    const state = get();
    const project = state.projects.get(projectId);
    if (!project) {
      return;
    }

    const nextEngines = new Map(state.engines);
    const projectTabs = state.tabs.filter((t) => t.projectId === projectId);

    // Synchronously extract and persist .kicad_prl before disposing any engine.
    const seenEngineIds = new Set<string>();
    for (const tab of projectTabs) {
      const adapter = nextEngines.get(tab.id);
      if (adapter && !seenEngineIds.has(tab.id)) {
        seenEngineIds.add(tab.id);
        persistProjectLocalStateSync(project, adapter, state.services);
      }
    }
    for (const doc of project.documents) {
      const adapter = nextEngines.get(doc.id);
      if (adapter && !seenEngineIds.has(doc.id)) {
        seenEngineIds.add(doc.id);
        persistProjectLocalStateSync(project, adapter, state.services);
      }
    }

    // Dispose every engine belonging to this project before removing it.
    for (const tab of projectTabs) {
      disposeEngineForTab(tab.id, nextEngines);
    }
    for (const doc of project.documents) {
      if (nextEngines.has(doc.id)) {
        disposeEngineForTab(doc.id, nextEngines);
      }
    }

    const vfsUnsub = vfsUnsubs.get(projectId);
    if (vfsUnsub) {
      vfsUnsub();
      vfsUnsubs.delete(projectId);
    }
    project.vfs.dispose();

    const activeIndex = state.tabs.findIndex((t) => t.id === state.activeTabId);
    const nextTabs = state.tabs.filter((t) => t.projectId !== projectId);
    let nextActive = state.activeTabId;
    if (!nextTabs.some((t) => t.id === nextActive)) {
      nextActive =
        nextTabs[Math.max(0, Math.min(activeIndex, nextTabs.length - 1))]?.id ?? null;
    }

    const nextProjects = new Map(state.projects);
    nextProjects.delete(projectId);

    const nextDirtyDocs = { ...state.dirtyDocs };
    for (const tab of projectTabs) {
      delete nextDirtyDocs[tab.id];
    }
    const nextDirtyProjects = { ...state.dirtyProjects };
    delete nextDirtyProjects[projectId];

    set({
      projects: nextProjects,
      tabs: nextTabs,
      activeTabId: nextActive,
      engines: nextEngines,
      dirtyDocs: nextDirtyDocs,
      dirtyProjects: nextDirtyProjects,
    });
  },

  saveTab: async (tabId) => {
    const state = get();
    const targetId = tabId ?? state.activeTabId;
    if (!targetId) {
      return false;
    }
    const tab = state.tabs.find((t) => t.id === targetId);
    if (!tab) {
      return false;
    }
    const project = state.projects.get(tab.projectId);
    if (!project) {
      return false;
    }

    const adapter = state.engines.get(tab.id);
    if (!adapter) {
      return false;
    }

    const deltas = await adapter.save();
    await persistProjectLocalStateAsync(project, adapter, state.services);
    if (deltas.length > 0) {
      suppressedSyncSource.set(project.id, adapter.id);
      try {
        project.vfs.applyChanges(adapter.id, deltas);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        set((current) => ({
          dirtyDocs: {
            ...current.dirtyDocs,
            [tab.id]: true,
          },
          dirtyProjects: {
            ...current.dirtyProjects,
            [project.id]: true,
          },
        }));
        useTaskStore.getState().pushNotice(message, 'error');
        throw err;
      } finally {
        suppressedSyncSource.delete(project.id);
      }
    }

    const pendingDeltas = project.vfs.getPendingDeltas();
    const provider = findWorkspaceProvider(state.services, project.ref.providerId);
    if (provider?.capabilities.canSaveInPlace && provider.saveProject && !project.readOnly) {
      await runBackgroundTask({
        id: `save:${project.id}`,
        label: project.descriptor.name,
        cancellable: true,
        run: async (signal) => {
          await provider.saveProject!(project.ref, pendingDeltas, project.vfs.snapshot(), signal);
        },
      });
    }

    const savedPaths =
      deltas.length > 0 ? [...new Set(deltas.map((d) => d.path))] : [tab.path];
    project.vfs.markSaved(savedPaths);

    // Synchronously push updated bytes via engine.syncFile to all sibling open engines
    // so no sibling engine retains a stale .kicad_pro or shared file baseline.
    const latestState = get();
    syncSiblingEngines(
      project.id,
      project.vfs,
      latestState.tabs,
      latestState.engines,
      savedPaths,
      adapter.id,
    );

    const nextDirtyDocs = { ...latestState.dirtyDocs, [tab.id]: adapter.isDirty() };
    set({
      dirtyDocs: nextDirtyDocs,
      dirtyProjects: {
        ...latestState.dirtyProjects,
        [project.id]: project.vfs.isDirty(),
      },
    });
    return true;
  },

  saveProject: async (projectId) => {
    const state = get();
    const project = state.projects.get(projectId);
    if (!project) {
      return false;
    }

    const projectTabs = state.tabs.filter((t) => t.projectId === projectId);
    const savedPaths = new Set<string>();

    for (const tab of projectTabs) {
      const adapter = state.engines.get(tab.id);
      if (!adapter || !adapter.ready) {
        continue;
      }
      const deltas = await adapter.save();
      await persistProjectLocalStateAsync(project, adapter, state.services);
      if (deltas.length > 0) {
        suppressedSyncSource.set(projectId, adapter.id);
        try {
          project.vfs.applyChanges(adapter.id, deltas);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          set((current) => ({
            dirtyDocs: {
              ...current.dirtyDocs,
              [tab.id]: true,
            },
            dirtyProjects: {
              ...current.dirtyProjects,
              [projectId]: true,
            },
          }));
          useTaskStore.getState().pushNotice(message, 'error');
          throw err;
        } finally {
          suppressedSyncSource.delete(projectId);
        }
        for (const d of deltas) {
          savedPaths.add(d.path);
        }
      }
    }

    const pendingDeltas = project.vfs.getPendingDeltas();
    const provider = findWorkspaceProvider(state.services, project.ref.providerId);
    if (provider?.capabilities.canSaveInPlace && provider.saveProject && !project.readOnly) {
      await runBackgroundTask({
        id: `save:${projectId}`,
        label: project.descriptor.name,
        cancellable: true,
        run: async (signal) => {
          await provider.saveProject!(project.ref, pendingDeltas, project.vfs.snapshot(), signal);
        },
      });
    }

    project.vfs.markSaved();

    const syncPaths =
      savedPaths.size > 0
        ? [...savedPaths]
        : pendingDeltas.map((d) => d.path);

    const latestState = get();
    syncSiblingEngines(
      projectId,
      project.vfs,
      latestState.tabs,
      latestState.engines,
      syncPaths,
    );

    const nextDirtyDocs = { ...latestState.dirtyDocs };
    for (const tab of projectTabs) {
      const adapter = latestState.engines.get(tab.id);
      nextDirtyDocs[tab.id] = Boolean(adapter?.isDirty());
    }
    set({
      dirtyDocs: nextDirtyDocs,
      dirtyProjects: {
        ...latestState.dirtyProjects,
        [projectId]: project.vfs.isDirty(),
      },
    });
    return true;
  },

  markProjectSaved: (projectId, paths) => {
    const state = get();
    const project = state.projects.get(projectId);
    if (!project) {
      return;
    }

    const syncPaths = paths ?? project.vfs.getPendingDeltas().map((d) => d.path);
    project.vfs.markSaved(paths);

    // Synchronously push updated bytes via engine.syncFile to all open engines of this project
    syncSiblingEngines(projectId, project.vfs, state.tabs, state.engines, syncPaths);

    const nextDirtyDocs = { ...state.dirtyDocs };
    for (const tab of state.tabs) {
      if (tab.projectId === projectId) {
        const adapter = state.engines.get(tab.id);
        nextDirtyDocs[tab.id] = project.vfs.isDirty(tab.path) || Boolean(adapter?.isDirty());
      }
    }
    set({
      dirtyDocs: nextDirtyDocs,
      dirtyProjects: {
        ...state.dirtyProjects,
        [projectId]: project.vfs.isDirty(),
      },
    });
  },

  handleCrossProbe: async (projectId, payload) => {
    const state = get();
    const project = state.projects.get(projectId);
    if (!project) {
      return;
    }

    // Collect Reference map from source engines in the same project for Ref fallback
    const srcIdToRef = new Map<string, string>();
    for (const tab of state.tabs) {
      if (tab.projectId !== projectId) continue;
      const adapter = state.engines.get(tab.id);
      if (!adapter || !adapter.ready || adapter.kind === payload.targetKind) continue;
      for (const item of adapter.getOutline()) {
        if (item.ref) srcIdToRef.set(item.id, item.ref);
      }
      const pcbScene = adapter.getPcb3dScene?.();
      if (pcbScene) {
        for (const fp of pcbScene.footprints) {
          const tail = extractTailUuid(fp.schematicPath);
          if (tail && fp.ref && !srcIdToRef.has(tail)) {
            srcIdToRef.set(tail, fp.ref);
          }
        }
      }
    }

    let targetDoc = payload.documentPath
      ? project.documents.find((d) => d.path === payload.documentPath)
      : undefined;

    if (!targetDoc) {
      const openTab = state.tabs.find(
        (t) => t.projectId === projectId && t.kind === payload.targetKind,
      );
      if (openTab) {
        targetDoc = project.documents.find((d) => d.id === openTab.id) ?? openTab;
      }
    }

    if (!targetDoc) {
      targetDoc =
        project.documents.find(
          (d) =>
            d.kind === payload.targetKind &&
            project.descriptor.rootDocuments.includes(d.path),
        ) ??
        project.documents.find((d) => d.kind === payload.targetKind);
    }

    if (!targetDoc) {
      return;
    }

    const targetEngine = await get().openDocument(targetDoc);
    if (!targetEngine) {
      return;
    }

    if (payload.itemIds.length > 0) {
      let resolvedIds = resolveCrossProbeTargetIds(targetEngine, payload.itemIds, srcIdToRef);

      // For multi-sheet schematics, search subsheets if current sheet had no matches
      if (resolvedIds.length === 0 && payload.targetKind === 'sch') {
        const tree = flattenSheetTreeNodes(await targetEngine.getSheetTree());
        if (tree.length > 1) {
          const currentTab = get().tabs.find((t) => t.id === get().activeTabId);
          const origInstance = currentTab?.instancePath ?? tree[0]?.instancePath;
          let found = false;
          for (const node of tree) {
            try {
              await targetEngine.enterSheet(node.instancePath);
              const candidate = resolveCrossProbeTargetIds(
                targetEngine,
                payload.itemIds,
                srcIdToRef,
              );
              if (candidate.length > 0) {
                resolvedIds = candidate;
                found = true;
                break;
              }
            } catch {
              // ignore unavailable subsheet
            }
          }
          if (!found && origInstance) {
            try {
              await targetEngine.enterSheet(origInstance);
            } catch {
              // ignore
            }
          }
        }
      }

      if (resolvedIds.length > 0) {
        await targetEngine.select(resolvedIds);
        await targetEngine.focusItems?.(resolvedIds);
      }
    }
    if (payload.netName) {
      await targetEngine.highlightNet(payload.netName);
    }
  },

  resetWorkspace: () => {
    const state = get();
    for (const projectId of [...state.projects.keys()]) {
      get().closeProject(projectId);
    }
    for (const tabId of [...state.engines.keys()]) {
      disposeEngineForTab(tabId, state.engines);
    }
    set({
      services: null,
      projects: new Map<string, OpenProjectEntry>(),
      tabs: [],
      activeTabId: null,
      engines: new Map<string, EngineAdapter>(),
      dirtyDocs: {},
      dirtyProjects: {},
    });
  },
}));
