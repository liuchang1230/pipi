/**
 * sdk-worker.ts — in-process pi agent backend (worker_thread).
 *
 * One worker hosts ALL local SDK tabs. The expensive global infrastructure
 * (ModelRuntime / DefaultResourceLoader / SettingsManager — ~1.1s import +
 * model registry) is created ONCE; each tab then only pays for an
 * AgentSessionRuntime (~10-50ms). Compare: RPC backend spawns a full
 * `pi --mode rpc` child per tab (~1.9s).
 *
 * Protocol (parentPort messages):
 *   host → worker:
 *     { kind: "open",  tabId, cwd, agentDir, sessionPath?, continueRecent? }
 *     { kind: "cmd",   tabId, id?, cmd: RpcCommand }
 *     { kind: "ui",    tabId, response }        // extension_ui_response
 *     { kind: "close", tabId }
 *   worker → host:
 *     { kind: "ready" }
 *     { kind: "evt",   tabId, event }           // RPC-shaped event frame
 *     { kind: "resp",  tabId, resp }            // RPC response frame
 *     { kind: "ui",    tabId, req }             // extension_ui_request
 *     { kind: "log",   tag, msg }               // main process debug log
 *     { kind: "closed", tabId }
 *
 * Command handling mirrors upstream `runRpcMode`'s handleCommand switch
 * (dist/modes/rpc/rpc-mode.js) so behavior stays identical to the RPC
 * backend; events go through the same `toJsonEvent` mapping.
 */
import { parentPort } from "node:worker_threads";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { decideCmdRouting, queueAtCapacity } from "./sdk-queue";
import { localSessionDir } from "../pi-dirs";
import { DEGRADED_UI_MEMBERS, type ExtensionUiFrameSpec } from "../../shared/extension-ui";
import type { BackendState } from "../../shared/backend-state";

// --- Undici worker polyfill ------------------------------------------------
// undici 8.x (a pi-coding-agent dep) reads `markAsUncloneable` off
// node:worker_threads at load time and assigns it to webidl.util without a
// fallback (undici/lib/web/webidl/index.js). Electron's bundled Node (20.x)
// does not export it, so `new CacheStorage()` throws "markAsUncloneable is
// not a function" and kills the worker. The SDK is imported dynamically BELOW
// so this patch runs first (ESM static imports would evaluate the SDK before
// this block executes).
{
  const require = createRequire(import.meta.url);
  try {
    const wt = require("node:worker_threads") as { markAsUncloneable?: unknown };
    if (typeof wt.markAsUncloneable !== "function") {
      wt.markAsUncloneable = (() => {}) as never;
    }
  } catch {
    // Non-fatal: if the patch fails the worker startup error is more useful.
  }
}

// --- Native clipboard addon: keep it OUT of electron.exe -------------------
// pi's SDK eagerly require()s the `@mariozechner/clipboard` N-API addon at
// import time (dist/utils/clipboard-native.js) and it only ever serves pi's
// interactive TUI, which this backend never runs. Inside electron.exe the
// addon is a hard-crash vector: Windows Error Reporting recorded TWO access
// violations (0xc0000005 / BEX64) in `clipboard.win32-x64-msvc.node_unloaded`
// that killed the whole app — 2026-09-24 10:47:44 and 2026-09-25 08:45:19,
// both in instances that had this worker alive for 18-24h. A native crash in
// the main process logs nothing and closes every window at once, which is the
// "窗口闪退" users report. `worker.terminate()` (closeAllSdkSessions) is a
// second vector: it unloads the DLL from that thread.
//
// pi skips the addon when TERMUX_VERSION is set, so flip that flag for the
// duration of the import only (the module reads it once, at evaluation, and
// keeps `clipboard = null`). Restoring it immediately after keeps the lie out
// of the env our shell tools and child processes inherit. Verified: control
// import loads `clipboard.win32-x64-msvc.node`, guarded import loads nothing.
const prevTermuxVersion = process.env.TERMUX_VERSION;
process.env.TERMUX_VERSION = "pipi-sdk-worker";

// Dynamic import: the SDK pulls in undici which must see the patched
// worker_threads export above. (electron-vite keeps this as a runtime
// import of the external package.) The `finally` matters: if the import
// throws (a broken install, a missing optional dep) the flag must not stay
// flipped — it is read as "we are running under Termux" by everything else
// in this process.
const sdk = await (async () => {
  try {
    return await import("@earendil-works/pi-coding-agent");
  } finally {
    if (prevTermuxVersion === undefined) delete process.env.TERMUX_VERSION;
    else process.env.TERMUX_VERSION = prevTermuxVersion;
  }
})();

