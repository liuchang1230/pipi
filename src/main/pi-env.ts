/**
 * Every environment variable the app hands to a pi process, in one place.
 *
 * These used to be spread at each spawn site individually, which made "did the
 * new feature reach all nine paths?" a grep-and-hope question — and a missed
 * site fails SILENTLY (the feature just never activates; nothing errors).
 * Both delivery forms live here so adding a feature means editing one file:
 *
 *   piEnv()         env object for a directly spawned child (local pty, local
 *                   `pi --mode rpc` child, in-process SDK worker thread)
 *   piShellPrefix() shell prefix for WSL / SSH, where no env crosses the
 *                   boundary and the values must be exported in front of the
 *                   command (see approvalShellPrefix for the quoting rules)
 *
 * Three features ride here, all of them "absent means the feature silently does
 * nothing":
 *   - the approval policy (below);
 *   - PI_CLIPBOARD_OSC52 — how a pi running on a REMOTE host reaches our
 *     clipboard at all (ADR 0022);
 *   - PI_PROGRAM_STATUS — OSC 7501 program status without the support handshake
 *     (ADR 0022).
 *
 * The sub-agent model pin used to ride here too (PI_MODEL/PI_PROVIDER, which only
 * the retired hand-written delegation engine ever read); it now lives in pi's own
 * settings.json, where the official `pi-subagents` package resolves it (ADR 0013,
 * see pi-settings.ts).
 */
import { approvalEnv, approvalShellPrefix } from "./approval-env";

/** pi 1.2.0 起的剪切板出口：除了本地写，还把文本用 OSC 52 发给终端。
 *
 * 为什么 app 要开：pi 在**远端机器**上跑时，本机剪贴板它够不着——`/copy` 与
 * 选中复制在远程会话里本来必然是断的。开了这条，pi 的文本经 pty 到达 xterm.js，
 * 由我们写到 app 剪贴板（TerminalPane 注册 OSC 52 处理器）。
 *
 * 无条件开：pi 仍然先写它自己的本地剪贴板；OSC 52 只是多一条通道，终端不认就
 * 被忽略（我们的 xterm 认）。*/ 
export const CLIPBOARD_OSC52_ENV = "PI_CLIPBOARD_OSC52";

/** pi 1.1.0 起的 OSC 7501 程序状态。默认是「先问终端支不支持，支持才发」；
 *  设为 `1` 表示直接用（协议允许：程序可以不探测就报）。
 *
 *  为什么用覆盖而不是应答探测：探测的应答要走 pi 的 stdin 协商缓冲，实测
 *  （1.3.0，node-pty 里真跑一轮）我们在正确的位置回了 `OSC 7501;?` 的完整
 *  应答，pi 仍然不发报告；而 `PI_PROGRAM_STATUS=1` 下 idle/working/done 三态
 *  立刻照常上报。我们的终端恒支持这条协议，所以不需要那次往返。
 *  探测应答的处理器仍留在 TerminalPane 里（协议正确，pi 修好后自动可用）。 */
export const PROGRAM_STATUS_ENV = "PI_PROGRAM_STATUS";

/** Spread into a directly spawned pi child's env.
 *  NEVER into the app's own `process.env` — that would leak into unrelated children. */
/**
 * 下一个 spawn 的一次性 env 覆盖（员工无人值守轮次专用；2026-11-07）。
 *
 * 为什么不是参数：piEnv/piShellPrefix 是所有 spawn 点的合流出口（审批闸
 * 完备性测试盯着），加参数就要改全部调用点并逐点传「这是不是员工轮次」。
 * 模块级覆盖让调度器在 spawn 前设一次、spawn 后即清。**必须一次性**：忘记
 * 清掉会让下一个普通会话继承只读档——take() 语义（取出即清）是唯一安全形状。
 */
let unattendedOverride: Record<string, string> | null = null;

/** 调度器在 spawn 一个无人值守轮次前调用；下一个 piEnv/piShellPrefix 消费它。 */
export function setUnattendedEnvOverride(override: Record<string, string>): void {
  unattendedOverride = { ...override };
}

/** 消费一次性覆盖（取出即清）。 */
export function takeUnattendedEnvOverride(): Record<string, string> | null {
  const o = unattendedOverride;
  unattendedOverride = null;
  return o;
}

export function piEnv(): Record<string, string> {
  const override = takeUnattendedEnvOverride();
  return { ...approvalEnv(), [CLIPBOARD_OSC52_ENV]: "1", [PROGRAM_STATUS_ENV]: "1", ...(override ?? {}) };
}

/** Prefix a WSL/SSH command string so the far-side pi sees the same values. */
export function piShellPrefix(): string {
  const override = takeUnattendedEnvOverride();
  const overridePrefix = Object.entries(override ?? {})
    .map(([key, value]) => `export ${key}=${value}; `)
    .join("");
  return `${approvalShellPrefix()}${overridePrefix}export ${CLIPBOARD_OSC52_ENV}=1; export ${PROGRAM_STATUS_ENV}=1; `;
}
