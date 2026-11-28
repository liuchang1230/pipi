/**
 * Minimal type stub for `@earendil-works/pi-coding-agent` used ONLY by the
 * app-bundled extension sources (src/main/extensions/). At runtime those
 * files are loaded by pi itself, which resolves the real package from its
 * own install — the app never bundles or imports it.
 *
 * This file is the inventory of the pi surface we admit to depending on:
 * every member here must match the real package (checked against pi
 * 1.5.0's dist/core/extensions/types.d.ts), and a member that is no longer
 * used by any shipped extension should be removed, not kept "just in case".
 *
 * 这份声明是**权威**的：扩展只看到这里写的东西，`node_modules` 里真包的
 * `dist/index.d.ts` 不会补上来（实测：给 pipi-context-guard 补类型前先编译，
 * 报的是一串「模块没有导出 DEFAULT_COMPACTION_SETTINGS / ExtensionContext 上
 * 没有 compact」）。所以：① 加成员的值必须去真包里核对；② 验证「某个成员到底
 * 有没有被用到」不能只改它的类型就下结论——没被用到的成员改坏了也不报错
 * （我改 `hasUI: boolean → number` 就什么也没发生）。正确做法是把该成员从
 * 接口里删掉，看哪个 shipped 扩展报错。
 *
 * 升到 1.3.0 时上游的**加法**（我们一个都没采用，所以没写进这里）：工具渲染上下文的
 * `durationMs`/`outputPad`、`ToolDefinition.reachesTools`、namespace `aliases`、
 * `agent_settled.aborted`、toolResult `nestedCalls`、assistant `thinkingLevel`。
 * 同一版把 `before_agent_start` 拆成 union（`messageType: "user" | "custom"`）——
 * 我们七个扩展没有一个挂这个事件，所以 stub 里也不声明它。
 *
 * 1.4.0 → 1.5.0 同样是加法：`ctx.ui.custom({ blocked })`、渲染上下文注入的
 * `keyText`/`keyHint`（`KeybindingHints`）、`MessageRenderOptions.messageId`/
 * `timestamp`，以及 `@earendil-works/pi-schema` 接管工具参数校验。我们的扩展一个都
 * 没用到这些新增成员；`pipi-ask-user-question` 的纯 JSON Schema 在 pi-schema 下
 * 仍会被强转与校验（2026-11-03 实测）。
 *
 * Members we deliberately do NOT honour are marked **降级成员** and listed in
 * `DEGRADED_UI_MEMBERS` (src/shared/extension-ui.ts) + docs/adr/0006; the full
 * list is not repeated here because this stub only carries members an actually
 * shipped extension touches.
 */
declare module "@earendil-works/pi-coding-agent" {
  export interface WorkingIndicatorOptions {
    frames?: string[];
    intervalMs?: number;
  }

  /* ── pipi-context-guard 用到的 pi 表面 ─────────────────────────────
     守住"上下文不越窗"需要的两类信息：当前模型（窗口/推理标记）和一次补全的
     产出（正文/用量/终止原因）。都只声明守卫真正读的字段 —— 真实类型分别是
     pi-ai 的 `Model<Api>` 和 `AssistantMessage`，搬过来会把 pi-ai 的整个类型图
     拉进这个仓库。 */

  /** 当前模型。`contextWindow` 是夹取输出预算的唯一依据，`reasoning` 决定摘要
   *  分块要留多少输出预算（推理模型会把预算想完再说，见守卫的 CHUNK_MAX_TOKENS_*）。 */
  export interface GuardModel {
    id: string;
    provider: string;
    contextWindow: number;
    reasoning?: boolean;
  }

