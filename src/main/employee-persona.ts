/**
 * employee-persona.ts — 员工家目录供给（ADR 0033 决策 2/10）。
 *
 * 「员工 = 独立 agentDir」有一个必须解决的后果：`PI_CODING_AGENT_DIR` 是整根
 * 替换，员工 agentDir 里没有 models.json / auth.json 就**没有模型可用**。所以
 * 本模块拥有「员工家目录」的三件事（三条通道：本机文件 IO / WSL exec / 远程 exec，
 * 对应 ADR 0007 的三个 CommandRunner 绑定 + ADR 0018 的 exec 先例）：
 *
 * 1. 人设 AGENTS.md（三段式：岗位/记忆协议/权限边界）——写到员工 agentDir 根。
 * 2. 模型/凭据播种：从所在机器的**基础 agentDir** 复制 models.json + auth.json
 *    （决策 10「模型跟随全局」的落地形式）。复制发生在同一信任域内（本机
 *    userData 内部、远程同一账号的家目录内部），不新增暴露面。
 * 3. agentDir override 的推导——与派发侧（tab:create）同源：远程/WSL =
 *    `<连接 agentDir>/employees/<id>`，本机 = `<userData>/employees/<id>`。
 *
 * 纪律：argv 保持 content-free、真工作走 stdin（脚本 `set -e`、引号 heredoc、
 * cp 与 mv 分行）；内容不变不写（不搅动 mtime）；exec 调用永不抛（后台供给
 * 不挡会话开启，失败进日志）。
 */
import { existsSync, mkdirSync, copyFileSync, readFileSync, readdirSync, appendFileSync, statSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EmployeeRecord, EmployeeReportEntry } from "../shared/employees";
import { runWslCommand } from "./wsl-exec";
import { runSshCommand, type SshTarget } from "./ssh-exec";
import { runSsh2Command } from "./ssh2-exec";
import { findSavedPassword } from "./remote-history";
import { employeeAgentDir } from "./employees";
import { agentDir as hostAgentDir } from "./theme-sync";

const PERSONA_EOF = "PIPI_EMPLOYEE_PERSONA_EOF";

/** 人设 markdown：三段式（岗位 / 记忆协议 / 权限边界）——ADR 0033 决策 2。 */
export function buildEmployeePersonaMarkdown(record: EmployeeRecord): string {
  const scheduleLine = record.schedule
    ? record.schedule.kind === "daily"
      ? `定时任务：每天 ${record.schedule.at} 执行一次无人值守轮次。`
      : `定时任务：每 ${record.schedule.everyHours} 小时执行一次无人值守轮次。`
    : "定时任务：无（只在你主动找我时工作）。";
  const task = record.taskPrompt?.trim();
  return [
    `# ${record.name}`,
    "",
    "## 岗位",
    "",
    record.role.trim() || "（岗位描述待补充。）",
    "",
    scheduleLine,
    ...(task ? [`无人值守轮次的任务：${task}`] : []),
    "",
    "## 记忆协议",
    "",
    "你是一个持久的员工：会话会结束，你的记忆不会。每次任务结束或做出重要决策时，",
    "用文件工具把该长期保留的内容写进你 agentDir 的 `memory/` 目录（目录不存在就创建）：",
    "",
    "- `memory/preferences.md`：协作偏好（沟通方式、输出格式、关注点）。",
    "- `memory/facts.md`：关于工作环境与目标的重要事实（路径、服务、约定）。",
    "- `memory/routes.md`：辖区文件的路由记忆（纪律见下）。",
    "- `memory/log.md`：带日期的工作日志（一行一条：日期 + 做了什么 + 结论）。",
    "",
    "路由记忆（routes.md）的纪律：一行一条，`用途 → 精确路径（核对于 日期）`；只记与",
    "岗位相关的路由，不做全仓地图；依赖一条路由前先验证路径仍然存在；发现失效立即",
    "更新或删除——**错的路由比没有更糟**。",
    "",
    "每次会话开始，先读这些文件里存在的部分再动手。不要记一次性细节（它们属于会话历史）；",
    "用户要求你忘记某条时，直接改文件。",
    "",
    "## 权限边界",
    "",
    "你在被安排的辖区（工作目录/目标机）内工作。有人看着的对话里按对话上下文行事；",
    "**无人值守（定时触发）的轮次里：只读辖区、跑诊断、把结论写进你 agentDir 的 `reports/` 目录，",
    "不改辖区内的任何文件、不执行写操作、不外发任何东西。** 需要动手修的事，写进报告等人决定。",
    "",
    "任何「给 agent 看的说明」（AGENTS.md、NOTES.md、备忘录之类）都**不写进辖区**：",
    "你的全部记忆只住你自己的 agentDir；辖区里只留下工作本身要求的改动。",
  ].join("\n");
}

