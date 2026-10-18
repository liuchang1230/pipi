import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_COMPACTION_SETTINGS,
	convertToLlm,
	estimateTokens,
	getAgentDir,
	serializeConversation,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";

/**
 * pipi 随 app 分发的扩展：上下文守卫（治"400 maximum context length"与
 * "Context overflow recovery failed"两条链）。
 *
 * 现象（用户可见）：
 *   1) 进度条只到 ~48%，请求却被上游拒："This model's maximum context length is
 *      N tokens. However, you requested M tokens"；
 *   2) 随后恢复也失败："Summarization failed: generation hit the token cap and the
 *      summary is incomplete"，会话卡死。
 *
 * 根因都在 pi 内部，本扩展在**扩展层**绕开它们（不改 pi、不依赖 settings.json ——
 * 后者按 ADR 0009 不会同步到远端，所以策略必须落在随包分发的扩展里）：
 *   - pi 的估算器硬编码 4 字符 = 1 token；中文/markdown 实测 2.4–2.8 字符/token
 *     → 至少低估 1.4 倍；usage 缺失时整段退回估算，叠加约 1.8 倍。
 *   - 发请求前把输出预算夹成 `contextWindow − 估算prompt − 4096`，而夹取用的是同一个
 *     乐观估算：估算越低 → 输出预算分得越多 → 真实请求 = k·est + (window − est − 4096)
 *     在 k>1 时必然越窗口（实测 885,957 + 163,840 = 1,049,797 > 1,048,576，超 1,221）。
 *   - 溢出恢复的摘要输出预算是 0.8×reserveTokens（默认 13,107），写不下就被
 *     getSummarizationFailure 判成硬失败。
 *
 * 本扩展做三件事：
 *   A. before_provider_request：用 CJK 感知估算 + 悲观系数重算 max_tokens —— 夹取是
 *      **正确性**机制：只要真实占用 ≤ 1.15×估算，请求就不可能越窗口（与上下文多大无关，
 *     上下文越大分给输出的预算越小）。附带把 pi 自己那份虚高的预算压回去。
 *   B. turn_end / agent_end：留给回答的空间低于下限时主动压缩。触发线很晚（1M 窗口约
 *      真实 95%），下限是唯一质量旋钮 —— 见下方 ANSWER_FLOOR_*。**只在 ctx.isIdle()
 *      时动手**（pi 的 compact() 开头就 `await this.abort()`，回合中途压一次 = 杀掉
 *      正在跑的回答），且**估算口径与诚实口径都越过触发线**才压（见 maybeCompact）。
 *   C. session_before_compact：自己的分块摘要（被输出上限截断也接受、LLM 不可用时退回
 *      本地压缩记录），保证任何情况下都不会再出现"摘要失败/会话卡死"。
 *
 * 开关与排障：
 *   - `/pipi-context-guard`（状态：窗口、pi 估算、本扩展估算、触发线、余量）
 *   - `/pipi-context-guard off|on` 只关**主动压缩**，夹取照旧；
 *   - `PIPI_CONTEXT_GUARD=off` 等价于上面；
 *   - `PIPI_CONTEXT_GUARD_DEBUG=<path>` 追加每次请求/每次压缩决策的数字（远端排障用）；
 *   - 尊重 pi 的 `compaction.enabled=false`（用户关了自动压缩我们就不主动压缩）。
 *
 * 该文件由主进程启动时写入 ~/.pi/agent/extensions/（见 extension-sync.ts），
 * 并随连接分发到远程/WSL（与 pipi-tree-nav 同机制）。
 *
 * 两条**顺序契约**（都是 2026-10-12 事故换来的）：
 *   1. `before_provider_request` 里先改 payload（孤儿剔除 + 夹取），**通知排在最后**：
 *      通知抛异常时不能把后面的安全机制一并带走。
 *   2. `notify()` 必须吃下 void / promise / 抛异常三种形态：上游签名是
 *      `notify(...): void`，本地 SDK worker 与远端 rpc 都不返回 promise，
 *      `ctx.ui.notify(...).catch(...)` 必然抛 "reading 'catch'"。
 *
 * 第三条契约（2026-10-16 事故，远端 49 / deepseek-flash）：**图片块不能按文本计价**。
 * 那次请求里有两张 4K 截图（`read` 工具的 image 块，base64 合计 708 万字符）：
 * `JSON.stringify(payload)` 把它们按 0.25 token/字符 算，于是 est=1,977,824、
 * pessimistic=2,274,498，而**真实上下文只有 255,456（窗口的 24%）**。两个后果同时发生：
 *   1. 触发线被打穿：`calibrated = 2,274,498 × bias(0.63) = 1,443,726 ≥ 866,216` →
 *      守卫在 24% 就「主动压缩」（同一行日志里它自己算的 piTokens=255,456 就在旁边）；
 *      压完立即又压第二次（真实上下文已 40k）→ pi 回 "Nothing to compact"，
 *      用户看到红字「Compaction failed: Nothing to compact (session too small)」。
 *   2. 输出余量被打穿：`room` 长期为负 → max_tokens 被夹到地板 20,971，回答被截断。
 * 修法（两处都要在，少一处就还留着这条链）：
 *   - `estimatePayload()`：图片按 pi 自己的口径计价（`ESTIMATED_IMAGE_CHARS/4`），
 *     不按 base64 字符数 —— 见 IMAGE_TOKENS；
 *   - 触发要**双信号**：估算口径（本扩展）与诚实口径（pi 的 usage／会话投影）都越线。
 * 归因取证（远端日志 + 会话文件 + 本机 app 日志三方可对账）：
 * docs/diagnosis/2026-10-16-context-guard-image-payload.md
 *
 * 窗口校正：夹取的保证只与"配置的窗口"一样好，而 models.json 可以被人手改大
 * （2026-10-12：crscu/deepseek-flash 配了 1,310,720，上游网关只给 1,048,576）。
 * 所以从上游 400 文案里学真实窗口（`windowFromOverflowError`），与本机配置取小。
 *
 * 设计决策与取舍：docs/adr/0014-context-guard-extension.md
 * 根因取证与实测数字：docs/diagnosis/2026-10-11.md、docs/diagnosis/2026-10-12.md
 */

/* ── 模型参数 ─────────────────────────────────────────────────────────── */

/** 中文字符的 token 密度（DeepSeek/GLM 类分词器实测约 0.6–0.7 token/字）。 */
const CJK_TOKENS_PER_CHAR = 0.65;
/** 非中文字符（英文/代码）密度；pi 自己按 4 字符/token 估。 */
const OTHER_CHARS_PER_TOKEN = 4;
/**
 * 对自身估算的悲观系数：把它乘到估算上再算"还剩多少空间"。
 * 只要真实值不超过估算的 1.15 倍，请求就不会越过窗口（见 computeOutputCap 的注释）。
 */
const ESTIMATE_SLACK = 1.15;
/** 协议/工具/往返的绝对余量（窗口比例，且不小于最小值） */
const MARGIN_FRACTION = 0.03;
const MARGIN_MIN = 8_192;
/**
 * 「回答预算下限」——本扩展唯一的质量旋钮（同时是 max_tokens 夹取的下限和压缩的触发点）。
 *
 * 正确性（不再 400）**不靠它**：发出去的 max_tokens 一定 ≤ window − 1.15×估算 − margin，
 * 而真实 prompt ≤ 1.15×估算，所以真实 prompt + max_tokens ≤ window − margin ——
 * 上下文再大也成立（R 越大，C 自动越小）。所以夹取是正确性机制，触发线只是质量机制。
 *
 * 下限决定“回答被压到多小之前就压缩”：
 *   - 小 → 触发晚（贴近窗口满）、压缩少，但临近满窗口时回答短甚至被截断；
 *   - 大 → 触发早、压缩勤，回答始终宽裕。
 * 实测：下限低到 1024 时，推理模型的 thinking 会把预算吃光，返回空回答。
 */
const ANSWER_FLOOR_FRACTION = 0.02;
const ANSWER_FLOOR_PLAIN_MIN = 8_192;
const ANSWER_FLOOR_REASONING_MIN = 16_384;
const ANSWER_FLOOR_MAX = 32_768;
/**
 * 输出预算的硬下限（= 触发点）：低于它就不值得再发请求，该压缩了。
 * 推理模型把 thinking 也算进 max_tokens（openai-completions 路径没有 pi 的
 * adjustMaxTokensForThinking 加成），下限太小会让它“想完就停”：stopReason=length、
 * 正文为空——实测 cap=1024 就是这个结果。
 */
/**
 * 守卫只在"pi 自己认为有东西可压"时才动手。
 * pi 的压缩基于会话投影（它自己的 chars/4 估算）与 keepRecentTokens（默认 20,000）：
 * 投影小于该预算时，切点落在开头 → 以 "Nothing to compact (session too small)" 失败。
 * 反过来，本扩展看的是**请求体**（含系统提示、工具定义，甚至 `@file` 注入的内容），
 * 两者口径差得可能很远：实测请求体（代理计 31,875 tokens）对应的会话投影按 pi 的
 * 估算只有 ~7k < 20,000 —— 那种情况下压缩根本帮不上忙，白跑一趟还刷屏。
 */
