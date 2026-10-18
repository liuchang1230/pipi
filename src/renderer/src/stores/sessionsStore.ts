// Project + session sidebar state: the project catalog, per-project session
// lists, hydration progress, batch selection. Setters accept either a direct
// value or an updater function (mirroring React's Dispatch<SetStateAction>).
// Session lifecycle (open/delete/batch) is owned here as store actions — the
// sidebar calls one action instead of threading a 9-item handler object; the
// "refresh caches after delete" invariant lives next to the delete itself.
import { create } from "zustand";
import { useTabsStore } from "./tabsStore";
import { useTreeStore, sortFileNodes } from "./treeStore";
import { useUiStore } from "./uiStore";
import { apply, type Updater } from "./utils";
import { buildRemoteKey, remoteSessionCacheKey } from "./remote-servers";
import { projectProfile, projectTarget, type TargetRef } from "./remote-target";
import { useRemoteStore } from "./remoteStore";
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

// Moved to remote-servers.ts (pure module); re-exported for existing call sites.
export { buildRemoteKey, remoteSessionCacheKey };

/**
 * A remote session listing carries metadata only (path/mtime); name, preview and
 * message count come from a later per-file hydration. Until that lands, the row
 * has no name, no preview and a placeholder count of 0 — rendering "0 条" would
 * be a lie. This predicate is the ONE definition of that state: the row's
 * "同步中…" label and the project's "正在补全会话信息（x/y）" note both use it, so
 * the notice cannot outlive the rows it describes (the floating notice it
 * replaces was driven by a separate flag and got stuck after a lost event).
 */
export function needsHydration(session: SessionItem): boolean {
  return session.name === null && session.firstMessage === "" && session.messageCount === 0;
}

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

/** In-flight open guards (module-level, not reactive: never a re-render). */
const openingSessions = new Set<string>();

/** In-flight auto-connect guards for remote/WSL projects (toggleProject).
 *  Keyed `ssh:<remoteKey>` / `wsl:<distro>` so rapid double-clicks on a
 *  disconnected project create exactly one connection tab. */
const connectingRemotes = new Set<string>();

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

  setSessions: (updater: Updater<SessionItem[]>) => void;
  loadSessions: (cwd?: string) => Promise<void>;
  setProjectSessions: (updater: Updater<Record<string, SessionItem[]>>) => void;
  setRemoteSessions: (updater: Updater<Record<string, SessionItem[]>>) => void;
  setProjectLoading: (updater: Updater<Record<string, boolean>>) => void;
  setProjectSessionStatus: (updater: Updater<Record<string, ProjectSessionStatus>>) => void;
  setProjectErrors: (updater: Updater<Record<string, string | undefined>>) => void;
  setProjectDiagnostics: (updater: Updater<Record<string, RemoteFileDiagnostics | undefined>>) => void;
  setProjectTrees: (updater: Updater<Record<string, import("./types").FileNode[]>>) => void;
  setSelectedSessions: (updater: Updater<Set<string>>) => void;
  setRemoteHydration: (updater: Updater<RemoteHydrationState>) => void;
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

/** After deleting session files, refresh any LOCAL project cache that held
 *  them so the sidebar never shows deleted rows. Shared by deleteSession and
 *  batchDelete (the invariant lives with the delete, not at call sites). */
