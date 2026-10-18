/**
 * 能力体检（Capability report）——一份报表回答「这个 target 上，agent 现在能做什么」。
 *
 * 为什么需要它：能力事实原本散在七个地方（PiPresence、PiDrift、PackageDrift、
 * ExtensionSync、SkillSync、SearchConfig、ModelSync），各自判定、各自长成横幅；
 * 「工具清单」更是只有开发脚本 `scripts/tools-inventory.mjs` 能取。于是用户问
 * 「为什么它读不了文件 / 用不了子代理 / 搜不了网」时，没有任何一处能回答。
 *
 * 本模块只做两件事：
 *   1. `parseInventory` —— 把目标机上随包扩展写出的清单**诚实**解析成数据
 *      （坏文件不许变成空清单，见 docs/invariants.md「读不到 ≠ 不存在」）；
 *   2. `buildCapabilityReport` —— 把「清单 + 实现里读到的事实」折成若干条
 *      带状态、人话原因和可执行建议的行。纯函数：主进程读文件，渲染层只渲染。
 *
 * 边界（ADR 0009）：报表只说「在 / 不在 / 跑不起来」，绝不说「有新版」。
 */
import { SEARCH_PRESETS } from "./search-presets";

/** 随包扩展在 `<agentDir>` 写出的清单文件名。主进程按这个名字读。 */
export const CAPABILITY_INVENTORY_FILE = "pipi-capabilities.json";
/** 清单格式版本。形状变了就 +1，读到旧版本按「不认识」处理而不是硬猜。 */
export const CAPABILITY_INVENTORY_VERSION = 1;

export type CapabilityStatus = "ok" | "warn" | "fail" | "unknown";

/** 报表上可以直接点的修复动作。其余只能给人话建议。 */
export type CapabilityFix = "sync-packages" | "open-models" | "open-search";

export interface CapabilityTool {
  name: string;
  description?: string;
  /** 来源（pi 的 `sourceInfo.source`）：`builtin`、扩展文件名或 npm 包名。 */
  source: string;
}

export type CapabilityCommandSource = "extension" | "prompt" | "skill";

export interface CapabilityCommand {
  name: string;
  description?: string;
  source: CapabilityCommandSource | string;
}

/** 目标机扩展在 session_start 时写出的快照。 */
export interface CapabilityInventory {
  v: number;
  /** 写出时刻（ms）。 */
  at: number;
  cwd?: string;
  agentDir?: string;
  model?: { id: string; provider: string; contextWindow?: number } | null;
  tools: CapabilityTool[];
  /** 模型此刻真正看得到的工具名（`getActiveTools()`）。 */
  activeTools: string[];
  commands: CapabilityCommand[];
}

export interface CapabilityItem {
  id: "target" | "runtime" | "tools" | "skills" | "models" | "search";
  label: string;
  status: CapabilityStatus;
  /** 事实本身（数量、路径、版本…）。 */
  detail?: string;
  /** 为什么 + 怎么办，一句话。 */
  hint?: string;
  fix?: CapabilityFix;
}

export interface CapabilityReport {
  at: number;
  target: { kind: string; label: string };
  items: CapabilityItem[];
  inventory: CapabilityInventory | null;
  /** 一行事实摘要（健康时展示，不重复整张表）：`12 个工具 · 7 个技能 · 3 个模型`。 */
  summary: string;
}

/** 主进程侧读到的事实；`null` = 这一项没读（不是读失败，报告会写「未检查」）。 */
export interface CapabilityFacts {
  target: { kind: string; label: string };
  inventory: CapabilityInventory | null;
  /** 拿不到清单的原因（人话）；有清单时忽略。 */
  inventoryProblem?: string;
  models: { count: number; problem?: string } | null;
  /** `present: false` = 目标机没有 web-search.json。**这不是缺口**：pi-web-access
   *  默认就走免 Key 的 AnySearch，所以「没配专用渠道」不该在面板上报警
   *  （用户 2026-10-17：能力面板里太多没用的东西）。 */
  search: { configured: boolean; provider?: string; present?: boolean; problem?: string } | null;
  now?: number;
  /** 清单超过这个时长就算旧（默认 12h）。 */
  staleAfterMs?: number;
}

const MAX_ITEMS = 2000;
const MAX_DESCRIPTION = 240;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = MAX_DESCRIPTION): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function parseTools(raw: unknown): CapabilityTool[] {
  if (!Array.isArray(raw)) return [];
  const out: CapabilityTool[] = [];
  for (const entry of raw.slice(0, MAX_ITEMS)) {
    if (!isRecord(entry)) continue;
    const name = text(entry.name, 120);
    if (!name) continue;
    out.push({
      name,
      description: text(entry.description),
      source: text(entry.source, 80) ?? "unknown",
    });
  }
  return out;
}

