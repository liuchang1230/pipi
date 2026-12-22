// Session store: open-session dedup, the shared helpers, and the
// "refresh caches after delete" invariant (the multi-project case is the one
// that used to clobber with a stale snapshot).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionsStore, sessionLabel, needsHydration, remoteSessionCacheKey, buildRemoteKey, withSessionName, withSessionNameInLists } from "../sessionsStore";
import { useTabsStore } from "../tabsStore";
import { useTreeStore } from "../treeStore";
import { useRemoteStore } from "../remoteStore";
import { useUiStore } from "../uiStore";
import { useFailureStore } from "../failureStore";
import type { SessionItem, ProjectGroup, ProjectListItem, RemoteHistoryItem, RemoteServerGroup } from "../types";

const SESSION: SessionItem = {
  path: "/sessions/x.jsonl",
  sessionId: "s1",
  mtime: 1234,
  messageCount: 3,
  firstMessage: "帮我改个 bug",
  name: null,
};

function makeApi(opts: { sessionList?: (cwd?: string) => Promise<SessionItem[]> } = {}) {
  const api = {
    tab: {
      create: vi.fn(async () => "tab-1"),
      close: vi.fn(async () => true),
      activate: vi.fn(async () => true),
      rpcRequest: vi.fn(async (): Promise<{ success: boolean; error?: string }> => ({ success: true })),
    },
    session: {
      delete: vi.fn(async () => ({ ok: true })),
      rename: vi.fn(async () => ({ ok: true })),
      list: vi.fn(opts.sessionList ?? (async () => [])),
      listRemote: vi.fn(async () => ({ sessions: [] as SessionItem[], error: undefined, diagnostics: undefined })),
      setRemoteHydrationPaused: vi.fn(async () => true),
      prioritizeRemote: vi.fn(async () => true),
    },
    project: {
      list: vi.fn(async () => [] as ProjectListItem[]),
      addLocal: vi.fn(async (cwd: string) => ({ id: `local-${cwd}`, type: "local" as const, name: cwd, cwd })),
      addRemote: vi.fn(async (r: { host: string; user: string }) => ({ id: `remote-${r.host}`, type: "remote" as const, name: r.host, host: r.host, user: r.user })),
      addWsl: vi.fn(async (_d: string, path: string) => ({ id: `wsl-${path}`, type: "wsl" as const, name: path, distro: _d, path })),
      delete: vi.fn(async () => true),
    },
    remote: {
      getInfo: vi.fn(async () => null as { host: string; user: string; port?: number; path?: string; password?: string; isWsl?: boolean } | null),
      setBrowsePath: vi.fn(async () => true),
      listHistory: vi.fn(async () => [] as RemoteHistoryItem[]),
      deleteHistory: vi.fn(async () => true),
      probe: vi.fn(async (): Promise<{ status: "ready" | "need-password" | "failed"; error?: string; key: string }> => ({ status: "ready", key: "u@h:22" })),
      saveHistory: vi.fn(async () => [] as RemoteHistoryItem[]),
    },
    file: {
      list: vi.fn(async () => [] as ProjectListItem[]),
    },
  };
  (globalThis as any).window = { api };
  return api;
}

