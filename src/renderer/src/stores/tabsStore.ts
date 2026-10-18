// Tab / active-tab state. Every pane that displays tab data subscribes here
// via selectors; an activation event is applied atomically (applyActive) so
// the renderer performs ONE state update instead of five cascading ones.
// Tab lifecycle (create/close/activate) lives here as store actions so the
// terminal pane needs no callback props for them.
//
// Activation and closing are OPTIMISTIC: the click's own feedback is applied in
// the same frame, and main's tabs:update / tabs:active is the authority the
// renderer reconciles against. Waiting for the round trip first was measured as
// the slowest part of the click (39–73ms before anything on screen moved, and
// the tab highlight was the last thing to change).
import { create } from "zustand";
import { withDeadline } from "../../../shared/with-deadline";
import type { TabInfo } from "./types";

/** OSC 7501（Program Status Protocol）里属于一个标签的那条根记录。
 *
 *  只存根记录：pi 只报根记录（协议允许子记录，但没有程序在用），所以一个标签
 *  一个状态就够。`at` 用于「done/error 被看过就消掉」的判定与排序。 */
export interface TabProgramStatus {
  state: "idle" | "working" | "done" | "blocked" | "error";
  kind?: "permission" | "question" | "auth";
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
  at: number;
}

/** How long an optimistic activation waits for main before it reverts. Local
 *  IPC answers in a millisecond or two; this only bounds a wedged main process,
 *  where the optimistic claim would otherwise stand indefinitely. */
const ACTIVE_RECONCILE_MS = 2000;

export interface ActiveTabPayload {
  id: string | null;
  cwd: string;
  isRemote?: boolean;
  remoteDir?: string | null;
  remoteLabel?: string;
}

interface TabsState {
  tabs: TabInfo[];
  activeTab: string | null;
  isRemote: boolean;
  cwd: string;
  remoteDir: string | null;
  remoteLabel: string;
  setTabs: (tabs: TabInfo[]) => void;
  setActiveTab: (id: string | null) => void;
  setIsRemote: (v: boolean) => void;
  setCwd: (cwd: string) => void;
  setRemoteDir: (dir: string | null) => void;
  setRemoteLabel: (label: string) => void;
  /** Show a newly-created/known tab immediately; main's tabs:update remains authoritative. */
  showTabImmediately: (tab: TabInfo, active?: Omit<ActiveTabPayload, "id">) => void;
  /** Apply an activation event in one atomic set (one subscriber notification). */
  applyActive: (payload: ActiveTabPayload) => void;
  /** OSC 7501 root record per tab id. Lives here (not in main) because it is
   *  pure terminal-protocol state: it never reaches a session file or pi. */
  programStatus: Record<string, TabProgramStatus>;
  /** Replace one tab's record; null removes it. */
  setProgramStatus: (tabId: string, status: TabProgramStatus | null) => void;
  /** New blank tab, inheriting the active tab's remote/WSL context. */
  createTab: () => Promise<void>;
  closeTab: (id: string) => Promise<void>;
  selectTab: (id: string) => Promise<void>;
}