function parseCommands(raw: unknown): CapabilityCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: CapabilityCommand[] = [];
  for (const entry of raw.slice(0, MAX_ITEMS)) {
    if (!isRecord(entry)) continue;
    const name = text(entry.name, 120);
    if (!name) continue;
    out.push({
      name,
      description: text(entry.description),
      source: text(entry.source, 40) ?? "unknown",
    });
  }
  return out;
}

/**
 * 解析目标机写出的清单。**坏文件返回 null**，绝不降级成「0 个工具」——
 * 那会把「读不出来」说成「能力缺失」，正是能力体检要消灭的那类谎。
 */
export function parseInventory(raw: unknown): CapabilityInventory | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.at !== "number" || !Number.isFinite(raw.at)) return null;
  if (!Array.isArray(raw.tools)) return null;
  const version = typeof raw.v === "number" ? raw.v : 0;
  if (version !== CAPABILITY_INVENTORY_VERSION) return null;
  const model = isRecord(raw.model) && typeof raw.model.id === "string" && typeof raw.model.provider === "string"
    ? {
        id: raw.model.id,
        provider: raw.model.provider,
        contextWindow: typeof raw.model.contextWindow === "number" ? raw.model.contextWindow : undefined,
      }
    : null;
  return {
    v: version,
    at: raw.at,
    cwd: text(raw.cwd, 400),
    agentDir: text(raw.agentDir, 400),
    model,
    tools: parseTools(raw.tools),
    activeTools: Array.isArray(raw.activeTools)
      ? raw.activeTools.filter((name): name is string => typeof name === "string").slice(0, MAX_ITEMS)
      : [],
    commands: parseCommands(raw.commands),
  };
}

