/**
 * RPC-backed pi sessions (ChatPane path).
 *
 * Each RPC tab spawns `pi --mode rpc` (headless, JSONL over stdin/stdout)
 * instead of the TUI in a pty. The tab record itself lives in pty.ts's
 * shared registry (registerExternalTab) so getTab/listTabs/active-tracking
 * and session title watchers work unchanged; this module owns the process
 * and the protocol.
 *
 * Transports:
 *  - local:  node <cli.js> --mode rpc (direct spawn, no cmd shim)
 *  - wsl:    wsl.exe -d <distro> -- bash -ic "pi --mode rpc …"
 *  - remote: ssh2 (password auth) or ssh.exe (key auth) pipes
 *
 * Event flow:
 *   pi stdout ──JSONL──> RpcSession ──(parsed event)──> tab:rpc-event:{id}
 *   renderer ──tab:rpc-send──> RpcSession.send(cmd) ──JSONL──> pi stdin
 */
import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BrowserWindow } from "electron";
import { Client as SshClient } from "ssh2";
import { debugLog, debugLogDebug, debugLogWarn } from "./debug-log";
import { clearUiSurface } from "./extension-ui";
import { isSshAuthError } from "./sftp-failure";
import { piEnv, piShellPrefix } from "./pi-env";
import { isStalePiBundleError } from "../shared/stale-pi";
import { buildRemoteKey } from "../shared/remote-key";
import { decodeBackendState } from "../shared/backend-state";
import { emitTabEventObserved } from "./tab-events";
import { wslInnerCommand } from "./wsl-shell";
import {
  closeTab, createTab, getTab, linkTabSession, markTabRemoteDown, markTabRemoteReady, registerExternalTab, setTabTitle, unregisterExternalTab,
  type CreateTabOptions, type RemoteOpts, type TabInfo, type WslOpts,
} from "./pty";
import { localPiSpawnPlan } from "./local-pi";

// --- Transports -------------------------------------------------------------

export interface RpcTransport {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  kill(): void;
  onExit(cb: (code: number) => void): void;
  onStderr(cb: (chunk: string) => void): void;
}

/** Plain child process with pipes (local node, wsl.exe, ssh.exe). */
class ChildProcessTransport implements RpcTransport {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  private proc: ChildProcess;

