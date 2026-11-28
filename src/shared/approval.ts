/**
 * Approval-gate vocabulary shared by main (settings + env injection), the
 * renderer (settings UI) and the extension that actually asks.
 *
 * The extension CANNOT import this module: it is copied verbatim into
 * ~/.pi/agent/extensions/ and runs inside pi, which has no access to app code.
 * It therefore carries its own copy of the env var names, and
 * src/main/__tests__/approval-gate.test.ts asserts the two agree — so renaming
 * a constant here can never silently turn the gate off (fail-open).
 */

/** What the gate does. "destructive" is the default: only irreversible
 *  operations cost a question. "readonly" **blocks** bash/write/edit outright
 *  (no dialog, no timeout) — the mechanical enforcement of the employee's
 *  unattended turns (ADR 0033 无人值守 = 只读 + 报告；2026-11-07 从文本约束
 *  升级为机械约束)。它不是用户可选的全局默认档：APPROVAL_POLICIES 不含它，
 *  只有调度器给员工轮次注入。 */
export type ApprovalPolicy = "off" | "destructive" | "all" | "readonly";

export const APPROVAL_POLICY_ENV = "PIPI_APPROVAL_POLICY";
export const APPROVAL_TIMEOUT_ENV = "PIPI_APPROVAL_TIMEOUT_MS";

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = "destructive";
export const DEFAULT_APPROVAL_TIMEOUT_SECONDS = 120;
export const MIN_APPROVAL_TIMEOUT_SECONDS = 10;
export const MAX_APPROVAL_TIMEOUT_SECONDS = 3600;

export const APPROVAL_POLICIES: readonly ApprovalPolicy[] = ["off", "destructive", "all"];
/** 用户可选的全局档；readonly 只由调度器注入（员工轮次），不是设置项。 */
export const USER_SELECTABLE_POLICIES: readonly ApprovalPolicy[] = ["off", "destructive", "all"];

/** The app-side approval settings: stored in settings.json, sent over IPC, and
 *  projected into the environment the extension reads. */
export interface ApprovalSettings {
  policy: ApprovalPolicy;
  /** Seconds an unanswered prompt waits before it counts as a denial. */
  timeoutSeconds: number;
}

export const DEFAULT_APPROVAL_SETTINGS: ApprovalSettings = {
  policy: DEFAULT_APPROVAL_POLICY,
  timeoutSeconds: DEFAULT_APPROVAL_TIMEOUT_SECONDS,
};

export const APPROVAL_POLICY_LABELS: Record<ApprovalPolicy, string> = {
  off: "关闭（不询问）",
  destructive: "只在不可逆操作前询问",
  all: "每次执行命令/改文件前都询问",
  // 不是设置项（USER_SELECTABLE_POLICIES 不含它）；仅供调度器注入员工轮次。
  readonly: "只读（无人值守轮次）",
};

export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return value === "off" || value === "destructive" || value === "all" || value === "readonly";
}

/**
 * Coerce anything (settings file, IPC payload, env var) to a usable policy.
 *
 * `fallback` is a parameter because the same garbage means opposite things in
 * the two places it is read: a corrupt value in settings.json must mean "the
 * default", while a corrupt value in the ENVIRONMENT must mean "off" (the app
 * is not driving this process, so it must not pop dialogs at a CLI user).
 */
export function normalizeApprovalPolicy(value: unknown, fallback: ApprovalPolicy): ApprovalPolicy {
  if (typeof value !== "string") return fallback;
  const s = value.trim().toLowerCase();
  return isApprovalPolicy(s) ? s : fallback;
}

/** Clamp to [MIN, MAX] seconds; anything unusable → `fallback`. */
export function normalizeApprovalTimeoutSeconds(
  value: unknown,
  fallback = DEFAULT_APPROVAL_TIMEOUT_SECONDS,
): number {
  const n = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(MAX_APPROVAL_TIMEOUT_SECONDS, Math.max(MIN_APPROVAL_TIMEOUT_SECONDS, Math.round(n)));
  return clamped;
}