const {
  ModelRuntime,
  SettingsManager,
  SessionManager,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createAgentSessionFromServices,
  initTheme,
} = sdk as typeof import("@earendil-works/pi-coding-agent");
type AgentSessionRuntime = import("@earendil-works/pi-coding-agent").AgentSessionRuntime;
type ModelRuntimeT = import("@earendil-works/pi-coding-agent").ModelRuntime;
type SessionManagerT = import("@earendil-works/pi-coding-agent").SessionManager;
type SettingsManagerT = import("@earendil-works/pi-coding-agent").SettingsManager;

/** Strip the `partial` delta from message_update events (mirrors upstream
 *  toJsonEvent so RPC-shaped frames stay byte-identical). */
function toJsonEvent(event: unknown): unknown {
  if ((event as { type?: string }).type !== "message_update") return event;
  const assistantMessageEvent = (event as { assistantMessageEvent?: unknown }).assistantMessageEvent;
  if (!assistantMessageEvent || !("partial" in (assistantMessageEvent as Record<string, unknown>))) {
    return { type: "message_update", assistantMessageEvent };
  }
  const { partial: _partial, ...deltaEvent } = assistantMessageEvent as Record<string, unknown> & { partial?: unknown };
  return { type: "message_update", assistantMessageEvent: deltaEvent };
}

interface OpenRequest {
  kind: "open";
  tabId: string;
  cwd: string;
  agentDir: string;
  sessionPath?: string;
  continueRecent?: boolean;
  /** App-level approval policy for this worker's own process.env, applied by
   *  openTab (the pipi-approval-gate extension reads it there). */
  policyEnv?: Record<string, string>;
  /** 员工会话（ADR 0033）：把员工 agentDir 的 memory/*.md 机械注入本轮上下文
   *  （一条 display:false 的 custom_message——参与 LLM、不进转录显示）。
   *  「会话开始先读记忆」从人设文本升级为系统保证：模型不用记得去读。 */
  memoryContext?: string;
}
interface CmdRequest {
  kind: "cmd";
  tabId: string;
  cmd: Record<string, unknown>;
}
interface UiResponseRequest {
  kind: "ui";
  tabId: string;
  response: Record<string, unknown>;
}
interface CloseRequest {
  kind: "close";
  tabId: string;
}
interface WarmRequest {
  kind: "warm";
  agentDir: string;
}
type HostMessage = OpenRequest | CmdRequest | UiResponseRequest | CloseRequest | WarmRequest;

// --- Shared global infrastructure (created once) ---------------------------

const runtimes = new Map<string, ModelRuntimeT>();
const initPromises = new Map<string, Promise<void>>();

async function ensureSharedInfra(agentDir: string): Promise<void> {
  let initPromise = initPromises.get(agentDir);
  if (!initPromise) {
    initPromise = (async () => {
      const runtime = await ModelRuntime.create({
        authPath: join(agentDir, "auth.json"),
        modelsPath: join(agentDir, "models.json"),
        modelsStorePath: join(agentDir, "models-store.json"),
      });
      runtimes.set(agentDir, runtime);
      // Warm the model registry so get_available_models is instant later.
      void runtime.refresh({ signal: AbortSignal.timeout(15_000) }).catch(() => {});
      // Theme singleton: extensions call
      // theme.fg(...) via the global Proxy, which throws "Cannot read
      // properties of undefined (reading 'fg')" unless initTheme() ran.
      // RPC mode gets this from main.js; the SDK worker must do it itself.
      const settings = SettingsManager.create(process.cwd(), agentDir);
      try {
        initTheme(settings.getTheme());
      } catch (e) {
        console.error("[sdk-worker] initTheme failed:", e instanceof Error ? e.message : String(e));
      }
    })().catch((e) => {
      // Failed infra must not poison every later open: reset so the next
      // open retries instead of failing forever.
      runtimes.delete(agentDir);
      // Allow a later tab to retry after a transient initialization failure.
      if (initPromises.get(agentDir) === initPromise) initPromises.delete(agentDir);
      throw e;
    });
    initPromises.set(agentDir, initPromise);
  }
  await initPromise;
}

// --- Per-tab session --------------------------------------------------------

interface TabSession {
  tabId: string;
  runtime: AgentSessionRuntime;
  session: AgentSessionRuntime["session"];
  unsubscribe: () => void;
  pendingUi: Map<string, (r: Record<string, unknown>) => void>;
  closing: boolean;
}

const tabs = new Map<string, TabSession>();

/** Commands that arrived while a tab was still opening (boot-time
 *  get_messages/get_state from the renderer, or an early user prompt).
 *  Replayed FIFO once the session is registered — without this the worker
 *  answers "Tab session not found" and the first prompt is silently lost. */
const openingCmds = new Map<string, HostMessage[]>();

