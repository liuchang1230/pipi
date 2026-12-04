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
 * 失败回执（2026-12-03）：`ctx.navigateTree` throw 时（最典型：远端没配模型，
 * 「带摘要导航」必败 —— pi："No model available for summarization"），以前只发
 * notify，树窗口同样要干等满 60/180s 兑底超时才解锁，用户看到的就是「点了摘要
 * 没反应」。现在同样发一条控制信号：
 *   setStatus("pipi-control", "tree-nav-failed:<--request 那个 id>")
 * 错误详情仍走 notify（控制信号的值只是个 token，装不下人读的长文本）。
 *
 * 提示词编码（2026-12-03）：命令行按空白拆 token，旧版 app 把自定义提示词
 * 裸拼进来（含空格/中文就把旗标序列拆散），且 `--request` 排在
 * `--instructions` 后面会被「吃掉剩余全部 token」的解析吞进提示词，回执永远
 * 对不上号。新 app（treeNavPromptMessage，src/shared/extension-ui.ts）把
 * `--request` 提到前面、提示词 percent-encoding；本桥对称解码。旧 app 配新桥
 * 也能跑（裸文本解码失败退回原文）。
 *
 * 这四个字面量是**跨机器线协议**（本文件被原样发到目标机，不能 import 仓库里的
 * 常量）：`pipi-control` / `tree-nav-cancelled` / `tree-nav-failed` 与
 * src/shared/extension-ui.ts 的 CONTROL_STATUS_KEY / CONTROL_TREE_NAV_CANCELLED /
 * CONTROL_TREE_NAV_FAILED 必须逐字一致。
 *
 * 同文件还注册 `/pipi-tree-label <entryId> [标签文本]`（2026-11-11）：会话树窗口的
 * 「打标签」。`pi --mode rpc` 没有设标签的命令，扩展的 `pi.setLabel` 是唯一的路
 * （本地 SDK 标签走 sdk-worker 的原生 `set_label`）。不带文本 = 清除标签。
 *
 * 该文件由主进程启动时写入 ~/.pi/agent/extensions/（见 extension-sync.ts）。
 */
const CONTROL_STATUS_KEY = "pipi-control";
const CONTROL_TREE_NAV_CANCELLED = "tree-nav-cancelled";
const CONTROL_TREE_NAV_FAILED = "tree-nav-failed";

/**
 * 解码 treeNavPromptMessage 装进来的提示词。裸文本（旧 app 配新桥）通常不是
 * 合法百分号序列，decodeURIComponent 会 throw —— 退回原文，导航本身不受影响。
 */
function decodeArg(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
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
      // 先扫 --request（位置无关）：旧版 app 把它排在 --instructions 后面，而
      // 下面的主循环对 --instructions 是「吃掉剩余全部」——顺序解析永远轮不到
      // 它，回执就对不上号（2026-12-03「摘要不好使」的根因之一）。
      let requestId: string | undefined;
      for (let i = 1; i < tokens.length - 1; i++) {
        if (tokens[i] === "--request" && !tokens[i + 1]!.startsWith("--")) {
          requestId = tokens[i + 1];
          break;
        }
      }
      const flags = new Set<string>();
      let summarize = false;
      let customInstructions: string | undefined;
      let label: string | undefined;
      let replaceInstructions: boolean | undefined;
      for (let i = 1; i < tokens.length; i++) {
        const tok = tokens[i]!;
        if (tok === "--summarize") {
          summarize = true;
        } else if (tok === "--replace") {
          replaceInstructions = true;
        } else if (tok === "--request") {
          i += 1; // 已预扫，这里只跳过它的值
        } else if (tok === "--instructions" || tok === "--label") {
          const key = tok === "--instructions" ? "instructions" : "label";
          const rest = tokens.slice(i + 1).join(" ");
          if (rest) {
            // 新 app 的提示词是 percent-encoding（encodeURIComponent 不产空格，
            // join 后整体解码即原文）；旧 app 的裸文本解码失败退回原文。
            if (key === "instructions") customInstructions = decodeArg(rest);
            else label = decodeArg(rest);
          }
          break; // consumed the rest
        } else if (!flags.has("ignore")) {
          // tolerate stray tokens
        }
      }
      // 失败回执与取消回执同骨架：树窗口读到它就立即解锁 + 报错，不再干等
      // 60/180s 兑底超时。错误详情走 notify（人看的），信号值只带 request id。
      const failSignal = () => {
        ctx.ui.setStatus(CONTROL_STATUS_KEY, `${CONTROL_TREE_NAV_FAILED}${requestId ? `:${requestId}` : ""}`);
        ctx.ui.setStatus(CONTROL_STATUS_KEY, undefined);
      };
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
        failSignal();
      }
    },
  });
}
