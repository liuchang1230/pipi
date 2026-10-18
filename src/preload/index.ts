import { contextBridge, ipcRenderer } from "electron";
import type { ModelEditorSpec, ProviderEditorConfig } from "../shared/model-config-types";
import type { ApprovalSettings } from "../shared/approval";
import type { PiDrift } from "../shared/pi-drift";
import type { TreePageRequest, TreePageResult } from "../shared/session-page";
import type { WebSearchStatus } from "../shared/search-presets";
import type { ControlSignal } from "../shared/extension-ui";
import type { SubagentToolsSettings } from "../shared/subagent-tools";
import type { CapabilityReport } from "../shared/capabilities";

export interface FileReadResult {
  content: string;
  bytes: number;
  isBinary: boolean;
  truncated?: boolean;
  image?: { mimeType: string; base64: string };
  error?: string;
}

export interface FileMentionResult {
  files: Array<{ path: string; type: "file" | "directory" }>;
  error?: string;
}

export type FileOpResult = { ok: true } | { ok: false; error: string };

export interface TabSummary {
  id: string;
  kind: "agent" | "connection";
  cwd: string;
  sessionPath?: string;
  title: string;
  isRemote?: boolean;
  remoteKey?: string;
  remoteHost?: string;
  remoteUser?: string;
  remotePort?: number;
  /** Remote profile's agentDir override (model-sync scoping / history keys). */
  remoteAgentDir?: string;
  /** Whether this tab runs the pi TUI (local tabs always; remote unless startPi:false). */
  pi: boolean;
  isWsl?: boolean;
  wslDistro?: string;
  /** Project directory for remote/WSL tabs ("where this session runs").
   *  `cwd` is the LOCAL path for those tabs, so this is the only field that
   *  can label a session with its project. */
  remoteDir?: string;
  /** rpc = headless ChatPane (remote/WSL); sdk = in-process ChatPane (local);
   *  pty = terminal view (the default for new tabs). */
  mode?: "rpc" | "sdk" | "pty";
  /** Connection shell tabs only: "ready" after the remote shell confirmed,
   *  "failed" when ssh exited before that. */
  sshState?: "ready" | "failed";
  /** RPC remote tabs only: true once pi actually booted and answered get_state
   *  — the sidebar must not call a server "connected" just because a tab
   *  exists (a session stuck at auth has a tab but no working pi). */
  remoteReady?: boolean;
}

export interface SessionListItem {
  path: string;
  sessionId: string;
  mtime: number;
  size: number;
  messageCount: number;
  firstMessage: string;
  name: string | null;
}

export interface RemoteSessionListResult {
  sessions: SessionListItem[];
  error?: string;
  diagnostics?: {
    resolvedCwd: string;
    sessionDir: string;
    fileCount: number;
  };
}

export interface ModelConfigItem {
  id: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  model: string;
  provider?: string;
  availableModels?: string[];
  contextWindow?: number;
  maxTokens?: number;
  providerConfig?: ProviderEditorConfig;
  modelSpecs?: Record<string, ModelEditorSpec>;
  createdAt: number;
  updatedAt: number;
}

export interface RemoteTarget {
  host: string;
  user: string;
  port?: number;
  path?: string;
  password?: string;
  agentDir?: string;
}

export interface WslTarget {
  distro: string;
  path?: string;
}

/** Connection target for a remote/WSL operation: a live tab id (string, the
 *  historical form) or an explicit connection profile. The profile form lets
 *  file + session reads work without a connection tab existing at all. */
export type IpcTargetRef = string | { tabId?: string; remote?: RemoteTarget; wsl?: WslTarget };

export interface TargetPayload {
  tabId?: string;
  remote?: RemoteTarget;
  wsl?: WslTarget;
}

/** Normalize a target ref into the object shape main's handlers read. */
const targetPayload = (target?: IpcTargetRef): TargetPayload =>
  typeof target === "string" ? { tabId: target } : target ?? {};