  constructor(file: string, args: string[], cwd: string | undefined, label: string) {
    this.proc = spawn(file, args, {
      cwd,
      // piEnv(): the local `node cli.js --mode rpc` child must carry
      // PI_PROVIDER/PI_MODEL so delegated agents inherit the configured
      // subagent model. (wsl.exe/ssh.exe ignore them; their remote commands
      // get the env via subagentShellPrefix instead.)
      env: { ...process.env, ...piEnv() },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    console.log(`[rpc] ${label}: ${file} ${args.join(" ")}`);
    this.stdin = this.proc.stdin!;
    this.stdout = this.proc.stdout!;
    this.proc.stderr?.setEncoding("utf8");
    this.proc.stderr?.on("data", (chunk: string) => {
      if (chunk.trim()) console.log(`[rpc:${label}:err] ${chunk.trimEnd().slice(0, 500)}`);
    });
    this.proc.on("error", (err) => {
      console.error(`[rpc] ${label} spawn error:`, err.message);
    });
  }

  kill(): void {
    try {
      this.proc.kill();
    } catch {
      /* already dead */
    }
  }

  onExit(cb: (code: number) => void): void {
    this.proc.on("exit", (code) => cb(code ?? -1));
  }

  onStderr(cb: (chunk: string) => void): void {
    this.proc.stderr?.on("data", (chunk: Buffer) => cb(chunk.toString("utf8")));
  }
}

/** SSH channel via ssh2 (password auth — ssh.exe cannot prompt in pipes). */
class Ssh2Transport implements RpcTransport {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  private input = new PassThrough();
  private output = new PassThrough();
  private conn: SshClient;
  private ready = false;
  private exitCb: ((code: number) => void) | null = null;
  private stderrCb: ((chunk: string) => void) | null = null;
  private exitReported = false;
  /** Set by kill(): the app is tearing this transport down on purpose, so the
   *  `end`/`close`/error that follows is NOT a connection drop. Without this,
   *  closing a tab, quitting the app and switching RPC→terminal all wrote
   *  "SSH 连接已断开（对端关闭）" into the log — ~25 of the ~60 "drops" in the
   *  2026-10-05 diagnosis were that artifact, and they buried the real ones. */
  private closing = false;

  private reportExit(code: number | undefined): void {
    if (this.exitReported) return;
    this.exitReported = true;
    this.exitCb?.(code ?? -1);
  }

  constructor(remote: RemoteOpts, cmd: string, label: string, onAuthFailure?: (message: string) => void) {
    this.stdin = this.input;
    this.stdout = this.output;
    this.conn = new SshClient();
    this.conn.on("ready", () => {
      this.ready = true;
      this.conn.exec(cmd, (err, stream) => {
        if (err) {
          console.error(`[rpc] ${label} exec error:`, err.message);
          this.reportExit(-1);
          return;
        }
        this.input.pipe(stream);
        stream.pipe(this.output);
        stream.stderr.setEncoding("utf8");
        stream.stderr.on("data", (d: string) => {
          if (d.trim()) console.log(`[rpc:${label}:err] ${d.trimEnd().slice(0, 500)}`);
          this.stderrCb?.(d);
        });
        // ssh2 reports the actual remote process status on `exit`; `close`
        // is only a fallback for channels that disappear before an exit event.
        stream.once("exit", (code: number | undefined) => this.reportExit(code));
        stream.once("close", () => this.reportExit(-1));
      });
    });
    // Many servers (PAM configs) authenticate via keyboard-interactive
    // rather than plain "password". OpenSSH clients fall back automatically;
    // the ssh2 lib only tries "password" unless tryKeyboard is set — without
    // it the handshake hangs with ZERO output (the exact "password is right
    // but RPC never connects" symptom). Answer the prompts with the stored
    // password so both auth paths work.
    this.conn.on("keyboard-interactive", (_name, _instructions, _lang, _prompts, finish) => {
      debugLog("rpc", `${label} keyboard-interactive (${_prompts.length} prompts) -> answering with stored password`);
      finish((remote.password ? [remote.password] : []) as string[]);
    });
    this.conn.on("error", (err) => {
      if (this.closing) {
        debugLog("rpc", `${label} ssh closed by app (${err.message})`);
        this.reportExit(-1);
        return;
      }
      console.error(`[rpc] ${label} ssh error:`, err.message);
      if (isSshAuthError(err)) onAuthFailure?.(err.message);
      this.stderrCb?.(`SSH 连接错误：${err.message}\n`);
      this.reportExit(-1);
    });
    // Transport death must reach the renderer as an exit. ssh2 emits `close`
    // (and often `end`) when the flow dies — a dropped WiFi link, a server-side
    // timeout, keepalive exhaustion — without emitting `error`, so without
    // these two handlers the tab kept reporting itself alive and every later
    // prompt vanished into the void.
    const reportDropped = (why: string) => {
      if (this.exitReported) return;
      // App-initiated teardown: expected, so it must not be dressed up as a
      // drop (no stderr line for the exit banner to quote, no "error" log).
      if (this.closing) {
        debugLog("rpc", `${label} closed by app (${why})`);
        this.reportExit(-1);
        return;
      }
      console.error(`[rpc] ${label} ssh ${why}`);
      this.stderrCb?.(`SSH 连接已断开（${why}）\n`);
      this.reportExit(-1);
    };
    this.conn.on("end", () => reportDropped("对端关闭"));
    this.conn.on("close", () => reportDropped("网络中断或 keepalive 超时"));
    this.conn.connect({
      host: remote.host,
      port: remote.port ?? 22,
      username: remote.user,
      password: remote.password,
      tryKeyboard: true,
      // Matches the app's ssh.exe StrictHostKeyChecking=accept-new stance.
      hostVerifier: () => true,
      readyTimeout: 20000,
      // Liveness for a long-lived chat session. Without keepalive a NAT /
      // firewall that silently drops the idle TCP flow leaves ssh2 believing
      // the channel is healthy: stdin stays writable, writes land in the local
      // buffer, and NOTHING ever comes back — the renderer sat on
      // "已发送，等待 Pi 开始处理…" for as long as the user waited. 15s × 3
      // unacknowledged probes ≈ 45s to a definitive "connection is gone".
      keepaliveInterval: 15000,
      keepaliveCountMax: 3,
    });
  }

  kill(): void {
    this.closing = true;
    this.input.end();
    try {
      this.conn.end();
    } catch {
      /* already closed */
    }
  }

  onExit(cb: (code: number) => void): void {
    this.exitCb = cb;
  }

  onStderr(cb: (chunk: string) => void): void {
    this.stderrCb = cb;
  }
}

// --- Process resolution (local pi) -----------------------------------------

/** Local spawn: node <cli.js> --mode rpc [--session …] [-c]
 *  解析（哪个 pi、哪个 node、哪个 cli.js）归 `local-pi.ts`；这里只说 argv。 */
function localSpawnPlan(opts: CreateTabOptions): { file: string; args: string[] } {
  const args = ["--mode", "rpc"];
  if (opts.sessionPath) args.push("--session", opts.sessionPath);
  else if (opts.continueRecent === true) args.push("-c");
  return localPiSpawnPlan(args);
}

// --- Remote/WSL command builders -------------------------------------------

/** POSIX single-quote escape for ONE shell layer: `'` → `'\''`. */
function sq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function cdArg(p: string): string {
  if (p === "~") return "~";
  if (p.startsWith("~/")) return `~/${sq(p.slice(2))}`;
  return sq(p);
}

/**
 * `pi --mode rpc [--session …]` for a REMOTE shell. The session path crosses
 * bash -ic layers, so it is base64-encoded (no quotes/metacharacters).
 */
function sessionArg(sessionPath: string): string {
  const b64 = Buffer.from(sessionPath, "utf8").toString("base64");
  return (
    // This string is nested in `bash -ic '…'` for SSH. Base64 has no shell
    // metacharacters, so leave it unquoted: inner single quotes would close
    // the outer command and make every resumed SSH session exit immediately.
    ` export PIPI_S="$(printf %s ${b64} | base64 -d 2>/dev/null || printf %s ${b64} | base64 -D 2>/dev/null)";` +
    // Subagent-model env directly in front of `pi`: the delegated-agent
    // extensions inherit the pi process env, and neither ssh exec nor WSL
    // forwards our Windows env.
    ` ${piShellPrefix()}pi --mode rpc \${PIPI_S:+--session "$PIPI_S"}`
  );
}

/** \\wsl$\<distro>\… → Linux path pi expects inside the distro. */
function wslSessionToLinux(distro: string, sessionPath: string): string {
  const prefix = `\\\\wsl$\\${distro}\\`;
  if (sessionPath.startsWith(prefix)) {
    return "/" + sessionPath.slice(prefix.length).replace(/\\/g, "/");
  }
  return sessionPath;
}

// --- Post-boot liveness -----------------------------------------------------

/**
 * A command written to a dead pipe reports success and is never answered: no
 * response frame, no exit event. 90s is far beyond any legitimate pi response
 * (a remote `get_state` answers in ~100ms and even a cold model turn emits
 * stream events continuously), so silence this long means the connection is
 * gone rather than busy.
 */
export const SEND_SILENCE_MS = 90000;

/**
 * How long silence may be excused because pi is blocked inside a user dialog.
 *
 * While pi waits on a confirm/select/input it emits NOTHING — so the silence
 * probe above would call a perfectly healthy connection dead. That is not
 * hypothetical: the approve gate is a `confirm` on every irreversible tool
 * call, and UiDialog lets the user MINIMISE the dialog and keep reading the
 * conversation, so minutes of legitimate quiet are expected.
 *
 * The excuse is bounded: an orphaned request (tab closed mid-dialog, pi
 * resolved its own timeout) must not disable liveness detection for the rest
 * of the session. Must outlast every dialog the app can raise — the approval
 * gate's own 120s confirm timeout plus slack for the user to read it.
 */
const UI_DIALOG_MAX_WAIT_MS = 240000;

/** Dialog methods that BLOCK pi until the client answers (rpc-mode's
 *  createDialogPromise). Fire-and-forget methods (notify, setStatus, setTitle,
 *  setWidget, set_editor_text) are deliberately absent: pi keeps working, so
 *  silence after one of those still means a dead pipe. */
const UI_REPLY_METHODS = new Set(["confirm", "select", "input", "editor"]);

/**
 * Round trip above which a response is worth a line at the DEFAULT log level.
 * Measured: a remote `get_messages` took 17-45s while the app looked stuck, and
 * every one of those trips was buried among 26k per-frame `RESP` lines.
 */
const SLOW_RESPONSE_MS = 3000;

/**
 * Auto-reconnect budget for a dropped REMOTE transport (see
 * RpcSession.scheduleReconnect). A transport death is not a pi crash: the
 * session file, the transcript and the remote working tree all survive, so the
 * tab re-opens itself instead of leaving the user on a dead pane. The delays
 * are cumulative-ish (≈62s to give up) because the underlying cause we measured
 * is bursty — three tabs died within 31ms on 2026-10-03, then nothing for 10h —
 * and a fast retry storm would only add load to an already saturated link.
 */
export const RECONNECT_DELAYS_MS = [1000, 3000, 8000, 20000, 30000];
export const RECONNECT_MAX_ATTEMPTS = RECONNECT_DELAYS_MS.length;

/** Backoff for the Nth reconnect attempt (1-based); the last delay repeats. */
export function reconnectDelayMs(attempt: number): number {
  return RECONNECT_DELAYS_MS[Math.min(Math.max(attempt, 1) - 1, RECONNECT_DELAYS_MS.length - 1)]!;
}

/**
 * Should this transport death be revived without the user? Pure policy, so the
 * truth table is testable without a transport (rpc-reconnect-policy.test.ts) —
 * the same reason SilenceWatchdog is a separate class.
 *
 * `code === -1` is our own transport's synthesized "the pipe is gone" (pi never
 * reports it): a LOCAL/WSL pi that exited with a real code is a bug the user
 * must see, and a rejected password needs the login dialog, not a retry loop.
 */
export function shouldAutoReconnect(
  code: number,
  state: { remote: boolean; authFailed: boolean; exited: boolean; attempt: number }
): boolean {
  return code === -1 && state.remote && !state.authFailed && !state.exited && state.attempt < RECONNECT_MAX_ATTEMPTS;
}

/**
 * A pi process that predates an in-place bundle upgrade dies on its next lazy
 * chunk import (`Cannot find module …/dist/bundle/chunks/<old-hash>.js`) — see
 * shared/stale-pi.ts. Unlike a crash, one fresh spawn of the SAME session file
 * is the fix. Only the ORIGINAL process (`reconnectAttempt === 0`) restarts
 * automatically, so a genuinely broken install still surfaces after one try.
 */
export function shouldRestartAfterUpgrade(state: {
  remote: boolean;
  authFailed: boolean;
  exited: boolean;
  reconnectAttempt: number;
  stderr: string;
}): boolean {
  return (
    state.remote &&
    !state.authFailed &&
    !state.exited &&
    state.reconnectAttempt === 0 &&
    isStalePiBundleError(state.stderr)
  );
}

/**
 * "Wrote a command, nothing came back" clock. Pure state machine: the timer
 * only polls it, so the policy is unit-testable without a transport.
 * `take` disarms, so one silence window produces exactly ONE report — a dead
 * tab must not spam the renderer (or the log) every 90s.
 */
export class SilenceWatchdog {
  private since: number | null = null;

  /** Arm on the first write that has no answering byte yet. */
  arm(now: number): void {
    if (this.since === null) this.since = now;
  }

  /** Any byte from pi proves the pipe is alive. */
  noteBytes(): void {
    this.since = null;
  }

  /** Is a window currently running? */
  get armed(): boolean {
    return this.since !== null;
  }

  /**
   * Silent duration in ms when the window elapsed (and disarm), else null.
   *
   * `quietExpected` covers the one case where long silence is NOT evidence of a
   * dead pipe: pi is blocked inside a user dialog and cannot emit a byte until
   * it is answered. A window that elapses while that is true is RENEWED rather
   * than reported, so a user studying a diff is never shown "connection lost".
   * The caller bounds how long that can go on (UI_DIALOG_MAX_WAIT_MS).
   */
  take(now: number, limit = SEND_SILENCE_MS, quietExpected = false): number | null {
    if (this.since === null) return null;
    const elapsed = now - this.since;
    if (elapsed < limit) return null;
    if (quietExpected) {
      this.since = now;
      return null;
    }
    this.since = null;
    return elapsed;
  }
}

// --- Session ----------------------------------------------------------------

let nextRpcId = 1;

export type RpcCommand = Record<string, unknown>;

export interface RpcResponse {
  id?: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface ExtensionUiRequest {
  id: string;
  method: string;
  title?: string;
  message?: string;
  options?: string[];
  prefill?: string;
  [key: string]: unknown;
}

export type UiRequestHandler = (tabId: string, req: ExtensionUiRequest) => void;

export class RpcSession {
  readonly id: string;
  private transport: RpcTransport;
  private buffer = "";
  private exited = false;
  /** Set by emitExit: the terminal exit the renderer was told about. Kept so a
   *  renderer that (re)loads AFTER the exit event can still learn it (tab:list) —
   *  otherwise a dead tab reads 「正在启动 Pi…」 forever. */
  private exitRecord: { code: number; stderr: string } | null = null;
  private pendingResponses = new Set<(r: RpcResponse) => void>();
  /** Send time per request id, so a response can report its round trip. */
  private readonly sentAt = new Map<string, number>();
  /** Zero-output watchdog state (see constructor). */
  private sawOutput = false;
  private noOutputTimer: ReturnType<typeof setTimeout> | null = null;
  /** Dialog id → deadline, for ui requests pi is blocked on (see
   *  UI_DIALOG_MAX_WAIT_MS). Non-empty means silence is expected. */
  private readonly awaitingUi = new Map<string, number>();
  /** Last stderr from the remote pi (kept bounded for the exit banner). */
  private lastStderr = "";
  /** Non-JSONL bytes received (e.g. a .bashrc echo or "command not found")
   *  — kept for the stalled-connection diagnosis. */
  private junkLines: string[] = [];
  private responsesSeen = 0;
  private stallTimer: ReturnType<typeof setTimeout> | null = null;
  private firstOutputLogged = false;
  /** "Wrote a command, nothing came back" clock (see SilenceWatchdog). */
  private readonly silence = new SilenceWatchdog();
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Set once the transport reported a hard authentication failure, so a
   *  later get_state timeout does not overwrite the more specific
   *  "需要登录" state with a generic "failed". */
  authFailed = false;
  /** The tab's own options — a reconnect rebuilds the same remote command
   *  from them (see scheduleReconnect). */
  private readonly opts: CreateTabOptions;
  /** Deliberate teardown: user closed the tab, mode switch, app quit. */
  private expectedClose = false;
  /** Transports already auto-reconnected for this tab (see RECONNECT_DELAYS_MS). */
  private reconnectAttempt: number;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** The session file pi reported at boot — the handle a reconnect continues.
   *  Seeded from the tab's own sessionPath so even a drop that lands before
   *  the first get_state answers resumes the right conversation. */
  private sessionFile: string | null = null;

  private reportAuthFailure(remote: RemoteOpts | undefined, message: string): void {
    if (!remote || this.authFailed) return;
    this.authFailed = true;
    emitRemoteState(remote, "disconnected", true, message || "认证失败：需要密码或密钥未授权");
  }

  constructor(id: string, opts: CreateTabOptions, reconnectAttempt = 0) {
    this.id = id;
    this.opts = opts;
    this.reconnectAttempt = reconnectAttempt;
    this.sessionFile = opts.sessionPath ?? null;
    const label = `${opts.remote ? `${opts.remote.user}@${opts.remote.host}` : opts.wsl ? `wsl:${opts.wsl.distro}` : "local"} tab ${id}`;

    if (opts.wsl) {
      // 员工会话（ADR 0033）：agentDir 覆盖在 bash -ic 内 export（远程 .bashrc
      // 压不掉）；目录已过 sanitize 白名单，内插安全。
      const employeeDirEnv = opts.employeeAgentDirOverride
        ? `export PI_CODING_AGENT_DIR=${opts.employeeAgentDirOverride}; `
        : "";
      const inner = opts.sessionPath
        ? sessionArg(wslSessionToLinux(opts.wsl.distro, opts.sessionPath))
        : `${piShellPrefix()}pi --mode rpc`;
      const wslBin = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe");
      // --exec 绕开 wsl.exe 的 $VAR 预展开（详情见 wsl-shell.ts）；
      // PATH 清洗让聊天跑的是发行版自己的 pi（ADR 0010）。
      const wslCmd = wslInnerCommand(`cd ${cdArg(opts.wsl.path || "~")} && ${employeeDirEnv}${inner}`);
      debugLog("rpc", `tab ${id} CMD wsl=${opts.wsl.distro} ${JSON.stringify(wslCmd)}`);
      this.transport = new ChildProcessTransport(
        existsSync(wslBin) ? wslBin : "wsl.exe",
        ["-d", opts.wsl.distro, "--exec", "/bin/bash", "-ic", wslCmd],
        process.cwd(),
        label
      );
    } else if (opts.remote) {
      const r = opts.remote;
      // Pi derives sessions from agentDir/sessions/<encoded-cwd>; do not pass
      // a flat session directory or the app's session index cannot find them.
      const agentDirEnv = r.agentDir ? `export PI_CODING_AGENT_DIR=${r.agentDir}; ` : "";
      // 员工会话（ADR 0033）：员工自己的 agentDir 优先于连接级覆盖；同样内插安全
      // （tab:create 已 sanitize）。员工的人设文件由 employee-persona.ts 落位。
      const employeeDirEnv = opts.employeeAgentDirOverride
        ? `export PI_CODING_AGENT_DIR=${opts.employeeAgentDirOverride}; `
        : "";
      const inner = opts.sessionPath ? sessionArg(opts.sessionPath) : `${piShellPrefix()}pi --mode rpc`;
      const remoteCmd = `cd ${cdArg(r.path || "~")} && bash -ic '${employeeDirEnv || agentDirEnv}${inner}'`;
      debugLog("rpc", `tab ${id} CMD ssh=${r.user}@${r.host} ${JSON.stringify(remoteCmd)}`);
      if (r.password) {
        this.transport = new Ssh2Transport(r, remoteCmd, label, (msg) => this.reportAuthFailure(r, msg));
      } else {
        // Key auth: system ssh.exe handles ~/.ssh keys + agent, no TTY
        // needed. BatchMode=yes: if the server actually REQUIRES a password
        // (no key accepted), fail fast instead of hanging at an impossible
        // interactive prompt inside pipes (a stuck ssh.exe would make every
        // RPC command time out silently).
        const sshBin = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe");
        this.transport = new ChildProcessTransport(
          existsSync(sshBin) ? sshBin : "ssh.exe",
          [
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "ServerAliveInterval=30",
            "-p", String(r.port ?? 22),
            `${r.user}@${r.host}`,
            remoteCmd,
          ],
          process.cwd(),
          label
        );
      }
    } else {
      const plan = localSpawnPlan(opts);
      this.transport = new ChildProcessTransport(plan.file, plan.args, opts.cwd, label);
    }

    this.transport.stdout.setEncoding("utf8");
    this.transport.stdout.on("data", (chunk: string) => {
      this.sawOutput = true;
      if (this.noOutputTimer) {
        clearTimeout(this.noOutputTimer);
        this.noOutputTimer = null;
      }
      if (this.firstOutputLogged === false) {
        this.firstOutputLogged = true;
        debugLog("rpc", `tab ${id} FIRST BYTES: ${JSON.stringify(chunk.slice(0, 80))}`);
      }
      this.noteBytes();
      this.onChunk(chunk);
    });
    this.transport.onExit((code) => this.handleTransportExit(code));
    this.transport.onStderr((chunk) => {
      if (!chunk.trim()) return;
      this.lastStderr = (this.lastStderr + chunk).slice(-4000);
    });
    // Zero-output watchdog: a password remote whose auth/exec stalls (wrong
    // password hangs in ssh2, bash -ic blocks on a slow .bashrc, pi missing)
    // produces NOT A SINGLE BYTE and never answers any command — the renderer
    // would otherwise spin forever. 40s is generous: measured remote boot
    // (08-21→09-24, n=204) was p50 3.5s / max 16.2s, and 19.8s during the
    // Sep-24 degradation. That degradation turned out NOT to be SSH/network:
    // pi's rewind extension snapshots the whole worktree with `git add --all`
    // on every session start, and the project had ~196 untracked drone photos
    // (1.6GB) just under its 200-file guard. See
    // docs/adr/0002-remote-rpc-process-pool.md §结案.
    this.noOutputTimer = setTimeout(() => {
      this.noOutputTimer = null;
      if (this.exited || this.sawOutput) return;
      console.error(`[rpc] tab ${id} produced no output in 40s — auth/exec stalled`);
      const stderrTail = this.lastStderr.trimEnd().slice(-400);
      debugLogWarn("rpc", `tab ${id} NO-OUTPUT-40s stderr=${JSON.stringify(stderrTail)}`);
      forwardEvent(id, { type: "rpc_no_output", seconds: 40, stderr: stderrTail });
    }, 40000);
    // Stalled-connection diagnosis: bytes ARE flowing but pi never answers
    // (login shell stuck in .bashrc under pipes, or pi booted into an
    // unresponsive state). 60s, checked once; the junk lines tell us whether
    // it's the shell (non-JSONL echo) or pi itself.
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null;
      if (this.exited || this.responsesSeen > 0) return;
      console.error(`[rpc] tab ${id} no JSONL response in 60s (sawOutput=${this.sawOutput}) junk=${JSON.stringify(this.junkLines)}`);
      debugLogWarn("rpc", `tab ${id} STALLED-60s sawOutput=${this.sawOutput} junk=${JSON.stringify(this.junkLines)}`);
      forwardEvent(id, { type: "rpc_stalled", sawOutput: this.sawOutput, junkLines: this.junkLines });
    }, 60000);
    debugLog("rpc", `tab ${id} SPAWNED ${label} (password=${!!opts.remote?.password} wsl=${!!opts.wsl} sessionPath=${opts.sessionPath ?? "-"})`);
  }

  /**
   * Does this session run on the same target identity? Used after an explicit
   * align: remote = user@host + port + agentDir override, WSL = distro. Paths
   * and passwords are deliberately not part of identity.
   */
  matchesTarget(target: { remote?: RemoteOpts; wsl?: WslOpts }): boolean {
    const remote = this.opts.remote;
    if (remote && target.remote) {
      return (
        remote.host === target.remote.host &&
        remote.user === target.remote.user &&
        (remote.port ?? 22) === (target.remote.port ?? 22) &&
        (remote.agentDir ?? "") === (target.remote.agentDir ?? "")
      );
    }
    const wsl = this.opts.wsl;
    return !!wsl && !!target.wsl && wsl.distro === target.wsl.distro;
  }

  /**
   * Replace a LIVE process whose on-disk pi bundle was just upgraded under it.
   * The process still holds the old bundle and will die on its next lazy chunk
   * import; reseat it through the normal reconnect path (same tab, same
   * session file, renderer re-reads history on state_ready). Returns false when
   * a reconnect is already scheduled.
   */
  restartAfterUpgrade(): boolean {
    if (this.exited || this.reconnectTimer) return false;
    this.scheduleReconnect("upgrade");
    return true;
  }

  /**
   * The transport is gone. Three cases, and confusing them is what made the
   * 2026-10-05 diagnosis expensive:
   *   1. we killed it (tab close / mode switch / app quit) — say nothing;
   *   2. it dropped under a remote session (`code === -1` is synthesized by our
   *      transport, never by pi) — the reported "特别容易掉线". Re-open the SAME
   *      tab with backoff instead of stranding the user on a dead pane;
   *   2b. it ran a bundle that an in-place upgrade replaced (stale chunk import,
   *      see shared/stale-pi.ts) — one fresh spawn, not a crash banner;
   *   3. anything else (local/WSL pi crash, pi's own exit, retries exhausted) —
   *      the exit banner, as before.
   */
  private handleTransportExit(code: number): void {
    const remote = this.opts.remote;
    const staleUpgrade = shouldRestartAfterUpgrade({
      remote: !!remote,
      authFailed: this.authFailed,
      exited: this.exited,
      reconnectAttempt: this.reconnectAttempt,
      stderr: this.lastStderr,
    });
    const revivable = staleUpgrade || this.shouldReconnect(code);
    // The connection proved by get_state is gone: the tab's server must stop
    // reading "connected" in the sidebar. Only a FINAL drop paints it red — a
    // reconnect in flight would flash red for a second, then green again.
    if (remote) {
      const stillRegistered = !!getTab(this.id);
      markTabRemoteDown(this.id);
      if (stillRegistered && !revivable) {
        emitRemoteState(remote, "failed", false, "连接已断开（远程会话结束或网络中断）");
      }
    }
    // A key-auth ssh.exe (BatchMode) that failed auth exits non-zero with no
    // stdout and "Permission denied" on stderr — surface it as "需要登录"
    // too, or the tab would just die while the sidebar stayed "连接中".
    if (remote && !this.sawOutput && /permission denied|publickey|no supported authentication/i.test(this.lastStderr)) {
      this.reportAuthFailure(remote, "认证失败：需要密码或密钥未授权");
    }
    if (this.noOutputTimer) {
      clearTimeout(this.noOutputTimer);
      this.noOutputTimer = null;
    }
    if (this.expectedClose) {
      debugLog("rpc", `tab ${this.id} closed by app (code ${code})`);
      return;
    }
    if (staleUpgrade) {
      debugLogWarn(
        "rpc",
        `tab ${this.id} ran the pre-upgrade pi bundle — one fresh spawn stderr=${JSON.stringify(this.lastStderr.trimEnd().slice(-300))}`
      );
      this.scheduleReconnect("upgrade");
      return;
    }
    debugLogWarn(
      "rpc",
      `tab ${this.id} EXIT ${code}${revivable ? ` (auto-reconnect #${this.reconnectAttempt + 1})` : ""} stderr=${JSON.stringify(this.lastStderr.trimEnd().slice(-600))}`
    );
    if (revivable) {
      this.scheduleReconnect();
      return;
    }
    debugLogWarn("rpc", `tab ${this.id} exited: ${code}`);
    this.emitExit(code);
  }

  /**
   * Can this death be revived without the user? Only a REMOTE session whose
   * transport died: `code === -1` is our own transport's synthesized "the pipe
   * is gone" (pi itself never reports it), a local/WSL pi that really crashed
   * is a bug the user must see, and a rejected password needs the login dialog
   * rather than a retry loop.
   */
  private shouldReconnect(code: number): boolean {
    return shouldAutoReconnect(code, {
      remote: !!this.opts.remote,
      authFailed: this.authFailed,
      exited: this.exited,
      attempt: this.reconnectAttempt,
    });
  }

  /** Wait out the backoff, then hand the tab to a fresh session object.
   *  `reason === "upgrade"` is the stale-bundle reseat: the process is alive but
   *  its on-disk files changed, so say that instead of "connection lost". */
  private scheduleReconnect(reason: "drop" | "upgrade" = "drop"): void {
    if (this.reconnectTimer) return;
    const attempt = this.reconnectAttempt + 1;
    const delayMs = reconnectDelayMs(attempt);
    const why = reason === "upgrade" ? "pi bundle replaced on disk" : "transport dropped";
    debugLogWarn("rpc", `tab ${this.id} ${why} — reconnecting in ${delayMs}ms (attempt ${attempt}/${RECONNECT_MAX_ATTEMPTS})`);
    debugLogWarn("rpc", `tab ${this.id} RECONNECT #${attempt} in ${delayMs}ms`);
    forwardEvent(this.id, {
      type: "rpc_reconnecting",
      reason,
      attempt,
      maxAttempts: RECONNECT_MAX_ATTEMPTS,
      delayMs,
      detail:
        reason === "upgrade"
          ? "远程 pi 已升级，旧进程已失效"
          : this.lastStderr.trimEnd().split("\n").filter((l) => l.trim()).slice(-1)[0]?.slice(0, 160),
    });
    forwardEvent(this.id, { type: "app_phase", phase: "connecting" });
    const opts = this.opts;
    const learned = this.sessionFile;
    this.quietDispose();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      // The user may have closed the tab, or replaced it, while we waited:
      // never resurrect a tab that is gone or already has a live session.
      if (!getTab(this.id) || sessions.get(this.id) !== this) return;
      replaceRpcSession(this.id, learned ? { ...opts, sessionPath: learned } : opts, attempt);
    }, delayMs);
  }