/** 远程/WSL 员工的 agentDir override（派发与落位同源；安全字符集能过
 *  `sanitizeRemoteAgentDir`：`~`、`/`、字母数字、`-`、`_`、`.`）。 */
export function employeeAgentDirOverride(record: EmployeeRecord): string {
  const base =
    record.territory.kind === "remote" && record.territory.agentDir
      ? record.territory.agentDir.replace(/\/+$/, "")
      : "~/.pi/agent";
  return `${base}/employees/${record.id}`;
}

/** 本机员工的 agentDir（与存储层同布局；存储层不依赖本模块，无循环）。 */
export function employeeLocalAgentDir(id: string): string {
  return employeeAgentDir(id);
}

/** 本机原子写一份文本（tmp → rename），内容不变则不写。 */
function writeTextAtomicIfChanged(file: string, content: string): boolean {
  if (existsSync(file)) {
    try {
      if (readFileSync(file, "utf8") === content) return false;
    } catch {
      /* 读不动就重写（写不进去会在下一步抛出） */
    }
  }
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
  return true;
}

/** 内容变了才复制（播种 models/auth：源不存在就跳过，绝不写空）。 */
function copyIfChanged(from: string, to: string): boolean {
  if (!existsSync(from)) return false;
  try {
    if (existsSync(to) && readFileSync(from).equals(readFileSync(to))) return false;
  } catch {
    /* 读不动就比较失败，重写 */
  }
  copyFileSync(from, to);
  return true;
}

/** 本机员工：人设 + 模型播种，同步完成（tab:create 的本地分支开会话前调用）。 */
export function ensureLocalEmployeeHome(record: EmployeeRecord): { personaFile: string; changed: boolean } {
  const dir = employeeLocalAgentDir(record.id);
  mkdirSync(dir, { recursive: true });
  const personaFile = join(dir, "AGENTS.md");
  const personaChanged = writeTextAtomicIfChanged(personaFile, buildEmployeePersonaMarkdown(record));
  // 播种源 = 本机基础 agentDir（宿主 pi 的数据根；测试用 PI_CODING_AGENT_DIR 注入）。
  let seedChanged = false;
  for (const name of ["models.json", "auth.json"]) {
    if (copyIfChanged(join(hostAgentDir(), name), join(dir, name))) seedChanged = true;
  }
  return { personaFile, changed: personaChanged || seedChanged };
}

/** 目标机脚本：人设落位 + 从基础 agentDir 播种模型/凭据（一条 exec 全做完）。
 *  POSIX sh；`BASE` 在 JS 侧解析好（`~/` 前缀换成 `$HOME`，其余原样内插——
 *  override 已过 sanitize 白名单）。 */
export function buildEmployeeHomeScript(baseAgentDir: string, record: EmployeeRecord): string {
  const base = baseAgentDir.startsWith("~/") ? `$HOME/${baseAgentDir.slice(2)}` : baseAgentDir;
  const eof = `${PERSONA_EOF}${Math.random().toString(36).slice(2, 8)}`;
  return [
    "set -e",
    `BASE="${base}"`,
    `DIR="$BASE/employees/${record.id}"`,
    'mkdir -p "$DIR"',
    `cat > "$DIR/AGENTS.md" <<'${eof}'`,
    buildEmployeePersonaMarkdown(record),
    eof,
    "for f in models.json auth.json; do",
    '  if [ -f "$BASE/$f" ]; then',
    '    cp "$BASE/$f" "$DIR/$f.copying"',
    '    mv "$DIR/$f.copying" "$DIR/$f"',
    "  fi",
    "done",
    'printf "ok %s\\n" "$DIR"',
    "",
  ].join("\n");
}

