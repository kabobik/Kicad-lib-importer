import { create } from 'zustand';
import type { BackgroundTask } from '@kicad-web-gui/protocol';

export interface TaskNotice {
  id: string;
  message: string;
  kind: 'info' | 'error';
}

export interface TaskState {
  tasks: BackgroundTask[];
  notices: TaskNotice[];
  startTask: (task: BackgroundTask) => void;
  updateTask: (id: string, patch: Partial<Pick<BackgroundTask, 'label' | 'progress'>>) => void;
  finishTask: (id: string) => void;
  cancelTask: (id: string) => void;
  pushNotice: (message: string, kind?: 'info' | 'error', ttlMs?: number) => string;
  dismissNotice: (id: string) => void;
  clearNotices: () => void;
}

let noticeSeq = 0;
let taskSeq = 0;
const noticeTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearNoticeTimer(id: string): void {
  const timer = noticeTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    noticeTimers.delete(id);
  }
}

export const useTaskStore = create<TaskState>((set, get) => ({
  tasks: [],
  notices: [],

  startTask: (task) => {
    set((state) => ({
      tasks: [...state.tasks.filter((t) => t.id !== task.id), task],
    }));
  },

  updateTask: (id, patch) => {
    set((state) => ({
      tasks: state.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    }));
  },

  finishTask: (id) => {
    set((state) => ({
      tasks: state.tasks.filter((t) => t.id !== id),
    }));
  },

  cancelTask: (id) => {
    const task = get().tasks.find((t) => t.id === id);
    if (task && task.cancellable) {
      task.cancel();
    }
    set((state) => ({
      tasks: state.tasks.filter((t) => t.id !== id),
    }));
  },

  pushNotice: (message, kind = 'info', ttlMs = 3500) => {
    const id = `notice-${++noticeSeq}`;
    set((state) => ({
      notices: [...state.notices, { id, message, kind }],
    }));
    if (ttlMs > 0) {
      const timer = setTimeout(() => {
        noticeTimers.delete(id);
        get().dismissNotice(id);
      }, ttlMs);
      noticeTimers.set(id, timer);
    }
    return id;
  },

  dismissNotice: (id) => {
    clearNoticeTimer(id);
    set((state) => ({
      notices: state.notices.filter((n) => n.id !== id),
    }));
  },

  clearNotices: () => {
    for (const id of noticeTimers.keys()) {
      clearNoticeTimer(id);
    }
    set({ notices: [] });
  },
}));

/**
 * Runs a non-blocking background operation tracked in `useTaskStore` with its own scoped `AbortController`.
 */
export async function runBackgroundTask<T>(options: {
  id?: string;
  label: string;
  cancellable?: boolean;
  run: (signal: AbortSignal, updateProgress: (progress?: number, label?: string) => void) => Promise<T>;
}): Promise<T> {
  const id = options.id ?? `task-${++taskSeq}`;
  const controller = new AbortController();
  const store = useTaskStore.getState();

  store.startTask({
    id,
    label: options.label,
    cancellable: options.cancellable ?? true,
    cancel: () => controller.abort(),
  });

  try {
    return await options.run(controller.signal, (progress, label) => {
      useTaskStore.getState().updateTask(id, {
        ...(progress !== undefined ? { progress } : {}),
        ...(label !== undefined ? { label } : {}),
      });
    });
  } finally {
    useTaskStore.getState().finishTask(id);
  }
}
