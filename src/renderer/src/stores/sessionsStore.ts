// Project + session sidebar state: the project catalog, per-project session
// lists, hydration progress, batch selection.
//
// 「事件 → 项目归属」知识全部内化为 store action（applyRemoteSessionsUpdate /
// applyLocalSessionsUpdate / applyActiveTabSessions / applyProjectScanResult）：
// cacheId 派生、agentDir 反查、WSL distro 特判、路径归一都只住这里，事件订阅方
// （SidebarPane / App / RemoteDialog）只负责把 wire 事件转交。UI 披露类 setter
// （loading/trees/selection/expanded）不属归属推导，保留直通口。
import { create } from "zustand";
import { useTabsStore } from "./tabsStore";
import { useTreeStore, sortFileNodes } from "./treeStore";
import { useUiStore } from "./uiStore";
import { apply, type Updater } from "./utils";
import { buildRemoteKey, remoteSessionCacheKey } from "./remote-servers";
import { projectProfile, projectTarget, type TargetRef } from "./remote-target";
import { useRemoteStore } from "./remoteStore";
import { askConfirm } from "./confirmStore";
import { withDeadline } from "../../../shared/with-deadline";
import type {
  AutoFollowSettings,
  FileNode,
  ProjectGroup,
  ProjectListItem,
  ProjectSessionStatus,
  RemoteFileDiagnostics,
  RemoteHistoryItem,
  RemoteHydrationState,
  RemoteServerGroup,
  SessionItem,
} from "./types";
import type { SessionListItem } from "../../../shared/api";
import { needsHydration as needsHydrationShared } from "../../../shared/session-hydration";

// Moved to remote-servers.ts (pure module); re-exported for existing call sites.
export { buildRemoteKey, remoteSessionCacheKey };

/**
 * 「这一行还没水合」的唯一定义现在住在 `shared/session-hydration.ts`（main 的调度与
 * 侧栏的「同步中…」共用一份）。这里只做 re-export，既有 import 路径不变。
 */
export { needsHydration } from "../../../shared/session-hydration";


/**
 * Bound for the two SFTP reads a remote project row depends on (root listing,
 * session list). 30s is ~2x the worst measured round trip for a hydrated
 * remote session listing and sits between the two deadline stages Phase 2
 * introduces (visible stall at ~10s, terminal error at ~30s).
 */
const REMOTE_ROOT_LIST_DEADLINE_MS = 30_000;

// --- Shared helpers (were module-level in App.tsx) -------------------------

export const sessionLabel = (s: SessionItem): string => {
  const label = (s.name || s.firstMessage || "").trim();
  return label ? label.slice(0, 40) : "正在加载会话信息…";
};

const pathTitle = (path: string) => path.replace(/\\/g, "/").split("/").pop() || path;

/** Patch a renamed session into one session list, preserving identity: rows
 *  that already carry the name keep their object (the sidebar's rows are
 *  memoized) and an unchanged list keeps its array reference. */
export function withSessionName(list: SessionItem[], path: string, name: string): SessionItem[] {
  let changed = false;
  const next = list.map((s) => {
    if (s.path !== path || s.name === name) return s;
    changed = true;
    return { ...s, name };
  });
  return changed ? next : list;
}

/** Same patch across a keyed list map (per-project local lists, remote caches).
 *  Lists that do not hold the session keep their identity, and so does the map. */
export function withSessionNameInLists(
  lists: Record<string, SessionItem[]>,
  path: string,
  name: string,
): Record<string, SessionItem[]> {
  let changed = false;
  const next: Record<string, SessionItem[]> = { ...lists };
  for (const [key, list] of Object.entries(lists)) {
    const patched = withSessionName(list, path, name);
    if (patched !== list) {
      changed = true;
      next[key] = patched;
    }
  }
  return changed ? next : lists;
}

/** Local-path equality: separators and trailing slashes don't change identity
 *  ("D:\a\b" === "D:/a/b/" for project matching). Owned here so the three
 *  event-to-project matching sites share one normalization. */
const normLocalPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

/** In-flight open guards (module-level, not reactive: never a re-render). */
const openingSessions = new Set<string>();

interface SessionsState {
  // Project catalog
  projects: ProjectListItem[];
  remoteHistory: RemoteHistoryItem[];
  refreshProjects: () => Promise<void>;
  setProjects: (projects: ProjectListItem[]) => void;
  upsertProject: (project: ProjectListItem) => void;
  setRemoteHistory: (items: RemoteHistoryItem[]) => void;

  // Active local session list + per-project lists
  sessions: SessionItem[];
  projectSessions: Record<string, SessionItem[]>;
  remoteSessions: Record<string, SessionItem[]>;
  projectLoading: Record<string, boolean>;
  projectSessionStatus: Record<string, ProjectSessionStatus>;
  projectErrors: Record<string, string | undefined>;
  projectDiagnostics: Record<string, RemoteFileDiagnostics | undefined>;
  projectTrees: Record<string, import("./types").FileNode[]>;
  selectedSessions: Set<string>;
  remoteHydration: RemoteHydrationState;
  expandedProjects: Set<string>;