  /**
   * Stop watching this transport WITHOUT telling the renderer it exited — used
   * when a reconnect replaces this session object. Leaving the zero-output /
   * stall / silence watchdogs armed would fire "rpc_unresponsive" at the new
   * tab a minute later, and emitExit would paint the drop banner over it.
   */
  private quietDispose(): void {
    this.exited = true; // blocks emitExit + every watchdog report
    if (this.noOutputTimer) clearTimeout(this.noOutputTimer);
    if (this.stallTimer) clearTimeout(this.stallTimer);
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.noOutputTimer = null;
    this.stallTimer = null;
    this.silenceTimer = null;
    this.silence.noteBytes();
    try {
      this.transport.kill();
    } catch {
      /* already dead */
    }
  }

  /**
   * Ask pi who it is. The answer is what turns "a tab exists" into "connected"
   * (see emitRemoteState), links the session file, and — after a reconnect — is
   * what makes the renderer re-request the transcript (state_ready).
   */
  probeState(): void {
    const id = this.id;
    const remote = this.opts.remote;
    const tab = getTab(id);
    this.request<unknown>(
      { type: "get_state" },
      // WSL/remote pi boots slowly (wsl.exe chain + pi startup). Measured p50
      // 3.5s / max 16.2s; the budget below is the ceiling, not the expectation.
      // Note: a pi that never answers may be blocked in an extension's startup
      // work rather than in SSH — check for child processes of pi (see
      // docs/adr/0002-remote-rpc-process-pool.md §结案).
      remote || this.opts.wsl ? 40000 : 15000
    ).then((res) => {
      // Wire shape owner: shared/backend-state.ts（ADR 0028 后半刀）。失败判定
      // 保留旧语义：success=false / 缺 data 一律按「pi 没答」处理；decode 对
      // 非 record 回执返回 null，下方字段读取全部退化为「缺席」——与旧的内联
      // 读取在垃圾回执上的结果一致。
      if (!res.success || !res.data) {
        console.warn(`[rpc] tab ${id} get_state failed:`, res.error ?? "no data");
        if (remote && !this.authFailed) {
          // A reconnect that cannot even boot is a FAILED attempt, not a dead
          // server: try the next backoff step before giving up on the user.
          if (this.reconnectAttempt > 0 && this.shouldReconnect(-1)) {
            this.scheduleReconnect();
            return;
          }
          // The transport already reported auth failure when that was the
          // cause; otherwise the server is reachable but pi did not answer.
          emitRemoteState(remote, "failed", false, "pi 未响应（未安装、启动失败或命令超时）");
        }
        return;
      }
      const state = decodeBackendState(res.data);
      if (state?.sessionFile) {
        // Remote/WSL included: pi's reported session file lives on the SERVER
        // (or inside the distro) — that path is exactly what the SFTP / ssh /
        // UNC file-read paths need (tree:from-file). The local file watcher is
        // a no-op for remote/wsl tabs, so linking is safe there.
        this.sessionFile = state.sessionFile;
        if (!tab?.sessionPath) linkTabSession(id, state.sessionFile);
      }
      if (state?.sessionName) setTabTitle(id, state.sessionName);
      forwardEvent(id, { type: "app_phase", phase: "ready" });
      // Genuine connectivity proof: pi booted and answered. Flipping this tab
      // (and its server node) from "connecting" to "connected".
      if (remote) {
        markTabRemoteReady(id);
        emitRemoteState(remote, "connected");
      }
      forwardEvent(id, {
        type: "state_ready",
        model: state?.model ?? null,
        sessionName: state?.sessionName ?? null,
        thinkingLevel: state?.thinkingLevel ?? null,
        // A reconnect re-opens a session the renderer already has on screen:
        // the pane re-reads the transcript only when it knows this boot was
        // one (main can tell; the renderer cannot — see chatStore
        // rpc_reconnecting + ChatPane's state_ready branch).
        reconnected: this.reconnectAttempt > 0,
      });
    });
  }

