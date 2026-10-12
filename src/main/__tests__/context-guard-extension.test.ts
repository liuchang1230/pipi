// pipi-context-guard —— 两道防线（输出预算夹取 + 主动压缩）的数学回归 +
// 分发契约测试。
//
// 为什么值得单独一个文件：这个扩展修的两件事故（上游 400 越窗 / 溢出摘要失败
// 导致会话卡死）只在**特定字符→token 密度**下才发生（pi 假设 4 字符=1 token，
// 中文实测 1.54），本地随便聊几句复现不出来。所以把"不再越窗"的核心不变式和
// 事故当天的数字固定下来当回归；旋钮值也钉死，免得日后调参时悄悄改掉行为。
//
// 源码里所有 notify 必须 await：rpc 模式下不 await 会在会话拆除时以
// "Request already answered" 把 pi 进程带走（pipi-model-sync 踩过）。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// 纯函数本身不碰 pi 运行时，但扩展模块顶层 import 了它（真实运行时由 pi 从自己的
// 安装里解析）。这里 mock 掉，避免把 pi 的整个依赖图谱拉进 vitest。
vi.mock("@earendil-works/pi-coding-agent", () => ({
  DEFAULT_COMPACTION_SETTINGS: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 20_000 },
  estimateTokens: (message: unknown) => Math.ceil((JSON.stringify(message ?? "") ?? "").length / 4),
  convertToLlm: (messages: unknown[]) => messages,
  serializeConversation: () => "",
  getAgentDir: () => "/tmp/pi-agent",
}));

import {
  answerFloor,
  compactTrigger,
  computeOutputRoom,
  estimateTextTokens,
  findOutputBudget,
  formatTokens,
  outputMargin,
  pessimisticTokens,
  shouldCompactContext,
  splitByTokens,
  windowFromOverflowError,
} from "../extensions/pipi-context-guard";
import { SHIPPED_EXTENSIONS } from "../extension-sync";

const source = SHIPPED_EXTENSIONS.find((e) => e.fileName === "pipi-context-guard.ts");
/** 事故那台机器的模型配置（远端 models.json）：1M 窗口 + 163,840 输出预算。 */
const WINDOW_1M = 1_048_576;
const INCIDENT_REQUESTED = 163_840;
/** 事故当次上游报出的真实 prompt 占用 / pi 自己的估算。 */
const INCIDENT_REAL_PROMPT = 885_957;
const INCIDENT_PI_ESTIMATE = 499_062;

