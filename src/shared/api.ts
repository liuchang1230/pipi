// Type bridge exposed by preload via contextBridge.
import type { ApprovalSettings } from "./approval";
import type { PackageMirrorSettings } from "./package-mirror";
import type { SubagentToolsSettings } from "./subagent-tools";
import type { ExtensionUiSurface } from "./extension-ui";
import type { PiDrift } from "./pi-drift";
import type { ProviderEditorConfig, ModelEditorSpec } from "./model-config-types";
import type { ControlSignal } from "./extension-ui";
import type { TreePageRequest, TreePageResult } from "./session-page";
import type { SessionModelInfo } from "./session-model";
import type { WebSearchStatus } from "./search-presets";
import type { CapabilityReport } from "./capabilities";
import type { PackageDrift } from "./package-drift";
import type { EmployeeListItem, NewEmployee, EmployeePatch, EmployeeReportEntry, EmployeeRunFailurePayload } from "./employees";
import type { TabSpawnOpts } from "./tab-spawn";
// 开页参数再导出（pty.ts 也再导出 RemoteOpts/WslOpts——两处出口同一份定义）。
export type { RemoteOpts, TabSpawnOpts, WslOpts } from "./tab-spawn";


export interface FileNode {
  name: string;
  path: string; // relative to root, forward slashes
  type: "file" | "directory";
  children?: FileNode[];
}

export interface ImagePreview {
  mimeType: string;
  base64: string;
}

export interface FileReadResult {
  content: string;
  bytes: number;
  isBinary: boolean;
  /** Set when the file is a previewable raster image (base64 payload). */
  image?: ImagePreview;
  /** Set when the file exceeded the preview cap: content is head+tail only. */
  truncated?: boolean;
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
  /** WSL tabs are identified by `isWsl` + `wslDistro` (main never sends a
   *  `wsl` object — it sends `isWsl`/`wslDistro`, see index.ts's two literals).
   *  2026-10-20：这个字段曾经只剩一个永远为假的守卫在用（SidebarPane 的
   *  「打开文件所在位置」对 WSL 是死代码），删掉它并改读 `isWsl`。 */
  /** rpc = headless ChatPane (local tabs); pty = terminal view. */
  mode?: "rpc" | "sdk" | "pty";
  /** Connection shell tabs only: "ready" after the remote shell confirmed,
   *  "failed" when ssh exited before that. */
  sshState?: "ready" | "failed";
  /** RPC remote tabs only: true once pi booted and answered get_state. */
  remoteReady?: boolean;
  /** RPC tabs only: pi already exited (the renderer may have loaded after the
   *  `tab:rpc-exit` event — reload / dev HMR / crash recovery). */
  exit?: { code: number; stderr: string };
}