/** "刚刚 / 12 分钟前 / 3 小时前 / 2 天前" —— 报表只关心量级。 */
export function formatAge(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return "刚刚";
  const minutes = Math.round(safe / 60_000);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

/** 工具来源摘要："内置 9 · pi-subagents 6 · 其他 2"。 */
export function summarizeSources(tools: CapabilityTool[]): string {
  const counts = new Map<string, number>();
  for (const tool of tools) counts.set(tool.source, (counts.get(tool.source) ?? 0) + 1);
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const parts = ordered.slice(0, 3).map(([source, count]) => `${source} ${count}`);
  if (ordered.length > 3) parts.push(`其他 ${ordered.length - 3} 类`);
  return parts.join(" · ");
}

const SUBAGENT_TOOL = /^(subagent|task|delegate)/i;
const WEB_TOOL = /(^|_)(web_?search|web_?fetch|fetch_content|brave_search|search_web|search)$/i;

/** 报表里唯一需要「按名字认识能力族」的地方：缺了就说缺了。 */
export function missingCapabilityFamilies(tools: CapabilityTool[]): string[] {
  const missing: string[] = [];
  if (!tools.some((tool) => SUBAGENT_TOOL.test(tool.name))) missing.push("委派（subagent）");
  if (!tools.some((tool) => WEB_TOOL.test(tool.name))) missing.push("联网搜索/抓取");
  return missing;
}

function searchLabel(provider: string | undefined): string {
  if (!provider) return "已配置";
  const preset = SEARCH_PRESETS.find((entry) => entry.provider === provider);
  return preset ? `${preset.label}（${provider}）` : provider;
}

export function buildCapabilityReport(facts: CapabilityFacts): CapabilityReport {
  const now = facts.now ?? Date.now();
  const staleAfterMs = facts.staleAfterMs ?? 12 * 60 * 60 * 1000;
  const inventory = facts.inventory;
  const items: CapabilityItem[] = [
    {
      id: "target",
      label: "会话目标",
      status: "ok",
      detail: `${facts.target.kind} · ${facts.target.label}`,
    },
  ];

  // --- 运行时：清单的年龄就是「这台机器上真的有 pi 在跑」的证据 ---------------
  if (!inventory) {
    items.push({
      id: "runtime",
      label: "pi 运行时",
      status: "warn",
      detail: "还没有能力清单",
      hint: facts.inventoryProblem ?? "重开该目标上的会话后会自动生成（清单由随包扩展在会话启动时写入）。",
    });
  } else {
    const age = now - inventory.at;
    const stale = age > staleAfterMs;
    items.push({
      id: "runtime",
      label: "pi 运行时",
      status: stale ? "warn" : "ok",
      detail: [
        `清单 ${formatAge(age)}`,
        inventory.model ? `模型 ${inventory.model.provider}/${inventory.model.id}` : "未选模型",
        inventory.cwd ? `工作目录 ${inventory.cwd}` : undefined,
      ].filter(Boolean).join(" · "),
      hint: stale ? "清单是上一次会话的快照；重新打开该目标上的会话可刷新。" : undefined,
    });
  }

  // --- 工具面 ---------------------------------------------------------------
  if (!inventory) {
    items.push({
      id: "tools",
      label: "工具面",
      status: "unknown",
      detail: "没有清单，无法列出模型可用的工具",
      hint: "工具来自 pi 内置 + 随包扩展 + 用户自装包，只有目标机上的 pi 知道最终答案。",
    });
  } else {
    const toolCount = inventory.tools.length;
    const active = inventory.activeTools.length;
    const missing = missingCapabilityFamilies(inventory.tools);
    const status: CapabilityStatus = toolCount === 0 ? "fail" : active === 0 ? "warn" : missing.length > 0 ? "warn" : "ok";
    items.push({
      id: "tools",
      label: "工具面",
      status,
      detail: `${toolCount} 个工具 · ${summarizeSources(inventory.tools)} · 模型可见 ${active}/${toolCount}`,
      hint: toolCount === 0
        ? "一个工具都没有：pi 扩展未加载或该会话在无工具模式下运行。"
        : active === 0
          ? "模型此刻看不到任何工具：检查扩展是否在 session_start 里裁掉了工具集。"
          : missing.length > 0
            ? `没有发现：${missing.join("、")}。缺哪一族就装/同步对应的扩展包。`
            : undefined,
      // 缺失能力族的首个可执行动作就是「把扩展包同步到这台机器」；按钮只在
      // 有 tab 的会话里真的能按（对话框自己判断），报表不假装别的动作。
      fix: missing.length > 0 && active > 0 ? "sync-packages" : undefined,
    });
  }

  // --- 技能 / 命令 ----------------------------------------------------------
  if (!inventory) {
    items.push({
      id: "skills",
      label: "技能",
      status: "unknown",
      detail: "没有清单",
    });
  } else {
    const skills = inventory.commands.filter((command) => command.source === "skill");
    items.push({
      id: "skills",
      label: "技能",
      status: skills.length > 0 ? "ok" : "warn",
      detail: skills.length > 0
        ? `${skills.length} 个：${skills.slice(0, 4).map((skill) => skill.name).join("、")}${skills.length > 4 ? "…" : ""}`
        : "没有发现技能",
      hint: skills.length > 0
        ? undefined
        : "技能来自 `<agentDir>/skills`；随包技能需要随扩展包一起同步到该目标。",
    });
  }

  // --- 模型 -----------------------------------------------------------------
  if (!facts.models) {
    items.push({ id: "models", label: "模型配置", status: "unknown", detail: "未检查" });
  } else if (facts.models.count > 0) {
    items.push({ id: "models", label: "模型配置", status: "ok", detail: `${facts.models.count} 个模型可用` });
  } else {
    items.push({
      id: "models",
      label: "模型配置",
      status: "fail",
      detail: facts.models.problem ?? "没有模型",
      hint: "没有模型就没有回合。配置一个提供商（DeepSeek / 硅基流动 / Kimi / 智谱或任意 OpenAI 兼容端点）。",
      fix: "open-models",
    });
  }

  // --- 联网搜索 -------------------------------------------------------------
  if (!facts.search) {
    items.push({ id: "search", label: "联网搜索", status: "unknown", detail: "未检查" });
  } else if (facts.search.configured) {
    items.push({ id: "search", label: "联网搜索", status: "ok", detail: searchLabel(facts.search.provider) });
  } else if (facts.search.present === false) {
    // 没有配置文件不等于没有搜索：pi-web-access 的默认就是免 Key 的 AnySearch。
    // 报成 warn 是「没用的东西」——它既不是缺口，也没有需要修的动作。
    items.push({ id: "search", label: "联网搜索", status: "ok", detail: "免 Key 兜底（未配置专用渠道）" });
  } else {
    items.push({
      id: "search",
      label: "联网搜索",
      status: "warn",
      detail: facts.search.problem ?? "配置里没有可用渠道",
      hint: "配一个搜索 Key（博查 / 智谱 / Brave 等）会更稳；免 Key 的 AnySearch 仍然可用。",
      fix: "open-search",
    });
  }

  // 健康时面板只显示这一行：不把六项事实全摊开（用户 2026-10-17：太多没用的东西）。
  const summaryParts: string[] = [];
  if (inventory) {
    summaryParts.push(`${inventory.tools.length} 个工具`);
    const skillCount = inventory.commands.filter((command) => command.source === "skill").length;
    if (skillCount > 0) summaryParts.push(`${skillCount} 个技能`);
  }
  if (facts.models && facts.models.count > 0) summaryParts.push(`${facts.models.count} 个模型`);
  if (facts.search?.configured) summaryParts.push("联网搜索已配置");
  const summary = summaryParts.length > 0 ? summaryParts.join(" · ") : "还没有可汇总的能力事实";

  return { at: now, target: facts.target, items, inventory, summary };
}

/** 一行可复制文本（用户贴给维护者，或粘贴进对话）。 */
export function capabilityLine(report: CapabilityReport): string {
  const glyph: Record<CapabilityStatus, string> = { ok: "OK", warn: "WARN", fail: "FAIL", unknown: "?" };
  return report.items
    .map((item) => `${glyph[item.status].padEnd(4)} ${item.label} — ${item.detail ?? ""}${item.hint ? `（${item.hint}）` : ""}`)
    .join("\n");
}
