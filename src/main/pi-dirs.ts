/**
 * pi 的会话目录布局——三个世界（本机 / WSL / SSH 远程）共用的唯一 owner。
 *
 * pi 把每个 cwd 的会话放在 `<agentDir>/sessions/<encodeCwd(cwd)>/` 下；本仓
 * 有四处各自表达这个布局（session-index.dirFor、session-list.sessionDirFor、
 * index.ts 的远程水合管线、sdk-worker 的本地 encodeCwd 复制品），2026-12-05
 * 架构评审候选「会话目录一处定义」把它们收进这里。本模块只做纯路径运算：
 * 不做 I/O、不持状态、不知道传输（fs / UNC / SFTP）——列表与传输仍归
 * SessionIndex（本机+WSL）与 remote-session-store.ts 的远程水合管线（SFTP）。
 *
 * 三个世界的差别只有两件事：
 *  1. agentDir 根怎么解析（remoteAgentDir / wslSessionDir 的 baseLinux 分支）；
 *  2. Linux 路径怎么映射进 Windows 世界（UNC 映射器，由调用方注入）。
 * `sessions/<encodeCwd(cwd)>` 的层次关系在这里表达一次。
 */
import { join, posix } from "node:path";
import type { RemoteOpts } from "../shared/tab-spawn";

/** Encode a cwd the way pi does (mirrors session-manager.js:245).
 *  1. strip a leading "/" or "\"
 *  2. replace every "/", "\", ":" with "-"
 *  3. wrap with leading/trailing "--"
 *  e.g. "D:/其余文件/项目/agent" -> "--D--其余文件-项目-agent--" (colon AND
 *       slash each fold to a dash)
 *       "C:\\Users\\chang"      -> "--C--Users-chang--"
 */
export function encodeCwd(cwd: string): string {
  const stripped = cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return `--${stripped}--`;
}

/** `<agentDir>/sessions` — the sessions root for an agent data dir. */
export function sessionsRoot(agentDir: string): string {
  return join(agentDir, "sessions");
}

/** 本机世界：`<agentDir>/sessions/<encodeCwd(cwd)>`（Windows 语义 join）。 */
export function localSessionDir(agentDir: string, cwd: string): string {
  return join(agentDir, "sessions", encodeCwd(cwd));
}

/** Resolve the remote pi agent data dir for SSH remotes: the explicit
 *  override when set (with `~` expanded against the remote home), else the
 *  default `~/.pi/agent`. Must mirror the shell-side expansion in the spawn
 *  commands (bash expands `~` in `export PI_CODING_AGENT_DIR=~/…` the same
 *  way). Shared-account isolation（多名同事共用一个 SSH 账号）靠它成立。
 */
export function remoteAgentDir(remote: Pick<RemoteOpts, "agentDir">, homeDir: string): string {
  if (remote.agentDir) {
    if (remote.agentDir === "~") return homeDir;
    if (remote.agentDir.startsWith("~/")) return posix.join(homeDir, remote.agentDir.slice(2));
    return remote.agentDir;
  }
  return posix.join(homeDir, ".pi", "agent");
}

/** 远程世界：`<remoteAgentDir>/sessions/<encodeCwd(resolvedCwd)>`（posix 语义
 *  join——路径永远活在 Linux 侧）。`resolvedCwd` 必须已经 `~` 展开（调用方
 *  的 resolveRemotePath / SFTP homeDir），本模块不做 cwd 语义解析。 */
export function remoteSessionDir(agentDir: string | undefined, homeDir: string, resolvedCwd: string): string {
  return posix.join(remoteAgentDir({ agentDir }, homeDir), "sessions", encodeCwd(resolvedCwd));
}

/** 远程 cwd 的 `~` 语义解析（SFTP homeDir 已知时的纯运算）：`~` → home，
 *  `~/x` → join(home, x)，绝对路径原样 normalize，相对路径对 home join。
 *  远程水合管线（remote-session-store.ts）与 index.ts 的 findRecentSessionFile
 *  共用这一个实现——四个分支的次序就是语义，两处手抄必然漂移。 */
export function resolveRemotePath(inputPath: string | undefined, homeDir: string): string {
  const raw = (inputPath || "~").trim();
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/")) return posix.join(homeDir, raw.slice(2));
  if (raw.startsWith("/")) return posix.normalize(raw);
  return posix.normalize(posix.join(homeDir, raw));
}

/** Resolve `~` / `~/x` against a WSL distro's real home; anything else passes
 *  through unchanged. Linux 侧语义，不碰 Windows。 */
export function resolveWslLinuxPath(home: string, linuxPath: string): string {
  const p = linuxPath.trim();
  if (p === "~" || p === "") return home;
  if (p.startsWith("~/")) return home + "/" + p.slice(2);
  return p;
}

/** Map a Linux path in a WSL distro to its `\\wsl$\<distro>\…` UNC form.
 *  与 wsl.ts 的 wslToWinPath 的差别：那份带「已是 UNC 则原样通过」守卫并给
 *  `~` 一个默认 home；这份是纯函数、home 由调用方给（SessionIndex 的注入
 *  测试正是靠这一点喂假根）。 */
export function wslToWinPathCompat(distro: string, linuxPath: string): string {
  const parts = linuxPath.trim().replace(/\//g, "\\").replace(/^\\/, "");
  return `\\\\wsl$\\${distro}\\${parts}`.replace(/\\+$/, "");
}

/** WSL 世界：`<mapper(distro, baseLinux)>\sessions\<encodeCwd(resolvedCwd)>`。
 *  baseLinux = agentDir 覆盖（发行版内的 ~ 或绝对路径）否则 `<home>/.pi/agent`；
 *  mapper 只负责 Linux → Windows 的世界映射（生产 = wslToWinPathCompat 的
 *  UNC，测试可注入假根）。`resolvedCwd` 必须已 `~` 展开。 */
export function wslSessionDir(
  distro: string,
  home: string,
  resolvedCwd: string,
  agentDirOverride?: string,
  mapPaths: (distro: string, linuxPath: string) => string = wslToWinPathCompat
): string {
  const baseLinux = agentDirOverride
    ? resolveWslLinuxPath(home, agentDirOverride.replace(/\/+$/, ""))
    : `${home.replace(/\/+$/, "")}/.pi/agent`;
  const root = mapPaths(distro, baseLinux);
  return join(root, "sessions", encodeCwd(resolvedCwd));
}
