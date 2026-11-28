// ssh2-exec — the password-authenticated binding of CommandRunner.
//
// The point of these tests is that the SSH transport details the hand-rolled
// version used to own (auth, keyboard-interactive, channel lifecycle, timeout)
// are now behind the SAME contract as ssh-exec/wsl-exec, so a caller's command
// bytes cannot depend on which credential the target happens to use.
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The mock registry has to be reachable from both the factory and the test, so
// it lives in the mocked module itself and is read back after import.
vi.mock("ssh2", async () => {
  const { EventEmitter: Emitter } = await import("node:events");

  class FakeStream extends Emitter {
    stderr = new Emitter();
    endedWith: string | undefined;
    end(payload?: string): void {
      this.endedWith = payload;
    }
  }

  class FakeClient extends Emitter {
    options: Record<string, unknown> | undefined;
    commands: string[] = [];
    streams: FakeStream[] = [];
    execError: Error | undefined;
    ended = false;
    constructor(public registry: FakeClient[] = []) {
      super();
    }
    connect(options: Record<string, unknown>): void {
      this.options = options;
    }
    exec(command: string, callback: (error: Error | undefined, stream: FakeStream) => void): void {
      this.commands.push(command);
      const stream = new FakeStream();
      this.streams.push(stream);
      callback(this.execError, stream);
    }
    end(): void {
      this.ended = true;
    }
  }

  const clients: FakeClient[] = [];
  class TrackingClient extends FakeClient {
    constructor() {
      super();
      clients.push(this);
    }
  }
  return { Client: TrackingClient, __clients: clients };
});

const { runSsh2Command, runSsh2CommandWithAuth, isAuthPhaseError } = await import("../ssh2-exec");
const ssh2 = (await import("ssh2")) as unknown as { __clients: FakeSshClient[] };

interface FakeStream {
  stderr: EventEmitter;
  emit(event: string, ...args: unknown[]): boolean;
  endedWith: string | undefined;
}

interface FakeSshClient {
  options: Record<string, unknown> | undefined;
  commands: string[];
  streams: FakeStream[];
  execError: Error | undefined;
  ended: boolean;
  emit(event: string, ...args: unknown[]): boolean;
}

const REMOTE = { host: "example.test", user: "deploy", password: "s3cret" };

/** The command text pi-version actually hands the binding (one login-shell
 *  wrap), so the assertion is about the bytes a password remote receives. */
const PROBE = `bash -ic 'cd /srv/app && pi --version'`;

const client = (): FakeSshClient => ssh2.__clients[ssh2.__clients.length - 1];

beforeEach(() => {
  ssh2.__clients.length = 0;
});

