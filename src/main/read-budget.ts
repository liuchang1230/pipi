/**
 * read-budget.ts — 「打开一次会话读多深」的唯一决策点。
 *
 * 动机（`docs/adr/0012-transcript-tail-window.md` 的 2026-11-04 补记）：一次打开的深度
 * 由**条目数**决定（`PAGE_BUDGET.maxEntries = 400`），代价却由**字节**决定。同一组常数
 * 在本地是 ~10ms，在 SFTP 上是 2.7s（真机：一条 63.3MB 会话，400 条目 = 3MB =
 * `from-file tail OK … pages=1 bytes=3000000 ms=2700`）。两个世界里深度一样、代价差 270 倍，
 * 而换算两者所需要的那条速率（bytes/ms）**每次读都已经测出来了**，此前只被拼进一行日志。
 *
 * 这个 module 只做两件事，方向相反：
 *
 *   planRead(target)   → 这次打开给页引擎的预算（页大小）+ 整次打开的总字节封顶
 *   recordRead(target) ← 一次真实读完后，把速率与「每条消息多少字节」喂回 EWMA
 *
 * 它**不读文件、不解析、不知道会话是什么** —— 页引擎与 `transcript-from-file` 只收到
 * 一组数字，不知道这些数字为什么是这些。这也正是「深浅」的判据：调用方学到的是一句
 * 「预算给我」，而速率、保守值、延迟目标、封顶全在 implementation 里。
 *
 * 三条纪律（都有实测依据，改之前先看）：
 *
 * 1. **下限是 60 条消息**（`TRANSCRIPT_READ_FLOOR_MESSAGES` = 渲染层 `AUTO_CEILING`）。
 *    延迟目标（1200ms）只管「超过 60 条的那部分要不要读」。这条会话 60 条 ≈ 1.65MB
 *    ≈ 1.5s（按实测 27.5KB/条），所以它的首屏目标是 ~1.5s + 一次往返，不是 1.2s。
 * 2. **上限是「最大等待」**（`READ_MAX_WAIT_MS`）。慢到 30KB/s 时，「至少 60 条」要 55s，
 *    那不是快而是卡死；此时诚实的答案是读到 128KB 就停，并用 `complete=false` 说清
 *    上面还有更多（渲染层已有 `historyTotal` 的提示与「更多在会话树」这条路）。
 * 3. **一页有个字节下限**（`READ_MIN_PAGE_BYTES`）。页小到一条都切不出来时，快的是
 *    降级不是加载 —— 那时会走 `window-too-large` 或整份读兜底。所以延迟目标换算出来的
 *    字节会被这个下限抬起来。
 *
 * 首开的保守值必须按**通道种类**给，不能按「端口通不通」给（通道选择规则只有一处真值，
 * 见 `target-fs.ts`）：本机/WSL 是已知快档（UNC 或真 fs），SFTP/ssh 用 1.1MB/s ——
 * 那是真机测出来的下限，宁可第一次读浅一点，也不要第一次就卡 3 秒。
 *
 * 记账按「通道」而不是按 `targetKey`（后者含浏览根）：同一台服务器的两个项目目录共享
 * 一条链路，速率属于链路，不属于目录。`channelKeyOf` 复用 `targetKey` 的前半段，
 * 所以远端身份的算法仍然只有一处（`buildRemoteKey`）。
 */
import { PAGE_BUDGET, type SessionPageBudget } from "../shared/session-page";
import { TRANSCRIPT_READ_FLOOR_MESSAGES } from "../shared/transcript";
import { targetKey, type Target } from "./target-fs";

/** 目标体感：这次打开希望多久上屏。超过 60 条的那部分按这个数换算。 */
export const READ_LATENCY_TARGET_MS = 1_200;

/** 为了「至少 60 条」愿意等多久的上限。超过它，少读几条并诚实说「上面还有」。 */
export const READ_MAX_WAIT_MS = 4_000;