function piConversationTokens(ctx: ExtensionContext): number {
	try {
		const projection = ctx.sessionManager.buildSessionProjection();
		let total = 0;
		for (const entry of projection.entries) {
			for (const message of entry.messages) {
				if (message.role === "system") continue; // 系统提示不计入 keep 预算
				total += estimateTokens(message);
			}
		}
		return total;
	} catch {
		return Number.POSITIVE_INFINITY; // 拿不到就别挡路，交给 pi 自己判断
	}
}

/* ── 摘要参数 ─────────────────────────────────────────────────────────── */

/** 摘要分块的 token 预算（按本扩展的估算） */
const CHUNK_TOKEN_BUDGET = 60_000;
/** 最多分几块（超出就按同样块数切得更细，避免调用次数失控） */
const MAX_CHUNKS = 12;
/**
 * 每块 / 合并步骤的输出预算。
 * 推理模型的 thinking 也占 max_tokens：实测给 1500 时它把预算全用在 thinking 上，
 * 结果一个 text 块都没有（摘要退化成本地兜底）。所以按模型类型给预算，
 * 并在"拿到空文本"时把预算翻倍再试一次。
 */
const CHUNK_MAX_TOKENS_PLAIN = 1_500;
const CHUNK_MAX_TOKENS_REASONING = 8_192;
const MERGE_MAX_TOKENS_PLAIN = 4_000;
const MERGE_MAX_TOKENS_REASONING = 16_384;
const SUMMARY_RETRY_FACTOR = 2;
/** 并发摘要调用数 */
const CHUNK_CONCURRENCY = 3;
/** 摘要长度上限（它会成为新上下文的一部分，不能无限长） */
const MAX_SUMMARY_CHARS = 40_000;
/** 同类提示的限流 */
const NOTIFY_INTERVAL_MS = 60_000;
/** 单条 notify 最多等多久（rpc 模式 UI 不应答时不能把请求路径挂死） */
const NOTIFY_TIMEOUT_MS = 2_000;
/**
 * 调试日志：设 `PIPI_CONTEXT_GUARD_DEBUG=/path/to/log` 后，每次请求与每次压缩
 * 决策都追加一行。远端会话排查用（聊天气泡里看不到这些数字）。
 */
/**
 * 决策日志的落点。**默认开**（写 `<agentDir>/context-guard.log`），因为守卫的判断
 * （窗口信念、触发线、学到的上限）原本只活在内存里：「为什么这时候压了」事后无从查 ——
 * 2026-10-13 那次「假中断」的归因只能靠服务器上的会话文件反推。
 *
 * `PIPI_CONTEXT_GUARD_DEBUG=<路径>` 覆盖落点；`=off` 关掉。
 * 量级：每个回合结束一行（约 200 字节），且写失败一律吞掉（诊断不许影响会话）。
 */
const DEBUG_LOG = resolveGuardLog();

function resolveGuardLog(): string | null {
	const explicit = process.env.PIPI_CONTEXT_GUARD_DEBUG?.trim();
	if (explicit) return explicit === "off" ? null : explicit;
	const dir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	return join(dir, "context-guard.log");
}

/**
 * `PIPI_CONTEXT_GUARD=off` 只关掉**主动压缩**（触发线）；max_tokens 夹取仍然生效。
 * 用于 A/B 验证“只靠夹取够不够”，以及想纯手动压缩的用户。
 */
const GUARD_DISABLED_BY_ENV = process.env.PIPI_CONTEXT_GUARD === "off";

