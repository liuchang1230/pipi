/**
 * 开页参数（TabSpawnOpts）——「开一个 tab」这条 IPC 的 wire 形状。
 *
 * 2026-11-28（架构决策「开页参数两份形状」）：此前同一形状手写四份
 * （shared/api.ts 的 AppApi.tab.create、preload/index.ts、index.ts 的
 * tab:create handler 与 createTabInternal），各缺一角且编译器不拦漂移。
 * 现在 RemoteOpts / WslOpts（原 pty.ts 定义，原样上移）与 TabSpawnOpts
 * 住这里，两个 tsconfig 都编译本文件——加字段时渲染层与 main 同时被检查。
 *
 * 两份形状的边界：
 * - wire 形状 = TabSpawnOpts（本文件）：渲染层能传的一切。员工只报
 *   `employeeId`（辖区与 agentDir 覆盖由 main 从实体解析，ADR 0033）。
 * - 内部形状 = `src/main/pty.ts` 的 `CreateTabOptions`：
 *   `Omit<TabSpawnOpts, "employeeId">` 加上 main 内部才许传的字段
 *   （themeMode / id / cols / rows 与解析完的 employeeAgentDirOverride）。
 *   边界在 `tab:create` handler——外面只认 TabSpawnOpts。
 *
 * 类型边界由 src/main/__tests__/tab-spawn.test.ts 钉住（放 main/__tests__
 * 而非 shared：只有 tsconfig.node 同时编译两侧，tsconfig.web 不含 src/main）。
 */

/** WSL 直连的参数（不走 SSH）。原 pty.ts 定义，2026-11-28 上移到 shared。 */
export interface WslOpts {
  distro: string;
  path?: string; // Linux path, default ~
}

export interface RemoteOpts {
  host: string;
  user: string;
  port?: number; // default 22
  path?: string; // remote working dir (default: home)
  password?: string;
  startPi?: boolean;
  /** Remote pi data dir override (default: ~/.pi/agent). Lets multiple
   *  colleagues sharing one SSH account keep isolated sessions/models. */
  agentDir?: string;
}

/**
 * tab:create 的 wire 形状（AppApi.tab.create / preload / handler 共用）。
 * 内部字段（themeMode / id / cols / rows / employeeAgentDirOverride）不在这里——
 * 它们过不了 contextBridge 序列化，也不该被渲染层许诺。
 */
export interface TabSpawnOpts {
  cwd: string;
  sessionPath?: string; // resume a specific session file
  continueRecent?: boolean; // when true, pi -c (continue most recent)
  remote?: RemoteOpts; // SSH into a remote server instead of local pi
  wsl?: WslOpts; // WSL distro direct connection (no SSH)
  /** Tab title (employee first-name / scheduled-run titles come through here). */
  title?: string;
  /** 员工会话（ADR 0033）：main 从实体解析 agentDir 覆盖与辖区，
   *  渲染层只传 id（含 wsl/remote 字段时会先被员工辖区覆盖）。 */
  employeeId?: string;
}