  /** The exit the renderer was told about (null while alive / reconnecting). */
  get exitInfo(): { code: number; stderr: string } | null {
    return this.exitRecord;
  }

  /** Send a command (JSONL to stdin). Returns false if the process is gone. */
  send(cmd: RpcCommand): boolean {
    if (this.exited || !this.transport.stdin.writable) {
      debugLogWarn("rpc", `tab ${this.id} SEND ${String(cmd.type)} DROPPED (exited=${this.exited} writable=${this.transport.stdin.writable})`);
      return false;
    }
    // The user answered a dialog: pi is about to run again, so silence goes back
    // to meaning "dead pipe" (see armSilenceWatchdog).
    if (cmd.type === "extension_ui_response" && cmd.id !== undefined) {
      this.awaitingUi.delete(String(cmd.id));
    }
    // Per-message sends are debug (they were 26k of the log's lines); what
    // matters at the default level is the round trip, logged on the response.
    debugLogDebug("rpc", `tab ${this.id} SEND ${String(cmd.type)}${cmd.id ? ` id=${String(cmd.id)}` : ""}`);
    if (cmd.id !== undefined) {
      this.sentAt.set(String(cmd.id), Date.now());
      // Unanswered requests would leak; ids are also deleted on response.
      if (this.sentAt.size > 200) {
        const oldest = this.sentAt.keys().next().value;
        if (oldest !== undefined) this.sentAt.delete(oldest);
      }
    }
    this.transport.stdin.write(JSON.stringify(cmd) + "\n");
    this.armSilenceWatchdog();
    return true;
  }

