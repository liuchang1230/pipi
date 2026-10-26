/**
 * 「左栏里哪一行算当前项目」—— 纯判定，唯一 owner。
 *
 * 2026-10-21 用户报告：**打开一个会话，除了它自己的项目，同一个服务器上的其他
 * 项目也一起高亮了。**
 *
 * 根因不是样式，是身份：`RemoteServerGroup` 给该服务器下**每一个**项目都写同一个
 * `tabId`（`stores/remote-servers.ts` 的 `connTabByKey`：优先连接 shell 标签，**没有
 * 就用该服务器任意一个会话标签兜底**）。而 `isProjectActive` 直接比较
 * `project.tabId === activeTab` —— 于是「打开这个服务器上的任意一条会话」＝「这个
 * 服务器的每个项目都 active」。连接 shell 标签兜底的那一支更糟：它连会话都不是。
 *
 * 判据改成**标签自己的落点**：一个标签只属于一个项目，
 *  - SSH：同服务器（`remoteKey`）且 `remoteDir === project.cwd`；
 *  - WSL：同发行版（`wslDistro`）且 `remoteDir === project.cwd`；
 *  - 连接 shell 标签（没有 `remoteDir`）**永远不是任何项目的 active**；
 *  - 会话文件命中（`sessionPath === activeSessionPath`）仍然是最强信号——它天然唯一。
 */
import { buildRemoteKey } from "../stores/remote-servers";
import type { TabInfo } from "../stores/types";

export interface ActiveProjectContext {
  tabs: readonly TabInfo[];
  activeTab?: string | null;
  /** 当前标签打开的会话文件（没有就是新会话/连接标签）。 */
  activeSessionPath?: string | null;
}

interface ProjectLike {
  cwd: string;
  sessions: ReadonlyArray<{ path: string }>;
}

interface RemoteProjectLike extends ProjectLike {
  host?: string;
  user?: string;
  port?: number;
  agentDir?: string;
  remoteKey?: string;
}

/** WSL 项目用 `port === 0` 表示（与 `openRemoteSession` 的分支判据一致）。 */
function isWslProject(project: RemoteProjectLike): boolean {
  return (project.port ?? 22) === 0;
}

function activeTabOf(ctx: ActiveProjectContext): TabInfo | undefined {
  return ctx.activeTab ? ctx.tabs.find((t) => t.id === ctx.activeTab) : undefined;
}

/** 这个远程/WSL 项目是不是当前所在的项目。 */
export function isRemoteProjectActive(project: RemoteProjectLike, ctx: ActiveProjectContext): boolean {
  if (ctx.activeSessionPath && project.sessions.some((s) => s.path === ctx.activeSessionPath)) return true;

  const tab = activeTabOf(ctx);
  if (!tab || !tab.isRemote) return false;
  // 连接 shell 标签没有项目目录：它不是任何项目的「所在」。
  const tabDir = tab.remoteDir;
  if (!tabDir || tabDir !== project.cwd) return false;

  if (isWslProject(project)) return tab.isWsl === true && tab.wslDistro === project.host;
  const projectKey = project.remoteKey ?? buildRemoteKey(project.host, project.user, project.port, project.agentDir);
  return tab.remoteKey === projectKey;
}

/** 本地项目：会话命中优先，其次看当前标签自己所在的目录（`cwd` 状态可能是旧的）。 */
export function isLocalProjectActive(
  project: ProjectLike,
  ctx: ActiveProjectContext & { cwd: string; isRemote: boolean },
): boolean {
  if (ctx.activeSessionPath && project.sessions.some((s) => s.path === ctx.activeSessionPath)) return true;
  const tab = activeTabOf(ctx);
  if (tab) return !tab.isRemote && tab.cwd === project.cwd;
  return !ctx.isRemote && ctx.cwd === project.cwd;
}