export interface PersonaSyncResult {
  ok: boolean;
  /** 员工 agentDir 里的 AGENTS.md 路径（失败时为空）。 */
  file?: string;
  error?: string;
}

/** WSL 员工：一条 `wsl.exe` exec 落位人设 + 播种（永不抛）。 */
export async function syncEmployeeHomeWsl(record: EmployeeRecord): Promise<PersonaSyncResult> {
  if (record.territory.kind !== "wsl") return { ok: false, error: "不是 WSL 员工" };
  const dir = employeeAgentDirOverride(record);
  const script = buildEmployeeHomeScript(dir.replace(/\/employees\/.+$/, ""), record);
  const result = await runWslCommand({
    distro: record.territory.distro,
    command: "bash -s",
    stdin: script,
    timeoutMs: 20_000,
  });
  return result.ok ? { ok: true, file: `${dir}/AGENTS.md` } : { ok: false, error: result.error ?? (result.stderr || "WSL 写入失败") };
}

/** 远程员工：有保存密码走 ssh2 库，否则走系统 ssh（BatchMode，免密机器）。
 *  密码只从用户已保存的连接历史读（ADR 0018 的过境先例），没有不猜。 */
export async function syncEmployeeHomeRemote(record: EmployeeRecord): Promise<PersonaSyncResult> {
  if (record.territory.kind !== "remote") return { ok: false, error: "不是远程员工" };
  const dir = employeeAgentDirOverride(record);
  const base = dir.replace(/\/employees\/.+$/, "");
  const script = buildEmployeeHomeScript(base, record);
  const target: SshTarget = { host: record.territory.host, user: record.territory.user, port: record.territory.port };
  const saved = findSavedPassword({ ...target, port: target.port ?? undefined, agentDir: record.territory.agentDir });
  if (saved) {
    const result = await runSsh2Command({ remote: { ...target, password: saved }, command: "sh -s", stdin: script, timeoutMs: 20_000 });
    return result.ok ? { ok: true, file: `${dir}/AGENTS.md` } : { ok: false, error: result.error ?? (result.stderr || "远程写入失败") };
  }
  const result = await runSshCommand({ remote: target, command: "sh -s", stdin: script, timeoutMs: 20_000 });
  return result.ok
    ? { ok: true, file: `${dir}/AGENTS.md` }
    : { ok: false, error: result.error ?? (result.stderr || "远程写入失败（无保存密码时需要免密登录）") };
}

/** 后台落位入口：按辖区分发，永不抛。本机同步完成；WSL/远程走 exec。 */
export function syncEmployeeHome(record: EmployeeRecord): Promise<PersonaSyncResult> {
  if (record.territory.kind === "local") {
    try {
      const { personaFile } = ensureLocalEmployeeHome(record);
      return Promise.resolve({ ok: true, file: personaFile });
    } catch (e) {
      return Promise.resolve({ ok: false, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (record.territory.kind === "wsl") return syncEmployeeHomeWsl(record);
  return syncEmployeeHomeRemote(record);
}

/** 带期限的落位：WSL/远程典型 1–3s；到点不再挡 tab（供给在后台继续，
 *  人设/播种对**下一次**会话生效）。 */
export const EMPLOYEE_HOME_SYNC_CAP_MS = 6_000;

export function syncEmployeeHomeWithCap(record: EmployeeRecord): Promise<PersonaSyncResult> {
  if (record.territory.kind === "local") return syncEmployeeHome(record);
  let timer: NodeJS.Timeout | undefined;
  const cap = new Promise<PersonaSyncResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: "员工家目录供给超时（后台继续）" }), EMPLOYEE_HOME_SYNC_CAP_MS);
  });
  return Promise.race([syncEmployeeHome(record), cap]).finally(() => clearTimeout(timer));
}

