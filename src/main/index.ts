import { app, BrowserWindow, ipcMain, dialog, powerMonitor, Menu, shell, clipboard, screen, Notification, type MenuItemConstructorOptions } from "electron";
import { spawn } from "node:child_process";
import { isAbsolute, relative, sep, join, posix as posixPath, win32 as win32Path } from "node:path";
import { unlinkSync, readFileSync, writeFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { open, readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import SftpClient from "ssh2-sftp-client";
import { Client as SshClient } from "ssh2";
import { resolveWithin, type FileNode } from "./file-tree";
import { workbenchActionFor, type WorkbenchCommand } from "./workbench-accelerators";
import { describePlan, provisionPlan, type ProvisionContent, type ProvisionStep } from "./provision";
import { specForModel } from "../shared/model-specs";
import { lookupModelSpecs } from "./specs-lookup";
import {
  createTab, closeTab, closeAllTabs, getTab, listTabs, setActiveTab,
  resizeTab, writeTab, subscribeTab, getActiveTab, findSshBin, findWslBin,
  getRemoteBrowsePath, setRemoteBrowsePath, buildRemoteKey, setThemeMode,
  startGlobalPiInstall, classifyInstallStage, installGlobalPiFromBundled,
  onTabsChanged, setTabTitle, linkTabSession, repointTabSession, listWslDistros, sanitizeRemoteAgentDir, remoteAgentDir,
  setSessionLabelProvider, restartTab, isPtyTabAlive,
  type TabInfo, type RemoteOpts, type WslOpts,
} from "./pty";
// 模块成员名故意取得短（present/warm/invalidate），在这个万行文件里用命名空间导入
// 限定一下，免得与 index.ts 自己的函数撞名、也免得两套名字指同一件事。
import * as localPi from "./local-pi";
import { ensureLocalSettingsTheme, ensureLocalThemeFiles, syncThemesViaSftp, agentDir, type RemoteThemeSyncResult } from "./theme-sync";
import type { ThemeMode } from "../shared/terminal-theme";
import type { TabSpawnOpts } from "../shared/tab-spawn";
import type { ModelEditorSpec, PiApi, ProviderEditorConfig } from "../shared/model-config-types";
import { encodeCwd, listLocalProjects, parseSessionTextAsync, type SessionEntry } from "./session-list";
import type { SessionListItem } from "../shared/api";
import { parseTreeFileAsync } from "./tree-from-file";
import { createSessionPages, targetFsByteSource } from "./session-pages";
import { coversAppendBoundary, mergeDelta, pageForDialog, planTail, TreePageCache, treePageCache, type CachedTail } from "./tree-page-cache";
import type { TreeEntry } from "../shared/tree-build";
import { PAGE_BUDGET, type TreePageRequest } from "../shared/session-page";
import { requestedMinMessages, resolveTranscriptAttempt, transcriptFromContent, transcriptTailFromSource, type RawTranscriptEntry, type TranscriptTip, type TranscriptWindow } from "./transcript-from-file";
import { describeReadBudget, planRead, recordRead } from "./read-budget";
import { parseRawEntry, rawCodec } from "../shared/session-page";
import { sameSessionPaths } from "../shared/session-paths";
import { hydratedCountOf, needsHydration, nextHydrationBatch } from "../shared/session-hydration";
import { entryFromScan, parseSessionScan, sessionScanCommand, type ScanRecord } from "./remote-session-scan";
import { sessionModelFromTailText, sessionModelOf, type SessionModelInfo } from "../shared/session-model";
import { applyCachedLabels, loadHydrationCache, pruneLabels, rememberLabels, saveHydrationCache, touchDir, type HydrationCacheFile } from "./remote-hydration-cache";
import { sessionLabelOf } from "../shared/session-label";
import { decideSessionLabel } from "./session-label-source";
import { pickWslEventTab } from "./wsl-event-tab";
import { wslToWinPath, parseWslDistroList } from "./wsl";
import { SessionIndex, localTarget, localAgentDirTarget, wslTarget, wslAgentDirTarget, type SessionTarget } from "./session-index";import { appendSessionNameOnDisk, resolveRenameAnchor, sanitizeSessionName } from "./session-rename";
import { connectionOf, execOnConnection, parseSessionNameLookup, sessionNameLookupCommand, type SessionNameInfo } from "./session-name-lookup";
import { ensureShippedAgentHome, syncAgentHomeViaSsh, syncExtensionsViaSftp, SHIPPED_EXTENSION_FILES, SHIPPED_AGENT_FILES, SHIPPED_GLOBAL_FILES, SHADOWED_CONTEXT_FILES, buildSshCatCommand } from "./extension-sync";
import { ensureCuratedPackages, ensureSubagentModel, ensureSubagentToolSurface, installCuratedPackagesViaExec } from "./pi-settings";
import { runSsh2Command, runSsh2CommandWithAuth, type Ssh2AuthMaterial } from "./ssh2-exec";
import { runWslCommand } from "./wsl-exec";
import { inspectCapabilities } from "./capability-report";
import { buildCapabilityReport, type CapabilityReport } from "../shared/capabilities";
import { ensureDefaultSearchConfig, getWebSearchStatus, applySearchPreset, type WebSearchStatus } from "./search-config";
import {
  localSearchConfigBytes,
  markSearchConfigCarried,
  parseXdg,
  searchConfigDue,
  syncSearchConfigViaSftp,
  syncSearchConfigViaSsh,
  syncSearchConfigWsl,
  xdgResolveCommand,
} from "./search-config-sync";
import { nodeContentIo, syncContent } from "./content-sync";
import { runSshCommand } from "./ssh-exec";
import { readLocalPackages, reconcilePackages } from "./package-mirror";
import {
  ensureShippedSkills,
  nodeSkillsIo,
  SHIPPED_SKILL_FILES,
  syncSkills,
  syncSkillsViaSftp,
  syncSkillsViaSsh,
  type CommandRunner,
} from "./skill-sync";
import { debugLog, debugLogDebug, debugLogError, debugLogWarn, flushLog } from "./debug-log";
import { trackIpcHandlersOn } from "./in-flight";
import { drainCorruptReports, onCorruptReport, type CorruptFileReport } from "./json-store";
import { withOpGuard } from "./op-guard";
import { createLagMonitor, type LagMonitor } from "./perf";
import {
  localTarget as localFsTarget,
  isTargetFsError,
  sftpTarget,
  wslTarget as wslFsTarget,
  type Target,
  type TargetFs,
  type TargetFsDeps,
} from "./target-fs";
import {
  createTargetFsFactory,
  isWindowsPath,
  mutationErrorText,
  localBinding,
  sftpBinding,
  sshBinding,
  targetFromTab,
  wslBinding,
} from "./target-fs-channels";
import { INTERNAL_RPC_ID_PREFIX } from "../shared/transcript";
import { startsNewSessionIdentity } from "../shared/extension-ui";
import { clearUiSurface, forgetUiSurface, getUiSurface, observeUiRequest } from "./extension-ui";
import { isSftpMissingPathError } from "./sftp-errors";
import { describeConnectFailure, isSftpPathError, isSshAuthError } from "./sftp-failure";
import { keyAuthAttempts, shouldShortCircuit, authShapeOf, type AuthAttempt, type AuthShape, type BreakerFailure } from "./sftp-auth";
import { setUnattendedEnvOverride } from "./pi-env";
import { APPROVAL_POLICY_ENV } from "../shared/approval";
import {
  closeAllRpcSessions, closeRpcTab, createRpcTab, emitTabNotice, getRpcSession, listRpcSessions, restartRpcSessionsForTarget,
  setUiRequestHandler, switchRpcToTerminal, switchTerminalToRpc,
  type ExtensionUiRequest,
} from "./rpc-session";
import {
  sdkSend, sdkUiResponse, sdkRequest, sdkOnExit, openSdkSession, closeSdkTab, getSdkTab, listSdkTabs, closeAllSdkSessions,
  switchSdkToTerminal, switchTerminalToSdk,
  ensureSdkWorkerStarted,
  setUiRequestHandler as setSdkUiRequestHandler,
} from "./chat-backend/sdk-host";
import { checkAppUpdate, checkRemotePiUpdate, openAppUpdateDownload, runRemotePiUpdate, syncRemotePackages } from "./update-check";
import { getFileDiff, listFileChanges, getFileHistory, diffTextOf, rollbackFileContent, listGitCommits, getFileAt, type FileVersionEvent } from "./diff-session";
import { FileTreeIndex } from "./file-tree-index";
import { startWatching, stopWatching, onFilePath, onStatus } from "./session-watcher";
import { getSettings, getSubagentModelSetting, getSubagentToolsSetting, updateSettings, type AppSettings } from "./settings";
import { fitWindowState, loadWindowState, saveWindowState } from "./window-state";
import { installTray } from "./tray";
import { addLocalProject, addRemoteProject, addWslProject, addModel, updateModel, deleteModel, deleteProject, listModels, listProjects, syncModelToPi, checkPiModelSync,
  verifyConfigFiles,
} from "./projects";

import { listRemoteHistory, saveRemoteHistory, deleteRemoteHistory, findSavedPassword } from "./remote-history";
import { listEmployees, addEmployee, updateEmployee, deleteEmployee, getEmployee, employeeAgentDir } from "./employees";
import { employeeAgentDirOverride, prepareEmployeeHomeForTab, listEmployeeReports, appendEmployeeFeedback } from "./employee-persona";
import { startEmployeeScheduler, notifyTabClosed as notifySchedulerTabClosed, activeEmployeeRuns } from "./employee-scheduler";
import { onTabEvent as onTabEventObserved } from "./tab-events";
import {
  buildCurlProbe, buildPythonProbe, describeProbeAttempts, httpProbeOutcome,
  modelListCandidates, modelListHeaders, parseModelList, splitCurlProbeOutput,
  squeezeText, type ModelProbeAttempt,
} from "./model-discover";

let mainWindow: BrowserWindow | null = null;
/** Timestamp of the last automatic reload after a renderer crash (0 = never).
 *  Guards against a crash-loop: one reload per app run, then leave the
 *  window alone so the user sees the (logged) failure instead of a flicker. */
let crashReloadedAt = 0;
/** Set once teardown starts, so the crash-recovery path never fights the quit. */
let appQuitting = false;
/** Event-loop lag monitor (started on ready) so "卡顿" leaves a number behind. */
let lagMonitor: LagMonitor | null = null;
/** 托盘必须被主进程持有一份引用（局部变量会被 GC，图标随之消失）。 */
let appTray: ReturnType<typeof installTray> = null;
/** 「关窗后还在跑」只说一次（每个进程一次），免得每次关窗都弹通知。 */
let trayHintShown = false;

/** 把窗口叫回来（托盘、第二实例、macOS activate 共用）。 */
function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** 第一次把窗口藏进托盘时解释一下：否则「点了 × 没退出」看起来像 bug。 */
function notifyTrayHintOnce(): void {
  if (trayHintShown) return;
  trayHintShown = true;
  if (!Notification.isSupported()) return;
  try {
    new Notification({
      title: "pipi 仍在后台运行",
      body: "远程任务会继续跑。右键托盘图标可显示窗口或退出。",
    }).show();
  } catch {
    // 通知失败不影响隐藏窗口。
  }
}

/** 托盘：关闭窗口 = 隐藏（设置可改回退出）。图标缺失时返回 null，保持旧行为。 */
function installAppTray(): void {
  appTray = installTray({
    iconPath: join(__dirname, `../../resources/icon.${process.platform === "win32" ? "ico" : "png"}`),
    show: showMainWindow,
    quit: () => {
      appQuitting = true;
      app.quit();
    },
    getCloseToTray: () => {
      try {
        return getSettings().closeToTray;
      } catch {
        return true;
      }
    },
    setCloseToTray: (value) => {
      try {
        updateSettings({ closeToTray: value });
      } catch (error) {
        debugLogWarn("settings", `无法保存 closeToTray: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  });
  debugLog("tray", appTray ? "installed" : "unavailable (icon missing) — 关窗仍会退出");
}

/**
 * Attribute event-loop stalls to the IPC call they happen under.
 *
 * One patch at startup instead of bookkeeping in ~60 handlers: the channel name
 * is exactly the granularity a user report can be matched against ("I clicked
 * the file tree and then it froze" → `ipc:file:list`). Must run BEFORE the first
 * `ipcMain.handle` below.
 */
function trackIpcHandlers(): void {
  trackIpcHandlersOn(ipcMain as unknown as Parameters<typeof trackIpcHandlersOn>[0]);
}

/**
 * 原生菜单适配器（2026-10-20 改）：**Windows/Linux 不装菜单栏**——用户反馈
 * 「项目/编辑/视图/窗口/帮助 这些按钮感觉不需要」，而它们占的是窗口顶部一整行。
 * 菜单里的动作在界面里都有入口（侧边栏、顶部按钮、模型配置对话框），所以缺的不是
 * 功能而是**快捷键载体**；那部分由 `workbench-accelerators.ts` + 本窗口的
 * `before-input-event` 兑现（不做系统级全局快捷键）。
 *
 * macOS 例外：菜单栏在系统顶栏、不占窗口高度，且是 Cmd+C/V/Q 与「退出/关于」的
 * 平台载体，删掉会破坏苹果平台惯例——所以那边照旧装菜单。
 */
function sendWorkbenchCommand(command: WorkbenchCommand): void {
  mainWindow?.webContents.send("workbench:command", command);
}

/** 非 macOS：把菜单里原本的快捷键接到本窗口上（只在这个窗口聚焦时生效）。 */
function installWindowAccelerators(win: BrowserWindow): void {
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown" || input.isAutoRepeat) return;
    const action = workbenchActionFor({
      key: input.key,
      control: input.control,
      meta: input.meta,
      shift: input.shift,
      alt: input.alt,
    });
    if (!action) return;
    event.preventDefault();
    if (action === "fullscreen") win.setFullScreen(!win.isFullScreen());
    else sendWorkbenchCommand(action);
  });
}

function installWorkbenchMenu(): void {
  if (process.platform !== "darwin") {
    // Windows/Linux：没有菜单栏。快捷键由 installWindowAccelerators 接。
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: "项目",
      submenu: [
        { label: "打开本地项目…", accelerator: "Ctrl+O", click: () => sendWorkbenchCommand("project:open") },
        { label: "连接远程服务器…", accelerator: "Ctrl+Shift+O", click: () => sendWorkbenchCommand("remote:connect") },
        { type: "separator" },
        { label: "新建会话", accelerator: "Ctrl+N", click: () => sendWorkbenchCommand("session:new") },
        { label: "关闭当前会话", accelerator: "Ctrl+W", click: () => sendWorkbenchCommand("session:close") },
      ],
    },
    {
      label: "编辑",
      submenu: [
        { role: "undo" }, { role: "redo" }, { type: "separator" },
        { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { label: "显示/隐藏侧栏", accelerator: "Ctrl+B", click: () => sendWorkbenchCommand("view:toggle-sidebar") },
        { label: "显示/隐藏文件面板", accelerator: "Ctrl+Shift+P", click: () => sendWorkbenchCommand("view:toggle-viewer") },
        { label: "切换深色/浅色主题", accelerator: "Ctrl+Shift+L", click: () => sendWorkbenchCommand("view:toggle-theme") },
        { label: "模型配置…", accelerator: "Ctrl+,", click: () => sendWorkbenchCommand("models:configure") },
        { type: "separator" },
        { role: "togglefullscreen", label: "切换全屏" },
      ],
    },
    {
      label: "窗口",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "close" }],
    },
    {
      label: "帮助",
      submenu: [
        { label: "快捷键说明", accelerator: "Ctrl+/", click: () => sendWorkbenchCommand("help:shortcuts") },
        {
          label: "关于 pipi",
          click: () => void dialog.showMessageBox({
            type: "info", title: "关于 pipi", message: "pipi", detail: "远程 AI 编程工作台\n版本 " + app.getVersion(),
          }),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
let remotePollTimer: NodeJS.Timeout | null = null;
let wslStatusTimer: NodeJS.Timeout | null = null;
/** App-bundled extension files re-shipped at startup; drained by the renderer via update:extensions-synced. */
let pendingExtensionSync: string[] = [];

type RemoteSessionCacheEntry = {
  expiresAt: number;
  sessions: SessionEntry[];
  hydrating: boolean;
  /** 派生的「已水合行数」——只给日志/进度用，**不是**调度判据（2026-11-05）。
   *  调度判据是 `needsHydration`：集合怎么增删都不会冲掉别人的进度。 */
  hydratedCount: number;
  hydrationPaused: boolean;
  priority: number;
  lastRequestedAt: number;
  /** 本次缓存生命周期里水合失败过的路径：失败行三样都空着，不排除就会变成热循环。
   *  随条目过期一起消失（瞬断自愈、坏行不烧链路）。 */
  attempted: Set<string>;
};

type SftpLease = {
  key: string;
  client: SftpClient;
  homeDir: string;
  lastUsedAt: number;
  refCount: number;
  idleTimer: NodeJS.Timeout | null;
  connectPromise: Promise<SftpLease> | null;
};

/**
 * RPC commands the renderer issues on a TIMER (tree refresh, liveness probe,
 * capability refresh) rather than in response to a user action. Their route
 * lines are repetition — 24k of 28k `[rpc-send]` lines measured — so they are
 * logged at debug while the app's own actions stay at info. See docs/robustness-plan.md A3.
 */
const POLL_RPC_COMMANDS = new Set<string>([
  "get_entries",
  "get_session_stats",
  "get_state",
  "get_commands",
  "get_available_models",
  "get_available_thinking_levels",
  "get_tree",
  "get_messages",
]);

const REMOTE_SESSION_CACHE_TTL_MS = 12_000;
// Idle TTL for the shared SFTP lease. 20s was too aggressive: every lease
// expiry destroys the connection (client-side clean close → sshd logs
// "Received disconnect :11"), and the next poll re-creates it — a fresh
// server login on every cycle. That churn showed up in server logs as
// "login, dies ~20s later, repeated every ~20s". 2 minutes keeps the
// connection warm across polls/hydration while still reclaiming idle conns.
const SFTP_IDLE_TTL_MS = 120_000;
/** Budget for the transcript provider's INTERNAL get_state probe. Small response
 *  (hundreds of bytes), so it stays far below HISTORY_REQUEST_TIMEOUT_MS: if pi
 *  cannot answer even this, the RPC fallback would not fare better. */
const TRANSCRIPT_STATE_TIMEOUT_MS = 12_000;

/** Budget for the tail reader's `get_entries {since}` tip probe: a tiny response, but it
 *  queues behind pi's boot on a fresh tab, so it gets the same budget as `get_state`. */
const TRANSCRIPT_TIP_TIMEOUT_MS = 12_000;
const REMOTE_SESSION_EAGER_PARSE_LIMIT = 0;
const REMOTE_SESSION_HEAD_HYDRATE_LIMIT = 5;
// Batch of 8 (up from 4): OpenSSH sftp-server serializes requests on one
// connection, so a batch of N files ≈ N×(head+tail) RTTs either way — bigger
// batches only cut the per-batch bookkeeping (lease round-trip, IPC emit,
// renderer map churn), not the wire time. 50 sessions ≈ 6 passes instead of
// 12. The 2-global-concurrent cap still bounds total in-flight reads.
/** 一次 exec 扫描整批带走（成本与批大小无关）：真正的上限只剩 4 MB 的输出截断。 */
const REMOTE_SESSION_HYDRATE_BATCH_SIZE = 400;
const REMOTE_SESSION_MAX_CONCURRENT_HYDRATIONS = 2;
const REMOTE_SESSION_READ_BYTE_LIMIT = 128 * 1024;
/** Tail window for oversize session files: pi appends session_info (rename)
 *  entries to the END of the JSONL — mirror pty.ts's local head+tail read.
 *  FALLBACK ONLY (2026-10-20): a rename entry can be megabytes away from EOF
 *  once the conversation continues (measured: 3.7 MB past the last entry in a
 *  25 MB session), so the name is read on the server instead — see
 *  `session-name-lookup.ts`. This window only runs when that exec is refused. */
const REMOTE_SESSION_TAIL_READ_BYTES = 64 * 1024;
const remoteSessionCache = new Map<string, RemoteSessionCacheEntry>();
/** 盘上的标签缓存（按 (path, size) 复用）：一次冷启水合之后，重启不再重读内容。 */
let hydrationLabelCache: HydrationCacheFile | null = null;
let hydrationSaveTimer: NodeJS.Timeout | null = null;
function hydrationCacheFile(): string {
  return join(app.getPath("userData"), "remote-hydration-cache.json");
}
function labelsFor(dirKey: string): HydrationCacheFile["dirs"][string] | undefined {
  hydrationLabelCache ??= loadHydrationCache(hydrationCacheFile());
  return hydrationLabelCache.dirs[dirKey];
}
/** 记住一批刚水合的行，并（节流）落盘：一次冷启 9 批只写一两次。 */
function rememberHydrationLabels(dirKey: string, rows: SessionEntry[]): void {
  hydrationLabelCache ??= loadHydrationCache(hydrationCacheFile());
  hydrationLabelCache = touchDir(hydrationLabelCache, dirKey);
  hydrationLabelCache.dirs[dirKey] = rememberLabels(hydrationLabelCache.dirs[dirKey], rows);
  scheduleHydrationCacheSave();
}
/** 节流落盘：一次冷启 9 批只写一两次（写不进去只是下次多读一遍，不影响正确性）。 */
function scheduleHydrationCacheSave(): void {
  if (hydrationSaveTimer) clearTimeout(hydrationSaveTimer);
  hydrationSaveTimer = setTimeout(() => {
    hydrationSaveTimer = null;
    if (!hydrationLabelCache) return;
    try {
      saveHydrationCache(hydrationCacheFile(), hydrationLabelCache);
    } catch {
      /* see above */
    }
  }, 300);
  hydrationSaveTimer.unref?.();
}
/** 退出前把还没写的标签刷一次（节流窗口内关窗不该丢掉这次冷启的成果）。 */
function flushHydrationCacheNow(): void {
  if (!hydrationLabelCache) return;
  if (hydrationSaveTimer) {
    clearTimeout(hydrationSaveTimer);
    hydrationSaveTimer = null;
  }
  try {
    saveHydrationCache(hydrationCacheFile(), hydrationLabelCache);
  } catch {
    /* ignore */
  }
}
const sftpLeases = new Map<string, SftpLease>();
/** Latest connection profile seen per remoteKey. Background session
 *  hydration is keyed by remoteKey, so it needs the profile even when no tab
 *  exists for that server ("virtual target" flows — see resolveTarget). */
const remoteProfiles = new Map<string, RemoteOpts>();
function rememberRemoteProfile(remote: RemoteOpts | undefined): void {
  if (remote?.host && remote.user) remoteProfiles.set(stableRemoteKey(remote), remote);
}

// Remote theme sync cache: skip re-uploading theme files on every connect.
const remoteThemeSyncAt = new Map<string, number>();
const REMOTE_THEME_SYNC_TTL_MS = 15 * 60 * 1000;
let activeRemoteHydrations = 0;
// Last WSL session list emitted per distro (change-forwarder dedup: only a
// file-set change re-emits; mtime drift only syncs titles).
const wslLastEmittedSessions = new Map<string, SessionEntry[]>();

// --- Live session list sync (local + WSL) ----------------------------------
// All session listing/caching for filesystem-backed targets lives in
// SessionIndex (session-index.ts): the renderer's session:list / WSL branch
// of session:list-remote, the 4s active-cwd poll, the active-tab session
// cache and the change push all cross the same seam.
const sessionIndex = new SessionIndex();
// WSL home resolution is injected (async, non-blocking) so the click path
// never spawnSync's wsl.exe — mirrors the no-sync-spawn rule in
// docs/invariants.md.
sessionIndex.setWslHomeResolver(getWslHomeAsync);
const fileTreeIndex = new FileTreeIndex();

/**
 * Tab titles for local/WSL sessions read their label from SessionIndex — the
 * one module that parses session files. `pty.ts` used to keep its own
 * head+tail 64 KiB reader, and THAT duplicate is how a rename entry sitting
 * 3.7 MB before EOF showed up as “no name” and fell back to the first user
 * message (docs/diagnosis/2026-10-20.md).
 *
 * When to publish a cached row and when to re-read is the pure decision in
 * `session-label-source.ts` (a stale row must never overwrite a newer title;
 * a live session must not be re-parsed per append); this provider only supplies
 * the inputs and performs the refresh it asks for.
 */
const sessionLabelRefreshAt = new Map<string, number>();

function scopeKey(target: SessionTarget, cwd: string): string {
  return `${target.kind === "wsl" ? `wsl:${target.distro}` : "local"}\u0000${cwd}`;
}

function fileMtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null; // transiently locked / already gone: the cached row stands
  }
}

setSessionLabelProvider((sessionPath, scope) => {
  // A remote session file lives on the server: its label comes from the SFTP
  // session list (hydration), never from a local read.
  if (scope.remote) return null;
  const target = scope.wsl ? wslTarget(scope.wsl.distro) : localTarget();
  const now = Date.now();
  const decision = decideSessionLabel({
    row: sessionIndex.cached(target, scope.cwd)?.find((item) => item.path === sessionPath),
    fileMtime: fileMtimeMs(sessionPath),
    lastRefreshAt: sessionLabelRefreshAt.get(scopeKey(target, scope.cwd)) ?? 0,
    now,
  });
  if (decision.refresh) {
    // Its change event lands on `syncLocalTabTitles` below — that is how the
    // title actually reaches the tab bar.
    sessionLabelRefreshAt.set(scopeKey(target, scope.cwd), now);
    void sessionIndex.refresh(target, scope.cwd).catch((error: unknown) => {
      debugLog("sessions", `label refresh failed (${scope.cwd}): ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  return decision.publish;
});

/** Push labels from a fresh local list onto the tabs that show those files. */
function syncLocalTabTitles(cwd: string, sessions: SessionEntry[]): void {
  for (const t of listTabs()) {
    if (t.remote || t.wsl || !t.sessionPath || t.cwd !== cwd) continue;
    const entry = sessions.find((s) => s.path === t.sessionPath);
    const label = entry ? sessionLabelOf(entry) : null;
    if (label) setTabTitle(t.id, label);
  }
}

function startSessionsPoll(target: SessionTarget, cwd: string): void {
  sessionIndex.startPolling(target, cwd);
}

function stopSessionsPoll(): void {
  sessionIndex.stopPolling();
}

/** The target for a tab's session list: WSL tabs map to their distro,
 *  everything filesystem-backed is local. (SSH/SFTP is a different
 *  transport — the remote cache + hydration pipeline, not this seam.) */
function sessionTargetForTab(t: TabInfo): SessionTarget {
  return t.wsl ? wslTarget(t.wsl.distro) : localTarget();
}

function emitRemoteSessionsUpdated(payload: {
  /** Present for tab-bound flows (WSL, active remote tab). */
  tabId?: string;
  /** Connection profile key — the tab-independent identity of a remote
   *  server. The renderer caches remote session lists by this when present. */
  remoteKey?: string;
  remoteCwd: string;
  sessions: SessionEntry[];
  hydratedCount?: number;
  totalCount?: number;
}): void {
  mainWindow?.webContents.send("session:remote-updated", payload);
  // Tab-bound flows also refresh the open tab's label; a pure profile flow
  // (no tab) has no label to sync.
  if (payload.tabId) syncRemoteTabTitles(payload.tabId, payload.remoteCwd, payload.sessions);
}

/**
 * Which tab a WSL SessionIndex change event belongs to. The 4s poll runs for
 * the ACTIVE WSL tab, so the polled scope is the strongest signal; with two
 * tabs of the same distro open, first-by-distro insertion order would
 * attribute the event to the wrong tabId (the sidebar's remoteSessions cache
 * and hydration-idle clear key on tabId). Fallback: exact path match, then
 * any tab of the distro. Pure core (pickWslEventTab) is unit-tested.
 */
function resolveWslEventTab(target: { kind: string; distro?: string }, cwd: string): TabInfo | undefined {
  if (target.kind !== "wsl") return undefined;
  const polled = sessionIndex.getPolledScope();
  const active = getActiveTab();
  const picked = pickWslEventTab(
    listTabs(),
    active && active.wsl?.distro === target.distro ? active : undefined,
    !!(polled && polled.target.kind === "wsl" && polled.target.distro === target.distro && polled.cwd === cwd),
    target.distro ?? "",
    cwd,
  );
  return picked ? getTab(picked.id) : undefined;
}

/**
 * Sync remote tab titles (and blank-tab → session links) from a session
 * list. Called whenever remote sessions are fetched/hydrated, so a middle
 * tab's title follows its session label — the same rule as local tabs.
 */
function syncRemoteTabTitles(tabId: string, remoteCwd: string, sessions: SessionEntry[]): void {
  const origin = getTab(tabId);
  if (!origin) return;
  // WSL tabs are matched by distro + resolved path (they have no remoteKey);
  // SSH tabs by host key + browse path. Both follow the same rules below:
  // sync linked tabs' titles and link blank tabs to their session file.
  const isWsl = !!origin.wsl;
  if (!isWsl && !origin.remote) return;
  const sameProject = (t: TabInfo): boolean => {
    if (isWsl) {
      return !!t.wsl && t.wsl.distro === origin.wsl!.distro &&
        (t.wsl.path ?? "~") === remoteCwd;
    }
    return !!t.remote && t.remoteKey === origin.remoteKey &&
      (t.remoteBrowsePath ?? t.remote?.path ?? "~") === remoteCwd;
  };
  // Connection-only tabs (startPi:false, "· 连接") never run pi — exclude them
  // from both title sync and blank-tab linking. WSL tabs always run pi.
  const tabs = listTabs().filter((t) => sameProject(t) && t.remote?.startPi !== false);
  const linked = new Set(tabs.map((t) => t.sessionPath).filter((p): p is string => !!p));
  const labelFor = (s: SessionEntry): string | null => sessionLabelOf(s);
  for (const t of tabs) {
    if (!t.sessionPath) continue;
    const s = sessions.find((x) => x.path === t.sessionPath);
    if (!s) continue;
    const label = labelFor(s);
    if (label) setTabTitle(t.id, label);
  }
  // Blank tabs ("+ 新建会话"): the newest unlinked session belongs to the
  // oldest blank tab, mirroring the local dir-watch heuristic.
  const blanks = tabs.filter((t) => !t.sessionPath).sort((a, b) => a.createdAt - b.createdAt);
  if (blanks.length > 0) {
    const unlinked = sessions
      .filter((s) => !linked.has(s.path) && s.mtime >= blanks[0].createdAt - 500)
      .sort((a, b) => b.mtime - a.mtime);
    for (const blank of blanks) {
      const s = unlinked.shift();
      if (!s) break;
      linkTabSession(blank.id, s.path, labelFor(s));
    }
  }
}

function stableRemoteKey(remote: RemoteOpts): string {
  return createHash("sha1")
    .update(JSON.stringify({
      host: remote.host,
      user: remote.user,
      port: remote.port ?? 22,
      path: remote.path ?? "~",
      // Different agentDir = different data space (shared-account isolation):
      // caches, leases and title links must not cross-contaminate.
      agentDir: remote.agentDir ?? "",
    }))
    .digest("hex");
}

function remoteSessionCacheKey(remote: RemoteOpts, remoteCwd: string): string {
  return `${stableRemoteKey(remote)}::sessions::${remoteCwd}`;
}

function getCachedRemoteSessions(key: string): RemoteSessionCacheEntry | null {
  const hit = remoteSessionCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    remoteSessionCache.delete(key);
    return null;
  }
  return hit;
}

function setCachedRemoteSessions(
  key: string,
  sessions: SessionEntry[],
  opts: {
    hydrating?: boolean;
    hydrationPaused?: boolean;
    priority?: number;
    lastRequestedAt?: number;
    /** 失败行集合：写回水合结果时必须带上，否则失败行会被反复重试。 */
    attempted?: Set<string>;
  } = {},
): SessionEntry[] {
  remoteSessionCache.set(key, {
    expiresAt: Date.now() + REMOTE_SESSION_CACHE_TTL_MS,
    sessions,
    hydrating: opts.hydrating ?? false,
    // 派生值：不为「水合到第几行」单独记状态（那正是集合一变就归零的水位线）。
    hydratedCount: hydratedCountOf(sessions),
    hydrationPaused: opts.hydrationPaused ?? false,
    priority: opts.priority ?? 0,
    lastRequestedAt: opts.lastRequestedAt ?? Date.now(),
    attempted: opts.attempted ?? new Set<string>(),
  });
  return sessions;
}

/** Remove ONE deleted session from the remote caches, keeping every other row's
 *  hydration.
 *
 *  水合进度是**按行**的（`needsHydration` 只看行自己的数据），所以这里删一行就完事：
 *  既不需要搬水位，也不需要动 `attempted`。
 */
function dropRemoteSession(remote: RemoteOpts, path: string): void {
  const prefix = stableRemoteKey(remote);
  for (const [key, entry] of remoteSessionCache.entries()) {
    if (!key.startsWith(prefix)) continue;
    if (!entry.sessions.some((s) => s.path === path)) continue;
    entry.sessions = entry.sessions.filter((s) => s.path !== path);
    entry.hydratedCount = hydratedCountOf(entry.sessions);
    entry.attempted.delete(path);
  }
}

/** Rewrite one session's hydrated name in the remote caches after a rename.
 *
 * A re-list is metadata-only (name/firstMessage come from a later hydration),
 * and `mergeRemoteSessionEntries` carries a previous name forward — so without
 * this the sidebar would snap back to the OLD name until the file was
 * re-hydrated (or, on a big session, until the tail window happened to cover
 * the appended entry again). No connection work: this is the cache we own. */
function patchRemoteSessionName(remote: RemoteOpts, path: string, name: string): void {
  const prefix = stableRemoteKey(remote);
  for (const [key, entry] of remoteSessionCache.entries()) {
    if (!key.startsWith(prefix)) continue;
    if (!entry.sessions.some((s) => s.path === path && s.name !== name)) continue;
    entry.sessions = entry.sessions.map((s) => (s.path === path ? { ...s, name } : s));
  }
}

function setRemoteSessionHydrationPaused(key: string, paused: boolean): void {
  const hit = remoteSessionCache.get(key);
  if (!hit) return;
  hit.hydrationPaused = paused;
}

/** Only the project the user is actually looking at should hydrate.
 *
 * Background hydration of OTHER projects starves the focused one: the scheduler
 * runs only 2 hydrations at a time and sorts entries that still need their
 * "head" pass first, so a project the user merely expanded earlier keeps taking
 * the slots — on a slow link that is most of the perceived "打开远程项目很慢".
 * Focusing pauses every other entry; focusing AGAIN self-heals, because
 * markRemoteSessionPriority clears the pause for the matching key. */
function focusRemoteSessionHydration(key: string): void {
  for (const [cacheKey, entry] of remoteSessionCache.entries()) {
    if (cacheKey !== key) entry.hydrationPaused = true;
  }
}

function markRemoteSessionPriority(key: string, priority: number): void {
  const now = Date.now();
  for (const [cacheKey, entry] of remoteSessionCache.entries()) {
    if (cacheKey === key) {
      entry.priority = priority;
      entry.lastRequestedAt = now;
      entry.hydrationPaused = false;
    } else if (entry.priority > priority) {
      entry.priority = priority;
    }
  }
}

async function destroySftpLease(lease: SftpLease): Promise<void> {
  if (lease.idleTimer) {
    clearTimeout(lease.idleTimer);
    lease.idleTimer = null;
  }
  sftpLeases.delete(lease.key);
  try {
    await lease.client.end();
  } catch {
    /* ignore */
  }
}

function scheduleSftpLeaseCleanup(lease: SftpLease): void {
  if (lease.idleTimer) clearTimeout(lease.idleTimer);
  lease.idleTimer = setTimeout(() => {
    if (lease.refCount > 0) return;
    void destroySftpLease(lease);
  }, SFTP_IDLE_TTL_MS);
}

/** Recent remote CONNECT failures keyed by the readable profile key (no path:
 *  one broken server is one problem, however many projects it hosts). Without
 *  this, every caller — session-hydration batches, the 4s title poll, the 6s
 *  tree poll — retried a dead server independently, each attempt paying a full
 *  TCP + auth round trip: a connect storm that made the whole machine crawl
 *  while the UI showed "正在加载…". */
const sftpFailures = new Map<string, BreakerFailure>();
const SFTP_FAILURE_COOLDOWN_MS = 20_000;
/** Auth failures stay "known-bad" much longer: retrying cannot help until a
 *  credential changes, and the user must be asked for a password instead. */
const SFTP_AUTH_FAILURE_COOLDOWN_MS = 60_000;

/** Push a remote connection state to the renderer (sidebar dot + login
 *  dialog). Emitted by the SFTP breaker and by remote:probe, so the dot is
 *  correct no matter which entry path discovered the failure. The password is
 *  deliberately NOT sent back — the renderer is about to ask for one. */
function emitRemoteStatus(
  remote: RemoteOpts,
  status: "connected" | "failed" | "disconnected",
  extra?: { needPassword?: boolean; error?: string },
): void {
  mainWindow?.webContents.send("remote:status", {
    remoteKey: buildRemoteKey(remote),
    status,
    needPassword: extra?.needPassword ?? false,
    error: extra?.error,
    profile: { host: remote.host, user: remote.user, port: remote.port ?? 22, agentDir: remote.agentDir },
  });
}

/** Push a WSL distro's running state to the renderer (sidebar dot). Same
 *  family as emitRemoteStatus: whoever discovers the truth pushes it, so the
 *  dot is correct regardless of which entry path changed the state. */
function emitWslStatus(distro: string, running: boolean): void {
  mainWindow?.webContents.send("wsl:status", { distro, running });
}

/** Poll `wsl.exe -l -v` every 5s and emit wsl:status when a distro's running
 *  state changes. Single-flight: a slow poll (cold wsl service) must not pile
 *  up. Emits for ALL installed distros — the renderer keeps a per-distro map,
 *  and rows that don't exist yet simply don't subscribe to anything. */
function startWslStatusPoll(): void {
  if (process.platform !== "win32") return;
  let lastRunning = new Map<string, boolean>();
  let inFlight = false;
  const tick = async (): Promise<void> => {
    if (inFlight) return;
    inFlight = true;
    try {
      const distros = await listWslDistros();
      const next = new Map<string, boolean>();
      let changed = false;
      for (const d of distros) {
        next.set(d.name, d.running);
        if (lastRunning.get(d.name) !== d.running) changed = true;
      }
      // A distro disappearing from the list (uninstalled) counts as stopped.
      if (distros.length !== lastRunning.size) changed = true;
      lastRunning = next;
      if (!changed) return;
      for (const [name, running] of next) emitWslStatus(name, running);
    } catch {
      // wsl.exe missing or failing: report every known distro as stopped.
      if (lastRunning.size === 0) return;
      for (const [name] of lastRunning) emitWslStatus(name, false);
      lastRunning = new Map();
    } finally {
      inFlight = false;
    }
  };
  void tick();
  wslStatusTimer = setInterval(() => void tick(), 5000);
}

/** Default private keys for key-auth servers (best effort, in preference
 *  order). ssh2 accepts several and tries them in turn. */
async function defaultPrivateKeys(): Promise<Buffer[]> {
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (!home) return [];
  const keys: Buffer[] = [];
  for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
    try {
      keys.push(await readFile(join(home, ".ssh", name)));
    } catch {
      /* key not present */
    }
  }
  return keys;
}

/** SSH auth material for a profile. The probe and the SFTP lease MUST use the
 *  same material: when the probe could authenticate but SFTP could not, the
 *  sidebar went green while every session/file read failed auth — the
 *  "connected but 正在加载会话信息 forever" bug.
 *
 *  2026-11-13 真机修（49）：无密码 profile 的认证材料有两个实锤缺陷——
 *  ① `agent` 默认挂 `\\.\pipe\openssh-ssh-agent`，Windows 的 ssh-agent 服务
 *  停用（Stopped/Disabled 是常见默认）时 ssh2 直接抛 "Invalid cygwin unix
 *  socket path"，连后面的密钥尝试都到不了；② `privateKey` 传 Buffer 数组
 *  被 ssh2 静默拒绝（"All configured authentication methods failed"）——它只认
 *  单值（探针实锤：单把 ed25519 PASS、[ed,rsa] 数组 FAIL）。现在：agent 只在
 *  SSH_AUTH_SOCK 真的设置时挂；多密钥由 `sftp-auth.ts` 的候选列表**逐把尝试**。 */
async function remoteAuthOptions(remote: RemoteOpts): Promise<Record<string, unknown>> {
  if (remote.password) return { password: remote.password };
  const keys = await defaultPrivateKeys();
  return { keyAuthAttempts: keyAuthAttempts(process.env, keys) };
}

async function getSftpLease(remote: RemoteOpts): Promise<SftpLease> {
  // Every SFTP round-trip is a chance to learn/refresh this server's profile
  // (incl. a password the user just typed): keep it for background hydration.
  rememberRemoteProfile(remote);
  const key = stableRemoteKey(remote);
  const breakerKey = buildRemoteKey(remote);
  // Circuit breaker: a fresh failure short-circuits WITHOUT touching the
  // network, so a broken server cannot be hammered by every caller at once.
  // 冷却按**凭据形状**判定（sftp-auth.ts）：无密码轮询的认证失败不把带密码的
  // 合法调用一起挡住——否则用户输完密码后 file:list 仍被短路，登录框反复弹
  // （2026-11-13 真机死循环的机制）。
  const shape: AuthShape = remote.password ? "password" : "key";
  const failure = sftpFailures.get(breakerKey);
  const cooldown = failure?.auth ? SFTP_AUTH_FAILURE_COOLDOWN_MS : SFTP_FAILURE_COOLDOWN_MS;
  if (shouldShortCircuit(failure, shape, Date.now(), cooldown)) {
    throw new Error(failure!.error);
  }
  sftpFailures.delete(breakerKey);
  const existing = sftpLeases.get(key);
  if (existing) {
    if (existing.connectPromise) return existing.connectPromise;
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    return existing;
  }

  const lease: SftpLease = {
    key,
    client: new SftpClient(),
    homeDir: "~",
    lastUsedAt: Date.now(),
    refCount: 0,
    idleTimer: null,
    connectPromise: null,
  };
  sftpLeases.set(key, lease);
  lease.connectPromise = (async () => {
    try {
      // Same auth material as remote:probe — otherwise a key-auth server
      // probes green and then fails every SFTP call. 无密码 profile 逐把密钥
      // 尝试（ssh2 单值限制 + agent 只在 SSH_AUTH_SOCK 存在时挂，见
      // remoteAuthOptions 的 2026-11-13 补记）。
      const auth = await remoteAuthOptions(remote);
      const attempts: Array<Record<string, unknown>> = auth.password
        ? [auth]
        : (auth.keyAuthAttempts as AuthAttempt[]).length > 0
          ? (auth.keyAuthAttempts as AuthAttempt[]).map((a) => a as unknown as Record<string, unknown>)
          : [{}];
      let lastError: unknown;
      let connected = false;
      for (const attempt of attempts) {
        try {
          await lease.client.connect({
            host: remote.host,
            port: remote.port ?? 22,
            username: remote.user,
            ...attempt,
            readyTimeout: 15000,
          });
          connected = true;
          break;
        } catch (e) {
          lastError = e;
          // agent 不可用（服务停用）等连接层错误不算「试完」：下把密钥继续。
          // 认证拒绝也继续（下一把密钥可能是对的）。
        }
      }
      if (!connected) throw lastError ?? new Error("没有可用的 SSH 凭据（无密钥且无密码）");
      lease.homeDir = await lease.client.realPath(".");
      lease.lastUsedAt = Date.now();
      sftpFailures.delete(breakerKey);
      lease.connectPromise = null;
      return lease;
    } catch (error) {
      sftpLeases.delete(key);
      try { await lease.client.end(); } catch { /* ignore */ }
      // Never-open-breaker for a path error: that is not a connect problem.
      if (isSftpPathError(error)) throw error;
      const auth = isSshAuthError(error);
      const reason = describeConnectFailure(error);
      sftpFailures.set(breakerKey, { at: Date.now(), error: reason, auth, shape } satisfies BreakerFailure);
      console.error(`[remote] connect failed (${breakerKey}):`, reason, auth ? "[auth]" : "");
      emitRemoteStatus(remote, auth ? "disconnected" : "failed", { needPassword: auth, error: reason });
      throw error;
    }
  })();
  return lease.connectPromise;
}

// --- WSL path helpers --------------------------------------------------------

/** Convert a Linux path inside a WSL distro to a Windows UNC path.
 *  NOTE: callers must pre-resolve `~` (via resolveWslPath / getWslHome) before
 *  calling this; the `~` special-casing below is a defensive fallback only.
 *  Already-UNC paths (e.g. sidebar session paths) pass through unchanged.
 *  Shared with wsl.ts (unit-tested there). */
// (implemented in ./wsl as wslToWinPath; re-exported for local call sites)

/** WSL home per distro. Only successful results are cached, so a cold-start
 *  timeout/failure is retried on the next call instead of poisoning the session
 *  with a wrong fallback home. */
const wslHomeCache = new Map<string, string>();

/** Async (non-blocking) variant of getWslHome for background provisioning:
 *  same cache, so a sync call earlier in the click path makes this resolve
 *  instantly; on timeout/error falls back to the same un-cached guess. Never
 *  blocks the main-process event loop (spawn, not spawnSync). */
function getWslHomeAsync(distro: string): Promise<string> {
  const cached = wslHomeCache.get(distro);
  if (cached) return Promise.resolve(cached);
  const fallback = `/home/${distro.split("-")[0].toLowerCase()}`;
  return new Promise((resolve) => {
    const proc = spawn("wsl.exe", ["-d", distro, "--", "bash", "-c", "echo $HOME"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        /* already dead */
      }
      resolve(fallback);
    }, 5000);
    proc.stdout?.on("data", (d: Buffer | string) => {
      out += d.toString();
    });
    proc.on("error", () => {
      clearTimeout(timer);
      resolve(fallback);
    });
    proc.on("close", () => {
      clearTimeout(timer);
      const home = out.trim();
      if (home) wslHomeCache.set(distro, home);
      resolve(home || fallback);
    });
  });
}

/**
 * Resolve a WSL path that may start with ~ to an absolute Linux path.
 *
 * Async on purpose: this sat on the click path (tab:create, file:list,
 * file:write/delete, session:delete, file:reveal) and used `spawnSync` — a cold
 * wsl.exe blocked the ENTIRE main process (every IPC, every terminal stream)
 * for up to 5s. The probe is cached and pre-warmed when distros are listed, and
 * a miss now costs an await instead of a freeze. Do NOT replace this with a
 * synchronous guess: a wrong base directory would be used for destructive file
 * operations.
 */
async function resolveWslPath(distro: string, linuxPath: string): Promise<string> {
  const p = (linuxPath ?? "").trim();
  if (p === "~" || p === "") return getWslHomeAsync(distro);
  if (p.startsWith("~/")) return (await getWslHomeAsync(distro)) + "/" + p.slice(2);
  return p;
}

/**
 * Ship app-internal pi content into a WSL distro's ~/.pi/agent (extensions and
 * agents) via the \\wsl$ UNC filesystem (the app already reads WSL sessions
 * this way — see SessionIndex's WSL adapter). RPC-backed WSL chat tabs navigate
 * the session tree through the pipi-tree-nav extension command, which must
 * exist on the DISTRO side; without it the navigation prompt falls through to a
 * normal LLM turn. Same journal rules as the local sync (our own sources are
 * overwritten, a delegation file the user edited inside the distro is kept),
 * and a no-op once in sync. Fully async: UNC I/O on the main thread can stall.
 */
async function syncWslExtensions(distro: string): Promise<void> {
  try {
    const winHome = wslToWinPath(distro, await getWslHomeAsync(distro));
    const agentHome = join(winHome, ".pi", "agent");
    // The root context file rides the same UNC sync, behind the CLAUDE guard:
    // our AGENTS.md would silently outrank a user's CLAUDE.md (pi's candidate
    // order — see SHADOWED_CONTEXT_FILES), so a distro that has one is skipped.
    const shadowed = SHADOWED_CONTEXT_FILES.some((name) => existsSync(join(agentHome, name)));
    if (shadowed) console.log(`[instructions] WSL ${distro}: standing down, a user context file lives in ${agentHome}`);
    for (const [dir, files, label] of [
      ["extensions", SHIPPED_EXTENSION_FILES, "extensions"],
      ["agents", SHIPPED_AGENT_FILES, "agents"],
      ...(shadowed ? [] : ([["", SHIPPED_GLOBAL_FILES, "instructions"]] as const)),
    ] as const) {
      const result = await syncContent(nodeContentIo(dir ? join(agentHome, dir) : agentHome), files);
      if (result.written.length > 0 || result.retired.length > 0) {
        console.log(
          `[${label}] WSL ${distro}: wrote ${result.written.length}, kept ${result.diverged.length} edited, retired ${result.retired.length}`,
        );
      }
    }
  } catch (e) {
    console.error(`[extensions] WSL ${distro} sync failed:`, e instanceof Error ? e.message : String(e));
  }
}

/**
 * Same provisioning for skills, which live in a tree under ~/.pi/agent/skills.
 * The classification rules (skill-sync.ts: 只读订阅 + 偏离保留) run over the UNC
 * file system through the shared io adapter, so a skill the user edited inside
 * the distro is kept rather than overwritten. Async like the extension path —
 * UNC I/O on the main thread can stall.
 */
async function syncWslSkills(distro: string): Promise<void> {
  try {
    const winHome = wslToWinPath(distro, await getWslHomeAsync(distro));
    const result = await syncSkills(nodeSkillsIo(join(winHome, ".pi", "agent", "skills")));
    if (result.written.length > 0 || result.retired.length > 0) {
      console.log(
        `[skills] WSL ${distro}: wrote ${result.written.length}, retired ${result.retired.length}`,
      );
    }
  } catch (e) {
    console.error(`[skills] WSL ${distro} sync failed:`, e instanceof Error ? e.message : String(e));
  }
}

/** Last-shipped content digest per key-auth server: a re-connect with
 *  unchanged shipped extensions skips the ssh round-trip entirely; an app
 *  upgrade changes the digest and re-syncs on the next connect. */
const remoteKeyExtSyncHash = new Map<string, string>();

/** Servers/distros whose curated-package ensure already ran in this process.
 *  The clause is idempotent by itself (`test -d`), but asking costs a round
 *  trip — and a reconnect is exactly when round trips are scarce (ADR 0018 补记). */
const remotePackagesEnsured = new Set<string>();

/** Digest of everything the app provisions into an agent dir — extensions AND
 *  agents AND the skills tree — so adding, removing or editing any of them
 *  re-syncs on the next connect. Rel paths are folded in, so a moved file is a
 *  change too. */
function shippedProvisionDigest(): string {
  const trees = [...SHIPPED_EXTENSION_FILES, ...SHIPPED_AGENT_FILES].map((f) => `${f.relPath}\u0002${f.content}`);
  return createHash("sha256")
    .update(trees.join("\u0000"))
    .update("\u0001")
    .update(SHIPPED_SKILL_FILES.map((f) => `${f.relPath}\u0002${f.content}`).join("\u0000"))
    .digest("hex");
}

/**
 * Ship app-bundled pi extensions to a KEY-AUTH (passwordless) remote over
 * ssh.exe — the app holds no SFTP credentials for those servers, but ssh.exe
 * already carries the session (rpc-session.ts runs `pi --mode rpc` through
 * it). BatchMode=yes makes a server that actually requires a password fail
 * fast instead of hanging at a prompt; failures are logged, never fatal.
 * Runs in the background from tab:create (= the connect action), so "right
 * after the user connects" is exactly when the extension lands — the next
 * pi start picks it up. agentDir overrides are skipped (the remote command
 * would need to expand a custom data dir; rare enough to stay manual).
 */
/** Read a remote file over ssh.exe (key-auth remotes have no SFTP lease, but
 *  ssh.exe already carries the session). BatchMode fails fast on servers that
 *  actually need a password; returns "" on any failure (never throws). The
 *  remote path is base64-embedded via buildSshCatCommand, so quoting cannot
 *  break the Windows spawn → ssh.exe → bash chain. */
function sshCatRemoteFile(remote: RemoteOpts, remotePath: string, timeoutMs = 30000): Promise<string> {
  return runSshCommand({
    remote,
    sshBin: findSshBin() ?? "ssh.exe",
    command: buildSshCatCommand(remotePath),
    timeoutMs,
  }).then((result) => (result.ok ? result.stdout : ""));
}

/** 计划里这一步要不要真的跑（`run` 才跑；`skip` 的 reason 已经进了调试日志）。 */
function planned(plan: readonly ProvisionStep[], content: ProvisionContent): boolean {
  return plan.find((step) => step.content === content)?.action === "run";
}

function syncKeyAuthExtensions(remote: RemoteOpts): void {
  // 「这台机器铺什么、为什么跳过」由矩阵（provision.ts）回答，并留一行给调试日志：
  // 历史上正是「哪条通道漏了哪一种」只能靠真机发现。
  const key = stableRemoteKey(remote);
  const plan = provisionPlan({
    transport: "ssh-key",
    agentDirOverride: !!remote.agentDir,
    packageMirror: !!getSettings().packageMirror?.enabled,
  });
  debugLog("provision", `ssh-key ${key}: ${describePlan(plan)}`);
  if (remote.agentDir) {
    console.log(`[extensions] key-auth remote with agentDir override — manual install required (${key})`);
    return;
  }
  const digest = shippedProvisionDigest();
  if (remoteKeyExtSyncHash.get(key) === digest) return;
  // The command is content-free and the base64 payload rides on stdin: a command
  // line that grows with the shipped sources crosses Windows' 32,767-char limit,
  // where spawn throws ENAMETOOLONG SYNCHRONOUSLY — i.e. out of this call site,
  // which sits in the tab:create handler before emitTabs() (see ssh-exec.ts).
  const sshBin = findSshBin() ?? "ssh.exe";
  const run: CommandRunner = (options) => runSshCommand({ remote, sshBin, ...options });
  void (async () => {
    // Extensions + agents: one probe→apply per root, with the legacy retire
    // riding along on the extensions apply (see extension-sync.ts).
    const provisioned = await syncAgentHomeViaSsh(run, 20000);
    if (!provisioned.ok) {
      console.error(
        `[extensions] key-auth remote sync failed (${key}): ${provisioned.error ?? "unknown"}`,
      );
      return;
    }
    if (provisioned.extensions.length > 0 || provisioned.agents.length > 0 || provisioned.diverged.length > 0) {
      console.log(
        `[extensions] key-auth remote: wrote ${provisioned.extensions.length} extensions, ${provisioned.agents.length} agents, kept ${provisioned.diverged.length} edited, retired ${provisioned.retired.length} -> ${key}`,
      );
    }
    // Skills: probe → classify → apply (2-3 trips, see skill-sync.ts). The
    // probe is what makes "keep what the user edited" work on a passwordless
    // server, where nothing can read the remote file system except these
    // round trips.
    const skills = await syncSkillsViaSsh(run, 20000);
    if (!skills.ok) {
      console.error(`[skills] key-auth remote sync failed (${key}): ${skills.error ?? "unknown"}`);
      return;
    }
    if (skills.written.length > 0 || skills.retired.length > 0 || skills.diverged.length > 0) {
      console.log(
        `[skills] key-auth remote: wrote ${skills.written.length}, kept ${skills.diverged.length} edited by the user, retired ${skills.retired.length} -> ${key}`,
      );
    }
    // Only a fully provisioned server is marked done, so a failed skills half
    // is retried on the next connect instead of being skipped forever.
    remoteKeyExtSyncHash.set(key, digest);
    // User-package mirror (opt-in, src/main/package-mirror.ts): pin the user's
    // locally-installed extension packages onto this server. Failed mirrors
    // are retried by the next connect — but the provision digest above is
    // already set, so mirror failures alone do not re-trigger the content
    // half; they surface here every connect until they succeed.
    if (planned(plan, "userPackages")) {
      const run: CommandRunner = (options) => runSshCommand({ remote, sshBin, ...options });
      void reconcilePackages(run, readLocalPackages())
        .then((r) => {
          if (!r.ok) console.error(`[packages] key-auth mirror failed (${key}): ${r.error ?? "unknown"}`);
          else if (r.installed.length || r.removed.length)
            console.log(`[packages] key-auth mirror: installed ${r.installed.join(", ")}, removed ${r.removed.join(", ")} -> ${key}`);
        })
        .catch((e) => console.error(`[packages] key-auth mirror error (${key}):`, e));
    }
    // web-search.json's managed keys cross to this server on connect (ADR
    // 0018). Own digest gate: an unchanged config costs zero round trips;
    // failures surface every connect until they succeed (never counted as
    // carried). agentDir-override remotes already stood down above.
    const searchRun: CommandRunner = (options) => runSshCommand({ remote, sshBin, ...options });
    const bytes = localSearchConfigBytes();
    if (searchConfigDue(key, bytes)) {
      void syncSearchConfigViaSsh(searchRun, bytes)
        .then((r) => {
          if (r.ok) {
            markSearchConfigCarried(key, bytes);
            if (r.file) console.log(`[websearch] key-auth synced -> ${key}`);
          } else {
            console.error(`[websearch] key-auth sync failed (${key}): ${r.error ?? "unknown"}`);
          }
        })
        .catch((e) => console.error(`[websearch] key-auth sync error (${key}):`, e));
    }
  })();
}

// --- WSL session listing lives in SessionIndex (session-index.ts) ---------
// WSL sessions are plain files on the local disk (\\wsl$ UNC), so the WSL
// backend is just another SessionIndex adapter behind the same seam as the
// local one: same snapshot-incremental scan, same cooperative parse, same
// 4s poll.

function createWindow() {
  installWorkbenchMenu();
  // 位置/尺寸跨重启恢复；落在屏幕外的坐标由 fitWindowState 丢掉（改居中）。
  const restored = fitWindowState(loadWindowState(), screen.getAllDisplays().map((d) => d.workArea));
  mainWindow = new BrowserWindow({
    title: "pipi",
    // 用户提供的 图标.png 作为窗口图标（覆盖旧的 icon.ico/icon.png）。
    // 图标来自 图标1.png（scripts/make-icon.mjs 生成）：Windows 用多尺寸
    // ico（16-256px，任务栏/标题栏/大图标模式都清晰），其他平台用 256px png。
    icon: join(__dirname, `../../resources/icon.${process.platform === "win32" ? "ico" : "png"}`),
    width: restored.width,
    height: restored.height,
    ...(restored.x !== undefined && restored.y !== undefined ? { x: restored.x, y: restored.y } : {}),
    // Hidden until the renderer has painted → no white-flash on launch.
    show: false,
    webPreferences: {
      preload: join(__dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  if (restored.maximized) mainWindow.maximize();
  mainWindow.once("ready-to-show", () => mainWindow?.show());

  // 位置/尺寸：拖动期间节流保存，关闭前再落一次盘。
  const win = mainWindow;
  let saveBoundsTimer: NodeJS.Timeout | null = null;
  const persistBounds = () => {
    if (!win || win.isDestroyed()) return;
    const bounds = win.isMaximized() || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
    saveWindowState({ ...bounds, maximized: win.isMaximized() });
  };
  const scheduleBounds = () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(persistBounds, 500);
    saveBoundsTimer.unref?.();
  };
  win.on("resize", scheduleBounds);
  win.on("move", scheduleBounds);
  win.on("maximize", scheduleBounds);
  win.on("unmaximize", scheduleBounds);
  win.on("close", () => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer);
      saveBoundsTimer = null;
    }
    persistBounds();
  });

  // 关闭 = 隐藏到托盘（默认），除非用户关掉这个设置或 app 正在退出。
  // 放在 createWindow 里而不是 app 级：托盘是窗口失踪时的唯一回去的路。
  win.on("close", (event) => {
    if (appQuitting) return;
    let closeToTray = true;
    try {
      closeToTray = getSettings().closeToTray;
    } catch {
      closeToTray = true;
    }
    if (!closeToTray || !appTray) return;
    event.preventDefault();
    win.hide();
    debugLog("tray", "close → hidden (closeToTray=true)");
    notifyTrayHintOnce();
  });
  if (process.platform !== "darwin") installWindowAccelerators(mainWindow);
  // If the renderer never paints (dev server down / broken build), show the
  // window anyway so the failure is visible instead of an invisible app.
  mainWindow.webContents.once("did-fail-load", () => mainWindow?.show());
  // A renderer process that dies (OOM, GPU/driver fault, V8 crash) otherwise
  // leaves a blank window with no message, no log line and no way back — the
  // "窗口白了" report. Record what happened, then reload once so the user has
  // a working window again; a second death inside the window is left alone so
  // we cannot loop.
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    // Teardown also tears the renderer down; that is not a crash.
    if (appQuitting || details.reason === "clean-exit") return;
    debugLog("renderer", `render-process-gone reason=${details.reason} exitCode=${details.exitCode}`);
    if (crashReloadedAt > 0) return;
    crashReloadedAt = Date.now();
    try {
      mainWindow?.webContents.reload();
    } catch {
      /* window may already be destroyed — nothing left to do */
    }
  });
  mainWindow.webContents.on("unresponsive", () => {
    debugLog("renderer", "webContents unresponsive (UI froze > 5s)");
  });
  mainWindow.webContents.on("responsive", () => {
    debugLog("renderer", "webContents responsive again");
  });
  // Prevent renderer throttling when window is idle.
  // Without this, xterm.js timers drop to ~1 Hz after inactivity, freezing scroll.
  mainWindow.webContents.setBackgroundThrottling(false);
  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

// --- Active-tab tracking: the sidebar follows the active tab's cwd. ----

/** Whether local tabs should use the in-process SDK backend. */
function sdkBackendEnabled(): boolean {
  if (process.env.PIPI_SDK_BACKEND === "0") return false;
  try {
    return getSettings().pipi?.backend !== "rpc";
  } catch {
    return true;
  }
}

/**
 * The directory a tab actually runs in. A remote/WSL tab's `cwd` is the LOCAL
 * path (the app-side directory a new tab would inherit), so labelling a session
 * with its project needs the remote side — without this the renderer showed
 * "agent" for a session living in /data/liuchang/CRSCU…`. Undefined when the
 * tab has no remote identity (local) or the directory is unknown/home.
 */
function tabProjectDir(t: TabInfo | null | undefined): string | undefined {
  if (!t) return undefined;
  if (t.remote) return t.remote.path || t.remoteBrowsePath || undefined;
  if (t.wsl) return t.wsl.path || undefined;
  return undefined;
}

function emitTabs() {
  // listTabs() includes RPC-backed tabs in the shared registry — exclude
  // them here; listRpcSessions() emits them with mode "rpc". Otherwise the
  // renderer gets the same tab twice (pty + rpc) and renders BOTH panes.
  const ptyTabs = listTabs().filter((t) => t.pty).map((t) => ({
    id: t.id,
    kind: t.kind,
    cwd: t.cwd,
    sessionPath: t.sessionPath,
    title: t.title,
    isRemote: !!(t.remote || t.wsl),
    remoteKey: t.remoteKey,
    remoteHost: t.remote?.host,
    remoteUser: t.remote?.user,
    remotePort: t.remote?.port ?? 22,
    // Local tabs always run pi; remote tabs do unless startPi:false.
    pi: t.remote ? t.remote.startPi !== false : true,
    isWsl: !!t.wsl,
    wslDistro: t.wsl?.distro,
    remoteDir: tabProjectDir(t),
    remoteAgentDir: t.remote?.agentDir,
    sshState: t.sshState,
    remoteReady: t.remoteReady,
    mode: "pty" as const,
  }));
  const rpcTabs = listRpcSessions().map((s) => {
    const t = getTab(s.id);
    return {
      id: s.id,
      kind: t?.kind ?? "agent",
      cwd: t?.cwd ?? "",
      sessionPath: t?.sessionPath,
      title: t?.title ?? "",
      isRemote: !!(t?.remote || t?.wsl),
      remoteKey: t?.remoteKey,
      remoteHost: t?.remote?.host,
      remoteUser: t?.remote?.user,
      remotePort: t?.remote?.port ?? 22,
      isWsl: !!t?.wsl,
      wslDistro: t?.wsl?.distro,
      remoteDir: tabProjectDir(t),
      remoteAgentDir: t?.remote?.agentDir,
      remoteReady: t?.remoteReady,
      pi: true,
      mode: "rpc" as const,
    };
  });
  const sdkTabs = listSdkTabs().map((s) => {
    const t = getTab(s.tabId);
    return {
      id: s.tabId,
      cwd: t?.cwd ?? "",
      sessionPath: t?.sessionPath,
      title: t?.title ?? "",
      isRemote: false,
      remoteKey: undefined,
      remoteHost: undefined,
      remoteUser: undefined,
      remotePort: 22,
      isWsl: false,
      wslDistro: undefined,
      pi: true,
      mode: "sdk" as const,
    };
  });
  mainWindow?.webContents.send("tabs:update", [...ptyTabs, ...rpcTabs, ...sdkTabs]);
}

// pty.ts watches local session files and bumps tab titles; keep the renderer
// in sync whenever that happens (also covers remote SFTP title sync below).
onTabsChanged(() => emitTabs());

function emitActive() {
  const t = getActiveTab();
  if (t) {
    const cwd = t.wsl ? (t.wsl.path || "~") : t.remote ? (t.remoteBrowsePath || t.remote.path || "~") : t.cwd;
    // Select the profile before consulting the cache. Otherwise the first
    // activation after switching profiles can briefly expose the previous
    // profile's local sessions.
    if (!t.remote && !t.wsl) sessionIndex.setAgentDir(agentDir());
    // Attach a warm cached session list for local tabs so the renderer can
    // skip the session:list round-trip entirely (see SessionIndex.cached).
    // (WSL lists reach the renderer through session:remote-updated instead;
    // the renderer's isRemote activation branch doesn't consume sessions.)
    const sessions = t.remote || t.wsl ? undefined : sessionIndex.cached(sessionTargetForTab(t), cwd);
    mainWindow?.webContents.send("tabs:active", {
      id: t.id,
      cwd,
      isRemote: !!(t.remote || t.wsl),
      sessions: sessions ?? undefined,
    });
    if (t.remote) {
      stopWatching();
      stopSessionsPoll();
    } else if (t.wsl) {
      // WSL: no local fs.watch (the cwd is a dummy local path); the 4s poll
      // reads the distro's session dir through the SessionIndex seam.
      stopWatching();
      startSessionsPoll(sessionTargetForTab(t), cwd);
    } else {
      sessionIndex.setAgentDir(agentDir());
      startWatching(t.cwd, agentDir());
      startSessionsPoll(localTarget(), t.cwd);
    }
    return;
  }
  stopWatching();
  stopSessionsPoll();
  mainWindow?.webContents.send("tabs:active", { id: null, cwd: "", isRemote: false });
}

// Windows 任务栏图标归属：没有 AppUserModelID 时 dev 模式的 electron.exe
// 会归到 Electron 组、图标显示为默认（用户反馈"图标小/不正常"）。
// 必须在 ready 之前设置。
if (process.platform === "win32") {
  app.setAppUserModelId("com.pipi.desktop");
}

// Single-instance lock: a second launch must focus the existing window, not
// spawn a second main process (two instances would both poll sessions and
// fight over the SFTP lease pool).
/** Memory trend logging. The main process hosts the pre-warmed pi SDK worker
 *  (a worker_thread counts toward this process), the remote session/tree
 *  caches and every open tab's stream buffers; when users report "the machine
 *  lags / this app eats RAM" the numbers must be on disk, not guessed. Two
 *  minutes apart is enough for a trend without flooding the log. */
function logMemory(tag: string): void {
  try {
    const m = process.memoryUsage();
    const mb = (n: number) => Math.round(n / 1048576);
    debugLog(
      "mem",
      `${tag} rss=${mb(m.rss)}MB heap=${mb(m.heapUsed)}/${mb(m.heapTotal)}MB external=${mb(m.external)}MB arrayBuffers=${mb(m.arrayBuffers)}MB`,
    );
  } catch {
    /* logging must never break the app */
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    showMainWindow();
  });
}

if (gotSingleInstanceLock) {
  app.whenReady().then(async () => {
  logMemory("startup");
  // Must run BEFORE any ipcMain.handle below.
  trackIpcHandlers();

  // Config integrity: discover a damaged config file NOW. The old behaviour only
  // found it on the next read, i.e. exactly when a read-modify-write was about
  // to replace the user's data with the empty fallback (json-store blocks that
  // write, but the report must reach the user, not just the log).
  verifyConfigFiles();
  const reportCorruptConfig = (report: CorruptFileReport): void => {
    const detail = `文件=${report.file} 备份=${report.backupPath || "（未能移出，已被占用）"} 原因=${report.reason}`;
    debugLogError("config", `损坏的配置文件：${detail}`);
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send("config:corrupt", report);
  };
  onCorruptReport(reportCorruptConfig);
  // The renderer pulls whatever was found before it existed (see config:problems).
  ipcMain.handle("config:problems", () => drainCorruptReports());
  // Lag numbers with attribution: a busy window names the in-flight IPC call,
  // and the renderer shows it instead of leaving the user with a spinning UI.
  lagMonitor = createLagMonitor({
    log: debugLogWarn,
    debug: debugLogDebug,
    onBusy: (report) => {
      const payload = report
        ? { busy: true, p95Ms: report.sample.p95Ms, maxMs: report.sample.maxMs, ops: report.opsText }
        : { busy: false };
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send("app:busy", payload);
    },
  });
  const memTimer = setInterval(() => logMemory("tick"), 120_000);

  // 员工定时调度器（ADR 0033 决策 6/7）：调度器住 app，app 开着才跑；启动后的
  // 第一次 tick 自然完成「补跑一次」（判据 = 员工条目里的 lastRunAt）。运行单元
  // 是真实的员工 tab（createTabInternal，与用户手开同一条路）；事件经 tab-events
  // tap 回来，agent_settled = 一轮完成 → markEmployeeRan。
  startEmployeeScheduler({
    // 无人值守轮次 = 机械只读档：下一个 spawn 的审批策略被一次性覆盖为
    // readonly（扩展直接 block bash/write/edit，见 pipi-approval-gate.ts）。
    // take() 语义保证普通会话绝不继承；远程/WSL 走 piShellPrefix 的同一覆盖。
    spawnTab: (o) => {
      setUnattendedEnvOverride({ [APPROVAL_POLICY_ENV]: "readonly" });
      return createTabInternal({ ...o, continueRecent: false });
    },
    onTabEvent: onTabEventObserved,
    sendToTab: (tabId, cmd) => {
      const sdk = getSdkTab(tabId);
      if (sdk) return sdkSend(tabId, cmd);
      const session = getRpcSession(tabId);
      return session ? session.send(cmd as never) : false;
    },
    tabReady: (tabId) => getSdkTab(tabId) !== null || getRpcSession(tabId) !== null,
    // 连败升级（≥2）：进失败中心（主进程直接推渲染层，与 config:corrupt 同模式）。
    onRunFailed: (payload) => {
      debugLogWarn("employee", `[employee] 升级：${payload.name} 连败 ${payload.consecutiveFailures} 次`);
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send("employee:run-failed", payload);
      }
    },
  });
  memTimer.unref?.();
  // Ship app-internal pi content (extensions/ + agents/) BEFORE any tab can
  // spawn pi, so every pi process auto-discovers them. The returned lists of
  // actually-written files feed the chat-page update notice; files the user
  // edited are kept and reported, and files we no longer ship are deleted.
  const shipped = ensureShippedAgentHome();
  pendingExtensionSync = [...shipped.extensions, ...shipped.agents];
  // The packages the app itself needs (ADR 0013: `pi-subagents`, a curated
  // community package — not pi-official — which replaced the retired hand-written
  // delegation engine). One idempotent
  // entry in pi's own settings.json, and pi's package manager installs it while
  // it resolves settings at startup — so this has to land before any tab spawns
  // pi. Best-effort: a settings.json we cannot parse is left alone.
  const curatedPackages = ensureCuratedPackages();
  if (curatedPackages.length > 0) {
    console.log(`[packages] ensured: ${curatedPackages.join(", ")}`);
  }
  // The keyless default for web search (ADR 0018): a brand-new install can
  // search before the user configures anything. Create-only — a config that
  // already holds ANY key of its own is the user's and stays untouched.
  if (ensureDefaultSearchConfig()) {
    console.log("[websearch] keyless default (anysearch) written");
  }
  // The 「子代理模型」 pin, in the same file and by the same rule (ADR 0013): the
  // pi-subagents package resolves a child's model from
  // `subagents.agentOverrides.<role>.model`, and never from PI_MODEL/PI_PROVIDER.
  if (ensureSubagentModel(getSubagentModelSetting())) {
    console.log("[packages] subagent model pin written to pi settings");
  }
  // The 「精简子代理工具面」 switch, in pi-subagents' OWN config file: the package
  // only reads `extensions/subagent/config.json` (settings.json's `subagents.*`
  // is for the model pin). This also migrates the inert settings.json key that
  // older builds wrote. Idempotent.
  if (ensureSubagentToolSurface(getSubagentToolsSetting().trimToolSurface)) {
    console.log("[packages] subagent tool surface written to pi-subagents config");
  }
  // Same contract for the skills tree (see skill-sync.ts): they must exist
  // before any tab can spawn pi. Policy is 只读订阅 + 偏离保留 — a skill the
  // user edited is kept (and reported), never overwritten, which needs the
  // .pipi.json journal written next to the installed skills.
  const skillSync = ensureShippedSkills();
  if (skillSync.written.length > 0) {
    console.log(`[skills] updated: ${skillSync.written.join(", ")}`);
  }
  // Delete files we no longer ship: pi auto-loads every .ts under extensions/, so a
  // retired extension left on disk keeps running (we would only stop rendering its UI).
  // (The pre-journal cases — this is the migration path, the journal handles the rest.)
  if (shipped.retired.length > 0) {
    console.log(`[extensions] retired: ${shipped.retired.join(", ")}`);
  }
  if (pendingExtensionSync.length > 0) {
    console.log(`[extensions] updated: ${pendingExtensionSync.join(", ")}`);
  }

  // Pre-warm the SDK worker in the background (if enabled) so the FIRST local
  // tab open doesn't pay the ~1.1s SDK import; model runtime infra initializes
  // lazily on first open but the module graph is already hot.
  if (sdkBackendEnabled()) {
    // The pi SDK worker is NOT pre-warmed at startup any more: it is a
    // worker_thread (memory charged to the main process) loading the bundled
    // pi SDK + model runtime, and only a LOCAL tab switching to the chat view
    // needs it. It starts on first use instead — see the SDK branch of
    // tab:create — so remote-only work never pays for it.
    logMemory("startup");
  }

  // Extension UI sub-protocol. Two kinds of frames arrive on this one channel:
  //   - the extension UI SURFACE (setStatus / setWidget / setTitle): owned by
  //     main (extension-ui.ts) and delivered to the renderer as STATE
  //     (tab:rpc-ui-state + tab:rpc-ui-snapshot), never as one-shot frames —
  //     the frames are not re-sent by pi, and the renderer's receiver is
  //     unmounted half the time;
  //   - everything the renderer has to ACT on (dialogs, notify,
  //     set_editor_text): forwarded as-is, rendered as native dialogs
  //     (UiDialog in ChatPane) / written into the composer, answered via
  //     tab:rpc-ui-response.
  const forwardUiRequest = (tabId: string, req: Record<string, unknown>) => {
    if (observeUiRequest(tabId, req)) return;
    for (const win of BrowserWindow.getAllWindows()) {
      win.webContents.send(`tab:rpc-ui-request:${tabId}`, req);
    }
  };
  setUiRequestHandler(forwardUiRequest);
  setSdkUiRequestHandler(forwardUiRequest);

  // The renderer attaches to a tab's surface once (TerminalPane, per open tab)
  // and pulls this snapshot: the frames it missed while detached are exactly the
  // ones that cannot be re-requested from pi.
  ipcMain.handle("tab:rpc-ui-snapshot", (_e, tabId: string) => getUiSurface(tabId));

  // Renderer answers for extension UI dialogs (value/confirmed/cancelled).
  ipcMain.handle("tab:rpc-ui-response", (_e, tabId: string, response: Record<string, unknown>) => {
    if (getSdkTab(tabId)) return sdkUiResponse(tabId, response);
    return getRpcSession(tabId)?.send({ type: "extension_ui_response", ...response }) ?? false;
  });

  // Forward SessionIndex change events to the renderer. Local lists go to
  // session:local-updated (live sidebar counts); WSL lists reuse the
  // session:remote-updated channel (tabId of the polled WSL tab, so the
  // sidebar's distro matching and blank-tab linking keep working) — only
  // emitted when the session FILE SET changed, mirroring the remote rule:
  // mtime drift on an actively-written session must not flash the list.
  // File-set comparison lives in the consumer (sameSessionPaths), not in
  // the module: local consumers need every change, WSL consumers don't.
  sessionIndex.onAnyChange((target, cwd, sessions) => {
    if (target.kind === "wsl") {
      const tab = resolveWslEventTab(target, cwd);
      if (!tab) return;
      // Dedup per (distro, cwd): two projects of one distro poll
      // independently; mtime drift on one must not suppress the other.
      const dedupKey = `${target.distro}\x00${cwd}`;
      const prev = wslLastEmittedSessions.get(dedupKey);
      if (prev && sameSessionPaths(prev, sessions)) {
        syncRemoteTabTitles(tab.id, cwd, sessions);
        return;
      }
      wslLastEmittedSessions.set(dedupKey, sessions);
      emitRemoteSessionsUpdated({ tabId: tab.id, remoteCwd: cwd, sessions });
      return;
    }
    mainWindow?.webContents.send("session:local-updated", { cwd, sessions });
    // Same tab-title rule the remote path follows: the list is the authority,
    // so a rename that only the file knows about reaches the tab bar here
    // (local titles used to be read by pty.ts's own file window instead).
    syncLocalTabTitles(cwd, sessions);
  });

  // --- pi agent install (manual only, from the renderer's notice bar) ----
  // `installInFlight` guards double installs when the user opens two tabs
  // while the local copy install is still running.
  let installInFlight: Promise<{ ok: boolean }> | null = null;

  function sendInstallEvent(channel: string, payload: unknown): void {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send(channel, payload);
    }
  }

  /**
   * Install the global pi from the app's bundled copy (plain directory copy
   * + shim write — no npm, no network, seconds). Streams begin/result events
   * so the renderer's progress dialog shows the outcome.
   */
  async function runLocalPiInstall(): Promise<{ ok: boolean }> {
    if (installInFlight) return installInFlight;
    installInFlight = (async () => {
      sendInstallEvent("pi-install:begin", {});
      const r = await installGlobalPiFromBundled();
      sendInstallEvent("pi-install:result", { ok: r.ok, error: r.ok ? undefined : r.error, cancelled: false });
      return r.ok ? { ok: true } : { ok: false };
    })();
    try {
      return await installInFlight;
    } finally {
      installInFlight = null;
    }
  }

  ipcMain.handle("pi-install:cancel", () => {
    // Local copy installs finish in seconds and are not cancellable; kept
    // as a no-op so the renderer's cancel button never throws.
  });

  /**
   * Manual "install the global pi" action (from the renderer's notice bar;
   * never auto-triggered). On success, drop the stale detection caches and
   * re-warm so the freshly installed binary is picked up.
   */
  ipcMain.handle("pi-install:run", async (): Promise<{ ok: boolean }> => {
    const install = await runLocalPiInstall();
    if (install.ok) {
      localPi.invalidate();
      localPi.warm();
    }
    return install;
  });

  async function ensurePiReady(): Promise<{ ok: true; backend: "global" | "bundled-install" | "missing" }> {
    // A missing/broken global pi must never block a local tab: we can
    // re-install it locally from the app's bundled copy (plain directory
    // copy + shim write — no npm, no network), which also gives users the
    // `pi` command inside the terminal's shell.
    //
    // 「没装」与「装了但跑不起来」走同一条修复路（ADR 0008）：修复动作相同，
    // 但原因要在日志与提示里说清。`unverified`（探测超时）**不算**不可用——
    // 那会把用户自己 `pi update` 保持最新的全局 pi 悄悄降级。
    const unusable = (): boolean => {
      const presence = localPi.present();
      return presence === "absent" || presence === "unrunnable";
    };
    if (!unusable() || process.env.PI_CODING_AGENT === "true") {
      return { ok: true, backend: "global" };
    }
    // Authoritative re-check (bypass the startup-warm TTL cache) so a
    // transient warm-time failure doesn't trigger a needless reinstall.
    localPi.invalidate();
    if (!unusable() || process.env.PI_CODING_AGENT === "true") {
      return { ok: true, backend: "global" };
    }
    // 原因要在重装前记下：上面那次探测已进缓存，但 install 会 invalidate。
    const failure = localPi.probeOutcome();
    // Reuse runLocalPiInstall: it streams begin/result events for the
    // renderer's progress dialog AND guards against a concurrent manual
    // install (double installs must never run).
    const installed = await runLocalPiInstall();
    if (installed.ok) {
      console.log(`[pi-detect] global pi ${failure.kind} — auto-installed from bundled copy`);
      localPi.invalidate();
      if (!unusable() || process.env.PI_CODING_AGENT === "true") {
        return { ok: true, backend: "bundled-install" };
      }
    }
    console.warn(`[pi-detect] global pi ${failure.kind} and auto-install failed`);
    // Non-blocking notice (renderer shows it); no blocking install dialog.
    // 带上原因：提示要说清是「没装」还是「装了但跑不起来」（ADR 0008）。
    sendInstallEvent("pi-install:notice", {
      backend: "missing",
      presence: failure.kind,
      ...(failure.kind === "unrunnable" && failure.detail ? { detail: failure.detail } : {}),
    });
    return { ok: true, backend: "missing" };
  }

  // --- Terminal / tabs ---
  /** tab:create 的实质（员工解析/人设/派发；调度器复用同一条路）。 */
  /** tab:create 的实质（员工解析/人设/派发；调度器复用同一条路）。
   *  wire 形状之上只收 main 内部才许传的两个字段（themeMode / 解析完的
   *  employeeAgentDirOverride）；员工辖区→参数的展开就发生在这个函数里。 */
  async function createTabInternal(opts: TabSpawnOpts & { themeMode?: ThemeMode; employeeAgentDirOverride?: string }): Promise<string> {
    // Default view is the TERMINAL (pty TUI) for all pi tabs — local, WSL,
    // and remote. The chat view is now opt-in (TabBar「聊天视图」): local
    // tabs switch to the in-process SDK backend, WSL/remote switch to
    // `pi --mode rpc`. Only plain-shell connection tabs (startPi:false)
    // skip pi entirely — they are createTab too, with a bare shell.
    // Local tabs: ensurePiReady never blocks — the bundled pi is the
    // fallback, so tabs always open. WSL/remote run pi INSIDE the
    // distro/remote host, so the local machine's pi is irrelevant.
    if (!opts.remote && !opts.wsl) {
      await ensurePiReady();
    }
    // Remote / WSL tabs always spawn from process.cwd(); also fix cwd if the
    // renderer accidentally passes a remote path (e.g. "/home/user").
    if (opts.remote || opts.wsl || opts.cwd.startsWith("/") || opts.cwd.startsWith("~")) {
      opts.cwd = process.cwd();
    }
    // Resolve WSL ~ paths to absolute Linux paths before spawning.
    if (opts.wsl) {
      opts.wsl = { ...opts.wsl, path: await resolveWslPath(opts.wsl.distro, opts.wsl.path || "~") };
    }
    // Validate the optional per-user remote data dir (keeps sessions/models
    // isolated when several people share one SSH account). Invalid values are
    // dropped silently — the remote falls back to ~/.pi/agent.
    if (opts.remote?.agentDir) {
      const clean = sanitizeRemoteAgentDir(opts.remote.agentDir);
      opts.remote = { ...opts.remote, agentDir: clean ?? undefined };
    }
    // 员工会话（ADR 0033）：从实体解析 agentDir 覆盖 + 落位人设/播种（带期限，
    // 不把会话开启堵在慢链路上；失败只记日志——员工第一次对话可能在人设
    // 未落位时就开，下一次会话补上）。cwd 以辖区为准。
    if (opts.employeeId) {
      const record = getEmployee(opts.employeeId);
      if (!record) {
        console.warn(`[employee] tab:create: unknown employee ${opts.employeeId}`);
      } else {
        if (record.territory.kind === "local") {
          opts.cwd = record.territory.cwd;
        } else if (record.territory.kind === "wsl") {
          opts.wsl = { ...(opts.wsl ?? { path: "" }), distro: record.territory.distro, path: record.territory.cwd };
          opts.cwd = process.cwd();
        } else {
          // 员工的 remote profile 必须携带凭据：文件通道（targetFromTab）按
          // tab.remote.password 选 SFTP 或 key-auth 通道；不带密码的员工 tab
          // 会选 key-auth——服务器没配密钥时每次文件操作都认证失败并弹登录框
          // （2026-11-13 真机故障）。密码只从用户已保存的连接历史精确匹配
          // （host+user+port+agentDir），绝不猜。RPC 通道同一份凭据。
          const saved = findSavedPassword({
            host: record.territory.host,
            user: record.territory.user,
            port: record.territory.port,
            agentDir: record.territory.agentDir,
          });
          opts.remote = {
            ...(opts.remote ?? { host: record.territory.host, user: record.territory.user, port: record.territory.port, path: record.territory.path }),
            host: record.territory.host,
            user: record.territory.user,
            port: record.territory.port,
            path: record.territory.path,
            agentDir: record.territory.agentDir,
            password: opts.remote?.password ?? saved,
          };
          opts.cwd = process.cwd();
        }
        const override = employeeAgentDirOverride(record);
        const clean = sanitizeRemoteAgentDir(override);
        if (clean) opts.employeeAgentDirOverride = clean;
        prepareEmployeeHomeForTab(record);
      }
    }
    // Chat is the default for pi sessions: local tabs use the in-process SDK
    // when enabled; WSL/SSH use RPC inside their target OS. Plain SSH
    // connection tabs (startPi:false) remain real terminal shells. Low-level
    // createTab() remains the explicit terminal/recovery primitive.
    const plainShell = opts.remote?.startPi === false;
    let id: string;
    if (plainShell) {
      id = createTab(opts);
    } else if (opts.remote || opts.wsl) {
      id = createRpcTab(opts);
    } else if (sdkBackendEnabled()) {
      // First use starts the worker (and warms the SDK/model runtime in it).
      ensureSdkWorkerStarted(agentDir());
      id = openSdkSession({ ...opts, agentDir: opts.employeeAgentDirOverride ?? agentDir() });
      logMemory("sdk-worker-start");
    } else {
      id = createRpcTab(opts);
    }
    // Remote provisioning runs in the BACKGROUND — never block tab
    // appearance on an SFTP round-trip (a dead/unreachable server used to
    // delay the terminal by up to the 15s SFTP timeout). Best-effort: the
    // running pi picks the synced theme/extension up next session.
    // Extensions are content-digest-gated per server (same pattern as
    // syncKeyAuthExtensions): an app update changes the digest and re-syncs
    // on the next connect; reconnects with unchanged shipped content skip
    // the SFTP round-trip entirely — it used to do 3 gets + puts on EVERY
    // password connect, exactly when the user first expands sessions.
    if (opts.remote?.password) {
      const syncKey = stableRemoteKey(opts.remote);
      debugLog(
        "provision",
        `sftp-password ${syncKey}: ${describePlan(provisionPlan({
          transport: "sftp-password",
          agentDirOverride: !!opts.remote.agentDir,
          packageMirror: !!getSettings().packageMirror?.enabled,
        }))}`,
      );
      const lastSync = remoteThemeSyncAt.get(syncKey) ?? 0;
      const themeDue = Date.now() - lastSync > REMOTE_THEME_SYNC_TTL_MS;
      const provisionDigest = shippedProvisionDigest();
      const remote = opts.remote; // narrowed for the async closure
      void (async () => {
        try {
          if (!themeDue && remoteKeyExtSyncHash.get(syncKey) === provisionDigest) return;
          const lease = await getSftpLease(remote);
          if (themeDue) {
            const result: RemoteThemeSyncResult = await syncThemesViaSftp(lease.client, lease.homeDir, remote.agentDir);
            if (result.ok) {
              remoteThemeSyncAt.set(syncKey, Date.now());
              console.log(`[theme] remote synced ${result.uploaded.length} file(s) -> ${syncKey}`);
            } else {
              console.error(`[theme] remote sync partial/failed (${syncKey}):`, result.error ?? "unknown");
            }
          }
          if (remoteKeyExtSyncHash.get(syncKey) !== provisionDigest) {
            const extResult = await syncExtensionsViaSftp(lease.client, lease.homeDir, remote.agentDir);
            if (extResult.ok) {
              remoteKeyExtSyncHash.set(syncKey, provisionDigest);
              console.log(
                `[extensions] remote synced ${extResult.uploaded.length} file(s)${extResult.retired?.length ? `, retired ${extResult.retired.length}` : ""} -> ${syncKey}`,
              );
            } else {
              console.error(`[extensions] remote sync partial/failed (${syncKey}):`, extResult.error ?? "unknown");
            }
            // The skills tree over the same lease. Unlike the ssh (key-auth)
            // transport this one CAN read the server's files, so the journal
            // rules apply: a skill edited on the server is kept, not clobbered.
            const skillResult = await syncSkillsViaSftp(lease.client, lease.homeDir, remote.agentDir);
            if (skillResult.ok) {
              console.log(
                `[skills] remote synced ${skillResult.written.length} file(s)${skillResult.retired.length ? `, retired ${skillResult.retired.length}` : ""}${skillResult.diverged.length ? `, kept ${skillResult.diverged.length} edited` : ""} -> ${syncKey}`,
              );
            } else {
              console.error(`[skills] remote sync failed (${syncKey}):`, skillResult.error ?? "unknown");
            }
          }
          // web-search.json's managed keys cross to this server on connect
          // (ADR 0018) — own digest gate, so the steady state costs zero SFTP
          // round trips. `lease.homeDir` is the remote's REAL home (from the
          // sftp realPath), so the target chain resolves exactly as the remote
          // pi-web-access would (agentDir override → env-pinned, else chain).
          {
            const bytes = localSearchConfigBytes();
            if (searchConfigDue(syncKey, bytes)) {
              // XDG before the path is chosen (ADR 0018 补记二): the remote pi
              // inherits XDG_CONFIG_HOME from its interactive shell, and when it
              // is set the extension reads $XDG/pi/web-search.json — writing the
              // ~/.pi copy would leave the config silently unread. One extra exec,
              // and only when there is something new to carry.
              let xdg: string | undefined;
              try {
                const probe = await runSsh2Command({
                  remote,
                  command: "sh -s",
                  stdin: `${xdgResolveCommand()}
`,
                  timeoutMs: 20_000,
                });
                xdg = probe.ok ? parseXdg(probe.stdout) : undefined;
              } catch {
                xdg = undefined;
              }
              const wsResult = await syncSearchConfigViaSftp(lease.client, lease.homeDir, remote.agentDir, bytes, xdg);
              if (wsResult.ok) {
                markSearchConfigCarried(syncKey, bytes);
                if (wsResult.file) console.log(`[websearch] remote synced -> ${syncKey}`);
              } else {
                console.error(`[websearch] remote sync failed (${syncKey}):`, wsResult.error ?? "unknown");
              }
            }
          }
          // User-package mirror (opt-in, src/main/package-mirror.ts). The sftp
          // lease has file IO only, so commands go through a one-shot ssh2
          // exec — the password binding this app already uses for a password
          // server (`runSsh2Command`), same auth material as the lease, so no
          // second password prompt.
          if (getSettings().packageMirror?.enabled) {
            try {
              const run: CommandRunner = (options) => runSsh2Command({ remote, ...options });
              const result = await reconcilePackages(run, readLocalPackages());
              if (!result.ok) console.error(`[packages] remote mirror failed (${syncKey}):`, result.error ?? "unknown");
              else if (result.installed.length || result.removed.length)
                console.log(
                  `[packages] remote mirror: installed ${result.installed.join(", ")}, removed ${result.removed.join(", ")} -> ${syncKey}`,
                );
            } catch (e) {
              console.error(`[packages] remote mirror error (${syncKey}):`, e instanceof Error ? e.message : e);
            }
          }
          // The curated packages over the SAME one-shot exec (ADR 0018 补记):
          // a password server has no key-auth install trailer, so before this
          // the promise "every install has pi-subagents + pi-web-access" was
          // silently missing exactly here — measured on 192.168.10.49, where
          // pi-subagents was absent while the app claimed the capability. The
          // clause's own `test -d` makes it idempotent; the set below makes a
          // reconnect cost zero round trips. Independent of the mirror setting:
          // this one is not the user's to opt out of.
          if (!remotePackagesEnsured.has(syncKey)) {
            try {
              const run: CommandRunner = (options) => runSsh2Command({ remote, ...options });
              const ensured = await installCuratedPackagesViaExec(run);
              if (ensured.ok) {
                remotePackagesEnsured.add(syncKey);
                console.log(`[packages] ensure clause ran -> ${syncKey}`);
              } else {
                console.error(`[packages] ensure failed (${syncKey}):`, ensured.error ?? "unknown");
              }
            } catch (e) {
              console.error(`[packages] ensure error (${syncKey}):`, e instanceof Error ? e.message : e);
            }
          }
          lease.lastUsedAt = Date.now();
        } catch (error) {
          console.error(`[remote] provisioning failed (${syncKey}):`, error);
        }
      })();
    }
    // Key-auth remotes: no SFTP credentials, but ssh.exe already carries the
    // session — ship extensions over a BatchMode ssh (fails fast if the
    // server actually needs a password). Same "connect → provision" timing
    // as the password path; content-digest gate keeps reconnects free.
    if (opts.remote && !opts.remote.password) {
      syncKeyAuthExtensions(opts.remote);
    }
    // WSL: same extension provisioning, via the \\wsl$ UNC filesystem.
    // (Theme sync deliberately skips WSL — the distro keeps its own settings;
    // extensions are needed for the tree-nav bridge, so ship them regardless.)
    if (opts.wsl) {
      const distro = opts.wsl.distro;
      const wslKey = `wsl:${distro}`;
      const plan = provisionPlan({
        transport: "wsl",
        agentDirOverride: false,
        packageMirror: !!getSettings().packageMirror?.enabled,
      });
      debugLog("provision", `wsl:${distro}: ${describePlan(plan)}`);
      if (planned(plan, "userPackages")) {
        // 2026-10-20：WSL 一直没有接用户包镜像（密码/免密都有），是矩阵里唯一
        // 一格真的缺失 —— 与那两条通道同一套 reconcilePackages + CommandRunner。
        void (async () => {
          try {
            const run: CommandRunner = (options) => runWslCommand({ distro, wslBin: findWslBin(), ...options });
            const result = await reconcilePackages(run, readLocalPackages());
            if (!result.ok) console.error(`[packages] WSL ${distro} mirror failed:`, result.error ?? "unknown");
            else if (result.installed.length || result.removed.length)
              console.log(
                `[packages] WSL ${distro} mirror: installed ${result.installed.join(", ")}, removed ${result.removed.join(", ")}`,
              );
          } catch (e) {
            console.error(`[packages] WSL ${distro} mirror error:`, e instanceof Error ? e.message : e);
          }
        })();
      }
      void syncWslExtensions(distro);
      void syncWslSkills(distro);
      // The curated packages in the distro (ADR 0018 补记): the UNC file sync
      // above CANNOT install them, so before this a WSL tab had no web tools
      // and no subagents even though ADR 0013 claimed the trailer covered
      // "remote/WSL". wslArgv already runs `bash -ic` with ADR 0010's PATH
      // cleaning, which is why the clause's plain `command -v pi` finds the
      // DISTRO's pi (never the Windows shim).
      void (async () => {
        try {
          const key = `wsl:${distro}`;
          if (remotePackagesEnsured.has(key)) return;
          const run: CommandRunner = (options) => runWslCommand({ distro, wslBin: findWslBin(), ...options });
          const ensured = await installCuratedPackagesViaExec(run);
          if (ensured.ok) {
            remotePackagesEnsured.add(key);
            console.log(`[packages] WSL ${distro}: ensure clause ran`);
          } else {
            console.error(`[packages] WSL ${distro} ensure failed: ${ensured.error ?? "unknown"}`);
          }
        } catch (e) {
          console.error(`[packages] WSL ${distro} ensure error:`, e instanceof Error ? e.message : e);
        }
      })();
      // The distro's web-search.json follows the local one (ADR 0018: the
      // managed keys cross on connect; an unchanged config costs nothing).
      void (async () => {
        try {
          const winHome = wslToWinPath(distro, await getWslHomeAsync(distro));
          const bytes = localSearchConfigBytes();
          const key = `wsl:${distro}`;
          if (!searchConfigDue(key, bytes)) return;
          // XDG from the distro's own shell (ADR 0018 补记二): `wslArgv` already
          // runs `bash -ic` with ADR 0010's PATH cleaning, so this is the same env
          // the distro's pi inherits.
          let xdg: string | undefined;
          try {
            const probe = await runWslCommand({
              distro,
              wslBin: findWslBin(),
              command: "sh -s",
              stdin: `${xdgResolveCommand()}
`,
              timeoutMs: 30_000,
            });
            xdg = probe.ok ? parseXdg(probe.stdout) : undefined;
          } catch {
            xdg = undefined;
          }
          const result = syncSearchConfigWsl(winHome, bytes, xdg);
          if (result.ok) {
            markSearchConfigCarried(key, bytes);
            if (result.file) console.log(`[websearch] WSL ${distro}: synced -> ${result.file}`);
          } else {
            console.error(`[websearch] WSL ${distro} sync failed: ${result.error}`);
          }
        } catch (e) {
          console.error(`[websearch] WSL ${distro} sync failed:`, e instanceof Error ? e.message : String(e));
        }
      })();
    }
    // Persist the server NODE (host/user/port/path) so it survives restarts,
    // but never a password: password persistence is opt-in via the UI's
    // "记住密码" checkbox. saveRemoteHistory is non-destructive, so this keeps
    // any already-remembered credential while adding none.
    if (opts.remote) saveRemoteHistory({ ...opts.remote, password: undefined });
    emitTabs();
    emitActive();
    return id;
  }

  ipcMain.handle("tab:create", (_e, opts: TabSpawnOpts) => createTabInternal(opts));
  // App-owned theme mode; the renderer reports its dark/light toggle so
  // every new pty (local + remote) renders with the app's choice. Live
  // switching of a RUNNING pi is driven by the renderer pushing pi's native
  // terminal color-scheme report (CSI ?997 n) through the pty — see
  // TerminalPane. The theme files stay canonical; no rewrite on toggle.

  ipcMain.handle("theme:set-mode", (_e, mode: ThemeMode) => {
    setThemeMode(mode);
    return true;
  });
  // OSC 52 出口：终端里跑的程序（pi 的 /copy、nvim、tmux）要求"终端"把文本放进
  // 系统剪贴板。渲染进程的 navigator.clipboard 只在文档聚焦时可用，而"用户点了
  // 别的标签复制"正是常态，所以走 main 的 clipboard 模块。
  ipcMain.handle("clipboard:write", (_e, text: unknown) => {
    if (typeof text !== "string") return false;
    // 单条 OSC 52 已限长；这里再兜一次，避免一次误发把剪贴板撑爆。
    clipboard.writeText(text.slice(0, 200_000));
    return true;
  });
  ipcMain.handle("tab:close", async (_e, id: string) => {
    // SDK tabs are owned by chat-backend/sdk-host; RPC tabs by rpc-session;
    // pty tabs by pty.ts.
    const tab = getTab(id);
    const remote = tab?.remote;
    // The tab is about to stop existing: forget its surface entirely (a reused
    // tabId must not inherit a stale snapshot).
    forgetUiSurface(id);
    // 运行中的员工定时轮次被关 = 作废（不记账，下次到点再试）。
    notifySchedulerTabClosed(id);
    if (getSdkTab(id)) {
      closeSdkTab(id);
    } else if (getRpcSession(id)) {
      closeRpcTab(id);
    } else {
      closeTab(id);
    }
    if (remote) {
      // 只关连接，**不**丢会话缓存：缓存里是服务器派生数据（路径/mtime/名字/首条），
      // 关标签不会改变它们，而 TTL（12s）已经界定了陈旧。改前这一刀让「关个标签再展开」
      // 变成一次冷启动重列 + 整份重新水合（真机 65 个会话 = 9 批 / 3.6s）。
      const lease = sftpLeases.get(stableRemoteKey(remote));
      if (lease && lease.refCount === 0) await destroySftpLease(lease);
    }
    emitTabs();
    emitActive();
    return true;
  });
  ipcMain.handle("tab:activate", (_e, id: string) => {
    const ok = setActiveTab(id);
    if (ok) emitActive();
    return ok;
  });
  ipcMain.handle("tab:write", (_e, id: string, data: string) => writeTab(id, data));
  // Input is a hot path. Unlike invoke/handle, send/on has no Promise and no
  // reply IPC for every key, so renderer event-loop pressure cannot build up
  // while pi is repainting its TUI or emitting a lot of terminal output.
  ipcMain.on("tab:input", (_e, id: string, data: string) => {
    if (typeof id === "string" && typeof data === "string") writeTab(id, data);
  });
  ipcMain.handle("tab:resize", (_e, id: string, cols: number, rows: number) => resizeTab(id, cols, rows));
  ipcMain.handle("tab:list", () => [
    ...listTabs().filter((t) => t.pty).map((t) => ({
      id: t.id, kind: t.kind, cwd: t.cwd, sessionPath: t.sessionPath, title: t.title,
      isRemote: !!(t.remote || t.wsl),
      isWsl: !!t.wsl,
      wslDistro: t.wsl?.distro,
      remoteDir: tabProjectDir(t),
      pi: t.remote ? t.remote.startPi !== false : true,
      sshState: t.sshState,
      mode: "pty" as const,
    })),
    ...listRpcSessions().map((s) => {
      const t = getTab(s.id);
      return {
        id: s.id,
        kind: t?.kind ?? "agent",
        cwd: t?.cwd ?? "",
        sessionPath: t?.sessionPath,
        title: t?.title ?? "",
        isRemote: !!(t?.remote || t?.wsl),
        remoteKey: t?.remoteKey,
        remoteHost: t?.remote?.host,
        remoteUser: t?.remote?.user,
        remotePort: t?.remote?.port ?? 22,
        isWsl: !!t?.wsl,
        wslDistro: t?.wsl?.distro,
        remoteDir: tabProjectDir(t),
        // Parity with emitTabs' rpc mapping: a renderer reload while remote
        // sessions are live must still see the profile's agentDir (the
        // model-config hot-sync scoping and remote history keys read it).
        remoteAgentDir: t?.remote?.agentDir,
        pi: true,
        mode: "rpc" as const,
        // A renderer reload after pi exited missed the exit event: hand it over here.
        exit: s.exitInfo ?? undefined,
      };
    }),
    ...listSdkTabs().map((s) => {
      const t = getTab(s.tabId);
      return {
        id: s.tabId,
        kind: t?.kind ?? "agent",
        cwd: t?.cwd ?? "",
        sessionPath: t?.sessionPath,
        title: t?.title ?? "",
        isRemote: false,
        isWsl: false,
        pi: true,
        mode: "sdk" as const,
      };
    }),
  ]);

  // --- File tree + viewer (left/right panels) ---
  ipcMain.handle("file:list", async (_e, payload?: TargetRef & { dirPath?: string; rootPath?: string; noCache?: boolean }) => {
    const resolved = resolveFileTarget(payload);
    // No resolvable root (no tab / no explicit root): return an empty tree
    // instead of silently falling back to the app's own directory — that
    // fallback made the tree show the software's files under a wrong header.
    if (!resolved) return [];
    // noCache = force-fresh listing (auto-follow tree sync): pi writes do NOT
    // go through our mutation handlers, so the TTL cache would hide files pi
    // just created. Click-path listings (tab switch / preview) stay cached.
    //
    // filter: this one handler serves BOTH the project tree and the directory
    // picker (`RemoteDirPicker` browses through it), and the wire payload has
    // no filter field by design (see the ADR: the payload shape does not
    // change). So each channel keeps its pre-seam filter: local listings were
    // always noise-filtered, remote/WSL listings never were — and the picker,
    // which is remote/WSL-only, exists precisely to reach the directories a
    // noise filter hides (`.worktrees`, `build`, `node_modules`). Unifying the
    // two needs a caller-supplied filter on the wire, which is its own change.
    const filter = resolved.target.kind === "local" ? "tree" : "all";
    try {
      return await resolved.fs.list(resolved.dir, { filter, fresh: !!payload?.noCache });
    } catch (e) {
      // "Nothing there" is an empty tree. A permission or transport failure is
      // NOT: reporting it as an empty listing is how a remote project looked
      // empty while it was merely unreachable (CONTEXT: the "远程文件刷新中…"
      // incident), and an error shaped like data is one the user cannot act on.
      if (isTargetFsError(e) && e.kind === "not-found") return [];
      throw e;
    }
  });

  /** List one directory's children for the shared lazy file tree. Local paths
   *  are root-relative; remote/WSL paths are absolute Linux paths. Each
   *  adapter returns directories with `children: undefined`, meaning they can
   *  be expanded in place instead of replacing the current tree root. */
  ipcMain.handle("file:list-dir", async (_e, payload?: TargetRef & { rootPath?: string; relDir: string; noCache?: boolean }) => {
    if (!payload?.relDir) return [];
    const resolved = resolveFileTarget(payload);
    if (!resolved) return [];
    // Same filter reasoning as `file:list` above: the picker expands
    // directories through this handler too.
    const filter = resolved.target.kind === "local" ? "tree" : "all";
    try {
      return await resolved.fs.list(payload.relDir, { filter, fresh: !!payload?.noCache });
    } catch (e) {
      if (isTargetFsError(e) && e.kind === "not-found") return [];
      throw e;
    }
  });

  ipcMain.handle("file:resolve-link", (_e, payload: { tabId?: string; rootPath?: string; currentPath?: string; href: string }) => {
    const rawHref = (payload.href || "").trim();
    if (!rawHref) return { ok: false as const };
    if (/^(https?|mailto):/i.test(rawHref)) return { ok: false as const };
    const cleanHref = rawHref.replace(/[?#].*$/, "");
    let decoded = cleanHref;
    try {
      decoded = decodeURIComponent(cleanHref);
    } catch {
      /* keep raw */
    }
    if (/^file:/i.test(decoded)) {
      try {
        decoded = new URL(decoded).pathname;
        if (/^\/[A-Za-z]:\//.test(decoded)) decoded = decoded.slice(1);
      } catch {
        return { ok: false as const };
      }
    }
    const currentDir = payload.currentPath ? posixPath.dirname(payload.currentPath.replace(/\\/g, "/")) : ".";
    const t = payload.tabId ? getTab(payload.tabId) : getActiveTab();
    /** Shared path normalization for link targets: `~/` expands to home
     *  (resolved later by the read handlers), absolute paths stay absolute,
     *  relative paths join the current file's dir; `..` traversal is
     *  rejected for all targets so a bad link degrades to a dead click
     *  instead of an error pane. */
    function resolveLinkPath(target: string, allowTilde: boolean): string | null {
      let p = target.replace(/\\/g, "/");
      if (allowTilde && p.startsWith("~/")) {
        p = `~/${p.slice(2)}`;
      } else if (p.startsWith("/")) {
        p = posixPath.normalize(p);
      } else {
        p = posixPath.normalize(posixPath.join(currentDir, p));
      }
      if (!p || p === "." || p.split("/").includes("..")) return null;
      return p;
    }
    if (!payload.rootPath) {
      if (t?.remote) {
        const relPath = resolveLinkPath(decoded, true);
        if (!relPath) return { ok: false as const };
        return { ok: true as const, relPath, tabId: t.id };
      }
      if (t?.wsl) {
        const relPath = resolveLinkPath(decoded, true);
        if (!relPath) return { ok: false as const };
        return { ok: true as const, relPath, tabId: t.id };
      }
    }
    const root = payload.rootPath ?? t?.cwd;
    if (!root) return { ok: false as const };
    let relPath: string;
    if (isAbsolute(decoded) || /^[A-Za-z]:[\\/]/.test(decoded)) {
      const fromRoot = relative(root, decoded).split(sep).join("/");
      if (fromRoot === "" || fromRoot.startsWith("..") || isAbsolute(fromRoot)) return { ok: false as const };
      relPath = fromRoot;
    } else {
      const joined = resolveLinkPath(decoded, false);
      if (!joined) return { ok: false as const };
      relPath = joined;
    }
    return { ok: true as const, relPath, tabId: payload.rootPath ? undefined : t?.id, rootPath: payload.rootPath };
  });

  /** Returns the actual remote command/cwd and its stdout/stderr for support.
   * Deliberately bounded to 8 KB so diagnostic data cannot freeze the UI. */
  ipcMain.handle("file:diagnose-mentions", async (_e, payload: { tabId?: string }) => {
    const t = payload?.tabId ? getTab(payload.tabId) : getActiveTab();
    if (!t) return { report: "@file diagnose\ntab unavailable", error: "tab unavailable" };
    const kind = t.remote ? "SSH" : t.wsl ? "WSL" : "local";
    if (!t.remote) return { report: `@file diagnose\nkind: ${kind}\ntab cwd: ${t.wsl?.path ?? t.cwd}\nUse the local/WSL search path; no SSH diagnostic required.` };
    const remote = t.remote;
    const sq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    const shellCwd = (value: string) => value === "~" ? '"$HOME"' : value.startsWith("~/") ? `"$HOME"/${sq(value.slice(2))}` : sq(value);
    const command = `printf 'pwd='; pwd; printf '\\nHOME=%s\\n' "$HOME"; command -v fd || true; find . -path './.git' -prune -o -mindepth 1 -maxdepth 2 -print | head -n 20`;
    const remoteCommand = `cd -- ${shellCwd(remote.path || "~")} && ${command}`;
    try {
      let stdout = ""; let stderr = ""; let code: number | null = null;
      if (remote.password) {
        // 旧实现是一份手写 ssh2 客户端（ready→exec→流拼装）。传输与
        // `runSsh2Command` 同源（conn.exec，命令字节一致），换绑定后多出两个
        // 免费性质：输出有界（512KB 收集器）、命令挂死不再永久悬挂（30s 计时）。
        // 连接/认证/执行失败依旧走 throw，由下面的 catch 拼进诊断报告。
        const run = await runSsh2Command({ remote, command: remoteCommand, timeoutMs: 30_000, connectTimeoutMs: 10_000 });
        // 流关闭却没带退出码：旧实现映射 exit ?? 0，保持同一口径（ok 但 code 为 null）。
        if (run.code === null && !run.ok) throw new Error(run.error ?? "SSH 连接失败");
        stdout = run.stdout;
        stderr = run.stderr;
        code = run.code ?? 0;
      } else {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(findSshBin(), ["-p", String(remote.port ?? 22), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", `${remote.user}@${remote.host}`, remoteCommand]);
          child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
          child.stdout.on("data", (data: string) => { stdout += data; }); child.stderr.on("data", (data: string) => { stderr += data; });
          child.on("close", (exit) => { code = exit; resolve(); }); child.on("error", reject);
        });
      }
      const report = [`@file diagnose`, `kind: SSH`, `target: ${remote.user}@${remote.host}:${remote.port ?? 22}`, `configured cwd: ${remote.path || "~"}`, `command: ${remoteCommand}`, `exit: ${code}`, "--- stdout ---", stdout.slice(0, 8192) || "(empty)", "--- stderr ---", stderr.slice(0, 8192) || "(empty)"].join("\n");
      return { report, ...(code === 0 ? {} : { error: `remote command exited ${code}` }) };
    } catch (e) {
      return { report: `@file diagnose\nkind: SSH\ntarget: ${remote.user}@${remote.host}:${remote.port ?? 22}\nconfigured cwd: ${remote.path || "~"}\nerror: ${e instanceof Error ? e.message : String(e)}`, error: e instanceof Error ? e.message : String(e) };
    }
  });

  /** Query-driven, Pi-like @file search. It uses fd on the machine where the
   * agent runs (and falls back to find when fd is absent), so candidates are
   * not limited by a browser-side recursive index. */
  ipcMain.handle("file:search-mentions", async (_e, payload: { tabId?: string; query?: string }) => {
    const t = payload?.tabId ? getTab(payload.tabId) : getActiveTab();
    if (!t) return { files: [], error: "tab unavailable" };
    const query = (payload?.query ?? "").replace(/[\r\n\0]/g, "").slice(0, 240);
    const sq = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
    // Shell single-quoting a literal `~` prevents home expansion. Remote and
    // WSL projects commonly use `~` / `~/project`, so turn those forms into
    // an explicit $HOME expression before constructing `cd`.
    const shellCwd = (value: string) => value === "~" ? '"$HOME"' : value.startsWith("~/") ? `"$HOME"/${sq(value.slice(2))}` : sq(value);
    const parse = (output: string) => output.split("\n").filter(Boolean).slice(0, 100).map((line) => ({
      path: line.endsWith("/") ? line.slice(0, -1) : line,
      type: line.endsWith("/") ? "directory" as const : "file" as const,
    }));
    const shell = `if command -v fd >/dev/null 2>&1; then fd --hidden --follow --exclude .git --max-results 100 --type f --type d ${query ? sq(query) : ""}; else find . -path './.git' -prune -o -path './.git/*' -prune -o -mindepth 1 \( -type d -printf '%P/\\n' -o -type f -printf '%P\\n' \) | ${query ? `grep -i -F -- ${sq(query)}` : "cat"} | head -n 100; fi`;
    // Windows-local projects use Windows cwd paths. Running `bash -lc cd
    // D:\\...` is invalid and previously made their result set always empty.
    // One channel-agnostic walk: the three per-channel `walk`s that used to
    // live here differed only in their listing primitive.
    const walkFrom = async (fs: TargetFs): Promise<Array<{ path: string; type: "file" | "directory" }>> => {
      const needle = query.toLocaleLowerCase();
      const files: Array<{ path: string; type: "file" | "directory" }> = [];
      const walk = async (dir: string): Promise<void> => {
        if (files.length >= 100) return;
        let entries: FileNode[];
        try { entries = await fs.list(dir, { filter: "all", fresh: true }); } catch { return; }
        for (const entry of entries) {
          if (files.length >= 100 || entry.name === ".git") continue;
          if (!needle || entry.path.toLocaleLowerCase().includes(needle)) {
            files.push({ path: entry.path, type: entry.type });
          }
          if (entry.type === "directory") await walk(entry.path);
        }
      };
      await walk(".");
      return files;
    };
    try {
      let stdout = "";
      if (t.remote) {
        // Do not create a second SSH shell just for completion. It has a
        // different startup environment from the live pi process (notably
        // PATH/fd availability) and failures looked like "no matches". The
        // Search through SFTP, but fan out each directory level in parallel.
        // The old depth-first walk made an SSH round-trip per directory, so a
        // match in a second-level directory waited behind every sibling.
        const fs = targetFsFor(sftpTarget(t.remote, t.remote.path || "~"));
        const needle = query.toLocaleLowerCase();
        const files: Array<{ path: string; type: "file" | "directory" }> = [];
        let pending: string[] = ["."];
        const maxDepth = 32;
        while (pending.length && files.length < 100) {
          const level = pending;
          pending = [];
          const listings = await Promise.all(level.map(async (dir) => {
            // Best effort per directory: one unreadable subdir must not turn a
            // completion list into an error.
            try { return { dir, entries: await fs.list(dir, { filter: "all", fresh: true }) }; } catch { return { dir, entries: [] as FileNode[] }; }
          }));
          for (const { dir, entries } of listings) {
            const depth = dir === "." ? 0 : dir.split("/").length;
            for (const entry of entries) {
              if (files.length >= 100 || entry.name === ".git") continue;
              if (!needle || entry.path.toLocaleLowerCase().includes(needle)) {
                files.push({ path: entry.path, type: entry.type });
              }
              if (entry.type === "directory" && depth < maxDepth) pending.push(entry.path);
            }
          }
        }
        return { files };
      } else if (t.wsl) {
        // Bounded: this spawn had NO timeout, so a wedged `wsl.exe` (or a find
        // over a huge/slow \\wsl$ tree) left the IPC promise pending forever —
        // the mention menu's "正在搜索项目文件…" spinner never cleared.
        stdout = await new Promise<string>((resolve, reject) => {
          const child = spawn("wsl.exe", ["-d", t.wsl!.distro, "--", "bash", "-lc", `cd -- ${shellCwd(t.wsl!.path || "~")} && ${shell}`]);
          let out = ""; let settled = false;
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill(); } catch { /* already gone */ }
            reject(new Error("WSL 文件搜索超时（10s）"));
          }, 10_000);
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (data: string) => { out += data; });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (settled) return;
            settled = true;
            if (code === 0) resolve(out);
            else reject(new Error(`wsl exited ${code}`));
          });
          child.on("error", (err) => {
            clearTimeout(timer);
            if (settled) return;
            settled = true;
            reject(err);
          });
        });
      } else {
        // Local: no shell, no `bash -lc` — the same channel-agnostic walk the
        // remote branch uses.
        const resolved = resolveFileTarget({ tabId: payload?.tabId });
        if (!resolved) return { files: [], error: "tab unavailable" };
        return { files: await walkFrom(resolved.fs) };
      }
      return { files: parse(stdout) };
    } catch (e) {
      return { files: [], error: e instanceof Error ? e.message : String(e) };
    }
  });

  /** Legacy bounded project index used by the file tree. */
  ipcMain.handle("file:list-mentions", async (_e, payload: { tabId?: string }) => {
    const resolved = resolveFileTarget({ tabId: payload?.tabId });
    if (!resolved) return { files: [], error: "tab unavailable" };
    const files: Array<{ path: string; type: "file" | "directory" }> = [];
    const ignored = new Set([".git", "node_modules", "dist", "build", ".next", ".cache"]);
    const limit = 2_000;
    // ONE walk for every channel: local, WSL and SFTP differed only in how
    // they listed a directory, which is what the channel seam now owns. Paths
    // stay root-relative because the walk asks for relative directories.
    // `fresh` because this index is a live view of the project (it fed a live
    // readdir/client.list per directory before the seam): a file pi created
    // seconds ago must be offered. Note `fresh` also evicts the cached listings
    // of every directory it touches (that is what keeps the answer from being
    // stale), so a search can cost the tree one re-walk — correctness wins over
    // one cached listing.
    const walk = async (dir: string): Promise<void> => {
      if (files.length >= limit) return;
      let entries: FileNode[];
      try { entries = await resolved.fs.list(dir, { filter: "all", fresh: true }); } catch { return; }
      for (const entry of entries) {
        if (files.length >= limit || ignored.has(entry.name)) continue;
        if (entry.name.startsWith(".") && entry.name !== ".env" && entry.name !== ".gitignore") continue;
        files.push({ path: entry.path, type: entry.type });
        if (entry.type === "directory" && entry.path.split("/").length < 9) await walk(entry.path);
      }
    };
    try {
      await walk(".");
      files.sort((a, b) => a.path.localeCompare(b.path));
      return { files, ...(files.length >= limit ? { error: `仅显示前 ${limit} 个文件` } : {}) };
    } catch (e) {
      return { files: [], error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle("file:read", async (_e, payload: TargetRef & { rootPath?: string; relPath: string; mention?: boolean }) => {
    const relPath = payload.relPath;
    const target = resolveFileTarget(payload)?.target ?? localFsTarget(payload.rootPath ?? process.cwd());
    // A remote/WSL tab cannot open a Windows-local path: say so instead of
    // letting the POSIX channel report it as a missing file.
    if (target.kind !== "local" && isWindowsPath(relPath)) {
      return { content: "", bytes: 0, isBinary: false, error: `remote tab cannot open local path: ${relPath}` };
    }
    // A failed read stays a FAILURE: `content` is empty and the message lives in
    // `error`. Returning the message as content meant a consumer that forgot to
    // check `error` would send "⚠️ 读取失败…" to the model or write it to disk.
    return targetFsFor(target)
      .readPreview(relPath)
      .catch((err) => ({
        content: "",
        bytes: 0,
        isBinary: false,
        error: err instanceof Error ? err.message : String(err),
      }));
  });

  // --- File mutations (write / mkdir / delete / rename) — local / WSL / SFTP ---
  type FileMutationResult = { ok: true } | { ok: false; error: string };

  function validateRel(relPath: string): string | null {
    if (!relPath) return "路径不能为空";
    // Reject traversal on BOTH separators: WSL paths are converted to Windows
    // (\\wsl$\...) where backslash-encoded .. would escape the browse dir
    // onto the host filesystem (\mnt\c).
    if (relPath.split(/[\\/]/).includes("..")) return "路径不能包含 ..";
    if (relPath.startsWith("\\\\")) return "路径不能以 \\ 开头";
    return null;
  }

  function wslBaseDirFor(t: TabInfo): Promise<string> {
    return resolveWslPath(t.wsl!.distro, t.wsl!.path || "~");
  }

  async function wslFullPath(t: TabInfo, relPath: string): Promise<string> {
    const distro = t.wsl!.distro;
    const baseWin = wslToWinPath(distro, await wslBaseDirFor(t));
    const rawWin = relPath.startsWith("/")
      ? wslToWinPath(distro, relPath)
      : `${baseWin}\\${relPath.replace(/\//g, "\\")}`;
    const win = win32Path.normalize(rawWin);
    const baseNorm = win32Path.normalize(baseWin);
    if (win !== baseNorm && !win.startsWith(baseNorm + "\\")) {
      throw new Error(`路径越界: ${relPath}`);
    }
    return win;
  }

  /** Shared dispatch for the four mutation handlers: one target resolution, one
   *  error-wording table, one containment law. Cache invalidation is the module's
   *  own business — its mutations drop the listings they changed, ancestors
   *  included (the pre-seam code had to do that itself, per channel, and the
   *  remote/WSL copies were invalidating a cache nothing read any more). */
  async function mutateThrough(
    payload: TargetRef & { rootPath?: string; dirPath?: string },
    relPath: string,
    newName: string | undefined,
    fn: (fs: TargetFs) => Promise<void>
  ): Promise<FileMutationResult> {
    const bad = validateRel(relPath);
    if (bad) return { ok: false, error: bad };
    // Resolution inside the try: a target whose root is not absolute (a remote
    // profile with a relative `path`) throws synchronously from `createTargetFs`,
    // and these four handlers must answer `{ok:false,error}` — never a rejected
    // IPC promise (the renderer shows a toast in both cases, but only one of
    // them is this handler's contract).
    try {
      const resolved = resolveFileTarget(payload);
      if (!resolved) return { ok: false, error: "找不到终端会话" };
      await fn(resolved.fs);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: mutationErrorText(e, relPath, newName) };
    }
  }

  /** Local mutations in preview mode resolve against rootPath, not the tab cwd —
   *  both readings are handled by `resolveFileTarget`, which is why the four
   *  handlers below no longer branch on the payload shape at all. */

  ipcMain.handle("file:write", async (_e, payload: TargetRef & { rootPath?: string; relPath: string; content: string }) => {
    const relPath = payload.relPath;
    const content = payload.content ?? "";
    // Both readings of the payload end up on the same channel seam: an explicit
    // `rootPath` is a local target whose root IS that path, a tab target is
    // resolved from the tab/profile. The old split (local helpers vs remote/WSL
    // helpers) no longer exists, so neither does the risk of the two drifting.
    return mutateThrough(payload, relPath, undefined, (fs) => fs.writeText(relPath, content));
  });

  ipcMain.handle("file:mkdir", async (_e, payload: TargetRef & { rootPath?: string; relPath: string }) => {
    const relPath = payload.relPath;
    return mutateThrough(payload, relPath, undefined, (fs) => fs.mkdir(relPath));
  });

  ipcMain.handle("file:delete", async (_e, payload: TargetRef & { rootPath?: string; relPath: string }) => {
    const relPath = payload.relPath;
    return mutateThrough(payload, relPath, undefined, (fs) => fs.remove(relPath));
  });

  ipcMain.handle("file:rename", async (_e, payload: TargetRef & { rootPath?: string; relPath: string; newName: string }) => {
    const relPath = payload.relPath;
    const newName = (payload.newName ?? "").trim();
    return mutateThrough(payload, relPath, newName, (fs) => fs.rename(relPath, newName));
  });

  /** Reveal a file/folder in the OS file explorer (tree right-click →
   *  "打开文件所在位置"). LOCAL + WSL only: local nodes resolve against the
   *  tab cwd / preview root; WSL nodes map to \\wsl$\ UNC paths via
   *  wslFullPath (same helper WSL file ops use, with its escape guard).
   *  SSH nodes live on a remote disk — the renderer never offers the action
   *  for those origins, and the handler refuses them anyway (rootPath =
   *  explicit local preview root, tab route = non-remote or WSL tab only). */
  ipcMain.handle("file:reveal", async (_e, payload?: TargetRef & { rootPath?: string; relPath?: string }) => {
    const relPath = payload?.relPath ?? "";
    // Tree node paths are posix root-relative and never contain NUL. Same
    // containment the sibling local ops enforce (resolveWithin) — this also
    // stops backslash-encoded "..\.." escapes on Windows and absolute/UNC
    // second arguments, which a segment filter alone would miss.
    if (!relPath || relPath.includes("\0")) return { ok: false, error: "无效路径" };
    let abs: string;
    if (payload?.rootPath) {
      // Explicit local preview root is authoritative: never route it through
      // a remote/WSL tab even if one is active (same rule as file:list).
      try {
        abs = resolveWithin(payload.rootPath, relPath);
      } catch {
        return { ok: false, error: "路径越界，无法定位" };
      }
    } else {
      const t = resolveTarget(payload);
      if (!t) return { ok: false, error: "找不到该文件所属的会话" };
      if (t.remote) return { ok: false, error: "远程文件不支持在系统资源管理器中定位" };
      try {
        abs = t.wsl
          ? await wslFullPath(t, relPath)
          : resolveWithin(t.cwd ?? process.cwd(), relPath);
      } catch {
        return { ok: false, error: "路径越界，无法定位" };
      }
    }
    if (!existsSync(abs)) return { ok: false, error: "文件不存在（可能已被移动或删除）" };
    try {
      shell.showItemInFolder(abs);
    } catch {
      return { ok: false, error: "无法在资源管理器中定位该文件" };
    }
    return { ok: true };
  });

  /** Prove a server is reachable WITHOUT opening a tab: an ssh2 auth round
   *  strip plus an SFTP channel check (no shell, no pty, nothing for the user
   *  to look at). "ready" therefore means the DATA channel works, not merely
   *  that a shell could log in. `need-password` is the signal that drives the
   *  renderer's password dialog. */
  async function probeRemote(remote: RemoteOpts): Promise<{ status: "ready" | "need-password" | "failed"; error?: string }> {
    const auth = await remoteAuthOptions(remote);
    // 与 SFTP lease 同一契约：无密码 profile 逐把密钥尝试（agent 只在
    // SSH_AUTH_SOCK 存在时挂；Buffer 数组的 privateKey 是 ssh2 不认的形状）。
    const attempts: Array<Record<string, unknown>> = auth.password
      ? [auth]
      : (auth.keyAuthAttempts as AuthAttempt[]).length > 0
        ? (auth.keyAuthAttempts as AuthAttempt[]).map((a) => a as unknown as Record<string, unknown>)
        : [{}];
    return new Promise((resolve) => {
      const conn = new SshClient();
      let settled = false;
      const finish = (result: { status: "ready" | "need-password" | "failed"; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          conn.end();
        } catch {
          /* already closed */
        }
        resolve(result);
      };
      const timer = setTimeout(() => finish({ status: "failed", error: "连接超时（10s）" }), 12000);
      // 认证通过后的共用收尾：验证 SFTP 子系统真的可用（"ready" 意味着数据
      // 通道工作，而不只是 shell 能登入）。**在 connect 之前挂**（见下方逐把
      // 尝试的注释）：ready 事件只能收到一次，connect 后再挂就错过了。
      const onReady = (): void => {
        conn.sftp((sftpErr, sftp) => {
          if (sftpErr) {
            finish({ status: "failed", error: `已登录但 SFTP 不可用：${sftpErr.message}` });
            return;
          }
          sftp.realpath(".", (pathErr: Error | undefined) => {
            finish(pathErr ? { status: "failed", error: `已登录但 SFTP 不可用：${pathErr.message}` } : { status: "ready" });
          });
        });
      };
      const onError = (err: Error & { level?: string }): void => {
        // With no saved password, ssh2 may report an unavailable Windows
        // agent instead of `client-authentication`. That still means the
        // profile has no usable credential and must open the password dialog.
        const authFailure = err.level === "client-authentication" || isSshAuthError(err);
        if (authFailure) {
          finish({
            status: "need-password",
            error: remote.password ? "认证失败（密码可能已变更）" : "需要输入 SSH 密码",
          });
          return;
        }
        finish({ status: "failed", error: err.message });
      };
      // 认证通过后的正式监听必须在 connect 之前挂（ready 事件只能收到一次；
      // connect 之后再挂永远错过 —— 2026-11-20 探针「认证成功却报超时」的根因）。
      conn.on("ready", onReady);
      conn.on("error", onError);
      try {
        // 逐把尝试：某一把的认证拒绝不是终局，下一把可能是对的；最后一把的
        // 错误才分类上报。**正式的 onReady/onError 在 connect 之前挂**：ssh2 的 ready
        // 在 connect 后异步发出、事件只能收到一次 —— 若等 once('ready') 触发后再
        // conn.on('ready', onReady)，那个监听永远不会再触发（2026-11-20 回归：认证
        // 成功却报「连接超时」，onReady 错过了已发出的 ready）。once('ready') 只负责
        // 解除本次尝试的阻塞；onceError 被摘掉是为了下一次尝试不被这把的 error 干扰。
        void (async () => {
          let lastError: unknown;
          for (const attempt of attempts) {
            try {
              await new Promise<void>((resolveAttempt, rejectAttempt) => {
                const onceReady = (): void => {
                  conn.removeListener("error", onceError);
                  resolveAttempt();
                };
                const onceError = (e: Error): void => {
                  conn.removeListener("ready", onceReady);
                  rejectAttempt(e);
                };
                conn.once("ready", onceReady);
                conn.once("error", onceError);
                conn.connect({ host: remote.host, port: remote.port ?? 22, username: remote.user, readyTimeout: 10000, ...attempt });
              });
              return; // 这一把认证通过
            } catch (e) {
              lastError = e;
              if (settled) return;
            }
          }
          const err = lastError as Error & { level?: string };
          const authFailure = err?.level === "client-authentication" || isSshAuthError(err);
          if (authFailure) {
            finish({ status: "need-password", error: remote.password ? "认证失败（密码可能已变更）" : "需要输入 SSH 密码" });
          } else {
            finish({ status: "failed", error: err instanceof Error ? err.message : String(lastError) });
          }
        })();
      } catch (err) {
        finish({ status: "failed", error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  ipcMain.handle("remote:probe", async (_e, remote: RemoteOpts) => {
    const result = await probeRemote(remote);
    debugLog("probe", `${remote.user}@${remote.host}:${remote.port ?? 22} -> ${result.status}${result.error ? ` (${result.error})` : ""}`);
    if (result.status === "ready") {
      rememberRemoteProfile(remote);
      // A fresh credential (or a recovered server) must clear the breaker,
      // otherwise the user's just-typed password would be refused for up to
      // the auth cooldown by the cache that already gave up.
      sftpFailures.delete(buildRemoteKey(remote));
      emitRemoteStatus(remote, "connected");
    } else if (result.status === "need-password") {
      emitRemoteStatus(remote, "disconnected", { needPassword: true, error: result.error });
    } else {
      emitRemoteStatus(remote, "failed", { error: result.error });
    }
    return { ...result, key: stableRemoteKey(remote) };
  });

  /** Persist a connection profile (password included) into remote-history.json
   *  so the next connect can skip the password dialog. Same store the
   *  tab-based connect path already writes on every connect. */
  ipcMain.handle("remote:save-history", (_e, remote: RemoteOpts) => {
    saveRemoteHistory(remote);
    // New credentials invalidate a previous auth failure immediately.
    if (remote.password) sftpFailures.delete(buildRemoteKey(remote));
    return listRemoteHistory();
  });

  ipcMain.handle("remote:set-browse-path", async (_e, ref: string | TargetRef, path: string) => {
    const target = toTargetRef(ref);
    // Virtual target (explicit profile): no tab owns the browse path — the
    // renderer passes the directory on every read, so there is nothing to
    // persist here.
    if (!target?.tabId) return true;
    const tabId = target.tabId;
    const t = getTab(tabId);
    if (t?.wsl) {
      t.wsl.path = await resolveWslPath(t.wsl.distro, path);
      if (getActiveTab()?.id === tabId) emitActive();
      return true;
    }
    const ok = setRemoteBrowsePath(tabId, path);
    if (ok && getActiveTab()?.id === tabId) emitActive();
    return ok;
  });
  ipcMain.handle("remote:get-browse-path", (_e, ref: string | TargetRef) => {
    const target = toTargetRef(ref);
    if (!target?.tabId) {
      const virtual = resolveTarget(target, false);
      if (!virtual) return null;
      return virtual.wsl ? (virtual.wsl.path || "~") : (virtual.remote?.path || "~");
    }
    const t = getTab(target.tabId);
    return t?.wsl ? (t.wsl.path || "~") : getRemoteBrowsePath(target.tabId);
  });
  ipcMain.handle("remote:get-info", (_e, ref: string | TargetRef) => {
    const t = resolveTarget(toTargetRef(ref), false);
    if (t?.wsl) {
      return {
        host: t.wsl.distro,
        user: "",
        port: 0,
        path: t.wsl.path ?? "~",
        isWsl: true,
      };
    }
    if (!t?.remote) return null;
    return {
      host: t.remote.host,
      user: t.remote.user,
      port: t.remote.port,
      path: t.remoteBrowsePath ?? t.remote.path ?? "~",
      password: t.remote.password,
      startPi: t.remote.startPi,
      agentDir: t.remote.agentDir,
    };
  });

  ipcMain.handle("tab:alive", (_e, tabId: string) => {
    const tab = getTab(tabId);
    // Real pty tabs: alive means the underlying process is STILL RUNNING
    // (a crashed ssh.exe must not report connected). External tabs (RPC/SDK)
    // have no pty — registered is their liveness.
    if (tab?.pty) return isPtyTabAlive(tab);
    return !!getTab(tabId) || !!getRpcSession(tabId) || !!getSdkTab(tabId);
  });

  // Honest SSH connect state for connection shell tabs (startPi:false):
  // "ready" only after the remote __PIPI_READY__ marker (auth + shell up),
  // "failed" when ssh exited before the marker, "pending" while the session
  // is still establishing (may be waiting at a password prompt).
  ipcMain.handle("tab:conn-state", (_e, tabId: string) => {
    const t = getTab(tabId);
    if (!t) return { state: "gone" };
    if (!t.shellMode) return { state: "pending" }; // pi/WSL tabs: no marker
    if (t.sshState === "ready") return { state: "ready" };
    if (t.sshState === "failed" || (t.pty && !isPtyTabAlive(t))) return { state: "failed" };
    return { state: "pending" };
  });

  // --- RPC chat (local pi tabs) ---
  // The renderer saw pi switch session files after a session-changing command
  // (fork / clone / new_session) succeeded: repoint the tab record (sidebar
  // highlight, title watcher, reopen). Validated: string args, known tab only.
  ipcMain.handle("tab:session-switched", (_e, tabId: unknown, sessionPath: unknown) => {
    if (typeof tabId !== "string" || typeof sessionPath !== "string" || !sessionPath.endsWith(".jsonl")) return false;
    return repointTabSession(tabId, sessionPath);
  });
  ipcMain.handle("tab:rpc-send", (_e, tabId: string, cmd: Record<string, unknown>) => {
    const sdk = getSdkTab(tabId);
    if (sdk) {
      const ok = sdkSend(tabId, cmd);
      logRpcSend(tabId, cmd, ok, "sdk");
      if (ok) clearSurfaceOnSessionChange(tabId, cmd);
      return ok;
    }
    const session = getRpcSession(tabId);
    const ok = session ? session.send(cmd) : false;
    logRpcSend(tabId, cmd, ok, session ? "rpc" : "rpc (no session)");
    if (ok) clearSurfaceOnSessionChange(tabId, cmd);
    return ok;
  });

  /**
   * Every renderer→pi command goes through tab:rpc-send (rpcRequest included),
   * for BOTH backends. So "the session identity changed" is decided here once:
   * the extension declarations from the previous session must not survive into
   * the next one (the new session re-declares what it needs — pi emits
   * session_start to the fresh runner on reload too).
   */
  function clearSurfaceOnSessionChange(tabId: string, cmd: Record<string, unknown>): void {
    if (startsNewSessionIdentity(cmd.type)) clearUiSurface(tabId, `session identity: ${String(cmd.type)}`);
  }

  /**
   * Renderer→pi command tracing. The renderer also polls on timers (tree
   * refresh, liveness probe), so these lines are mostly repetition: measured on
   * a real log, `get_entries` + `get_session_stats` were 24k of the 28k route
   * lines. Those are debug; a FAILED send — the case that explains "点了没反应" —
   * always warns, and commands a user actually triggers stay at info.
   */
  function logRpcSend(tabId: string, cmd: Record<string, unknown>, ok: boolean, route: string): void {
    const text = `tab ${tabId} ${String(cmd.type)} -> ${route} ok=${ok}`;
    if (!ok) debugLogWarn("rpc-send", text);
    else if (POLL_RPC_COMMANDS.has(String(cmd.type))) debugLogDebug("rpc-send", text);
    else debugLog("rpc-send", text);
  }

  // Renderer-side diagnostics (tree dialog actions) land in the same log file.
  // They are untrusted input for the log — a poll loop can send thousands of
  // lines — so the level decides whether they are recorded at all.
  ipcMain.on("debug:log", (_e, msg: unknown, level?: unknown) => {
    const text = String(msg ?? "");
    if (level === "debug") return debugLogDebug("renderer", text);
    if (level === "warn") return debugLogWarn("renderer", text);
    if (level === "error") return debugLogError("renderer", text);
    return debugLog("renderer", text);
  });
  // Session tree straight from the session file — the fast paint path for
  // the chat tree dialog. The RPC get_tree path can be slow while the
  // remote pi is still booting (or unresponsive if it died), but the
  // append-only JSONL is always readable: local disk, SFTP (password
  // remotes), \\wsl$ UNC. Falls back to the RPC path on any failure.
/** Newest .jsonl in a local/UNC dir (by mtime). Null when none/error. */
async function latestJsonlInDir(dir: string): Promise<string | null> {
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return null;
  }
  let best: { path: string; mtime: number } | null = null;
  for (const f of files) {
    try {
      const st = await stat(join(dir, f));
      if (!best || st.mtimeMs > best.mtime) best = { path: join(dir, f), mtime: st.mtimeMs };
    } catch {
      /* transient lock while pi appends */
    }
  }
  return best?.path ?? null;
}

/**
 * Locate the most recent session JSONL for a tab when tab.sessionPath is
 * missing (pi's get_state never resolved). Mirrors where pi stores sessions:
 * <agentDir>/sessions/<encodeCwd(cwd)>/. Key-auth remotes are skipped (would
 * need an ssh ls round-trip; rare combination) — they keep the RPC fallback.
 */
async function findRecentSessionFile(tab: TabInfo): Promise<string | null> {
  try {
    if (tab.wsl) {
      const home = await getWslHomeAsync(tab.wsl.distro);
      const cwd = await resolveWslPath(tab.wsl.distro, tab.wsl.path || "~");
      const dir = join(wslToWinPath(tab.wsl.distro, home), ".pi", "agent", "sessions", encodeCwd(cwd));
      return await latestJsonlInDir(dir);
    }
    if (tab.remote) {
      if (!tab.remote.password) return null; // key-auth: no SFTP lease
      const lease = await getSftpLease(tab.remote);
      const cwd = resolveRemotePath(tab.remote.path ?? "~", lease.homeDir);
      const sessionDir = posixPath.join(remoteAgentDir(tab.remote, lease.homeDir), "sessions", encodeCwd(cwd));
      const list = (await lease.client.list(sessionDir)) as Array<{ name: string; type: string; modifyTime: number }>;
      lease.lastUsedAt = Date.now();
      scheduleSftpLeaseCleanup(lease);
      const newest = list
        .filter((f) => f.name.endsWith(".jsonl") && f.type !== "d")
        .sort((a, b) => (b.modifyTime ?? 0) - (a.modifyTime ?? 0))[0];
      return newest ? posixPath.join(sessionDir, newest.name) : null;
    }
    return await latestJsonlInDir(join(agentDir(), "sessions", encodeCwd(tab.cwd)));
  } catch (e) {
    console.error("[tree] findRecentSessionFile failed:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

/** The session-file location for a tab — superseded by `targetFromTab` in
 *  target-fs-channels.ts: the tab's fields map onto a Target, and the module
 *  owns the channel rule (see docs/adr/0001-target-fs-seam.md). */

  /** Session-file channel adapters. Declared inside the ready closure (not at
   *  module level) because the SFTP adapter needs `withSftp`, whose
   *  refCount/destroy-on-error discipline the previous hand-rolled lease call
   *  was missing: reading a session file is a TargetFs READ (channel selection
   *  + `readText`), not a fourth implementation of the channel rule. */
  const readSessionFileText = (tab: TabInfo, sessionPath: string): Promise<string> => {
    const target = targetFromTab(tab);
    if (!target) throw new Error("no session file target");
    return targetFsFor(target).readText(sessionPath);
  };

  ipcMain.handle("tree:from-file", async (_e, tabId: string, opts?: TreePageRequest) => {
    const tab = getTab(tabId);
    let sessionPath: string | null | undefined = tab?.sessionPath;
    const pathSource = sessionPath ? "linked" : "missing";
    if (tab && !sessionPath) {
      // pi never reported its session file — its command loop may be stalled
      // (rpc-mode only attaches the stdin reader after boot completes, so a
      // hung boot queues EVERY command: get_state never resolves → sessionPath
      // never links → the file fast path had no path). Locate the most recent
      // session file for the tab's cwd ourselves; no pi round-trip needed.
      sessionPath = await findRecentSessionFile(tab);
    }
    if (!tab || !sessionPath) {
      debugLog("tree", `tab ${tabId} from-file FAILED (${pathSource})`);
      return { ok: false, error: "no session file" };
    }
    const target = targetFromTab(tab);
    if (!target) return { ok: false, error: "no session file target" };
    const which = opts?.before ? "before" : "tail";
    const startedAt = Date.now();
    try {
      // Channel selection (WSL UNC / SFTP-or-ssh / local) lives behind the TargetFs
      // seam, not here: the tree dialog, the chat transcript and any future reader must
      // not each re-derive it. The page reader then turns that channel's byte ranges into
      // ENTRIES — the dialog no longer reads the whole session to show the recent part
      // (docs/adr/0011-session-entry-paging.md).
      const fs = targetFsFor(target);
      const pages = createSessionPages(targetFsByteSource(fs));
      // Re-open fast path: the tail page of an append-only file is still good, so a
      // re-open costs one `size` (the page engine stats anyway) instead of re-transferring
      // megabytes the dialog already showed (measured 1.4–5s per re-open over SFTP;
      // docs/diagnosis/2026-10-14.md). The cache holds BOTH reader shapes: the dialog's
      // projected page from a previous open, or the raw tail the transcript read when the
      // tab opened — the first dialog open on a fresh session then re-transfers nothing.
      // Failures fall through to the normal read; the cache never answers on its own.
      if (!opts?.before) {
        try {
          const cacheKey = TreePageCache.keyFor(target, sessionPath);
          const currentSize = await fs.size(sessionPath);
          if (currentSize !== null) {
            const plan = planTail(treePageCache.get(cacheKey), currentSize);
            if (plan.kind === "serve") {
              const cached = treePageCache.get(cacheKey)!;
              const out = pageForDialog(cached);
              const entries = out.entries as typeof page.entries;
              debugLog("tree", `tab ${tabId} from-file tail SERVED-CACHE entries=${entries.length} leaf=${entries[entries.length - 1]?.id ?? "-"} cursor=${out.cursor?.byteOffset ?? "-"} eof=${out.eof} ${Date.now() - startedAt}ms`);
              return { ok: true, entries, leafId: entries[entries.length - 1]?.id ?? null, cursor: out.cursor, eof: out.eof, ...(out.degraded ? { degraded: out.degraded } : {}) };
            }
            if (plan.kind === "replay") {
              const cached = treePageCache.get(cacheKey)!;
              const deltaPage = await pages.tail(sessionPath, { ...PAGE_BUDGET, maxBytes: plan.deltaBytes, maxPageBytes: plan.deltaBytes, hardMaxBytes: plan.deltaBytes });
              // Degraded window / read-to-file-start / unmergeable delta → the normal
              // read below re-captures instead.
              if (deltaPage.degraded === undefined && deltaPage.eof === false && coversAppendBoundary(deltaPage.cursor, plan.fromByte)) {
                const raw = deltaPage.entries as unknown as Array<{ id: string }>;
                const merged = cached.shape === "raw"
                  ? mergeDelta(cached, raw)
                  : mergeDelta(cached, raw as unknown as TreeEntry[]);
                if (merged) {
                  // Anchor on the DELTA's covered size (its pre-read stat): the newest
                  // observation of the file, and it includes everything the cached page
                  // covered (the merge just proved the delta chains onto it).
                  const anchor = deltaPage.fileSize ?? currentSize;
                  const next: CachedTail = { page: merged.page, shape: cached.shape, sizeBytes: anchor, at: 0 };
                  treePageCache.put(cacheKey, next);
                  const out = pageForDialog(next);
                  const entries = out.entries as typeof page.entries;
                  debugLog("tree", `tab ${tabId} from-file tail REPLAY entries=${entries.length} delta=${plan.deltaBytes}B fresh=${merged.fresh.length} ${Date.now() - startedAt}ms`);
                  return { ok: true, entries, leafId: entries[entries.length - 1]?.id ?? null, cursor: out.cursor, eof: out.eof, ...(out.degraded ? { degraded: out.degraded } : {}) };
                }
              }
            }
          }
        } catch (cacheErr) {
          debugLog("tree", `tab ${tabId} cache path failed (fall through to read): ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`);
        }
      }
      const page = opts?.before ? await pages.before(sessionPath, opts.before) : await pages.tail(sessionPath);
      const entries = page.entries;
      // A successful, honestly-bounded read captures the cache; a degraded one (whole-file
      // fallback / unframeable region) must not — its entries can be a suffix of unknown
      // extent, and `window-too-large` pages also carry `cursor: null` which would
      // otherwise LIE about "nothing older exists" (the same reason the dialog refuses
      // to page behind them).
      if (!opts?.before) {
        if (page.degraded === undefined) {
          // Anchor freshness on the size the page engine STAT'd BEFORE reading (now
          // surfaced as `fileSize`): a slow remote read with a mid-read append must not
          // claim coverage of bytes it never fetched. Absent (mock sources) → don't cache.
          if (page.fileSize !== undefined) {
            treePageCache.put(TreePageCache.keyFor(target, sessionPath), { page: { entries, cursor: page.cursor, eof: page.eof }, shape: "projected", sizeBytes: page.fileSize });
          }
        } else {
          treePageCache.invalidate(TreePageCache.keyFor(target, sessionPath));
        }
      }
      // Only the NEWEST page knows where the session currently is.
      const leafId = opts?.before ? null : (entries[entries.length - 1]?.id ?? null);
      debugLog(
        "tree",
        `tab ${tabId} from-file ${which} entries=${entries.length} leaf=${leafId ?? "-"} cursor=${page.cursor?.byteOffset ?? "-"} eof=${page.eof}` +
          `${page.degraded ? ` degraded=${page.degraded}` : ""} ${Date.now() - startedAt}ms`,
      );
      // Flat entries (not a nested tree): a long linear session nests deeper
      // than Electron's contextBridge 1000-level limit when serialized as a
      // tree — the renderer rebuilds the tree from parentId (shared
      // buildTreeFromEntries).
      return { ok: true, entries, leafId, cursor: page.cursor, eof: page.eof, ...(page.degraded ? { degraded: page.degraded } : {}) };
    } catch (e) {
      console.error(`[tree] from-file ${which} failed for tab ${tabId}:`, e instanceof Error ? e.message : String(e));
      debugLog("tree", `tab ${tabId} from-file ${which} ERROR ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
  /** Transcript straight from the session file — keeps a multi-MB history
   *  transfer OFF the `pi --mode rpc` command loop (which is serial and behind a
   *  stdout-backpressure gate, so a big `get_messages` makes `prompt`/
   *  `get_state` queue and the agent looks stuck; measured 17–45s round trips).
   *
   *  Scope (R5): only targets whose RPC channel is expensive — remote/WSL.
   *  Local and SDK tabs keep `get_messages` (in-process / local pipe).
   *
   *  CONSISTENCY: pi's `get_state` reports `messageCount = session.messages.length`
   *  — the exact length of the list `get_messages` would return — so the file's
   *  resolution is CHECKED against it before being trusted. A mismatch means the
   *  file is behind pi's in-memory state (an unflushed branch navigation, a
   *  session switch) and the caller must use the RPC path rather than show stale
   *  history. That probe costs one small round trip instead of a multi-MB one;
   *  its response id is prefixed so the renderer ignores it (see
   *  `INTERNAL_RPC_ID_PREFIX`) — otherwise it would drive `state_ready` and loop.
   *
   *  The result is deliberately a discriminated "attempt" rather than a
   *  transcript: the renderer falls back to `get_messages` whenever this cannot
   *  produce one, so a pi format change degrades to "slow but correct" instead
   *  of blank chat (R4).
   *
   *  WINDOW FIRST (docs/adr/0012-transcript-tail-window.md): the chat renders the
   *  LAST `tail` messages, so the newest PAGE of the file is read instead of the
   *  whole file (measured: a 62 MB / 900-message remote session spent 50 s of SFTP
   *  time here, while its last 120 messages sit in the last ~2% of the bytes).
   *  A window cannot be checked against `messageCount` — that count is the WHOLE
   *  context — so the tip is proved differently: one bounded
   *  `get_entries {since: <newest entry in window>}`, which both detects a file
   *  that lags pi and repairs it (pi also answers its authoritative leaf id).
   *  When the window DOES cover the whole context (short session, or a compaction
   *  boundary inside it) the strict count check still runs, exactly as before. */
  /**
   * `tail`: open-without-parsing-twice. Opening a 684-message session used to
   * hand the renderer EVERY message across the bridge, and React then mounted
   * (or reconciled) all of it before the first paint. The renderer now asks for
   * the LAST `tail` messages only; the answer carries `total` so the caller can
   * stitch the tail onto what it already has (see chatStore.initMessages).
   * The contract stays "ok:false on anything unusable" — a tail that cannot be
   * verified is a full dump, never a partial transcript presented as truth.
   */
  let transcriptTipSeq = 0;
  ipcMain.handle(
    "session:transcript-from-file",
    async (_e, tabId: string, opts?: { tail?: number }) => {
    const tab = getTab(tabId);
    if (!tab) return { ok: false, reason: "tab gone" };
    if (!tab.remote && !tab.wsl) {
      // 本机聊天走 SDK worker（不是这条路），但它仍然能回答「这个会话上次用的哪个模型」——
      // 模型芯片改前要等 get_state（真机 2.16s 的「模型 ▾」），而答案就在文件尾巴里（一次
      // 64KB 本地读，~1ms）。按既有形状回来，调用方既拿到"这条路不通"，也拿到早期模型。
      const model = tab.sessionPath ? await readLocalSessionModel(tab.sessionPath) : null;
      return { ok: false as const, reason: "local tab", ...(model ? { model } : {}) };
    }
    const session = getRpcSession(tabId);
    if (!session) return { ok: false, reason: "no rpc session" };
    // 覆盖「读文件」与「pi 启动」：标签是**带着 sessionPath** 创建的时候（「恢复一条会话」
    // 这条常见路），路径在 `get_state` 回来之前就已知，而这两件事用的是**不同通道**
    // （文件走 SFTP/ssh，`get_state` 走 RPC），所以可以并行 —— 省掉的正是实测 3.7s 的启动。
    // 若 `get_state` 给出的是**另一条**会话文件（pi 自己导航了、或 tab.sessionPath 落后），
    // 这次并行读会被丢掉（下面的路径比较）；代价是一次白读，换常见路径少等一个启动时间。
    // 落盘落后由既有的 tip 探针（`get_entries {since}`）合并修复，与今天的时序无关。
    const target = targetFromTab(tab);
    const minMessages = requestedMinMessages(opts?.tail);
    // 「打开读多深」由 read-budget 决定（main/read-budget.ts，ADR 0012 补记）：深度按
    // 实测吞吐换算成字节，页引擎只收到一组数字。渲染层显式请求的条数仍当下限（ADR 0012
    // 的「请求为准」不许因预算而静默失效）。
    const plan = target ? planRead(target, { floorMessages: minMessages }) : null;
    if (plan && target) {
      debugLog(
        "transcript",
        `tab ${tabId} read-budget channel=${plan.channel} latency=${plan.latencyTargetMs}ms` +
          ` rate=${plan.bytesPerMs}B/ms density=${plan.bytesPerMessage}B/msg` +
          ` first=${plan.firstPageBytes} total=${plan.totalBytes}` +
          ` fresh=${describeReadBudget(target).fresh ? 1 : 0}`,
      );
    }
    const readOpts = {
      ...(minMessages !== undefined ? { minMessages } : {}),
      ...(plan ? { budget: plan.budget, totalBytes: plan.totalBytes } : {}),
    };
    const pages = target
      ? createSessionPages(targetFsByteSource(targetFsFor(target)), { codec: rawCodec, wholeFileUncapped: true })
      : null;
    const readTail = (path: string) =>
      transcriptTailFromSource(pages!, path, readOpts).then((win: TranscriptWindow | null) => {
        // 每次真实读都记账（早读与权威读各算一次样本；同一个 promise 被复用时不重记）。
        // 样本来自页引擎自己的 bytes/ms：那是「传输 + 解析」的实测，不是墙钟包围的估算。
        if (plan && target && win?.pages && win.pages.length > 0) {
          const bytes = win.pages.reduce((sum, p) => sum + p.bytes, 0);
          const ms = win.pages.reduce((sum, p) => sum + p.ms, 0);
          if (bytes > 0 && ms > 0) recordRead(target, { bytes, ms, messages: win.messages.length });
        }
        return win;
      });
    const earlyPath = pages ? (tab.sessionPath ?? null) : null;
    const earlyRead = earlyPath ? readTail(earlyPath) : null;
    if (earlyRead) void earlyRead.catch(() => undefined); // 孤儿 promise 不许变成未处理拒绝
    // 「文件先上屏」：文件窗口读完后**立即**发通知（`transcript_ready`），把**解析好
    // 的消息**直接推给渲染层 —— 渲染层零下载上屏。之前这里要先等 get_state（实测
    // 7–9.5s = pi 冷启动），文件早已读完却陪等 —— 远程打开会话的挂载被最慢的一条腿
    // 拖着。一致性校验不删，改成**后台**：get_state 回来后对账。校验只在「同一会话
    // 文件 + 窗口完整覆盖上下文」时按计数比（与 resolveTranscriptAttempt 的完整窗口
    // 分支同一条真值语义）；非完整窗口是常态（上下文比窗口长），修正由挂载请求自己
    // 的 tip 探针负责 —— 在这里按计数不等就重读，会把每次打开都变成一次 17–45s 的
    // get_messages 往返，正是这条优化要消掉的浪费。
    void (earlyRead ?? Promise.resolve(null))
      .then(async (win) => {
        if (!win || win.entries.length === 0) return;
        // 早读窗口直接捕获树页缓存：用户「打开会话后立刻点分支」时，树的第一读
        // 不必再抢在主路径（等 get_state）填缓存之前重传同一份字节。
        if (win.degraded === undefined && win.fileSize !== null && target) {
          treePageCache.put(TreePageCache.keyFor(target, earlyPath!), { page: { entries: win.entries, cursor: win.oldestCursor, eof: win.oldestCursor === null }, shape: "raw", sizeBytes: win.fileSize });
        }
        const payload = resolveTranscriptAttempt({ window: win, tip: null, expected: win.messages.length, tail: opts?.tail });
        if (!payload.ok) return; // 解析失败：挂载请求照旧走完整校验路径
        emitTabNotice(tabId, {
          type: "transcript_ready",
          total: win.messages.length,
          messages: payload.messages,
          // 「文件先上屏」顺带把模型也带上：芯片不必等 pi 启动完的 get_state（远端实测 4.58s）。
          model: sessionModelOf(win.entries),
        });
        // 读量进这一行（而不只是那条 OK 行），因为验收要的「读量 ≤ 预算」得能在**先上屏**
        // 这条路上看到 —— 它恰好是快路径，也恰好是「pi 还差一条」时不打 OK 行的那种情况。
        debugLog(
          "transcript",
          `tab ${tabId} transcript-ready notified total=${win.messages.length} tag=${win.lastId ?? "-"}` +
            `${win.pages ? ` pages=${win.pages.length} bytes=${win.pages.reduce((a, p) => a + p.bytes, 0)} ms=${win.pages.reduce((a, p) => a + p.ms, 0)}` : ""}` +
            `${win.stoppedBy ? ` stoppedBy=${win.stoppedBy} budget=${win.budgetBytes ?? "-"}` : ""}`,
        );
      })
      .catch(() => undefined);
    const state = await session.request<{ messageCount?: number; sessionFile?: string }>(
      { type: "get_state", id: `${INTERNAL_RPC_ID_PREFIX}get_state` },
      TRANSCRIPT_STATE_TIMEOUT_MS,
    );
    if (!state.success) return { ok: false, reason: "get_state failed" };
    const expected = state.data?.messageCount;
    if (typeof expected !== "number") return { ok: false, reason: "no message count" };
    const sessionPath = state.data?.sessionFile || tab.sessionPath || (await findRecentSessionFile(tab));
    if (!sessionPath) return { ok: false, reason: "no session file" };
    // 曾经这里还有一支「后台对账」：窗口完整而计数不同就发 `transcript_recheck` 让渲染层
    // 重读。它违背本决策自己的第 3 条（完整窗口不再重读，直接交给 RPC 兜底），代价是
    // 真机实测里那一次白读：1,280,400 字节 / 1175ms 拿回**同一份** 108 条
    // （`docs/diagnosis/2026-11-04-read-budget.md` §四）。完整的窗口只有两种结局，而两种
    // 都不需要这条通知：
    //   · tip 探针把缺的那条补上 → 下面的计数校验通过，正常返回；
    //   · 补不上 → 下面的 `ok:false` 让渲染层落回 `get_messages`（同一条 RPC 通道）。
    // 换句话说：**让主路径去说这句话，不要在它旁边再起一次读。**
    try {
      if (target && pages) {
        // The renderer's request is authoritative (see requestedMinMessages): its `tail`
        // is how many messages the chat holds/display, and reading past it buys nothing.
        // 路径一致时用并行读的结果（它已经在读了），否则按权威路径重读。
        const win = earlyRead && earlyPath === sessionPath ? await earlyRead : await readTail(sessionPath);
        // ONE bounded probe for the tip: entries pi has after our newest one (usually
        // none) + its authoritative leaf id. This is what a window read can still prove.
        // It runs even for a window that looks complete: `complete` is judged with the FILE's
        // newest entry as the leaf, so pi's leaf is what tells us the window is complete for
        // the branch the user is actually on (and a leaf we do not hold is refused).
        let tip: TranscriptTip | null = null;
        if (win?.lastId) {
          const res = await session.request<{ entries?: unknown[]; leafId?: string | null }>(
            { type: "get_entries", since: win.lastId, id: `${INTERNAL_RPC_ID_PREFIX}get_entries:${(transcriptTipSeq += 1)}` },
            TRANSCRIPT_TIP_TIMEOUT_MS,
          );
          if (res.success && Array.isArray(res.data?.entries)) {
            const entries: RawTranscriptEntry[] = [];
            for (const raw of res.data.entries) {
              const e = parseRawEntry(raw);
              if (e) entries.push(e);
            }
            tip = { entries, leafId: typeof res.data.leafId === "string" ? res.data.leafId : null };
          } else {
            debugLog("transcript", `tab ${tabId} tail window tip probe failed: ${String(res.error ?? "no entries")}`);
          }
        }
        const attempt = resolveTranscriptAttempt({ window: win, tip, expected, tail: opts?.tail });
        if (attempt.ok && win && win.degraded === undefined) {
          // The same bytes the branch dialog's page cache wants (same channel, same
          // append-only file): record the RAW window so the FIRST tree open on this
          // session re-transfers nothing. Projection happens at serve time
          // (pageForDialog) — raw entries never reach the renderer from here either.
          // `eof` is PAGE semantics (nothing older in the file), NOT the transcript's
          // `complete` (the whole CONTEXT is inside the window): a compaction-closed
          // window still has pre-compaction entries above its cursor, and the dialog's
          // 加载更早 must keep offering them — eof ⇔ cursor null, exactly what a
          // SessionPage would have said for the same bytes.
          // Verification may observe later RPC entries, but win.entries only covers
          // win.fileSize. A post-read stat would falsely cache those unseen appends.
          if (win.fileSize !== null) {
            treePageCache.put(TreePageCache.keyFor(target, sessionPath), { page: { entries: win.entries, cursor: win.oldestCursor, eof: win.oldestCursor === null }, shape: "raw", sizeBytes: win.fileSize });
          }
        }
        if (!attempt.ok && win?.complete && attempt.reason.startsWith("file behind pi state")) {
          // The window WAS the whole context, so re-reading the file cannot change the
          // resolve — the whole-file path would pay the full read (the 50s this change
          // exists to remove) and reach the same verdict. Hand it to the RPC fallback.
          debugLog("transcript", `tab ${tabId} tail window complete but pi disagrees: ${attempt.reason}`);
          return attempt;
        }
        if (attempt.ok) {
          debugLog(
            "transcript",
            `tab ${tabId} from-file tail OK messages=${attempt.messages.length} total=${attempt.total}` +
              ` window=${win?.entries.length ?? 0} complete=${win?.complete ?? false} tip=${tip ? tip.entries.length : "-"}${win?.degraded ? ` degraded=${win.degraded}` : ""}` +
              `${win?.stoppedBy ? ` stoppedBy=${win.stoppedBy} budget=${win.budgetBytes ?? "-"}` : ""}` +
              // 页级明细：这条路全部代价在「往回翻了几页」，没有它就无法判断「为什么翻这么多」。
              `${win?.pages ? ` pages=${win.pages.length} bytes=${win.pages.reduce((a, p) => a + p.bytes, 0)} ms=${win.pages.reduce((a, p) => a + p.ms, 0)} firstClose=${win.pages.findIndex((p) => p.closes)}` : ""}`,
          );
          return attempt;
        }
        debugLog("transcript", `tab ${tabId} tail window not usable: ${attempt.reason}`);
      }
      const content = await readSessionFileText(tab, sessionPath);
      const messages = await transcriptFromContent(content);
      if (!messages) return { ok: false, reason: "empty transcript" };
      if (messages.length !== expected) {
        return { ok: false, reason: `file behind pi state (${messages.length} != ${expected})` };
      }
      const tail = typeof opts?.tail === "number" && opts.tail > 0 ? Math.floor(opts.tail) : undefined;
      const sliced = tail !== undefined && messages.length > tail ? messages.slice(-tail) : messages;
      debugLog(
        "transcript",
        `tab ${tabId} from-file OK messages=${messages.length}${sliced.length !== messages.length ? ` tail=${sliced.length}` : ""}`,
      );
      return { ok: true, messages: sliced, total: messages.length };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      debugLog("transcript", `tab ${tabId} from-file FAILED ${reason}`);
      return { ok: false, reason };
    }
  }
  );

  ipcMain.handle("tab:rpc-switch-terminal", (_e, tabId: string) => {
    // Chat → terminal: local SDK-backed chat tabs respawn the pty TUI;
    // RPC-backed (remote/WSL) chat tabs switch to their pty pi too.
    const ok = getSdkTab(tabId) ? switchSdkToTerminal(tabId, agentDir()) : switchRpcToTerminal(tabId);
    if (ok) {
      // A different pi process now owns this tab (a real TUI in a pty) and we
      // cannot see its extension declarations — the surface we hold describes
      // the session we just killed.
      clearUiSurface(tabId, "switched to terminal view");
      emitTabs();
      emitActive();
    }
    return ok;
  });
  ipcMain.handle("tab:rpc-switch-chat", (_e, tabId: string) => {
    if (getSdkTab(tabId)) return false;
    const t = getTab(tabId);
    // Terminal → chat: local pty pi tabs switch to the in-process SDK
    // backend (fast, no extra process); WSL/remote tabs switch to
    // `pi --mode rpc` inside the distro/remote host (agent tools must run in
    // the same OS as the files). Backout: PIPI_SDK_BACKEND=0 sends local
    // tabs down the RPC path too.
    const ok =
      t && !t.remote && !t.wsl && sdkBackendEnabled()
        ? switchTerminalToSdk(tabId, agentDir())
        : switchTerminalToRpc(tabId);
    if (ok) {
      // Fresh session behind the same tab: start from an empty surface and let
      // the extensions declare themselves again (their session_start fires now).
      clearUiSurface(tabId, "switched to chat view");
      emitTabs();
      emitActive();
    }
    return ok;
  });

  // --- File changes (git diff over local/wsl/remote channels) ---
  ipcMain.handle("diff:list", (_e, tabId: string) => listFileChanges(tabId));
  ipcMain.handle("diff:get", (_e, tabId: string, path: string) => getFileDiff(tabId, path));
  ipcMain.handle("diff:history", (_e, tabId: string, path: string, events: unknown) =>
    getFileHistory(tabId, path, (events ?? []) as FileVersionEvent[]),
  );
  ipcMain.handle("diff:compare", (_e, a: string, b: string, path: string) => ({ diff: diffTextOf(a, b, path) }));
  ipcMain.handle("diff:write", (_e, tabId: string, path: string, content: string) => rollbackFileContent(tabId, path, content));
  ipcMain.handle("diff:commits", (_e, tabId: string, path: string) => listGitCommits(tabId, path));
  ipcMain.handle("diff:at", (_e, tabId: string, path: string, rev?: string) => getFileAt(tabId, path, rev));

  // --- 目标机 pi 对齐 + app 自身更新（本机不再追最新：ADR 0009）---
  ipcMain.handle("update:check-target", (_e, tabId: string) => {
    const tab = getTab(tabId);
    // ADR 0001 的那条规矩：不再就地问「这个 tab 是哪类目标」——`targetFromTab`
    // 是唯一的桥，Target 是唯一的真值。本机标签在这条 IPC 上不可达（渲染层
    // 只在 isRemote 时调它），update-check 会给一个诚实的答复。
    return checkRemotePiUpdate(tab ? targetFromTab(tab) : undefined);
  });
  ipcMain.handle("update:run-target", async (_e, tabId: string) => {
    const tab = getTab(tabId);
    const target = tab ? targetFromTab(tab) : undefined;
    const result = await runRemotePiUpdate(target);
    // The in-place npm install replaces the bundle under every tab already
    // running on that target; those processes will die on their next lazy
    // chunk import. Reseat them now, while the user is looking at the align
    // result — see shared/stale-pi.ts for the mechanism.
    if (result.ok && target) {
      const remote = target.kind === "sftp" || target.kind === "ssh" ? target.remote : undefined;
      const restarted = restartRpcSessionsForTarget(
        target.kind === "wsl" ? { wsl: { distro: target.distro } } : remote ? { remote } : {},
      );
      if (restarted > 0) {
        const label =
          target.kind === "wsl" ? `wsl:${target.distro}` : remote ? `${remote.user}@${remote.host}` : "?";
        console.log(`[update] restarted ${restarted} rpc tab(s) after aligning ${label}`);
      }
    }
    return result;
  });
  // 目标机扩展包同步（ADR 0019）：与「对齐版本」同一条 target 桥，动作是把
  // 目标机的包对齐到**本机已装版本**（不查 registry、不追新）。
  ipcMain.handle("packages:sync-target", (_e, tabId: string) => {
    const tab = getTab(tabId);
    return syncRemotePackages(tab ? targetFromTab(tab) : undefined);
  });
  ipcMain.handle("app-update:check", (_e, force?: boolean) => checkAppUpdate(force));
  ipcMain.handle("app-update:download", (_e, url: string) => openAppUpdateDownload(url));
  // App-bundled extensions that were actually re-shipped at startup (content
  // changed). Pull-once: the renderer fetches this exactly once on mount, so
  // dev HMR or window recreation does not re-notify.
  ipcMain.handle("update:extensions-synced", () => {
    const files = pendingExtensionSync;
    pendingExtensionSync = [];
    return { files };
  });

  // --- WSL distro list ---
  ipcMain.handle("wsl:list-distros", async () => {
    const distros = await listWslDistros();
    // Warm the home-dir cache in the background. WSL click paths now AWAIT this
    // cache (resolveWslPath → getWslHomeAsync) instead of calling spawnSync, so a
    // cold miss costs an await rather than freezing the whole main process; this
    // warm-up just makes the common case instant. Listing distros always
    // precedes those clicks (sidebar + remote dialog).
    for (const d of distros.slice(0, 4)) void getWslHomeAsync(d.name);
    return distros;
  });

  // --- Project list ---
  ipcMain.handle("project:list", () => listProjects());
  ipcMain.handle("project:add-local", (_e, cwd: string) => addLocalProject(cwd));
  ipcMain.handle("project:add-remote", (_e, remote: { host: string; user: string; port?: number; path: string; password?: string; agentDir?: string }) => addRemoteProject(remote));
  ipcMain.handle("project:add-wsl", (_e, distro: string, path: string) => addWslProject(distro, path));
  ipcMain.handle("project:delete", (_e, id: string) => deleteProject(id));
  // --- Employees（ADR 0033：一等实体；派发后续接入，本段只管实体本身）---
  ipcMain.handle("employee:list", () => listEmployees());
  ipcMain.handle("employee:add", (_e, input) => addEmployee(input));
  ipcMain.handle("employee:update", (_e, id: string, patch) => updateEmployee(id, patch));
  ipcMain.handle("employee:delete", (_e, id: string) => deleteEmployee(id));
  // 员工会话历史：本地/WSL 走 SessionIndex 的员工 agentDir 变体（target 自带根，
  // 增量解析与缓存全复用）；远程走既有 SFTP 管道（缓存键含 agentDir，员工会话
  // 与宿主同一台机的会话天然分开）。cwd = 辖区。不轮询（展开时刷新）。
  ipcMain.handle("employee:sessions", async (_e, id: string): Promise<SessionListItem[]> => {    const record = getEmployee(id);
    if (!record) return [];
    const cwd = record.territory.kind === "remote" ? record.territory.path : record.territory.cwd;
    try {
      if (record.territory.kind === "local") {
        return (await sessionIndex.refresh(localAgentDirTarget(employeeAgentDir(id)), cwd)) as unknown as SessionListItem[];
      }
      if (record.territory.kind === "wsl") {
        return (await sessionIndex.refresh(wslAgentDirTarget(record.territory.distro, employeeAgentDirOverride(record).replace(/\\/g, "/")), cwd)) as unknown as SessionEntry[];
      }
      const remote: RemoteOpts = {
        host: record.territory.host,
        user: record.territory.user,
        port: record.territory.port,
        path: record.territory.path,
        agentDir: employeeAgentDirOverride(record),
      };
      const password = findSavedPassword({ host: record.territory.host, user: record.territory.user, port: record.territory.port, agentDir: record.territory.agentDir });
      if (password) remote.password = password;
      const result = await remoteListSessionsSoft(remote, cwd);
      if (!result.ok) return [];
      return mergeRemoteSessionEntries(result.sessions, undefined) as unknown as SessionListItem[];
    } catch (e) {
      console.warn(`[employee] sessions(${record.name}):`, e instanceof Error ? e.message : e);
      return [];
    }
  });

  // 员工报告时间线：列 reports/ 目录（本机直接 fs；远程员工经 exec ls）。
  // 回执（verdict）从 feedback.md 反查——报告名是键，最近一次结论生效。
  ipcMain.handle("employee:reports", async (_e, id: string) => {
    const record = getEmployee(id);
    if (!record) return [];
    try {
      return await listEmployeeReports(record);
    } catch (e) {
      console.warn(`[employee] reports(${record.name}):`, e instanceof Error ? e.message : e);
      return [];
    }
  });

  // 回执：用户输入，app 代写进员工 agentDir 的 feedback.md（与「员工自写自管」
  // 不冲突——这条文件的主人是用户）。追加式，一行一票：时间 + 结论 + 报告名。
  ipcMain.handle("employee:feedback", async (_e, id: string, reportName: string, verdict: string) => {
    const record = getEmployee(id);
    if (!record) return { ok: false, error: "员工不存在" };
    const safe = reportName.replace(/[^A-Za-z0-9._\- ]/g, "").slice(0, 120);
    if (!safe) return { ok: false, error: "报告名不合法" };
    if (verdict !== "useful" && verdict !== "false-positive" && verdict !== "handled") return { ok: false, error: "回执类型不合法" };
    const line = `${new Date().toISOString()}	${verdict}	${safe}`;
    try {
      await appendEmployeeFeedback(record, line);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  ipcMain.handle("model:list", () => listModels());
  ipcMain.handle("model:add", async (_e, input: { name: string; baseUrl: string; apiKey?: string; model: string; provider?: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }) => {
    const specIds = [input.model, ...(input.availableModels ?? [])].map((s) => s.trim()).filter(Boolean);
    const overrides = await lookupModelSpecs(specIds);
    const saved = addModel(input);
    syncModelToPi(saved, overrides);
    return saved;
  });
  ipcMain.handle("model:update", async (_e, id: string, input: { name: string; baseUrl: string; apiKey?: string; model: string; provider?: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }) => {
    const specIds = [input.model, ...(input.availableModels ?? [])].map((s) => s.trim()).filter(Boolean);
    const overrides = await lookupModelSpecs(specIds);
    const saved = updateModel(id, input);
    syncModelToPi(saved, overrides);
    return saved;
  });
  ipcMain.handle("model:lookup-specs", async (_e, ids: string[]) => lookupModelSpecs(Array.isArray(ids) ? ids : []));
  ipcMain.handle("model:delete", (_e, id: string) => deleteModel(id));
  ipcMain.handle("model:check-sync", (_e, input: { provider: string; model: string }) => checkPiModelSync(input.provider, input.model));
  // --- Remote model configuration (SFTP write + SSH exec) ---
  function remoteModelsFilePath(remote: RemoteOpts, homeDir: string): string {
    return posixPath.join(remoteAgentDir(remote, homeDir), "models.json");
  }

  function remoteAuthFilePath(remote: RemoteOpts, homeDir: string): string {
    return posixPath.join(remoteAgentDir(remote, homeDir), "auth.json");
  }

  async function readRemoteJson(client: SftpClient, path: string): Promise<Record<string, unknown> | null> {
    try {
      const buf = (await client.get(path)) as Buffer;
      const parsed = JSON.parse(buf.toString("utf8")) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  async function writeRemoteJson(client: SftpClient, path: string, obj: unknown): Promise<void> {
    const dir = posixPath.dirname(path);
    try {
      await client.mkdir(dir, true);
    } catch {
      /* dir may already exist */
    }
    await client.put(Buffer.from(JSON.stringify(obj, null, 2), "utf8"), path);
  }

  // 旧实现是一份手写 ssh2 客户端（connect/exec/计时器/流拼装，~47 行）。传输层
  // 与 `runSsh2Command` 完全同源（conn.exec 把文本交给登录 shell，命令字节一致），
  // 所以只剩两件事要手工保留：旧代码在这里 auth/连接/exec 失败会 **reject（抛出）**
  // 而 `model:discover-remote` 靠抛出让一次都没跑成的探测大声失败（exit code 路径
  // 走 attempts 记录，不受影响）；以及超时的旧文案。计时口径的尾巴变化：旧代码是
  // 一个共享计时器盖住连接+执行（45s 封顶），现在连接（15s）与命令各自计时。
  //
  // 2026-11-28 认证对齐（架构评审候选 C 后半，49 真机可验）：密码在手 → 与旧
  // 实现全等（单把密码 + keyboard-interactive）；无密码 profile → `remoteAuthOptions`
  // 的逐把密钥候选（与 remote:probe / SFTP lease 同一份材料——probe 绿而命令红的
  // 分裂到此收敛）。认证阶段失败换下一把，连接/执行阶段失败立即抛（与旧行为同形）。
  async function sshExec(remote: RemoteOpts, command: string, timeoutMs = 30000): Promise<{ stdout: string; stderr: string; code: number | null }> {
    const auth = await remoteAuthOptions(remote);
    const run = await runSsh2CommandWithAuth({
      remote,
      command,
      timeoutMs,
      connectTimeoutMs: 15_000,
      ...(remote.password
        ? {}
        : { keyAuthAttempts: auth.keyAuthAttempts as Ssh2AuthMaterial[] }),
    });
    if (run.code === null) {
      // 传输层失败（认证拒绝 / 不可达 / 超时）：旧客户端在这种时候 reject，exit code
      // 永远不会出现 —— 映射回同一个形状，超时保留旧文案。
      throw new Error(run.error === "timeout" ? "SSH 执行超时" : (run.error ?? "SSH 执行失败"));
    }
    return { stdout: run.stdout, stderr: run.stderr, code: run.code };
  }

  ipcMain.handle("model:list-remote", async (_e, remote: RemoteOpts) => {
    try {
      return await withSftp(remote, async (client, homeDir) => {
        const obj = await readRemoteJson(client, remoteModelsFilePath(remote, homeDir));
        const providers = (obj && typeof obj.providers === "object" && !Array.isArray(obj.providers) ? obj.providers : {}) as Record<string, { baseUrl?: string; apiKey?: string; api?: string; authHeader?: boolean; headers?: Record<string, string>; oauth?: string; compat?: Record<string, unknown>; models?: Array<Record<string, unknown> & { id?: string }> }>;
        return Object.entries(providers).map(([provider, cfg]) => ({
          id: `remote-${provider}`,
          name: provider,
          baseUrl: cfg?.baseUrl ?? "",
          model: cfg?.models?.[0]?.id ?? "",
          provider,
          apiKey: typeof cfg?.apiKey === "string" && cfg.apiKey.length > 0 && cfg.apiKey !== "placeholder" ? cfg.apiKey : undefined,
          providerConfig: {
            api: (cfg?.api as PiApi | undefined) ?? "openai-completions",
            headers: cfg?.headers,
            authHeader: cfg?.authHeader,
            oauth: cfg?.oauth,
            compat: cfg?.compat,
          },
          availableModels: (cfg?.models ?? []).map((m) => m?.id).filter((x): x is string => typeof x === "string"),
          modelSpecs: Object.fromEntries(
            (cfg?.models ?? [])
              .filter((m): m is Record<string, unknown> & { id?: string } => typeof m?.id === "string" && m.id.length > 0)
              .map((m) => { const { id: _id, ...rest } = m; return [m.id as string, rest as ModelEditorSpec]; }),
          ),
          createdAt: 0,
          updatedAt: 0,
        }));
      });
    } catch (error) {
      throw new Error(`读取远程模型配置失败: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  ipcMain.handle("model:add-remote", async (_e, input: { remote: RemoteOpts; baseUrl: string; apiKey?: string; model: string; provider: string; availableModels?: string[]; providerConfig?: ProviderEditorConfig; modelSpecs?: Record<string, ModelEditorSpec> }) => {
    const providerId = input.provider.trim();
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, "");
    if (!providerId) throw new Error("Provider 必填");
    if (!baseUrl) throw new Error("Base URL 必填");
    const modelIds = Array.from(new Set([input.model.trim(), ...(input.availableModels ?? [])].map((s) => s.trim()).filter(Boolean)));
    if (modelIds.length === 0) throw new Error("模型 ID 必填");
    const specIds = [input.model, ...(input.availableModels ?? [])].map((s) => s.trim()).filter(Boolean);
    const overrides = await lookupModelSpecs(specIds);
    return await withSftp(input.remote, async (client, homeDir) => {
      const modelsPath = remoteModelsFilePath(input.remote, homeDir);
      const obj = (await readRemoteJson(client, modelsPath)) ?? {};
      const providers = (obj && typeof obj.providers === "object" && !Array.isArray(obj.providers) ? obj.providers : {}) as Record<string, unknown>;
      obj.providers = providers;
      // Preserve existing per-model fields on the remote side so an edit
      // never downgrades configured contextWindow/maxTokens; spec table
      // fills gaps for new/unknown models only.
      const prevProvider = (providers[providerId] ?? {}) as { models?: Array<Record<string, unknown> & { id?: string }> };
      const prevModels = Array.isArray(prevProvider.models) ? prevProvider.models : [];
      const models = modelIds.map((id) => {
        const prev = prevModels.find((m) => m?.id === id);
        const spec = specForModel(id);
        const manual = input.modelSpecs?.[id];
        return {
          ...prev,
          id,
          name: manual?.name ?? (prev?.name as string | undefined) ?? id,
          reasoning: manual?.reasoning ?? (prev?.reasoning as boolean | undefined) ?? /gpt-5|o1|o3|o4|deepseek-r|deepseek-v4|claude|gemini-2\.5/i.test(id),
          ...(manual?.thinkingLevelMap
            ? { thinkingLevelMap: manual.thinkingLevelMap }
            : prev?.thinkingLevelMap
            ? { thinkingLevelMap: prev.thinkingLevelMap }
            : /deepseek-v4-(flash|pro)/i.test(id)
            ? { thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: "high", max: "max" } }
            : {}),
          input: manual?.input ?? (prev?.input as Array<"text" | "image"> | undefined) ?? ["text"],
          contextWindow: manual?.contextWindow ?? (prev?.contextWindow as number | undefined) ?? overrides[id]?.contextWindow ?? spec.contextWindow,
          maxTokens: manual?.maxTokens ?? (prev?.maxTokens as number | undefined) ?? overrides[id]?.maxTokens ?? spec.maxTokens,
          cost: manual?.cost ?? (prev?.cost as Record<string, number> | undefined) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      });
      const prevProviderCfg = (providers[providerId] ?? {}) as Record<string, unknown>;
      providers[providerId] = {
        ...prevProviderCfg,
        baseUrl,
        api: input.providerConfig?.api ?? (prevProviderCfg.api as string | undefined) ?? "openai-completions",
        apiKey: input.apiKey?.trim() || "placeholder",
        authHeader: input.providerConfig?.authHeader ?? (prevProviderCfg.authHeader as boolean | undefined) ?? true,
        ...(input.providerConfig?.headers ? { headers: input.providerConfig.headers } : {}),
        ...(input.providerConfig?.oauth ? { oauth: input.providerConfig.oauth } : {}),
        ...(input.providerConfig?.compat ? { compat: input.providerConfig.compat } : {}),
        models,
      };
      await writeRemoteJson(client, modelsPath, obj);
      const trimmedKey = input.apiKey?.trim();
      if (trimmedKey && trimmedKey !== "placeholder") {
        const authPath = remoteAuthFilePath(input.remote, homeDir);
        const auth = (await readRemoteJson(client, authPath)) ?? {};
        (auth as Record<string, unknown>)[providerId] = { type: "api_key", key: trimmedKey };
        await writeRemoteJson(client, authPath, auth);
      }
      return { ok: true, provider: providerId };
    });
  });

  ipcMain.handle("model:delete-remote", async (_e, input: { remote: RemoteOpts; provider: string }) => {
    const providerId = input.provider.trim();
    if (!providerId) return false;
    return await withSftp(input.remote, async (client, homeDir) => {
      const modelsPath = remoteModelsFilePath(input.remote, homeDir);
      const obj = await readRemoteJson(client, modelsPath);
      if (obj && typeof obj.providers === "object" && !Array.isArray(obj.providers) && (obj.providers as Record<string, unknown>)[providerId] !== undefined) {
        const providers = obj.providers as Record<string, unknown>;
        delete providers[providerId];
        await writeRemoteJson(client, modelsPath, obj);
      }
      const authPath = remoteAuthFilePath(input.remote, homeDir);
      const auth = await readRemoteJson(client, authPath);
      if (auth && (auth as Record<string, unknown>)[providerId] !== undefined) {
        const authObj = auth as Record<string, unknown>;
        delete authObj[providerId];
        await writeRemoteJson(client, authPath, auth);
      }
      return true;
    });
  });

  // 「自动检索模型」两侧共用 model-discover.ts 的候选地址与解析：base 少了 /v1
  // 时 <base>/models 会拿到站点首页（200 + HTML），真列表在 /v1/models；
  // 探测还必须显式带 UA，否则 Cloudflare 按 UA 直接 1010/403。
  ipcMain.handle("model:discover-remote", async (_e, input: { remote: RemoteOpts; baseUrl: string; apiKey?: string }) => {
    const candidates = modelListCandidates(input.baseUrl);
    if (candidates.length === 0) throw new Error("Base URL 必填");
    const key = (input.apiKey ?? "").trim();
    const attempts: ModelProbeAttempt[] = [];
    // curl 先上（远端基本都有）；远端整个没有 curl（exit 127）时剩下的地址交给 python。
    let curlMissing = false;
    let sawHttpStatus = false;
    for (const url of candidates) {
      const probe = await sshExec(input.remote, buildCurlProbe(url, key), 45000);
      if (probe.code === 127) {
        curlMissing = true;
        break;
      }
      const { body, status } = splitCurlProbeOutput(probe.stdout);
      const models = probe.code === 0 ? parseModelList(body) : [];
      if (models.length > 0) return models;
      if (status !== null) sawHttpStatus = true;
      attempts.push({
        url,
        via: "curl",
        outcome: probe.code === 0 ? httpProbeOutcome(status, body) : httpProbeOutcome(status, body, probe.stderr),
      });
    }
    // 只要拿到过 HTTP 状态，就说明网络与 UA 都通 —— python 带同样的头只会得到同一个
    // 答案，不再白跑一轮；只有「连 curl 都没有 / 全部没连上」才值得换条路再试。
    if (curlMissing || !sawHttpStatus) {
      for (const url of candidates) {
        let probe = await sshExec(input.remote, buildPythonProbe(url, key, "python3"), 45000);
        if (probe.code === 127) probe = await sshExec(input.remote, buildPythonProbe(url, key, "python"), 45000);
        const models = probe.code === 0 ? parseModelList(probe.stdout) : [];
        if (models.length > 0) return models;
        attempts.push({
          url,
          via: "python",
          outcome: probe.stderr.trim() ? squeezeText(probe.stderr.trim()) : `exit ${probe.code}`,
        });
      }
    }
    throw new Error(`远程检索失败: ${describeProbeAttempts(attempts)}`);
  });

  ipcMain.handle("model:discover", async (_e, input: { baseUrl: string; apiKey?: string }) => {
    const candidates = modelListCandidates(input.baseUrl);
    if (candidates.length === 0) throw new Error("Base URL 必填");
    const key = (input.apiKey ?? "").trim();
    const attempts: ModelProbeAttempt[] = [];
    for (const target of candidates) {
      let status: number | null = null;
      let body = "";
      try {
        const res = await fetch(target, { headers: modelListHeaders(key) });
        status = res.status;
        body = await res.text().catch(() => "");
      } catch (error) {
        attempts.push({ url: target, via: "fetch", outcome: `没连上：${squeezeText(error instanceof Error ? error.message : String(error))}` });
        continue;
      }
      const models = status >= 200 && status < 300 ? parseModelList(body) : [];
      if (models.length > 0) return models;
      attempts.push({ url: target, via: "fetch", outcome: httpProbeOutcome(status, body) });
    }
    throw new Error(`模型检索失败: ${describeProbeAttempts(attempts)}`);
  });
  ipcMain.handle("remote:list-history", () => listRemoteHistory());
  ipcMain.handle("remote:delete-history", (_e, target: { host: string; user: string; port: number; agentDir?: string }) => deleteRemoteHistory(target));

  // --- Model transplant: copy local pi models/auth to WSL or remote ---
  function readLocalPiConfigs(): { modelsPath: string; authPath: string } {
    const localPiDir = join(require("node:os").homedir(), ".pi", "agent");
    return {
      modelsPath: join(localPiDir, "models.json"),
      authPath: join(localPiDir, "auth.json"),
    };
  }

  ipcMain.handle("model:transplant-to-wsl", async (_e, distro: string) => {
    try {
      const home = await getWslHomeAsync(distro);
      const winHome = wslToWinPath(distro, home);
      const piDir = join(winHome, ".pi", "agent");
      const { modelsPath, authPath } = readLocalPiConfigs();
      if (!existsSync(modelsPath) && !existsSync(authPath)) {
        return { ok: false, error: "本地没有 ~/.pi/agent/models.json 或 auth.json", copied: [] };
      }
      mkdirSync(piDir, { recursive: true });
      const copied: string[] = [];
      if (existsSync(modelsPath)) {
        writeFileSync(join(piDir, "models.json"), readFileSync(modelsPath));
        copied.push("models.json");
      }
      if (existsSync(authPath)) {
        writeFileSync(join(piDir, "auth.json"), readFileSync(authPath));
        copied.push("auth.json");
      }
      return { ok: true, copied };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), copied: [] };
    }
  });

  ipcMain.handle("model:transplant-to-remote", async (_e, remote: RemoteOpts) => {
    try {
      const { modelsPath, authPath } = readLocalPiConfigs();
      if (!existsSync(modelsPath) && !existsSync(authPath)) {
        return { ok: false, error: "本地没有 ~/.pi/agent/models.json 或 auth.json", copied: [] };
      }
      return await withSftp(remote, async (client, homeDir) => {
        const piDir = remoteAgentDir(remote, homeDir);
        const copied: string[] = [];
        try { await client.mkdir(piDir, true); } catch { /* ok */ }
        if (existsSync(modelsPath)) {
          await client.put(readFileSync(modelsPath), posixPath.join(piDir, "models.json"));
          copied.push("models.json");
        }
        if (existsSync(authPath)) {
          await client.put(readFileSync(authPath), posixPath.join(piDir, "auth.json"));
          copied.push("auth.json");
        }
        return { ok: true, copied };
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), copied: [] };
    }
  });

  // --- Session list (left sidebar, pure fs) ---
  ipcMain.handle("session:list", async (_e, cwd?: string) => {
    const t = getActiveTab();
    // Only take the WSL branch for Linux-style paths (explicit cwd or the
    // tab's own WSL path). A caller passing a local Windows path (e.g. local
    // project sessions) must NOT be routed into \\wsl$ translation.
    if (t?.wsl && (cwd === undefined || cwd.startsWith("/") || cwd.startsWith("~"))) {
      const linuxCwd = cwd ?? t.wsl.path ?? "~";
      // Same seam as local: cached when fresh, async incremental refresh
      // otherwise (\\wsl$ UNC reads are plain fs under the hood).
      const cached = sessionIndex.cached(wslTarget(t.wsl.distro), linuxCwd);
      if (cached) return cached;
      return sessionIndex.refresh(wslTarget(t.wsl.distro), linuxCwd);
    }
    const dir = cwd ?? t?.cwd ?? process.cwd();
    sessionIndex.setAgentDir(agentDir());
    // Serve from the SessionIndex cache when fresh; otherwise parse async
    // (cooperative, snapshot-incremental) so the click path never blocks the
    // main-process event loop.
    const cached = sessionIndex.cached(localTarget(), dir);
    if (cached) return cached;
    return sessionIndex.refresh(localTarget(), dir);
  });
  ipcMain.handle("session:list-projects", () => listLocalProjects(agentDir()));
  ipcMain.handle("session:set-remote-hydration-paused", (_e, ref: string | TargetRef, remoteCwd: string, paused: boolean) => {
    const t = resolveTarget(toTargetRef(ref), false);
    if (!t?.remote) return false;
    setRemoteSessionHydrationPaused(remoteSessionCacheKey(t.remote, remoteCwd), paused);
    return true;
  });
  ipcMain.handle("session:prioritize-remote", (_e, ref: string | TargetRef, remoteCwd: string, priority = 2) => {
    const t = resolveTarget(toTargetRef(ref), false);
    if (!t?.remote) return false;
    const key = remoteSessionCacheKey(t.remote, remoteCwd);
    // Focusing is exclusive: see focusRemoteSessionHydration.
    focusRemoteSessionHydration(key);
    markRemoteSessionPriority(key, priority);
    debugLog("remote", `hydrate focus ${remoteCwd} (${remoteSessionCache.size} cache entr${remoteSessionCache.size === 1 ? "y" : "ies"}, others paused)`);
    void scheduleRemoteHydrationWork();
    return true;
  });
  ipcMain.handle("session:list-remote", async (_e, ref: string | TargetRef, remoteCwd?: string) => {
    const t = resolveTarget(toTargetRef(ref), false);
    if (!t?.remote && !t?.wsl) return { sessions: [], error: "远程目标不存在或已断开" };
    const targetDir = remoteCwd ?? t.remoteBrowsePath ?? t.remote?.path ?? t.wsl?.path ?? "~";
    // Instrumentation for "是不是在加载所有项目": every listing names its project,
    // so pipi-debug.log shows exactly which ones are being fetched.
    const listStartedAt = Date.now();
    debugLog("remote", `list-remote ${t.wsl ? `wsl:${t.wsl.distro}` : t.remote?.host} ${targetDir}`);
    if (t?.wsl) {
      // WSL sessions are plain files under \\wsl$\<distro>\… — same
      // SessionIndex seam as local (shared snapshot cache + incremental
      // parse); no SFTP/lease involved.
      const cached = sessionIndex.cached(wslTarget(t.wsl.distro), targetDir);
      if (cached) return { sessions: cached, diagnostics: undefined };
      try {
        const sessions = await sessionIndex.refresh(wslTarget(t.wsl.distro), targetDir);
        return { sessions, diagnostics: undefined };
      } catch (e) {
        return { sessions: [], error: e instanceof Error ? e.message : String(e) };
      }
    }
    const remote = t.remote as RemoteOpts;
    const cacheKey = remoteSessionCacheKey(remote, targetDir);
    // Capture the entry BEFORE getCachedRemoteSessions (which deletes it on
    // expiry) so hydrated fields survive a re-list instead of resetting the
    // sidebar to "0 条" while re-hydration runs.
    const previous = remoteSessionCache.get(cacheKey);
    const cached = getCachedRemoteSessions(cacheKey);
    if (cached) {
      markRemoteSessionPriority(cacheKey, 2);
      if (!cached.hydrating) {
        void scheduleRemoteHydrationWork();
      }
      // Soft diagnostics: a missing session dir is routine and must not tear
      // down the shared SFTP lease (that would kill in-flight file ops).
      const diagnostics = await remoteSessionDiagnosticsSoft(remote, targetDir);
      return { sessions: cached.sessions, diagnostics };
    }
    const initial = await remoteListSessionsSoft(remote, targetDir);
    if (!initial.ok) {
      return { sessions: [], error: initial.error };
    }
    const merged = mergeRemoteSessionEntries(initial.sessions, previous);
    // 盘上的标签：`size` 没变就等于「这个文件的内容不会变」（append-only），
    // 命中就跳过水合 —— 重启后第二次打开同一个项目因此是 0 次读。
    const sessions = applyCachedLabels(merged, labelsFor(cacheKey)) as SessionEntry[];
    // 按当前列表裁剪（删掉的会话不留假名字）。裁剪不改就返回同一个对象。
    const pruned = pruneLabels(labelsFor(cacheKey), sessions.map((row) => row.path));
    if (hydrationLabelCache && pruned && pruned !== hydrationLabelCache.dirs[cacheKey]) {
      hydrationLabelCache.dirs[cacheKey] = pruned;
      scheduleHydrationCacheSave();
    }
    // 水合进度**不需要**在这里搬：`needsHydration` 只看行自己的数据，
    // `mergeRemoteSessionEntries` 又已按 path 把已水合的字段搬了过来 ——
    // 所以「新建/删除一个会话」不会再把其余行的进度冲掉（改前是水位线归零）。
    setCachedRemoteSessions(cacheKey, sessions, { priority: 2 });
    void scheduleRemoteHydrationWork();
    return { sessions, diagnostics: initial.diagnostics };
  });
  ipcMain.handle("session:delete", async (_e, payload: TargetRef & { path: string }) => {
    // 本地文件优先：路径在本机存在就直接本地删除，
    // 避免批量删除受“当前活动标签页是远程”影响而误走 SFTP。
    if (existsSync(payload.path)) {
      try {
        unlinkSync(payload.path);
        sessionIndex.dropFile(payload.path);
        return { ok: true };
      } catch (err) {
        // 例如 Windows 上文件正被 pi 进程占用时抛出 EPERM/EBUSY
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    const t = resolveTarget(payload);
    if (t?.wsl && !existsSync(payload.path)) {
      // WSL session paths are UNC (\\wsl$\<distro>\…) — use them as-is. The
      // Linux-path translation below only covers legacy/edge callers.
      const isUnc = /^\\\\wsl\$\\/i.test(payload.path);
      const winPath = isUnc ? payload.path : wslToWinPath(t.wsl.distro, await resolveWslPath(t.wsl.distro, payload.path));
      try {
        if (existsSync(winPath)) {
          unlinkSync(winPath);
          // Same "deleted sessions must not resurrect" rule as local, but only
          // for that one row — the rest of the distro's list stays warm.
          sessionIndex.dropFile(winPath);
          return { ok: true };
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    if (t?.remote) {
      try {
        await withSftp(t.remote, async (client) => {
          await client.delete(payload.path);
        });
        // 只剔这一行：整份失效会让**所有**会话重新水合（见 dropRemoteSession）。
        dropRemoteSession(t.remote, payload.path);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    return { ok: false, error: "文件不存在（可能已被删除）" };
  });

  ipcMain.handle("session:rename", async (_e, path: string, name: string, ref?: TargetRef) => {
    const clean = sanitizeSessionName(name);
    if (!clean) return { ok: false, error: "名称不能为空" };
    const fail = (err: unknown) => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) });
    // Local file first, same rule as session:delete: a path that exists on this
    // machine is renamed here even when the active tab is remote.
    if (existsSync(path)) {
      try {
        await appendSessionNameOnDisk(path, clean);
        debugLog("session", `rename local ${path}`);
        return { ok: true };
      } catch (err) {
        return fail(err);
      }
    }
    const t = resolveTarget(ref);
    if (t?.wsl) {
      // WSL session paths are UNC (`\\\\wsl$\\<distro>\\…`); the Linux-path
      // translation below only covers legacy/edge callers — mirrors delete.
      const isUnc = /^\\\\wsl\$\\/i.test(path);
      try {
        const winPath = isUnc ? path : wslToWinPath(t.wsl.distro, await resolveWslPath(t.wsl.distro, path));
        await appendSessionNameOnDisk(winPath, clean);
        debugLog("session", `rename wsl ${winPath}`);
        return { ok: true };
      } catch (err) {
        return fail(err);
      }
    }
    if (t?.remote) {
      try {
        await withSftp(t.remote, async (client) => {
          const info = await client.stat(path);
          const size = typeof info?.size === "number" ? info.size : 0;
          const resolved = await resolveRenameAnchor({
            name: clean,
            readTail: async (maxBytes) => {
              const start = Math.max(0, size - maxBytes);
              const raw = await client.get(path, undefined, { readStreamOptions: { start, end: Math.max(0, size - 1) } } as unknown as Parameters<typeof client.get>[2]);
              const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw ?? "");
              return { text, whole: start === 0 };
            },
          });
          if ("error" in resolved) throw new Error(resolved.error);
          await client.append(Buffer.from(resolved.payload, "utf8"), path);
        });
        // The sidebar's hydrated name comes from the remote cache, which would
        // otherwise carry the OLD name over the next metadata-only re-list.
        patchRemoteSessionName(t.remote, path, clean);
        debugLog("session", `rename remote ${t.remote.host} ${path}`);
        return { ok: true };
      } catch (err) {
        return fail(err);
      }
    }
    return { ok: false, error: "文件不存在（可能已被删除）" };
  });

  // --- Project directory picker (opens a new tab in the chosen dir) ---
  ipcMain.handle("dialog:select-dir", async () => {
    const win = BrowserWindow.getFocusedWindow() ?? mainWindow;
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ["openDirectory"],
      title: "选择项目目录",
    });
    return result.canceled ? null : result.filePaths[0];
  });

  // --- Auto-follow: pi's file operations → right panel ---
  onFilePath(({ path, kind, seed }) => {
    // A session activation must not move the workbench-level preview to that
    // session's last touched file. Live activity is attributed to its tab so
    // events that race a later activation can also be discarded in renderer.
    if (seed) return;
    const active = getActiveTab();
    if (!active || active.remote || active.wsl) return;
    mainWindow?.webContents.send("file:autofollow", { path, kind, tabId: active.id });
  });
  onStatus((status) => {
    mainWindow?.webContents.send("file:autofollow-status", status);
  });

  // --- App settings (auto-follow preferences) ---
  ipcMain.handle("settings:get", () => getSettings());
  ipcMain.handle("settings:set", (_e, patch: Partial<AppSettings>) => {
    const next = updateSettings(patch);
    // A changed 「子代理模型」 must reach pi's own settings before the next
    // subagent runs (the pin lives there now — see pi-settings.ts). Cheap and
    // idempotent: no write when the pin is unchanged.
    if (patch.subagents !== undefined) ensureSubagentModel(getSubagentModelSetting());
    // Same for the tool-surface switch: it lands in pi-subagents' config.json,
    // so the next session pi starts must already have it.
    if (patch.subagentTools !== undefined) {
      ensureSubagentToolSurface(getSubagentToolsSetting().trimToolSurface);
    }
    return next;
  });

  // --- 联网搜索（ADR 0018）：读取状态 / 应用预设，只碰本机 web-search.json ---
  // Key 值永不回传渲染层（只报字段名）；远程跟随交给连接时的同步
  // （search-config-sync.ts），这里的写入只对本机生效。
  ipcMain.handle("websearch:get", (): WebSearchStatus => getWebSearchStatus());
  ipcMain.handle("websearch:applyPreset", (_e, input: { key: string; apiKey?: string }): WebSearchStatus => {
    return applySearchPreset(input.key, input.apiKey);
  });

  /**
   * 手动把本机的联网搜索配置推到目标（「联网与委派」页的按钮）。
   *
   * 连接目标时已经自动过境一次（ADR 0018）；这个入口只解决「已经连着、刚改了
   * 渠道或 Key」的那一拍。合并规则与自动同步**完全同源**（受管键覆盖、其余键
   * 保留、XDG 分支按交互式 shell 的探测结果），所以手动推不会冲掉目标机的自定义键。
   * 不做 digest 记账：下一次连接会照常比对，多一次幂等往返是无害的。
   */
  ipcMain.handle(
    "websearch:push-target",
    async (
      _e,
      input: { kind: "wsl"; distro: string } | { kind: "remote"; remote: RemoteOpts },
    ): Promise<{ ok: boolean; error?: string; file?: string; changed?: boolean }> => {
      const bytes = localSearchConfigBytes();
      if (bytes === null) {
        return { ok: false, error: "本机还没有 web-search.json（先在上面选一个渠道）" };
      }
      try {
        if (input.kind === "wsl") {
          const home = await getWslHomeAsync(input.distro);
          // XDG 与连接时同一条探测：发行版自己的交互式 shell 说什么，就写哪一份。
          let xdg: string | undefined;
          try {
            const probe = await runWslCommand({
              distro: input.distro,
              wslBin: findWslBin(),
              command: "sh -s",
              stdin: `${xdgResolveCommand()}
`,
              timeoutMs: 30_000,
            });
            xdg = probe.ok ? parseXdg(probe.stdout) : undefined;
          } catch {
            xdg = undefined;
          }
          const result = syncSearchConfigWsl(wslToWinPath(input.distro, home), bytes, xdg);
          return result.ok ? { ok: true, file: result.file, changed: result.changed } : { ok: false, error: result.error };
        }
        const remote = input.remote;
        return await withSftp(remote, async (client, homeDir) => {
          let xdg: string | undefined;
          try {
            const probe = await runSsh2Command({
              remote,
              command: "sh -s",
              stdin: `${xdgResolveCommand()}
`,
              timeoutMs: 20_000,
            });
            xdg = probe.ok ? parseXdg(probe.stdout) : undefined;
          } catch {
            xdg = undefined;
          }
          const result = await syncSearchConfigViaSftp(client, homeDir, remote.agentDir, bytes, xdg);
          return result.ok ? { ok: true, file: result.file, changed: result.changed } : { ok: false, error: result.error };
        });
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  /**
   * 能力体检（Capability report）：该 target 的 agent 目录里有什么。
   *
   * 三份文件走同一条 target-fs 缝（本机 / WSL UNC / SFTP 三个 adapter），
   * 所以这里没有第三种「怎么读远端」的写法。远端只借一个 SFTP 租约把 home
   * 解析成绝对路径（`remoteAgentDir` 需要 home），随后交给 targetFsFor。
   * 连接失败也返回一张报表：原因写进「运行时」那一行，面板不会空着。
   */
  ipcMain.handle("capabilities:inspect", async (_e, ref?: TargetRef): Promise<CapabilityReport> => {
    const t = resolveTarget(ref);
    try {
      if (t?.wsl) {
        const home = await getWslHomeAsync(t.wsl.distro);
        const root = posixPath.join(home, ".pi", "agent");
        return await inspectCapabilities({
          target: { kind: "wsl", label: `${t.wsl.distro} · ${root}` },
          fs: targetFsFor(wslFsTarget(t.wsl.distro, root)),
        });
      }
      if (t?.remote) {
        const remote = t.remote;
        const root = await withSftp(remote, async (_client, homeDir) => remoteAgentDir(remote, homeDir));
        return await inspectCapabilities({
          target: { kind: "remote", label: `${remote.user}@${remote.host} · ${root}` },
          fs: targetFsFor(sftpTarget(remote, root)),
        });
      }
      const root = agentDir();
      return await inspectCapabilities({
        target: { kind: "local", label: root },
        fs: targetFsFor(localFsTarget(root)),
      });
    } catch (error) {
      const kind = t?.wsl ? "wsl" : t?.remote ? "remote" : "local";
      const label = t?.wsl?.distro
        ?? (t?.remote ? `${t.remote.user}@${t.remote.host}` : agentDir());
      return buildCapabilityReport({
        target: { kind, label },
        inventory: null,
        inventoryProblem: `读取能力清单失败：${error instanceof Error ? error.message : String(error)}`,
        models: null,
        search: null,
      });
    }
  });

  // --- Remote file operations (SFTP) ---
  /**
   * Hard bound for ONE SFTP operation.
   *
   * 60s is ~3× the worst measured single-operation latency and deliberately
   * loose: it exists to bound an INFINITE hang (a wedged established connection
   * — main only limits the connect, `readyTimeout`), not to enforce snappiness.
   * The earlier, user-visible "still waiting" state belongs to the renderer's
   * task layer (10s stall → cancel/retry), which does not have to know that the
   * connection is wedged. A false timeout on a merely slow link would be worse
   * than waiting, so do not tighten this without measurements.
   */
  const SFTP_OP_DEADLINE_MS = 60_000;

  async function withSftp<T>(remote: RemoteOpts, fn: (client: SftpClient, homeDir: string) => Promise<T>): Promise<T> {
    const lease = await getSftpLease(remote);
    lease.refCount += 1;
    lease.lastUsedAt = Date.now();
    if (lease.idleTimer) {
      clearTimeout(lease.idleTimer);
      lease.idleTimer = null;
    }
    try {
      return await withOpGuard(
        `sftp:${remote.host}`,
        {
          deadlineMs: SFTP_OP_DEADLINE_MS,
          target: { host: remote.host, path: remote.path },
          timeoutTitle: "远程文件操作超时",
          failureTitle: "远程文件操作失败",
          onTimeout: async (info) => {
            // `ssh2-sftp-client` has no per-operation cancellation: closing the
            // connection IS the cancellation (it rejects every in-flight request
            // and reclaims the socket). Without it the refCount incremented above
            // stays elevated forever — `scheduleSftpLeaseCleanup` refuses while
            // refCount > 0 — so the dead lease would stay in the pool and every
            // later call would burn its own deadline.
            // NOT recorded in `sftpFailures`: a slow link is not a broken server,
            // and the breaker's 20s blackout would turn a slow read into a
            // server-wide outage. A genuinely dead server trips the breaker on
            // the next CONNECT instead.
            debugLogWarn("remote", `sftp op timeout after ${info.elapsedMs}ms on ${remote.host} — destroying lease`);
            await destroySftpLease(lease);
            emitRemoteStatus(remote, "failed", { error: `${info.name} 超时（${Math.round(info.elapsedMs / 1000)}s）` });
          },
        },
        () => fn(lease.client, lease.homeDir),
      );
    } catch (error) {
      // A timed-out op already destroyed the lease; destroying twice is a no-op.
      await destroySftpLease(lease);
      throw error;
    } finally {
      lease.refCount = Math.max(0, lease.refCount - 1);
      lease.lastUsedAt = Date.now();
      if (sftpLeases.get(lease.key) === lease) scheduleSftpLeaseCleanup(lease);
    }
  }

  /** Renderer-supplied connection target: a real tab id, or an explicit
   *  connection profile when no tab exists (a "virtual target"). Remote/WSL
   *  file + session operations used to require a live connection tab; a
   *  profile is enough — SFTP already pools by stableRemoteKey, so no ssh
   *  session is implied by a profile. */
  type TargetRef = {
    tabId?: string;
    remote?: { host: string; user: string; port?: number; path?: string; password?: string; agentDir?: string };
    wsl?: { distro: string; path?: string };
  };

  /** Materialize an explicit profile as a VIRTUAL TabInfo so every remote/WSL
   *  branch below keeps reading the same fields (remote / wsl /
   *  remoteBrowsePath / cwd) whether or not a tab exists. A real tab always
   *  wins: it owns the live browse-path state. `fallbackToActive` mirrors the
   *  historical `tabId ? getTab(tabId) : getActiveTab()` contract — a stale
   *  tabId must NOT silently fall back to the active tab. */
  function resolveTarget(ref: TargetRef | undefined, fallbackToActive = true): TabInfo | undefined {
    if (ref?.tabId) return getTab(ref.tabId);
    const remote = ref?.remote;
    const wsl = ref?.wsl;
    if (!remote && !wsl) return fallbackToActive ? (getActiveTab() ?? undefined) : undefined;
    const remoteProfile = remote ? { ...remote } : undefined;
    if (remoteProfile) rememberRemoteProfile(remoteProfile);
    return {
      id: `target:${remoteProfile ? buildRemoteKey(remoteProfile) : `wsl:${wsl!.distro}`}`,
      kind: "agent",
      cwd: "",
      title: "",
      cols: 80,
      rows: 24,
      remote: remoteProfile,
      wsl: wsl ? { distro: wsl.distro, path: wsl.path || "~" } : undefined,
      remoteBrowsePath: remoteProfile ? remoteProfile.path || "~" : undefined,
      remoteKey: remoteProfile ? buildRemoteKey(remoteProfile) : undefined,
      createdAt: 0,
    };
  }

  /** `session:*`-family ref: legacy tabId string, or a TargetRef object. */
  function toTargetRef(ref: string | TargetRef | undefined): TargetRef | undefined {
    return typeof ref === "string" ? { tabId: ref } : ref;
  }

  /** The TargetFs deps: the three production channels bound to this process's
   *  connections. Assembled here (not in target-fs-channels.ts) because
   *  `withSftp` below is closure state — the module must not know how a lease
   *  is pooled. */
  const targetFsDeps: TargetFsDeps = {
    local: localBinding(),
    wsl: (distro) => wslBinding(distro, () => getWslHomeAsync(distro)),
    sftp: (remote) => sftpBinding(remote, withSftp),
    ssh: (remote) => sshBinding(remote, (r, absPath) => sshCatRemoteFile(r, absPath)),
    cache: fileTreeIndex,
    // One rule for every channel: `all` by default (the directory picker and
    // the mention index must be able to enter node_modules); tree call sites
    // pass `filter: "tree"` explicitly.
    filter: "all",
  };
  const targetFsFor = createTargetFsFactory(targetFsDeps);

  /** Renderer ref → the TargetFs that owns this file operation.
   *
   *  `rootPath` is an explicit LOCAL preview root and stays authoritative —
   *  never routed through an active remote/WSL tab, because previews browse the
   *  local filesystem period. Otherwise the target tab (or explicit profile)
   *  decides the root, and on a local target a `dirPath` IS the root (the
   *  pre-seam reading of that field) while on a remote/WSL one it is a browse
   *  path — hence the returned `dir` callers list. */
  function resolveFileTarget(
    ref: (TargetRef & { dirPath?: string; rootPath?: string; mention?: boolean }) | undefined,
    fallbackToActive = true,
  ): { fs: TargetFs; target: Target; dir: string } | undefined {
    if (ref?.rootPath) {
      const target = localFsTarget(ref.rootPath);
      return { fs: targetFsFor(target), target, dir: ref.dirPath ?? "." };
    }
    const t = resolveTarget(ref, fallbackToActive);
    if (t?.wsl) {
      const target = wslFsTarget(t.wsl.distro, t.wsl.path || "~");
      return { fs: targetFsFor(target), target, dir: ref?.dirPath ?? t.wsl.path ?? "~" };
    }
    if (t?.remote) {
      // A remote tab has TWO roots and the payload says which one:
      //  - `mention` (an `@file` reference) addresses the PROJECT dir, which is
      //    what the mention index walked and what `..` containment must use;
      //  - a tree click addresses the BROWSE dir, whose absolute rows are not
      //    contained by the project dir once the user navigated away.
      const root = ref?.mention
        ? t.remote.path || "~"
        : t.remoteBrowsePath ?? t.remote.path ?? "~";
      const target = sftpTarget(t.remote, root);
      // `dir` follows the same choice as `root`: a `mention` caller addresses
      // the project dir, and the two must not disagree (a listing of `dir` has
      // to be a listing of `root`).
      const dir = ref?.mention
        ? root
        : ref?.dirPath ?? t.remoteBrowsePath ?? t.remote.path ?? "~";
      return { fs: targetFsFor(target), target, dir };
    }
    const root = ref?.dirPath ?? t?.cwd;
    if (!root) return undefined;
    const target = localFsTarget(root);
    return { fs: targetFsFor(target), target, dir: "." };
  }

  function resolveRemotePath(inputPath: string | undefined, homeDir: string): string {
    const raw = (inputPath || "~").trim();
    if (raw === "~") return homeDir;
    if (raw.startsWith("~/")) return posixPath.join(homeDir, raw.slice(2));
    if (raw.startsWith("/")) return posixPath.normalize(raw);
    return posixPath.normalize(posixPath.join(homeDir, raw));
  }

  async function hydrateRemoteSessionsInBackground(
    remoteKey: string,
    remote: RemoteOpts,
    remoteCwd: string,
    cacheKey: string,
    currentSessions: SessionEntry[],
  ): Promise<void> {
    const cacheEntry = remoteSessionCache.get(cacheKey);
    if (!cacheEntry || cacheEntry.hydrating || cacheEntry.hydrationPaused) return;
    // 只挑「这一行还没有内容」的行（`needsHydration`），而不是"从第 N 行往下读"：
    // 集合增删（新建/删除会话）再也不会把其余行的进度冲掉。
    // 每批大小：首选路径是**一次 exec 的单遍扫描**（成本与批大小无关，输出有 4MB 截断），
    // 所以一批把整个目录带走；批与批之间是渲染层的一次列表刷新（~150ms），不是链路等待。
    // SFTP 兜底（扫描不可用 / 个别 B 行）回到小批 —— 那才是一条链路分摊的形状。
    const batch = nextHydrationBatch(currentSessions, {
      headLimit: REMOTE_SESSION_HEAD_HYDRATE_LIMIT,
      batchSize: REMOTE_SESSION_HYDRATE_BATCH_SIZE,
      attempted: cacheEntry.attempted,
    });
    if (batch.length === 0) return;
    cacheEntry.hydrating = true;
    activeRemoteHydrations += 1;
    // 日志搬到这里（调度器里那行会在空跑时也打）：每一批说清是哪个项目、哪些行。
    debugLog(
      "remote",
      `hydrate batch ${remoteCwd} ${hydratedCountOf(currentSessions) + batch.length}/${currentSessions.length} prio=${cacheEntry.priority}`,
    );
    try {
      const hydrated = await hydrateRemoteSessionRows(remote, remoteCwd, batch);
      const latest = remoteSessionCache.get(cacheKey);
      if (!latest) return;
      // 按 path 合并回**最新**列表：读完期间可能有一条新列表落地（标题探针、
      // 渲染层 listRemote），改前那种「集合不同就整份放弃」会让刚读到的一批作废。
      const byPath = new Map(hydrated.map((row) => [row.path, row]));
      const merged = latest.sessions.map((row) => byPath.get(row.path) ?? row);
      // 这一批的结论落盘：下次冷启同一个 `size` 就命中，不再读。
      rememberHydrationLabels(cacheKey, hydrated);
      setCachedRemoteSessions(cacheKey, merged, {
        hydrating: false,
        hydrationPaused: latest.hydrationPaused,
        priority: latest.priority,
        lastRequestedAt: latest.lastRequestedAt,
        attempted: latest.attempted,
      });
      // Emit the READABLE profile key (pty.buildRemoteKey), not the internal
      // sha1 cache key: the renderer keys its remote session caches by the
      // same readable identity it builds from the sidebar's project rows.
      emitRemoteSessionsUpdated({
        remoteKey: buildRemoteKey(remote),
        remoteCwd,
        sessions: merged,
        hydratedCount: hydratedCountOf(merged),
        totalCount: merged.length,
      });
    } catch (error) {
      // 失败可能只是这一批（一个坏文件不该拖住整个项目）：把它记进 `attempted`，
      // 调度就会跳过它继续别批次；集合过期后重试。认证/权限这种**整体性**失败仍然
      // 会让每一批都失败 —— 那就靠 `attempted` 把整份列表逐批吃掉，不会热循环。
      console.error(`[remote] session hydration failed (${cacheKey}):`, error instanceof Error ? error.message : String(error));
      const latest = remoteSessionCache.get(cacheKey);
      if (latest) {
        latest.hydrating = false;
        for (const row of batch) latest.attempted.add(row.path);
        latest.hydratedCount = hydratedCountOf(latest.sessions);
      }
    } finally {
      activeRemoteHydrations = Math.max(0, activeRemoteHydrations - 1);
      const latest = remoteSessionCache.get(cacheKey);
      if (latest) latest.hydrating = false;
      void scheduleRemoteHydrationWork();
    }
  }

  /** 会话文件最后 64KB（本机/WSL 都是普通 fs）——「这个会话上次用的哪个模型」就读这里。
   *
   *  改前模型芯片只认 `get_state`：远端要等 pi 启动（实测首屏「模型 ▾」4.58s），本机要等
   *  SDK worker（2.16s）。而 `model_change` 条目就写在文件里（append-only，最后一条赢）。
   *  一次 64KB 的本地读 ~1ms；读不到就返回 null，界面继续等 `state_ready`（不猜）。
   */
  async function readLocalSessionModel(path: string): Promise<SessionModelInfo | null> {
    try {
      const st = await stat(path);
      const start = Math.max(0, st.size - REMOTE_SESSION_TAIL_READ_BYTES);
      const fh = await open(path, "r");
      try {
        const buf = Buffer.allocUnsafe(st.size - start);
        const { bytesRead } = await fh.read(buf, 0, buf.length, start);
        return sessionModelFromTailText(buf.subarray(0, bytesRead).toString("utf8"));
      } finally {
        await fh.close();
      }
    } catch {
      return null;
    }
  }

  async function scheduleRemoteHydrationWork(): Promise<void> {
    if (activeRemoteHydrations >= REMOTE_SESSION_MAX_CONCURRENT_HYDRATIONS) return;
    const candidates = [...remoteSessionCache.entries()]
      .filter(
        ([, entry]) =>
          !entry.hydrationPaused &&
          !entry.hydrating &&
          // 判据是「还有**没有内容**的行」（排除失败过的），不是「水位还没走完」——
          // 否则一个永远读不出来的坏文件会让这一项永远排在队里，每轮空跑一次。
          nextHydrationBatch(entry.sessions, {
            headLimit: REMOTE_SESSION_HEAD_HYDRATE_LIMIT,
            batchSize: REMOTE_SESSION_HYDRATE_BATCH_SIZE,
            attempted: entry.attempted,
          }).length > 0,
      )
      .sort((a, b) => {
        const aNeedsHead = hydratedCountOf(a[1].sessions) < Math.min(REMOTE_SESSION_HEAD_HYDRATE_LIMIT, a[1].sessions.length) ? 1 : 0;
        const bNeedsHead = hydratedCountOf(b[1].sessions) < Math.min(REMOTE_SESSION_HEAD_HYDRATE_LIMIT, b[1].sessions.length) ? 1 : 0;
        if (aNeedsHead !== bNeedsHead) return bNeedsHead - aNeedsHead;
        if (a[1].priority !== b[1].priority) return b[1].priority - a[1].priority;
        return b[1].lastRequestedAt - a[1].lastRequestedAt;
      });
    for (const [cacheKey, entry] of candidates) {
      if (activeRemoteHydrations >= REMOTE_SESSION_MAX_CONCURRENT_HYDRATIONS) break;
      const [remoteKey, remoteCwd] = cacheKey.split("::sessions::");
      // Profile-first: a server with no open tab (virtual target) has no entry
      // in the tab registry, but hydration must still run for it.
      const remote = remoteProfiles.get(remoteKey)
        ?? listTabs().find((item) => item.remote && stableRemoteKey(item.remote) === remoteKey)?.remote;
      if (!remote || !remoteCwd) continue;
      void hydrateRemoteSessionsInBackground(remoteKey, remote, remoteCwd, cacheKey, entry.sessions);
    }
  }

  type RemoteSessionListResult =
    | { ok: true; sessions: SessionEntry[]; diagnostics: { resolvedCwd: string; sessionDir: string; fileCount: number } }
    | { ok: false; error: string };

  /** List + parse one remote session dir (metadata-only; eager limit 0). */
  async function listRemoteSessionDir(client: SftpClient, homeDir: string, remoteCwd: string, agentDirOverride?: string): Promise<{ sessions: SessionEntry[]; diagnostics: { resolvedCwd: string; sessionDir: string; fileCount: number } }> {
    const resolvedCwd = resolveRemotePath(remoteCwd, homeDir);
    const sessionDir = posixPath.join(remoteAgentDir({ agentDir: agentDirOverride } as RemoteOpts, homeDir), "sessions", encodeCwd(resolvedCwd));
    // A missing session dir is ROUTINE (pi creates it lazily on the first
    // session), so it must read as "no sessions yet" — the same semantics the
    // local SessionIndex gives (`if (!existsSync(dir)) return []`). Without
    // this the sidebar showed "远程会话加载失败：list: No such file" for a
    // project that simply has no sessions. Other SFTP failures (auth,
    // permission, dead channel) still throw and are reported honestly.
    let items: Awaited<ReturnType<typeof client.list>>;
    try {
      items = await client.list(sessionDir);
    } catch (error) {
      if (!isSftpMissingPathError(error)) throw error;
      debugLog("sessions", `remote session dir missing (treated as empty): ${sessionDir}`);
      return { sessions: [], diagnostics: { resolvedCwd, sessionDir, fileCount: 0 } };
    }
    const files = items
      .filter((item: { name: string; type: string }) => item.type !== "d" && item.name.endsWith(".jsonl"))
      .sort((a: { modifyTime?: number }, b: { modifyTime?: number }) => (b.modifyTime ?? 0) - (a.modifyTime ?? 0));

    const eager = files.slice(0, REMOTE_SESSION_EAGER_PARSE_LIMIT);
    const deferred = files.slice(REMOTE_SESSION_EAGER_PARSE_LIMIT);

    const eagerParsed = await Promise.all(eager.map(async (item: { name: string; modifyTime?: number; size?: number }) => {
      const full = posixPath.join(sessionDir, item.name);
      try {
        // Eager limit is 0 today, so this branch is dormant; if re-enabled,
        // parse cooperatively (never block the event loop on the click path).
        const raw = await client.get(full);
        const text = (Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))).subarray(0, REMOTE_SESSION_READ_BYTE_LIMIT).toString("utf8");
        const parsed = await parseSessionTextAsync(text, full, {
          mtime: item.modifyTime ?? 0,
          size: item.size ?? Buffer.byteLength(text, "utf8"),
        });
        return parsed ?? fallbackRemoteSessionEntry(full, item);
      } catch {
        return fallbackRemoteSessionEntry(full, item);
      }
    }));

    const deferredParsed = deferred.map((item: { name: string; modifyTime?: number; size?: number }) => {
      const full = posixPath.join(sessionDir, item.name);
      return fallbackRemoteSessionEntry(full, item);
    });

    return {
      sessions: [...eagerParsed, ...deferredParsed].sort((a, b) => b.mtime - a.mtime),
      diagnostics: {
        resolvedCwd,
        sessionDir,
        fileCount: files.length,
      },
    };
  }

  /**
   * Non-destructive variant for the background title poll: errors (e.g. a
   * missing session dir, which is routine) are caught INSIDE the callback so
   * withSftp never tears down the shared lease — teardown would kill any
   * in-flight file-tree/read operation on the same connection.
   */
  async function remoteListSessionsSoft(remote: RemoteOpts, remoteCwd: string): Promise<RemoteSessionListResult> {
    try {
      return await withSftp(remote, async (client, homeDir) => {
        try {
          const result = await listRemoteSessionDir(client, homeDir, remoteCwd, remote.agentDir);
          return { ok: true as const, sessions: result.sessions, diagnostics: result.diagnostics };
        } catch (error) {
          return { ok: false as const, error: error instanceof Error ? error.message : String(error) };
        }
      });
    } catch (error) {
      // Connection-level failure — withSftp already cleaned up the lease.
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async function remoteSessionDiagnosticsSoft(remote: RemoteOpts, remoteCwd: string): Promise<{ resolvedCwd: string; sessionDir: string; fileCount: number } | undefined> {
    try {
      return await withSftp(remote, async (client, homeDir) => {
        try {
          const resolvedCwd = resolveRemotePath(remoteCwd, homeDir);
          const sessionDir = posixPath.join(remoteAgentDir(remote, homeDir), "sessions", encodeCwd(resolvedCwd));
          const items = await client.list(sessionDir);
          const fileCount = items.filter((item: { name: string; type: string }) => item.type !== "d" && item.name.endsWith(".jsonl")).length;
          return { resolvedCwd, sessionDir, fileCount };
        } catch {
          return undefined;
        }
      });
    } catch {
      return undefined;
    }
  }

  /**
   * The CURRENT name of every listed session, read ON THE SERVER over the SFTP
   * connection we already hold (one exec channel, one command per batch).
   *
   * Why not the file window: a rename is an appended `session_info`, and pi
   * keeps appending messages after it — in the reported case the entry sat
   * 3.7 MB before EOF, so no bounded window of the file can see it. Reading
   * backwards that far over SFTP costs megabytes per file (~1.1 MB/s on the
   * reference link), while the server's own grep reads local disk
   * (45 sessions / 357 MB ≈ 0.8 s warm) and sends back a few hundred bytes.
   *
   * `null` means the server refused exec (an sftp-only sshd is a real setup):
   * the caller then keeps its previous head+tail window. It must NEVER be read
   * as "no session has a name" — see `session-name-lookup.ts`.
   */
  async function lookupSessionNamesOnServer(
    client: SftpClient,
    sessionDir: string,
    entries: SessionEntry[],
  ): Promise<Map<string, SessionNameInfo> | null> {
    const connection = connectionOf(client);
    if (!connection) return null;
    const fileNames = [...new Set(entries.map((entry) => posixPath.basename(entry.path)).filter(Boolean))];
    if (fileNames.length === 0) return new Map();
    const result = await execOnConnection(connection, sessionNameLookupCommand(sessionDir, fileNames));
    if (!result.ok) {
      debugLog("sessions", `remote name lookup unavailable (${sessionDir}): ${result.error}`);
      return null;
    }
    return parseSessionNameLookup(result.stdout);
  }

  /**
   * 水合**指定的一批行**（调用方给出的是「这一行还没有内容」的那些，集合怎么增删都不影响）。
   * 返回的是这一批水合后的行，调用方按 path 合并回最新列表。
   *
   * 首选路径：**一次 exec，服务器本地单遍扫描**（`remote-session-scan.ts`）—— 侧栏要的
   * ~100 字节由持有文件的机器自己算，整批一个往返、只回 JSON 行原文（实测整个目录 46 KB），
   * 由本机同一台解析状态机（`SessionParse`）解析。改前是每批 8 个文件：1 次 grep 名字 +
   * 8 次 128 KiB 头下载（69 个会话 = 9 批 / 3.0–3.7s）。
   *
   * 兜底路径（逐文件 SFTP 头 128 KiB [+ 尾 64 KiB]）：扫描不可用（sshd 拒绝 exec / 目录
   * 硬失败）、某个文件没出现在扫描输出里（列表与扫描之间被删了）、或它标了 B（首条消息
   * 行超过回传上限）。「读不到 ≠ 不存在」：兜底失败就保留原行，绝不写成空会话。
   */
  async function hydrateRemoteSessionRows(
    remote: RemoteOpts,
    remoteCwd: string,
    batch: SessionEntry[],
  ): Promise<SessionEntry[]> {
    if (batch.length === 0) return batch;
    return withSftp(remote, async (client, homeDir) => {
      const sessionDir = posixPath.join(remoteAgentDir(remote, homeDir), "sessions", encodeCwd(resolveRemotePath(remoteCwd, homeDir)));
      const batchByBase = new Map(batch.map((entry) => [posixPath.basename(entry.path || ""), entry]));
      const scan = await scanSessionRows(client, sessionDir, [...batchByBase.values()]);
      const hydratedRange = await Promise.all(
        batch.map(async (entry) => {
          const base = posixPath.basename(entry.path || "");
          const rec = scan?.get(base);
          // 扫描命中且能整行给出 → 直接用（name/firstMessage/sessionId 与整份解析同判据）。
          if (rec) {
            const entryOut = entryFromScan(entry.path, rec, { mtime: entry.mtime, size: entry.size || 0 });
            if (entryOut) return entryOut;
          }
          // 兜底：SFTP 头 128 KiB [+ 尾 64 KiB]。名字优先来自服务器（当它回答过）。
          try {
            const path = entry.path || posixPath.join(sessionDir, base);
            const headOpts = { readStreamOptions: { start: 0, end: REMOTE_SESSION_READ_BYTE_LIMIT - 1 } } as unknown as Parameters<typeof client.get>[2];
            const headRaw = await client.get(path, undefined, headOpts);
            const head = Buffer.isBuffer(headRaw) ? headRaw : Buffer.from(String(headRaw));
            let text = head.toString("utf8");
            const names = scan ? null : await lookupSessionNamesOnServer(client, sessionDir, [entry]);
            const served = names?.get(base);
            const needFallback = names === null || (served !== undefined && "unreadable" in served);
            if (needFallback && (entry.size || 0) > REMOTE_SESSION_READ_BYTE_LIMIT) {
              try {
                const tailOpts = { readStreamOptions: { start: Math.max(0, entry.size - REMOTE_SESSION_TAIL_READ_BYTES), end: entry.size - 1 } } as unknown as Parameters<typeof client.get>[2];
                const tailRaw = await client.get(path, undefined, tailOpts);
                const tail = Buffer.isBuffer(tailRaw) ? tailRaw : Buffer.from(String(tailRaw));
                text = `${text}
${tail.toString("utf8")}`;
              } catch {
                /* tail read failed — head-only parse still yields the name-less fields */
              }
            }
            const parsed = await parseSessionTextAsync(text, entry.path, {
              mtime: entry.mtime,
              size: entry.size || Buffer.byteLength(text, "utf8"),
            });
            if (!parsed) return entry;
            const named = served && !("unreadable" in served) ? served : null;
            const name = named ? named.name : parsed.name;
            return { ...parsed, name };
          } catch {
            return entry;
          }
        }),
      );
      return hydratedRange;
    });
  }

  /** 一次 exec 的单遍扫描；不可用（exec 被拒 / 硬失败）返回 null，调用方逐文件兜底。 */
  async function scanSessionRows(
    client: SftpClient,
    sessionDir: string,
    batch: SessionEntry[],
  ): Promise<Map<string, ScanRecord> | null> {
    const connection = connectionOf(client);
    if (!connection) return null;
    const fileNames = [...new Set(batch.map((entry) => posixPath.basename(entry.path || "")).filter(Boolean))];
    if (fileNames.length === 0) return new Map();
    const t0 = Date.now();
    const result = await execOnConnection(connection, sessionScanCommand(sessionDir, fileNames));
    if (!result.ok) {
      debugLog("sessions", `remote session scan unavailable (${sessionDir}): ${result.error}`);
      return null;
    }
    const parsed = parseSessionScan(result.stdout);
    debugLog("sessions", `remote session scan ${sessionDir}: files=${parsed.size} bytes=${result.stdout.length} ms=${Date.now() - t0}`);
    return parsed;
  }

  function fallbackRemoteSessionEntry(
    fullPath: string,
    item: { name: string; modifyTime?: number; size?: number },
  ): SessionEntry {
    const base = item.name.replace(/\.jsonl$/i, "");
    const sessionId = base.match(/_([0-9a-f-]+)$/i)?.[1] ?? base;
    return {
      path: fullPath,
      sessionId,
      mtime: item.modifyTime ?? 0,
      size: item.size ?? 0,
      messageCount: 0,
      firstMessage: "",
      name: null,
    };
  }

  // Provision the app-controlled theme file into pi's config BEFORE the window
  // opens so the very first local tab already renders with the app's palette
  // (pi hot-reloads the file on later mode flips).
  try {
    const written = ensureLocalThemeFiles();
    const settingsChanged = ensureLocalSettingsTheme();
    console.log(
      `[theme] local themes ${written.length ? `written: ${written.join(", ")}` : "up-to-date"}` +
        ` | settings theme ${settingsChanged ? "updated" : "up-to-date"}`
    );
  } catch (error) {
    console.error("[theme] local provisioning failed:", error);
  }

  createWindow();
  installAppTray();

  // Warm the pi/node detection caches in the background (spawnSync calls like
  // `pi --version` block the main process ~1s each). Done once at startup so
  // the FIRST session click doesn't pay for detection; the window paints
  // first and the warm-up runs 250ms later.
  setTimeout(() => localPi.warm(), 250);

  // Open the initial tab: continue the most recent session for the cwd.
  emitTabs();
  emitActive();

  // While the user works in a remote pi tab, pi writes its session file on
  // the server. Light poll of the active remote project's session dir so new
  // sessions get linked to their tab (title + sidebar highlight) and renamed
  // sessions update tab titles — the remote counterpart of the local
  // fs.watch title sync in pty.ts. SSH uses a metadata-only SFTP listing;
  // WSL reads the same dirs directly via \\\\wsl$ UNC (incremental scan).
  remotePollTimer = setInterval(() => {
    void refreshActiveRemoteTabTitles();
  }, 4000);

  // WSL distro status poll: the sidebar's WSL connection dot shows whether a
  // distro is RUNNING (not just "has a tab"), so the app must learn about
  // externally-started/stopped distros too. Cheap `wsl.exe -l -v` every 5s;
  // emits wsl:status only when the running set actually changes (renderer
  // store diffs per distro anyway, but skipping identical payloads avoids
  // churning React subscriptions for no visual change). Skipped on non-Windows
  // (findWslBin → wsl.exe absent → listWslDistros returns [] every tick).
  startWslStatusPoll();

  // --- ConPTY freeze self-healing ------------------------------------------
  // Windows conhost's pipe can stall after a LONG lock/sleep (output freezes,
  // input is swallowed — known OS bug). The renderer-side watchdog in pty.ts
  // catches a stalled pty on the next keystroke; here we ALSO proactively
  // rebuild every pty tab when the machine comes back from a long power event,
  // so a terminal that was left unattended is already fresh when the user
  // returns. Sessions survive (pi auto-saves to JSONL; restart resumes them).
  let powerOffAt = 0;
  const POWER_OFF_RESTART_MIN_MS = 10 * 60 * 1000; // ≥10min off → restart
  function maybeRestartTabsAfterPower(label: string): void {
    const dur = powerOffAt === 0 ? 0 : Date.now() - powerOffAt;
    powerOffAt = 0;
    if (dur < POWER_OFF_RESTART_MIN_MS) return; // brief lock/sleep — skip
    console.log(`[power] ${label} lasted ${(dur / 60000).toFixed(1)} min — rebuilding pty tabs`);
    for (const t of listTabs()) {
      // Shell tabs (pi already exited / startPi:false) keep their plain
      // shell — restarting them would respawn pi or kill a running job.
      if (t.pty && !t.shellMode) restartTab(t.id);
    }
  }
  powerMonitor.on("lock-screen", () => {
    powerOffAt = Date.now();
  });
  powerMonitor.on("suspend", () => {
    powerOffAt = Date.now();
  });
  powerMonitor.on("unlock-screen", () => maybeRestartTabsAfterPower("lock"));
  powerMonitor.on("resume", () => maybeRestartTabsAfterPower("sleep"));

  // Back off per server after failures (unreachable host / session dir not
  // created yet) so one dead server can't block polling for others and we
  // don't retry an SSH+SFTP connect every 4s in a tight loop.
  const remoteRefreshFailures = new Map<string, number>(); // remoteKey -> last failure time
  async function refreshActiveRemoteTabTitles(): Promise<void> {
    const t = getActiveTab();
    if (!t) return;
    if (t.wsl) {
      // WSL titles sync through the SessionIndex change forwarder (the
      // active WSL tab is polled there; onAnyChange routes file-set changes
      // to emitRemoteSessionsUpdated and mtime-only drift to
      // syncRemoteTabTitles). Nothing to do here.
      return;
    }
    if (!t.remote || t.remote.startPi === false) return;
    const targetDir = t.remoteBrowsePath ?? t.remote.path ?? "~";
    const cacheKey = remoteSessionCacheKey(t.remote, targetDir);
    // IMPORTANT: read BEFORE getCachedRemoteSessions — that helper deletes the
    // entry from the Map once it expires, so this must capture it first to
    // carry names/hydration progress over.
    const previous = remoteSessionCache.get(cacheKey);
    const cached = getCachedRemoteSessions(cacheKey);
    if (cached) {
      // Cache is fresh (≤12s): sync titles from it and stop. Never re-list
      // here — that would downgrade the cache to metadata-only and restart
      // hydration, flashing "正在加载会话信息" on every session. (We do NOT
      // extend the TTL: letting it expire is what triggers the next re-list,
      // which discovers the session file pi creates for blank tabs.)
      syncRemoteTabTitles(t.id, targetDir, cached.sessions);
      return;
    }
    const remoteKey = t.remoteKey ?? buildRemoteKey(t.remote);
    const lastFailure = remoteRefreshFailures.get(remoteKey) ?? 0;
    if (Date.now() - lastFailure < 20_000) return;
    // previous (captured above) may be expired but still holds hydrated
    // names + progress; carry them over so the sidebar never loses labels.
    const fresh = await remoteListSessionsSoft(t.remote, targetDir);
    if (!fresh.ok) {
      remoteRefreshFailures.set(remoteKey, Date.now());
      return;
    }
    remoteRefreshFailures.delete(remoteKey);
    const merged = mergeRemoteSessionEntries(fresh.sessions, previous);
    // Path-set comparison: only new/deleted sessions count as a change for
    // the renderer. mtime drift on an actively-written session is routine
    // and must not re-emit the list (that was the "会话一直在刷新" loop).
    const changed = !previous || !sameSessionPaths(previous.sessions, fresh.sessions);
    // 水合进度按行（`needsHydration`）派生：mtime 漂移与集合增删都不再重置任何东西。
    setCachedRemoteSessions(cacheKey, merged, { priority: 1, attempted: previous?.attempted });
    void scheduleRemoteHydrationWork();
    if (changed) {
      emitRemoteSessionsUpdated({
        tabId: t.id,
        remoteKey,
        remoteCwd: targetDir,
        sessions: merged,
        hydratedCount: hydratedCountOf(merged),
        totalCount: merged.length,
      });
    } else syncRemoteTabTitles(t.id, targetDir, merged);
  }


  /**
   * Carry hydrated fields (name, firstMessage, messageCount, size) from a
   * previous cache entry onto a fresh metadata-only listing. Without this, an
   * expired cache re-list resets every remote session to "0 条" until
   * re-hydration completes (a multi-second flicker on every 12s TTL expiry).
   */
  function mergeRemoteSessionEntries(fresh: SessionEntry[], previous?: RemoteSessionCacheEntry): SessionEntry[] {
    if (!previous) return fresh;
    const oldByPath = new Map(previous.sessions.map((s) => [s.path, s]));
    return fresh.map((s) => {
      const old = oldByPath.get(s.path);
      if (!old) return s;
      return {
        ...s,
        name: s.name ?? old.name,
        firstMessage: s.firstMessage || old.firstMessage,
        messageCount: s.messageCount || old.messageCount,
        size: s.size || old.size,
        mtime: s.mtime || old.mtime,
        ...(s.parentSession || old.parentSession ? { parentSession: s.parentSession ?? old.parentSession } : {}),
      };
    });
  }

  app.on("activate", () => {
    if (mainWindow && !mainWindow.isDestroyed()) showMainWindow();
    else createWindow();
  });
});
} // gotSingleInstanceLock

app.on("window-all-closed", async () => {
  appQuitting = true;
  flushHydrationCacheNow();
  flushLog();
  lagMonitor?.stop();
  if (remotePollTimer) clearInterval(remotePollTimer);
  if (wslStatusTimer) clearInterval(wslStatusTimer);
  stopSessionsPoll();
  closeAllTabs();
  closeAllRpcSessions();
  closeAllSdkSessions();
  stopWatching();
  await Promise.all([...sftpLeases.values()].map((lease) => destroySftpLease(lease)));
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", async () => {
  appQuitting = true;
  flushLog();
  lagMonitor?.stop();
  if (remotePollTimer) clearInterval(remotePollTimer);
  if (wslStatusTimer) clearInterval(wslStatusTimer);
  stopSessionsPoll();
  closeAllTabs();
  closeAllRpcSessions();
  closeAllSdkSessions();
  stopWatching();
  await Promise.all([...sftpLeases.values()].map((lease) => destroySftpLease(lease)));
});

process.on("unhandledRejection", (err) => {
  const detail = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
  console.error("[main] unhandledRejection:", err);
  // A packaged app has no visible console, so an unhandled rejection used to
  // leave ZERO trace anywhere. Put it where the user can hand it to us.
  debugLog("main-REJECTION", detail.split("\n").slice(0, 6).join(" | "));
});
// A synchronous throw inside a setInterval/fs.watch/timer callback (e.g. the
// remote title poll) would otherwise CRASH the whole main process — the
// terminal app dies with no recovery. Log and keep going.
process.on("uncaughtException", (err) => {
  const detail = err instanceof Error ? `${err.name}: ${err.message}\n${err.stack ?? ""}` : String(err);
  console.error("[main] uncaughtException:", err);
  debugLog("main-EXCEPTION", detail.split("\n").slice(0, 8).join(" | "));
});