/** Degraded members already reported. Module scope, not per bound context:
 *  a rebind (reload / switch_session) rebuilds the UI context, and re-logging
 *  the same member every reload is noise, not information. One line per member
 *  per worker process is what docs/adr/0006 promises. */
const announcedDegraded = new Set<string>();

function post(m: unknown): void {
  parentPort?.postMessage(m);
}

/** Replicate upstream createExtensionUIContext (rpc-mode.js). */
function createExtensionUIContext(ts: TabSession) {
  // Degraded members (docs/adr/0006-extension-ui-surface.md) are no-ops on BOTH
  // backends: the remote one is the user's own `pi --mode rpc`, which does not
  // transport them either. Say so once per member per process instead of
  // pretending the extension's call did something — this is the only place
  // where "we silently dropped it" can be observed at all.
  const degraded = (name: string, why?: string) => {
    if (announcedDegraded.has(name)) return;
    announcedDegraded.add(name);
    const member = DEGRADED_UI_MEMBERS.find((m) => m.name === name);
    post({ kind: "log", tag: "extension-ui", msg: `degraded ui.${name}: ${why ?? member?.why ?? "not supported"}` });
  };
  /** One extension-UI frame. Field names are pinned by shared/extension-ui.ts
   *  so both backends produce the identical shape (a local tab's widget used to
   *  arrive as `widgetContent` and was dropped silently on remote). */
  const postUi = (spec: ExtensionUiFrameSpec) => {
    post({ kind: "ui", tabId: ts.tabId, req: { type: "extension_ui_request", id: randomUUID(), ...spec } });
  };
  const dialog = (opts: { signal?: AbortSignal; timeout?: number } | undefined, defaultValue: unknown, request: Record<string, unknown>, parse: (r: Record<string, unknown>) => unknown) => {
    if (opts?.signal?.aborted) return Promise.resolve(defaultValue);
    const id = randomUUID();
    return new Promise((resolve) => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        opts?.signal?.removeEventListener("abort", onAbort);
        ts.pendingUi.delete(id);
      };
      const onAbort = () => {
        cleanup();
        resolve(defaultValue);
      };
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts?.timeout) {
        timeoutId = setTimeout(() => {
          cleanup();
          resolve(defaultValue);
        }, opts.timeout);
      }
      ts.pendingUi.set(id, (response) => {
        cleanup();
        resolve(parse(response));
      });
      post({ kind: "ui", tabId: ts.tabId, req: { type: "extension_ui_request", id, ...request } });
    });
  };
  return {
    get theme() {
      // Extensions read ctx.ui.theme (theme.fg(...) etc.). initTheme
      // stores the resolved theme on globalThis under this symbol; return it
      // so extensions see the SAME theme instance the worker initialized.
      const t = (globalThis as Record<symbol, unknown>)[
        Symbol.for("@earendil-works/pi-coding-agent:theme")
      ] as Record<string, unknown> | undefined;
      if (t) return t;
      // Fallback: never throw — a permissive identity-ish shim keeps extension
      // startup alive even if initTheme failed.
      return new Proxy({}, { get: () => (s: string) => s });
    },
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Theme switching not supported in SDK backend" }),
    select: (title: string, options: string[], opts?: { signal?: AbortSignal; timeout?: number }) =>
      dialog(opts, undefined, { method: "select", title, options, timeout: opts?.timeout }, (r) =>
        "cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
      ),
    confirm: (title: string, message: string, opts?: { signal?: AbortSignal; timeout?: number }) =>
      dialog(opts, false, { method: "confirm", title, message, timeout: opts?.timeout }, (r) =>
        "cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false,
      ),
    input: (title: string, placeholder: string, opts?: { signal?: AbortSignal; timeout?: number }) =>
      dialog(opts, undefined, { method: "input", title, placeholder, timeout: opts?.timeout }, (r) =>
        "cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
      ),
    notify: (message: string, type?: "info" | "warning" | "error") => {
      postUi({ method: "notify", message, notifyType: type });
    },
    onTerminalInput: () => {
      degraded("onTerminalInput");
      return () => {};
    },
    setStatus: (key: string, text: string | undefined) => {
      postUi({ method: "setStatus", statusKey: key, statusText: text });
    },
    setTitle: (title: string) => {
      postUi({ method: "setTitle", title });
    },
    editor: (title: string, prefill: string) =>
      dialog(undefined, undefined, { method: "editor", title, prefill }, (r) =>
        "cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined,
      ),
    setEditorText: (text: string) => {
      postUi({ method: "set_editor_text", text });
    },
    pasteToEditor: (text: string) => {
      // Same fallback as upstream rpc-mode: paste handling is TUI-only.
      postUi({ method: "set_editor_text", text });
    },
    getEditorText: () => {
      degraded("getEditorText");
      return "";
    },
    custom: async () => {
      degraded("custom");
      return undefined;
    },
    setWorkingMessage: () => degraded("setWorkingMessage"),
    setWorkingVisible: () => degraded("setWorkingVisible"),
    setWorkingIndicator: () => degraded("setWorkingIndicator"),
    setHiddenThinkingLabel: () => degraded("setHiddenThinkingLabel"),
    setWidget: (key: string, content: unknown, options?: { placement?: "aboveEditor" | "belowEditor" }) => {
      // Only string arrays cross the JSON seam; a component factory is a
      // function and cannot. Placement defaults to aboveEditor, like pi.
      if (content === undefined || Array.isArray(content)) {
        const lines = content as string[] | undefined;
        postUi({ method: "setWidget", widgetKey: key, widgetLines: lines, widgetPlacement: options?.placement });
      } else {
        // Not a member name (setWidget IS supported) but a variant of it: the
        // factory overload cannot cross the seam either, so say which one.
        degraded("setWidget(component)", "组件工厂：跨 JSON seam 送不过去（只有字符串数组能过）");
      }
    },
    setToolStatus: () => {},
    setToolsExpanded: () => {},
    getToolsExpanded: () => false,
    // setFooter/setHeader: upstream rpc-mode implements them as silent no-ops
    // (rpc-mode.js:137,140) and the runner does NOT fill missing members from
    // noOpUIContext (runner.js:270) — omitting them here made the extension
    // handler THROW, which skips the rest of that handler (so the setStatus on
    // the next line never ran) while the remote tab was merely quiet.
    setFooter: () => degraded("setFooter"),
    setHeader: () => degraded("setHeader"),
    addAutocompleteProvider: () => degraded("addAutocompleteProvider"),
    setEditorComponent: () => degraded("setEditorComponent"),
    getEditorComponent: () => {
      degraded("getEditorComponent");
      return undefined;
    },
  };
}