/** tab:create 的员工供给策略（策略随位移进供给模块，2026-11-28 架构评审候选 B′）：
 *  本机员工**同步**落位（pi 开会话立刻读 agentDir，必须先就位）；WSL/远程后台
 *  落位，带期限（到点不再挡开页）+ 失败告警。策略此前手抄在 index.ts 的
 *  createTabInternal 里，与 syncEmployeeHome 的辖区派发构成双重派发。永不抛。 */
export function prepareEmployeeHomeForTab(record: EmployeeRecord): void {
  try {
    if (record.territory.kind === "local") {
      ensureLocalEmployeeHome(record);
    } else {
      void syncEmployeeHomeWithCap(record).then((r) => {
        if (!r.ok) console.warn(`[employee] home sync failed (${record.name}): ${r.error ?? "unknown"}`);
      });
    }
  } catch (e) {
    console.warn(`[employee] home sync error (${record.name}):`, e instanceof Error ? e.message : e);
  }
}
// --- 报告时间线与回执（反馈闭环，2026-11-07） --------------------------------

const FEEDBACK_FILE = "feedback.md";
const REPORTS_DIR = "reports";

/** 从 feedback.md 反查每份报告的最近回执。 */
function verdictsFromFeedback(content: string | null): Map<string, EmployeeReportEntry["verdict"]> {
  const map = new Map<string, EmployeeReportEntry["verdict"]>();
  if (!content) return map;
  for (const line of content.split("\n")) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const verdict = parts[1];
    const name = parts[2]?.trim();
    if (name && (verdict === "useful" || verdict === "false-positive" || verdict === "handled")) map.set(name, verdict);
  }
  return map;
}

