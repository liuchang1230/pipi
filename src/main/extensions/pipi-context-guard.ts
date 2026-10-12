import { appendFileSync, readFileSync } from "node:fs";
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
 *      真实 95%），下限是唯一质量旋钮 —— 见下方 ANSWER_FLOOR_*。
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
const DEBUG_LOG = process.env.PIPI_CONTEXT_GUARD_DEBUG;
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

/** 按模型类型与窗口取"回答预算下限"（推理模型的 thinking 也吃 max_tokens）。 */
export function answerFloor(model: { reasoning?: boolean } | undefined, window: number): number {
	const min = model?.reasoning ? ANSWER_FLOOR_REASONING_MIN : ANSWER_FLOOR_PLAIN_MIN;
	return Math.min(ANSWER_FLOOR_MAX, Math.max(min, Math.floor(window * ANSWER_FLOOR_FRACTION)));
}

/** 触发线（悲观估算口径）：余量即将低于下限时的 est 值。只用于日志/状态显示。 */
export function compactTrigger(window: number, model: { reasoning?: boolean } | undefined): number {
	return (window - outputMargin(window) - answerFloor(model, window)) / ESTIMATE_SLACK;
}

/** 悲观口径下留给输出的空间已不足下限 → 该主动压缩了。 */
export function shouldCompactContext(
	window: number,
	pessimisticPrompt: number,
	model: { reasoning?: boolean } | undefined,
): boolean {
	return computeOutputRoom(window, pessimisticPrompt) < answerFloor(model, window);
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
	/** 上游报出的真实窗口（见 windowFromOverflowError）。null = 还没学到。 */
	let learnedWindow: number | null = null;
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

	/** 上游报出的真实窗口与本机配置取小 —— 配置可以被手改成大于上游的值。 */
	function effectiveWindow(ctx: ExtensionContext): number {
		learnWindowFromOverflowErrors(ctx);
		const configured = ctx.model?.contextWindow ?? 0;
		if (learnedWindow === null) return configured;
		return configured > 0 ? Math.min(configured, learnedWindow) : learnedWindow;
	}

	/**
	 * 扫最近几十条投影表项里的 assistant 报错文案，学出上游真实窗口（best-effort）。
	 *
	 * 只看 assistant 的 `errorMessage`（不看正文）：用户可能把报错原文粘进对话、
	 * 文件里也可能出现同样的句子，那些都不该被当成"上游在说话"。只扫尾部 + 只学一次，
	 * 成本与"每个请求重建整个投影"无关。
	 */
	function learnWindowFromOverflowErrors(ctx: ExtensionContext): void {
		if (learnedWindow !== null) return;
		try {
			const entries = ctx.sessionManager.buildSessionProjection().entries;
			for (let i = entries.length - 1; i >= 0 && i >= entries.length - 40; i -= 1) {
				for (const message of entries[i]!.messages) {
					const msg = message as { role?: string; errorMessage?: unknown };
					if (msg.role !== "assistant" || typeof msg.errorMessage !== "string") continue;
					const found = windowFromOverflowError(msg.errorMessage);
					if (found === null) continue;
					learnedWindow = found;
					debug(`learned window=${found} from upstream error（本机配置 ${ctx.model?.contextWindow ?? 0}）`);
					return;
				}
			}
		} catch (error) {
			// best-effort：拿不到投影就用配置窗口（不影响夹取本身）
			debug(`窗口自学习扫描失败: ${error instanceof Error ? error.message : String(error)}`);
		}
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
		let capNotice: string | null = null;
		let skipReason: string | null = null;
		if (!budget) {
			skipReason = "payload 里没有已知的输出预算字段（max_tokens / max_completion_tokens / max_output_tokens / generationConfig.maxOutputTokens）";
		} else if (window <= 0) {
			skipReason = "拿不到模型窗口（contextWindow 为空）";
		} else {
			let serialized: string | null = null;
			try {
				serialized = JSON.stringify(payload) ?? "";
			} catch (error) {
				// best-effort：序列化不了就不插手（循环引用等；留着 pi 自己的行为）
				debug(`payload 序列化失败，跳过夹取: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (serialized !== null) {
				const estimated = estimateTextTokens(serialized);
				const pessimistic = pessimisticTokens(estimated);
				lastPromptTokens = pessimistic;

				const requested = budget.read();
				const room = computeOutputRoom(window, pessimistic);
				const floor = answerFloor(ctx.model, window);
				// 只收紧，绝不放大（`min(requested, …)`）。下限只在“确实有空间”时把预算托住，
				// 不会把调用方（例如本扩展自己的摘要调用）显式要的小预算抬上去。
				const next = Math.min(requested, Math.max(floor, room));
				debug(
					`payload model=${ctx.model?.provider}/${ctx.model?.id} window=${window} configured=${ctx.model?.contextWindow ?? 0} learned=${learnedWindow ?? "-"} field=${budget.label} est=${Math.round(estimated)} pessimistic=${Math.round(pessimistic)} room=${room} floor=${floor} requested=${requested} next=${next}`,
				);
				if (next < requested) {
					budget.write(next);
					capNotice = `上下文守卫：输出预算 ${formatTokens(requested)} → ${formatTokens(next)}（窗口 ${formatTokens(window)}${learnedWindow !== null && learnedWindow < (ctx.model?.contextWindow ?? 0) ? "，已按上游报出的真实窗口修正" : ""}，本扩展估算 prompt ${formatTokens(estimated)}）`;
				}
			}
		}

		// ── 通知（排在最后；notify 已保证永不抛、永不挂）──────────────────
		if (orphans > 0 && Date.now() - lastCapNoticeAt > NOTIFY_INTERVAL_MS) {
			lastCapNoticeAt = Date.now();
			await notify(ctx, `上下文守卫：剔除 ${orphans} 条无主工具结果（调用方已被删除），否则会被 DeepSeek 拒收`, "warning");
		}
		if (capNotice && Date.now() - lastCapNoticeAt > NOTIFY_INTERVAL_MS) {
			lastCapNoticeAt = Date.now();
			await notify(ctx, capNotice, "warning");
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
		if (!compactionPrefs(ctx.model).enabled) return;
		const usage = ctx.getContextUsage();
		if (!usage || usage.contextWindow <= 0 || usage.tokens === null) return;

		// pi 的估算偏乐观、本扩展的偏悲观，取大者当"至少占这么多"
		const pessimistic = Math.max(lastPromptTokens, usage.tokens);
		// 触发线也必须走**校正后**的窗口：配置比上游大时（手改过的 models.json），
		// 拿配置窗口算触发线等于永不触发（2026-10-12 的 400 就是从这里漏过去的）。
		const window = Math.min(usage.contextWindow, effectiveWindow(ctx) || usage.contextWindow);
		const trigger = compactTrigger(window, ctx.model);
		debug(
			`guard piTokens=${usage.tokens} lastPayloadPessimistic=${Math.round(lastPromptTokens)} pessimistic=${Math.round(pessimistic)} trigger≈${Math.round(trigger)} window=${window} configured=${usage.contextWindow} learned=${learnedWindow ?? "-"} → ${shouldCompactContext(window, pessimistic, ctx.model) ? "压缩" : "放行"}`,
		);
		if (!shouldCompactContext(window, pessimistic, ctx.model)) return;

		// pi 自己的投影太小就压不出东西（Nothing to compact，切点落在开头），
		// 因为它按自己的 chars/4 估算和 keepRecentTokens 决定切点。
		const piTokens = piConversationTokens(ctx);
		const keep = compactionPrefs(ctx.model).keepRecentTokens;
		if (piTokens <= keep) {
			if (Date.now() - lastSkipNoticeAt > NOTIFY_INTERVAL_MS) {
				lastSkipNoticeAt = Date.now();
				await notify(
					ctx,
					`上下文守卫：请求体至少 ${formatTokens(pessimistic)}／窗口 ${formatTokens(window)}，但 pi 的会话投影只有 ${formatTokens(piTokens)}（≤ keepRecentTokens ${formatTokens(keep)}），压缩无内容可压，本次跳过`,
					"warning",
				);
			}
			return;
		}

		compacting = true;
		await notify(
			ctx,
			`上下文守卫：上下文至少 ${formatTokens(pessimistic)}／窗口 ${formatTokens(window)}，留给回答的空间不足 ${formatTokens(answerFloor(ctx.model, window))}，主动压缩`,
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
				`窗口: ${window > 0 ? formatTokens(window) : "未知"}${learnedWindow !== null ? `（本机配置 ${formatTokens(ctx.model?.contextWindow ?? 0)}，已按上游报出的真实窗口修正）` : ""}`,
				`pi 估算: ${usage?.tokens != null ? formatTokens(usage.tokens) : "未知"}`,
				`本扩展悲观估算(上次请求): ${formatTokens(lastPromptTokens)}`,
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