async function rebindSession(ts: TabSession): Promise<void> {
  const session = ts.runtime.session;
  // NOTE: the event subscription was already installed by openTab before
  // opened was signaled; re-binding must NOT re-subscribe (that would leak
  // the previous subscription and double-post every frame).
  if (ts.session !== session) {
    ts.unsubscribe();
    ts.session = session;
    ts.unsubscribe = session.subscribe((event) => {
      try {
        post({ kind: "evt", tabId: ts.tabId, event: toJsonEvent(event) });
      } catch (e) {
        // A non-cloneable or malformed event must not kill the worker (and with
        // it every local tab). RPC mode isolates per tab; here log and drop.
        console.error(`[sdk-worker] event post failed for ${ts.tabId}:`, e instanceof Error ? e.message : String(e));
      }
    });
  }
  await session.bindExtensions({
    uiContext: createExtensionUIContext(ts) as never,
    mode: "rpc",
    commandContextActions: {
      waitForIdle: () => session.waitForIdle(),
      newSession: async (options?: { parentSession?: string }) => ts.runtime.newSession(options),
      fork: async (entryId: string, forkOptions?: { position?: "at" | "after" }) => {
        const result = await ts.runtime.fork(entryId, forkOptions);
        return { cancelled: result.cancelled };
      },
      navigateTree: async (targetId: string, options?: { summarize?: string; customInstructions?: string; replaceInstructions?: string; label?: string }) => {
        const result = (await session.navigateTree(targetId, {
          summarize: options?.summarize,
          customInstructions: options?.customInstructions,
          replaceInstructions: options?.replaceInstructions,
          label: options?.label,
        })) as { cancelled?: boolean };
        return { cancelled: result.cancelled };
      },
      switchSession: async (sessionPath: string, options?: Record<string, unknown>) => ts.runtime.switchSession(sessionPath, options),
      reload: async () => {
        await session.reload();
      },
    },
    shutdownHandler: () => {
      // Not used: app owns shutdown per-tab via "close".
    },
    onError: (err: { extensionPath?: string; event?: string; error?: string }) => {
      post({ kind: "evt", tabId: ts.tabId, event: { type: "extension_error", extensionPath: err.extensionPath, event: err.event, error: err.error } });
    },
  });
}

// --- Command handling (mirrors upstream rpc-mode.js handleCommand) ----------