/** 本机员工的报告时间线（app 只读展示；员工自写）。 */
export function listLocalEmployeeReports(agentDir: string): EmployeeReportEntry[] {
  const reportsDir = join(agentDir, REPORTS_DIR);
  if (!existsSync(reportsDir)) return [];
  let feedback: string | null = null;
  try {
    const fb = join(agentDir, FEEDBACK_FILE);
    if (existsSync(fb)) feedback = readFileSync(fb, "utf8");
  } catch {
    /* 回执读不到 = 没有回执，不是失败 */
  }
  const verdicts = verdictsFromFeedback(feedback);
  const out: EmployeeReportEntry[] = [];
  for (const name of readdirSync(reportsDir)) {
    if (!name.endsWith(".md")) continue;
    try {
      const st = statSync(join(reportsDir, name));
      out.push({ name, mtime: st.mtimeMs, size: st.size, verdict: verdicts.get(name) });
    } catch {
      /* 列举中途文件被删：跳过 */
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 目标机脚本：列 reports/ + cat feedback.md，输出成 TSV（POSIX sh）。 */
export function buildEmployeeReportsScript(baseAgentDir: string, employeeId: string): string {
  const base = baseAgentDir.startsWith("~/" ) ? `$HOME/${baseAgentDir.slice(2)}` : baseAgentDir;
  return [
    "set -e",
    `DIR="${base}/employees/${employeeId}"`,
    'if [ -d "$DIR/reports" ]; then',
    '  for f in "$DIR"/reports/*.md; do',
    '    [ -e "$f" ] || continue',
    '    printf "R\t%s\t%s\n" "$(stat -c %Y "$f" 2>/dev/null || echo 0)" "$(basename "$f")"',
    "  done",
    "fi",
    'if [ -f "$DIR/feedback.md" ]; then',
    '  while IFS= read -r line; do printf "F\t%s\n" "$line"; done < "$DIR/feedback.md"',
    "fi",
    "",
  ].join("\n");
}

export interface RemoteReportsResult {
  reports: EmployeeReportEntry[];
  error?: string;
}

/** 员工报告时间线：按辖区分派（本机直接 fs；WSL/远程经 exec）。永不抛——失败返回空时间线。 */
export async function listEmployeeReports(record: EmployeeRecord): Promise<EmployeeReportEntry[]> {
  if (record.territory.kind === "local") {
    return listLocalEmployeeReports(employeeAgentDir(record.id));
  }
  return listEmployeeReportsRemote(record, employeeAgentDirOverride(record));
}

/** 远程/WSL 员工的报告时间线：一条 exec（TSV 输出），永不抛。 */
export async function listEmployeeReportsRemote(record: EmployeeRecord, agentDirOverride: string): Promise<EmployeeReportEntry[]> {
  const base = agentDirOverride.replace(/\/employees\/[^/]+$/, "");
  const script = buildEmployeeReportsScript(base, record.id);
  const run =
    record.territory.kind === "wsl"
      ? (cmd: string, stdin: string) => runWslCommand({ distro: record.territory.kind === "wsl" ? record.territory.distro : "", command: cmd, stdin, timeoutMs: 15_000 })
      : (cmd: string, stdin: string) => remoteRunner(record)(cmd, stdin);
  const result = await run("sh -s", script);
  if (!result.ok) return [];
  return parseReportsTsv(result.stdout ?? "");
}

function remoteRunner(record: EmployeeRecord): (command: string, stdin: string) => Promise<{ ok: boolean; stdout?: string; stderr?: string; error?: string }> {
  if (record.territory.kind !== "remote") throw new Error("不是远程员工");
  const target: SshTarget = { host: record.territory.host, user: record.territory.user, port: record.territory.port };
  const saved = findSavedPassword({ ...target, port: target.port ?? undefined, agentDir: record.territory.agentDir });
  if (saved) {
    return (command, stdin) => runSsh2Command({ remote: { ...target, password: saved }, command, stdin, timeoutMs: 15_000 });
  }
  return (command, stdin) => runSshCommand({ remote: target, command, stdin, timeoutMs: 15_000 });
}

/** TSV → 时间线条目（解析与传输分离，可单测）。 */
export function parseReportsTsv(stdout: string): EmployeeReportEntry[] {
  const verdicts = new Map<string, EmployeeReportEntry["verdict"]>();
  const rows = new Map<string, { mtime: number }>();
  for (const line of stdout.split("\n")) {
    const parts = line.split("\t");
    if (parts[0] === "R" && parts.length >= 3) {
      const epoch = Number(parts[1]);
      const name = parts[2]?.trim();
      if (name) rows.set(name, { mtime: Number.isFinite(epoch) ? epoch * 1000 : 0 });
    } else if (parts[0] === "F" && parts.length >= 3) {
      const verdict = parts[1];
      const name = parts[2]?.trim();
      if (name && (verdict === "useful" || verdict === "false-positive" || verdict === "handled")) verdicts.set(name, verdict);
    }
  }
  const out: EmployeeReportEntry[] = [];
  for (const [name, row] of rows) out.push({ name, mtime: row.mtime, size: 0, verdict: verdicts.get(name) });
  return out.sort((a, b) => b.mtime - a.mtime);
}

/** 回执追加：本机 appendFileSync；远程经 exec（追加一行进 feedback.md）。
 *  一行一票：`<ISO 时间>\t<结论>\t<报告名>`。 */
export async function appendEmployeeFeedback(record: EmployeeRecord, line: string): Promise<void> {
  if (record.territory.kind === "local") {
    const dir = employeeLocalAgentDir(record.id);
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, FEEDBACK_FILE), `${line}\n`, "utf8");
    return;
  }
  const override = employeeAgentDirOverride(record);
  const base = override.replace(/\/employees\/[^/]+$/, "");
  const baseShell = base.startsWith("~/") ? `$HOME/${base.slice(2)}` : base;
  // line 已在 handler 侧过滤为安全字符集（时间戳/结论/报告名）；单引号转义兜底。
  const safeLine = line.replace(/'/g, `'\''`);
  const script = [
    "set -e",
    `DIR="${baseShell}/employees/${record.id}"`,
    'mkdir -p "$DIR"',
    `printf '%s\n' '${safeLine}' >> "$DIR/${FEEDBACK_FILE}"`,
    "",
  ].join("\n");
  const run = record.territory.kind === "wsl" ? (cmd: string, stdin: string) => runWslCommand({ distro: record.territory.kind === "wsl" ? record.territory.distro : "", command: cmd, stdin, timeoutMs: 15_000 }) : (cmd: string, stdin: string) => remoteRunner(record)(cmd, stdin);
  const result = await run("sh -s", script);
  if (!result.ok) throw new Error(result.error ?? (result.stderr || "回执写入失败"));
}