/** 一页的字节下限：再小就可能连一条完整的行都切不出来（那时快的是降级，不是加载）。 */
export const READ_MIN_PAGE_BYTES = 128_000;

/** 首开保守值（bytes/ms）。本机 40MB/s；远端 1.1MB/s（63MB 会话 SFTP 实测）。 */
const DEFAULT_BYTES_PER_MS: Record<Target["kind"], number> = {
  local: 40_000,
  wsl: 40_000,
  sftp: 1_100,
  ssh: 1_100,
};

/** 每条消息多少字节的首开值：真实会话 3MB 尾部窗口里 109 条消息（工具结果占字节大头）。 */
const DEFAULT_BYTES_PER_MESSAGE = 27_500;

/** EWMA 权重。速率变化慢（换网、换机器），密度变化快（会话内容差异大）。 */
const ALPHA_RATE = 0.3;
const ALPHA_DENSITY = 0.5;

/** 小于这个的读是窗口探测或 stat 噪声，不是一次速率样本。 */
const MIN_SAMPLE_BYTES = 32_000;

const RATE_MIN = 32; // 32KB/s
const RATE_MAX = 400_000; // 400MB/s
const DENSITY_MIN = 256;
const DENSITY_MAX = 4_000_000;

interface ChannelStats {
  bytesPerMs: number;
  bytesPerMessage: number;
  rateSamples: number;
  densitySamples: number;
}

const stats = new Map<string, ChannelStats>();

/** 链路身份：`targetKey` 去掉「浏览根」那一段。速率属于链路，不属于项目目录。 */
export function channelKeyOf(target: Target): string {
  const key = targetKey(target);
  const cut = key.indexOf("\0");
  return cut === -1 ? key : key.slice(0, cut);
}

function statsFor(channel: string, kind: Target["kind"]): ChannelStats {
  const found = stats.get(channel);
  if (found) return found;
  return {
    bytesPerMs: DEFAULT_BYTES_PER_MS[kind],
    bytesPerMessage: DEFAULT_BYTES_PER_MESSAGE,
    rateSamples: 0,
    densitySamples: 0,
  };
}

/** 一次打开的预算。数字都在这里，调用方只把它原样交给页引擎。 */
export interface ReadPlan {
  channel: string;
  /** 给页引擎的**首屏页**预算（已按延迟目标缩小；后续页由剩余的 `totalBytes` 再缩）。 */
  budget: SessionPageBudget;
  /** 整次打开允许传输的总字节（含往回翻的每一页，含整份读兜底）。 */
  totalBytes: number;
  /** 首屏页的字节上限，= `budget.maxPageBytes`（日志与断言要一个名字）。 */
  firstPageBytes: number;
  latencyTargetMs: number;
  floorMessages: number;
  /** 这次计划用的速率与密度（日志；也是「为什么读这么深」的唯一解释）。 */
  bytesPerMs: number;
  bytesPerMessage: number;
}

function positive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * 给这次打开算一份预算。`floorMessages` 让调用方把「渲染层显式请求的条数」也当下限
 * （ADR 0012 的「请求为准」不能因为预算而静默失效）。
 */