  /** Any byte from pi proves the pipe is alive: cancel the silence probe. */
  private noteBytes(): void {
    this.silence.noteBytes();
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  /**
   * Is pi blocked on a user dialog right now? Expired entries (the user never
   * answered and pi resolved its own timeout) are swept here, so one orphaned
   * request cannot mute liveness detection forever.
   */
  private hasPendingUiDialog(now: number): boolean {
    for (const [id, deadline] of this.awaitingUi) {
      if (now >= deadline) this.awaitingUi.delete(id);
    }
    return this.awaitingUi.size > 0;
  }

  /**
   * Post-boot liveness: a command written while the pipe is dead (silently
   * dropped TCP, wedged remote process) reports `writable === true` and then
   * NOTHING comes back — no response frame, no exit event. The boot-time
   * watchdogs above stop applying the moment pi speaks, so this one covers the
   * whole session; `SilenceWatchdog` owns the policy.
   */
  private armSilenceWatchdog(): void {
    this.silence.arm(Date.now());
    if (this.silenceTimer) return;
    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = null;
      if (this.exited) return;
      const now = Date.now();
      const silentMs = this.silence.take(now, SEND_SILENCE_MS, this.hasPendingUiDialog(now));
      if (silentMs === null) {
        // Nothing was armed, or the window was renewed because pi is waiting on
        // the user. Keep watching: a later window is the one that can report.
        if (this.silence.armed) this.armSilenceWatchdog();
        return;
      }
      console.error(`[rpc] tab ${this.id} no bytes for ${Math.round(silentMs / 1000)}s after a command — connection presumed dead`);
      debugLogWarn("rpc", `tab ${this.id} UNRESPONSIVE ${Math.round(silentMs / 1000)}s stderr=${JSON.stringify(this.lastStderr.trimEnd().slice(-400))}`);
      forwardEvent(this.id, {
        type: "rpc_unresponsive",
        silentMs,
        stderr: this.lastStderr.trimEnd().slice(-400),
      });
    }, SEND_SILENCE_MS);
  }

  kill(): void {
    this.expectedClose = true;
    // A pending auto-reconnect must not fire after the user closed the tab.
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.exited) return;
    this.exited = true;
    this.transport.kill();
  }

  /** One-shot awaiter for a response (keyed by id or command). */
  request<T = unknown>(cmd: RpcCommand, timeoutMs = 15000): Promise<RpcResponse & { data?: T }> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(handler);
        const timedOut: RpcResponse = { id: cmd.id as string | undefined, command: cmd.type as string, success: false, error: "timeout" };
        resolve(timedOut as RpcResponse & { data?: T });
      }, timeoutMs);
      const handler = (r: RpcResponse) => {
        if (cmd.id !== undefined && r.id !== cmd.id) return;
        if (cmd.id === undefined && r.command !== cmd.type) return;
        clearTimeout(timer);
        this.pendingResponses.delete(handler);
        resolve(r as RpcResponse & { data?: T });
      };
      this.pendingResponses.add(handler);
      this.send(cmd);
    });
  }

  private onChunk(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) !== -1) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as Record<string, unknown>;
        this.onMessage(msg);
      } catch (e) {
        // Non-JSONL bytes: a .bashrc echo, "command not found", MOTD, etc.
        // Remember a few — they diagnose a stalled connection (pi never
        // started because the login shell is stuck or pi is missing).
        if (this.junkLines.length < 5) this.junkLines.push(line.slice(0, 300));
        console.error(`[rpc] tab ${this.id} bad JSONL line:`, e instanceof Error ? e.message : String(e), line.slice(0, 200));
      }
    }
  }

  private onMessage(msg: Record<string, unknown>): void {
    const type = msg.type;
    if (type === "response") {
      this.responsesSeen++;
      const id = msg.id === undefined ? null : String(msg.id);
      const startedAt = id === null ? undefined : this.sentAt.get(id);
      if (id !== null) this.sentAt.delete(id);
      const elapsedMs = startedAt === undefined ? null : Date.now() - startedAt;
      const detail =
        `tab ${this.id} RESP ${String(msg.command)} success=${String(msg.success)}` +
        `${id ? ` id=${id}` : ""}${elapsedMs === null ? "" : ` ${elapsedMs}ms`}` +
        `${msg.error ? ` err=${String(msg.error).slice(0, 120)}` : ""}`;
      // A response is normally debug noise, but a SLOW one is the signal that
      // used to be buried among them: a 45s get_messages (the agent looking
      // stuck) is now one greppable line at the default level.
      if (elapsedMs !== null && elapsedMs >= SLOW_RESPONSE_MS) debugLog("rpc-slow", detail);
      else debugLogDebug("rpc", detail);
      this.pendingResponses.forEach((cb) => cb(msg as unknown as RpcResponse));
      forwardEvent(this.id, msg);
      return;
    }
    if (type === "extension_ui_request") {
      const req = msg as unknown as ExtensionUiRequest;
      // A blocking dialog means pi will emit NOTHING until it is answered.
      // Register it so the silence watchdog excuses the quiet — and not a
      // second longer than UI_DIALOG_MAX_WAIT_MS.
      if (UI_REPLY_METHODS.has(String(req.method))) {
        this.awaitingUi.set(String(req.id), Date.now() + UI_DIALOG_MAX_WAIT_MS);
      }
      onUiRequest?.(this.id, req);
      return;
    }
    forwardEvent(this.id, msg);
  }

  private emitExit(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.exitRecord = { code, stderr: this.lastStderr.trimEnd().slice(-2000) };
    this.noteBytes(); // a dead session must not also fire the silence report
    // The extensions went with the process: their declarations are no longer
    // true, and nothing will ever clear them (the surface is fed by frames from
    // a pi that no longer exists).
    clearUiSurface(this.id, "pi exited");
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(`tab:rpc-exit:${this.id}`, { code, stderr: this.lastStderr.trimEnd().slice(-2000) });
    }
  }
}