async function refreshProjectCachesForDeleted(
  deletedPaths: string[],
  get: () => SessionsState,
  set: (updater: Partial<SessionsState> | ((s: SessionsState) => Partial<SessionsState>)) => void,
): Promise<void> {
  if (deletedPaths.length === 0) return;
  const deletedSet = new Set(deletedPaths);
  const st = get();
  for (const p of st.projects) {
    if (p.type !== "local" || !p.cwd) continue;
    const cached = st.projectSessions[p.id];
    if (!cached?.some((s) => deletedSet.has(s.path))) continue;
    // Functional updaters only: the loop may touch several projects, and a
    // snapshot taken once at the top would revert earlier updates (the
    // deleted session would reappear for the first project).
    set((s) => ({ projectSessionStatus: { ...s.projectSessionStatus, [p.id]: "loading" } }));
    try {
      const list = (await window.api.session.list(p.cwd)) as SessionItem[];
      set((s) => ({
        projectSessions: { ...s.projectSessions, [p.id]: list },
        projectSessionStatus: { ...s.projectSessionStatus, [p.id]: list.length > 0 ? "ready" : "empty" },
      }));
    } catch {
      set((s) => ({ projectSessionStatus: { ...s.projectSessionStatus, [p.id]: "error" } }));
    }
  }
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

  setSessions: (updater) => set((s) => ({ sessions: apply(s.sessions, updater) })),
  loadSessions: async (cwd) => {
    try {
      const list = (await window.api.session.list(cwd)) as SessionItem[];
      set({ sessions: list });
    } catch {
      set({ sessions: [] });
    }
  },
  setProjectSessions: (updater) => set((s) => ({ projectSessions: apply(s.projectSessions, updater) })),
  setRemoteSessions: (updater) => set((s) => ({ remoteSessions: apply(s.remoteSessions, updater) })),
  setProjectLoading: (updater) => set((s) => ({ projectLoading: apply(s.projectLoading, updater) })),
  setProjectSessionStatus: (updater) => set((s) => ({ projectSessionStatus: apply(s.projectSessionStatus, updater) })),
  setProjectErrors: (updater) => set((s) => ({ projectErrors: apply(s.projectErrors, updater) })),
  setProjectDiagnostics: (updater) => set((s) => ({ projectDiagnostics: apply(s.projectDiagnostics, updater) })),
  setProjectTrees: (updater) => set((s) => ({ projectTrees: apply(s.projectTrees, updater) })),
  setSelectedSessions: (updater) => set((s) => ({ selectedSessions: apply(s.selectedSessions, updater) })),
  setRemoteHydration: (updater) => set((s) => ({ remoteHydration: apply(s.remoteHydration, updater) })),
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
    if (!confirm(`删除该会话？\n${sessionLabel(session)}`)) return;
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
    set((s) => ({ sessions: s.sessions.filter((item) => item.path !== session.path) }));
    await refreshProjectCachesForDeleted([session.path], get, set);
    await get().loadSessions(useTabsStore.getState().cwd);
    await get().refreshProjects();
    if (project && target) {
      const remoteList = await window.api.session.listRemote(target, project.cwd);
      const cacheId = project.remoteKey ?? `wsl:${project.host}`;
      set((s) => ({ remoteSessions: { ...s.remoteSessions, [remoteSessionCacheKey(cacheId, project.cwd, project.agentDir)]: remoteList.sessions as SessionItem[] } }));
    }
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
    if (!confirm(`确定删除已选中的 ${selected.size} 个会话？\n此操作不可撤销。`)) return;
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
      if (ok > 0) {
        await refreshProjectCachesForDeleted(paths, get, set);
        await get().loadSessions(useTabsStore.getState().cwd);
        await get().refreshProjects();
      }
      if (project) {
        const target = projectTarget(project);
        const remoteList = await window.api.session.listRemote(target, project.cwd);
        const cacheId = project.remoteKey ?? (project.port === 0 ? `wsl:${project.host}` : buildRemoteKey(project.host, project.user, project.port, project.agentDir));
        set((s) => ({ remoteSessions: { ...s.remoteSessions, [remoteSessionCacheKey(cacheId, project.cwd, project.agentDir)]: remoteList.sessions as SessionItem[] } }));
      }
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

    // WSL projects: if the distro has no open tab, auto-connect it so the
    // click actually opens the project (was previously a silent no-op). The
    // in-flight guard makes rapid double-clicks create exactly one tab
    // (tabs:update arrives asynchronously, so the `existing` lookup races).
    let tabId = project.tabId;
    const tabsState = useTabsStore.getState();
    const failConnect = (message: string) => {
      // Roll back the optimistic expansion so a failed connect doesn't leave
      // the row stuck on the eternal "远程会话加载中…" spinner.
      set((s) => {
        const expandedProjects = new Set(s.expandedProjects);
        expandedProjects.delete(project.key);
        return {
          expandedProjects,
          projectErrors: { ...s.projectErrors, [project.key]: message },
          projectSessionStatus: { ...s.projectSessionStatus, [project.key]: "error" },
        };
      });
    };
    if (!tabId && project.host && (project.port ?? 22) === 0) {
      const guard = `wsl:${project.host}`;
      if (connectingRemotes.has(guard)) return;
      connectingRemotes.add(guard);
      try {
        tabId = await window.api.tab.create({ cwd: tabsState.cwd || ".", wsl: { distro: project.host, path: project.cwd } });
        project.tabId = tabId;
      } catch (error) {
        failConnect(error instanceof Error ? error.message : String(error));
        useUiStore.getState().showToast(`WSL ${project.host} 连接失败: ${error instanceof Error ? error.message : String(error)}`, "err");
        return;
      } finally {
        connectingRemotes.delete(guard);
      }
    } else if (!tabId && project.host && project.user && (project.port ?? 22) !== 0) {
      // SSH projects are browsed through the connection PROFILE, never a
      // shell tab: main resolves file/session calls from
      // host/user/port/password/agentDir (see resolveTarget). Without a saved
      // password the probe is what surfaces the login dialog — the sidebar's
      // server node owns that (and remembers the credential).
      // Probe on every expansion (not only when no password is saved): a
      // stale/wrong saved password must surface the login dialog instead of
      // letting SFTP fail silently into an eternal "正在加载会话信息".
      // probeIfNeeded skips the round trip when this profile connected seconds
      // ago, so repeat clicks stay instant.
      const outcome = await useRemoteStore.getState().probeIfNeeded({
        host: project.host,
        user: project.user,
        port: project.port,
        password: project.password,
        agentDir: project.agentDir,
      });
      if (!outcome.ok) {
        failConnect(outcome.needPassword
          ? `需要登录 ${project.user}@${project.host}：请点击左侧服务器节点输入密码`
          : outcome.error || `无法连接 ${project.user}@${project.host}`);
        return;
      }
    }

    // How the follow-up calls address this project: a live tab when one
    // exists (WSL distro tabs), else the connection profile.
    const profile = projectProfile(project);
    const isWslProfile = "distro" in profile;
    const target: TargetRef = tabId ?? projectTarget(project);
    const cacheId = tabId
      ?? project.remoteKey
      ?? (isWslProfile ? `wsl:${profile.distro}` : buildRemoteKey(project.host, project.user, project.port, project.agentDir));

    if (tabId) {
      // Set the browse path BEFORE activating: the activation handler reads
      // getBrowsePath when tabs:active fires, so a stale path would load the
      // wrong tree and clobber the treeOrigin we set below (pre-existing race,
      // fixed here by ordering).
      await window.api.remote.setBrowsePath(tabId, project.cwd);
      await window.api.tab.activate(tabId);
    }
    useTabsStore.setState({
      // A profile-backed project has no tab to activate: the middle pane keeps
      // whatever the user had open instead of jumping to a bare shell.
      ...(tabId ? { activeTab: tabId } : {}),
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
        tabId,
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
    set({ remoteHydration: { phase: hasCachedSessions ? "hydrating" : "loading", tabId, remoteKey: tabId ? undefined : cacheId, remoteCwd: project.cwd } });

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
    if (!confirm(`删除项目 ${project.label}？\n这不会删除实际文件夹。`)) return;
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
    if (!confirm(`删除服务器 ${server.label}？\n将移除 ${n} 个关联项目并关闭其已打开的标签。\n（不会删除服务器上的实际文件）`)) return;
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

export type { AutoFollowSettings };
