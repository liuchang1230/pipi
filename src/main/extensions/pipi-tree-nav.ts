import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * pipi 随 app 分发的扩展：会话树导航桥（RPC 后端专用）。
 *
 * 本地 SDK 聊天 tab 已改用原生 `navigate_tree` RPC 命令（sdk-worker.ts，
 * 直接调 session.navigateTree，静默导航）。但 `pi --mode rpc`（远程/WSL）
 * 没有 navigate_tree 命令，扩展命令的 ctx.navigateTree() 可用（等价 TUI
 * /tree 的导航：原地切换 leaf，可选分支摘要）。聊天界面通过
 * `/pipi-tree-nav` 调用它，实现与 /tree 一致的操作语义。
 *
 * 用法：/pipi-tree-nav <entryId> [--summarize] [--instructions <文本>]
 *        [--label <文本>] [--replace] [--request <id>]
 *
 * 取消回执（2026-10-16）：`ctx.navigateTree` 返回 `{cancelled:true}` 时（用户在
 * session_before_tree 里选了「取消导航」，或 pi-rewind 的「↩ 撤销上次回退」），
 * 光发一条 notify 是不够的 —— 聊天界面的会话树窗口读不到它，只能等 60s 兜底
 * 超时才解锁（实测 59.8s；本地 SDK 那条路有 navigate_tree 响应帧，308ms）。所以
 * 这里额外发一条**控制信号**：
 *   setStatus("pipi-control", "tree-nav-cancelled:<--request 那个 id>")
 * 主进程把那个 key 消化成控制帧（tab:control，见 src/main/extension-ui.ts），
 * 它永远不进扩展界面面、不会被画成状态芯片。回传 request id 是必要的：用户
 * 「改主意」时（提问还停在栏里就换目标）两次导航会重叠，一条陈旧的回执会把新的
 * 那次等待认错。
 *
 * 这三个字面量是**跨机器线协议**（本文件被原样发到目标机，不能 import 仓库里的
 * 常量）：`pipi-control` / `tree-nav-cancelled` 与 src/shared/extension-ui.ts 的
 * CONTROL_STATUS_KEY / CONTROL_TREE_NAV_CANCELLED 必须逐字一致。
 *
 * 同文件还注册 `/pipi-tree-label <entryId> [标签文本]`（2026-11-11）：会话树窗口的
 * 「打标签」。`pi --mode rpc` 没有设标签的命令，扩展的 `pi.setLabel` 是唯一的路
 * （本地 SDK 标签走 sdk-worker 的原生 `set_label`）。不带文本 = 清除标签。
 *
 * 该文件由主进程启动时写入 ~/.pi/agent/extensions/（见 extension-sync.ts）。
 */
const CONTROL_STATUS_KEY = "pipi-control";
const CONTROL_TREE_NAV_CANCELLED = "tree-nav-cancelled";
export default function (pi: ExtensionAPI) {
  pi.registerCommand("pipi-tree-label", {
    description: "Set or clear a session-tree label (pipi chat bridge)",
    handler: async (args, ctx) => {
      const trimmed = args.trim();
      const space = trimmed.search(/\s/);
      const entryId = space < 0 ? trimmed : trimmed.slice(0, space);
      const label = space < 0 ? "" : trimmed.slice(space + 1).trim();
      if (!entryId) {
        await ctx.ui.notify("用法: /pipi-tree-label <entryId> [标签]（不带标签 = 清除）", "warning");
        return;
      }
      try {
        pi.setLabel(entryId, label || undefined);
      } catch (e) {
        await ctx.ui.notify(`设置标签失败: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });
  pi.registerCommand("pipi-tree-nav", {
    description: "Navigate session tree to a point (pipi chat bridge)",
    handler: async (args, ctx) => {
      const tokens = args.trim().split(/\s+/);
      const entryId = tokens[0] ?? "";
      if (!entryId) {
        await ctx.ui.notify("用法: /pipi-tree-nav <entryId> [--summarize] [--instructions 文本] [--label 文本] [--replace] [--request id]", "warning");
        return;
      }
      const flags = new Set<string>();
      let summarize = false;
      let customInstructions: string | undefined;
      let label: string | undefined;
      let replaceInstructions: boolean | undefined;
      let requestId: string | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === "--summarize") {
          summarize = true;
        } else if (tok === "--replace") {
          replaceInstructions = true;
        } else if (tok === "--request") {
          requestId = tokens[i + 1];
          i += 1;
        } else if (tok === "--instructions" || tok === "--label") {
          const key = tok === "--instructions" ? "instructions" : "label";
          const rest = tokens.slice(i + 1).join(" ");
          if (rest) {
            if (key === "instructions") customInstructions = rest;
            else label = rest;
          }
          break; // consumed the rest
        } else if (!flags.has("ignore")) {
          // tolerate stray tokens
        }
      }
      try {
        const result = await ctx.navigateTree(entryId, {
          summarize,
          customInstructions,
          replaceInstructions,
          label,
        });
        if (result.cancelled) {
          await ctx.ui.notify("导航已取消", "info");
          // 结构化回执：聊天界面的会话树窗口据此立即解锁（notify 只是给人看的）。
          // 带回 app 给的 request id：改主意时两条导航会重叠，不能让它认错人。
          ctx.ui.setStatus(CONTROL_STATUS_KEY, `${CONTROL_TREE_NAV_CANCELLED}${requestId ? `:${requestId}` : ""}`);
          ctx.ui.setStatus(CONTROL_STATUS_KEY, undefined);
        }
      } catch (e) {
        await ctx.ui.notify(`导航失败: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
    },
  });
}