  /** 一次补全的产出（`ctx.modelRegistry.complete`）。守卫只读这几项：
   *  - `content`：取文本块拼摘要；
   *  - `stopReason`：`"length"` 表示被输出上限截断——守卫**接受**截断内容
   *    （pi 内置摘要的 getSummarizationFailure 会把它判成硬失败，会话就此卡死）；
   *  - `usage`：压缩后写回 compaction 条目，进度条/成本统计靠它。 */
  export interface GuardAssistantMessage {
    content: Array<{ type: string; text?: string; [key: string]: unknown }>;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
    };
    stopReason?: string;
    errorMessage?: string;
  }

  /** `ctx.getContextUsage()` 的结果：pi 自己的**乐观**口径（4 字符=1 token）。
   *  守卫拿它做两件事：判断要不要主动压缩，以及把两套估算一起打给用户看。 */
  export interface ContextUsage {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  }

  /** 压缩产出（`session_before_compact` 的返回值）。 */
  export interface CompactionResult {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    estimatedTokensAfter?: number;
    usage?: GuardAssistantMessage["usage"];
    details?: unknown;
  }

  /** 压缩前的会话快照（`session_before_compact` 的 `event.preparation`）。 */
  export interface CompactionPreparation {
    firstKeptEntryId: string;
    messagesToSummarize: unknown[];
    turnPrefixMessages: unknown[];
    isSplitTurn: boolean;
    tokensBefore: number;
    previousSummary?: string;
    fileOps: { read: Set<string>; written: Set<string>; edited: Set<string> };
  }

  /** `session_before_compact`：返回 `{ compaction }` 自己接管摘要，`{ cancel }` 放弃。 */
  export interface SessionBeforeCompactEvent {
    type: "session_before_compact";
    preparation: CompactionPreparation;
    reason: "manual" | "threshold" | "overflow";
    /** true = 本次压缩后会重试刚被拒的回合（溢出恢复）。 */
    willRetry: boolean;
    signal: AbortSignal;
  }

  export interface ExtensionContext {
    hasUI: boolean;
    /** Working directory of the session (docs/extensions.md 「ctx.cwd」). Used by
     *  the approval gate to spot a write that leaves the project. */
    cwd: string;
    ui: {
      /** **降级成员**（`DEGRADED_UI_MEMBERS`，见 docs/adr/0006）：rpc 后端
       *  结构性不传输（需 TUI loader 访问），聊天视图里我们自己的转圈是
       *  DOM/CSS、无闪烁可言。保留它的唯一理由是终端视图：那里跑的是真 TUI，
       *  pipi-static-indicator 靠它把 spinner 换成单帧静态点（实测防闪烁）。
       *  在聊天视图里它是无声 no-op——这是刻意的，不是缺陷。 */
      setWorkingIndicator(options?: WorkingIndicatorOptions): void;
      notify(message: string, type?: "info" | "warning" | "error"): Promise<void>;
      /** Dialogs resolve via the extension_ui sub-protocol (rpc.md).
       *
       *  `opts.timeout` (ms) auto-dismisses with a countdown but returns the SAME
       *  value as a user cancel; pass `opts.signal` instead to tell "the user said
       *  no" from "nobody was there" (docs/extensions.md 「Return values on
       *  timeout」). The approval gate needs that distinction, so it uses signal. */
      select(title: string, options: string[]): Promise<string | undefined>;
      /** Text input dialog (docs/extensions.md 「ctx.ui.input」). Resolves
       *  undefined when dismissed — ask_user_question treats that as
       *  "abandon the questionnaire". */
      input(title: string, placeholder?: string): Promise<string | undefined>;
      confirm(title: string, message: string, opts?: { timeout?: number; signal?: AbortSignal }): Promise<boolean>;
      editor(title: string, prefill?: string): Promise<string | undefined>;
      setStatus(key: string, text: string | undefined): void;
      setWidget(key: string, content: string[] | undefined): void;
      /** 主题：返回的是**带 ANSI 转义序列**的字符串（pi 的 TUI 解释它）。
       *  聊天视图会把转义码剥掉再上屏（`src/shared/ansi.ts`，ADR 0006 决策 9），
       *  所以颜色不会被恢复——给 status/widget 传文本时别指望颜色能过去，
       *  但**写了也不会出乱码**（以前会：DOM 把 `\u001b[38;5;241m` 当字面显示）。 */
      theme: {
        fg(color: string, text: string): string;
        strikethrough(text: string): string;
      };
    };
    /** Model registry facade: ctx.modelRegistry.refresh() re-reads
     *  models.json/auth.json into the RUNNING session (used by
     *  pipi-model-sync; mirrors pi's core ModelRegistry API). */
    modelRegistry: {
      refresh(options?: { allowNetwork?: boolean; providers?: readonly string[]; signal?: AbortSignal }): Promise<{
        aborted: boolean;
        errors: ReadonlyMap<string, Error>;
      }>;
      /** 走配置好的 provider 做一次补全（自带 API key 解析）。守卫用它分块摘要：
       *  `maxTokens` 由自己给（pi 内置摘要硬用 0.8×reserveTokens，写不下就被判硬失败）。 */
      complete(
        model: GuardModel,
        context: { messages: unknown[] },
        options?: { maxTokens?: number; signal?: AbortSignal; cacheRetention?: "none" | "short" | "long" }
      ): Promise<GuardAssistantMessage>;
    };
    /** Navigate to a different point in the session tree (TUI /tree action). */
    navigateTree(
      targetId: string,
      options?: {
        summarize?: boolean;
        customInstructions?: string;
        replaceInstructions?: boolean;
        label?: string;
      }
    ): Promise<{ cancelled: boolean }>;
    /** 当前模型（可能是 undefined，例如会话还没选定模型）。
     *  守卫从它拿 `contextWindow`（夹取输出预算）和 `reasoning`。 */
    model: GuardModel | undefined;
    /** 是否空闲（不 streaming）。`agent_end` 里用它判断"回合真的结束了"再兜底压缩。 */
    isIdle(): boolean;
    /** pi 自己的上下文占用估计。`tokens: null` = 还不知道（刚压缩完、还没拿到
     *  usage），此时守卫只能靠 `before_provider_request` 里自算的占用。 */
    getContextUsage(): ContextUsage | undefined;
    /** 触发一次压缩（**不等结果**，结果走 onComplete/onError）。守卫在留给回答的
     *  空间不足下限时调用它，并要求 onError 不要把失败吞掉。 */
    compact(options?: {
      customInstructions?: string;
      onComplete?: (result: CompactionResult) => void;
      onError?: (error: Error) => void;
    }): void;
    /** Session store: persisted entries of the current session. */
    sessionManager: {
      getEntries(): Array<Record<string, unknown>>;
      /** 会话投影（当前分支的 LLM 消息）。守卫用它核对"按 pi 自己的口径还剩多少
       *  可压缩"——低于 keepRecentTokens 就跳过本次主动压缩，否则 pi 会报
       *  "Nothing to compact (session too small)"。条目的 `messages` 就是投影出来的
       *  单条消息（可能含 system）。 */
      buildSessionProjection(): {
        entries: Array<{ messages: Array<{ role?: string; [key: string]: unknown }> }>;
      };
    };
  }

  /** Subset of pi's ToolDefinition we use (docs/extensions.md 「Custom
   *  Tools」). `parameters` is a plain JSON Schema object: pi-ai's
   *  validateToolArguments explicitly supports schemas without the
   *  TypeBox.Kind symbol (coerceWithJsonSchema branch), and typebox is not
   *  resolvable from this repo, so a TypeBox import would make the shipped
   *  file untestable. execute() receives UNVALIDATED raw args — normalize
   *  and validate before use. */
  export interface ExtensionToolDefinition {
    name: string;
    label?: string;
    description: string;
    /** One-line entry in the system prompt's "Available tools" section. */
    promptSnippet?: string;
    /** Guideline bullets appended to the system prompt's rules section while
     *  this tool is active (pi: promptGuidelines?: string[]). */
    promptGuidelines?: string[];
    parameters: Record<string, unknown>;
    /** "sequential": must not run concurrently with other tool calls
     *  (docs/extensions.md 「executionMode」). */
    executionMode?: "sequential" | "parallel";
    execute(
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate:
        | ((content: { type: "text"; text: string; [key: string]: unknown }) => void)
        | undefined,
      ctx: ExtensionContext
    ): Promise<{
      content: Array<{ type: "text"; text: string; [key: string]: unknown }>;
      details?: unknown;
    }>;
  }

  export interface ExtensionAPI {
    /* Events may return control objects (tool_call block, context/before_agent
       start message overrides) — pi reads the awaited result. */
    on<TEvent = any>(
      event: string,
      handler: (event: TEvent, ctx: ExtensionContext) => unknown
    ): void;
    registerCommand(
      name: string,
      options: {
        description?: string;
        handler: (args: string, ctx: ExtensionCommandContext) => void | Promise<void>;
      }
    ): void;
    /** Tools visible to the LLM, built-in and extension-registered
     *  (docs/extensions.md 「pi.getAllTools()」). ask_user_question reads only
     *  `name` — to decide whether ANOTHER provider already ships the
     *  ask_user_question tool, in which case we stay out of the way. */
    getAllTools(): Array<{ name: string }>;
    registerTool(tool: ExtensionToolDefinition): void;
    registerShortcut(
      shortcut: string,
      options: {
        description?: string;
        handler: (ctx: ExtensionContext) => void | Promise<void>;
      }
    ): void;
    /** pi supports string flags (`--x value`) and boolean flags (`--x`). */
    registerFlag(
      name: string,
      options:
        | { description?: string; type: "string"; default?: string }
        | { description?: string; type: "boolean"; default?: boolean }
    ): void;
    getFlag(name: string): boolean | string | undefined;
    getActiveTools(): string[];
    setActiveTools(toolNames: string[]): void;
    appendEntry(customType: string, data?: unknown): void;
    /** Session-tree label (pi 1.5.0 types.d.ts:1301). `undefined` clears.
     *  Used by pipi-tree-nav's `/pipi-tree-label`. */
    setLabel(entryId: string, label: string | undefined): void;
    sendMessage(
      message: { customType: string; content: string; display: boolean },
      options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" }
    ): void;
    sendUserMessage(
      content: string,
      options?: { deliverAs?: "steer" | "followUp" }
    ): void;
  }

  /* ── 值导出：守卫在**运行时**用它们（pi 从自己的安装里解析真实包） ── */

  /** pi 的 token 估算（硬编码 4 字符 = 1 token，对中文至少低估 1.4 倍）。
   *  守卫只用 pi 的**口径**——算一个参考值做对比和兜底，绝不用它做夹取依据。 */
  export function estimateTokens(message: unknown): number;
  /** 会话消息 → LLM 消息；配合 serializeConversation 把上下文摊平成摘要输入。 */
  export function convertToLlm(messages: unknown[]): unknown[];
  /** LLM 消息 → 纯文本（`<user>`/`<assistant>` 分节），摘要的输入格式。 */
  export function serializeConversation(messages: unknown[]): string;
  /** 当前 agent home（`~/.pi/agent`）：守卫从这里读 settings.json 的压缩偏好。
   *  远端/WSL 上就是那台机器的 home，所以读到的永远是**本机**生效的配置。 */
  export function getAgentDir(): string;
  /** pi 的压缩默认值：`keepRecentTokens` 用来判断"会话太小，压了也没内容"。 */
  export const DEFAULT_COMPACTION_SETTINGS: {
    enabled: boolean;
    reserveTokens: number;
    keepRecentTokens: number;
  };
}
