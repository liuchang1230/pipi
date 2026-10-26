// 「哪一行项目算当前」的判定（sidebar-active.ts）。
// 真机回归 2026-10-21：打开一个会话，同一服务器上的**其他项目也高亮了**。
// 根因是 remote-servers 给该服务器每个项目写了同一个 tabId（连接 shell 标签，
// 没有 shell 时退化成任意会话标签），而旧判定直接 `project.tabId === activeTab`。
import { describe, expect, it } from "vitest";
import { isLocalProjectActive, isRemoteProjectActive } from "../sidebar-active";
import type { TabInfo } from "../../stores/types";

const tab = (over: Partial<TabInfo>): TabInfo => ({
  id: "t",
  cwd: "/local",
  title: "t",
  pi: true,
  ...over,
});

const project = (cwd: string, sessions: string[] = [], over: Partial<{ host: string; user: string; port: number; remoteKey: string }> = {}) => ({
  cwd,
  sessions: sessions.map((path) => ({ path })),
  host: "192.168.10.49",
  user: "crscu",
  port: 22,
  ...over,
});

describe("isRemoteProjectActive", () => {
  it("同一个服务器的两个项目共用一个 tabId 时，只有目录对得上的那个 active", () => {
    // 这就是用户的场景：connTabByKey 把「这个服务器唯一的会话标签」发给了所有项目。
    const shared = tab({ id: "tab-a", isRemote: true, remoteKey: "crscu@192.168.10.49:22", remoteDir: "/data/a" });
    const ctx = { tabs: [shared], activeTab: "tab-a", activeSessionPath: "/sessions/x.jsonl" };
    expect(isRemoteProjectActive(project("/data/a"), ctx)).toBe(true);
    expect(isRemoteProjectActive(project("/data/b"), ctx)).toBe(false);
    expect(isRemoteProjectActive(project("/data/c"), ctx)).toBe(false);
  });

  it("连接 shell 标签（没有 remoteDir）不让任何项目 active", () => {
    const shell = tab({ id: "shell", isRemote: true, kind: "connection", remoteKey: "crscu@192.168.10.49:22" });
    const ctx = { tabs: [shell], activeTab: "shell" };
    expect(isRemoteProjectActive(project("/data/a"), ctx)).toBe(false);
    expect(isRemoteProjectActive(project("/data/b"), ctx)).toBe(false);
  });

  it("同目录但不同服务器：不 active", () => {
    const other = tab({ id: "t2", isRemote: true, remoteKey: "root@36.151.162.7:22", remoteDir: "/data/a" });
    const ctx = { tabs: [other], activeTab: "t2" };
    expect(isRemoteProjectActive(project("/data/a"), ctx)).toBe(false);
  });

  it("会话文件命中是最强信号（标签还没上屏也能认出来）", () => {
    const ctx = { tabs: [], activeTab: undefined, activeSessionPath: "/sessions/x.jsonl" };
    expect(isRemoteProjectActive(project("/data/a", ["/sessions/x.jsonl"]), ctx)).toBe(true);
    expect(isRemoteProjectActive(project("/data/b", ["/sessions/y.jsonl"]), ctx)).toBe(false);
  });

  it("WSL：同目录还要同发行版", () => {
    const wslTab = tab({ id: "w1", isRemote: true, isWsl: true, wslDistro: "Ubuntu-22.04", remoteDir: "/home/me/p" });
    const ctx = { tabs: [wslTab], activeTab: "w1" };
    expect(isRemoteProjectActive(project("/home/me/p", [], { host: "Ubuntu-22.04", user: "", port: 0, remoteKey: "wsl:Ubuntu-22.04" }), ctx)).toBe(true);
    expect(isRemoteProjectActive(project("/home/me/p", [], { host: "Debian", user: "", port: 0, remoteKey: "wsl:Debian" }), ctx)).toBe(false);
  });
});

describe("isLocalProjectActive", () => {
  it("会话命中 → active", () => {
    const ctx = { tabs: [], activeTab: undefined, activeSessionPath: "/s.jsonl", cwd: "D:/x", isRemote: false };
    expect(isLocalProjectActive({ cwd: "D:/a", sessions: [{ path: "/s.jsonl" }] }, ctx)).toBe(true);
    expect(isLocalProjectActive({ cwd: "D:/b", sessions: [] }, ctx)).toBe(false);
  });

  it("没有命中会话时看当前标签自己的目录（本地标签）", () => {
    const localTab = tab({ id: "l1", cwd: "D:/b" });
    const ctx = { tabs: [localTab], activeTab: "l1", cwd: "D:/stale", isRemote: false };
    expect(isLocalProjectActive({ cwd: "D:/b", sessions: [] }, ctx)).toBe(true);
    expect(isLocalProjectActive({ cwd: "D:/a", sessions: [] }, ctx)).toBe(false);
  });

  it("远程标签不会把本地项目点亮", () => {
    const remoteTab = tab({ id: "r1", isRemote: true, cwd: "D:/b" });
    const ctx = { tabs: [remoteTab], activeTab: "r1", cwd: "D:/b", isRemote: false };
    expect(isLocalProjectActive({ cwd: "D:/b", sessions: [] }, ctx)).toBe(false);
  });
});