  loadSessions: (cwd?: string) => Promise<void>;
  /**
   * 「归属推导」action：main 的背景水合/标题轮询推送（session:remote-updated）。
   * 三段语义：①远程缓存按 cacheId（remoteKey 优先，退 emitting tab）落盘，
   * agentDir 反查（项目档案优先，退 tab）；②projectSessions 按
   * 远程键/distro/tabId 匹配写入；③全量水合完成且同源时清「同步中」。
   * 视图层只转交事件，不再持有归属知识。
   */
  applyRemoteSessionsUpdate: (event: {
    tabId?: string;
    remoteKey?: string;
    remoteCwd: string;
    sessions: SessionListItem[];
    hydratedCount?: number;
    totalCount?: number;
  }) => void;
  /** 本地会话目录变化（session:local-updated）→ 按 norm 归一匹配本地项目行。 */
  applyLocalSessionsUpdate: (cwd: string, sessions: SessionListItem[]) => void;
  /** 激活标签页附带的热缓存列表（SessionIndex）→ 跳过 session:list 往返。 */
  applyActiveTabSessions: (cwd: string, sessions: SessionListItem[]) => void;
  /** 对话框自己扫描出的项目列表（RemoteDialog 添加服务器后的首次 listRemote）。 */
  applyProjectScanResult: (
    projectId: string,
    result: { sessions: SessionListItem[]; error?: string; diagnostics?: RemoteFileDiagnostics },
  ) => void;
  setProjectLoading: (updater: Updater<Record<string, boolean>>) => void;
  setProjectSessionStatus: (updater: Updater<Record<string, ProjectSessionStatus>>) => void;
  setProjectTrees: (updater: Updater<Record<string, import("./types").FileNode[]>>) => void;
  setSelectedSessions: (updater: Updater<Set<string>>) => void;
  setExpandedProjects: (updater: Updater<Set<string>>) => void;

  // Session lifecycle actions
  openSession: (session: SessionItem, projectCwd?: string) => Promise<void>;
  openRemoteSession: (project: ProjectGroup, session: SessionItem) => Promise<void>;
  deleteSession: (session: SessionItem, project?: ProjectGroup) => Promise<void>;
  /** Rename a session (right-click in the sidebar, every section). Routed
   *  through pi when that session is open, appended to its file otherwise. */
  renameSession: (session: SessionItem, name: string, project?: ProjectGroup) => Promise<{ ok: boolean; error?: string }>;
  batchDelete: (project?: ProjectGroup) => Promise<void>;
  toggleSessionSelect: (path: string) => void;
  selectAllSessions: (items: SessionItem[]) => void;

  // Project explorer orchestration (hydration phases + cache fast paths)
  toggleProject: (project: ProjectGroup) => Promise<void>;
  deleteProject: (project: ProjectGroup) => Promise<void>;
  /** Re-list one remote project (hydration retry). */
  refreshRemoteSessions: (project: ProjectGroup) => Promise<void>;
  /** Cascade-delete a whole SSH server node: close its tabs, remove its
   *  project entries and its saved connection (server files untouched). */
  deleteServer: (server: RemoteServerGroup) => Promise<void>;
  newProjectSession: (project: ProjectGroup) => Promise<void>;

  // Project catalog actions (used by the native picker + remote dir picker)
  addLocalProject: (dir: string) => Promise<void>;
  addRemoteProject: (remote: { host: string; user: string; port?: number; path: string; password?: string; agentDir?: string }) => Promise<void>;
  addWslProject: (distro: string, path: string) => Promise<void>;
}

/**
 * 删除后的**增量**收尾：把这几个 path 从三处缓存里剔掉，不重新列举。
 *
 * 三处：`sessions`（当前 cwd 的旧列表）、`projectSessions`（按项目）、`remoteSessions`
 * （按远端缓存键）。改前这里靠「整列表重读」来保证「已删会话不得残留在侧边栏」：
 * 本地一次 `session.list`（整目录重扫），远程更狠 —— `listRemote` 回来时会话集合变了，
 * main 把 `hydratedCount` 归零，于是**所有**会话重新水合（每行一次名字查询 + 头尾窗口
 * 读），侧栏一片「同步中…」。只剔掉这几行同样满足那条不变量，且其余行的对象身份不变。
 */
function pruneSessionRows(
  set: (updater: Partial<SessionsState> | ((s: SessionsState) => Partial<SessionsState>)) => void,
  paths: string[],
): void {
  if (paths.length === 0) return;
  const gone = new Set(paths);
  set((s) => {
    const prune = (list: SessionItem[]): SessionItem[] => {
      const next = list.filter((item) => !gone.has(item.path));
      return next.length === list.length ? list : next;
    };
    const pruneMap = (map: Record<string, SessionItem[]>): Record<string, SessionItem[]> => {
      let changed = false;
      const next: Record<string, SessionItem[]> = {};
      for (const [key, list] of Object.entries(map)) {
        const out = prune(list);
        if (out !== list) changed = true;
        next[key] = out;
      }
      return changed ? next : map;
    };
    const sessions = prune(s.sessions);
    const projectSessions = pruneMap(s.projectSessions);
    const remoteSessions = pruneMap(s.remoteSessions);
    if (sessions === s.sessions && projectSessions === s.projectSessions && remoteSessions === s.remoteSessions) return {};
    return { sessions, projectSessions, remoteSessions };
  });
}