interface RpcResp {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

function success(id: string | undefined, command: string, data?: unknown): RpcResp {
  return data === undefined ? { id, type: "response", command, success: true } : { id, type: "response", command, success: true, data };
}
function error(id: string | undefined, command: string, message: string): RpcResp {
  return { id, type: "response", command, success: false, error: message };
}

async function handleCommand(ts: TabSession, command: Record<string, unknown>): Promise<RpcResp | undefined> {
  const id = command.id as string | undefined;
  const session = ts.session;
  switch (command.type) {
    case "prompt": {
      let preflightSucceeded = false;
      void session
        .prompt(command.message as string, {
          images: command.images as never,
          streamingBehavior: command.streamingBehavior as never,
          source: "rpc",
          preflightResult: (didSucceed: boolean) => {
            if (didSucceed) {
              preflightSucceeded = true;
              post({ kind: "resp", tabId: ts.tabId, resp: success(id, "prompt") });
            }
          },
        })
        .catch((e: Error) => {
          if (!preflightSucceeded) {
            post({ kind: "resp", tabId: ts.tabId, resp: error(id, "prompt", e.message) });
          }
        });
      return undefined;
    }
    case "steer":
      await session.steer(command.message as string, command.images as never);
      return success(id, "steer");
    case "follow_up":
      await session.followUp(command.message as string, command.images as never);
      return success(id, "follow_up");
    case "abort":
      await session.abort();
      return success(id, "abort");
    case "new_session": {
      const options = command.parentSession ? { parentSession: command.parentSession as string } : undefined;
      const result = await ts.runtime.newSession(options);
      if (!result.cancelled) await rebindSession(ts);
      return success(id, "new_session", result);
    }
    case "get_state": {
      // 形状由 shared/backend-state.ts 钉住：多一个字段/改一个字段名 = 编译错。
      const state: BackendState = {
        model: session.model,
        thinkingLevel: session.thinkingLevel,
        isStreaming: session.isStreaming,
        isCompacting: session.isCompacting,
        steeringMode: session.steeringMode,
        followUpMode: session.followUpMode,
        sessionFile: session.sessionFile,
        sessionId: session.sessionId,
        sessionName: session.sessionName,
        autoCompactionEnabled: session.autoCompactionEnabled,
        messageCount: session.messages.length,
        pendingMessageCount: session.pendingMessageCount,
        // Surface pi's restore failure (e.g. "Could not restore model p/m —
        // no auth") so the chat view can warn instead of silently showing the
        // fallback default model while the TUI prints a banner for the same
        // session. Frontend clears it on the next get_state without the flag.
        modelFallbackMessage: ts.runtime.modelFallbackMessage,
      };
      return success(id, "get_state", state);
    }
    case "set_model": {
      const models = session.modelRuntime.getAvailableSnapshot();
      const model = models.find((m) => m.provider === command.provider && m.id === command.modelId);
      if (!model) return error(id, "set_model", `Model not found: ${command.provider}/${command.modelId}`);
      await session.setModel(model);
      return success(id, "set_model", model);
    }
    case "cycle_model": {
      const result = await session.cycleModel();
      return success(id, "cycle_model", result ?? null);
    }
    case "get_available_models":
      return success(id, "get_available_models", { models: session.modelRuntime.getAvailableSnapshot() });
    case "set_thinking_level":
      session.setThinkingLevel(command.level as never);
      return success(id, "set_thinking_level");
    case "cycle_thinking_level": {
      const level = session.cycleThinkingLevel();
      return success(id, "cycle_thinking_level", level ? { level } : null);
    }
    case "get_available_thinking_levels":
      return success(id, "get_available_thinking_levels", { levels: session.getAvailableThinkingLevels() });
    case "set_steering_mode":
      session.setSteeringMode(command.mode as never);
      return success(id, "set_steering_mode");
    case "set_follow_up_mode":
      session.setFollowUpMode(command.mode as never);
      return success(id, "set_follow_up_mode");
    case "compact": {
      const result = await session.compact(command.customInstructions as string | undefined);
      return success(id, "compact", result);
    }
    case "set_auto_compaction":
      session.setAutoCompactionEnabled(command.enabled as boolean);
      return success(id, "set_auto_compaction");
    case "set_auto_retry":
      session.setAutoRetryEnabled(command.enabled as boolean);
      return success(id, "set_auto_retry");
    case "abort_retry":
      session.abortRetry();
      return success(id, "abort_retry");
    case "bash": {
      const eventResult = await session.extensionRunner.emitUserBash({
        type: "user_bash",
        command: command.command as string,
        excludeFromContext: (command.excludeFromContext as boolean) ?? false,
        cwd: session.sessionManager.getCwd(),
      });
      if (eventResult?.result) {
        session.recordBashResult(command.command as string, eventResult.result, { excludeFromContext: command.excludeFromContext as boolean | undefined });
        return success(id, "bash", eventResult.result);
      }
      const result = await session.executeBash(command.command as string, undefined, {
        excludeFromContext: command.excludeFromContext as boolean | undefined,
        id,
        operations: eventResult?.operations,
      });
      return success(id, "bash", result);
    }
    case "abort_bash":
      session.abortBash();
      return success(id, "abort_bash");
    case "get_session_stats":
      return success(id, "get_session_stats", session.getSessionStats());
    case "export_html": {
      const path = await session.exportToHtml(command.outputPath as string | undefined);
      return success(id, "export_html", { path });
    }
    case "switch_session": {
      const result = await ts.runtime.switchSession(command.sessionPath as string);
      if (!result.cancelled) await rebindSession(ts);
      return success(id, "switch_session", result);
    }
    case "fork": {
      const result = await ts.runtime.fork(command.entryId as string);
      if (!result.cancelled) await rebindSession(ts);
      return success(id, "fork", { text: result.selectedText, cancelled: result.cancelled });
    }
    case "clone": {
      const leafId = session.sessionManager.getLeafId();
      if (!leafId) return error(id, "clone", "Cannot clone session: no current entry selected");
      const result = await ts.runtime.fork(leafId, { position: "at" });
      if (!result.cancelled) await rebindSession(ts);
      return success(id, "clone", { cancelled: result.cancelled });
    }
    case "get_fork_messages":
      return success(id, "get_fork_messages", { messages: session.getUserMessagesForForking() });
    case "get_entries": {
      const sessionManager = session.sessionManager;
      let entries = sessionManager.getEntries();
      if (command.since !== undefined) {
        const sinceIndex = entries.findIndex((e) => e.id === command.since);
        if (sinceIndex === -1) return error(id, "get_entries", `Entry not found: ${command.since}`);
        entries = entries.slice(sinceIndex + 1);
      }
      return success(id, "get_entries", { entries, leafId: sessionManager.getLeafId() });
    }
    case "get_tree":
      return success(id, "get_tree", { tree: session.sessionManager.getTree(), leafId: session.sessionManager.getLeafId() });
    // Native session-tree navigation. Equivalent to the /tree extension
    // bridge (ctx.navigateTree) but WITHOUT routing through the prompt
    // channel: navigateTree() is an internal session operation, so nothing
    // is recorded as a user message and no agent turn is started — the
    // chat just lands at the target position and waits for user input.
    case "navigate_tree": {
      const entryId = command.entryId as string | undefined;
      if (!entryId) return error(id, "navigate_tree", "entryId is required");
      try {
        const result = await session.navigateTree(entryId, {
          summarize: command.summarize as boolean | undefined,
          customInstructions: command.customInstructions as string | undefined,
          replaceInstructions: command.replaceInstructions as boolean | undefined,
          label: command.label as string | undefined,
        });
        return success(id, "navigate_tree", result);
      } catch (e) {
        return error(id, "navigate_tree", e instanceof Error ? e.message : String(e));
      }
    }
    case "get_last_assistant_text":
      return success(id, "get_last_assistant_text", { text: session.getLastAssistantText() });
    // 会话树标签（pi 的 label 条目；终端 /tree 里是 Shift+L）。上游 RPC 没有这个命令，
    // 远端 / WSL 走 pipi-tree-nav.ts 里的 `/pipi-tree-label`（pi.setLabel）。
    case "set_label": {
      const entryId = command.entryId as string | undefined;
      if (!entryId) return error(id, "set_label", "entryId is required");
      const raw = typeof command.label === "string" ? command.label.trim() : "";
      try {
        session.sessionManager.appendLabelChange(entryId, raw || undefined);
        return success(id, "set_label");
      } catch (e) {
        return error(id, "set_label", e instanceof Error ? e.message : String(e));
      }
    }
    case "set_session_name": {
      const name = (command.name as string).trim();
      if (!name) return error(id, "set_session_name", "Session name cannot be empty");
      session.setSessionName(name);
      return success(id, "set_session_name");
    }
    case "get_messages":
      return success(id, "get_messages", { messages: session.messages });
    case "get_commands": {
      const commands: Array<Record<string, unknown>> = [];
      for (const command of session.extensionRunner.getRegisteredCommands()) {
        commands.push({ name: command.invocationName, description: command.description, source: "extension", sourceInfo: command.sourceInfo });
      }
      for (const template of session.promptTemplates) {
        commands.push({ name: template.name, description: template.description, source: "prompt", sourceInfo: template.sourceInfo });
      }
      for (const skill of session.resourceLoader.getSkills().skills) {
        commands.push({ name: `skill:${skill.name}`, description: skill.description, source: "skill", sourceInfo: skill.sourceInfo });
      }
      return success(id, "get_commands", { commands });
    }
    case "reload": {
      await session.reload();
      return success(id, "reload");
    }
    default:
      return error(id, String(command.type ?? "unknown"), `Unknown command: ${command.type}`);
  }
}

// --- Open / close -----------------------------------------------------------

// Tabs being opened right now (registered only after infra init completes).
// A "close" arriving while an open is in flight sets a tombstone so the open
// disposes its session instead of leaking a live runtime that cross-wires
// ghost events if the tabId is reused.
const opening = new Map<string, { cancelled: boolean }>();

async function openTab(req: OpenRequest): Promise<void> {
  const startedAt = performance.now();
  const inflight = { cancelled: false };
  opening.set(req.tabId, inflight);
  // The worker is long-lived and process.env is a per-thread copy: apply the
  // approval policy on every open so a settings change takes effect for new
  // sessions without respawning the worker. The sub-agent model pin and the
  // curated packages no longer travel here — they live in pi's own
  // settings.json, which the SDK reads itself (ADR 0013).
  if (req.policyEnv) Object.assign(process.env, req.policyEnv);
  try {
    const infraStartedAt = performance.now();
    await ensureSharedInfra(req.agentDir);
    const infraMs = performance.now() - infraStartedAt;

    const sessionStartedAt = performance.now();
    // SessionManager defaults to ~/.pi/agent/sessions. Pass the profile's
    // session directory explicitly so SDK tabs do not resume another profile.
    const sessionDir = localSessionDir(req.agentDir, req.cwd);
    const sessionManager = req.sessionPath
      ? SessionManager.open(req.sessionPath, sessionDir, req.cwd)
      : req.continueRecent
        ? SessionManager.continueRecent(req.cwd, sessionDir)
        : SessionManager.create(req.cwd, sessionDir);
    const sessionMs = performance.now() - sessionStartedAt;

    const servicesStartedAt = performance.now();
    const createRuntime = async ({ cwd, agentDir, sessionManager: sm }: { cwd: string; agentDir: string; sessionManager: SessionManagerT }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime: runtimes.get(agentDir)!,
        // ModelRuntime is cached per agentDir so models/auth never cross profiles.
        // NOTE: agent-session-services creates its own per-cwd DefaultResource
        // Loader (the resourceLoader key is not honored) — that is correct for
        // project-scoped skills/prompts/settings, so we only share ModelRuntime.
      });
      const created = await createAgentSessionFromServices({ services, sessionManager: sm });
      return { ...created, services, diagnostics: services.diagnostics };
    };