function debug(line: string): void {
	if (!DEBUG_LOG) return;
	try {
		appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${line}\n`, "utf8");
	} catch {
		/* 日志绝不能影响会话 */
	}
}

/* ── 纯函数（可单测） ──────────────────────────────────────────────────── */

const CJK_RE = /[\u2E80-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/gu;

/** CJK 感知的 token 估算（比 pi 的 chars/4 保守，中文场景接近真实）。 */
export function estimateTextTokens(text: string): number {
	if (!text) return 0;
	const cjk = (text.match(CJK_RE) ?? []).length;
	const other = Math.max(0, text.length - cjk);
	return cjk * CJK_TOKENS_PER_CHAR + other / OTHER_CHARS_PER_TOKEN;
}

/**
 * 一张图片的计价（token）——**不按 base64 字符数**。
 *
 * 口径取 pi 自己的 `ESTIMATED_IMAGE_CHARS = 4800`（→ 1200 token），理由有二：
 *   1. 与 pi 的会话投影估算保持一致 —— 两套数（本扩展的请求体估算 / pi 的投影）本来
 *      就要能对账，2026-10-16 那次事故里对不上的正是图片；
 *   2. 它离真实视觉成本不远（4K 图经视觉模型缩放后约 1–2k token），而 base64 字符数
 *      离真实成本差 500 倍以上。
 *
 * 代价说清楚：如果某个网关真的把 base64 当文本计价，这里会低估 → 夹取不再保证不 400。
 * 兜底是 `clampPromptEstimate` 的校准系数与 `CLAMP_SAFETY`（上游实报一旦偏高就会把系数
 * 抬起来），以及 `updateBias` 里那条「假设被打破」的留痕。
 */
export const IMAGE_TOKENS = 1_200;

/** 短于这个长度的字符串不可能是图片数据（避免把正常文本误判成图片）。 */
const IMAGE_BLOB_MIN_CHARS = 1_024;

/**
 * 请求体的 token 估算：**文本按文本算，图片按图片算**。
 *
 * 走 `JSON.stringify` 的 replacer —— 它会以持有该值的对象为 `this` 调用，所以看得见
 * 兄弟字段里的 mime 类型；命中的图片数据被换成占位符，其余原样序列化后仍按
 * `estimateTextTokens` 计（保持文本路径与改动前逐值一致）。覆盖 pi 与各家 wire 形状：
 *   - pi 内容块：`{ type:"image", mimeType:"image/png", data:"…base64…" }`
 *   - Anthropic：`{ type:"image", source:{ media_type:"image/png", data:"…" } }`
 *   - OpenAI：`{ type:"image_url", image_url:{ url:"data:image/png;base64,…" } }`
 *   - Gemini：`{ inlineData:{ mimeType:"image/png", data:"…" } }`
 *
 * `images` 要进调试日志：事故里最先要回答的问题是「这次请求到底带图了没有」。
 * 序列化失败（循环引用等）照旧抛给调用方去 best-effort 跳过夹取。
 */
export function estimatePayload(payload: unknown): { tokens: number; images: number } {
	let images = 0;
	const serialized =
		JSON.stringify(payload, function (this: unknown, _key: string, value: unknown) {
			if (!isImageData(this, value)) return value;
			images += 1;
			return "<image>";
		}) ?? "";
	return { tokens: estimateTextTokens(serialized) + images * IMAGE_TOKENS, images };
}

/** 这个字符串是不是图片的 base64（依据是 `data:image/` 前缀或兄弟字段里的 mime 类型）。 */
function isImageData(holder: unknown, value: unknown): boolean {
	if (typeof value !== "string" || value.length < IMAGE_BLOB_MIN_CHARS) return false;
	if (/^data:image\//i.test(value)) return true;
	if (!holder || typeof holder !== "object") return false;
	const h = holder as Record<string, unknown>;
	const source = h.source as Record<string, unknown> | undefined;
	for (const mime of [h.mimeType, h.mime_type, h.media_type, source?.media_type, h.mediaType]) {
		if (typeof mime === "string" && /^image\//i.test(mime)) return true;
	}
	return false;
}

/** 悲观口径：把估算乘上 ESTIMATE_SLACK 后再当"至少占这么多"用。 */
export function pessimisticTokens(estimated: number): number {
	return estimated * ESTIMATE_SLACK;
}

export function outputMargin(window: number): number {
	return Math.max(MARGIN_MIN, Math.floor(window * MARGIN_FRACTION));
}

/**
 * 输出空间的原始余量（可为负）。
 *
 * 设 p 为悲观口径的 prompt 占用，则真实 prompt ≤ k·估算（假设 k ≤ ESTIMATE_SLACK）。
 * 因为悲观占用 = ESTIMATE_SLACK·估算 ≥ k·估算 ≥ 真实 prompt，所以只要实际发出去的
 * max_tokens ≤ 这个余量，就有
 *   真实 prompt + max_tokens ≤ 悲观占用 + (window − 悲观占用 − margin) = window − margin
 * —— 与估算准不准无关（只要 k ≤ ESTIMATE_SLACK）。这是“不再 400”的数学保证。
 */
export function computeOutputRoom(window: number, pessimisticPrompt: number): number {
	return Math.floor(window - pessimisticPrompt - outputMargin(window));
}

/** 一个 payload 里承载输出预算的字段（读/写 + 人话名字）。 */
export interface OutputBudget {
	label: string;
	read(): number;
	write(value: number): void;
}

/**
 * 找到「这次请求的输出预算字段」——**所有** API 形状，而不是只认两种。
 *
 * 历史版本只认 `max_tokens` / `max_completion_tokens`，其它形状（Responses API 的
 * `max_output_tokens`、Gemini 的 `generationConfig.maxOutputTokens`）会静默走
 * "没有可夹的字段 → 直接 return"：守卫看起来在工作，其实一次都没夹过。少一个形状
 * 就等于少一个目标上的守卫，而**静默**是这个仓库最贵的失败模式（不变量 §诊断层）。
 */
export function findOutputBudget(body: Record<string, unknown>): OutputBudget | undefined {
	for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const) {
		if (typeof body[key] === "number") {
			return {
				label: key,
				read: () => body[key] as number,
				write: (value) => {
					body[key] = value;
				},
			};
		}
	}
	const generationConfig = body.generationConfig as { maxOutputTokens?: unknown } | undefined;
	if (generationConfig && typeof generationConfig.maxOutputTokens === "number") {
		return {
			label: "generationConfig.maxOutputTokens",
			read: () => generationConfig.maxOutputTokens as number,
			write: (value) => {
				generationConfig.maxOutputTokens = value;
			},
		};
	}
	return undefined;
}

/**
 * 从上游的报错文案里读出**真实**窗口。
 *
 * 为什么需要它：夹取的数学保证是 `真实prompt + max_tokens ≤ 配置窗口 − margin`
 * ——**它只和配置的窗口一样好**。2026-10-12 的事故里 `crscu/deepseek-flash` 在
 * models.json 里写着 1,310,720（上游网关实际 1,048,576，报错原文自带这个数），
 * 于是真实占用 728,613 时夹取"理直气壮"地认为还有 433k 空间：原样放行 393,216 的输出
 * 预算 → 1,121,829 > 1,048,576 → 400。配置是人手改过的，app 不会验证，也不该假装知道；
 * 但**上游的报错就是权威数字**，学到它之后同一个会话不会再犯。
 */
const WINDOW_ERROR_PATTERNS = [
	/maximum context length is\s*([\d,]+)\s*tokens/i,
	/prompt is too long:[\s\S]{0,80}?([\d,]+)\s*maximum/i,
];

export function windowFromOverflowError(text: string): number | null {
	for (const pattern of WINDOW_ERROR_PATTERNS) {
		const match = pattern.exec(text);
		if (!match?.[1]) continue;
		const value = Number(match[1].replace(/,/g, ""));
		if (Number.isFinite(value) && value >= 1_000) return value;
	}
	return null;
}

/* ── 窗口信念：持久化 + 双向学习 ──────────────────────────────────────────
 *
 * 为什么需要它（2026-10-13 真机归因）：原来只有一个内存变量 `learnedWindow`——
 * ①**只会向下学**（上游 400 才学）、②**pi 一重启就丢**、③一个进程只学一次。
 * 后果是同一条链上会来回跳：学到偏小的值 → 触发线变低 → **压得太早**（实测那次守卫
 * 在 pi 只计 38.8k 时就压了，因为它的中文悲观估算 ≈2.5× ≈97k 越过了当时那条低触发线）；
 * 重启后又以为有 1M → 永不压。
 *
 * 现在：信念按 `provider/model` 落盘（`<agentDir>/context-windows.json`），并同时接受
 * 两个方向的证据 —— 规则是**后发生的证据赢**，但两种证词的强度不同：
 *  - `upstream-max`：上游**明说**的上限（400 文案里的数字）→ 权威，随时把它压下来；
 *  - `success`：这次请求用掉 N 个 token 而**没报错** → 只证明**下界**，所以只在它比当前
 *    信念更大时才抬升（这正是「陈旧偏小」的解药）。
 * 用户手改一个**更大**的配置值也算一条新证据（他的意图优先），否则一个旧的偏小值会把
 * 他永久困住。
 *
 * 陈旧上限的退路：若唯一的证据是**很久以前**的上游上限，而网关后来把上限调大了，我们会
 * 永远压在它下面、也就永远等不到新的 400。所以超过 `CEILING_TRUST_MS` 的上游上限不再封顶，
 * 代价是**每个模型最多一次**超限失败 —— 这正是「第一次不设窗口、聊到上限、自动记录」那个
 * 直觉的正确形态。step 3（探端点 `/v1/models`）之后这一步会变得几乎免费。
 */
export type WindowSource = "configured" | "observed-success" | "learned-upstream";

export interface WindowBelief {
	window: number;
	source: WindowSource;
	/** 这条证据发生的时间（ms）。 */
	at: number;
}

export type WindowEvidence =
	| { kind: "configured"; value: number }
	| { kind: "success"; usedTokens: number }
	| { kind: "upstream-max"; max: number };

/** 超过这个时长的上游上限不再封顶（网关可能把上限调大了，而我们在它下面永远等不到新 400）。 */
export const CEILING_TRUST_MS = 24 * 60 * 60 * 1000;

/** 一条证据折进信念。见上面的规则说明。 */
export function foldWindowEvidence(state: WindowBelief | null, ev: WindowEvidence, now: number): WindowBelief {
	switch (ev.kind) {
		case "upstream-max":
			return { window: Math.max(1, Math.floor(ev.max)), source: "learned-upstream", at: now };
		case "success": {
			const used = Math.max(0, Math.floor(ev.usedTokens));
			if (used <= 0) return state ?? { window: 0, source: "observed-success", at: now };
			if (!state || used > state.window) return { window: used, source: "observed-success", at: now };
			return state;
		}
		case "configured": {
			// **只做种子，不覆盖任何观察**：`docs/invariants.md` 写着「上游报错文案里的数字优先，
			// 配置只当上界」。演示时我把它写成「更大的配置可以覆盖上游值」，结果一个真报过的
			// 3,000 立刻被配置的 1M 覆盖 —— 那会让我们反复撞 400。逃脱陈旧上限的路径是
			// `CEILING_TRUST_MS` 的时效 + 成功请求的抬升，不是配置。
			const value = Math.max(1, Math.floor(ev.value));
			return state ?? { window: value, source: "configured", at: now };
		}
	}
}

/** 一条上游上限还值不值得信（见 CEILING_TRUST_MS）。 */
export function ceilingStillAuthoritative(belief: WindowBelief | null, now: number): boolean {
	if (!belief || belief.source !== "learned-upstream") return true;
	return now - belief.at <= CEILING_TRUST_MS;
}

/** 写给人看：`1,280,000（来源：上游报错学到的上限）`。 */
export function describeWindow(belief: WindowBelief | null, fallback: number): string {
	if (!belief) return `${fallback > 0 ? fallback.toLocaleString("en-US") : "未知"}（来源：本机配置）`;
	const label =
		belief.source === "learned-upstream" ? "上游报错学到的上限" : belief.source === "observed-success" ? "成功请求抬升的下界" : "本机配置";
	return `${belief.window.toLocaleString("en-US")}（来源：${label}）`;
}

/** 容错解析注册表。这是**派生**数据（用户不会手改它），所以坏了当空是安全的。 */
export function parseWindowRegistry(raw: string): Record<string, WindowBelief> {
	const out: Record<string, WindowBelief> = {};
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		for (const [key, value] of Object.entries(parsed ?? {})) {
			const v = value as { window?: unknown; source?: unknown; at?: unknown };
			const window = Number(v?.window);
			const source = v?.source;
			const at = Number(v?.at);
			if (!Number.isFinite(window) || window <= 0) continue;
			if (source !== "configured" && source !== "observed-success" && source !== "learned-upstream") continue;
			out[key] = { window: Math.floor(window), source, at: Number.isFinite(at) ? at : 0 };
		}
	} catch {
		/* 坏文件当空：派生数据，下次写好 */
	}
	return out;
}

/** 按模型类型与窗口取"回答预算下限"（推理模型的 thinking 也吃 max_tokens）。 */
export function answerFloor(model: { reasoning?: boolean } | undefined, window: number): number {
	const min = model?.reasoning ? ANSWER_FLOOR_REASONING_MIN : ANSWER_FLOOR_PLAIN_MIN;
	return Math.min(ANSWER_FLOOR_MAX, Math.max(min, Math.floor(window * ANSWER_FLOOR_FRACTION)));
}

/** 触发线（悲观估算口径）：余量即将低于下限时的 est 值。只用于日志/状态显示。 */
export function compactTrigger(window: number, model: { reasoning?: boolean } | undefined): number {
	return (window - outputMargin(window) - answerFloor(model, window)) / ESTIMATE_SLACK;
}

/* ── 估算校准：把「本扩展的悲观估算」对到「上游实报」 ──────────────────────
 *
 * 2026-10-13 实测（用户那条 66MB 真实会话，压缩后那段上下文）：
 *   守卫估算（CJK×0.65 + 其他/4，再 ×1.15）  201,395
 *   上游实报 prompt（input+cacheRead+cacheWrite）  95,229      ⇒ **2.11×**
 * 这本身不是 bug：`ESTIMATE_SLACK`(1.15) 是**为夹取**留的安全余量（保证不 400）。
 * 但把这份虚高数字**同时**拿去比压缩触发线，就会在真实只占 ~39% 窗口时就压
 * （用户看到的「老是主动压缩／留给回答的空间不足 26k」，其实那时还空着 ~680k）。
 *
 * 修法：用每次成功调用都拿得到的上游 `usage` 学一个**每模型**的校准系数，
 * **只用在触发线**上；夹取那份 math 原样不动（它的保证不依赖估算准不准）。
 *
 * 安全方向：`ESTIMATE_SLACK` 的假设是「真实 ≤ 1.15×估算」，所以
 * `bias = 真实/悲观估算` 应当 **≤ 1**；实测 > 1 说明那条假设被打破（夹取不再能保证
 * 不 400）—— 这时夹到 ≤1 并留痕告警，因为那是一个需要人看的信号。
 */
export interface EstimateBias {
	value: number;
	samples: number;
	at: number;
}

/** 样本不足时不做校准 —— 判定因此与改动前逐值等价（见 shouldCompactContext）。 */
export const BIAS_MIN_SAMPLES = 3;
/**
 * 系数下限：**只是防呆，不是政策**。原来是 0.25，结果在用户的远程会话上成了天花板 ——
 * 真实比值低于 0.25（守卫估算比上游实报高 4 倍以上），学习被自己的地板挡住，
 * 夹取因此长期把输出预算压到 floor（实测 `room=-605,541 next=25,600`）。
 * 0.05 仍能挡住「一次噪声把系数打到 0」，但不会挡住真实。
 */
export const BIAS_MIN = 0.05;

/**
 * 夹取用的安全系数：把「校准后的估算」再放大一点，覆盖学习出来的比值本身的误差。
 * 1.5 表示容忍系数偏小 50%（真值 ≤ 1.5×校准值 时仍不会 400）。
 */
export const CLAMP_SAFETY = 1.5;

/**
 * 夹取时用的 prompt 占用估计。**未校准（样本不足）时原样返回悲观估算** —— 于是夹取的
 * 行为与改动前逐值等价（与压缩触发线共用同一条安全属性）。
 */
export function clampPromptEstimate(pessimistic: number, bias: EstimateBias | null): number {
	if (!bias || bias.samples < BIAS_MIN_SAMPLES) return pessimistic;
	return pessimistic * bias.value * CLAMP_SAFETY;
}
export const BIAS_ALPHA = 0.25;

/** 一条样本折进校准系数（EWMA）。返回 `raw` 便于调用方对「假设被打破」告警。 */
export function foldEstimateBias(
	state: EstimateBias | null,
	providerTokens: number,
	ownEstimate: number,
	now: number,
): EstimateBias & { raw: number } {
	const raw = ownEstimate > 0 ? providerTokens / ownEstimate : 0;
	const clamped = Math.min(1, Math.max(BIAS_MIN, raw));
	if (!state) return { value: clamped, samples: 1, at: now, raw };
	const value = Math.min(1, Math.max(BIAS_MIN, state.value * (1 - BIAS_ALPHA) + clamped * BIAS_ALPHA));
	return { value, samples: state.samples + 1, at: now, raw };
}

/** 校准后的占用（≈ 上游实报口径）。样本不足时原样返回（保守 = 维持现状）。 */
export function calibratedTokens(pessimistic: number, bias: EstimateBias | null): number {
	if (!bias || bias.samples < BIAS_MIN_SAMPLES) return pessimistic;
	return pessimistic * bias.value;
}

/** 写给人看：`0.47（来源：7 次成功调用的上游 usage）`。 */
export function describeBias(bias: EstimateBias | null): string {
	if (!bias || bias.samples === 0) return "未校准（样本不足，暂按估算口径）";
	if (bias.samples < BIAS_MIN_SAMPLES) return `收集中（${bias.samples}/${BIAS_MIN_SAMPLES} 次）`;
	return `${bias.value.toFixed(2)}（来源：${bias.samples} 次成功调用的上游 usage）`;
}

/** 容错解析校准注册表（派生数据，坏了当空）。 */
export function parseBiasRegistry(raw: string): Record<string, EstimateBias> {
	const out: Record<string, EstimateBias> = {};
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown>;
		for (const [key, value] of Object.entries(parsed ?? {})) {
			const v = value as { value?: unknown; samples?: unknown; at?: unknown };
			const val = Number(v?.value);
			const samples = Number(v?.samples);
			if (!Number.isFinite(val) || val <= 0 || val > 1 || !Number.isFinite(samples) || samples <= 0) continue;
			out[key] = { value: val, samples: Math.floor(samples), at: Number.isFinite(Number(v?.at)) ? Number(v.at) : 0 };
		}
	} catch {
		/* 坏文件当空：派生数据，下次写好 */
	}
	return out;
}

/**
 * 留给输出的空间已不足下限 → 该主动压缩了。
 *
 * **入参 `realLikeTokens` 是校准后的占用**（≈ 上游实报口径，见 `calibratedTokens`），
 * 不再是估算口径 —— 2026-10-13 之前这里比的是虚高 ~2.11 倍的估算值，于是真实只占
 * ~39% 窗口就压。没有校准样本时 `calibratedTokens` 原样返回估算值，而
 * `realCompactTrigger` 里的 `1/ESTIMATE_SLACK²` 让判定与改动前**逐值等价**。
 */
export function shouldCompactContext(
	window: number,
	realLikeTokens: number,
	model: { reasoning?: boolean } | undefined,
): boolean {
	// **触发线本身没变**（`compactTrigger` = (W−余量−下限)/SLACK）；变的是喂进来的占用：
	// 从「本扩展的悲观估算」换成「校准到上游实报口径」的数。因此没有校准样本时
	// （`calibratedTokens` 原样返回）判定与改动前**逐值等价** —— 这是这次改动的安全属性。
	return realLikeTokens >= compactTrigger(window, model);
}

/** 按估算切块（均匀切，块数有上限）。 */
export function splitByTokens(text: string, budget: number): string[] {
	if (!text) return [];
	const total = estimateTextTokens(text);
	if (total <= budget) return [text];
	const count = Math.min(MAX_CHUNKS, Math.max(1, Math.ceil(total / budget)));
	const size = Math.ceil(text.length / count);
	const chunks: string[] = [];
	for (let i = 0; i < text.length; i += size) chunks.push(text.slice(i, i + size));
	return chunks;
}

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(Math.round(n));
}

function clips(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n…（已截断 ${text.length - limit} 字符）`;
}

function textOfMessage(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const msg = message as { content?: unknown; summary?: unknown };
	if (typeof msg.summary === "string") return msg.summary;
	const content = msg.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

type UsageTotals = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

function emptyUsage(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function addUsage(acc: UsageTotals, usage: unknown): void {
	if (!usage || typeof usage !== "object") return;
	const u = usage as Record<string, unknown>;
	const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
	acc.input += num(u.input);
	acc.output += num(u.output);
	acc.cacheRead += num(u.cacheRead);
	acc.cacheWrite += num(u.cacheWrite);
	acc.totalTokens += num(u.totalTokens);
	const cost = (u.cost ?? {}) as Record<string, unknown>;
	acc.cost.input += num(cost.input);
	acc.cost.output += num(cost.output);
	acc.cost.cacheRead += num(cost.cacheRead);
	acc.cost.cacheWrite += num(cost.cacheWrite);
	acc.cost.total += num(cost.total);
}

type Preparation = SessionBeforeCompactEvent["preparation"];
type ChatModel = NonNullable<ExtensionContext["model"]>;

/* ── 扩展主体 ─────────────────────────────────────────────────────────── */

export default function (pi: ExtensionAPI) {
	let guardEnabled = !GUARD_DISABLED_BY_ENV;
	/** 上一次实际发出请求体的悲观 prompt 占用（消息 + 工具 + 系统提示） */
	let lastPromptTokens = 0;
	let compacting = false;
	let lastCapNoticeAt = 0;
	let lastSkipNoticeAt = 0;
	/** 每个模型窗口信念的落点（派生数据，见文件里的「窗口信念」一节）。 */
	const windowRegistryPath = join(getAgentDir(), "context-windows.json");
	let windowRegistry: Record<string, WindowBelief> | null = null;
	/** 估算校准系数的落点（同派生数据策略：容错读、原子写、写入节流）。 */
	const biasRegistryPath = join(getAgentDir(), "context-estimate-bias.json");
	let biasRegistry: Record<string, EstimateBias> | null = null;
	let currentBias: EstimateBias | null = null;
	let biasKey = "";
	let biasSaved: EstimateBias | null = null;
	let windowBelief: WindowBelief | null = null;
	let windowBeliefKey = "";
	let lastPersisted: WindowBelief | null = null;
	/** 最近一次"守卫没生效"的原因；只播报一次，避免刷屏。 */
	let unguardedReason: string | null = null;
	let settingsCache: { at: number; prefs: { enabled: boolean; keepRecentTokens: number } } | null = null;

	/** pi settings.json 里与本扩展有关的压缩偏好（用户关了自动压缩我们也不动）。 */
	function compactionPrefs(model: ChatModel | undefined): { enabled: boolean; keepRecentTokens: number } {
		if (settingsCache && Date.now() - settingsCache.at < 30_000) return settingsCache.prefs;
		const fallback = { enabled: true, keepRecentTokens: DEFAULT_COMPACTION_SETTINGS.keepRecentTokens };
		let prefs = fallback;
		try {
			const raw = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8")) as {
				compaction?: { enabled?: boolean; keepRecentTokens?: number; modelOverrides?: Record<string, { keepRecentTokens?: number }> };
			};
			const compaction = raw?.compaction;
			const override = model ? compaction?.modelOverrides?.[`${model.provider}/${model.id}`] : undefined;
			prefs = {
				enabled: compaction?.enabled ?? true,
				keepRecentTokens: override?.keepRecentTokens ?? compaction?.keepRecentTokens ?? fallback.keepRecentTokens,
			};
		} catch (error) {
			// best-effort：读不到就用默认（不是错误态；用 debug 留痕以免“配置没生效”无从查）
			debug(`settings.json 读取失败，压缩偏好用默认值: ${error instanceof Error ? error.message : String(error)}`);
		}
		settingsCache = { at: Date.now(), prefs };
		return prefs;
	}

	/** 当前模型的信念（懒加载注册表；配置值作为一条证据折进去）。 */
	function currentWindowBelief(ctx: ExtensionContext): WindowBelief | null {
		const key = `${ctx.model?.provider ?? "?"}/${ctx.model?.id ?? "?"}`;
		if (windowRegistry === null) {
			try {
				windowRegistry = parseWindowRegistry(readFileSync(windowRegistryPath, "utf8"));
			} catch (error) {
				// 派生数据（用户不会手改）→ 读不到当空是安全的；但要留痕（不变量 #5）。
				debug(`窗口注册表读取失败，当空处理: ${error instanceof Error ? error.message : String(error)}`);
				windowRegistry = {};
			}
		}
		if (key !== windowBeliefKey) {
			windowBeliefKey = key;
			windowBelief = windowRegistry[key] ?? null;
			lastPersisted = windowBelief;
		}
		// 用户把配置改成**更大**的值 = 一条新证据（否则一个旧的偏小值会把他永久困住）。
		const configured = ctx.model?.contextWindow ?? 0;
		if (configured > 0) updateBelief(ctx, { kind: "configured", value: configured });
		return windowBelief;
	}

	/** 上游在最后一条 assistant 上实报的 prompt（= input + cacheRead + cacheWrite）。 */
	function lastProviderPromptTokens(ctx: ExtensionContext): number | null {
		try {
			const entries = ctx.sessionManager.buildSessionProjection().entries;
			for (let i = entries.length - 1; i >= 0 && i >= entries.length - 10; i -= 1) {
				for (const message of entries[i]!.messages) {
					const msg = message as {
						role?: string;
						usage?: { input?: unknown; cacheRead?: unknown; cacheWrite?: unknown };
					};
					if (msg.role !== "assistant" || !msg.usage) continue;
					const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
					const prompt = num(msg.usage.input) + num(msg.usage.cacheRead) + num(msg.usage.cacheWrite);
					if (prompt > 0) return prompt;
				}
			}
		} catch (error) {
			debug(`上游 usage 读取失败: ${error instanceof Error ? error.message : String(error)}`);
		}
		return null;
	}

	/** 当前模型的校准系数（懒加载注册表）。 */
	function biasFor(ctx: ExtensionContext): EstimateBias | null {
		const key = `${ctx.model?.provider ?? "?"}/${ctx.model?.id ?? "?"}`;
		if (biasRegistry === null) {
			try {
				biasRegistry = parseBiasRegistry(readFileSync(biasRegistryPath, "utf8"));
			} catch (error) {
				debug(`校准注册表读取失败，当空处理: ${error instanceof Error ? error.message : String(error)}`);
				biasRegistry = {};
			}
		}
		if (key !== biasKey) {
			biasKey = key;
			currentBias = biasRegistry[key] ?? null;
			biasSaved = currentBias;
		}
		return currentBias;
	}

	/** 折一条成功调用的样本进来，必要时落盘。 */
	function updateBias(ctx: ExtensionContext, providerTokens: number, ownEstimate: number): void {
		const before = biasFor(ctx);
		const next = foldEstimateBias(before, providerTokens, ownEstimate, Date.now());
		if (before && next.value === before.value && next.samples === before.samples) return;
		if (next.raw > 1.0001) {
			// slack 的假设「真实 ≤ 1.15×估算」被打破 ⇒ 夹取不再能保证不 400，这是要人看的信号。
			debug(`⚠ 估算校准假设被打破：上游实报 ${providerTokens} > 本扩展悲观估算 ${Math.round(ownEstimate)}（raw=${next.raw.toFixed(2)}）`);
		}
		currentBias = next;
		if (biasRegistry) biasRegistry[biasKey] = { value: next.value, samples: next.samples, at: next.at };
		// 每个新样本都落盘：一次只有几百字节（相对一次模型调用可忽略），而节流会让
		// 「每回合只跑一两轮的短会话」永远攒不够 `BIAS_MIN_SAMPLES`、学到的东西一重启就丢。
		const material = !biasSaved || next.samples !== biasSaved.samples;
		if (!material) return;
		biasSaved = { value: next.value, samples: next.samples, at: next.at };
		try {
			const tmp = `${biasRegistryPath}.tmp`;
			writeFileSync(tmp, JSON.stringify(biasRegistry ?? {}, null, 2), "utf8");
			renameSync(tmp, biasRegistryPath);
			debug(`bias saved ${biasKey} value=${next.value.toFixed(3)} samples=${next.samples}`);
		} catch (error) {
			debug(`校准系数落盘失败: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/** 折一条证据进来，必要时落盘（只在真的变了、且变化有意义时写）。 */
	function updateBelief(ctx: ExtensionContext, ev: WindowEvidence): void {
		const before = windowBelief;
		const next = foldWindowEvidence(before, ev, Date.now());
		if (next === before) return;
		windowBelief = next;
		if (windowRegistry) windowRegistry[windowBeliefKey] = next;
		// 写入节流：来源变了，或窗口抬升 ≥10%（否则每回合都要写一次文件）。
		const material = !lastPersisted || lastPersisted.source !== next.source || next.window >= Math.floor(lastPersisted.window * 1.1);
		if (!material) return;
		lastPersisted = next;
		try {
			const tmp = `${windowRegistryPath}.tmp`;
			writeFileSync(tmp, JSON.stringify(windowRegistry ?? {}, null, 2), "utf8");
			renameSync(tmp, windowRegistryPath);
			debug(`belief saved ${windowBeliefKey} window=${next.window} source=${next.source}`);
		} catch (error) {
			debug(`信念落盘失败: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	/**
	 * 生效窗口。三条规则，按证据种类分：
	 *  - **上游上限**（400 里的数字）：权威，且**配置只当它的上界**（`min`）—— 配置可以被手改成
	 *    大于上游的值，那不该让我们去撞 400；
	 *  - **成功抬升的下界**：这是「确实塞进去过」的证据，所以**配置不许把它压回去**
	 *    （`max`）—— 否则用户又会被一个偏小的配置困住（2026-10-13 那次「38.8k 就压」的同类）；
	 *  - 上游上限**过期**（`CEILING_TRUST_MS`）时不再封顶，退回配置/下界里更大的那个，
	 *    代价是每个模型最多一次超限失败。
	 */
	function effectiveWindow(ctx: ExtensionContext): number {
		learnWindowFromOverflowErrors(ctx);
		const belief = currentWindowBelief(ctx);
		const configured = ctx.model?.contextWindow ?? 0;
		if (belief && belief.window > 0) {
			if (belief.source === "observed-success") return Math.max(belief.window, configured);
			if (ceilingStillAuthoritative(belief, Date.now())) return configured > 0 ? Math.min(belief.window, configured) : belief.window;
		}
		return configured > 0 ? configured : (belief?.window ?? 0);
	}

	/**
	 * 扫最近几十条投影表项里的 assistant 报错文案，学出上游真实窗口（best-effort）。
	 *
	 * 只看 assistant 的 `errorMessage`（不看正文）：用户可能把报错原文粘进对话、
	 * 文件里也可能出现同样的句子，那些都不该被当成"上游在说话"。只扫尾部 + 只学一次，
	 * 成本与"每个请求重建整个投影"无关。
	 */
	function learnWindowFromOverflowErrors(ctx: ExtensionContext): boolean {
		// 已经有一条**还值得信**的上游证据就不再扫（扫描要遍历会话投影，别每回合都做）。
		const belief = currentWindowBelief(ctx);
		if (belief?.source === "learned-upstream" && ceilingStillAuthoritative(belief, Date.now())) return false;
		try {
			const entries = ctx.sessionManager.buildSessionProjection().entries;
			for (let i = entries.length - 1; i >= 0 && i >= entries.length - 40; i -= 1) {
				for (const message of entries[i]!.messages) {
					const msg = message as { role?: string; errorMessage?: unknown };
					if (msg.role !== "assistant" || typeof msg.errorMessage !== "string") continue;
					const found = windowFromOverflowError(msg.errorMessage);
					if (found === null) continue;
					updateBelief(ctx, { kind: "upstream-max", max: found });
					debug(`learned window=${found} from upstream error（本机配置 ${ctx.model?.contextWindow ?? 0}）`);
					return true;
				}
			}
		} catch (error) {
			// best-effort：拿不到投影就用配置窗口（不影响夹取本身）
			debug(`窗口自学习扫描失败: ${error instanceof Error ? error.message : String(error)}`);
		}
		return false;
	}

	/**
	 * 统一的通知出口：**永不抛、永不挂、吃下 void**。
	 *
	 * 上游 `ExtensionUIContext.notify` 的签名是 `notify(...): void`；本地 SDK worker
	 * （`chat-backend/sdk-worker.ts`）与远端 `pi --mode rpc`（`rpc-mode.js`）都是
	 * fire-and-forget 地发一帧就 `return undefined`。历史写法
	 * `ctx.ui.notify(...).catch(...)` 因此必然抛
	 * `TypeError: Cannot read properties of undefined (reading 'catch')`。
	 *
	 * 2026-10-12 事故：这条 TypeError 出现在 `before_provider_request` 的孤儿 tool 分支里，
	 * 于是 **pi 收到 extension_error、而它后面的夹取整段没执行**（一个提示把安全机制变成
	 * 了失效点）。所以这里把三种返回形态都当成"通知失败"（undefined / promise / 抛异常），
	 * 并且**调用方必须把通知排在主逻辑之后**（见 before_provider_request）。
	 */
	function notify(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): Promise<void> {
		const timeout = new Promise<void>((resolve) => setTimeout(resolve, NOTIFY_TIMEOUT_MS));
		let pending: Promise<unknown>;
		try {
			const result = ctx.ui.notify(message, type) as unknown;
			pending =
				result && typeof (result as { then?: unknown }).then === "function"
					? (result as Promise<unknown>).catch(() => undefined)
					: Promise.resolve();
		} catch (error) {
			debug(`notify 调用失败（不阻塞会话）: ${error instanceof Error ? error.message : String(error)}`);
			pending = Promise.resolve();
		}
		return Promise.race([pending, timeout]).then(() => undefined);
	}

	/* ── D. 孤儿 tool 修复（用户 2026-10-10 实锤）────────────────────────── */

	/**
	 * pi 的 `context_edit`（会话树里删一条消息）可以删掉一条**带 toolCall 的 assistant**，
	 * 而它的 toolResult 留在窗口里（实测：删 8902625a 后，其 toolResult 83590fd7 仍在）。
	 * 发出的请求里就有一条 role:"tool"，前面不是带 tool_calls 的 assistant —— DeepSeek
	 * 严格校验直接拒：`Messages with role 'tool' must be a response to a preceding
	 * message with 'tool_calls'`（GLM 宽容，所以"换模型就好了"是假象）。compaction
	 * 切点、分支裁剪理论上也能产生同类形状。
	 *
	 * 修法：发请求前剔掉无主的 tool 消息 —— 它的调用方已被删除，模型本来就不该看到它。
	 * 实测同一份上下文：孤儿在场 → 400；剔除 → 200。
	 *
	 * 时序：本 handler 在 openai-completions 的 buildParams **之后**跑
	 * （transformProviderPayload），所以看到的是 wire 格式（role:"tool" /
	 * assistant.tool_calls），不是 pi 的 toolResult 块；responses-API 走 input 数组，
	 * 结构不同 → 没有 messages 就不动。
	 */
	function stripOrphanToolMessages(body: Record<string, unknown>): number {
		const messages = body.messages;
		if (!Array.isArray(messages)) return 0;
		/** 本请求里 assistant 承诺过的 tool_call id（出现过即「有主」） */
		const promised = new Set<string>();
		for (const m of messages) {
			const calls = (m as { tool_calls?: Array<{ id?: unknown }> }).tool_calls;
			if (Array.isArray(calls)) for (const c of calls) if (typeof c?.id === "string") promised.add(c.id);
		}
		let removed = 0;
		const kept: unknown[] = [];
		for (const m of messages) {
			const role = (m as { role?: unknown }).role;
			const callId = (m as { tool_call_id?: unknown }).tool_call_id;
			if (role === "tool" && typeof callId === "string" && !promised.has(callId)) {
				removed++;
				debug(`orphan-tool 剔除 tool_call_id=${String(callId).slice(0, 24)}…（其 assistant 已被删除/不在窗口）`);
				continue;
			}
			kept.push(m);
		}
		if (removed > 0) body.messages = kept;
		return removed;
	}

	/* A. 请求侧：重算输出预算，保证真实请求不越窗口 ────────────────────── */

	pi.on("before_provider_request", async (event, ctx) => {
		const payload = event.payload;
		if (!payload || typeof payload !== "object") return;
		const body = payload as Record<string, unknown>;

		// 本 handler 分成两段，顺序是**契约**：
		//   1) 改动 payload（孤儿剔除 + 输出预算夹取）—— 必须无条件发生；
		//   2) 通知 —— 只解释发生了什么。
		// 2026-10-12 事故：通知写在夹取之前，`ctx.ui.notify` 在两种后端都返回
		// undefined，`.catch` 抛出 → pi 捕获后只发一条 extension_error，**后面的夹取
		// 整段没执行**。一个提示把正确性机制变成失效点。顺序不可逆。
		let orphans = 0;
		try {
			orphans = stripOrphanToolMessages(body);
		} catch (error) {
			debug(`orphan-tool 检查失败（不阻塞请求）: ${error instanceof Error ? error.message : String(error)}`);
		}

		const budget = findOutputBudget(body);
		const window = effectiveWindow(ctx);
		let skipReason: string | null = null;
		if (!budget) {
			skipReason = "payload 里没有已知的输出预算字段（max_tokens / max_completion_tokens / max_output_tokens / generationConfig.maxOutputTokens）";
		} else if (window <= 0) {
			skipReason = "拿不到模型窗口（contextWindow 为空）";
		} else {
			let estimate: { tokens: number; images: number } | null = null;
			try {
				estimate = estimatePayload(payload);
			} catch (error) {
				// best-effort：序列化不了就不插手（循环引用等；留着 pi 自己的行为）
				debug(`payload 序列化失败，跳过夹取: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (estimate !== null) {
				const estimated = estimate.tokens;
				const pessimistic = pessimisticTokens(estimated);
				lastPromptTokens = pessimistic;

				const requested = budget.read();
				// 余量按**校准后**的占用算：原来的悲观估算在用户远程会话上比上游实报高 4 倍以上，
				// 于是 `room` 长期为负、输出预算被压到 floor（实测 163,840 → 25,600）。
				// 校准值再乘 `CLAMP_SAFETY` 留出系数自身的误差；未校准时与原行为逐值等价。
				const bias = biasFor(ctx);
				const promptForRoom = clampPromptEstimate(pessimistic, bias);
				const room = computeOutputRoom(window, promptForRoom);
				const floor = answerFloor(ctx.model, window);
				// 只收紧，绝不放大（`min(requested, …)`）。下限只在“确实有空间”时把预算托住，
				// 不会把调用方（例如本扩展自己的摘要调用）显式要的小预算抬上去。
				const next = Math.min(requested, Math.max(floor, room));
				debug(
					`payload model=${ctx.model?.provider}/${ctx.model?.id} window=${window} configured=${ctx.model?.contextWindow ?? 0} belief=${describeWindow(currentWindowBelief(ctx), ctx.model?.contextWindow ?? 0)} field=${budget.label} est=${Math.round(estimated)} images=${estimate.images} pessimistic=${Math.round(pessimistic)} bias=${describeBias(bias)} promptForRoom=${Math.round(promptForRoom)} room=${room} floor=${floor} requested=${requested} next=${next}`,
				);
				if (next < requested) {
					budget.write(next);
					// 正常预算调整不是故障，不发用户通知；上面的 debug 已记录前后预算。

				}
			}
		}

		// ── 通知（排在最后；notify 已保证永不抛、永不挂）──────────────────
		if (orphans > 0 && Date.now() - lastCapNoticeAt > NOTIFY_INTERVAL_MS) {
			lastCapNoticeAt = Date.now();
			await notify(ctx, `上下文守卫：剔除 ${orphans} 条无主工具结果（调用方已被删除），否则会被 DeepSeek 拒收`, "warning");
		}
		if (skipReason && unguardedReason !== skipReason) {
			// 静默是这里最贵的失败模式：守卫没生效必须能被用户看见（否则远端只能猜）。
			unguardedReason = skipReason;
			debug(`guard 未能生效：${skipReason}`);
			await notify(ctx, `上下文守卫未能生效：${skipReason}`, "warning");
		}
		return body;
	});

	/* B. 回合结束：悲观口径下回答空间不足就主动压缩 ────────────────────── */

	/**
	 * 官方示例 examples/extensions/trigger-compact.ts 就是在 turn_end 里调 ctx.compact()
	 * （fire-and-forget + onComplete/onError），与 pi 自己的阈值压缩同一时点。
	 * agent_end 再兜一次（同一 latch 去重），避免回合结束时刚好跨过阈值却不再有事件。
	 */
	async function maybeCompact(ctx: ExtensionContext): Promise<void> {
		if (!guardEnabled || compacting) return;
		// **只在空闲时压缩**（2026-10-16）：pi 的 `compact()` 开头就 `await this.abort()`
		// （源码注释：“Aborts the current agent operation first”），所以回合中途压一次就等于
		// 杀掉正在跑的回答 —— 用户看到的就是 red 的「模型错误：This operation was aborted」。
		// turn_end 早到（agent 还要继续下一轮）时让给 agent_end；宁晚一点，不杀回合。
		if (!ctx.isIdle()) return;
		if (!compactionPrefs(ctx.model).enabled) return;
		const usage = ctx.getContextUsage();
		// 向上学：这一回合**没有**出现新的超限报错，就说明上次那个请求体塞得进窗口 ——
		// 用 pi 自己的估算当下界（保守：它一般偏小，所以只会慢慢抬，不会把信念吹大）。
		if (!learnWindowFromOverflowErrors(ctx)) {
			const providerLowerBound = lastProviderPromptTokens(ctx);
			const lowerBound = providerLowerBound ?? (usage?.tokens ?? 0);
			if (lowerBound > 0) updateBelief(ctx, { kind: "success", usedTokens: lowerBound });
		}
		if (!usage || usage.contextWindow <= 0 || usage.tokens === null) return;

		// 学一条校准样本：上游在最后一条 assistant 上报的 prompt vs 本扩展当时对同一请求的
		// 悲观估算（`lastPromptTokens` 就是那次请求写下的）。两者同一个请求，所以比值有意义。
		const providerPrompt = lastProviderPromptTokens(ctx);
		if (providerPrompt !== null && lastPromptTokens > 0) updateBias(ctx, providerPrompt, lastPromptTokens);
		// 有上游实报时就用它当「窗口至少这么大」的下界（pi 的估算在中文场景偏小）。

		// pi 的估算偏乐观、本扩展的偏悲观，取大者当"至少占这么多"（估算口径）
		const pessimistic = Math.max(lastPromptTokens, usage.tokens);
		// 触发线走**校正后**的窗口（配置可以被手改成大于上游的值），占用走**校准后**的口径。
		const window = Math.min(usage.contextWindow, effectiveWindow(ctx) || usage.contextWindow);
		const bias = biasFor(ctx);
		const calibrated = Math.max(calibratedTokens(lastPromptTokens, bias), usage.tokens);
		const trigger = compactTrigger(window, ctx.model);
		const piTokens = piConversationTokens(ctx);
		// **双信号**（2026-10-16）：估算口径与诚实口径都越过触发线才压。
		// 估算口径会被请求体的形状带偏（那次是图片 base64 → 177 万 token vs 真实 255k），
		// 而诚实口径（pi 的 usage／会话投影）是「确实占了这么多」的证据 —— 两个都要越线，
		// 于是「估算虚高」这一类假阳性从此不可能单凭估算触发压缩。
		const byEstimate = shouldCompactContext(window, calibrated, ctx.model);
		const honest = Math.max(usage.tokens, piTokens);
		const byHonest = honest >= trigger;
		debug(
			`guard piTokens=${piTokens} usageTokens=${usage.tokens} honest=${Math.round(honest)} lastPayloadPessimistic=${Math.round(lastPromptTokens)} calibrated=${Math.round(calibrated)} bias=${describeBias(bias)} providerPrompt=${providerPrompt ?? "-"} trigger≈${Math.round(trigger)} window=${window} configured=${usage.contextWindow} belief=${describeWindow(currentWindowBelief(ctx), usage.contextWindow)} byEstimate=${byEstimate} byHonest=${byHonest} → ${byEstimate && byHonest ? "压缩" : "放行"}`,
		);
		if (!byEstimate || !byHonest) return;

		// pi 自己的投影太小就压不出东西（Nothing to compact，切点落在开头），
		// 因为它按自己的 chars/4 估算和 keepRecentTokens 决定切点。
		const keep = compactionPrefs(ctx.model).keepRecentTokens;
		if (piTokens <= keep) {
			if (Date.now() - lastSkipNoticeAt > NOTIFY_INTERVAL_MS) {
				lastSkipNoticeAt = Date.now();
				await notify(
					ctx,
					`上下文守卫：上下文约 ${formatTokens(Math.round(calibrated))}／窗口 ${formatTokens(window)}，但 pi 的会话投影只有 ${formatTokens(piTokens)}（≤ keepRecentTokens ${formatTokens(keep)}），压缩无内容可压，本次跳过`,
					"warning",
				);
			}
			return;
		}

		compacting = true;
		await notify(
			ctx,
			`上下文守卫：上下文约 ${formatTokens(Math.round(calibrated))}／窗口 ${formatTokens(window)}（诚实口径 ${formatTokens(Math.round(honest))}），留给回答的空间不足 ${formatTokens(answerFloor(ctx.model, window))}，主动压缩（估算口径 ${formatTokens(pessimistic)}，已按上游实报校准 ${describeBias(bias)}）`,
			"warning",
		);
		ctx.compact({
			customInstructions: "摘要务必精简：只保留目标、关键决策、改动过的文件、当前进度与下一步；不要复述对话。",
			onComplete: () => {
				compacting = false;
			},
			onError: () => {
				compacting = false;
			},
		});
	}

	// 两个时点都挂上，但 `maybeCompact` 自己要求 `ctx.isIdle()`：turn_end 只在「agent 已经
	// 闲下来」这种不常见时序下才会真动手（2026-10-16 之前它会在这里中途压缩，把正在跑的
	// 回答 abort 掉，用户看到「模型错误：This operation was aborted」）；agent_end 是常规入口。
	pi.on("turn_end", async (_event, ctx) => {
		await maybeCompact(ctx);
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (!ctx.isIdle()) return; // 回合真结束时的兜底检查
		await maybeCompact(ctx);
	});

	pi.on("session_compact", () => {
		compacting = false;
	});
	pi.on("session_compact_failed", () => {
		compacting = false;
	});

	/* C. 自己出摘要：分块、预算固定、截断也接受、必有兜底 ───────────────── */

	pi.on("session_before_compact", async (event, ctx) => {
		const { preparation, signal, reason } = event;
		const model = ctx.model;
		if (!model) return; // 没有模型就交给 pi 默认实现
		const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		if (messages.length === 0) return;

		let serialized: string;
		try {
			serialized = serializeConversation(convertToLlm(messages));
		} catch (error) {
			// best-effort：转换失败就交给 pi 的默认实现（分块摘要退化，不阻塞压缩）
			debug(`投影转换失败，改用 pi 默认摘要实现: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}

		if (reason === "overflow") {
			await notify(ctx, "上下文守卫：溢出恢复中，改用本扩展的分块摘要（截断也接受，失败有本地兜底）", "warning");
		}
		debug(`compact reason=${reason} messagesToSummarize=${preparation.messagesToSummarize.length} turnPrefix=${preparation.turnPrefixMessages.length} tokensBefore=${preparation.tokensBefore} previousSummary=${preparation.previousSummary ? "yes" : "no"}`);

		const window = model.contextWindow > 0 ? model.contextWindow : 128_000;
		// 单块预算不超过模型窗口的一半，否则分块调用自己就会溢出
		const budget = Math.max(4_096, Math.min(CHUNK_TOKEN_BUDGET, Math.floor(window * 0.4)));
		const chunks = splitByTokens(serialized, budget);
		const usageTotals = emptyUsage();
		const parts: string[] = [];
		let failures = 0;

		try {
			for (let i = 0; i < chunks.length; i += CHUNK_CONCURRENCY) {
				if (signal.aborted) return { cancel: true };
				const results = await Promise.all(
					chunks
						.slice(i, i + CHUNK_CONCURRENCY)
						.map((chunk, offset) => summarizeChunk(ctx, model, chunk, i + offset + 1, chunks.length, signal)),
				);
				for (const result of results) {
					if (result.text) parts.push(result.text);
					else failures += 1;
					addUsage(usageTotals, result.usage);
				}			}

			let summary = parts.join("\n\n---\n\n");
			if ((parts.length > 1 || preparation.previousSummary) && summary.trim()) {
				const merged = await mergeSummaries(ctx, model, preparation.previousSummary, parts, signal);
				addUsage(usageTotals, merged.usage);
				if (merged.text) summary = merged.text;
			}

			// 关键：任何失败都不允许变成"压缩失败" —— 用本地摘要兜底
			debug(`summary chunks=${chunks.length} parts=${parts.length} failures=${failures} chars=${summary.length}`);
			if (!summary.trim()) {
				summary = localDigest(preparation);
				await notify(ctx, `上下文守卫：摘要服务不可用（${failures} 块失败），已改用本地压缩记录`, "warning");
			}

			return {
				compaction: {
					summary: clips(summary, MAX_SUMMARY_CHARS),
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					usage: usageTotals,
				},
			};
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (signal.aborted) return { cancel: true };
			await notify(ctx, `上下文守卫：摘要异常（${message}），改用本地压缩记录`, "warning");
			return {
				compaction: {
					summary: clips(localDigest(preparation), MAX_SUMMARY_CHARS),
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					usage: usageTotals,
				},
			};
		}
	});

	/* 调试入口 ─────────────────────────────────────────────────────────── */

	pi.registerCommand("pipi-context-guard", {
		description: "Show or toggle the pipi context guard (on|off)",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "off" || arg === "on") {
				guardEnabled = arg === "on";
				await notify(ctx, `上下文守卫已${guardEnabled ? "开启" : "关闭"}`, "info");
				return;
			}
			const usage = ctx.getContextUsage();
			const window = usage?.contextWindow ?? 0;
			const effective = effectiveWindow(ctx);
			const lines = [
				`状态: ${guardEnabled ? "开启" : "关闭"}（pi compaction.enabled=${compactionPrefs(ctx.model).enabled ? "true" : "false"}）`,
				`pi 会话投影估算: ${formatTokens(piConversationTokens(ctx))}／keepRecentTokens ${formatTokens(compactionPrefs(ctx.model).keepRecentTokens)}`,
				`窗口: ${window > 0 ? formatTokens(window) : "未知"} · ${describeWindow(currentWindowBelief(ctx), ctx.model?.contextWindow ?? 0)}（本机配置 ${formatTokens(ctx.model?.contextWindow ?? 0)}）`,
				`pi 估算: ${usage?.tokens != null ? formatTokens(usage.tokens) : "未知"}`,
				`本扩展悲观估算(上次请求): ${formatTokens(lastPromptTokens)} · 校准 ${describeBias(biasFor(ctx))}`,
				`留给回答的空间: ${effective > 0 ? formatTokens(computeOutputRoom(effective, Math.max(lastPromptTokens, usage?.tokens ?? 0))) : "未知"}`,
				`输出/触发下限: ${formatTokens(answerFloor(ctx.model, effective || 128_000))}`,
				`压缩触发线: ${effective > 0 ? `${formatTokens(compactTrigger(effective, ctx.model))}（估算口径占窗口 ${((compactTrigger(effective, ctx.model) / effective) * 100).toFixed(0)}%）` : "未知"}`,
			];
			await notify(ctx, lines.join("\n"), "info");
		},
	});

	/* 内部实现 ─────────────────────────────────────────────────────────── */

	const CHUNK_PROMPT = `把下面这段对话压缩成一份结构化检查点，供另一个 LLM 继续这项工作。只输出检查点本身，不要继续对话、不要提问。

必须保留：目标、约束与偏好、已完成、进行中、阻塞、关键决策及其理由、下一步，以及继续工作所必需的精确文件路径/函数名/命令/报错原文。

格式（各节从简，整篇不超过 1200 字）：
## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context`;

	const MERGE_PROMPT = `把下面的历史摘要与新增片段摘要合并成一份结构化检查点（保留所有仍然有效的信息，补充新信息，删除已失效的）。

必须保留精确的文件路径、函数名、命令与报错原文。整篇不超过 2000 字，只输出检查点本身，不要继续对话。

格式：
## Goal
## Constraints & Preferences
## Progress
### Done
### In Progress
### Blocked
## Key Decisions
## Next Steps
## Critical Context`;

	async function summarizeChunk(
		ctx: ExtensionContext,
		model: ChatModel,
		chunk: string,
		index: number,
		total: number,
		signal: AbortSignal,
	): Promise<{ text: string; usage: UsageTotals }> {
		const usage = emptyUsage();
		const header = total > 1 ? `（这是第 ${index}/${total} 段）\n\n` : "";
		const text = `${header}<conversation>\n${chunk}\n</conversation>\n\n${CHUNK_PROMPT}`;
		const base = model.reasoning ? CHUNK_MAX_TOKENS_REASONING : CHUNK_MAX_TOKENS_PLAIN;

		for (const factor of [1, SUMMARY_RETRY_FACTOR]) {
			if (signal.aborted) return { text: "", usage };
			try {
				const response = await ctx.modelRegistry.complete(
					model,
					{ messages: [{ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: Date.now() }] },
					{ maxTokens: base * factor, signal, cacheRetention: "none" },
				);
				addUsage(usage, response.usage);
				if (response.stopReason === "error" || response.stopReason === "aborted") return { text: "", usage };
				// 关键：stopReason === "length"（被输出上限截断）也接受已有内容 ——
				// pi 内置摘要的 getSummarizationFailure 会把这种截断判成硬失败。
				const extracted = extractText(response.content);
				debug(
					`summary-chunk #${index}/${total} factor=${factor} budget=${base * factor} stop=${response.stopReason} blocks=${response.content.map((b) => b.type).join(",")} textLen=${extracted.length} err=${response.errorMessage ?? ""}`,
				);
				if (extracted) return { text: extracted, usage };
			} catch (error) {
				// 不是终态：可能还有一次翻倍重试，所以在这里留痕而不是直接放弃
				debug(`summary-chunk #${index}/${total} factor=${factor} threw: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return { text: "", usage };
	}

	async function mergeSummaries(
		ctx: ExtensionContext,
		model: ChatModel,
		previousSummary: string | undefined,
		parts: string[],
		signal: AbortSignal,
	): Promise<{ text: string; usage: UsageTotals }> {
		const usage = emptyUsage();
		const payload = [
			previousSummary ? `<previous-summary>\n${clips(previousSummary, 8_000)}\n</previous-summary>` : "",
			`<partial-summaries>\n${parts.join("\n\n---\n\n")}\n</partial-summaries>`,
			MERGE_PROMPT,
		]
			.filter(Boolean)
			.join("\n\n");
		const base = model.reasoning ? MERGE_MAX_TOKENS_REASONING : MERGE_MAX_TOKENS_PLAIN;

		for (const factor of [1, SUMMARY_RETRY_FACTOR]) {
			if (signal.aborted) return { text: "", usage };
			try {
				const response = await ctx.modelRegistry.complete(
					model,
					{ messages: [{ role: "user" as const, content: [{ type: "text" as const, text: payload }], timestamp: Date.now() }] },
					{ maxTokens: base * factor, signal, cacheRetention: "none" },
				);
				addUsage(usage, response.usage);
				if (response.stopReason === "error" || response.stopReason === "aborted") return { text: "", usage };
				const extracted = extractText(response.content);
				debug(
					`summary-merge factor=${factor} budget=${base * factor} stop=${response.stopReason} blocks=${response.content.map((b) => b.type).join(",")} textLen=${extracted.length} err=${response.errorMessage ?? ""}`,
				);
				if (extracted) return { text: extracted, usage };
			} catch (error) {
				debug(`summary-merge factor=${factor} threw: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return { text: "", usage };
	}

	function extractText(content: unknown): string {
		if (!Array.isArray(content)) return "";
		const parts: string[] = [];
		for (const block of content) {
			if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
				const text = (block as { text?: unknown }).text;
				if (typeof text === "string") parts.push(text);
			}
		}
		return parts.join("\n").trim();
	}

	/** 无 LLM 时的兜底摘要：上一份摘要 + 文件清单 + 最近的用户诉求。绝不失败。 */
	function localDigest(preparation: Preparation): string {
		const lines: string[] = ["## Goal", "（摘要生成不可用，以下为本地压缩记录，可能不完整）", ""];
		if (preparation.previousSummary) {
			lines.push("## 上一次摘要（保留）", clips(preparation.previousSummary, 6_000), "");
		}
		const ops = preparation.fileOps;
		const edited = ops ? [...ops.edited, ...ops.written].slice(-40) : [];
		const read = ops ? [...ops.read].slice(-60) : [];
		if (edited.length > 0) lines.push("## 改动过的文件", ...edited.map((f) => `- ${f}`), "");
		if (read.length > 0) lines.push("## 已读过的文件", ...read.map((f) => `- ${f}`), "");
		const userTexts = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]
			.filter((message) => (message as { role?: string }).role === "user")
			.slice(-6)
			.map((message) => textOfMessage(message).replace(/\s+/g, " ").slice(0, 300))
			.filter((text) => text.length > 0);
		if (userTexts.length > 0) {
			lines.push("## 最近的用户诉求", ...userTexts.map((text) => `- ${text}`), "");
		}
		lines.push("## Critical Context", `- 压缩时上下文约 ${formatTokens(preparation.tokensBefore)} tokens`);
		return lines.join("\n");
	}
}