beforeEach(() => {
  makeApi();
  useFailureStore.setState({ failures: [] });
  useSessionsStore.setState({
    projects: [],
    sessions: [],
    projectSessions: {},
    remoteSessions: {},
    projectLoading: {},
    projectSessionStatus: {},
    projectErrors: {},
    projectDiagnostics: {},
    projectTrees: {},
    selectedSessions: new Set(),
    remoteHydration: { phase: "idle" },
    expandedProjects: new Set(),
  });
  // Connection status is a module-level store shared by every test in this
  // file: without a reset, a "connected" probe from an earlier test makes
  // probeIfNeeded skip the probe here and hides the behavior under test.
  useRemoteStore.setState({ byKey: {}, probing: {} });
  useTabsStore.setState({ tabs: [], activeTab: null, isRemote: false, cwd: "/proj", remoteDir: null, remoteLabel: "" });
  useTreeStore.setState({ tree: [], expanded: new Set(), fileTreeStatus: "idle", fileTreeError: null, remoteTreeCache: {}, treeOrigin: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("helpers", () => {
  it("sessionLabel prefers the display name, truncated to 40 chars", () => {
    expect(sessionLabel({ ...SESSION, name: "My Session" })).toBe("My Session");
    expect(sessionLabel({ ...SESSION, firstMessage: "a".repeat(50) })).toBe("a".repeat(40));
    expect(sessionLabel({ ...SESSION, name: null, firstMessage: "" })).toBe("正在加载会话信息…");
  });
  it("cache keys and remote keys are stable", () => {
    expect(remoteSessionCacheKey("t1", "/a/b")).toBe("t1::/a/b");
    expect(remoteSessionCacheKey("t1", "/a/b", "~/pi-czy/agent")).not.toBe(remoteSessionCacheKey("t1", "/a/b", "~/.pi/agent"));
    expect(buildRemoteKey("h", "u", 22)).toBe("u@h:22");
    expect(buildRemoteKey()).toBe("@:22");
  });
});

describe("openSession", () => {
  it("creates and immediately shows a pi tab for the session when no tab holds it", async () => {
    await useSessionsStore.getState().openSession(SESSION);
    const api = (globalThis as any).window.api;
    expect(api.tab.create).toHaveBeenCalledWith({
      cwd: "/proj",
      sessionPath: SESSION.path,
      continueRecent: false,
      title: "帮我改个 bug",
    });
    expect(useTabsStore.getState().activeTab).toBe("tab-1");
    expect(useTabsStore.getState().tabs).toEqual([
      expect.objectContaining({ id: "tab-1", cwd: "/proj", sessionPath: SESSION.path, title: "帮我改个 bug" }),
    ]);
  });

  it("activates and immediately shows the existing tab instead of creating a duplicate", async () => {
    useTabsStore.setState({ tabs: [{ id: "t-open", cwd: "/old", sessionPath: SESSION.path, title: "x", pi: true } as any] });
    await useSessionsStore.getState().openSession(SESSION);
    const api = (globalThis as any).window.api;
    expect(api.tab.activate).toHaveBeenCalledWith("t-open");
    expect(api.tab.create).not.toHaveBeenCalled();
    expect(useTabsStore.getState().activeTab).toBe("t-open");
  });

  it("does not switch when activating an existing tab fails", async () => {
    const api = makeApi();
    api.tab.activate.mockResolvedValue(false);
    useTabsStore.setState({ tabs: [{ id: "stale", cwd: "/old", sessionPath: SESSION.path, title: "x", pi: true } as any], activeTab: "current" });
    await useSessionsStore.getState().openSession(SESSION);
    expect(useTabsStore.getState().activeTab).toBe("current");
  });

  it("dedups concurrent double-clicks on the same session", async () => {
    let resolveCreate!: (value: string) => void;
    const api = makeApi();
    api.tab.create.mockImplementation(() => new Promise<string>((r) => (resolveCreate = r)));
    const p1 = useSessionsStore.getState().openSession(SESSION);
    const p2 = useSessionsStore.getState().openSession(SESSION); // second click while first in flight
    resolveCreate("tab-1");
    await Promise.all([p1, p2]);
    expect(api.tab.create).toHaveBeenCalledTimes(1);
  });

  it("uses the project cwd when opening from a project row", async () => {
    await useSessionsStore.getState().openSession(SESSION, "/other-project");
    const api = (globalThis as any).window.api;
    expect(api.tab.create).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/other-project" }));
  });
});

const WSL_PROJECT: ProjectGroup = {
  key: "wsl-1", label: "Ubuntu", cwd: "/proj", type: "remote", host: "Ubuntu", user: "", port: 0, sessions: [],
};
const SSH_PROJECT: ProjectGroup = {
  key: "ssh-1", label: "proj", cwd: "/proj", type: "remote", host: "h", user: "u", port: 22, password: "p", remoteKey: "u@h:22", sessions: [],
};

describe("openRemoteSession", () => {
  it("creates and immediately shows a WSL tab from the project profile", async () => {
    const api = makeApi();
    await useSessionsStore.getState().openRemoteSession(WSL_PROJECT, SESSION);
    expect(api.tab.create).toHaveBeenCalledWith({
      cwd: "/proj",
      sessionPath: SESSION.path,
      title: "帮我改个 bug",
      wsl: { distro: "Ubuntu", path: "/proj" },
    });
    expect(useTabsStore.getState().activeTab).toBe("tab-1");
    expect(useTabsStore.getState().isRemote).toBe(true);
    expect(useTabsStore.getState().remoteDir).toBe("/proj");
  });

  it("creates an SSH session tab straight from the project profile (no tab round trip)", async () => {
    const api = makeApi();
    await useSessionsStore.getState().openRemoteSession(SSH_PROJECT, SESSION);
    // The row carries the profile, so resolving it via remote:get-info is gone.
    expect(api.remote.getInfo).not.toHaveBeenCalled();
    expect(api.tab.create).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionPath: SESSION.path,
        remote: expect.objectContaining({ host: "h", user: "u", port: 22, path: "/proj", password: "p" }),
      }),
    );
  });

  it("dedups against an already-open tab for the same server without clobbering remoteDir", async () => {
    const api = makeApi();
    useTabsStore.setState({
      tabs: [{ id: "t-open", cwd: "D:/app", isRemote: true, remoteKey: "u@h:22", sessionPath: SESSION.path, title: "x", pi: true } as any],
      remoteDir: "/remote/project",
    });
    await useSessionsStore.getState().openRemoteSession(SSH_PROJECT, SESSION);
    expect(api.tab.activate).toHaveBeenCalledWith("t-open");
    expect(api.tab.create).not.toHaveBeenCalled();
    expect(useTabsStore.getState().activeTab).toBe("t-open");
    expect(useTabsStore.getState().remoteDir).toBe("/remote/project");
  });
});

describe("deleteSession 是增量的（删一行只改一行）", () => {
  it("只剔掉那一行：不重新列举项目、不重读远端（删一个会话不该让所有会话重新加载）", async () => {
    vi.stubGlobal("confirm", () => true);
    const other = { ...SESSION, path: "/sessions/other.jsonl", firstMessage: "另一个会话" };
    // session.list 如果被调用就会返回一份「没删干净」的列表 —— 断言它**根本没被调用**。
    const api = makeApi({ sessionList: async () => [SESSION, other] });
    const projects = [
      { id: "p1", type: "local" as const, name: "P1", cwd: "/p1" },
      { id: "p2", type: "local" as const, name: "P2", cwd: "/p2" },
    ];
    const remoteKey = remoteSessionCacheKey("u@h:22", "/remote", undefined);
    useSessionsStore.setState({
      projects,
      sessions: [SESSION, other],
      projectSessions: { p1: [SESSION, other], p2: [SESSION, other] },
      projectSessionStatus: { p1: "ready", p2: "ready" },
      // 远端缓存里也有同一行（同一份会话可能被两处缓存引用）
      remoteSessions: { [remoteKey]: [SESSION, other] },
    });

    await useSessionsStore.getState().deleteSession(SESSION);

    const s = useSessionsStore.getState();
    expect(s.sessions.map((x) => x.path)).toEqual(["/sessions/other.jsonl"]);
    expect(s.projectSessions.p1?.map((x) => x.path)).toEqual(["/sessions/other.jsonl"]);
    expect(s.projectSessions.p2?.map((x) => x.path)).toEqual(["/sessions/other.jsonl"]);
    expect(s.remoteSessions[remoteKey]?.map((x) => x.path)).toEqual(["/sessions/other.jsonl"]);
    // 其余行**还是同一个对象**（没有整列表替换 → 不闪「同步中…」/「加载中」）。
    expect(s.projectSessions.p1?.[0]).toBe(other);
    // 关键：没有一次整列表重读。
    expect(api.session.list).not.toHaveBeenCalled();
    expect(api.session.listRemote).not.toHaveBeenCalled();
    expect(api.session.delete).toHaveBeenCalledWith(SESSION.path, undefined);
  });
});

describe("selectAllSessions", () => {
  it("selects all, then deselects all when every item is already selected", () => {
    const a = { ...SESSION, path: "/a" };
    const b = { ...SESSION, path: "/b" };
    useSessionsStore.getState().selectAllSessions([a, b]);
    expect(useSessionsStore.getState().selectedSessions).toEqual(new Set(["/a", "/b"]));
    useSessionsStore.getState().selectAllSessions([a, b]);
    expect(useSessionsStore.getState().selectedSessions.size).toBe(0);
    // A fresh item joins the existing selection.
    useSessionsStore.getState().selectAllSessions([b]);
    expect(useSessionsStore.getState().selectedSessions).toEqual(new Set(["/b"]));
  });
});

describe("toggleProject (explorer orchestration)", () => {
  it("expands a local project: lists sessions, previews the tree, switches tab context", async () => {
    const api = makeApi({
      sessionList: async (cwd) => (cwd === "/p1" ? [{ ...SESSION, path: "/sessions/p1.jsonl" }] : []),
    });
    const localProject = { key: "p1", label: "P1", cwd: "/p1", type: "local" as const, sessions: [] };
    await useSessionsStore.getState().toggleProject(localProject);
    const s = useSessionsStore.getState();
    // Session cache populated + status ready.
    expect(s.projectSessions.p1?.map((x) => x.path)).toEqual(["/sessions/p1.jsonl"]);
    expect(s.projectSessionStatus.p1).toBe("ready");
    // Tab context switched to the project dir (local mode).
    const tabs = useTabsStore.getState();
    expect(tabs.cwd).toBe("/p1");
    expect(tabs.isRemote).toBe(false);
    // Tree preview: loadTree with rootPath + isRemote:false → file.list called.
    expect(api.file.list).toHaveBeenCalled();
  });

  it("remote project with cached tree+sessions takes the fast path (no tab: the row browses through its profile)", async () => {
    const api = makeApi();
    api.remote.getInfo.mockResolvedValue({ host: "h", user: "u", port: 22, password: "p", path: "/r" });
    useSessionsStore.setState({
      expandedProjects: new Set(),
      projectSessions: { rp: [{ ...SESSION, path: "/sessions/r.jsonl" }] },
      projectTrees: { rp: [{ name: "a.ts", path: "a.ts", type: "file" }] },
    });
    const remoteProject = {
      key: "rp", label: "RP", cwd: "/r", type: "remote" as const,
      tabId: "t-conn", host: "h", user: "u", port: 22, password: "p", sessions: [],
    };
    await useSessionsStore.getState().toggleProject(remoteProject);
    // 2026-12-08：展开不再激活标签（旧行为拿 tabId 激活连接上第一个标签，
    // 把读者从正在读的会话甩走）——行通过 profile 寻址，中间页不动。
    expect(api.tab.activate).not.toHaveBeenCalled();
    expect(api.remote.setBrowsePath).not.toHaveBeenCalled();
    expect(api.session.setRemoteHydrationPaused).toHaveBeenCalledWith(
      { remote: expect.objectContaining({ host: "h", user: "u", port: 22 }) }, "/r", false,
    );
    expect(api.session.prioritizeRemote).toHaveBeenCalledWith(
      { remote: expect.objectContaining({ host: "h", user: "u", port: 22 }) }, "/r", 2,
    );
    // Cached tree shown immediately (no file.list for the fast path).
    expect(api.file.list).not.toHaveBeenCalled();
    // The origin records the connection profile, so later file reads/mutations
    // stay addressable without any tab.
    expect(useTreeStore.getState().treeOrigin).toEqual(expect.objectContaining({ dirPath: "/r", isRemote: true, remote: expect.objectContaining({ host: "h", user: "u" }) }));
    const tabs = useTabsStore.getState();
    expect(tabs.isRemote).toBe(true);
    expect(tabs.remoteDir).toBe("/r");
  });

  it("collapsing a remote project is a disclosure action: the middle pane stays put", async () => {
    // A project row's `tabId` is whatever tab of that connection sorted first
    // (a WSL distro's first tab, an SSH server's connection tab or its first
    // session). Activating it while COLLAPSING moved the reader onto a
    // different session — the row was only ever asked to hide its own rows.
    const api = makeApi();
    useTabsStore.setState({
      tabs: [
        { id: "t-first", cwd: "/w/proj", title: "第一个会话", isRemote: true, isWsl: true, wslDistro: "Ubuntu", pi: true } as any,
        { id: "t-reading", cwd: "/w/proj", title: "正在读的会话", isRemote: true, isWsl: true, wslDistro: "Ubuntu", pi: true } as any,
      ],
      activeTab: "t-reading",
    });
    useSessionsStore.setState({ expandedProjects: new Set(["wp"]) });
    await useSessionsStore.getState().toggleProject({
      key: "wp", label: "WP", cwd: "/w/proj", type: "remote" as const,
      tabId: "t-first", host: "Ubuntu", user: "", port: 0, sessions: [],
    });
    expect(useSessionsStore.getState().expandedProjects.has("wp")).toBe(false);
    // No tab work at all: nothing to activate, nothing to create, no browse
    // path to re-point, no session/tree re-list.
    expect(api.tab.activate).not.toHaveBeenCalled();
    expect(api.tab.create).not.toHaveBeenCalled();
    expect(api.remote.setBrowsePath).not.toHaveBeenCalled();
    expect(api.session.listRemote).not.toHaveBeenCalled();
    expect(api.file.list).not.toHaveBeenCalled();
    // The one thing a collapse still owes the connection: stop background
    // hydration for a project the user just hid (ADR 2026-09-11 focus rule).
    expect(api.session.setRemoteHydrationPaused).toHaveBeenCalledWith("t-first", "/w/proj", true);
    // Context untouched: the reader stays on the session they were reading.
    const tabs = useTabsStore.getState();
    expect(tabs.activeTab).toBe("t-reading");
    expect(tabs.cwd).toBe("/proj");
    expect(tabs.isRemote).toBe(false);
    expect(useTreeStore.getState().treeOrigin).toBe(null);
  });

  it("collapsing an SSH project does not activate its tab either (profile address, no tab jump)", async () => {
    const api = makeApi();
    useTabsStore.setState({
      tabs: [{ id: "t-session", cwd: "/r", title: "会话", isRemote: true, remoteKey: "u@h:22", pi: true } as any],
      activeTab: null,
    });
    useSessionsStore.setState({ expandedProjects: new Set(["sp"]) });
    await useSessionsStore.getState().toggleProject({
      key: "sp", label: "SP", cwd: "/r", type: "remote" as const,
      tabId: "t-session", host: "h", user: "u", port: 22, password: "p", sessions: [],
    });
    expect(api.tab.activate).not.toHaveBeenCalled();
    expect(useTabsStore.getState().activeTab).toBe(null);
    expect(api.remote.probe).not.toHaveBeenCalled();
  });

  it("collapsing a local project does not re-point cwd or the file tree", async () => {
    const api = makeApi();
    useTabsStore.setState({ cwd: "/other", isRemote: false });
    useSessionsStore.setState({ expandedProjects: new Set(["p1"]) });
    await useSessionsStore.getState().toggleProject({ key: "p1", label: "P1", cwd: "/p1", type: "local" as const, sessions: [] });
    expect(useSessionsStore.getState().expandedProjects.has("p1")).toBe(false);
    expect(useTabsStore.getState().cwd).toBe("/other");
    expect(api.session.list).not.toHaveBeenCalled();
    expect(api.file.list).not.toHaveBeenCalled();
  });

  it("a wedged remote listing lands in a terminal error state (no eternal spinner)", async () => {
    // The confirmed eternal-spinner path (docs/robustness-plan.md B2): main
    // bounds only the SFTP *connect*, so an established connection that goes
    // silent leaves client.list pending forever — and `finally` never runs for
    // a promise that never settles. Only a caller-side deadline can end it.
    vi.useFakeTimers();
    try {
      const api = makeApi();
      api.file.list.mockImplementation(() => new Promise<never>(() => {}));
      api.session.listRemote.mockImplementation(() => new Promise<never>(() => {}));
      const wslProject = {
        key: "wp", label: "WP", cwd: "/w/proj", type: "remote" as const,
        host: "Ubuntu", user: "", port: 0, sessions: [],
      };
      const pending = useSessionsStore.getState().toggleProject(wslProject);
      await vi.advanceTimersByTimeAsync(31_000);
      await pending;

      const s = useSessionsStore.getState();
      expect(s.projectLoading.wp).toBe(false);
      expect(s.remoteHydration.phase).toBe("idle");
      expect(s.projectSessionStatus.wp).toBe("error");
      expect(s.projectErrors.wp).toMatch(/未响应/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deleteProject removes it from the catalog and collapses it", async () => {
    vi.stubGlobal("confirm", () => true);
    const api = makeApi();
    useSessionsStore.setState({ expandedProjects: new Set(["p1"]) });
    await useSessionsStore.getState().deleteProject({ key: "p1", label: "P1", cwd: "/p1", type: "local" as const, sessions: [] });
    expect(api.project.delete).toHaveBeenCalledWith("p1");
    expect(useSessionsStore.getState().expandedProjects.has("p1")).toBe(false);
  });

  it("deleteProject cancels when the confirm is declined (no deletion)", async () => {
    vi.stubGlobal("confirm", () => false);
    const api = makeApi();
    await useSessionsStore.getState().deleteProject({ key: "p1", label: "P1", cwd: "/p1", type: "local" as const, sessions: [] });
    expect(api.project.delete).not.toHaveBeenCalled();
  });

  it("local project with cached sessions skips the session.list round-trip", async () => {
    const api = makeApi();
    useSessionsStore.setState({ projectSessions: { p1: [{ ...SESSION, path: "/sessions/p1.jsonl" }] } });
    await useSessionsStore.getState().toggleProject({ key: "p1", label: "P1", cwd: "/p1", type: "local" as const, sessions: [] });
    expect(api.session.list).not.toHaveBeenCalled();
  });

  it("WSL project expands through the profile target (no tab, no auto-connect)", async () => {
    const api = makeApi();
    const wslProject = {
      key: "wp", label: "WP", cwd: "/w/proj", type: "remote" as const,
      host: "Ubuntu", user: "", port: 0, sessions: [],
    };
    await useSessionsStore.getState().toggleProject(wslProject);
    // \wsl$ reads resolve from {wsl:{distro,path}}: sidebar clicks never
    // spawn tabs (2026-12-08, same rule as SSH). The middle pane keeps
    // whatever the user had open.
    expect(api.tab.create).not.toHaveBeenCalled();
    expect(api.tab.activate).not.toHaveBeenCalled();
    expect(api.remote.setBrowsePath).not.toHaveBeenCalled();
    expect(api.session.listRemote).toHaveBeenCalledWith({ wsl: { distro: "Ubuntu", path: "/w/proj" } }, "/w/proj");
    expect(api.file.list).toHaveBeenCalledWith({ wsl: { distro: "Ubuntu", path: "/w/proj" } }, "/w/proj");
    expect(useTreeStore.getState().treeOrigin).toEqual(expect.objectContaining({ dirPath: "/w/proj", isRemote: true, wsl: { distro: "Ubuntu", path: "/w/proj" } }));
    const tabs = useTabsStore.getState();
    expect(tabs.isRemote).toBe(true);
    expect(tabs.remoteDir).toBe("/w/proj");
    expect(tabs.remoteLabel).toBe("WSL Ubuntu");
  });

  it("SSH project without an open tab browses through the connection profile (no tab at all)", async () => {
    const api = makeApi();
    const sshProject = {
      key: "sp", label: "SP", cwd: "/r", type: "remote" as const,
      host: "h", user: "u", port: 22, password: "p", sessions: [],
    };
    await useSessionsStore.getState().toggleProject(sshProject);
    // The sidebar click must never produce a tab: no ssh shell, no middle-pane jump.
    expect(api.tab.create).not.toHaveBeenCalled();
    expect(api.tab.activate).not.toHaveBeenCalled();
    expect(api.remote.setBrowsePath).not.toHaveBeenCalled();
    // Sessions + tree address the PROFILE; the cache keys stay tab-independent.
    expect(api.session.listRemote).toHaveBeenCalledWith(
      { remote: expect.objectContaining({ host: "h", user: "u", port: 22, password: "p" }) },
      "/r",
    );
    expect(api.file.list).toHaveBeenCalledWith({ remote: expect.objectContaining({ host: "h" }) }, "/r");
    expect(useTreeStore.getState().treeOrigin).toEqual(expect.objectContaining({
      dirPath: "/r",
      isRemote: true,
      remote: expect.objectContaining({ host: "h", user: "u" }),
    }));
  });

  it("SSH project expansion probes the profile (stale password surfaces the login dialog, not an eternal spinner)", async () => {
    const api = makeApi();
    api.remote.probe.mockResolvedValue({ status: "need-password", key: "u@h:22" });
    const sshProject = {
      key: "sp", label: "SP", cwd: "/r", type: "remote" as const,
      host: "h", user: "u", port: 22, password: "stale", sessions: [],
    };
    useSessionsStore.setState({ expandedProjects: new Set() });
    await useSessionsStore.getState().toggleProject(sshProject);
    // The probe runs even though a password is stored: otherwise a wrong
    // password would let the row load nothing and say "正在加载会话信息" forever.
    expect(api.remote.probe).toHaveBeenCalledTimes(1);
    expect(api.session.listRemote).not.toHaveBeenCalled();
    const s = useSessionsStore.getState();
    expect(s.expandedProjects.has("sp")).toBe(false);
    expect(s.projectErrors.sp).toContain("需要登录");
  });

  it("a failed SSH probe rolls back expansion and marks the project as error (no eternal spinner)", async () => {
    const api = makeApi();
    api.remote.probe.mockResolvedValue({ status: "failed", error: "connection refused", key: "u@h:22" });
    const sshProject = {
      key: "sp", label: "SP", cwd: "/r", type: "remote" as const,
      host: "h", user: "u", port: 22, sessions: [],
    };
    useSessionsStore.setState({ expandedProjects: new Set() });
    await useSessionsStore.getState().toggleProject(sshProject);
    const s = useSessionsStore.getState();
    expect(s.expandedProjects.has("sp")).toBe(false);
    expect(s.projectSessionStatus.sp).toBe("error");
    expect(s.projectErrors.sp).toContain("connection refused");
  });

  it("a failed SSH probe does not latch the project: retrying probes again, then the list loads", async () => {
    const api = makeApi();
    api.remote.probe
      .mockResolvedValueOnce({ status: "failed", error: "boom", key: "u@h:22" })
      .mockResolvedValueOnce({ status: "ready", key: "u@h:22" });
    const sshProject = {
      key: "sp", label: "SP", cwd: "/r", type: "remote" as const,
      host: "h", user: "u", port: 22, sessions: [],
    };
    await useSessionsStore.getState().toggleProject(sshProject);
    useSessionsStore.setState({ expandedProjects: new Set() }); // user retries the row
    await useSessionsStore.getState().toggleProject(sshProject);
    expect(api.remote.probe).toHaveBeenCalledTimes(2);
    expect(api.session.listRemote).toHaveBeenCalled();
  });

  it("newProjectSession: local project opens and immediately shows a plain tab", async () => {
    const api = makeApi();
    await useSessionsStore.getState().newProjectSession({ key: "p1", label: "P1", cwd: "/p1", type: "local" as const, sessions: [] });
    expect(api.tab.create).toHaveBeenCalledWith({ cwd: "/p1" });
    expect(useTabsStore.getState().activeTab).toBe("tab-1");
    expect(useTabsStore.getState().cwd).toBe("/p1");
  });

  it("newProjectSession: WSL project creates a WSL tab and refreshes its sessions", async () => {
    const api = makeApi();
    api.session.listRemote.mockResolvedValue({ sessions: [{ ...SESSION, path: "/sessions/w.jsonl" }], error: undefined, diagnostics: undefined });
    await useSessionsStore.getState().newProjectSession({
      key: "wp", label: "WP", cwd: "/w/proj", type: "remote" as const,
      host: "Ubuntu", user: "", port: 0, sessions: [],
    });
    expect(api.tab.create).toHaveBeenCalledWith({ cwd: "/proj", wsl: { distro: "Ubuntu", path: "/w/proj" } });
    expect(api.session.listRemote).toHaveBeenCalledWith("tab-1", "/w/proj");
    expect(useTabsStore.getState().activeTab).toBe("tab-1");
    expect(useTabsStore.getState().remoteDir).toBe("/w/proj");
    expect(useSessionsStore.getState().projectSessionStatus.wp).toBe("ready");
  });
});

describe("project catalog actions", () => {
  it("addLocalProject upserts the project and refreshes the catalog", async () => {
    const api = makeApi();
    api.project.list.mockResolvedValue([{ id: "local-/new", type: "local", name: "/new", cwd: "/new" }]);
    await useSessionsStore.getState().addLocalProject("/new");
    expect(api.project.addLocal).toHaveBeenCalledWith("/new");
    expect(useSessionsStore.getState().projects.some((p) => p.cwd === "/new")).toBe(true);
  });

  it("addRemoteProject stores an SSH project", async () => {
    const api = makeApi();
    api.project.list.mockResolvedValue([{ id: "remote-h", type: "remote", name: "h", host: "h", user: "u" }]);
    await useSessionsStore.getState().addRemoteProject({ host: "h", user: "u", port: 22, path: "/r", password: "p" });
    expect(api.project.addRemote).toHaveBeenCalledWith({ host: "h", user: "u", port: 22, path: "/r", password: "p" });
    expect(useSessionsStore.getState().projects.some((p) => p.type === "remote" && p.host === "h")).toBe(true);
  });

  it("addWslProject stores a WSL project", async () => {
    const api = makeApi();
    api.project.list.mockResolvedValue([{ id: "wsl-Ubuntu", type: "wsl", name: "Ubuntu", distro: "Ubuntu", path: "/w/proj" }]);
    await useSessionsStore.getState().addWslProject("Ubuntu", "/w/proj");
    expect(api.project.addWsl).toHaveBeenCalledWith("Ubuntu", "/w/proj");
    expect(useSessionsStore.getState().projects.some((p) => p.type === "wsl" && p.distro === "Ubuntu")).toBe(true);
  });
});

describe("deleteServer (cascade)", () => {
  it("closes the server's tabs, removes its projects and the saved connection", async () => {
    vi.stubGlobal("confirm", () => true);
    const api = makeApi();
    useTabsStore.setState({
      tabs: [
        { id: "shell", cwd: ".", title: "root@h1 · 连接", isRemote: true, remoteKey: "root@h1:22", remoteHost: "h1", remoteUser: "root", pi: true, mode: "pty" },
        { id: "session", cwd: ".", title: "my session", isRemote: true, remoteKey: "root@h1:22", remoteHost: "h1", remoteUser: "root", pi: true, mode: "rpc" },
        { id: "other", cwd: ".", title: "x", pi: true, mode: "sdk" },
      ] as any,
    });
    const server: RemoteServerGroup = {
      key: "root@h1:22", host: "h1", user: "root", port: 22, label: "root@h1", status: "connected", tabId: "shell",
      projects: [
        { key: "p1", label: "app", cwd: "/srv/app", type: "remote", host: "h1", user: "root", port: 22, sessions: [] },
      ],
    };
    await useSessionsStore.getState().deleteServer(server);
    expect(api.tab.close).toHaveBeenCalledWith("shell");
    expect(api.tab.close).toHaveBeenCalledWith("session");
    expect(api.tab.close).not.toHaveBeenCalledWith("other");
    expect(api.project.delete).toHaveBeenCalledWith("p1");
    expect(api.remote.deleteHistory).toHaveBeenCalledWith({ host: "h1", user: "root", port: 22, agentDir: undefined });
  });

  it("cancels the whole cascade when the confirm is declined", async () => {
    vi.stubGlobal("confirm", () => false);
    const api = makeApi();
    const server: RemoteServerGroup = { key: "root@h1:22", host: "h1", user: "root", port: 22, label: "root@h1", status: "connected", projects: [] };
    await useSessionsStore.getState().deleteServer(server);
    expect(api.tab.close).not.toHaveBeenCalled();
    expect(api.project.delete).not.toHaveBeenCalled();
    expect(api.remote.deleteHistory).not.toHaveBeenCalled();
  });
});

describe("needsHydration (the one definition of \"still metadata only\")", () => {
  it("is true for a listing entry before its file was read", () => {
    expect(needsHydration({ ...SESSION, name: null, firstMessage: "", messageCount: 0 })).toBe(true);
  });

  it("is false once ANY of the three fields arrived", () => {
    expect(needsHydration({ ...SESSION, name: "改名了", firstMessage: "", messageCount: 0 })).toBe(false);
    expect(needsHydration({ ...SESSION, name: null, firstMessage: "第一句话", messageCount: 0 })).toBe(false);
    expect(needsHydration({ ...SESSION, name: null, firstMessage: "", messageCount: 12 })).toBe(false);
  });

  it("drives BOTH the row label and the project note, so they cannot disagree", () => {
    // The removed floating notice used a separate flag: it kept showing after the
    // rows had filled in (a lost progress event), and it showed for projects that
    // were not hydrating at all — including a brand-new session.
    const listed = [
      { ...SESSION, path: "/a.jsonl", name: null, firstMessage: "", messageCount: 0 },
      { ...SESSION, path: "/b.jsonl", name: "B", firstMessage: "hi", messageCount: 3 },
    ];
    expect(listed.filter(needsHydration)).toHaveLength(1);
    expect(listed.filter((x) => !needsHydration(x))).toHaveLength(1);
  });
});

describe("refreshRemoteSessions (hydration retry)", () => {
  it("re-requests the list and adopts the result", async () => {
    const api = makeApi();
    api.session.listRemote.mockResolvedValue({
      sessions: [{ ...SESSION, path: "/fresh.jsonl", name: "Fresh", messageCount: 5 }],
      error: undefined,
      diagnostics: undefined,
    });
    const project = { key: "rp", label: "RP", cwd: "/r", type: "remote" as const, host: "h", user: "u", port: 22, password: "p", sessions: [] };

    await useSessionsStore.getState().refreshRemoteSessions(project);

    expect(api.session.prioritizeRemote).toHaveBeenCalledWith(expect.anything(), "/r", 2);
    expect(useSessionsStore.getState().projectSessions.rp?.map((x) => x.path)).toEqual(["/fresh.jsonl"]);
    expect(useSessionsStore.getState().projectSessionStatus.rp).toBe("ready");
  });

  it("surfaces a failure instead of leaving the note spinning", async () => {
    const api = makeApi();
    api.session.listRemote.mockRejectedValue(new Error("ECONNRESET"));
    const project = { key: "rp", label: "RP", cwd: "/r", type: "remote" as const, host: "h", user: "u", port: 22, password: "p", sessions: [] };

    await useSessionsStore.getState().refreshRemoteSessions(project);

    expect(useUiStore.getState().toast?.type).toBe("err");
    expect(useFailureStore.getState().failures.length).toBeGreaterThan(0);
  });
});

describe("withSessionName (rename display patch)", () => {
  it("renames the matching row and keeps the identity of everything else", () => {
    const list = [SESSION, { ...SESSION, path: "/b.jsonl", name: "B" }];
    const next = withSessionName(list, SESSION.path, "新名字");
    expect(next[0].name).toBe("新名字");
    expect(next[1]).toBe(list[1]); // untouched row keeps its object (memoized rows)
    expect(withSessionName(next, "/nope.jsonl", "x")).toBe(next); // no change → same array
    expect(withSessionName(list, SESSION.path, null as unknown as string).length).toBe(2);
  });

  it("patches only the lists that hold the session", () => {
    const lists = { a: [SESSION], b: [{ ...SESSION, path: "/other.jsonl", name: "O" }] };
    const next = withSessionNameInLists(lists, SESSION.path, "新名字");
    expect(next.a[0].name).toBe("新名字");
    expect(next.b).toBe(lists.b);
    expect(withSessionNameInLists(lists, "/missing.jsonl", "x")).toBe(lists);
  });
});

describe("renameSession", () => {
  const PRIVATE: ProjectGroup = {
    key: "rp", label: "RP", cwd: "/r", type: "remote", host: "h", user: "u", port: 22, password: "p", sessions: [],
  };

  it("appends to the file for a CLOSED session and patches every list + tab title", async () => {
    const api = makeApi();
    useSessionsStore.setState({
      sessions: [SESSION],
      projectSessions: { lp: [SESSION] },
      remoteSessions: { rk: [{ ...SESSION, path: "/other.jsonl", name: "O" }] },
    });
    useTabsStore.setState({ tabs: [{ id: "t1", cwd: "/proj", sessionPath: SESSION.path, title: "帮我改个 bug", pi: true, mode: "sdk" }] });

    // mode "pty": not a pi session tab, so the file path is used.
    useTabsStore.setState({ tabs: [{ id: "t1", cwd: "/proj", sessionPath: SESSION.path, title: "旧标题", pi: true, mode: "pty" }] });
    const res = await useSessionsStore.getState().renameSession(SESSION, "  新 名字\n ", undefined);

    expect(res.ok).toBe(true);
    expect(api.session.rename).toHaveBeenCalledWith(SESSION.path, "新 名字", undefined);
    expect(api.tab.rpcRequest).not.toHaveBeenCalled();
    const st = useSessionsStore.getState();
    expect(st.sessions[0].name).toBe("新 名字");
    expect(st.projectSessions.lp[0].name).toBe("新 名字");
    expect(st.remoteSessions.rk[0].name).toBe("O"); // not this session — untouched
    expect(useTabsStore.getState().tabs[0].title).toBe("新 名字");
  });

  it("passes the project target for a remote session (file lives on that host)", async () => {
    const api = makeApi();
    useSessionsStore.setState({ remoteSessions: { rk: [{ ...SESSION, path: "/remote/s.jsonl" }] } });

    const res = await useSessionsStore.getState().renameSession({ ...SESSION, path: "/remote/s.jsonl" }, "远端名字", PRIVATE);

    expect(res.ok).toBe(true);
    expect(api.session.rename).toHaveBeenCalledWith(
      "/remote/s.jsonl",
      "远端名字",
      { remote: { host: "h", user: "u", port: 22, path: "/r", password: "p", agentDir: undefined } },
    );
  });

  it("routes an OPEN session through pi instead of writing its file", async () => {
    const api = makeApi();
    useTabsStore.setState({ tabs: [{ id: "t1", cwd: "/proj", sessionPath: SESSION.path, title: "x", pi: true, mode: "rpc" }] });

    const res = await useSessionsStore.getState().renameSession(SESSION, "改名", PRIVATE);

    expect(res.ok).toBe(true);
    expect(api.tab.rpcRequest).toHaveBeenCalledWith("t1", { type: "set_session_name", name: "改名" }, 15_000);
    expect(api.session.rename).not.toHaveBeenCalled();
  });

  it("reports pi's refusal and never patches the name", async () => {
    const api = makeApi();
    api.tab.rpcRequest.mockResolvedValue({ success: false, error: "会话已断开" });
    useTabsStore.setState({ tabs: [{ id: "t1", cwd: "/proj", sessionPath: SESSION.path, title: "x", pi: true, mode: "sdk" }] });
    useSessionsStore.setState({ sessions: [SESSION] });

    const res = await useSessionsStore.getState().renameSession(SESSION, "改名", undefined);

    expect(res.ok).toBe(false);
    expect(res.error).toBe("会话已断开");
    expect(useSessionsStore.getState().sessions[0].name).toBeNull();
    expect(api.session.rename).not.toHaveBeenCalled();
  });

  it("refuses an empty name without touching any transport", async () => {
    const api = makeApi();
    const res = await useSessionsStore.getState().renameSession(SESSION, "   ", undefined);
    expect(res).toEqual({ ok: false, error: "名称不能为空" });
    expect(api.session.rename).not.toHaveBeenCalled();
    expect(api.tab.rpcRequest).not.toHaveBeenCalled();
  });
});