describe("runSsh2Command", () => {
  it("connects with the stored password, keyboard-interactive enabled, TOFU host key", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE });
    const c = client();
    expect(c.options).toMatchObject({
      host: "example.test",
      port: 22,
      username: "deploy",
      password: "s3cret",
      tryKeyboard: true,
      readyTimeout: 15_000,
    });
    expect((c.options!.hostVerifier as () => boolean)()).toBe(true);
    c.emit("ready");
    c.streams[0].emit("close", 0);
    await promise;
  });

  it("answers every keyboard-interactive prompt with the password", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE });
    const c = client();
    const answers: string[][] = [];
    c.emit("keyboard-interactive", "name", "instructions", "lang", [{}, {}], (a: string[]) => answers.push(a));
    expect(answers).toEqual([["s3cret", "s3cret"]]);
    c.emit("ready");
    c.streams[0].emit("close", 0);
    await promise;
  });

  it("runs the caller's command verbatim and returns its output", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE });
    const c = client();
    c.emit("ready");
    expect(c.commands).toEqual([PROBE]);
    const stream = c.streams[0];
    stream.emit("data", Buffer.from("0.85.1\n"));
    stream.stderr.emit("data", Buffer.from("npm warn\n"));
    stream.emit("close", 0);

    await expect(promise).resolves.toMatchObject({ ok: true, code: 0, stdout: "0.85.1\n", stderr: "npm warn\n" });
    expect(c.ended).toBe(true);
  });

  it("honours an explicit port", async () => {
    const promise = runSsh2Command({ remote: { ...REMOTE, port: 2222 }, command: PROBE });
    expect(client().options).toMatchObject({ port: 2222 });
    client().emit("ready");
    client().streams[0].emit("close", 0);
    await promise;
  });

  it("surfaces a non-zero exit with its stderr (pi missing on the server)", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE });
    const c = client();
    c.emit("ready");
    c.streams[0].stderr.emit("data", Buffer.from("bash: pi: command not found\n"));
    c.streams[0].emit("close", 127);

    const result = await promise;
    expect(result).toMatchObject({ ok: false, code: 127, error: "exit 127" });
    expect(result.stderr).toContain("command not found");
    expect(c.ended).toBe(true);
  });

  it("reports a channel closed by a signal without an exit code", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE });
    const c = client();
    c.emit("ready");
    c.streams[0].emit("close", undefined);
    await expect(promise).resolves.toMatchObject({ ok: false, code: null, error: "exit signal" });
  });

  it("reports an auth/connect failure instead of throwing", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE });
    const c = client();
    c.emit("error", new Error("All configured authentication methods failed"));
    await expect(promise).resolves.toMatchObject({ ok: false, code: null, error: "All configured authentication methods failed" });
    expect(c.ended).toBe(true);
  });

  it("reports an exec failure (channel refused) instead of throwing", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE });
    const c = client();
    c.execError = new Error("open failed");
    c.emit("ready");
    await expect(promise).resolves.toMatchObject({ ok: false, error: "open failed" });
  });

  it("kills the connection on timeout, keeping what was captured", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE, timeoutMs: 20 });
    const c = client();
    c.emit("ready");
    c.streams[0].emit("data", Buffer.from("partial"));
    const result = await promise;
    expect(result).toMatchObject({ ok: false, code: null, error: "timeout", stdout: "partial" });
    expect(c.ended).toBe(true);
  });

  it("feeds stdin on the channel and closes it", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: "sh -s", stdin: "#!/bin/sh\necho hi\n" });
    const c = client();
    c.emit("ready");
    expect(c.streams[0].endedWith).toBe("#!/bin/sh\necho hi\n");
    c.streams[0].emit("close", 0);
    await promise;
  });

  it("truncates runaway output", async () => {
    const promise = runSsh2Command({ remote: REMOTE, command: PROBE, maxOutputBytes: 8 });
    const c = client();
    c.emit("ready");
    c.streams[0].emit("data", Buffer.from("y".repeat(500)));
    c.streams[0].emit("close", 0);
    expect((await promise).stdout).toHaveLength(8);
  });
});

// --- 认证感知外壳（2026-11-28 候选 C 认证对齐拍）：无密码 profile 逐把尝试
// 密钥候选，认证阶段失败换下一把，连接/执行阶段失败不换。与 probe/SFTP lease
// 同一份材料（index.ts remoteAuthOptions）——probe 绿而命令红的分裂到此收敛。

/** 每个候选把连接层错误分类成「试完」与否的宏观行为，等价于 index.ts
 *  getSftpLease 的逐把循环（连接层错误不算「试完」）。 */
const KEY_ATTEMPTS = [{ agent: "/sock" }, { privateKey: Buffer.from("k1") }, { privateKey: Buffer.from("k2") }];
const KEY_REMOTE = { host: "example.test", user: "deploy" };

/** 放掉当前挂起的尝试后让循环走到下一把（settle → await 续体都要清完）。 */
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

