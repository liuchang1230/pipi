// 「事件 → 项目归属」推导的测试（2026-12-05 架构评审候选 4：归属知识收进 store）。
// 这段知识原本复制在 SidebarPane / App / RemoteDialog 三处（cacheId 派生、
// agentDir 反查、WSL distro 特判、norm 归一），现在只住 applyRemoteSessionsUpdate
// / applyLocalSessionsUpdate / applyActiveTabSessions / applyProjectScanResult。
// 钉住的语义：
//  - 远程缓存键 = remoteSessionCacheKey(remoteKey ?? tabId, remoteCwd, agentDir)，
//    agentDir 反查顺序 = 项目档案 → emitting tab → ""；
//  - WSL 项目（无 remoteKey）按 emitting tab 的 distro 匹配；
//  - SSH 项目按远程键匹配；事件缺 remoteKey 时经 tabId → tab.remoteKey 兜底；
//  - 「同步中」只在全量水合完成且同源时清：第一条事件（还有行未水合）不清，
//    异源事件不清；
//  - 本地路径归一：反斜杠/尾斜杠不影响项目匹配；
//  - 对话框扫描结果按 projectId 直写三个槽。
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionsStore, remoteSessionCacheKey, buildRemoteKey } from "../sessionsStore";
import { useTabsStore } from "../tabsStore";
import { useRemoteStore } from "../remoteStore";
import { useTreeStore } from "../treeStore";
import { useFailureStore } from "../failureStore";
import type { SessionItem, ProjectListItem } from "../types";

// 纯状态转移测试：不发 IPC —— 但 store 模块顶层不碰 window，这里只需要一个
// 空壳防意外调用（沿用 sessionsStore.test.ts 的 makeApi 习惯的最小子集）。
beforeEach(() => {
  (globalThis as any).window = {
    api: {
      session: { list: vi.fn(async () => []), setRemoteHydrationPaused: vi.fn(async () => true), prioritizeRemote: vi.fn(async () => true) },
      tab: { create: vi.fn(async () => "t"), close: vi.fn(async () => true), activate: vi.fn(async () => true), rpcRequest: vi.fn(async () => ({ success: true })) },
      project: { list: vi.fn(async () => [] as ProjectListItem[]) },
      remote: { getInfo: vi.fn(async () => null) },
      file: { list: vi.fn(async () => []) },
    },
  };
  useFailureStore.setState({ failures: [] });
  useRemoteStore.setState({ byKey: {}, probing: {} });
  useTreeStore.setState({ tree: [], expanded: new Set(), fileTreeStatus: "idle", fileTreeError: null, remoteTreeCache: {}, treeOrigin: null });
  useTabsStore.setState({ tabs: [], activeTab: null, isRemote: false, cwd: "/proj", remoteDir: null, remoteLabel: "" });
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
});

const row = (path: string, extra: Partial<SessionItem> = {}): SessionItem => ({
  path,
  sessionId: `s-${path}`,
  mtime: 1,
  messageCount: 0,
  firstMessage: "",
  name: null,
  ...extra,
});

