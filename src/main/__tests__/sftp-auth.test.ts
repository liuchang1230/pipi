// sftp-auth 的三个契约（2026-11-13 真机故障 49 实锤）：
// 1. ssh2 privateKey 只认单值（数组形状 → "All configured authentication methods failed"）
// 2. agent 只在 SSH_AUTH_SOCK 真的设置时挂（Windows 默认 pipe 在 ssh-agent
//    服务停用时抛 "Invalid cygwin unix socket path"，遮蔽密钥尝试）
// 3. 熔断器按凭据形状冷却：无密码轮询的认证失败不把带密码的合法调用挡在门外
import { describe, expect, it } from "vitest";
import { keyAuthAttempts, shouldShortCircuit, authShapeOf, type BreakerFailure } from "../sftp-auth";

const keyA = Buffer.from("fake-key-a");
const keyB = Buffer.from("fake-key-b");

describe("keyAuthAttempts", () => {
  it("one attempt per key (single-value privateKey, ssh2 constraint)", () => {
    const attempts = keyAuthAttempts({}, [keyA, keyB]);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toEqual({ privateKey: keyA });
    expect(attempts[1]).toEqual({ privateKey: keyB });
  });

  it("never mounts the Windows default agent pipe when SSH_AUTH_SOCK is unset", () => {
    const attempts = keyAuthAttempts({}, [keyA]);
    expect(attempts.some((a) => "agent" in a)).toBe(false);
  });

  it("mounts the agent only when SSH_AUTH_SOCK is explicitly set", () => {
    const attempts = keyAuthAttempts({ SSH_AUTH_SOCK: "/tmp/agent.sock" }, [keyA]);
    expect(attempts[0]).toEqual({ agent: "/tmp/agent.sock" });
    expect(attempts[1]).toEqual({ privateKey: keyA });
  });

  it("no credentials → empty attempts (caller reports honestly, no agent guess)", () => {
    expect(keyAuthAttempts({}, [])).toEqual([]);
  });
});

describe("authShapeOf", () => {
  it("password wins over key material", () => {
    expect(authShapeOf({ password: "x", privateKey: keyA })).toBe("password");
    expect(authShapeOf({ privateKey: keyA })).toBe("key");
    expect(authShapeOf({})).toBe("key");
  });
});

describe("shouldShortCircuit (breaker cooldown by credential shape)", () => {
  const failure: BreakerFailure = { at: 1000, error: "认证失败：需要密码或密钥未授权", auth: true, shape: "key" };

  it("same shape within cooldown → short-circuit (protects the server)", () => {
    expect(shouldShortCircuit(failure, "key", 1000 + 30_000, 60_000)).toBe(true);
  });

  it("shape changed (user just typed a password) → let it through", () => {
    expect(shouldShortCircuit(failure, "password", 1000 + 1_000, 60_000)).toBe(false);
  });

  it("cooldown expired → let it through", () => {
    expect(shouldShortCircuit(failure, "key", 1000 + 61_000, 60_000)).toBe(false);
  });

  it("no failure on record → let it through", () => {
    expect(shouldShortCircuit(undefined, "key", 1000, 60_000)).toBe(false);
  });

  it("legacy entries without a shape read as key (conservative)", () => {
    const legacy: BreakerFailure = { at: 1000, error: "x", auth: true };
    expect(shouldShortCircuit(legacy, "key", 1000 + 1_000, 60_000)).toBe(true);
    expect(shouldShortCircuit(legacy, "password", 1000 + 1_000, 60_000)).toBe(false);
  });
});
