/**
 * ssh2-exec.ts — run ONE command on an ssh2 server (password auth by default;
 * key-auth material via the `auth` override + `runSsh2CommandWithAuth` shell),
 * instead of the system ssh client.
 *
 * Why a second ssh binding exists at all: ssh.exe can only do key auth without a
 * TTY (`BatchMode=yes` fails fast rather than prompting into a pipe), so the
 * password path has always gone through the library. Same `CommandRunner`
 * contract as `ssh-exec.ts` / `wsl-exec.ts` — the difference is only transport:
 *
 * - `conn.exec(command)` hands the text to the server's login shell, exactly like
 *   ssh.exe's trailing argv does, so a caller's command bytes are identical
 *   whichever binding it gets.
 * - `tryKeyboard: true` + a `keyboard-interactive` handler that answers every
 *   prompt with the stored password: servers configured for
 *   `KbdInteractiveAuthentication` never reach the `password` method.
 * - `hostVerifier: () => true` matches rpc-session.ts's ssh2 transport (the app
 *   connects to whatever host the user typed, TOFU-style).
 *
 * Never rejects and never throws: every failure (auth refused, unreachable host,
 * timeout, non-zero exit) comes back as `ok: false` plus a reason, because the
 * callers are background provisioning steps that must not take a tab down.
 * Decision record: `docs/adr/0007-pi-runtime-seam.md`.
 */
import { Client as SshClient } from "ssh2";
import { createOutputCollector, DEFAULT_COMMAND_TIMEOUT_MS, DEFAULT_MAX_OUTPUT_BYTES, type RunOptions, type RunResult } from "./runner";

const AUTH_PHASE_SIGNALS = [
  "authentication",
  "auth",
  "all configured authentication methods failed",
  "password",
  "keyboard-interactive",
  "permission",
  "denied",
  "invalid cygwin unix socket path",
] as const;

/** 密码认证所需的全部信息（与 `ssh-exec` 的 `SshTarget` 同形，多一个 password）。 */
export interface Ssh2Target {
  host: string;
  user: string;
  /** 默认 22。 */
  port?: number | null;
  password?: string | null;
}

export interface Ssh2RunOptions extends RunOptions {
  remote: Ssh2Target;
  /** 覆盖默认值 15s（连接 + 认证）。 */
  connectTimeoutMs?: number;
  /** 抓到的输出超过这个长度就截断。 */
  maxOutputBytes?: number;
  /** 认证材料覆盖（agent / privateKey / password）。省略 = 密码认证（历史默认）。 */
  auth?: Ssh2AuthMaterial;
}

/** ssh2 connect options 的认证子集（`sftp-auth.ts` 的 AuthAttempt 同形，多一个
 *  显式 password）。逐把尝试的外壳（`runSsh2CommandWithAuth`）按把构造。 */