    const runtime = await createAgentSessionRuntime(createRuntime, {
      cwd: req.cwd,
      agentDir: req.agentDir,
      sessionManager,
    });
    const servicesMs = performance.now() - servicesStartedAt;

    if (inflight.cancelled) {
      // Closed while opening: dispose immediately, don't register.
      try {
        await runtime.dispose();
      } catch {
        /* best effort */
      }
      post({ kind: "closed", tabId: req.tabId });
      return;
    }

    const ts: TabSession = {
      tabId: req.tabId,
      runtime,
      session: runtime.session,
      unsubscribe: () => {},
      pendingUi: new Map(),
      closing: false,
    };
    tabs.set(req.tabId, ts);
    // 员工记忆机械加载：追加一条隐藏的 custom_message（参与 LLM 上下文，不进
    // TUI/转录显示）。订阅已装好，排队重放的 prompt 在这条之后——记忆永远
    // 在对话前。预算（单文件 4KB / 总 16KB）由 host 侧拼装时执行，这里只落盘。
    if (req.memoryContext) {
      try {
        sessionManager.appendCustomMessageEntry("pipi-employee-memory", req.memoryContext, false);
      } catch (e) {
        console.error(`[sdk-worker] memory context append failed for ${req.tabId}:`, e instanceof Error ? e.message : String(e));
      }
    }
    const bindStartedAt = performance.now();
    // Fast path: install the event subscription synchronously (no extension
    // loading) and signal opened IMMEDIATELY so history renders while
    // extensions bind in the background. bindExtensions is safe to defer:
    // prompt() works without it (extensions only add tools/handlers) and the
    // session_start frames now flow through the already-installed subscription.
    ts.unsubscribe = ts.session.subscribe((event) => {
      try {
        post({ kind: "evt", tabId: ts.tabId, event: toJsonEvent(event) });
      } catch (e) {
        console.error(`[sdk-worker] event post failed for ${ts.tabId}:`, e instanceof Error ? e.message : String(e));
      }
    });
    // Replay commands that arrived while this tab was still opening (an
    // early prompt must not be lost; the renderer's boot-time get_messages
    // also benefits). Runs AFTER the event subscription is installed so a
    // replayed prompt's streamed events reach the renderer. handleCommand is
    // async but each replays independently, like normal post-registration
    // traffic.
    const queued = openingCmds.get(req.tabId);
    if (queued) {
      openingCmds.delete(req.tabId);
      for (const q of queued) {
        if (q.kind !== "cmd") continue;
        void handleCommand(ts, q.cmd)
          .then((resp) => {
            if (resp) post({ kind: "resp", tabId: req.tabId, resp });
          })
          .catch((e: Error) => {
            post({ kind: "resp", tabId: req.tabId, resp: error(q.cmd.id as string | undefined, String(q.cmd.type ?? "unknown"), e.message) });
          });
      }
    }
    void (async () => {
      try {
        await rebindSession(ts);
      } catch (e) {
        console.error(`[sdk-worker] background bind failed for ${ts.tabId}:`, e instanceof Error ? e.message : String(e));
        post({ kind: "evt", tabId: ts.tabId, event: { type: "extension_error", extensionPath: undefined, event: "bind", error: e instanceof Error ? e.message : String(e) } });
      }
    })();
    const bindMs = performance.now() - bindStartedAt;
    console.info(`[sdk/open] tab=${req.tabId} total=${(performance.now() - startedAt).toFixed(0)}ms infra=${infraMs.toFixed(0)}ms session=${sessionMs.toFixed(0)}ms runtime-services=${servicesMs.toFixed(0)}ms bind-queued=${bindMs.toFixed(0)}ms`);
    post({ kind: "opened", tabId: req.tabId });
  } finally {
    opening.delete(req.tabId);
    // The open was cancelled/failed — the tab never registered. Fail any
    // queued commands honestly instead of leaving them hanging forever.
    const queued = openingCmds.get(req.tabId);
    if (queued) {
      openingCmds.delete(req.tabId);
      for (const q of queued) {
        if (q.kind !== "cmd") continue;
        post({ kind: "resp", tabId: req.tabId, resp: error(q.cmd.id as string | undefined, String(q.cmd.type ?? "unknown"), "Tab session not found") });
      }
    }
  }
}