describe("applyRemoteSessionsUpdate", () => {
  it("SSH 项目：按 remoteKey 匹配写入 projectSessions，远程缓存按 (remoteKey, cwd) 落盘", () => {
    useSessionsStore.setState({
      projects: [
        { id: "p1", type: "remote", name: "svr", path: "/w", host: "h", user: "u", port: 22 } as ProjectListItem,
        { id: "p2", type: "remote", name: "other", path: "/w", host: "h2", user: "u2", port: 22 } as ProjectListItem,
      ],
    });
    useSessionsStore.getState().applyRemoteSessionsUpdate({
      remoteKey: "u@h:22",
      remoteCwd: "/w",
      sessions: [row("/a.jsonl")] as never,
    });
    const s = useSessionsStore.getState();
    expect(s.projectSessions.p1).toHaveLength(1);
    expect(s.projectSessions.p2).toBeUndefined();
    expect(s.remoteSessions[remoteSessionCacheKey("u@h:22", "/w")]).toHaveLength(1);
  });

  it("agentDir 反查：项目档案优先，退 emitting tab，最后空串", () => {
    useSessionsStore.setState({
      projects: [
        { id: "p1", type: "remote", name: "svr", path: "/w", host: "h", user: "u", port: 22, agentDir: "~/agent-x" } as ProjectListItem,
      ],
    });
    useSessionsStore.getState().applyRemoteSessionsUpdate({
      remoteKey: buildRemoteKey("h", "u", 22, "~/agent-x"),
      remoteCwd: "/w",
      sessions: [] as never,
    });
    const s = useSessionsStore.getState();
    expect(s.remoteSessions[remoteSessionCacheKey(buildRemoteKey("h", "u", 22, "~/agent-x"), "/w", "~/agent-x")]).toEqual([]);

    // 项目档案没有 agentDir —— 退 emitting tab
    useSessionsStore.setState({ remoteSessions: {} });
    useSessionsStore.setState({
      projects: [{ id: "p1", type: "remote", name: "svr", path: "/w", host: "h", user: "u", port: 22 } as ProjectListItem],
    });
    useTabsStore.setState({ tabs: [{ id: "t1", cwd: "/w", isRemote: true, remoteKey: buildRemoteKey("h", "u", 22, "~/tab-agent"), remoteAgentDir: "~/tab-agent" }] as never });
    useSessionsStore.getState().applyRemoteSessionsUpdate({
      remoteKey: buildRemoteKey("h", "u", 22),
      remoteCwd: "/w",
      tabId: "t1",
      sessions: [] as never,
    });
    expect(
      useSessionsStore.getState().remoteSessions[remoteSessionCacheKey(buildRemoteKey("h", "u", 22), "/w", "~/tab-agent")],
    ).toEqual([]);
  });

  it("WSL 项目（无 remoteKey）：按 emitting tab 的 distro 匹配", () => {
    useSessionsStore.setState({
      projects: [
        { id: "w1", type: "wsl", name: "ubuntu", path: "/w", distro: "Ubuntu-22.04" } as unknown as ProjectListItem,
        { id: "w2", type: "wsl", name: "deb", path: "/w", distro: "Debian" } as unknown as ProjectListItem,
      ],
    });
    useTabsStore.setState({ tabs: [{ id: "t1", cwd: "/w", isWsl: true, wslDistro: "Ubuntu-22.04" }] as never });
    useSessionsStore.getState().applyRemoteSessionsUpdate({
      tabId: "t1",
      remoteCwd: "/w",
      sessions: [row("/a.jsonl")] as never,
    });
    const s = useSessionsStore.getState();
    expect(s.projectSessions.w1).toHaveLength(1);
    expect(s.projectSessions.w2).toBeUndefined();
    // cacheId 退 emitting tab
    expect(s.remoteSessions[remoteSessionCacheKey("t1", "/w")]).toHaveLength(1);
  });

  it("事件缺 remoteKey：SSH 项目经 tabId → tab.remoteKey 兜底匹配", () => {
    useSessionsStore.setState({
      projects: [{ id: "p1", type: "remote", name: "svr", path: "/w", host: "h", user: "u", port: 22 } as ProjectListItem],
    });
    useTabsStore.setState({ tabs: [{ id: "t1", cwd: "/w", isRemote: true, remoteKey: "u@h:22" }] as never });
    useSessionsStore.getState().applyRemoteSessionsUpdate({
      tabId: "t1",
      remoteCwd: "/w",
      sessions: [row("/a.jsonl")] as never,
    });
    expect(useSessionsStore.getState().projectSessions.p1).toHaveLength(1);
  });

  it("「同步中」判定：首批（还有行未水合）不清，全量水合 + 同源才清 idle", () => {
    useSessionsStore.setState({
      remoteHydration: { phase: "hydrating", remoteKey: "u@h:22", remoteCwd: "/w" },
    });
    const store = useSessionsStore.getState();
    // 首批：head 5 行都还没水合
    store.applyRemoteSessionsUpdate({
      remoteKey: "u@h:22",
      remoteCwd: "/w",
      sessions: [row("/a.jsonl"), row("/b.jsonl")] as never,
      hydratedCount: 0,
      totalCount: 5,
    });
    expect(useSessionsStore.getState().remoteHydration.phase).toBe("hydrating");

    // 全量水合 + 同源 → 清
    store.applyRemoteSessionsUpdate({
      remoteKey: "u@h:22",
      remoteCwd: "/w",
      sessions: [row("/a.jsonl", { name: "x", firstMessage: "y", messageCount: 1 })] as never,
      hydratedCount: 5,
      totalCount: 5,
    });
    expect(useSessionsStore.getState().remoteHydration.phase).toBe("idle");

    // 异源事件不清
    useSessionsStore.setState({ remoteHydration: { phase: "hydrating", remoteKey: "u@h:22", remoteCwd: "/w" } });
    useSessionsStore.getState().applyRemoteSessionsUpdate({
      remoteKey: "u@other:22",
      remoteCwd: "/w",
      sessions: [row("/a.jsonl", { name: "x", firstMessage: "y", messageCount: 1 })] as never,
      hydratedCount: 1,
      totalCount: 1,
    });
    expect(useSessionsStore.getState().remoteHydration.phase).toBe("hydrating");
  });

  it("缺计数时按行判全量水合（shared needsHydration）", () => {
    useSessionsStore.setState({ remoteHydration: { phase: "hydrating", remoteKey: "u@h:22", remoteCwd: "/w" } });
    useSessionsStore.getState().applyRemoteSessionsUpdate({
      remoteKey: "u@h:22",
      remoteCwd: "/w",
      sessions: [row("/a.jsonl", { name: "旧名", firstMessage: "首条", messageCount: 3 })] as never,
    });
    expect(useSessionsStore.getState().remoteHydration.phase).toBe("idle");
  });
});