export interface SessionListItem {
  path: string;
  sessionId: string;
  mtime: number;
  size: number;
  messageCount: number;
  firstMessage: string;
  name: string | null;
  /** fork / clone 出来的会话：来源会话文件路径（pi 写在会话头 `parentSession`）。 */
  parentSession?: string;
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

export interface RemoteHistoryItem {
  id: string;
  host: string;
  user: string;
  port: number;
  password?: string;
  path?: string;
  agentDir?: string;
  updatedAt: number;
}

export interface ProjectListItem {
  id: string;
  type: "local" | "remote";
  name: string;
  cwd?: string;
  host?: string;
  user?: string;
  port?: number;
  path?: string;
  password?: string;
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

/** Connection target for a remote/WSL operation: a live tab id (historically
 *  the only form) or an explicit connection profile. The profile form lets
 *  file + session operations work with no connection tab open at all. */
export interface WslTarget {
  distro: string;
  path?: string;
}

/** 主进程 handler 读的目标形状（targetPayload 的产物）。`IpcTargetRef` 是它的
 *  渲染层写法；两个名字都保留给不同侧用。 */
export interface TargetPayload {
  tabId?: string;
  remote?: RemoteTarget;
  wsl?: WslTarget;
}

export type TargetRef =
  | string
  | { tabId?: string; remote?: RemoteTarget; wsl?: { distro: string; path?: string } };

export interface AutoFollowEvent {
  path: string;
  kind: "read" | "write";
  /** Local tab that produced this event; absent for older main processes. */
  tabId?: string;
}

export interface AutoFollowStatus {
  ok: boolean;
  reason?: string;
}

export interface AutoFollowSettings {
  enabled: boolean;
  followReads: boolean;
}

export interface AppSettings {
  autoFollow: AutoFollowSettings;
  /** Delegated-subagent model (analyst / reviewer / scout). null/absent =
   *  the subagent follows the main session's model. */
  subagents?: SubagentModelSettings | null;
  onboarding?: { seenAt?: number; completedAt?: number };
  /** Ask before irreversible tool calls. Always present: the main process
   *  normalizes a missing/corrupt value to the default, never to "off". */
  approval: ApprovalSettings;
  /** Mirror locally-installed pi extension packages onto remote/WSL targets.
   *  Absent = off (the ADR 0009 default). */
  packageMirror?: PackageMirrorSettings;
  /** 子代理工具面（ADR 0019 决策 3）：显式打开才裁 pi-subagents 的
   *  `disabledFeatures`；缺席 = 不碰那个键。 */
  subagentTools?: SubagentToolsSettings;
}

export interface SubagentModelSettings {
  provider?: string;
  model: string;
}

/**
 * THE renderer-facing IPC surface (single owner).
 *
 * 2026-10-20：此前这份 API 树在 `src/preload/index.ts`（实现，`AppApi = typeof api`）
 * 与 `src/renderer/src/global.d.ts`（手抄的类型）各写一遍，而两个 tsconfig 让它们
 * 永远不相见（ADR 0025 补记 / 架构评审候选 #1）。漂移已经发生：`checkTarget` 的
 * 返回类型在 preload 那份里缺 `kind:"local"` 与 `packages`。
 *
 * 现在：类型住这里（两个 project 都编译 `src/shared/**`），preload 实现它，
 * 渲染层 `global.d.ts` 只剩一句 `Window.api: AppApi`。加/改一个成员，两侧同时
 * 被编译检查。
 */
export interface AppApi {
      tab: {
        // 2026-11-28：此前是内联手抄（四份各缺一角）——现在引用 wire 形状
        // TabSpawnOpts（shared/tab-spawn.ts），加字段时渲染层与 main 同时被检查。
        create: (opts: TabSpawnOpts) => Promise<string>;
        close: (id: string) => Promise<boolean>;
        activate: (id: string) => Promise<boolean>;
        write: (id: string, data: string) => Promise<boolean>;
        /** One-way low-latency keystroke transport for the embedded terminal. */
        writeInput: (id: string, data: string) => void;
        resize: (id: string, cols: number, rows: number) => Promise<boolean>;
        alive: (id: string) => Promise<boolean>;
        list: () => Promise<TabSummary[]>;
        waitUntilAlive: (id: string, timeoutMs?: number, intervalMs?: number) => Promise<boolean>;
        /** Honest SSH session state for connection shell tabs: "ready" | "failed" | "timeout". */
        waitConnState: (id: string, timeoutMs?: number, intervalMs?: number) => Promise<"ready" | "failed" | "timeout">;
        /** pi switched this chat tab to another session file (fork/clone/new): repoint the tab. */
        sessionSwitched: (id: string, sessionPath: string) => Promise<boolean>;
        /** Send a JSON command to a tab's RPC pi session (prompt/steer/abort/…). */
        rpcSend: (id: string, cmd: Record<string, unknown>) => Promise<boolean>;
        /** Send a command and resolve with its response frame (id-matched). */
        rpcRequest: (id: string, cmd: Record<string, unknown>, timeoutMs?: number) => Promise<{ success: boolean; data?: unknown; error?: string }>;
        /** Fall back from the chat view to the full TUI for this tab (same id). */
        rpcSwitchToTerminal: (id: string) => Promise<string | null>;
        /** Switch back from the TUI to the chat view (same id). */
        rpcSwitchToChat: (id: string) => Promise<string | null>;
      };
      onTabData: (id: string, callback: (data: string) => void) => () => void;
      onTabExit: (id: string, callback: (code: number) => void) => () => void;
      /** RPC chat: parsed pi events (message_update, tool_execution_*, …). */
      onRpcEvent: (id: string, callback: (event: Record<string, unknown>) => void) => () => void;
      /** RPC chat: pi process exited. */
      onRpcExit: (id: string, callback: (info: { code: number; stderr?: string }) => void) => () => void;
      /** RPC chat: extension UI dialog request (select/confirm/input/editor). */
      onRpcUiRequest: (id: string, callback: (req: Record<string, unknown>) => void) => () => void;
      /** RPC chat: answer an extension UI dialog ({value} | {confirmed} | {cancelled}). */
      rpcUiResponse: (id: string, response: Record<string, unknown>) => Promise<boolean>;
      /** 我们自己的扩展发来的控制信号（目前只有 CONTROL_TREE_NAV_CANCELLED，带它属于
       *  哪次请求）——不是 pi 协议帧，因此不走 onRpcEvent。 */
      onControl: (id: string, callback: (control: ControlSignal) => void) => () => void;
      /** Extension UI surface: pull the authoritative snapshot once on attach. */
      rpcUiSnapshot: (id: string) => Promise<{ seq: number; surface: ExtensionUiSurface }>;
      /** Extension UI surface: pushes after the snapshot (same channel as the snapshot's source). */
      onRpcUiState: (id: string, callback: (state: { seq: number; surface: ExtensionUiSurface }) => void) => () => void;
      appUpdate: {
        check: (force?: boolean) => Promise<{ current: string; latest: string | null; hasUpdate: boolean; downloadUrl?: string; releaseUrl?: string; notes?: string; error?: string }>;
        download: (url: string) => Promise<boolean>;
      };
      update: {
        checkTarget: (tabId: string) => Promise<{
          target: { kind: "ssh" | "wsl" | "local"; label: string };
          current: string | null;
          hasUpdate: boolean;
          drift: PiDrift;
          /** 目标机扩展包 vs 本机已装版本（ADR 0019）；探测失败时缺席。 */
          packages?: PackageDrift;
          error?: string;
        }>;
        runTarget: (tabId: string) => Promise<{ ok: boolean; output: string; error?: string }>;
        /** 把目标机的扩展包同步到本机已装版本（ADR 0019）。 */
        syncPackagesTarget: (tabId: string) => Promise<{ ok: boolean; output: string; error?: string }>;
        /** App-bundled extensions re-shipped at startup (content changed), pull-once. */
        getExtensionSynced: () => Promise<{ files: string[] }>;
      };
      /** pi agent: progress dialog events + manual global-install entry. */
      piInstall: {
        run: () => Promise<{ ok: boolean; cancelled?: boolean }>;
        cancel: () => Promise<void>;
        onBegin: (callback: () => void) => () => void;
        onProgress: (callback: (p: { stage: string }) => void) => () => void;
        onResult: (callback: (r: { ok: boolean; error?: string; cancelled?: boolean }) => void) => () => void;
        onNotice: (callback: (n: { backend: string; presence?: "absent" | "unrunnable"; detail?: string }) => void) => () => void;
      };
      diff: {
        list: (tabId: string) => Promise<{ isGit: boolean; initialized?: boolean; files: { status: string; path: string; additions: number; deletions: number }[]; error?: string }>;
        get: (tabId: string, path: string) => Promise<{ diff: string; isUntracked: boolean; error?: string }>;
        history: (tabId: string, path: string, events: unknown[]) => Promise<{ versions: { label: string; content: string }[]; error?: string }>;
        compare: (a: string, b: string, path: string) => Promise<{ diff: string }>;
        write: (tabId: string, path: string, content: string) => Promise<{ ok: boolean; error?: string }>;
        commits: (tabId: string, path: string) => Promise<{ rev: string; subject: string }[]>;
        at: (tabId: string, path: string, rev?: string) => Promise<{ content: string; error?: string }>;
      };
      tree: {
        /** One PAGE of the session tree, straight from the session file — flat, already
         *  projected entries plus the cursor for the page before it. Flat transport avoids
         *  contextBridge's 1000-level nesting limit; a page avoids reading and shipping the
         *  whole session (docs/adr/0011-session-entry-paging.md). */
        fromFile: (tabId: string, opts?: TreePageRequest) => Promise<TreePageResult>;
      };
      debug: {
        /** Append a renderer-side diagnostic line to the main-process log file.
         *  `level` defaults to "info"; poll loops pass "debug" so they are only
         *  recorded when PIPI_LOG=debug. */
        log: (msg: string, level?: "debug" | "info" | "warn" | "error") => void;
      };
      onWorkbenchCommand: (callback: (command: "project:open" | "remote:connect" | "session:new" | "session:close" | "view:toggle-viewer" | "view:toggle-sidebar" | "view:toggle-theme" | "models:configure" | "help:shortcuts") => void) => () => void;
      onTabsUpdate: (callback: (tabs: TabSummary[]) => void) => () => void;
      onAppBusy: (callback: (ev: { busy: boolean; p95Ms?: number; maxMs?: number; ops?: string }) => void) => () => void;
      /** 员工定时轮次连败升级（连续 ≥2 次失败）。 */
      onEmployeeRunFailed: (callback: (payload: EmployeeRunFailurePayload) => void) => () => void;
      onActiveTab: (callback: (payload: { id: string | null; cwd: string; isRemote?: boolean; sessions?: SessionListItem[] }) => void) => () => void;
      theme: {
        setMode: (mode: "dark" | "light") => Promise<boolean>;
      };
      /** System clipboard on a terminal program's behalf (OSC 52). */
      clipboard: {
        writeText: (text: string) => Promise<boolean>;
      };
      file: {
        list: (target?: TargetRef, dirPath?: string, rootPath?: string, noCache?: boolean) => Promise<FileNode[]>;
        /** Lazy tree: list one directory's children on expand (local, SSH, WSL). */
        listDirChildren: (rootPath: string | undefined, target: TargetRef | undefined, relDir: string, noCache?: boolean) => Promise<FileNode[]>;
        resolveLink: (input: { tabId?: string; rootPath?: string; currentPath?: string; href: string }) => Promise<{ ok: true; relPath: string; tabId?: string; rootPath?: string } | { ok: false }>;
        read: (target: TargetRef | undefined, relPath: string, rootPath?: string, mention?: boolean) => Promise<FileReadResult>;
        searchMentions: (tabId: string, query: string) => Promise<FileMentionResult>;
        write: (target: TargetRef | undefined, relPath: string, content: string, rootPath?: string) => Promise<FileOpResult>;
        mkdir: (target: TargetRef | undefined, relPath: string, rootPath?: string) => Promise<FileOpResult>;
        delete: (target: TargetRef | undefined, relPath: string, rootPath?: string) => Promise<FileOpResult>;
        rename: (target: TargetRef | undefined, relPath: string, newName: string, rootPath?: string) => Promise<FileOpResult>;
        /** Reveal a LOCAL file/folder in the OS file explorer (tree right-click). */
        reveal: (input: { tabId?: string; remote?: RemoteTarget; wsl?: { distro: string; path?: string }; rootPath?: string; relPath: string }) => Promise<FileOpResult>;
      };
      onAutoFollow: (callback: (ev: AutoFollowEvent) => void) => () => void;
      onAutoFollowStatus: (callback: (status: AutoFollowStatus) => void) => () => void;
      config: {
        problems: () => Promise<Array<{ file: string; backupPath: string; reason: string; at: number }>>;
        onCorrupt: (callback: (report: { file: string; backupPath: string; reason: string; at: number }) => void) => () => void;
      };
      settings: {
        get: () => Promise<AppSettings>;
        set: (patch: Partial<AppSettings>) => Promise<AppSettings>;
      };
      /** 联网搜索（ADR 0018）：状态查询与 BYOK 预设应用。 */
      webSearch: {
        get: () => Promise<WebSearchStatus>;
        applyPreset: (input: { key: string; apiKey?: string }) => Promise<WebSearchStatus>;
        pushToTarget: (
          input: { kind: "wsl"; distro: string } | { kind: "remote"; remote: RemoteTarget },
        ) => Promise<{ ok: boolean; error?: string; file?: string; changed?: boolean }>;
      };
      /** 能力体检：读该 target 的 agent 目录，返回一份可渲染的报表。 */
      capabilities: {
        inspect: (ref?: string | { tabId?: string; remote?: unknown; wsl?: unknown }) => Promise<CapabilityReport>;
      };
      project: {
        list: () => Promise<ProjectListItem[]>;
        addLocal: (cwd: string) => Promise<ProjectListItem>;
        addRemote: (remote: { host: string; user: string; port?: number; path: string; password?: string; agentDir?: string }) => Promise<ProjectListItem>;
        addWsl: (distro: string, path: string) => Promise<ProjectListItem>;
        delete: (id: string) => Promise<boolean>;
      };
      /** 员工：一等实体的创建/列举/编辑（存储 main/employees.ts；ADR 0033）。
       *  派发（对话/定时）后续接入；本段只管实体本身。 */
      employee: {
        list: () => Promise<EmployeeListItem[]>;
        add: (input: NewEmployee) => Promise<EmployeeListItem>;
        update: (id: string, patch: EmployeePatch) => Promise<EmployeeListItem | undefined>;
        delete: (id: string) => Promise<boolean>;
        /** 员工的会话历史（按员工隔离 agentDir 作用域；展开员工行时拉取）。 */
        sessions: (id: string) => Promise<SessionListItem[]>;
        /** 员工的报告时间线（reports/ 目录；含已有回执）。 */
        reports: (id: string) => Promise<EmployeeReportEntry[]>;
        /** 对一份报告的回执（追加进员工 agentDir 的 feedback.md；反馈闭环）。 */
        sendReportFeedback: (id: string, reportName: string, verdict: "useful" | "false-positive" | "handled") => Promise<{ ok: boolean; error?: string }>;
      };
      session: {
        list: (cwd?: string) => Promise<SessionListItem[]>;
        /** Attempt a transcript from the session file. `ok: false` means "fall
         *  back to get_messages", not "failed". */
        transcriptFromFile: (
          tabId: string,
          opts?: { tail?: number },
        ) => Promise<
          | { ok: true; messages: unknown[]; total: number; model?: SessionModelInfo }
          // 「早期模型」：从会话文件的 model_change 读出来的（本机这条路会直接拒，但顺手带上答案）
          | { ok: false; reason: string; model?: SessionModelInfo }
        >;
        listProjects: () => Promise<string[]>;
        listRemote: (target: TargetRef, remoteCwd?: string) => Promise<RemoteSessionListResult>;
        delete: (path: string, target?: TargetRef) => Promise<{ ok: boolean; error?: string }>;
        rename: (path: string, name: string, target?: TargetRef) => Promise<{ ok: boolean; error?: string }>;
        onRemoteUpdated: (callback: (payload: { tabId?: string; remoteKey?: string; remoteCwd: string; sessions: SessionListItem[]; hydratedCount?: number; totalCount?: number }) => void) => () => void;
        onLocalUpdated: (callback: (payload: { cwd: string; sessions: SessionListItem[] }) => void) => () => void;
        setRemoteHydrationPaused: (target: TargetRef, remoteCwd: string, paused: boolean) => Promise<boolean>;
        prioritizeRemote: (target: TargetRef, remoteCwd: string, priority?: number) => Promise<boolean>;
      };
      model: {
        list: () => Promise<ModelConfigItem[]>;
        add: (input: { name: string; baseUrl: string; apiKey?: string; model: string; provider?: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }) => Promise<ModelConfigItem>;
        update: (id: string, input: { name: string; baseUrl: string; apiKey?: string; model: string; provider?: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }) => Promise<ModelConfigItem>;
        discover: (input: { baseUrl: string; apiKey?: string }) => Promise<string[]>;
        delete: (id: string) => Promise<boolean>;
        checkSync: (input: { provider: string; model: string }) => Promise<{ ok: boolean; piModelsPath: string; providerExists: boolean; modelExists: boolean; listModelsContains: boolean; error?: string }>;
        listRemote: (remote: RemoteTarget) => Promise<ModelConfigItem[]>;
        addRemote: (input: { remote: RemoteTarget; baseUrl: string; apiKey?: string; model: string; provider: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }) => Promise<{ ok: boolean; provider: string }>;
        deleteRemote: (input: { remote: RemoteTarget; provider: string }) => Promise<boolean>;
        discoverRemote: (input: { remote: RemoteTarget; baseUrl: string; apiKey?: string }) => Promise<string[]>;
        transplantToWsl: (distro: string) => Promise<{ ok: boolean; error?: string; copied: string[] }>;
        transplantToRemote: (remote: RemoteTarget) => Promise<{ ok: boolean; error?: string; copied: string[] }>;
      };
      remote: {
        /** Prove a server is reachable without opening a tab. "need-password"
         *  drives the login dialog. */
        probe: (remote: RemoteTarget) => Promise<{ status: "ready" | "need-password" | "failed"; error?: string; key: string }>;
        saveHistory: (remote: RemoteTarget) => Promise<RemoteHistoryItem[]>;
        /** Main-discovered connection state (SFTP breaker / probe). */
        onStatus: (callback: (ev: { remoteKey: string; status: "connected" | "failed" | "disconnected"; needPassword?: boolean; error?: string; profile?: { host: string; user: string; port?: number; agentDir?: string } }) => void) => () => void;
        setBrowsePath: (target: TargetRef, path: string) => Promise<boolean>;
        getBrowsePath: (target: TargetRef) => Promise<string | null>;
        getInfo: (target: TargetRef) => Promise<{ host: string; user: string; port?: number; path?: string; password?: string; startPi?: boolean; agentDir?: string; isWsl?: boolean } | null>;
        listHistory: () => Promise<RemoteHistoryItem[]>;
        deleteHistory: (target: { host: string; user: string; port: number; agentDir?: string }) => Promise<boolean>;
      };
      wsl: {
        listDistros: () => Promise<Array<{ name: string; default: boolean; running: boolean; version: number }>>;
        onStatus: (callback: (ev: { distro: string; running: boolean }) => void) => () => void;
      };
      selectDir: () => Promise<string | null>;
    }