// --- Registry ---------------------------------------------------------------

const sessions = new Map<string, RpcSession>();

function forwardEvent(tabId: string, msg: Record<string, unknown>): void {
  emitTabEventObserved(tabId, msg);
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(`tab:rpc-event:${tabId}`, msg);
  }
}

/** Push a remote connection state the sidebar + login dialog follow. Fired
 *  when the RPC transport CANNOT authenticate, and when pi never answers
 *  (get_state failed) — the "connected" claim must come from pi actually
 *  booting, never from a tab merely existing. */
function emitRemoteState(remote: RemoteOpts, status: "connected" | "failed" | "disconnected", needPassword?: boolean, error?: string): void {
  const remoteKey = buildRemoteKey(remote);
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("remote:status", {
      remoteKey,
      status,
      needPassword: needPassword ?? false,
      error,
      profile: { host: remote.host, user: remote.user, port: remote.port ?? 22, agentDir: remote.agentDir },
    });
  }
}

/** index.ts injects the renderer-forwarder for extension UI requests. */
let onUiRequest: UiRequestHandler | null = null;
export function setUiRequestHandler(handler: UiRequestHandler): void {
  onUiRequest = handler;
}

/** Main-process → renderer notification on a tab's event channel (the same channel
 *  `onRpcEvent` listens to). Used for state the renderer can act on BEFORE pi's first
 *  RPC answer: the transcript handler sends `{type:"transcript_ready"}` the moment the
 *  session FILE window is verified, so the chat can paint while pi is still booting
 *  (measured: get_state 7–9.5s vs the file read 2.9s on the same remote — painting
 *  waited on the slower leg for no reason). */