async function closeTab(tabId: string): Promise<void> {
  const inflight = opening.get(tabId);
  if (inflight) {
    inflight.cancelled = true;
    return;
  }
  const ts = tabs.get(tabId);
  if (!ts) return;
  ts.closing = true;
  try {
    ts.unsubscribe();
    await ts.runtime.dispose();
  } catch {
    /* best effort */
  }
  tabs.delete(tabId);
  post({ kind: "closed", tabId });
}

// --- Message loop -----------------------------------------------------------

parentPort?.on("message", (msg: HostMessage) => {
  if (msg.kind === "warm") {
    void ensureSharedInfra(msg.agentDir).catch((e) => {
      console.error("[sdk-worker] warm failed:", e instanceof Error ? e.message : String(e));
    });
    return;
  }
  if (msg.kind === "open") {
    void openTab(msg).catch((e) => post({ kind: "opened", tabId: msg.tabId, error: e instanceof Error ? e.message : String(e) }));
    return;
  }
  if (msg.kind === "close") {
    void closeTab(msg.tabId);
    return;
  }
  if (msg.kind === "ui") {
    const ts = tabs.get(msg.tabId);
    const pending = ts?.pendingUi.get((msg.response as { id?: string }).id ?? "");
    if (pending) {
      ts!.pendingUi.delete((msg.response as { id?: string }).id ?? "");
      pending(msg.response);
    }
    return;
  }
  if (msg.kind === "cmd") {
    const ts = tabs.get(msg.tabId);
    const route = decideCmdRouting({
      registered: !!ts,
      closing: !!ts?.closing,
      opening: opening.has(msg.tabId),
    });
    if (route === "queue") {
      // Tab still opening — queue instead of dropping (the renderer's
      // boot-time get_messages/get_state and an early prompt would
      // otherwise be lost to "Tab session not found").
      const list = openingCmds.get(msg.tabId);
      if (list) {
        if (queueAtCapacity(list.length)) {
          post({ kind: "resp", tabId: msg.tabId, resp: error(msg.cmd.id as string | undefined, String(msg.cmd.type ?? "unknown"), "command queue overflow") });
        } else {
          list.push(msg);
        }
      } else {
        openingCmds.set(msg.tabId, [msg]);
      }
      return;
    }
    if (route === "drop") {
      post({ kind: "resp", tabId: msg.tabId, resp: error(msg.cmd.id as string | undefined, String(msg.cmd.type ?? "unknown"), "Tab session not found") });
      return;
    }
    // route === "run" ⇒ the tab is registered and not closing; the routing
    // helper can't narrow `ts` for us (separate function call), assert here.
    const tsRegistered = ts!;
    void handleCommand(tsRegistered, msg.cmd)
      .then((resp) => {
        if (resp) post({ kind: "resp", tabId: msg.tabId, resp });
      })
      .catch((e: Error) => {
        post({ kind: "resp", tabId: msg.tabId, resp: error(msg.cmd.id as string | undefined, String(msg.cmd.type ?? "unknown"), e.message) });
      });
    return;
  }
});

// Signal readiness as soon as the script is loaded (infra init is async and
// reported via the first "opened" — SdkHost waits for that before routing).
post({ kind: "ready" });
