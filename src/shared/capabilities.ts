/**
 * 能力体检（Capability report）——一份报表回答「这个 target 上，agent 现在能做什么」。
 *
 * 2026-12-06 收窄：随包扩展 `pipi-capabilities.ts` 与它写出的
 * `pipi-capabilities.json`（工具/命令/运行时快照）**已退役**——用户裁定它是
 * 无人读的被动计数（同 2026-11-05 从聊天头撤掉「27 扩展」徽标的理由），清单
 * 三个事实行（pi 运行时 / 工具面 / 技能）随之删除。报表保留的每行都满足
 * 「每行一个动作，无动作则删」的标尺：
 *   - 模型配置：fail 时给「打开模型与搜索设置」（没有模型就没有回合）；
 *   - 联网搜索：未配专用渠道时给一句配置建议（免 Key 兜底仍可用）。
 * 目标机上的真实事实另有权威出口：`scripts/tools-inventory.mjs`（开发期审计）。
 *
 * 本模块只做一件事：`buildCapabilityReport` —— 把实现里读到的两份事实折成
 * 带状态、人话原因和可执行建议的行。纯函数：主进程读文件，渲染层只渲染。
 *
 * 边界（ADR 0009）：报表只说「在 / 不在」，绝不说「有新版」。
 */
import { SEARCH_PRESETS } from "./search-presets";

export type CapabilityStatus = "ok" | "warn" | "fail" | "unknown";

/** 报表上可以直接点的修复动作。其余只能给人话建议。 */
type CapabilityFix = "open-models" | "open-search";

export type CapabilityItemKind = "target" | "models" | "search";

export interface CapabilityItem {
  id: CapabilityItemKind;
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
  /** 一行事实摘要（健康时展示，不重复整张表）：`3 个模型 · 联网搜索已配置`。 */
  summary: string;
}

/** 主进程侧读到的事实；`null` = 这一项没读（不是读失败，报告会写「未检查」）。 */
export interface CapabilityFacts {
  target: { kind: string; label: string };
  models: { count: number; problem?: string } | null;
  /** `present: false` = 目标机没有 web-search.json。**这不是缺口**：pi-web-access
   *  默认就走免 Key 的 AnySearch，所以「没配专用渠道」不该在面板上报警
   *  （用户 2026-10-17：能力面板里太多没用的东西）。 */
  search: { configured: boolean; provider?: string; present?: boolean; problem?: string } | null;
  now?: number;
}

function searchLabel(provider: string | undefined): string {
  if (!provider) return "已配置";
  const preset = SEARCH_PRESETS.find((entry) => entry.provider === provider);
  return preset ? `${preset.label}（${provider}）` : provider;
}

export function buildCapabilityReport(facts: CapabilityFacts): CapabilityReport {
  const now = facts.now ?? Date.now();
  const items: CapabilityItem[] = [
    {
      id: "target",
      label: "会话目标",
      status: "ok",
      detail: `${facts.target.kind} · ${facts.target.label}`,
    },
  ];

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

  // 健康时面板只显示这一行：不把所有事实全摊开（用户 2026-10-17：太多没用的东西）。
  const summaryParts: string[] = [];
  if (facts.models && facts.models.count > 0) summaryParts.push(`${facts.models.count} 个模型`);
  if (facts.search?.configured) summaryParts.push("联网搜索已配置");
  const summary = summaryParts.length > 0 ? summaryParts.join(" · ") : "还没有可汇总的能力事实";

  return { at: now, target: facts.target, items, summary };
}

/** 一行可复制文本（用户贴给维护者，或粘贴进对话）。 */
export function capabilityLine(report: CapabilityReport): string {
  const glyph: Record<CapabilityStatus, string> = { ok: "OK", warn: "WARN", fail: "FAIL", unknown: "?" };
  return report.items
    .map((item) => `${glyph[item.status].padEnd(4)} ${item.label} — ${item.detail ?? ""}${item.hint ? `（${item.hint}）` : ""}`)
    .join("\n");
}