export const useSessionsStore = create<SessionsState>()((set, get) => ({
  projects: [],
  remoteHistory: [],
  refreshProjects: async () => {
    try {
      set({ projects: await window.api.project.list() });
    } catch {
      set({ projects: [] });
    }
  },
  setProjects: (projects) => set({ projects }),
  upsertProject: (project) =>
    set((s) => {
      const idx = s.projects.findIndex((p) => p.id === project.id);
      if (idx < 0) return { projects: [...s.projects, project] };
      const next = [...s.projects];
      next[idx] = project;
      return { projects: next };
    }),
  setRemoteHistory: (remoteHistory) => set({ remoteHistory }),

  sessions: [],
  projectSessions: {},
  remoteSessions: {},
  projectLoading: {},
  projectSessionStatus: {},
  projectErrors: {},
  projectDiagnostics: {},
  projectTrees: {},
  selectedSessions: new Set<string>(),
  remoteHydration: { phase: "idle" },
  expandedProjects: new Set<string>(),

  loadSessions: async (cwd) => {
    try {
      const list = (await window.api.session.list(cwd)) as SessionItem[];
      set({ sessions: list });
    } catch {
      set({ sessions: [] });
    }
  },

  applyRemoteSessionsUpdate: (event) => {
    const { tabId, remoteKey, remoteCwd, sessions, hydratedCount, totalCount } = event;
    const rows = sessions as SessionItem[];
    const tabs = useTabsStore.getState().tabs;
    const allProjects = get().projects;
    // Which server this event belongs to: the connection profile when main
    // knows it (tab-independent), else the emitting tab (WSL).
    const cacheId = remoteKey ?? tabId;

    // ① 远程缓存：agentDir 反查（项目档案 → emitting tab → 空）。
    set((s) => {
      if (!cacheId) return s;
      const agentDir =
        allProjects.find(
          (p) => p.type === "remote" && p.path === remoteCwd && buildRemoteKey(p.host, p.user, p.port, p.agentDir) === remoteKey,
        )?.agentDir ?? tabs.find((t) => t.id === tabId)?.remoteAgentDir ?? "";
      return { remoteSessions: { ...s.remoteSessions, [remoteSessionCacheKey(cacheId, remoteCwd, agentDir)]: rows } };
    });

    // ② projectSessions：WSL 按 distro 匹配 emitting tab；SSH 按远程键
    //    （tab 缺席时用 tabId → tab.remoteKey 兑底）。
    set((s) => {
      let changed = false;
      const next = { ...s.projectSessions };
      for (const project of allProjects) {
        if (project.path !== remoteCwd || !project.id) continue;
        if (project.type === "wsl") {
          // WSL projects have no remoteKey; match the emitting tab via distro.
          const matchesTab = !!tabId && tabs.some((t) => t.id === tabId && t.isWsl && t.wslDistro === project.distro);
          if (matchesTab) {
            next[project.id] = rows;
            changed = true;
          }
        } else if (project.type === "remote") {
          if (!project.host || !project.user) continue;
          const projectRemoteKey = buildRemoteKey(project.host, project.user, project.port, project.agentDir);
          const matches = remoteKey
            ? projectRemoteKey === remoteKey
            : !!tabId && tabs.some((t) => t.id === tabId && t.isRemote && t.remoteKey === projectRemoteKey);
          if (matches) {
            next[project.id] = rows;
            changed = true;
          }
        }
      }
      return changed ? { projectSessions: next } : s;
    });

    // ③ 全量水合完成且同源 → 清「同步中」。main 还在补齐时，第一条事件不得
    //    清掉进度（行还在「同步中」）。
    const allHydrated =
      typeof hydratedCount === "number" && typeof totalCount === "number"
        ? hydratedCount >= totalCount
        : rows.every((s) => !needsHydrationShared(s));
    if (!allHydrated) return;
    const sameTarget = remoteKey
      ? get().remoteHydration.remoteKey === remoteKey && get().remoteHydration.remoteCwd === remoteCwd
      : get().remoteHydration.tabId === tabId && get().remoteHydration.remoteCwd === remoteCwd;
    if (sameTarget) set({ remoteHydration: { phase: "idle" } });
  },

  applyLocalSessionsUpdate: (cwd, sessions) => {
    const updated = normLocalPath(cwd);
    set((s) => {
      let changed = false;
      const next = { ...s.projectSessions };
      for (const p of s.projects) {
        if (p.type !== "local" || !p.cwd) continue;
        if (normLocalPath(p.cwd) !== updated) continue;
        next[p.id] = sessions as SessionItem[];
        changed = true;
      }
      return changed ? { projectSessions: next } : s;
    });
  },

  applyActiveTabSessions: (cwd, sessions) => {
    const rows = sessions as SessionItem[];
    set((s) => {
      let changed = false;
      const next = { ...s.projectSessions };
      for (const p of s.projects) {
        if (p.type !== "local" || !p.cwd) continue;
        if (normLocalPath(p.cwd) !== normLocalPath(cwd)) continue;
        next[p.id] = rows;
        changed = true;
      }
      const projectSessions = changed ? next : s.projectSessions;
      return s.sessions === rows ? { projectSessions } : { sessions: rows, projectSessions };
    });
  },

  applyProjectScanResult: (projectId, result) => {
    set((s) => ({
      projectSessions: { ...s.projectSessions, [projectId]: result.sessions as SessionItem[] },
      projectErrors: { ...s.projectErrors, [projectId]: result.error },
      projectDiagnostics: { ...s.projectDiagnostics, [projectId]: result.diagnostics },
    }));
  },

  setProjectLoading: (updater) => set((s) => ({ projectLoading: apply(s.projectLoading, updater) })),
  setProjectSessionStatus: (updater) => set((s) => ({ projectSessionStatus: apply(s.projectSessionStatus, updater) })),
  setProjectTrees: (updater) => set((s) => ({ projectTrees: apply(s.projectTrees, updater) })),
  setSelectedSessions: (updater) => set((s) => ({ selectedSessions: apply(s.selectedSessions, updater) })),
  setExpandedProjects: (updater) => set((s) => ({ expandedProjects: apply(s.expandedProjects, updater) })),

  openSession: async (session, projectCwd) => {
    if (openingSessions.has(session.path)) return;
    const existing = useTabsStore.getState().tabs.find((t) => t.sessionPath === session.path);
    if (existing) {
      const ok = await window.api.tab.activate(existing.id);
      if (ok) useTabsStore.getState().setActiveTab(existing.id);
      return;
    }
    openingSessions.add(session.path);
    try {
      const cwd = projectCwd || useTabsStore.getState().cwd;
      const id = await window.api.tab.create({
        cwd,
        sessionPath: session.path,
        continueRecent: false,
        title: sessionLabel(session),
      });
      useTabsStore.getState().showTabImmediately({ id, cwd, sessionPath: session.path, title: sessionLabel(session), pi: true, mode: "sdk" }, { cwd, isRemote: false, remoteDir: null, remoteLabel: "" });
    } finally {
      openingSessions.delete(session.path);
    }
  },
  openRemoteSession: async (project, session) => {
    if (openingSessions.has(session.path)) return;
    const projectRemoteKey = project.remoteKey ?? buildRemoteKey(project.host, project.user, project.port, project.agentDir);
    // Reuse an already-open tab for this session (same server, so two servers
    // with identical paths never share a tab).
    const existing = useTabsStore.getState().tabs.find((t) => t.sessionPath === session.path && t.remoteKey === projectRemoteKey);
    if (existing) {
      const ok = await window.api.tab.activate(existing.id);
      if (ok) useTabsStore.getState().setActiveTab(existing.id);
      return;
    }
    // The project row carries the whole connection profile, so opening a
    // session needs no connection tab and no remote:get-info round trip.
    const isWsl = (project.port ?? 22) === 0;
    openingSessions.add(session.path);
    try {
      if (isWsl) {
        const distro = project.host ?? "";
        const id = await window.api.tab.create({
          cwd: useTabsStore.getState().cwd || ".",
          sessionPath: session.path,
          title: sessionLabel(session),
          wsl: { distro, path: project.cwd },
        });
        useTabsStore.getState().showTabImmediately(
          { id, cwd: project.cwd, sessionPath: session.path, title: sessionLabel(session), isRemote: true, isWsl: true, wslDistro: distro, pi: true, mode: "rpc" },
          { cwd: project.cwd, isRemote: true, remoteDir: project.cwd, remoteLabel: `WSL ${distro}` },
        );
      } else {
        const id = await window.api.tab.create({
          cwd: useTabsStore.getState().cwd || ".",
          sessionPath: session.path,
          title: sessionLabel(session),
          remote: {
            host: project.host ?? "",
            user: project.user ?? "",
            port: project.port,
            path: project.cwd,
            password: project.password,
            agentDir: project.agentDir,
          },
        });
        useTabsStore.getState().showTabImmediately(
          {
            id,
            cwd: project.cwd,
            sessionPath: session.path,
            title: sessionLabel(session),
            isRemote: true,
            remoteHost: project.host,
            remoteUser: project.user,
            remotePort: project.port ?? 22,
            remoteAgentDir: project.agentDir,
            remoteKey: projectRemoteKey,
            pi: true,
            mode: "rpc",
          },
          { cwd: project.cwd, isRemote: true, remoteDir: project.cwd, remoteLabel: `${project.user}@${project.host}` },
        );
      }
    } finally {
      openingSessions.delete(session.path);
    }
  },
  deleteSession: async (session, project) => {
    if (!(await askConfirm({ title: "删除该会话？", detail: sessionLabel(session), confirmLabel: "删除", danger: true }))) return;
    const opened = useTabsStore.getState().tabs.filter((t) => t.sessionPath === session.path);
    for (const tab of opened) {
      try {
        await window.api.tab.close(tab.id);
      } catch {
        /* 标签页可能已关闭，忽略 */
      }
    }
    const target = project ? projectTarget(project) : undefined;
    const result = await window.api.session.delete(session.path, target);
    if (!result.ok) {
      alert(`删除失败: ${result.error}`);
      return;
    }
    // 删一行只改一行（见 pruneSessionRows）：不重新列举、不重读远端、
    // 也不重扫任何项目的会话目录。
    pruneSessionRows(set, [session.path]);
  },
  renameSession: async (session, name, project) => {
    const trimmed = name.replace(/[\r\n]+/g, " ").trim();
    if (!trimmed) return { ok: false, error: "名称不能为空" };
    // An OPEN session is renamed through its own pi process — the same path
    // `/name` uses (`set_session_name`). pi owns that file while it runs, so
    // writing it from outside could fork the branch tree; a closed session gets
    // pi's own appended `session_info` entry instead (see main/session-rename.ts).
    const open = useTabsStore
      .getState()
      .tabs.find((t) => t.sessionPath === session.path && (t.mode === "rpc" || t.mode === "sdk"));
    let result: { ok: boolean; error?: string };
    if (open) {
      const res = await window.api.tab.rpcRequest(open.id, { type: "set_session_name", name: trimmed }, 15_000);
      result = res.success ? { ok: true } : { ok: false, error: res.error ?? "设置会话名失败" };
    } else {
      result = await window.api.session.rename(session.path, trimmed, project ? projectTarget(project) : undefined);
    }
    if (!result.ok) return result;
    // Patch the name in place instead of re-listing: a re-list would flash the
    // just-renamed row back to "同步中…" / "加载中". Main stays the authority —
    // the file's new mtime (or the patched remote cache) is what the next poll
    // and hydration see.
    set((s) => {
      const sessions = withSessionName(s.sessions, session.path, trimmed);
      const projectSessions = withSessionNameInLists(s.projectSessions, session.path, trimmed);
      const remoteSessions = withSessionNameInLists(s.remoteSessions, session.path, trimmed);
      if (sessions === s.sessions && projectSessions === s.projectSessions && remoteSessions === s.remoteSessions) return {};
      return { sessions, projectSessions, remoteSessions };
    });
    // The middle tab bar shows the same label as the left list (tabs:update is
    // the authority; this is the same-frame feedback).
    const tabs = useTabsStore.getState().tabs;
    if (tabs.some((t) => t.sessionPath === session.path && t.title !== trimmed)) {
      useTabsStore.getState().setTabs(tabs.map((t) => (t.sessionPath === session.path ? { ...t, title: trimmed } : t)));
    }
    return { ok: true };
  },
  batchDelete: async (project) => {
    const selected = get().selectedSessions;
    if (selected.size === 0) return;
    if (!(await askConfirm({ title: `确定删除已选中的 ${selected.size} 个会话？`, detail: "此操作不可撤销。", confirmLabel: "删除", danger: true }))) return;
    const paths = [...selected];
    try {
      const tabsNow = useTabsStore.getState().tabs;
      for (const tab of tabsNow) {
        if (tab.sessionPath && paths.includes(tab.sessionPath)) {
          try {
            await window.api.tab.close(tab.id);
          } catch {
            /* 标签页可能已关闭，忽略 */
          }
        }
      }
      let ok = 0;
      const errors: string[] = [];
      for (const path of paths) {
        try {
          const result = await window.api.session.delete(path);
          if (result.ok) ok += 1;
          else errors.push(`${path}：${result.error ?? "未知错误"}`);
        } catch (err) {
          errors.push(`${path}：${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const fail = errors.length;
      if (fail > 0) {
        const detail = errors.slice(0, 5).join("\n");
        alert(`删除完成：${ok} 个成功，${fail} 个失败${errors.length > 5 ? `（还有 ${errors.length - 5} 个省略）` : ""}\n\n${detail}`);
      }
      if (ok > 0) pruneSessionRows(set, paths);
    } catch (err) {
      alert(`批量删除出错：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      set({ selectedSessions: new Set() });
    }
  },
  toggleSessionSelect: (path) =>
    set((s) => {
      const next = new Set(s.selectedSessions);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { selectedSessions: next };
    }),
  selectAllSessions: (items) =>
    set((s) => {
      const next = new Set(s.selectedSessions);
      const allSelected = items.every((x) => next.has(x.path));
      for (const session of items) {
        if (allSelected) next.delete(session.path);
        else next.add(session.path);
      }
      return { selectedSessions: next };
    }),

  toggleProject: async (project) => {
    const willExpand = !get().expandedProjects.has(project.key);
    set((s) => {
      const next = new Set(s.expandedProjects);
      if (next.has(project.key)) next.delete(project.key);
      else next.add(project.key);
      return { expandedProjects: next };
    });

    // COLLAPSING IS A DISCLOSURE ACTION: it hides this project's session rows
    // and touches nothing else. It used to run the whole "enter the project"
    // path below — which activates the row's tab and re-points cwd/tree. For a
    // WSL distro row (and for an SSH server with no shell tab) that tabId is
    // just the FIRST tab of the connection, so collapsing a project moved the
    // reader to a different session in the middle pane. The only thing a
    // collapse still owes the connection: stop the background hydration it
    // would otherwise keep taking slots for (ADR 2026-09-11 focus rule).
    if (!willExpand) {
      if (project.type === "remote") {
        await window.api.session.setRemoteHydrationPaused(project.tabId ?? projectTarget(project), project.cwd, true);
      }
      return;
    }

    if (project.type === "local") {
      const hasCachedSessions = !!get().projectSessions[project.key]?.length;
      if (!hasCachedSessions) {
        set((s) => ({ projectLoading: { ...s.projectLoading, [project.key]: true } }));
        const list = await window.api.session.list(project.cwd);
        set((s) => ({
          projectSessions: { ...s.projectSessions, [project.key]: list as SessionItem[] },
          projectSessionStatus: { ...s.projectSessionStatus, [project.key]: list.length > 0 ? "ready" : "empty" },
          projectLoading: { ...s.projectLoading, [project.key]: false },
        }));
      }
      useTabsStore.getState().setCwd(project.cwd);
      useTabsStore.getState().setRemoteDir(null);
      useTabsStore.getState().setIsRemote(false);
      await useTreeStore.getState().loadTree(undefined, undefined, project.cwd, { isRemote: false });
      return;
    }

    // WSL projects are browsed through the PROFILE target too ({wsl:{distro}}):
    // \wsl$ reads never needed a tab. The old auto-connect (open a chat tab
    // for a distro with none) was removed 2026-12-08 — same rule as SSH
    // projects: sidebar clicks never spawn tabs; only opening a session or
    // newProjectSession does.

    // SSH projects probe on every expansion (WSL has no credential, so it
    // skips this): a stale/wrong saved password must surface the login dialog
    // instead of letting SFTP fail silently into an eternal
    // "正在加载会话信息". probeIfNeeded skips the round trip when this
    // profile connected seconds ago, so repeat clicks stay instant.
    const isWslProject = (project.port ?? 22) === 0;
    if (!isWslProject && project.host && project.user) {
      const outcome = await useRemoteStore.getState().probeIfNeeded({
        host: project.host,
        user: project.user,
        port: project.port,
        password: project.password,
        agentDir: project.agentDir,
      });
      if (!outcome.ok) {
        // Roll back the optimistic expansion so a failed probe doesn't leave
        // the row stuck on the eternal "远程会话加载中…" spinner.
        set((s) => {
          const expandedProjects = new Set(s.expandedProjects);
          expandedProjects.delete(project.key);
          return {
            expandedProjects,
            projectErrors: { ...s.projectErrors, [project.key]: outcome.needPassword
              ? `需要登录 ${project.user}@${project.host}：请点击左侧服务器节点输入密码`
              : outcome.error || `无法连接 ${project.user}@${project.host}` },
            projectSessionStatus: { ...s.projectSessionStatus, [project.key]: "error" },
          };
        });
        return;
      }
    }

    // How the follow-up calls address this project: always the connection
    // profile (main resolves file/session reads from it; see resolveTarget).
    // WSL projects have no remoteKey; the profile shape carries the distro.
    // Sidebar clicks no longer activate tabs (2026-12-08, both for WSL and
    // for the SSH projects whose expansion used to activate their live tab).
    const profile = projectProfile(project);
    const isWslProfile = "distro" in profile;
    const target: TargetRef = projectTarget(project);
    const cacheId = project.remoteKey
      ?? (isWslProfile ? `wsl:${profile.distro}` : buildRemoteKey(project.host, project.user, project.port, project.agentDir));

    useTabsStore.setState({
      // A profile-backed project has no tab to activate: the middle pane keeps
      // whatever the user had open instead of jumping to a bare shell.
      isRemote: true,
      remoteDir: project.cwd,
      cwd: project.cwd,
      remoteLabel: isWslProfile ? `WSL ${profile.distro}` : `${project.user}@${project.host}`,
    });
    // Record the origin BEFORE any cached tree is shown: file reads/mutations
    // must resolve against this project even while the activation handler's
    // async loadTree is still in flight.
    useTreeStore.setState({
      treeOrigin: {
        remote: isWslProfile ? undefined : profile,
        wsl: isWslProfile ? profile : undefined,
        dirPath: project.cwd,
        isRemote: true,
      },
    });

    const remoteCacheKey = remoteSessionCacheKey(cacheId, project.cwd, project.agentDir);
    await window.api.session.setRemoteHydrationPaused(target, project.cwd, false);
    await window.api.session.prioritizeRemote(target, project.cwd, 2);
    const st = get();
    const cachedTree = st.projectTrees[project.key] ?? useTreeStore.getState().remoteTreeCache[remoteCacheKey];
    if (cachedTree) useTreeStore.getState().setTree(sortFileNodes(cachedTree));

    /**
     * List the remote root and adopt it, with a caller-side deadline.
     *
     * Every "plain" IPC channel can hang forever: main bounds only the SFTP
     * *connect* (15s readyTimeout), so an established connection that goes
     * silent (NAT drop, roaming laptop, wedged server) leaves `client.list`
     * pending — and `try/finally` cannot rescue a promise that never settles.
     * Without this the row showed "远程会话加载中…" plus the "正在补全远程会话信息…"
     * toast forever: the one confirmed eternal-spinner path (docs/robustness-plan.md B2).
     */
    const adoptRemoteRootListing = async ({ clearHydration }: { clearHydration: boolean }): Promise<void> => {
      try {
        const nodes = (await withDeadline(
          window.api.file.list(target, project.cwd),
          REMOTE_ROOT_LIST_DEADLINE_MS,
          `列举远程目录 ${project.cwd}`,
        )) as FileNode[];
        const sortedNodes = sortFileNodes(nodes);
        useTreeStore.getState().setTree(sortedNodes);
        set((s) => ({ projectTrees: { ...s.projectTrees, [project.key]: sortedNodes } }));
        useTreeStore.setState((s) => ({ remoteTreeCache: { ...s.remoteTreeCache, [remoteCacheKey]: sortedNodes } }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        set((s) => ({
          projectErrors: { ...s.projectErrors, [project.key]: message },
          projectSessionStatus: { ...s.projectSessionStatus, [project.key]: "error" },
        }));
        // The tree placeholder is the only place a failed listing used to
        // show, and it is invisible once sessions exist — so say it out loud.
        useUiStore.getState().showToast(`远程文件加载失败：${message}`, "err", {
          failure: true,
          cause: message,
          target: { host: project.host, path: project.cwd },
          retry: () => void get().toggleProject(project),
        });
      } finally {
        // Whatever happened (ok / throw / deadline) the flags this path owns
        // land in a terminal state. Leaving them set is exactly how "一直加载中" happens.
        set((s) => ({ projectLoading: { ...s.projectLoading, [project.key]: false } }));
        if (clearHydration) set({ remoteHydration: { phase: "idle" } });
      }
    };

    // This is the EXPAND path (collapse returned above), so the guarded halves
    // of the old branch are gone: every statement here runs on a click that
    // opens the project.
    const cachedSessions = st.projectSessions[project.key] ?? st.remoteSessions[remoteCacheKey] ?? [];
    const hasCachedTree = !!cachedTree?.length;
    const hasCachedSessions = cachedSessions.length > 0;
    if (hasCachedSessions) {
      set((s) => ({ projectSessions: { ...s.projectSessions, [project.key]: cachedSessions } }));
    }
    if (hasCachedTree && hasCachedSessions) {
      set((s) => ({ projectSessionStatus: { ...s.projectSessionStatus, [project.key]: "ready" } }));
      void window.api.session.listRemote(target, project.cwd).then((listResult) => {
        set((s) => ({
          projectSessions: { ...s.projectSessions, [project.key]: listResult.sessions as SessionItem[] },
          projectErrors: { ...s.projectErrors, [project.key]: listResult.error },
          projectDiagnostics: { ...s.projectDiagnostics, [project.key]: listResult.diagnostics },
          projectSessionStatus: { ...s.projectSessionStatus, [project.key]: listResult.error ? "error" : listResult.sessions.length > 0 ? "ready" : "empty" },
        }));
      }).catch(() => undefined);
      set((s) => ({ projectLoading: { ...s.projectLoading, [project.key]: false } }));
      set({ remoteHydration: { phase: "idle" } });
      return;
    }
    set((s) => ({ projectLoading: { ...s.projectLoading, [project.key]: true } }));
    set((s) => ({ projectSessionStatus: { ...s.projectSessionStatus, [project.key]: hasCachedSessions ? "ready" : "loading" } }));
    set({ remoteHydration: { phase: hasCachedSessions ? "hydrating" : "loading", remoteKey: cacheId, remoteCwd: project.cwd } });

    if (!hasCachedSessions) {
      // Bounded like the root listing: this SFTP read runs on the same
      // possibly-wedged lease and it OWNS projectSessionStatus +
      // remoteHydration — hanging here is the row's eternal "加载中…".
      void withDeadline(
        window.api.session.listRemote(target, project.cwd),
        REMOTE_ROOT_LIST_DEADLINE_MS,
        `读取远程会话列表 ${project.cwd}`,
      ).then((listResult) => {
        set((s) => ({
          projectSessions: { ...s.projectSessions, [project.key]: listResult.sessions as SessionItem[] },
          projectErrors: { ...s.projectErrors, [project.key]: listResult.error },
          projectDiagnostics: { ...s.projectDiagnostics, [project.key]: listResult.diagnostics },
          projectSessionStatus: { ...s.projectSessionStatus, [project.key]: listResult.error ? "error" : listResult.sessions.length > 0 ? "ready" : "empty" },
          projectLoading: { ...s.projectLoading, [project.key]: false },
        }));
        set({ remoteHydration: { phase: "idle" } });
      }).catch((error) => {
        set((s) => ({
          projectErrors: { ...s.projectErrors, [project.key]: error instanceof Error ? error.message : String(error) },
          projectSessionStatus: { ...s.projectSessionStatus, [project.key]: "error" },
          projectLoading: { ...s.projectLoading, [project.key]: false },
        }));
        set({ remoteHydration: { phase: "idle" } });
      });
    } else {
      set((s) => ({ projectLoading: { ...s.projectLoading, [project.key]: false } }));
    }

    if (!hasCachedTree) await adoptRemoteRootListing({ clearHydration: false });
  },

  /**
   * Re-request one remote project's session list. Used by the "still completing"
   * note when rows stay unhydrated: main dequeues a failed hydration, so only a
   * fresh list re-schedules it. Does not touch expansion state.
   */
  refreshRemoteSessions: async (project) => {
    const target = projectTarget(project);
    try {
      await window.api.session.prioritizeRemote(target, project.cwd, 2);
      const listResult = await withDeadline(
        window.api.session.listRemote(target, project.cwd),
        REMOTE_ROOT_LIST_DEADLINE_MS,
        `读取远程会话列表 ${project.cwd}`,
      );
      set((s) => ({
        projectSessions: { ...s.projectSessions, [project.key]: listResult.sessions as SessionItem[] },
        projectErrors: { ...s.projectErrors, [project.key]: listResult.error },
        projectDiagnostics: { ...s.projectDiagnostics, [project.key]: listResult.diagnostics },
        projectSessionStatus: {
          ...s.projectSessionStatus,
          [project.key]: listResult.error ? "error" : listResult.sessions.length > 0 ? "ready" : "empty",
        },
      }));
    } catch (error) {
      useUiStore.getState().showToast(error instanceof Error ? error.message : "重新读取会话列表失败", "err", { failure: true });
    }
  },

  deleteProject: async (project) => {
    if (!(await askConfirm({ title: `删除项目 ${project.label}？`, detail: "这不会删除实际文件夹。", confirmLabel: "删除", danger: true }))) return;
    const ok = await window.api.project.delete(project.key);
    if (!ok) {
      alert("删除项目失败");
      return;
    }
    set((s) => {
      const next = new Set(s.expandedProjects);
      next.delete(project.key);
      return { expandedProjects: next };
    });
    await get().refreshProjects();
  },

  deleteServer: async (server) => {
    const n = server.projects.length;
    if (!(await askConfirm({ title: `删除服务器 ${server.label}？`, detail: `将移除 ${n} 个关联项目并关闭其已打开的标签。\n（不会删除服务器上的实际文件）`, confirmLabel: "删除", danger: true }))) return;
    // Close every tab for this server (connection shell + pi sessions) so the
    // node's "connected" source disappears along with the record.
    const tabsNow = useTabsStore.getState().tabs;
    for (const t of tabsNow) {
      if (t.isRemote && !t.isWsl && t.remoteKey === server.key) {
        try { await window.api.tab.close(t.id); } catch { /* 标签可能已关闭 */ }
      }
    }
    // Remove its project entries.
    for (const p of server.projects) {
      try { await window.api.project.delete(p.key); } catch { /* 忽略 */ }
    }
    // Drop the saved connection (history is the node's persistence).
    try {
      await window.api.remote.deleteHistory({ host: server.host, user: server.user, port: server.port, agentDir: server.agentDir });
    } catch { /* 忽略 */ }
    set((s) => {
      const expandedProjects = new Set(s.expandedProjects);
      for (const p of server.projects) expandedProjects.delete(p.key);
      return { expandedProjects };
    });
    await get().refreshProjects();
    window.api.remote.listHistory().then((list) => get().setRemoteHistory(list as RemoteHistoryItem[])).catch(() => {});
    useUiStore.getState().showToast(`已删除服务器 ${server.label}`, "ok");
  },

  newProjectSession: async (project) => {
    const tabsState = useTabsStore.getState();
    // WSL projects reuse type "remote" but are identified by port === 0 +
    // host = distro. Create a WSL tab (not SSH) for a new session.
    if (project.type === "remote" && (project.port ?? 22) === 0 && project.host) {
      const id = await window.api.tab.create({
        cwd: tabsState.cwd || ".",
        wsl: { distro: project.host, path: project.cwd },
      });
      useTabsStore.getState().showTabImmediately(
        { id, cwd: project.cwd, title: project.label, isRemote: true, isWsl: true, wslDistro: project.host, pi: true },
        { cwd: project.cwd, isRemote: true, remoteDir: project.cwd, remoteLabel: `WSL ${project.host}` },
      );
      const wslTabId = project.tabId || id;
      const wslListResult = await window.api.session.listRemote(wslTabId, project.cwd);
      set((s) => ({
        remoteSessions: { ...s.remoteSessions, [remoteSessionCacheKey(wslTabId, project.cwd)]: wslListResult.sessions as SessionItem[] },
        projectErrors: { ...s.projectErrors, [project.key]: wslListResult.error },
        projectDiagnostics: { ...s.projectDiagnostics, [project.key]: wslListResult.diagnostics },
        projectSessionStatus: { ...s.projectSessionStatus, [project.key]: wslListResult.error ? "error" : wslListResult.sessions.length > 0 ? "ready" : "empty" },
      }));
      return;
    }
    if (project.type === "remote") {
      // The project row carries the whole profile, so no connection tab and no
      // tab lookup are needed to open (or list) its sessions.
      const target = projectTarget(project);
      let remoteInfo = project.host && project.user && (project.port ?? 22) !== 0
        ? await window.api.remote.getInfo(target)
        : null;
      if (!remoteInfo && project.host && project.user) {
        remoteInfo = {
          host: project.host,
          user: project.user,
          port: project.port,
          path: project.cwd,
          password: project.password,
          agentDir: project.agentDir,
        };
      }
      if (!remoteInfo) return;
      const id = await window.api.tab.create({
        cwd: tabsState.cwd || ".",
        remote: {
          host: remoteInfo.host,
          user: remoteInfo.user,
          port: remoteInfo.port,
          path: project.cwd,
          password: remoteInfo.password,
          agentDir: (remoteInfo as { agentDir?: string }).agentDir,
        },
      });
      const remoteAgentDir = (remoteInfo as { agentDir?: string }).agentDir;
      useTabsStore.getState().showTabImmediately(
        {
          id,
          cwd: project.cwd,
          title: project.label,
          isRemote: true,
          remoteHost: remoteInfo.host,
          remoteUser: remoteInfo.user,
          remotePort: remoteInfo.port ?? 22,
          remoteAgentDir,
          remoteKey: buildRemoteKey(remoteInfo.host, remoteInfo.user, remoteInfo.port, remoteAgentDir),
          pi: true,
          mode: "rpc",
        },
        { cwd: project.cwd, isRemote: true, remoteDir: project.cwd, remoteLabel: `${remoteInfo.user}@${remoteInfo.host}` },
      );
      const remoteCacheId = project.remoteKey ?? buildRemoteKey(remoteInfo.host, remoteInfo.user, remoteInfo.port, remoteAgentDir);
      const remoteListResult = await window.api.session.listRemote(target, project.cwd);
      set((s) => ({
        remoteSessions: { ...s.remoteSessions, [remoteSessionCacheKey(remoteCacheId, project.cwd, remoteAgentDir)]: remoteListResult.sessions as SessionItem[] },
        projectErrors: { ...s.projectErrors, [project.key]: remoteListResult.error },
        projectDiagnostics: { ...s.projectDiagnostics, [project.key]: remoteListResult.diagnostics },
        projectSessionStatus: { ...s.projectSessionStatus, [project.key]: remoteListResult.error ? "error" : remoteListResult.sessions.length > 0 ? "ready" : "empty" },
      }));
      return;
    }
    const id = await window.api.tab.create({ cwd: project.cwd });
    useTabsStore.getState().showTabImmediately({ id, cwd: project.cwd, title: pathTitle(project.cwd), pi: true }, { cwd: project.cwd, isRemote: false, remoteDir: null, remoteLabel: "" });
  },

  addLocalProject: async (dir) => {
    const project = await window.api.project.addLocal(dir);
    get().upsertProject(project);
    await get().refreshProjects();
  },
  addRemoteProject: async (remote) => {
    const project = await window.api.project.addRemote(remote);
    get().upsertProject(project);
    await get().refreshProjects();
  },
  addWslProject: async (distro, path) => {
    const project = await window.api.project.addWsl(distro, path);
    get().upsertProject(project);
    await get().refreshProjects();
  },
}));