export function planRead(
  target: Target,
  opts: { latencyTargetMs?: number; floorMessages?: number } = {},
): ReadPlan {
  const latencyTargetMs = positive(opts.latencyTargetMs, READ_LATENCY_TARGET_MS);
  const requested = positive(opts.floorMessages, 0) || undefined;
  const floorMessages = Math.max(TRANSCRIPT_READ_FLOOR_MESSAGES, requested ?? 0);
  const channel = channelKeyOf(target);
  const s = statsFor(channel, target.kind);

  // 延迟目标换算出来的字节（**不夹在一页上限里**：本机的 1.2s 就是几十 MB，那个数只
  // 管总封顶；夹进 6MB 会让本地从「不约束」变成「两页就停」，那是一处看不见的回归）。
  const latencyBytes = Math.max(READ_MIN_PAGE_BYTES, latencyTargetMs * s.bytesPerMs);
  // 「至少 60 条」换算出来的字节 —— 它才是这条会话真正需要的深度。
  const floorBytes = Math.max(READ_MIN_PAGE_BYTES, floorMessages * s.bytesPerMessage);
  // 愿意等多久的上限：慢到离谱时，**自动**地板让位给「别卡死」。
  const waitBytes = Math.max(READ_MIN_PAGE_BYTES, READ_MAX_WAIT_MS * s.bytesPerMs);
  // 显式请求不受等待上限约束：那是调用方要的（且 ADR 0012 的「请求为准」不许因预算
  // 静默失效）。自动地板才受 —— 否则 30KB/s 的链路上一次打开要等 55 秒去凑 60 条。
  const askedBytes = requested === undefined ? 0 : Math.max(READ_MIN_PAGE_BYTES, requested * s.bytesPerMessage);

  const firstPageBytes = Math.round(clamp(latencyBytes, READ_MIN_PAGE_BYTES, PAGE_BUDGET.maxPageBytes));
  const totalBytes = Math.round(
    Math.max(READ_MIN_PAGE_BYTES, askedBytes, Math.min(Math.max(floorBytes, latencyBytes), waitBytes)),
  );

  return {
    channel,
    budget: {
      maxEntries: PAGE_BUDGET.maxEntries,
      // 一次读（一个往返）与一页都不许超过首屏页的上限：页引擎会按 maxEntries 往上
      // 长到 maxPageBytes，只缩 maxBytes 的话 400 条照样把 3MB 读回来。
      maxBytes: Math.min(PAGE_BUDGET.maxBytes, firstPageBytes),
      maxPageBytes: firstPageBytes,
      hardMaxBytes: Math.min(PAGE_BUDGET.hardMaxBytes, firstPageBytes),
    },
    totalBytes: Math.max(firstPageBytes, totalBytes),
    firstPageBytes,
    latencyTargetMs,
    floorMessages,
    bytesPerMs: s.bytesPerMs,
    bytesPerMessage: s.bytesPerMessage,
  };
}

/** 一次真实读完之后记账。坏样本（没有字节、没有耗时）直接丢，不污染 EWMA。 */
export function recordRead(target: Target, sample: { bytes: number; ms: number; messages: number }): void {
  const { bytes, ms, messages } = sample;
  if (!Number.isFinite(bytes) || !Number.isFinite(ms) || bytes < MIN_SAMPLE_BYTES || ms <= 0) return;
  const channel = channelKeyOf(target);
  const s = statsFor(channel, target.kind);
  const next: ChannelStats = { ...s };
  next.bytesPerMs = Math.round(clamp(s.bytesPerMs * (1 - ALPHA_RATE) + (bytes / ms) * ALPHA_RATE, RATE_MIN, RATE_MAX));
  next.rateSamples = s.rateSamples + 1;
  if (Number.isFinite(messages) && messages > 0) {
    const density = bytes / messages;
    next.bytesPerMessage = Math.round(
      clamp(s.bytesPerMessage * (1 - ALPHA_DENSITY) + density * ALPHA_DENSITY, DENSITY_MIN, DENSITY_MAX),
    );
    next.densitySamples = s.densitySamples + 1;
  }
  stats.set(channel, next);
}

/** 日志用：这条链路现在相信什么。只读，不建表（没样本就是首开保守值）。 */
export function describeReadBudget(target: Target): ChannelStats & { channel: string; fresh: boolean } {
  const channel = channelKeyOf(target);
  const s = statsFor(channel, target.kind);
  return { channel, ...s, fresh: s.rateSamples === 0 };
}

/** 测试用：EWMA 是进程级状态，用例之间必须能清。 */
export function __resetReadBudgetForTests(): void {
  stats.clear();
}