export function emitTabNotice(tabId: string, notice: Record<string, unknown>): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(`tab:rpc-event:${tabId}`, notice);
  }
}

export function getRpcSession(id: string): RpcSession | null {
  return sessions.get(id) ?? null;
}

export function listRpcSessions(): RpcSession[] {
  return [...sessions.values()];
}

/**
 * Restart every RPC tab on the target whose pi was just replaced on disk (the
 * app's 「对齐版本」). Without this, each already-open tab keeps running the OLD
 * bundle and dies on its next lazy chunk import (`Cannot find module …/chunks/…`)
 * — the user sees a cryptic crash minutes after a successful upgrade. Doing it
 * here means the only process that can hit that state is one we did not start.
 *
 * Returns how many sessions were reseated. WSL is matched by distro; remote by
 * user@host + port + agentDir (path/password are not identity).
 */
export function restartRpcSessionsForTarget(target: { remote?: RemoteOpts; wsl?: WslOpts }): number {
  let restarted = 0;
  for (const session of sessions.values()) {
    if (!session.matchesTarget(target)) continue;
    if (session.restartAfterUpgrade()) restarted += 1;
  }
  return restarted;
}

/** Spawn `pi --mode rpc` (local / wsl / remote) and register the tab. */
export function createRpcTab(opts: CreateTabOptions): string {
  const id = opts.id ?? `rpc-${nextRpcId++}`;
  const remote = opts.remote;
  const wsl = opts.wsl;
  let base: string;
  let title: string;
  if (remote) {
    const remoteBase = (remote.path || "~").replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() || remote.user;
    base = remoteBase === "~" ? `${remote.user}@${remote.host}` : remoteBase;
  } else if (wsl) {
    base = wsl.distro;
  } else {
    base = opts.cwd.replace(/\\/g, "/").split("/").pop() || opts.cwd;
  }
  const sessionBase = opts.sessionPath?.replace(/\\/g, "/").split("/").pop()?.replace(/\.jsonl$/i, "");
  title = opts.title || (opts.sessionPath ? sessionBase || `${base} ↻` : base);

  const tab: TabInfo = {
    id,
    kind: "agent",
    cwd: opts.cwd,
    sessionPath: opts.sessionPath,
    title,
    cols: 80,
    rows: 24,
    remote,
    remoteKey: remote ? `${remote.user}@${remote.host}:${remote.port ?? 22}` : undefined,
    wsl,
    createdAt: Date.now(),
  };
  if (remote) tab.remoteKey = `${remote.user}@${remote.host}:${remote.port ?? 22}${remote.agentDir ? `[${remote.agentDir}]` : ""}`;
  registerExternalTab(tab);
  // App-level boot stage: lets the chat UI show the actual connect phase
  // instead of an opaque spinner (measured p50 3.5s, worst ~20s).
  forwardEvent(id, { type: "app_phase", phase: "connecting" });

  const session = new RpcSession(id, opts);
  sessions.set(id, session);
  // The boot handshake lives on the session (probeState) so a reconnect can
  // run the exact same one under the SAME tab id.
  session.probeState();

  return id;
}

