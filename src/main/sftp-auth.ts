/**
 * sftp-auth.ts — SFTP 认证材料的构造与熔断器冷却的公平性（纯函数，可单测）。
 *
 * 两个从真机故障（2026-11-13，49）钉住的契约：
 *
 * 1. **ssh2 的 `privateKey` 只认单值**：数组形状静默导致 "All configured
 *    authentication methods failed"（实锤：单把 ed25519 PASS、[ed,rsa] 数组
 *    FAIL）。多密钥只能**逐把尝试**——`buildAuthAttempts` 产出候选列表，调用方
 *    逐个 connect。`agent` 只在 `SSH_AUTH_SOCK` 显式设置时挂：Windows 的默认
 *    named pipe 在 ssh-agent 服务停用（Stopped/Disabled 是常见默认）时让 ssh2
 *    直接抛 "Invalid cygwin unix socket path"，连密钥尝试都到不了。
 *
 * 2. **熔断器按凭据形状冷却**：一次无密码（key 形状）的认证失败不能把**带密码**
 *    的合法调用一起挡在冷却期外——否则用户输完密码、probe 成功，file:list 仍被
 *    短路，登录框反复弹（正是本次死循环的机制）。`shouldShortCircuit`：只有
 *    「相同凭据形状」的失败才在冷却期内短路；形状变了（用户刚给了密码）立即放行。
 */
import type { RemoteOpts } from "./pty";

/** 一次连接尝试的认证材料（ssh2 connect options 的子集）。 */
export interface AuthAttempt {
  password?: string;
  agent?: string;
  privateKey?: Buffer;
}

/** 凭据形状：熔断器记账与冷却判定的键（password / key）。 */
export type AuthShape = "password" | "key";

export function authShapeOf(attempt: AuthAttempt): AuthShape {
  return attempt.password ? "password" : "key";
}

/**
 * 无密码 profile 的候选认证尝试，**逐把**（ssh2 单值限制）。
 * 密码在手时只有一种候选（调用方短路，不进这里）。
 */
export function keyAuthAttempts(env: NodeJS.ProcessEnv, keys: Buffer[]): AuthAttempt[] {
  const attempts: AuthAttempt[] = [];
  // agent：只有环境真的指了 agent 才挂。Windows 默认 pipe（服务停用）会让
  // ssh2 抛连接错误并遮蔽后面的密钥尝试。
  if (env.SSH_AUTH_SOCK) attempts.push({ agent: env.SSH_AUTH_SOCK });
  for (const key of keys) attempts.push({ privateKey: key });
  return attempts;
}

/** 熔断器账本里的一条失败。 */
export interface BreakerFailure {
  at: number;
  error: string;
  auth: boolean;
  /** 这次失败用的凭据形状；缺失（旧账本条目）视为 "key"。 */
  shape?: AuthShape;
}

/** 冷却判定：只有**同形状**的失败才短路；形状变了（刚输入密码）立即放行。 */
export function shouldShortCircuit(failure: BreakerFailure | undefined, shape: AuthShape, now: number, cooldownMs: number): boolean {
  if (!failure) return false;
  if (now - failure.at >= cooldownMs) return false;
  return (failure.shape ?? "key") === shape;
}
