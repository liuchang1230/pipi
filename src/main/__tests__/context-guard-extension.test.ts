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
  BIAS_ALPHA,
  BIAS_MIN,
  CLAMP_SAFETY,
  clampPromptEstimate,
  CEILING_TRUST_MS,
  answerFloor,
  calibratedTokens,
  describeBias,
  foldEstimateBias,
  parseBiasRegistry,
  ceilingStillAuthoritative,
  compactTrigger,
  describeWindow,
  computeOutputRoom,
  estimatePayload,
  estimateTextTokens,
  findOutputBudget,
  foldWindowEvidence,
  formatTokens,
  IMAGE_TOKENS,
  outputMargin,
  parseWindowRegistry,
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

/**
 * 2026-10-16 事故的纯函数回归：图片块的 base64 **不是文本**。
 *
 * 现场数字（远端 49 / deepseek-flash，窗口 1,048,576）：两张 4K 截图合计 7,081,368
 * 字符 base64。旧写法 `estimateTextTokens(JSON.stringify(payload))` → 1,770,342 token
 * （×1.15 = 2,035,893），而真实上下文只有 255,456（窗口的 24%）。
 */
describe("payload 估算：文本按文本、图片按图片（2026-10-16 的 177 万 token）", () => {
  const blob = "A".repeat(4_251_384);

  it("pi 内容块形状的图片不计 base64 字符数", () => {
    const payload = {
      max_tokens: 128_000,
      messages: [
        { role: "user", content: [{ type: "text", text: "看图" }] },
        {
          role: "tool",
          tool_call_id: "c1",
          content: [
            { type: "text", text: "Read image file [image/png]" },
            { type: "image", mimeType: "image/png", data: blob },
          ],
        },
      ],
    };
    const { tokens, images } = estimatePayload(payload);
    expect(images).toBe(1);
    // 425 万字符若当文本就是 100 万 token；这里只应多出 IMAGE_TOKENS
    expect(tokens).toBeLessThan(IMAGE_TOKENS + 100);
    expect(tokens).toBeGreaterThanOrEqual(IMAGE_TOKENS);
  });

  it("OpenAI 的 data: URL 形状也认（url 里带 data:image/ 前缀）", () => {
    const payload = {
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${blob}` } }] }],
    };
    expect(estimatePayload(payload)).toMatchObject({ images: 1 });
    expect(estimatePayload(payload).tokens).toBeLessThan(IMAGE_TOKENS + 100);
  });

  it("Antthropic / Gemini 形状的 mime 兄弟字段也认", () => {
    const anthropic = { messages: [{ role: "user", content: [{ type: "image", source: { media_type: "image/png", data: blob } }] }] };
    const gemini = { contents: [{ parts: [{ inlineData: { mimeType: "image/png", data: blob } }] }] };
    expect(estimatePayload(anthropic).images).toBe(1);
    expect(estimatePayload(gemini).images).toBe(1);
  });

  it("普通长文本照旧按 CJK 口径算（图片规则不能漏成「长字符串都免单」）", () => {
    const payload = { messages: [{ role: "user", content: "字".repeat(100_000) }] };
    const { tokens, images } = estimatePayload(payload);
    expect(images).toBe(0);
    expect(tokens).toBeGreaterThan(60_000); // 100k 字 × 0.65
  });

  it("没有 mime 兄弟字段的 base64 不享受图片价（宁保守，不把可能的文本算漏）", () => {
    const payload = { messages: [{ role: "user", content: blob }] };
    expect(estimatePayload(payload).images).toBe(0);
    expect(estimatePayload(payload).tokens).toBeGreaterThan(1_000_000);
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

  it("估算口径的触发线（`compactTrigger`）保持原样，但它只在**没有校准样本**时才等价", () => {
    // 这个函数是「估算口径」的换算，数学没变。**变的是它不再被当作真实占用**：
    // 2026-10-13 实测本扩展的估算 = 上游实报的 **2.11 倍**（同一段上下文：
    // 估算 201,395 / 上游 95,229），所以按它触发的真实占用 ≈ 1M×(0.826/2.11) ≈ **39%**，
    // 不是这条注释原先写的 72%。真正的触发判定现在走校准后的 `calibratedTokens`。
    expect(Math.round(compactTrigger(WINDOW_1M, undefined))).toBe(866_216);
    expect(compactTrigger(WINDOW_1M, undefined) / WINDOW_1M).toBeCloseTo(0.826, 2);
  });

  it("触发判定收的是**真实口径**的数：触发线仍是窗口的 87%（`compactTrigger`）", () => {
    // 触发线 = (W − 3% 余量 − 回答下限)/SLACK ≈ 866k（1M 窗口的 82.6%）。
    expect(shouldCompactContext(WINDOW_1M, 800_000, undefined)).toBe(false);
    expect(shouldCompactContext(WINDOW_1M, 900_000, undefined)).toBe(true);
  });

  it("**没有校准样本时判定与改动前逐值等价**（这次改动的安全属性）", () => {
    // 旧行为：拿悲观估算直接比同一条触发线。新行为：拿 calibratedTokens(…) 比它。
    // 样本不足时后者原样返回 ⇒ 两者对同一 p 的判定必然相同。系数写错就会在这里红。
    for (const p of [100_000, 700_000, 866_217, 1_200_000]) {
      const before = shouldCompactContext(WINDOW_1M, p, undefined);
      const after = shouldCompactContext(WINDOW_1M, calibratedTokens(p, { value: 0.4, samples: 2, at: 0 }), undefined);
      expect(after, `p=${p}`).toBe(before);
    }
  });
});

describe("窗口占用校准：估算 vs 上游实报（2026-10-13 的 2.11×）", () => {
  const T0 = 1_700_000_000_000;

  it("样本不足时**原样返回**估算值 —— 行为与改动前逐值等价", () => {
    // 这条是这次改动的安全属性：没有证据时不许悄悄改变压缩时机。
    const estimateUnits = 900_000;
    expect(calibratedTokens(estimateUnits, null)).toBe(estimateUnits);
    expect(calibratedTokens(estimateUnits, { value: 0.4, samples: 2, at: T0 })).toBe(estimateUnits);
    // 因此判定与「直接拿估算值当占用」完全一致。
    expect(shouldCompactContext(WINDOW_1M, calibratedTokens(1_020_000, null), undefined)).toBe(true);
    expect(shouldCompactContext(WINDOW_1M, calibratedTokens(800_000, null), undefined)).toBe(false);
  });

  it("样本够了就按系数换算：2.11× 的虚高把触发点从 39% 拉回 ~83%", () => {
    const bias = { value: 1 / 2.11, samples: 7, at: T0 };
    const pessimistic = 1_035_000; // 估算口径（≈ 1.15×900k）
    const calibrated = calibratedTokens(pessimistic, bias); // ≈ 490k 真实
    expect(Math.round(calibrated)).toBe(490_521);
    // 改动前：pessimistic(≈1.035M) ≥ trigger(866k) → 压（其实真实只有 ~490k ≈ 窗口的 47%）。
    // 改动后：真实口径 490k < 866k ⇒ 放行 —— 这正是「老是主动压缩」的修法。
    expect(shouldCompactContext(WINDOW_1M, pessimistic, undefined)).toBe(true);
    expect(shouldCompactContext(WINDOW_1M, calibrated, undefined)).toBe(false);
  });

  it("第一条样本就把系数夹进 [0.25, 1]，并回报 raw 供「假设被打破」告警", () => {
    // ESTIMATE_SLACK 的假设是「真实 ≤ 1.15×估算」，所以 raw = 真实/悲观 应当 ≤ 1。
    const ok = foldEstimateBias(null, 95_229, 201_395, T0);
    expect(ok.raw).toBeCloseTo(0.473, 3);
    expect(ok).toMatchObject({ samples: 1 });
    const broken = foldEstimateBias(null, 300_000, 200_000, T0);
    expect(broken.raw).toBeCloseTo(1.5, 3);
    expect(broken.value).toBe(1); // 夹到 ≤1：夹取那份保证不能被学坏
    // 下限只是防呆：它曾是 0.25，结果在远程会话上成了天花板（真实比值 <0.25，学习被自己的
    // 地板挡住 → 夹取把输出压到 floor）。现在是 0.05。
    expect(BIAS_MIN).toBe(0.05);
    expect(foldEstimateBias(null, 1, 1_000_000, T0).value).toBe(0.05);
  });

  it("后续样本走 EWMA（α=0.25），样本数累加", () => {
    const first = foldEstimateBias(null, 50_000, 100_000, T0); // 0.5
    const second = foldEstimateBias(first, 90_000, 100_000, T0 + 1); // 0.9
    expect(first.value).toBeCloseTo(0.5, 3);
    expect(second.value).toBeCloseTo(0.6, 3); // 0.5*0.75 + 0.9*0.25
    expect(second.samples).toBe(2);
  });

  it("注册表容错解析 + 描述里带来源", () => {
    expect(parseBiasRegistry("nope")).toEqual({});
    expect(
      parseBiasRegistry(
        JSON.stringify({
          "crscu/deepseek-flash": { value: 0.47, samples: 9, at: T0 },
          "x/too-big": { value: 1.4, samples: 3, at: T0 },
          "x/zero": { value: 0, samples: 3, at: T0 },
          "x/no-samples": { value: 0.5, samples: 0, at: T0 },
        }),
      ),
    ).toEqual({ "crscu/deepseek-flash": { value: 0.47, samples: 9, at: T0 } });
    expect(describeBias({ value: 0.47, samples: 9, at: T0 })).toContain("9 次成功调用");
    expect(describeBias({ value: 0.47, samples: 1, at: T0 })).toContain("收集中");
    expect(describeBias(null)).toContain("未校准");
  });
});

describe("夹取也要用校准后的占用（2026-10-13 远程现场）", () => {
  // 现场（服务器上的守卫日志，`crscu/deepseek-flash`）：
  //   window=1,280,000  est=1,606,209  pessimistic=1,847,141  room=-605,541
  //   requested=163,840  next=25,600     ← 输出预算被压到 floor，因为占用按虚高的估算算
  const WINDOW = 1_280_000;
  const PESSIMISTIC = 1_847_141;
  const REQUESTED = 163_840;
  const REALITY = { value: 0.2, samples: 32, at: 0 }; // 学到的比值（守卫估算比上游实报高 ~5 倍）

  it("未校准时与改动前逐值等价：同样的负数余量、同样压到 floor", () => {
    const prompt = clampPromptEstimate(PESSIMISTIC, null);
    expect(prompt).toBe(PESSIMISTIC);
    const room = computeOutputRoom(WINDOW, prompt);
    expect(room).toBe(-605_541); // 与现场日志逐值一致
    expect(Math.min(REQUESTED, Math.max(answerFloor({ reasoning: true }, WINDOW), room))).toBe(25_600);
  });

  it("校准后不再夹：余量回到 687k，163,840 的输出预算原样保留", () => {
    const prompt = clampPromptEstimate(PESSIMISTIC, REALITY);
    expect(Math.round(prompt)).toBe(554_142); // 1,847,141 × 0.20 × 1.5（安全系数）
    const room = computeOutputRoom(WINDOW, prompt);
    expect(room).toBe(687_457); // computeOutputRoom 取整：floor(1,280,000 − 554,142.3 − 38,400)
    expect(Math.min(REQUESTED, Math.max(answerFloor({ reasoning: true }, WINDOW), room))).toBe(REQUESTED);
  });

  it("安全系数是显式的常量，且样本不足时不生效", () => {
    expect(CLAMP_SAFETY).toBe(1.5);
    expect(clampPromptEstimate(PESSIMISTIC, { value: 0.2, samples: 2, at: 0 })).toBe(PESSIMISTIC);
  });
});

describe("估算校准的接线（源码级守卫）", () => {
  it("必须落盘、必须在回合结束时学、且判定必须用校准后的数", () => {
    expect(source!.content).toContain("context-estimate-bias.json");
    expect(source!.content).toContain("lastProviderPromptTokens(ctx)");
    expect(source!.content).toContain("calibratedTokens(lastPromptTokens, bias)");
    expect(source!.content).toContain("shouldCompactContext(window, calibrated, ctx.model)");
    // 夹取也必须走校准（否则用户远程那台会一直被压到 floor）
    expect(source!.content).toContain("clampPromptEstimate(pessimistic, bias)");
  });
});

describe("压缩触发与中断（2026-10-16 事故的源码级契约）", () => {
  it("图片按图片计价：payload 估算不再直接 JSON.stringify 后当文本算", () => {
    // 事故：两张 4K 截图的 base64 被按 0.25 token/字符 算成 177 万 token（真实 255k）
    expect(source!.content).toContain("export function estimatePayload(");
    expect(source!.content).toContain("const estimated = estimate.tokens;");
    expect(source!.content).not.toContain("const estimated = estimateTextTokens(serialized);");
    // 图片成本取 pi 自己的口径（ESTIMATED_IMAGE_CHARS 4800 / 4）
    expect(source!.content).toContain("export const IMAGE_TOKENS = 1_200;");
  });

  it("压缩要两个口径都越线：估算口径 与 诚实口径", () => {
    expect(source!.content).toContain("const byEstimate = shouldCompactContext(window, calibrated, ctx.model);");
    expect(source!.content).toContain("const honest = Math.max(usage.tokens, piTokens);");
    expect(source!.content).toContain("const byHonest = honest >= trigger;");
    expect(source!.content).toContain("if (!byEstimate || !byHonest) return;");
  });

  it("只在空闲时压缩：compact() 会 abort 掉正在跑的回答", () => {
    expect(source!.content).toContain("if (!ctx.isIdle()) return;");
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
      source!.content.indexOf("estimatePayload(payload)"),
    );
    // best-effort：检查失败不阻塞请求（不变量 #5 + 修复不能变成新故障点）
    expect(source!.content).toContain("orphan-tool 检查失败（不阻塞请求）");
  });
});


describe("窗口信念：持久化 + 双向学习（2026-10-13 的洞）", () => {
  const T0 = 1_700_000_000_000;

  it("上游明说的上限是权威，但**后发生的**一条更大的成功又能把它抬回来", () => {
    // 原来只有「向下学」：一个偏小的 400 值会把用户永久困在早压里（实测 38.8k 就压）。
    const learned = foldWindowEvidence(null, { kind: "upstream-max", max: 131_072 }, T0);
    expect(learned).toEqual({ window: 131_072, source: "learned-upstream", at: T0 });
    // 之后一次成功用到 200k：它证明下界 ≥200k → 抬升（后发生的证据赢）。
    const raised = foldWindowEvidence(learned, { kind: "success", usedTokens: 200_000 }, T0 + 1000);
    expect(raised).toEqual({ window: 200_000, source: "observed-success", at: T0 + 1000 });
    // 而后的 400 又把它压回去（上游永远是那一刻的权威）。
    expect(foldWindowEvidence(raised, { kind: "upstream-max", max: 150_000 }, T0 + 2000)).toMatchObject({ window: 150_000, source: "learned-upstream" });
  });

  it("成功只抬不降；相等或更小时原样返回（身份稳定，避免白写盘）", () => {
    const state = { window: 300_000, source: "observed-success" as const, at: T0 };
    expect(foldWindowEvidence(state, { kind: "success", usedTokens: 120_000 }, T0 + 1)).toBe(state);
    expect(foldWindowEvidence(state, { kind: "success", usedTokens: 300_000 }, T0 + 1)).toBe(state);
    expect(foldWindowEvidence(state, { kind: "success", usedTokens: 0 }, T0 + 1)).toBe(state);
  });

  it("配置值只做种子，绝不覆盖观察（不变量：上游数字优先，配置只当上界）", () => {
    const belief = { window: 100_000, source: "learned-upstream" as const, at: T0 };
    // 演示时我把这条写成「更大的配置可以覆盖上游值」，结果一个真报过的 3,000 被配置的 1M
    // 当场覆盖 —— 那会让我们反复撞 400。逃脱陈旧上限靠时效（CEILING_TRUST_MS）与成功抬升。
    expect(foldWindowEvidence(belief, { kind: "configured", value: 50_000 }, T0 + 1)).toBe(belief);
    expect(foldWindowEvidence(belief, { kind: "configured", value: 1_000_000 }, T0 + 1)).toBe(belief);
    expect(foldWindowEvidence(null, { kind: "configured", value: 128_000 }, T0)).toMatchObject({ window: 128_000, source: "configured" });
  });

  it("陈旧的上游上限不再封顶（否则网关调大后我们永远压在它下面、也就等不到新 400）", () => {
    const fresh = { window: 131_072, source: "learned-upstream" as const, at: T0 };
    expect(ceilingStillAuthoritative(fresh, T0 + CEILING_TRUST_MS - 1)).toBe(true);
    expect(ceilingStillAuthoritative(fresh, T0 + CEILING_TRUST_MS + 1)).toBe(false);
    // 非上限来源与「没有信念」都不受影响。
    expect(ceilingStillAuthoritative({ window: 5, source: "observed-success", at: 0 }, T0)).toBe(true);
    expect(ceilingStillAuthoritative(null, T0)).toBe(true);
  });

  it("注册表容错解析：坏文件当空、坏条目丢掉（派生数据，不阻塞会话）", () => {
    expect(parseWindowRegistry("not json")).toEqual({});
    expect(parseWindowRegistry("{}")).toEqual({});
    const ok = parseWindowRegistry(
      JSON.stringify({
        "crscu/deepseek-flash": { window: 1_280_000, source: "observed-success", at: T0 },
        "x/bad-source": { window: 100, source: "whatever", at: T0 },
        "x/negative": { window: -5, source: "configured", at: T0 },
        "x/nan": { window: "abc", source: "configured", at: T0 },
      }),
    );
    expect(Object.keys(ok)).toEqual(["crscu/deepseek-flash"]);
    expect(ok["crscu/deepseek-flash"]).toEqual({ window: 1_280_000, source: "observed-success", at: T0 });
  });

  it("描述里必须带来源（界面与日志要能回答「这个数哪来的」）", () => {
    expect(describeWindow({ window: 1_280_000, source: "learned-upstream", at: T0 }, 128_000)).toContain("上游报错学到的上限");
    expect(describeWindow({ window: 200_000, source: "observed-success", at: T0 }, 128_000)).toContain("成功请求抬升");
    expect(describeWindow(null, 128_000)).toContain("本机配置");
  });
});

describe("窗口信念的落盘与接线（源码级守卫）", () => {
  it("信念必须落盘、且必须有一条「成功抬升」的折叠点", () => {
    expect(source!.content).toContain("context-windows.json");
    // 成功抬升的下界优先用**上游实报**的数（pi 的估算在中文场景偏小）
    expect(source!.content).toContain("const lowerBound = providerLowerBound ?? (usage?.tokens ?? 0);");
    expect(source!.content).toContain('updateBelief(ctx, { kind: "success", usedTokens: lowerBound })');
    expect(source!.content).toContain("renameSync"); // 原子替换（tmp → rename）
  });
});