const api = {
  // --- Tabs / terminal ---
  tab: {
    create: (opts: { cwd: string; sessionPath?: string; continueRecent?: boolean; title?: string; remote?: { host: string; user: string; port?: number; path?: string; password?: string; startPi?: boolean; agentDir?: string }; wsl?: { distro: string; path?: string } }): Promise<string> =>
      ipcRenderer.invoke("tab:create", opts),
    close: (id: string): Promise<boolean> => ipcRenderer.invoke("tab:close", id),
    activate: (id: string): Promise<boolean> => ipcRenderer.invoke("tab:activate", id),
    write: (id: string, data: string): Promise<boolean> => ipcRenderer.invoke("tab:write", id, data),
    /** Hot path for keystrokes: one-way IPC avoids one Promise/IPC reply per key. */
    writeInput: (id: string, data: string): void => ipcRenderer.send("tab:input", id, data),
    resize: (id: string, cols: number, rows: number): Promise<boolean> =>
      ipcRenderer.invoke("tab:resize", id, cols, rows),
    alive: (id: string): Promise<boolean> => ipcRenderer.invoke("tab:alive", id),
    list: (): Promise<TabSummary[]> => ipcRenderer.invoke("tab:list"),
    /** Send a JSON command to a tab's RPC pi session (prompt/steer/abort/…). */
    rpcSend: (id: string, cmd: Record<string, unknown>): Promise<boolean> =>
      ipcRenderer.invoke("tab:rpc-send", id, cmd),
    /**
     * Send a command and resolve with its response frame. The main process
     * forwards every response to the renderer, so the matching happens here:
     * a unique id is attached, and the first response with that id wins.
     */
    rpcRequest: (id: string, cmd: Record<string, unknown>, timeoutMs = 15000): Promise<{ success: boolean; data?: unknown; error?: string }> => {
      const reqId = `r${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const channel = `tab:rpc-event:${id}`;
      return new Promise((resolve) => {
        const finish = (result: { success: boolean; data?: unknown; error?: string }) => {
          clearTimeout(timer);
          ipcRenderer.removeListener(channel, handler);
          resolve(result);
        };
        const timer = setTimeout(() => finish({ success: false, error: "timeout" }), timeoutMs);
        const handler = (_e: Electron.IpcRendererEvent, event: Record<string, unknown>) => {
          if (event.type !== "response" || event.id !== reqId) return;
          finish({ success: !!event.success, data: event.data, error: event.error as string | undefined });
        };
        ipcRenderer.on(channel, handler);
        // Fail fast when the tab/session is gone instead of waiting the
        // full timeout (tab:rpc-send resolves false, never rejects).
        void ipcRenderer.invoke("tab:rpc-send", id, { ...cmd, id: reqId }).then((ok) => {
          if (!ok) finish({ success: false, error: "tab unavailable" });
        });
      });
    },
    /** Fall back from the chat view to the full TUI for this tab (same id). */
    rpcSwitchToTerminal: (id: string): Promise<string | null> =>
      ipcRenderer.invoke("tab:rpc-switch-terminal", id),
    /** Switch back from the TUI to the chat view (same id). */
    rpcSwitchToChat: (id: string): Promise<string | null> =>
      ipcRenderer.invoke("tab:rpc-switch-chat", id),
    waitUntilAlive: async (id: string, timeoutMs = 3000, intervalMs = 250): Promise<boolean> => {
      const startedAt = Date.now();
      // Settle before the FIRST poll: a failing ssh.exe/wsl.exe (bad host,
      // missing distro) dispatches its exit a few hundred ms after spawn —
      // an immediate poll would see a still-running process and report
      // "connected" before the crash is observable.
      await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, 300)));
      while (Date.now() - startedAt < timeoutMs) {
        if (await ipcRenderer.invoke("tab:alive", id)) return true;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      return await ipcRenderer.invoke("tab:alive", id);
    },
    /** Poll the honest SSH session state of a connection shell tab: "ready"
     *  (remote shell confirmed via the __PIPI_READY__ marker), "failed"
     *  (ssh exited / tab gone), or "timeout" when neither happened in time
     *  (the tab may be waiting at a password prompt — it stays up for login). */
    waitConnState: async (id: string, timeoutMs = 10000, intervalMs = 250): Promise<"ready" | "failed" | "timeout"> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const { state } = (await ipcRenderer.invoke("tab:conn-state", id)) as { state: "ready" | "failed" | "pending" | "gone" };
        if (state === "ready" || state === "failed" || state === "gone") return state === "gone" ? "failed" : state;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      return "timeout";
    },
  },
  onTabData: (id: string, callback: (data: string) => void): (() => void) => {
    const channel = `tab:data:${id}`;
    const handler = (_e: Electron.IpcRendererEvent, data: string) => callback(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  onTabExit: (id: string, callback: (code: number) => void): (() => void) => {
    const channel = `tab:exit:${id}`;
    const handler = (_e: Electron.IpcRendererEvent, code: number) => callback(code);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  /** RPC chat: parsed pi events (message_update, tool_execution_*, …). */
  onRpcEvent: (id: string, callback: (event: Record<string, unknown>) => void): (() => void) => {
    const channel = `tab:rpc-event:${id}`;
    const handler = (_e: Electron.IpcRendererEvent, event: Record<string, unknown>) => callback(event);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  /** RPC chat: pi process exited. */
  onRpcExit: (id: string, callback: (info: { code: number; stderr?: string }) => void): (() => void) => {
    const channel = `tab:rpc-exit:${id}`;
    const handler = (_e: Electron.IpcRendererEvent, info: { code: number; stderr?: string }) => callback(info);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  /** RPC chat: extension UI dialog request (select/confirm/input/editor). */
  onRpcUiRequest: (id: string, callback: (req: Record<string, unknown>) => void): (() => void) => {
    const channel = `tab:rpc-ui-request:${id}`;
    const handler = (_e: Electron.IpcRendererEvent, req: Record<string, unknown>) => callback(req);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  /** RPC chat: answer an extension UI dialog ({value} | {confirmed} | {cancelled}). */
  rpcUiResponse: (id: string, response: Record<string, unknown>): Promise<boolean> =>
    ipcRenderer.invoke("tab:rpc-ui-response", id, response),
  /** 我们自己的扩展发来的控制信号（main/extension-ui.ts 消化 CONTROL_STATUS_KEY 后
   *  发出的）。与 pi 的协议帧分频道，免得两份语义混在 tab:rpc-event 上。 */
  onControl: (id: string, callback: (control: ControlSignal) => void): (() => void) => {
    const channel = `tab:control:${id}`;
    const handler = (_e: Electron.IpcRendererEvent, control: ControlSignal) => callback(control);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  /**
   * Extension UI surface (setStatus / setWidget / setTitle): the authoritative
   * state lives in main, so a tab's surface is PULLED once when the renderer
   * attaches (tab:rpc-ui-snapshot) and then kept current by pushes
   * (tab:rpc-ui-state). Frames are one-shot — pi never re-sends them — so the
   * snapshot is not an optimisation, it is the only way the renderer can learn
   * what the extensions declared before it was mounted.
   */
  rpcUiSnapshot: (id: string): Promise<{ seq: number; surface: Record<string, unknown> }> =>
    ipcRenderer.invoke("tab:rpc-ui-snapshot", id),
  onRpcUiState: (id: string, callback: (state: { seq: number; surface: Record<string, unknown> }) => void): (() => void) => {
    const channel = `tab:rpc-ui-state:${id}`;
    const handler = (_e: Electron.IpcRendererEvent, state: { seq: number; surface: Record<string, unknown> }) => callback(state);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
  appUpdate: {
    check: (force?: boolean): Promise<{ current: string; latest: string | null; hasUpdate: boolean; downloadUrl?: string; releaseUrl?: string; notes?: string; error?: string }> =>
      ipcRenderer.invoke("app-update:check", force),
    download: (url: string): Promise<boolean> => ipcRenderer.invoke("app-update:download", url),
  },
  update: {
    checkTarget: (tabId: string): Promise<{ target: { kind: "ssh" | "wsl"; label: string }; current: string | null; hasUpdate: boolean; drift: PiDrift; error?: string }> =>
      ipcRenderer.invoke("update:check-target", tabId),
    runTarget: (tabId: string): Promise<{ ok: boolean; output: string; error?: string }> => ipcRenderer.invoke("update:run-target", tabId),
    /** 目标机扩展包同步到本机已装版本（ADR 0019）。 */
    syncPackagesTarget: (tabId: string): Promise<{ ok: boolean; output: string; error?: string }> =>
      ipcRenderer.invoke("packages:sync-target", tabId),
    getExtensionSynced: (): Promise<{ files: string[] }> => ipcRenderer.invoke("update:extensions-synced"),
  },
  /** pi agent: main streams begin/progress/result; renderer shows the
   *  progress dialog and can cancel. `run` is the manual "install global
   *  pi" action (never auto-triggered); `onNotice` fires when the global pi
   *  is unusable (absent OR present-but-broken) and the bundled pi is used
   *  instead — `presence` says which, `detail` carries the reason. */
  piInstall: {
    run: (): Promise<{ ok: boolean; cancelled?: boolean }> => ipcRenderer.invoke("pi-install:run"),
    cancel: (): Promise<void> => ipcRenderer.invoke("pi-install:cancel"),
    onBegin: (callback: () => void): (() => void) => {
      const h = () => callback();
      ipcRenderer.on("pi-install:begin", h);
      return () => ipcRenderer.removeListener("pi-install:begin", h);
    },
    onProgress: (callback: (p: { stage: string }) => void): (() => void) => {
      const h = (_e: Electron.IpcRendererEvent, p: { stage: string }) => callback(p);
      ipcRenderer.on("pi-install:progress", h);
      return () => ipcRenderer.removeListener("pi-install:progress", h);
    },
    onResult: (callback: (r: { ok: boolean; error?: string; cancelled?: boolean }) => void): (() => void) => {
      const h = (_e: Electron.IpcRendererEvent, r: { ok: boolean; error?: string; cancelled?: boolean }) => callback(r);
      ipcRenderer.on("pi-install:result", h);
      return () => ipcRenderer.removeListener("pi-install:result", h);
    },
    onNotice: (callback: (n: { backend: string; presence?: "absent" | "unrunnable"; detail?: string }) => void): (() => void) => {
      const h = (_e: Electron.IpcRendererEvent, n: { backend: string; presence?: "absent" | "unrunnable"; detail?: string }) => callback(n);
      ipcRenderer.on("pi-install:notice", h);
      return () => ipcRenderer.removeListener("pi-install:notice", h);
    },
  },
  diff: {
    list: (tabId: string): Promise<{ isGit: boolean; initialized?: boolean; files: { status: string; path: string; additions: number; deletions: number }[]; error?: string }> =>
      ipcRenderer.invoke("diff:list", tabId),
    get: (tabId: string, path: string): Promise<{ diff: string; isUntracked: boolean; error?: string }> =>
      ipcRenderer.invoke("diff:get", tabId, path),
    history: (tabId: string, path: string, events: unknown[]): Promise<{ versions: { label: string; content: string }[]; error?: string }> =>
      ipcRenderer.invoke("diff:history", tabId, path, events),
    compare: (a: string, b: string, path: string): Promise<{ diff: string }> =>
      ipcRenderer.invoke("diff:compare", a, b, path),
    write: (tabId: string, path: string, content: string): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("diff:write", tabId, path, content),
    commits: (tabId: string, path: string): Promise<{ rev: string; subject: string }[]> =>
      ipcRenderer.invoke("diff:commits", tabId, path),
    at: (tabId: string, path: string, rev?: string): Promise<{ content: string; error?: string }> =>
      ipcRenderer.invoke("diff:at", tabId, path, rev),
  },
  tree: {
    /** One PAGE of the session tree, parsed straight from the session file: flat
     *  entries (parentId chains) + the cursor for the page before it. Flat transport
     *  avoids contextBridge's 1000-level nesting limit; a page avoids shipping (and
     *  reading) the whole session — see docs/adr/0011-session-entry-paging.md. */
    fromFile: (tabId: string, opts?: TreePageRequest): Promise<TreePageResult> =>
      ipcRenderer.invoke("tree:from-file", tabId, opts),
  },
  debug: {
    /** Append a renderer-side diagnostic line to the main-process log file.
     *  Poll loops pass "debug": those lines were ~35% of a real log and hid
     *  the signal. */
    log: (msg: string, level?: "debug" | "info" | "warn" | "error"): void =>
      ipcRenderer.send("debug:log", msg, level),
  },
  theme: {
    setMode: (mode: "dark" | "light"): Promise<boolean> =>
      ipcRenderer.invoke("theme:set-mode", mode),
  },
  /** Write text to the system clipboard on a program's behalf (OSC 52 from a
   *  terminal program). Main owns it because the renderer's async clipboard
   *  API needs document focus. */
  clipboard: {
    writeText: (text: string): Promise<boolean> => ipcRenderer.invoke("clipboard:write", text),
  },
  onWorkbenchCommand: (callback: (command: "project:open" | "remote:connect" | "session:new" | "session:close" | "view:toggle-viewer" | "view:toggle-theme" | "models:configure" | "help:shortcuts") => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, command: "project:open" | "remote:connect" | "session:new" | "session:close" | "view:toggle-viewer" | "view:toggle-theme" | "models:configure" | "help:shortcuts") => callback(command);
    ipcRenderer.on("workbench:command", handler);
    return () => ipcRenderer.removeListener("workbench:command", handler);
  },
  onTabsUpdate: (callback: (tabs: TabSummary[]) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, tabs: TabSummary[]) => callback(tabs);
    ipcRenderer.on("tabs:update", handler);
    return () => ipcRenderer.removeListener("tabs:update", handler);
  },
  /** Main-process event-loop lag crossed the busy threshold (or recovered).
   *  Payload names the in-flight operation so the UI can say WHAT is slow. */
  onAppBusy: (callback: (ev: { busy: boolean; p95Ms?: number; maxMs?: number; ops?: string }) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, ev: { busy: boolean; p95Ms?: number; maxMs?: number; ops?: string }) => callback(ev);
    ipcRenderer.on("app:busy", handler);
    return () => ipcRenderer.removeListener("app:busy", handler);
  },
  onActiveTab: (callback: (payload: { id: string | null; cwd: string; isRemote?: boolean; sessions?: SessionListItem[] }) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, payload: { id: string; cwd: string; isRemote?: boolean; sessions?: SessionListItem[] }) =>
      callback(payload);
    ipcRenderer.on("tabs:active", handler);
    return () => ipcRenderer.removeListener("tabs:active", handler);
  },

  // --- File tree + viewer ---
  file: {
    list: (target?: IpcTargetRef, dirPath?: string, rootPath?: string, noCache?: boolean): Promise<unknown> =>
      ipcRenderer.invoke("file:list", { ...targetPayload(target), dirPath, rootPath, noCache }),
    /** Lazy tree: list one directory's children on expand (local, SSH, WSL). */
    listDirChildren: (rootPath: string | undefined, target: IpcTargetRef | undefined, relDir: string, noCache?: boolean): Promise<unknown> =>
      ipcRenderer.invoke("file:list-dir", { ...targetPayload(target), rootPath, relDir, noCache }),
    resolveLink: (input: { tabId?: string; rootPath?: string; currentPath?: string; href: string }): Promise<{ ok: true; relPath: string; tabId?: string; rootPath?: string } | { ok: false }> =>
      ipcRenderer.invoke("file:resolve-link", input),
    read: (target: IpcTargetRef | undefined, relPath: string, rootPath?: string, mention?: boolean): Promise<FileReadResult> =>
      ipcRenderer.invoke("file:read", { ...targetPayload(target), relPath, rootPath, mention }),
    /** Bounded recursive file index for @-mention completion in the chat. */
    searchMentions: (tabId: string, query: string): Promise<FileMentionResult> =>
      ipcRenderer.invoke("file:search-mentions", { tabId, query }),
    write: (target: IpcTargetRef | undefined, relPath: string, content: string, rootPath?: string): Promise<FileOpResult> =>
      ipcRenderer.invoke("file:write", { ...targetPayload(target), relPath, content, rootPath }),
    mkdir: (target: IpcTargetRef | undefined, relPath: string, rootPath?: string): Promise<FileOpResult> =>
      ipcRenderer.invoke("file:mkdir", { ...targetPayload(target), relPath, rootPath }),
    delete: (target: IpcTargetRef | undefined, relPath: string, rootPath?: string): Promise<FileOpResult> =>
      ipcRenderer.invoke("file:delete", { ...targetPayload(target), relPath, rootPath }),
    rename: (target: IpcTargetRef | undefined, relPath: string, newName: string, rootPath?: string): Promise<FileOpResult> =>
      ipcRenderer.invoke("file:rename", { ...targetPayload(target), relPath, newName, rootPath }),
    /** Reveal a LOCAL file/folder in the OS file explorer (tree right-click). */
    reveal: (input: { tabId?: string; remote?: RemoteTarget; wsl?: WslTarget; rootPath?: string; relPath: string }): Promise<FileOpResult> =>
      ipcRenderer.invoke("file:reveal", input),
  },
  onAutoFollow: (callback: (ev: { path: string; kind: "read" | "write"; tabId?: string }) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, ev: { path: string; kind: "read" | "write"; tabId?: string }) => callback(ev);
    ipcRenderer.on("file:autofollow", handler);
    return () => ipcRenderer.removeListener("file:autofollow", handler);
  },
  onAutoFollowStatus: (callback: (status: { ok: boolean; reason?: string }) => void): (() => void) => {
    const handler = (_e: Electron.IpcRendererEvent, status: { ok: boolean; reason?: string }) => callback(status);
    ipcRenderer.on("file:autofollow-status", handler);
    return () => ipcRenderer.removeListener("file:autofollow-status", handler);
  },

  /** Config-file integrity: a damaged config is preserved as .corrupt-<ts> and
   *  writes to it are refused — the user must be told, not left with "my
   *  projects disappeared". `problems()` is the pull (findings from startup),
   *  `onCorrupt` the push (found while running). */
  config: {
    problems: (): Promise<Array<{ file: string; backupPath: string; reason: string; at: number }>> =>
      ipcRenderer.invoke("config:problems"),
    onCorrupt: (callback: (report: { file: string; backupPath: string; reason: string; at: number }) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, report: { file: string; backupPath: string; reason: string; at: number }) => callback(report);
      ipcRenderer.on("config:corrupt", handler);
      return () => ipcRenderer.removeListener("config:corrupt", handler);
    },
  },

  settings: {
    get: (): Promise<{ autoFollow: { enabled: boolean; followReads: boolean }; subagents?: { provider?: string; model: string } | null; onboarding?: { seenAt?: number; completedAt?: number }; approval: ApprovalSettings }> =>
      ipcRenderer.invoke("settings:get"),
    set: (patch: { autoFollow?: { enabled?: boolean; followReads?: boolean }; subagents?: { provider?: string; model: string } | null; onboarding?: { seenAt?: number; completedAt?: number }; approval?: Partial<ApprovalSettings>; subagentTools?: Partial<SubagentToolsSettings>; packageMirror?: { enabled?: boolean } }): Promise<{ autoFollow: { enabled: boolean; followReads: boolean }; subagents?: { provider?: string; model: string } | null; onboarding?: { seenAt?: number; completedAt?: number }; approval: ApprovalSettings; subagentTools?: SubagentToolsSettings }> =>
      ipcRenderer.invoke("settings:set", patch),
  },

  /** 联网搜索（ADR 0018）：状态查询与预设应用。Key 值只进不出。 */
  webSearch: {
    get: (): Promise<WebSearchStatus> => ipcRenderer.invoke("websearch:get"),
    applyPreset: (input: { key: string; apiKey?: string }): Promise<WebSearchStatus> =>
      ipcRenderer.invoke("websearch:applyPreset", input),
    /** 手动推送本机 web-search.json 到 WSL/远程（合并规则与连接时同源）。 */
    pushToTarget: (
      input: { kind: "wsl"; distro: string } | { kind: "remote"; remote: RemoteTarget },
    ): Promise<{ ok: boolean; error?: string; file?: string; changed?: boolean }> => ipcRenderer.invoke("websearch:push-target", input),
  },

  /** 能力体检：读该 target 的 agent 目录（清单 / 模型 / 搜索）并折成报表。
   *  传 tabId 时按那个标签的目标读，不传则跟活动标签。 */
  capabilities: {
    inspect: (ref?: string | { tabId?: string; remote?: unknown; wsl?: unknown }): Promise<CapabilityReport> =>
      ipcRenderer.invoke("capabilities:inspect", ref),
  },

  project: {
    list: (): Promise<any[]> => ipcRenderer.invoke("project:list"),
    addLocal: (cwd: string): Promise<any> => ipcRenderer.invoke("project:add-local", cwd),
    addRemote: (remote: { host: string; user: string; port?: number; path: string; password?: string; agentDir?: string }): Promise<any> =>
      ipcRenderer.invoke("project:add-remote", remote),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke("project:delete", id),
    addWsl: (distro: string, path: string): Promise<any> => ipcRenderer.invoke("project:add-wsl", distro, path),
  },

  model: {
    list: (): Promise<ModelConfigItem[]> => ipcRenderer.invoke("model:list"),
    add: (input: { name: string; baseUrl: string; apiKey?: string; model: string; provider?: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }): Promise<ModelConfigItem> =>
      ipcRenderer.invoke("model:add", input),
    update: (id: string, input: { name: string; baseUrl: string; apiKey?: string; model: string; provider?: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }): Promise<ModelConfigItem> =>
      ipcRenderer.invoke("model:update", id, input),
    discover: (input: { baseUrl: string; apiKey?: string }): Promise<string[]> =>
      ipcRenderer.invoke("model:discover", input),
    delete: (id: string): Promise<boolean> => ipcRenderer.invoke("model:delete", id),
    checkSync: (input: { provider: string; model: string }): Promise<{ ok: boolean; piModelsPath: string; providerExists: boolean; modelExists: boolean; listModelsContains: boolean; error?: string }> =>
      ipcRenderer.invoke("model:check-sync", input),
    listRemote: (remote: RemoteTarget): Promise<ModelConfigItem[]> => ipcRenderer.invoke("model:list-remote", remote),
    addRemote: (input: { remote: RemoteTarget; baseUrl: string; apiKey?: string; model: string; provider: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }): Promise<{ ok: boolean; provider: string }> =>
      ipcRenderer.invoke("model:add-remote", input),
    deleteRemote: (input: { remote: RemoteTarget; provider: string }): Promise<boolean> =>
      ipcRenderer.invoke("model:delete-remote", input),
    discoverRemote: (input: { remote: RemoteTarget; baseUrl: string; apiKey?: string }): Promise<string[]> =>
      ipcRenderer.invoke("model:discover-remote", input),
    transplantToWsl: (distro: string): Promise<{ ok: boolean; error?: string; copied: string[] }> =>
      ipcRenderer.invoke("model:transplant-to-wsl", distro),
    transplantToRemote: (remote: RemoteTarget): Promise<{ ok: boolean; error?: string; copied: string[] }> =>
      ipcRenderer.invoke("model:transplant-to-remote", remote),
  },

  // --- Session list (sidebar) ---
  session: {
    list: (cwd?: string): Promise<SessionListItem[]> =>
      ipcRenderer.invoke("session:list", cwd),
    /** Attempt a transcript straight from the session file (remote/WSL only).
     *  `ok: false` is NOT an error — the caller falls back to `get_messages`,
     *  so a pi format change degrades to "slow but correct" instead of blank
     *  chat. Keeps the multi-MB history off the RPC command loop, which is what
     *  makes a remote agent look stuck. */
    transcriptFromFile: (
      tabId: string,
      opts?: { tail?: number },
    ): Promise<{ ok: true; messages: unknown[]; total: number } | { ok: false; reason: string }> =>
      ipcRenderer.invoke("session:transcript-from-file", tabId, opts),
    listProjects: (): Promise<string[]> =>
      ipcRenderer.invoke("session:list-projects"),
    listRemote: (target: IpcTargetRef, remoteCwd?: string): Promise<RemoteSessionListResult> =>
      ipcRenderer.invoke("session:list-remote", targetPayload(target), remoteCwd),
    onLocalUpdated: (callback: (payload: { cwd: string; sessions: SessionListItem[] }) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, payload: { cwd: string; sessions: SessionListItem[] }) => callback(payload);
      ipcRenderer.on("session:local-updated", handler);
      return () => ipcRenderer.removeListener("session:local-updated", handler);
    },
    delete: (path: string, target?: IpcTargetRef): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("session:delete", { path, ...targetPayload(target) }),
    rename: (path: string, name: string, target?: IpcTargetRef): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke("session:rename", path, name, targetPayload(target)),
    onRemoteUpdated: (callback: (payload: { tabId?: string; remoteKey?: string; remoteCwd: string; sessions: SessionListItem[]; hydratedCount?: number; totalCount?: number }) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, payload: { tabId?: string; remoteKey?: string; remoteCwd: string; sessions: SessionListItem[]; hydratedCount?: number; totalCount?: number }) => callback(payload);
      ipcRenderer.on("session:remote-updated", handler);
      return () => ipcRenderer.removeListener("session:remote-updated", handler);
    },
    setRemoteHydrationPaused: (target: IpcTargetRef, remoteCwd: string, paused: boolean): Promise<boolean> =>
      ipcRenderer.invoke("session:set-remote-hydration-paused", targetPayload(target), remoteCwd, paused),
    prioritizeRemote: (target: IpcTargetRef, remoteCwd: string, priority?: number): Promise<boolean> =>
      ipcRenderer.invoke("session:prioritize-remote", targetPayload(target), remoteCwd, priority),
  },

  remote: {
    /** Prove a server is reachable without opening a tab. "need-password"
     *  drives the login dialog (auth failed and no usable credential). */
    probe: (remote: RemoteTarget): Promise<{ status: "ready" | "need-password" | "failed"; error?: string; key: string }> =>
      ipcRenderer.invoke("remote:probe", remote),
    saveHistory: (remote: RemoteTarget): Promise<any[]> => ipcRenderer.invoke("remote:save-history", remote),
    /** Main-discovered connection state (SFTP breaker / probe): the dot and the
     *  login dialog follow this, whatever entry path found the failure. */
    onStatus: (callback: (ev: { remoteKey: string; status: "connected" | "failed" | "disconnected"; needPassword?: boolean; error?: string; profile?: { host: string; user: string; port?: number; agentDir?: string } }) => void): (() => void) => {
      const handler = (_e: Electron.IpcRendererEvent, ev: { remoteKey: string; status: "connected" | "failed" | "disconnected"; needPassword?: boolean; error?: string; profile?: { host: string; user: string; port?: number; agentDir?: string } }) => callback(ev);
      ipcRenderer.on("remote:status", handler);
      return () => ipcRenderer.removeListener("remote:status", handler);
    },
    setBrowsePath: (target: IpcTargetRef, path: string): Promise<boolean> =>
      ipcRenderer.invoke("remote:set-browse-path", targetPayload(target), path),
    getBrowsePath: (target: IpcTargetRef): Promise<string | null> =>
      ipcRenderer.invoke("remote:get-browse-path", targetPayload(target)),
    getInfo: (target: IpcTargetRef): Promise<{ host: string; user: string; port?: number; path?: string; password?: string; startPi?: boolean; agentDir?: string; isWsl?: boolean } | null> =>
      ipcRenderer.invoke("remote:get-info", targetPayload(target)),
    listHistory: (): Promise<any[]> => ipcRenderer.invoke("remote:list-history"),
    deleteHistory: (target: { host: string; user: string; port: number; agentDir?: string }): Promise<boolean> =>
      ipcRenderer.invoke("remote:delete-history", target),
  },

  wsl: {
    listDistros: (): Promise<Array<{ name: string; default: boolean; running: boolean; version: number }>> =>
      ipcRenderer.invoke("wsl:list-distros"),
  },

  // --- Project directory picker ---
  selectDir: (): Promise<string | null> => ipcRenderer.invoke("dialog:select-dir"),
};

contextBridge.exposeInMainWorld("api", api);

export type AppApi = typeof api;