describe("pipi-context-guard shipped source", () => {
  it("ships with the app, byte-identical to the extension source", () => {
    expect(source).toBeDefined();
    expect(source!.content).toBe(
      readFileSync(join(__dirname, "..", "extensions", "pipi-context-guard.ts"), "utf8"),
    );
  });

  it("registers the command the user drives it with", () => {
    expect(source!.content).toContain('pi.registerCommand("pipi-context-guard"');
  });

  it("hooks the three points that make the fix: request, turn end, compaction", () => {
    for (const event of ["before_provider_request", "turn_end", "agent_end", "session_before_compact"]) {
      expect(source!.content).toContain(`pi.on("${event}"`);
    }
  });

  it("keeps every notify off the critical path and tolerant of void returns", () => {
    // 调用语句一律 await；唯一的非 await 形态是 helper 自己的实现。
    expect(source!.content.match(/^\s*notify\(/m)).toBeNull();
    expect((source!.content.match(/^\s*await notify\(/gm) ?? []).length).toBeGreaterThanOrEqual(6);
    // 请求路径上的通知要有超时，且三种返回形态都要吃下（void / promise / 抛异常）——
    // 两个后端都返回 undefined，`.catch` 会抛 "reading 'catch'"（2026-10-12 事故）。
    expect(source!.content).toContain("NOTIFY_TIMEOUT_MS");
    expect(source!.content).toContain("Promise.race([pending, timeout])");
    expect(source!.content).toContain('typeof (result as { then?: unknown }).then === "function"');
    // 顺序契约：夹取（budget.write）必须排在 handler 里第一个 await notify 之前 ——
    // 事故就是通知先抛、夹取整段没执行。
    const handler = source!.content.slice(source!.content.indexOf('pi.on("before_provider_request"'));
    expect(handler.indexOf("budget.write(next)")).toBeGreaterThan(-1);
    expect(handler.indexOf("budget.write(next)")).toBeLessThan(handler.indexOf("await notify("));
  });

  it("leaves a trace in every catch (invariant #5: no bare catch)", () => {
    // 每项要么进错误态、要么是显式 best-effort 并留痕（debug/notify），
    // 否则远端只剩“守卫好像没生效”这种无从查的症状。
    const lines = source!.content.split("\n");
    const sites = lines.map((line, index) => [line, index] as const).filter(([line]) => /^\s*\} catch\b/.test(line));
    expect(sites.length).toBeGreaterThanOrEqual(6);
    for (const [, index] of sites) {
      expect(lines.slice(index, index + 4).join("\n")).toMatch(/debug\(|notify\(|console\.|\/\/|\/\*/);
    }
  });

  it("has a kill switch and honours the user's own compaction setting", () => {
    expect(source!.content).toContain('process.env.PIPI_CONTEXT_GUARD === "off"');
    expect(source!.content).toContain("if (!compactionPrefs(ctx.model).enabled) return;");
    expect(source!.content).toContain('arg === "off"');
  });
});

describe("CJK-aware estimate (the root cause pi's chars/4 misses)", () => {
  it("charges Chinese text ~2.4x what pi's 4-chars-per-token assumption charges", () => {
    const chinese = "上下文守卫".repeat(4_000); // 20,000 字符
    const ours = estimateTextTokens(chinese);
    const piWay = chinese.length / 4;
    expect(chinese.length).toBe(20_000);
    expect(ours).toBeCloseTo(13_000, -1); // 0.65 token/字
    expect(ours / piWay).toBeGreaterThan(2.4);
  });

  it("keeps pi's calibration for latin/code text", () => {
    const ascii = "const x = 1;\n".repeat(1_000);
    expect(estimateTextTokens(ascii)).toBeCloseTo(ascii.length / 4, -1);
  });

  it("applies the pessimistic slack on top of the estimate", () => {
    expect(pessimisticTokens(1_000)).toBeCloseTo(1_150, 5);
    expect(outputMargin(WINDOW_1M)).toBe(31_457); // 3% of the window, above the 8,192 floor
    expect(outputMargin(131_072)).toBe(8_192); // small window → the absolute floor wins
  });
});

describe("output budget clamp (the 'no more 400' guarantee)", () => {
  // pi 自己的夹取用的是同一个乐观估算：est 越低 → 分给输出的越多，k>1 时必然越窗。
  it("reproduces the incident: pi's own clamp lets a 1M window overflow by 1,221", () => {
    const piRoom = WINDOW_1M - INCIDENT_PI_ESTIMATE - 4_096; // pi's CONTEXT_SAFETY_TOKENS
    expect(piRoom).toBeGreaterThan(INCIDENT_REQUESTED); // pi 没夹，配置的 163,840 原样发出
    expect(INCIDENT_REAL_PROMPT + INCIDENT_REQUESTED - WINDOW_1M).toBe(1_221); // 上游就是这么算的
  });

  it("at the incident's size the room is already negative: the floor is all that is left", () => {
    // 1.15 × 885,957 已经越过整个窗口 —— 这正是事故发生时的处境（pi 以为只用了 47%，
    // 真实已到 84%）。此时没有任何"输出空间"可谈，能做的就是把输出降到下限，
    // 让请求先活下来，并立刻触发主动压缩（下一个用例）。
    const pessimistic = pessimisticTokens(INCIDENT_REAL_PROMPT);
    const room = computeOutputRoom(WINDOW_1M, pessimistic);
    const floor = answerFloor(undefined, WINDOW_1M);
    expect(room).toBe(-1_732);
    expect(Math.min(INCIDENT_REQUESTED, Math.max(floor, room))).toBe(floor); // 20,971
    expect(INCIDENT_REAL_PROMPT + floor).toBe(906_928); // ≤ 1,048,576：请求不再被拒
  });

  it("clamps a merely tight request down to the room instead of the floor", () => {
    // 占用 600k（真实）：还有空间，输出预算按余量给（60,092），不人为压到下限。
    const pessimistic = pessimisticTokens(600_000);
    const room = computeOutputRoom(WINDOW_1M, pessimistic);
    expect(room).toBe(327_119);
    expect(Math.min(INCIDENT_REQUESTED, Math.max(answerFloor(undefined, WINDOW_1M), room))).toBe(163_840);
  });

  it("holds the invariant across the whole window range: prompt + max_tokens <= window - margin", () => {
    // 数学保证（见 computeOutputRoom 注释）：只要真实占用 ≤ 1.15×估算，
    // 悲观估算 + 余量 = 发出的 max_tokens ⇒ 真实 prompt + max_tokens ≤ window − margin。
    for (const window of [32_768, 131_072, 200_000, 393_216, WINDOW_1M]) {
      const margin = outputMargin(window);
      const floor = answerFloor({ reasoning: true }, window);
      for (let fraction = 0; fraction <= 1; fraction += 0.05) {
        const estimate = Math.floor(((window - margin) * fraction) / 1.15);
        const pessimistic = pessimisticTokens(estimate);
        const room = computeOutputRoom(window, pessimistic);
        const next = Math.min(1_000_000, Math.max(floor, room));
        if (next === room) {
          // 未被下限托住才成立（被托住是"该压缩了"的信号，见下一个用例）
          expect(pessimistic + next).toBeLessThanOrEqual(window - margin);
        }
        expect(next).toBeLessThanOrEqual(window);
      }
    }
  });

  it("never inflates a caller's explicit small budget", () => {
    // 本条是回归：早先版本用 max(floor, min(requested, room))，把扩展自己摘要调用的
    // 8,192 抬到了下限，白烧预算。顺序必须是 min(requested, max(floor, room))。
    expect(source!.content).toContain("Math.min(requested, Math.max(floor, room))");
  });
});

describe("output budget field discovery (every API shape)", () => {
  it("finds the budget in all four wire shapes pi can produce", () => {
    expect(findOutputBudget({ max_tokens: 8 })?.label).toBe("max_tokens");
    expect(findOutputBudget({ max_completion_tokens: 8 })?.label).toBe("max_completion_tokens");
    expect(findOutputBudget({ max_output_tokens: 8 })?.label).toBe("max_output_tokens");
    expect(findOutputBudget({ generationConfig: { maxOutputTokens: 8 } })?.label).toBe(
      "generationConfig.maxOutputTokens",
    );
    expect(findOutputBudget({ messages: [] })).toBeUndefined();
  });

  it("writes through to the nested Gemini shape", () => {
    const body: Record<string, unknown> = { generationConfig: { maxOutputTokens: 8 } };
    const budget = findOutputBudget(body)!;
    expect(budget.read()).toBe(8);
    budget.write(3);
    expect((body.generationConfig as { maxOutputTokens: number }).maxOutputTokens).toBe(3);
  });
});

describe("learning the real window from the upstream rejection", () => {
  it("reads the observed gateway wording (crscu / OpenAI-compatible)", () => {
    const message =
      '400: {"message":"This model\'s maximum context length is 1048576 tokens. However, you requested 1121829 tokens (728613 in the messages, 393216 in the completion). (request_id: 58b415ad-d5fa-4e59-920f-47090031df7d)","type":"invalid_request_error"}';
    expect(windowFromOverflowError(message)).toBe(1_048_576);
  });

  it("reads the Anthropic wording, comma-grouped numbers included", () => {
    expect(windowFromOverflowError("prompt is too long: 213456 tokens > 200,000 maximum")).toBe(200_000);
  });

  it("stays silent on unrelated errors and on implausible numbers", () => {
    expect(windowFromOverflowError("terminated")).toBeNull();
    expect(windowFromOverflowError("rate limit exceeded")).toBeNull();
    expect(windowFromOverflowError("maximum context length is 512 tokens")).toBeNull();
  });

  it("reproduces the 2026-10-12 arithmetic: the mislabelled window is what let 393,216 through", () => {
    // models.json said 1,310,720 for a gateway that enforces 1,048,576.
    const wrongWindow = 1_310_720;
    const realWindow = 1_048_576;
    const realPrompt = 728_613;
    const est = realPrompt; // CJK-heavy payload: the guard's estimate is close to the truth
    const pessimistic = pessimisticTokens(est);
    const roomWrong = computeOutputRoom(wrongWindow, pessimistic);
    const roomReal = computeOutputRoom(realWindow, pessimistic);
    expect(Math.min(393_216, Math.max(answerFloor({ reasoning: true }, wrongWindow), roomWrong))).toBe(393_216);
    expect(roomReal).toBeLessThan(393_216);
    // With the learned window the request fits: real prompt + clamped budget ≤ window.
    const clamped = Math.min(393_216, Math.max(answerFloor({ reasoning: true }, realWindow), roomReal));
    expect(realPrompt + clamped).toBeLessThanOrEqual(realWindow);
  });
});

describe("answer floor and compaction trigger (the quality knob)", () => {
  it("keeps a usable answer budget at every window we ship", () => {
    expect(answerFloor(undefined, WINDOW_1M)).toBe(20_971); // 2% of window
    expect(answerFloor({ reasoning: true }, WINDOW_1M)).toBe(20_971);
    expect(answerFloor(undefined, 393_216)).toBe(8_192); // floor 撑住小窗口
    expect(answerFloor({ reasoning: true }, 131_072)).toBe(16_384); // 推理模型要更多
    expect(answerFloor({ reasoning: true }, 8_000_000)).toBe(32_768); // 上限封顶
  });

  it("compacts late: the 1M trigger sits at 83% of the pessimistic scale", () => {
    // 悲观口径（= 1.15 × 本扩展估算）。本扩展的估算是**校准过的**（中文 1.54 字符/token
    // = 0.65 token/字），所以 ÷1.15 之后约等于真实占用比例：1M 窗口 ≈ 72% 真实占用时压缩。
    // 压得更早是因为要留 15% 估算误差 + 3% 余量；那之后“真实 95% 才压”在数学上做不到了。
    expect(Math.round(compactTrigger(WINDOW_1M, undefined))).toBe(866_216);
    expect(compactTrigger(WINDOW_1M, undefined) / WINDOW_1M).toBeCloseTo(0.826, 2);
    expect(compactTrigger(WINDOW_1M, undefined) / 1.15 / WINDOW_1M).toBeCloseTo(0.718, 2);
  });

  it("fires at the incident's context size, and stays quiet well below it", () => {
    expect(shouldCompactContext(WINDOW_1M, pessimisticTokens(900_000), undefined)).toBe(true);
    expect(shouldCompactContext(WINDOW_1M, pessimisticTokens(700_000), undefined)).toBe(false);
  });
});

describe("summary input chunking", () => {
  it("splits a full 1M-token conversation into even chunks under the per-call budget", () => {
    const text = "会话内容。".repeat(150_000); // 750,000 字符中文 ≈ 487,500 tokens
    const chunks = splitByTokens(text, 60_000);
    expect(chunks.length).toBe(9);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) expect(estimateTextTokens(chunk)).toBeLessThanOrEqual(60_000);
  });

  it("caps the number of LLM calls even for absurd inputs", () => {
    const huge = "字".repeat(3_000_000); // ≈1.95M tokens
    expect(splitByTokens(huge, 60_000).length).toBe(12);
  });

  it("returns a single chunk for a small conversation, and nothing for empty input", () => {
    expect(splitByTokens("hello", 60_000)).toEqual(["hello"]);
    expect(splitByTokens("", 60_000)).toEqual([]);
  });
});

describe("token formatting", () => {
  it("stays short enough for one status line", () => {
    expect(formatTokens(1_048_576)).toBe("1.05M");
    expect(formatTokens(20_971)).toBe("21k");
    expect(formatTokens(500)).toBe("500");
  });
});

describe("orphan tool stripping (context_edit left the toolResult behind)", () => {
  // 真实事故（2026-10-10，激光测量火车长度项目）：/tree 删掉带 toolCall 的 assistant
  // → 它的 toolResult 留在窗口 → DeepSeek 400。fixture 是现场 payload 的最小切片。
  const fixture = JSON.parse(readFileSync(join(__dirname, "fixtures", "orphan-tool-payload.json"), "utf8")) as {
    messages: Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>;
  };

  it("the fixture itself is the broken shape (guards against fixture rot)", () => {
    // 消息 3 的 tool 没有任何 assistant 承诺过 → DeepSeek 拒收的形状
    const ids = new Set(fixture.messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []));
    expect(fixture.messages.some((m) => m.role === "tool" && m.tool_call_id && !ids.has(m.tool_call_id))).toBe(true);
  });

  it("strips only the orphan, keeps the answered pair next to its assistant", () => {
    expect(source!.content).toContain("function stripOrphanToolMessages");
    // 契约（源码级，函数在扩展闭包里，行为断言在 e2e/冒烟里做）：
    // 1) 以 tool_call_id 是否被任何 assistant.tool_calls 承诺为准；
    // 2) 只删无主的，合法对（assistant→tool）不动；
    // 3) 剔除发生在估算之前（payload 变小了，估算要对真正发送的内容做）。
    expect(source!.content).toContain("!promised.has(callId)");
    expect(source!.content.indexOf("stripOrphanToolMessages(body)")).toBeLessThan(
      source!.content.indexOf("estimateTextTokens(serialized)"),
    );
    // best-effort：检查失败不阻塞请求（不变量 #5 + 修复不能变成新故障点）
    expect(source!.content).toContain("orphan-tool 检查失败（不阻塞请求）");
  });
});