export interface Ssh2AuthMaterial {
  password?: string;
  agent?: string;
  privateKey?: Buffer;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 认证阶段失败的信号（错误文本小写包含其一）。保守清单：宁可少换钥匙
 *  （多试一把无害），不可把不可达/超时当认证失败（换钥匙没用）。 */
export function isAuthPhaseError(error: string): boolean {
  const text = error.toLowerCase();
  return AUTH_PHASE_SIGNALS.some((signal) => text.includes(signal));
}

/** 在 `remote` 上跑 `command`（密码认证）。与另两个绑定同契约：永不 reject、永不抛。 */
export function runSsh2Command(opts: Ssh2RunOptions): Promise<RunResult> {
  const { remote, command } = opts;
  const password = remote.password ?? "";
  // 认证材料覆盖（2026-11-28 架构评审候选 C 的认证对齐拍）：无密码 profile 用
  // `sftp-auth.ts` 的逐把密钥候选（与 probe/SFTP lease 同一份材料），此时
  // `password` 为空串、不挂密码方法。认证阶段失败 → `isAuthPhaseError`。
  const auth = opts.auth;
  const out = createOutputCollector(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const err = createOutputCollector(opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const connectOptions = {
    host: remote.host,
    port: remote.port ?? 22,
    username: remote.user,
    ...(auth ?? { password }),
    tryKeyboard: auth === undefined,
    hostVerifier: () => true,
    readyTimeout: opts.connectTimeoutMs ?? 15_000,
  };

  return new Promise<RunResult>((resolve) => {
    const conn = new SshClient();
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const settle = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        conn.end();
      } catch {
        /* already gone */
      }
      resolve(result);
    };
    const failed = (error: string): void =>
      settle({ ok: false, code: null, stdout: out.text(), stderr: err.text(), error });

    timer = setTimeout(() => failed("timeout"), opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS);

    conn.on("error", (error: Error) => failed(message(error)));

    conn.once("ready", () => {
      conn.exec(command, (error, stream) => {
        if (error) {
          failed(message(error));
          return;
        }
        stream.on("data", (chunk: Buffer) => out.add(chunk));
        stream.stderr.on("data", (chunk: Buffer) => err.add(chunk));
        // 既接住错误（被 settle 后重入也不会冒成未处理错误），也负责提前退出时
        // 重置管道产生的 EPIPE。
        stream.on("error", (streamError: Error) => failed(message(streamError)));
        stream.once("close", (code?: number) => {
          const exit = code ?? null;
          settle({
            ok: exit === 0,
            code: exit,
            stdout: out.text(),
            stderr: err.text(),
            ...(exit === 0 ? {} : { error: `exit ${exit ?? "signal"}` }),
          });
        });
        // 载荷走 channel stdin（长度不受 argv 限制），写完即关。
        if (opts.stdin !== undefined) stream.end(opts.stdin);
      });
    });

    conn.on("keyboard-interactive", (_name: string, _instructions: string, _lang: string, prompts: unknown[], finish: (answers: string[]) => void) => {
      finish(prompts.map(() => password));
    });

    try {
      conn.connect(connectOptions);
    } catch (error) {
      failed(message(error));
    }
  });
}

// --- 认证感知外壳（2026-11-28 架构评审候选 C 的认证对齐拍）---
//
// probe / SFTP lease 在 2026-11-13 真机修后共用 `remoteAuthOptions`（index.ts）：
// 无密码 profile 逐把尝试密钥候选（ssh2 单值限制）。但 ssh2-exec 本身写死密码
// 认证，于是走 ssh2 通道的命令执行（如 `model:discover-remote` 的 sshExec）在
// key-auth 服务器上必然失败——同一个服务器，probe 绿、命令红。
//
// 外壳的职责只有「换钥匙」：认证阶段失败换下一把候选，连接/执行阶段失败不换
// （不可达的服务器换钥匙没用）。语义与 SFTP lease 的逐把循环一致（index.ts
// 的 getSftpLease）：连接层错误（agent 不可用等）不算「试完」，也继续下一把。

export interface Ssh2AuthRunOptions extends Ssh2RunOptions {
  /** 无密码时的逐把候选（与 probe/SFTP lease 同一份材料，index.ts remoteAuthOptions）。 */
  keyAuthAttempts?: Ssh2AuthMaterial[];
}

/**
 * 认证感知的命令执行：密码在手 → 单把密码尝试（与 runSsh2Command 全等）；
 * 无密码 → 逐把尝试 `keyAuthAttempts`（认证阶段失败换下一把；连接/执行阶段
 * 失败立即返回）。全部候选用完仍失败 → 最后一把的错误原样返回。永不 reject、
 * 永不抛。`code === null` 且错误非认证相时，调用方可当作传输层失败处理。
 */
export async function runSsh2CommandWithAuth(opts: Ssh2AuthRunOptions): Promise<RunResult> {
  if (opts.remote.password || !opts.keyAuthAttempts || opts.keyAuthAttempts.length === 0) {
    return runSsh2Command(opts);
  }
  let last: RunResult | undefined;
  for (const auth of opts.keyAuthAttempts) {
    const run = await runSsh2Command({ ...opts, auth });
    if (run.ok || run.code !== null) return run; // 执行到了命令（认证已过）或成功 → 不换钥匙。
    last = run;
    if (!isAuthPhaseError(run.error ?? "")) return run;
  }
  return last!;
}