export const useTabsStore = create<TabsState>()((set, get) => ({
  tabs: [],
  activeTab: null,
  isRemote: false,
  cwd: "",
  remoteDir: null,
  remoteLabel: "",
  programStatus: {},
  setProgramStatus: (tabId, status) =>
    set((s) => {
      const current = s.programStatus[tabId];
      if (status === null) {
        if (!current) return {};
        const next = { ...s.programStatus };
        delete next[tabId];
        return { programStatus: next };
      }
      // A rapid stream of the same record (pi re-reports on every turn) must not
      // churn every subscriber: same state/msg/progress means same picture.
      if (
        current &&
        current.state === status.state &&
        current.msg === status.msg &&
        current.progress === status.progress &&
        current.kind === status.kind &&
        current.title === status.title
      ) {
        return {};
      }
      return { programStatus: { ...s.programStatus, [tabId]: status } };
    }),
  setTabs: (tabs) =>
    set((s) => {
      // Main's list is authoritative: records for tabs that no longer exist
      // would otherwise leak for the lifetime of the window.
      const live = new Set(tabs.map((t) => t.id));
      const kept = Object.keys(s.programStatus).filter((id) => live.has(id));
      if (kept.length === Object.keys(s.programStatus).length) return { tabs };
      const programStatus: Record<string, TabProgramStatus> = {};
      for (const id of kept) programStatus[id] = s.programStatus[id];
      return { tabs, programStatus };
    }),
  setActiveTab: (activeTab) => set({ activeTab }),
  setIsRemote: (isRemote) => set({ isRemote }),
  setCwd: (cwd) => set({ cwd }),
  setRemoteDir: (remoteDir) => set({ remoteDir }),
  setRemoteLabel: (remoteLabel) => set({ remoteLabel }),
  showTabImmediately: (tab, active) =>
    set((s) => {
      const idx = s.tabs.findIndex((t) => t.id === tab.id);
      const tabs = idx >= 0 ? [...s.tabs] : [...s.tabs, tab];
      if (idx >= 0) tabs[idx] = { ...tabs[idx], ...tab };
      const nextIsRemote = active?.isRemote ?? !!tab.isRemote;
      const nextCwd = active?.cwd ?? tab.cwd;
      return {
        tabs,
        activeTab: tab.id,
        cwd: nextCwd,
        isRemote: nextIsRemote,
        remoteDir: active?.remoteDir !== undefined ? active.remoteDir : nextIsRemote ? nextCwd : null,
        remoteLabel: active?.remoteLabel ?? (nextIsRemote ? s.remoteLabel : ""),
      };
    }),
  applyActive: ({ id, cwd, isRemote, remoteDir, remoteLabel }) =>
    set((s) => ({
      activeTab: id,
      cwd,
      isRemote: isRemote ?? s.isRemote,
      remoteDir: remoteDir !== undefined ? remoteDir : s.remoteDir,
      remoteLabel: remoteLabel !== undefined ? remoteLabel : s.remoteLabel,
    })),
  createTab: async () => {
    const s = get();
    if (s.isRemote && s.activeTab) {
      const remote = await window.api.remote.getInfo(s.activeTab);
      if (remote) {
        const remotePath = s.remoteDir || remote.path || s.cwd || ".";
        if ((remote as { isWsl?: boolean }).isWsl) {
          const id = await window.api.tab.create({
            cwd: s.cwd || ".",
            wsl: { distro: remote.host, path: remotePath },
          });
          get().showTabImmediately(
            { id, cwd: remotePath, title: remote.host, isRemote: true, isWsl: true, wslDistro: remote.host, pi: true, mode: "rpc" },
            { cwd: remotePath, isRemote: true, remoteDir: remotePath, remoteLabel: `WSL ${remote.host}` },
          );
        } else {
          const id = await window.api.tab.create({
            cwd: s.cwd || ".",
            remote: {
              host: remote.host,
              user: remote.user,
              port: remote.port,
              path: remotePath,
              password: remote.password,
              agentDir: (remote as { agentDir?: string }).agentDir,
            },
          });
          get().showTabImmediately(
            { id, cwd: remotePath, title: remote.host, isRemote: true, pi: true, mode: "rpc" },
            { cwd: remotePath, isRemote: true, remoteDir: remotePath, remoteLabel: `${remote.user}@${remote.host}` },
          );
        }
        return;
      }
    }
    const cwd = s.cwd || "D:/其余文件/项目/agent";
    const id = await window.api.tab.create({ cwd });
    const title = cwd.replace(/\\/g, "/").split("/").pop() || cwd;
    // Local tabs default to the terminal view (pty TUI); tabs:update confirms
    // the mode. The chat view is one click away via the TabBar button.
    get().showTabImmediately(
      { id, cwd, title, pi: true, mode: "sdk" }, { cwd, isRemote: false, remoteDir: null, remoteLabel: "" });
  },
  closeTab: async (id) => {
    // The row goes now, not after the round trip. Main emits tabs:update (and
    // tabs:active) after EVERY close, including one it does not know, so the
    // authoritative list arrives either way and this needs no rollback of its
    // own; dropping the tab here also stops `retainTabs` from keeping the
    // closed tab's chat state alive.
    set((s) => {
      const index = s.tabs.findIndex((t) => t.id === id);
      if (index < 0) return {};
      const tabs = s.tabs.filter((t) => t.id !== id);
      // Which row to show in the meantime: main's tabs:active names the
      // authoritative next tab, so this only avoids a one-frame 「没有活动标签」
      // flash while the close travels.
      const next = s.activeTab === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null) : s.activeTab;
      const programStatus = { ...s.programStatus };
      delete programStatus[id];
      return { tabs, activeTab: next, programStatus };
    });
    await window.api.tab.close(id);
  },
  selectTab: async (id) => {
    // Same-frame feedback: the highlight moves on the click, not on the reply.
    // Only `activeTab` — main's tabs:active payload carries the authoritative
    // cwd / isRemote / remoteDir, which the activation handler applies on
    // arrival.
    const previous = get().activeTab;
    // Main is still asked even when this tab is already active: its tabs:active
    // reply is what re-syncs cwd / sessions for the tab (a re-click is a cheap
    // refresh), and the round trip costs nothing to the click's feedback.
    if (id !== previous) set({ activeTab: id });
    // Reconcile, best-effort and explicitly so (not a bare catch): a tab main
    // has already closed answers `false`, and a wedged main process answers
    // nothing. Both mean the claim cannot stand, so it reverts — but only if
    // the user has not moved on to another tab since.
    const revert = () => {
      if (get().activeTab === id) set({ activeTab: previous });
    };
    try {
      const ok = await withDeadline(window.api.tab.activate(id), ACTIVE_RECONCILE_MS, "tab:activate");
      if (!ok) revert();
    } catch {
      revert();
    }
  },
}));
