/**
 * employees.ts — 员工实体的 wire 类型与校验（GLOSSARY「员工」；ADR 0033）。
 *
 * 住在 shared 是有意的：main（存储）与 renderer（创建/编辑表单）用同一套
 * 校验，避免「表单放行的形状存储拒绝」这种缝；AppApi 的 employee 段从这里
 * 拿类型（ADR 0027：类型住 shared，两个 tsconfig 都编译它）。
 */

/** 辖区：创建时绑定的唯一工作目标（形状与 ProjectEntry 的三种 target 对齐）。 */
export type EmployeeTerritory =
  | { kind: "local"; cwd: string }
  | { kind: "wsl"; distro: string; cwd: string }
  | { kind: "remote"; host: string; user: string; port: number; path: string; agentDir?: string };

/** 定时：MVP 只有每日与间隔两档（被动+定时；事件触发明确不做，ADR 0033 决策 6）。 */
export type EmployeeSchedule =
  | { kind: "daily"; at: string }
  | { kind: "interval"; everyHours: number };

export interface EmployeeRecord {
  id: string;
  name: string;
  /** 岗位描述（人设 AGENTS.md「岗位」段的来源，模板层负责生成文件）。 */
  role: string;
  territory: EmployeeTerritory;
  schedule?: EmployeeSchedule;
  /** 定时任务要交给员工的一句话任务（模板默认，用户可改）。 */
  taskPrompt?: string;
  createdAt: number;
  updatedAt: number;
  /** 上次定时执行；启动补跑（错过一次补跑一次，不按次数追平）的判据。
   *  失败也记账（lastRunAt 推进）——否则失败轮次会每个 tick 重新触发（风暴）。 */
  lastRunAt?: number;
  /** 上次定时轮次的结局（反馈闭环：员工行状态面 + 连败升级）。`unverified` =
   *  agent 收尾了但验收门没过（没有执行过任何 bash 类工具）——不进连败、不计
   *  失败，但也不算成功（下次到点照跑，状态面亮「未验收」）。 */
  lastRunStatus?: "ok" | "failed" | "unverified";
  lastRunError?: string;
  consecutiveFailures?: number;
}

export type NewEmployee = Pick<EmployeeRecord, "name" | "role" | "territory"> & {
  schedule?: EmployeeSchedule;
  taskPrompt?: string;
};

/** updateEmployee 的补丁；`null` 清除该字段（undefined = 不动）。 */
export interface EmployeePatch {
  name?: string;
  role?: string;
  schedule?: EmployeeSchedule | null;
  taskPrompt?: string | null;
}

export interface EmployeeListItem extends EmployeeRecord {
  /** 本机员工的 agentDir（远程员工在目标机 agentDir 下派生，此处不解析）。 */
  agentDir?: string;
}

const DAILY_AT = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validateEmployeeTerritory(raw: unknown): EmployeeTerritory | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  if (t.kind === "local" && typeof t.cwd === "string" && t.cwd.length > 0) {
    return { kind: "local", cwd: t.cwd };
  }
  if (t.kind === "wsl" && typeof t.distro === "string" && t.distro.length > 0 && typeof t.cwd === "string" && t.cwd.length > 0) {
    return { kind: "wsl", distro: t.distro, cwd: t.cwd };
  }
  if (t.kind === "remote" && typeof t.host === "string" && t.host.length > 0 && typeof t.user === "string" && typeof t.path === "string" && t.path.length > 0) {
    return {
      kind: "remote",
      host: t.host,
      user: t.user,
      port: typeof t.port === "number" ? t.port : 22,
      path: t.path,
      agentDir: typeof t.agentDir === "string" ? t.agentDir : undefined,
    };
  }
  return null;
}

export function validateEmployeeSchedule(raw: unknown): EmployeeSchedule | null {
  if (typeof raw !== "object" || raw === null) return null;
  const s = raw as Record<string, unknown>;
  if (s.kind === "daily" && typeof s.at === "string" && DAILY_AT.test(s.at)) return { kind: "daily", at: s.at };
  if (s.kind === "interval" && typeof s.everyHours === "number" && Number.isFinite(s.everyHours) && s.everyHours >= 1 && s.everyHours <= 168) {
    return { kind: "interval", everyHours: s.everyHours };
  }
  return null;
}

/** 辖区的一句话呈现（UI 列表与详情共用，避免三处各拼一遍）。 */
export function employeeTerritoryLabel(t: EmployeeTerritory): string {
  if (t.kind === "local") return t.cwd;
  if (t.kind === "wsl") return `WSL ${t.distro} · ${t.cwd}`;
  return `${t.user}@${t.host}:${t.path}`;
}

/** 用户对一份员工报告的回执（反馈闭环：用户输入，app 代写进员工 agentDir 的 feedback.md）。 */
export type EmployeeFeedbackVerdict = "useful" | "false-positive" | "handled";

export const EMPLOYEE_FEEDBACK_LABELS: Record<EmployeeFeedbackVerdict, string> = {
  useful: "有用",
  "false-positive": "误报",
  handled: "已处理",
};

/** 一份无人值守报告的时间线条目（verdict = 已有回执的最近一次结论）。 */
export interface EmployeeReportEntry {
  name: string;
  mtime: number;
  size: number;
  verdict?: EmployeeFeedbackVerdict;
}

/** 调度器推给渲染层的失败升级载荷（连续 ≥2 次失败时）。 */
export interface EmployeeRunFailurePayload {
  employeeId: string;
  name: string;
  error: string;
  consecutiveFailures: number;
}