describe("runSsh2CommandWithAuth", () => {
  it("password remote: single attempt, unchanged legacy shape (no key candidates touched)", async () => {
    const promise = runSsh2CommandWithAuth({ remote: REMOTE, command: PROBE, keyAuthAttempts: KEY_ATTEMPTS });
    expect(ssh2.__clients).toHaveLength(1);
    expect(client().options).toMatchObject({ password: "s3cret", tryKeyboard: true });
    client().emit("ready");
    client().streams[0].emit("close", 0);
    await expect(promise).resolves.toMatchObject({ ok: true, code: 0 });
  });

  it("no password: walks the key candidates until one authenticates, no password in connect options", async () => {
    const promise = runSsh2CommandWithAuth({ remote: KEY_REMOTE, command: PROBE, keyAuthAttempts: KEY_ATTEMPTS });
    // 第一把：agent 候选，认证拒绝 → 换下一把。
    expect(ssh2.__clients).toHaveLength(1);
    expect(ssh2.__clients[0].options).toMatchObject({ agent: "/sock" });
    expect(ssh2.__clients[0].options!.password).toBeUndefined();
    ssh2.__clients[0].emit("error", new Error("All configured authentication methods failed"));
    await flush();
    // 第二把：密钥候选，同样拒绝 → 再换。
    expect(ssh2.__clients).toHaveLength(2);
    expect(ssh2.__clients[1].options).toMatchObject({ privateKey: Buffer.from("k1") });
    ssh2.__clients[1].emit("error", new Error("Permission denied (publickey)"));
    await flush();
    // 第三把：通过 → 正常执行。
    expect(ssh2.__clients).toHaveLength(3);
    ssh2.__clients[2].emit("ready");
    ssh2.__clients[2].streams[0].emit("close", 0);
    await expect(promise).resolves.toMatchObject({ ok: true, code: 0 });
    expect(ssh2.__clients).toHaveLength(3); // 认证已过，不再多试。
  });

  it("transport failure on the first attempt stops immediately (unreachable host: keys are useless)", async () => {
    const promise = runSsh2CommandWithAuth({ remote: KEY_REMOTE, command: PROBE, keyAuthAttempts: KEY_ATTEMPTS });
    expect(ssh2.__clients).toHaveLength(1);
    ssh2.__clients[0].emit("error", new Error("getaddrinfo ENOTFOUND example.test"));
    await expect(promise).resolves.toMatchObject({ ok: false, code: null, error: "getaddrinfo ENOTFOUND example.test" });
    expect(ssh2.__clients).toHaveLength(1);
  });

  it("command ran but failed (exit 1): returned as-is, no re-auth", async () => {
    const promise = runSsh2CommandWithAuth({ remote: KEY_REMOTE, command: PROBE, keyAuthAttempts: KEY_ATTEMPTS });
    await flush();
    ssh2.__clients[0].emit("ready");
    ssh2.__clients[0].streams[0].emit("close", 1);
    const result = await promise;
    expect(result).toMatchObject({ ok: false, code: 1, error: "exit 1" });
    expect(ssh2.__clients).toHaveLength(1);
  });

  it("all candidates rejected: last attempt's error surfaces, one client per candidate", async () => {
    const promise = runSsh2CommandWithAuth({ remote: KEY_REMOTE, command: PROBE, keyAuthAttempts: KEY_ATTEMPTS });
    for (let i = 0; i < KEY_ATTEMPTS.length; i++) {
      await flush();
      ssh2.__clients[i].emit("error", new Error("All configured authentication methods failed"));
    }
    await flush();
    await expect(promise).resolves.toMatchObject({ ok: false, code: null, error: "All configured authentication methods failed" });
    expect(ssh2.__clients).toHaveLength(KEY_ATTEMPTS.length);
  });

  it("no key candidates: falls through to the legacy password path (empty password)", async () => {
    const promise = runSsh2CommandWithAuth({ remote: KEY_REMOTE, command: PROBE });
    expect(ssh2.__clients).toHaveLength(1);
    expect(client().options).toMatchObject({ password: "", tryKeyboard: true });
    client().emit("ready");
    client().streams[0].emit("close", 0);
    await expect(promise).resolves.toMatchObject({ ok: true, code: 0 });
  });
});

describe("isAuthPhaseError", () => {
  it("recognises auth-phase failures (ssh2 strings + agent pipe)", () => {
    expect(isAuthPhaseError("All configured authentication methods failed")).toBe(true);
    expect(isAuthPhaseError("Permission denied (publickey)")).toBe(true);
    expect(isAuthPhaseError("Invalid cygwin unix socket path")).toBe(true);
  });
  it("does not misclassify transport/exit failures", () => {
    expect(isAuthPhaseError("getaddrinfo ENOTFOUND example.test")).toBe(false);
    expect(isAuthPhaseError("timeout")).toBe(false);
    expect(isAuthPhaseError("exit 1")).toBe(false);
  });
});