describe("applyLocalSessionsUpdate / applyActiveTabSessions", () => {
  it("本地事件：norm 归一匹配（反斜杠/尾斜杠不影响）", () => {
    useSessionsStore.setState({
      projects: [
        { id: "l1", type: "local", name: "proj", cwd: "D:\\a\\b\\" } as ProjectListItem,
      ],
    });
    useSessionsStore.getState().applyLocalSessionsUpdate("D:/a/b", [row("/x.jsonl")] as never);
    expect(useSessionsStore.getState().projectSessions.l1).toHaveLength(1);
    // 路径不同不写
    useSessionsStore.getState().applyLocalSessionsUpdate("D:/other", [row("/y.jsonl")] as never);
    expect(useSessionsStore.getState().projectSessions.l1).toHaveLength(1);
  });

  it("激活标签页热缓存：写 sessions + 本地项目匹配", () => {
    useSessionsStore.setState({
      projects: [{ id: "l1", type: "local", name: "proj", cwd: "D:/a/b" } as ProjectListItem],
    });
    useSessionsStore.getState().applyActiveTabSessions("D:\\a\\b", [row("/x.jsonl")] as never);
    const s = useSessionsStore.getState();
    expect(s.sessions).toHaveLength(1);
    expect(s.projectSessions.l1).toHaveLength(1);
  });
});

describe("applyProjectScanResult", () => {
  it("对话框扫描结果按 projectId 直写三个槽", () => {
    useSessionsStore.getState().applyProjectScanResult("p1", {
      sessions: [row("/z.jsonl")] as never,
      error: "boom",
      diagnostics: { resolvedCwd: "/w", sessionDir: "/w/sessions", fileCount: 1 },
    });
    const s = useSessionsStore.getState();
    expect(s.projectSessions.p1).toHaveLength(1);
    expect(s.projectErrors.p1).toBe("boom");
    expect(s.projectDiagnostics.p1?.fileCount).toBe(1);
  });

  it("收口断言：归属推导 setter 已从 interface 删除（只剩 UI 披露类）", () => {
    const state = useSessionsStore.getState() as unknown as Record<string, unknown>;
    for (const gone of ["setSessions", "setProjectSessions", "setRemoteSessions", "setRemoteHydration", "setProjectErrors", "setProjectDiagnostics"]) {
      expect(state[gone]).toBeUndefined();
    }
    for (const kept of ["setProjectLoading", "setProjectSessionStatus", "setProjectTrees", "setSelectedSessions", "setExpandedProjects"]) {
      expect(typeof state[kept]).toBe("function");
    }
  });
});
