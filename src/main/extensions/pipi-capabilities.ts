/**
 * pipi 随 app 分发的扩展：能力清单（Capability inventory）。
 *
 * 只做一件事：`session_start` 时把**目标机上 pi 自己知道的**工具 / 命令 / 模型
 * 写成 `<agentDir>/pipi-capabilities.json`，让 app 的能力体检有一份权威事实。
 *
 * 为什么必须由扩展来取，而不是主进程读文件猜：工具来自三层（pi 内置 / 随包扩展 /
 * 用户自装 npm 包），RPC 协议里**没有** get_tools 命令（`rpc-mode.js` 的命令表），
 * 只有扩展 API 的 `getAllTools()` 看得见最终答案。`scripts/tools-inventory.mjs`
 * 用的正是同一条路（探针扩展），这里把它变成常驻、零副作用的一行。
 *
 * 三条纪律：
 *   1. **绝不抛**：session_start 抛异常会影响会话启动；整段 try/catch，失败就不写。
 *   2. **绝不写 stdout**：rpc 模式用 stdout 传 JSON 协议（本仓库所有分发扩展同理）。
 *   3. **原子写**：tmp → rename（同目录，跨设备不成立），失败再退回直写；两者都失败
 *      就当作「这份目标机不支持」，不重试、不报错。
 *
 * 清单是**派生数据**，不是用户资料：读不懂就整份重写，不需要账本与合并。
 */
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const CAPABILITIES_FILE = "pipi-capabilities.json";
export const INVENTORY_VERSION = 1;
/** 单份清单的上限，防止某些扩展注册成千上万个工具把文件写爆。 */
const MAX_ENTRIES = 2000;

const clip = (value: unknown, max: number): string | undefined => {
  if (typeof value !== "string") return undefined;
  const one = value.replace(/\s+/g, " ").trim();
  if (!one) return undefined;
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** pi 的真实返回形状（已对照 1.5.0 的 dist/core/extensions/types.d.ts）：
 *  `getAllTools(): ToolInfo[]`（含 `sourceInfo`），`getCommands(): SlashCommandInfo[]`。
 *  这里只读报表需要的字段，其余类型不进本仓库。 */
export interface InventoryPi {
  getAllTools(): Array<{
    name: string;
    description?: string;
    sourceInfo?: { source?: string; path?: string };
  }>;
  getActiveTools(): string[];
  getCommands?(): Array<{
    name: string;
    description?: string;
    source?: string;
    sourceInfo?: { path?: string };
  }>;
}

export interface InventoryCtx {
  cwd?: string;
  model?: { id?: string; provider?: string; contextWindow?: number } | null;
}

/** 纯函数：把 pi 的活对象折成可落盘的形状。测试直接喂假件。
 *  `agentDir` 可注入：单测必须能写临时目录，不许碰真实家目录。 */
export function collectInventory(
  pi: InventoryPi,
  ctx: InventoryCtx,
  now = Date.now(),
  agentDir = getAgentDir(),
): Record<string, unknown> {
  const tools = pi.getAllTools().slice(0, MAX_ENTRIES).flatMap((tool) => {
    const name = clip(tool?.name, 120);
    if (!name) return [];
    return [{
      name,
      description: clip(tool.description, 240),
      source: clip(tool.sourceInfo?.source, 80) ?? "unknown",
    }];
  });
  const activeTools = pi.getActiveTools()
    .filter((name): name is string => typeof name === "string")
    .slice(0, MAX_ENTRIES);
  let commands: Array<{ name: string; description?: string; source: string }> = [];
  try {
    commands = (pi.getCommands?.() ?? []).slice(0, MAX_ENTRIES).flatMap((command) => {
      const name = clip(command?.name, 120);
      if (!name) return [];
      return [{ name, description: clip(command.description, 240), source: clip(command.source, 40) ?? "unknown" }];
    });
  } catch {
    // 老版本 pi 没有 getCommands：技能一栏就留空，报表会说「没有发现」而不是崩。
  }
  const model = ctx.model && typeof ctx.model.id === "string" && typeof ctx.model.provider === "string"
    ? {
        id: ctx.model.id,
        provider: ctx.model.provider,
        contextWindow: typeof ctx.model.contextWindow === "number" ? ctx.model.contextWindow : undefined,
      }
    : null;
  return {
    v: INVENTORY_VERSION,
    at: now,
    cwd: clip(ctx.cwd, 400),
    agentDir: clip(agentDir, 400),
    model,
    tools,
    activeTools,
    commands,
  };
}

/** 原子写；任何一步失败都吞掉（派生数据，绝不影响会话）。 */
export function writeInventory(agentDir: string, inventory: Record<string, unknown>): boolean {
  const file = join(agentDir, CAPABILITIES_FILE);
  const body = `${JSON.stringify(inventory, null, 1)}\n`;
  try {
    mkdirSync(agentDir, { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, body, "utf8");
    renameSync(tmp, file);
    return true;
  } catch {
    try {
      writeFileSync(file, body, "utf8");
      return true;
    } catch {
      return false;
    }
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    try {
      writeInventory(getAgentDir(), collectInventory(pi as unknown as InventoryPi, ctx as InventoryCtx));
    } catch {
      // 见文件头纪律 1：能力清单是尽力而为，不是会话启动的前置条件。
    }
  });
}