/**
 * Replace a dropped tab's session with a fresh transport, keeping its id.
 *
 * RpcSession is built around ONE transport (its watchdogs, pending responses
 * and exit reporting all describe that pipe), so a reconnect builds a new
 * instance instead of mutating the dead one; the tab record, its title, its
 * session file and the renderer's pane are untouched. `reconnectAttempt` is
 * carried over so the backoff keeps escalating across generations.
 */
function replaceRpcSession(id: string, opts: CreateTabOptions, reconnectAttempt: number): void {
  // The caller verified `sessions.get(id)` is the dying instance (which has
  // already disposed itself), so this only swaps in the new transport.
  const session = new RpcSession(id, opts, reconnectAttempt);
  sessions.set(id, session);
  debugLog("rpc", `tab ${id} RECONNECTED transport #${reconnectAttempt} (session=${opts.sessionPath ?? "-"})`);
  session.probeState();
}

/** Close an RPC tab: kill the transport and drop both registries. */
export function closeRpcTab(id: string): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  session.kill();
  sessions.delete(id);
  unregisterExternalTab(id);
  return true;
}

/**
 * RPC → pty fallback: kill the RPC session and respawn pi's TUI in a pty for
 * the SAME tab id, so the renderer keeps its tab identity.
 */
export function switchRpcToTerminal(id: string): string | null {
  const session = sessions.get(id);
  const tab = getTab(id);
  if (!session || !tab) return null;
  session.kill();
  sessions.delete(id);
  return createTab({
    id,
    cwd: tab.cwd,
    sessionPath: tab.sessionPath,
    continueRecent: tab.sessionPath ? undefined : true,
    title: tab.title,
    remote: tab.remote,
    wsl: tab.wsl,
  });
}

/** Close all RPC sessions (app quit). */
export function closeAllRpcSessions(): void {
  for (const id of [...sessions.keys()]) closeRpcTab(id);
}

/**
 * pty → RPC fallback (the reverse of switchRpcToTerminal): kill the pty pi
 * and respawn it headless for the SAME tab id, so the renderer keeps its tab
 * identity. Works for local / wsl / remote pi tabs.
 */
export function switchTerminalToRpc(id: string): string | null {
  const tab = getTab(id);
  if (!tab || !tab.pty) return null;
  if (!tab.sessionPath && !tab.remote && !tab.wsl) {
    // Blank tab: pi may already have created a session file lazily — ask
    // pi itself later; for now continue-recent is the best guess.
  }
  closeTab(id);
  return createRpcTab({
    id,
    cwd: tab.cwd,
    sessionPath: tab.sessionPath,
    continueRecent: tab.sessionPath ? undefined : true,
    title: tab.title,
    remote: tab.remote,
    wsl: tab.wsl,
  });
}
