/**
 * pi Desktop — three-panel layout with an embedded pi terminal.
 *
 * Left: file tree (top) + session list (bottom), following the active tab's cwd.
 * Middle: tab bar + xterm.js terminal running `pi` (the real TUI — every pi
 *         command, extension, and capability is available natively).
 * Right: editable file viewer with Markdown preview + code highlighting;
 *        auto-follows the files pi's tools touch (via session-file watching).
 *
 * No SDK is embedded; pi runs as a CLI child process per tab. Pi updates keep
 * working as long as the CLI and JSONL format stay consistent.
 *
 * Architecture: this file is the composition shell + event orchestration.
 * It holds NO reactive store subscriptions — panes (panes/*) subscribe to
 * their own slices, dialogs (dialogs/*) own their state, and every handler
 * here reads stores via getState() so a session-poll / auto-follow / tree
 * update never re-renders this component. The only things that re-render App
 * are its own useState (theme, dialog open flags); the small
 * ViewerExpandButton leaf below subscribes to the layout slice but is a
 * self-contained component, so App itself still never re-renders.
 */
import { useEffect, useRef, useState, useCallback } from "react";
import { SidebarPane } from "./panes/SidebarPane";
import { TerminalPane } from "./panes/TerminalPane";
import { ViewerPane } from "./panes/ViewerPane";
import { ModelConfigDialog } from "./dialogs/ModelConfigDialog";
import { PiInstallDialog } from "./dialogs/PiInstallDialog";
import { OnboardingDialog } from "./dialogs/OnboardingDialog";
import { RemoteDialog } from "./dialogs/RemoteDialog";
import { EmployeeDialog } from "./dialogs/EmployeeDialog";
import { RemoteDirPicker } from "./dialogs/RemoteDirPicker";
import { RemotePasswordDialog } from "./dialogs/RemotePasswordDialog";
import { serverProfile, type RemoteProfileTarget, type TargetRef } from "./stores/remote-target";
import { pickServerTerminalTab } from "./stores/remote-servers";
import { useRemoteStore } from "./stores/remoteStore";
import { useWslStore } from "./stores/wslStore";
import { useTabsStore } from "./stores/tabsStore";
import { useChatStore } from "./stores/chatStore";
import { useSessionsStore } from "./stores/sessionsStore";
import { useTreeStore } from "./stores/treeStore";
import { useViewerStore } from "./stores/viewerStore";
import { useUiStore } from "./stores/uiStore";
import { useFailureStore } from "./stores/failureStore";
import {
  actionVerb,
  packageDriftActionTitle,
  packageDriftText,
  packageSyncResultText,
  updateActionLabel,
  updateActionTitle,
  updateBannerText,
  updateProgressText,
  updateResultText,
} from "./pi-drift-text";
import { isPiDriftActionable, piDriftAction } from "../../shared/pi-drift";
import { FailureCenter } from "./components/FailureCenter";
import { ConfirmHost } from "./components/ConfirmHost";
import { useLayoutStore } from "./stores/layoutStore";
import { LEFT_MIN, RIGHT_MIN, leftWidthLimit, resolvedRightWidth, resolvedSidebarWidth, rightWidthLimit, sidebarIsRail } from "./panes/layout-columns";
import type { RemoteServerGroup, SessionItem, RemoteHistoryItem } from "./stores/types";

/** Renders the app-wide toast from uiStore (transient, 3s auto-dismiss). */
function ToastHost() {
  const toast = useUiStore((s) => s.toast);
  if (!toast) return null;
  return <div className={`toast toast-${toast.type}`}>{toast.text}</div>;
}

/**
 * "应用繁忙" pill: the main process told us its event loop is delayed and named
 * the operation responsible. Dismissible, because it is information rather than
 * an error — but stated plainly, because a frozen UI with no explanation is
 * what "不稳定" feels like from the outside.
 */
function BusyPill() {
  const busy = useUiStore((s) => s.busy);
  const [dismissed, setDismissed] = useState(false);
  // A new busy window re-arms the pill.
  useEffect(() => {
    if (busy) setDismissed(false);
  }, [busy]);
  if (!busy || dismissed) return null;
  return (
    <div className="busy-pill">
      <span className="busy-dot" />
      <span className="busy-text">
        应用繁忙（事件循环延迟 {busy.p95Ms}ms）
        {busy.ops ? ` · 正在：${busy.ops}` : ""}
      </span>
      <button className="busy-dismiss" title="忽略" onClick={() => setDismissed(true)}>
        ×
      </button>
    </div>
  );
}

/** 预览面板折叠后，悬浮在窗口右缘的展开按钮（订阅自己的 slice，App 本体不订阅）。 */
function ViewerExpandButton() {
  const collapsed = useLayoutStore((s) => s.viewerCollapsed);
  if (!collapsed) return null;
  return (
    <button
      className="viewer-expand-btn"
      title="展开预览"
      aria-label="展开预览"
      onClick={() => useLayoutStore.getState().toggleViewer()}
    >
      ❮
    </button>
  );
}

/** 左分隔条：侧栏收成图标轨时不画（拿它拖一根已经不在的列没有意义）。 */
function LeftPaneResizer({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  const rail = useLayoutStore(sidebarIsRail);
  if (rail) return null;
  return <div className="pane-resizer" onMouseDown={onMouseDown} />;
}

/**
 * 右分隔条 + 折叠后的展开把手。
 * 全屏预览时整条不画（覆盖层自己接管）；窗口放不下预览时也不画——
 * 一个点了没反应的展开按钮比没有更糟。
 */
function RightPaneResizer({ onMouseDown }: { onMouseDown: (e: React.MouseEvent) => void }) {
  const fullscreen = useLayoutStore((s) => s.viewerFullscreen);
  const collapsed = useLayoutStore((s) => s.viewerCollapsed);
  const width = useLayoutStore(resolvedRightWidth);
  if (fullscreen || (!collapsed && width === 0)) return null;
  return (
    <div
      className="pane-resizer right-resizer"
      onMouseDown={onMouseDown}
      onClick={() => {
        // Clicking the (now empty) edge brings the collapsed viewer back.
        const s = useLayoutStore.getState();
        if (s.viewerCollapsed) s.toggleViewer();
      }}
    >
      <ViewerExpandButton />
    </div>
  );
}

/** Login dialog host: owns the password dialog for BOTH paths — main's
 *  discovered auth failures (SFTP breaker / probe / background poll) and an
 *  explicit click request. Self-contained, so App keeps zero store
 *  subscriptions (its rendering stays limited to its own dialog flags). */
function RemoteLoginDialogHost() {
  const request = useRemoteStore((s) => s.loginRequest);
  const busy = useRemoteStore((s) => s.loginBusy);
  if (!request) return null;
  return (
    <RemotePasswordDialog
      request={request}
      busy={busy}
      onSubmit={(password, remember) => {
        void (async () => {
          const ok = await useRemoteStore.getState().submitLogin(password, remember);
          if (!ok) return;
          useUiStore.getState().showToast(`已连接到 ${request.remote.user}@${request.remote.host}`, "ok");
          // The credential now exists for this server: refresh the catalog so
          // its project rows can load sessions through the profile.
          void useSessionsStore.getState().refreshProjects();
        })();
      }}
      onCancel={() => useRemoteStore.getState().dismissLogin()}
    />
  );
}

/** pi 更新 + 内置扩展同步横幅（RPC 聊天没有 TUI 的 Update Available 提示，app 层补齐）。
 * 仅在激活页签是终端视图（无聊天页）时渲染——聊天页有自己的通知条，
 * 两者读同一个 uiStore，任一关闭即全局消失。 */
function UpdateBanner() {
  const appUpdateInfo = useUiStore((s) => s.appUpdateInfo);
  const updateInfo = useUiStore((s) => s.updateInfo);
  const updateResult = useUiStore((s) => s.updateResult);
  const piAligning = useUiStore((s) => s.piAligning);
  const packageDrift = useUiStore((s) => s.packageDrift);
  const packageResult = useUiStore((s) => s.packageResult);
  const packagesSyncing = useUiStore((s) => s.packagesSyncing);
  const extNotice = useUiStore((s) => s.extNotice);
  const tabs = useTabsStore((s) => s.tabs);
  const activeTab = useTabsStore((s) => s.activeTab);
  const activeIsChat = !!tabs.find((t) => t.id === activeTab && (t.mode === "rpc" || t.mode === "sdk"));

  if (
    (!appUpdateInfo && !updateInfo && !extNotice && !updateResult && !packageDrift && !packageResult) ||
    activeIsChat
  )
    return null;
  return (
    <div className="update-banner">
      {appUpdateInfo && (
        <div className="update-banner-row app-update-row">
          <span title={appUpdateInfo.notes || undefined}>
            pipi 有新版本：{appUpdateInfo.current} → {appUpdateInfo.latest} — 下载后运行安装包即可覆盖升级
          </span>
          <button
            className="btn btn-primary update-banner-btn"
            onClick={async () => {
              if (!appUpdateInfo.downloadUrl || !(await window.api.appUpdate.download(appUpdateInfo.downloadUrl))) {
                useUiStore.getState().showToast("无法打开 GitHub 下载页，请稍后重试", "err");
              }
            }}
          >
            下载更新
          </button>
          <button className="update-banner-close" onClick={() => useUiStore.getState().setAppUpdateInfo(null)} title="关闭">×</button>
        </div>
      )}
      {extNotice && (
        <div className="update-banner-row">
          <span>
            内置扩展已更新：{extNotice.files.join("、")} — 新开的会话将使用新版本
          </span>
          <button className="update-banner-close" onClick={() => useUiStore.getState().setExtNotice(null)} title="关闭">×</button>
        </div>
      )}
      {updateResult ? (
        <div className={`update-banner-row${updateResult.ok ? " ok" : " err"}`}>
          <span>
            {updateResultText(updateResult)}
          </span>
          <button className="update-banner-close" onClick={() => useUiStore.getState().setUpdateResult(null)} title="关闭">×</button>
        </div>
      ) : updateInfo ? (
        <div className="update-banner-row">
          <span>
            {piAligning
              ? updateProgressText(updateInfo.drift)
              : updateBannerText(updateInfo)}
          </span>
          <button
            className="btn btn-primary update-banner-btn"
            disabled={piAligning}
            title={updateActionTitle(updateInfo.drift)}
            onClick={() => void useUiStore.getState().runPiAlign()}
          >
            {piAligning ? `${actionVerb(piDriftAction(updateInfo.drift))}中…` : updateActionLabel(updateInfo.drift)}
          </button>
          <button className="update-banner-close" onClick={() => useUiStore.getState().setUpdateInfo(null)} title="关闭">×</button>
        </div>
      ) : null}
      {/* 目标机扩展包落后：独立一行（ADR 0019）——与 pi 漂移是两个事实、两个动作。 */}
      {packageResult ? (
        <div className={`update-banner-row${packageResult.ok ? " ok" : " err"}`}>
          <span>{packageSyncResultText(packageResult)}</span>
          <button className="update-banner-close" onClick={() => useUiStore.getState().setPackageResult(null)} title="关闭">×</button>
        </div>
      ) : packageDrift ? (
        <div className="update-banner-row">
          <span>{packagesSyncing ? "正在同步扩展包…" : packageDriftText(packageDrift)}</span>
          <button
            className="btn btn-primary update-banner-btn"
            disabled={packagesSyncing}
            title={packageDriftActionTitle(packageDrift)}
            onClick={() => void useUiStore.getState().syncTargetPackages()}
          >
            {packagesSyncing ? "同步中…" : "同步扩展包"}
          </button>
          <button className="update-banner-close" onClick={() => useUiStore.getState().setPackageDrift(null)} title="关闭">×</button>
        </div>
      ) : null}
    </div>
  );
}

export default function App() {
  // --- Theme (app chrome; TerminalPane pushes the live pi color-scheme) ---
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    const stored = localStorage.getItem("pi-theme");
    return (stored === "light" || stored === "dark") ? stored : "dark";
  });
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("pi-theme", theme);
    // Tell the main process which mode to render; it injects COLORFGBG
    // into every new pty (local + remote) so pi matches the app.
    window.api.theme.setMode(theme).catch(() => {});
  }, [theme]);
  const toggleTheme = useCallback(() => setTheme((t) => (t === "dark" ? "light" : "dark")), []);

  // --- Dialog open flags (dialogs own their state internally) -------------
  const [showModelConfig, setShowModelConfig] = useState(false);
  /**
   * The 模型配置 dialog has two openers: this local flag (onboarding / no-key
   * guidance) and `uiStore.appDialog === "model-config"` (/settings from chat).
   * They used to mount the dialog TWICE, so whenever both were true the user got
   * two live instances — two `model:list` fetches and two sets of subscriptions
   * over the same store. One flag, one mount, one close handler for both.
   */
  const appDialog = useUiStore((s) => s.appDialog);
  const modelConfigOpen = showModelConfig || appDialog === "model-config";
  const closeModelConfig = useCallback(() => {
    setShowModelConfig(false);
    const ui = useUiStore.getState();
    if (ui.appDialog === "model-config") ui.closeAppDialog();
  }, []);
  const [showRemote, setShowRemote] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showRemotePicker, setShowRemotePicker] = useState(false);
  const pickerTargetRef = useRef<TargetRef | null>(null);
  /** Remote pi probe errors shown once per tab per session (no toast spam on
   *  repeated tab switches while the probe result is cached). */
  const probeErrorShownRef = useRef<Set<string>>(new Set());

  // --- Activation bookkeeping (refs mirror the store for the stable handler) ---
  const activeTabRef = useRef<string | null>(null);
  const activeCwdRef = useRef<string | null>(null);
  const remoteDirRef = useRef<string | null>(null);

  // 视口宽度：窄屏自动收侧栏、右栏 70% 上限都按它算。这里只写 store，
  // 不订阅它（App 本体仍不进入任何面板的重渲染路径）。
  useEffect(() => {
    const sync = () => useLayoutStore.getState().setViewport(window.innerWidth);
    sync();
    window.addEventListener("resize", sync);
    return () => window.removeEventListener("resize", sync);
  }, []);

  // --- Activation + initial load (the orchestration hub) ------------------
  useEffect(() => {
    // Initial catalog load: the sidebar project list and the remote-history
    // dropdown must be populated at start.
    void (async () => {
      const [settings] = await Promise.all([
        window.api.settings.get().catch(() => null),
        useSessionsStore.getState().refreshProjects(),
      ]);
      if (!settings?.onboarding?.seenAt && useSessionsStore.getState().projects.length === 0) {
        setShowOnboarding(true);
        void window.api.settings.set({ onboarding: { seenAt: Date.now() } }).catch(() => {});
      }
    })();
    window.api.remote.listHistory().then((list) => useSessionsStore.getState().setRemoteHistory(list)).catch(() => {});
    // Update notices (chat page + global banner share uiStore): app-bundled pi
    // extensions were re-shipped at startup (content changed). pi itself is no
    // longer chased (ADR 0009): the pi we ship arrives with the app installer,
    // and a target machine's drift is checked per remote tab below.
    window.api.appUpdate.check().then((r) => {
      if (r.hasUpdate && r.latest) {
        useUiStore.getState().setAppUpdateInfo({ current: r.current, latest: r.latest, downloadUrl: r.downloadUrl, notes: r.notes });
      }
    }).catch(() => {});
    window.api.update.getExtensionSynced().then((r) => {
      if (r.files.length > 0) useUiStore.getState().setExtNotice({ files: r.files });
    }).catch(() => {});
    const offTabs = window.api.onTabsUpdate((list) => {
      useTabsStore.setState({ tabs: list });
      // Tab list is authoritative: drop chat state (full transcripts) for tabs
      // that no longer exist, or memory grows with every session ever opened.
      useChatStore.getState().retainTabs(new Set(list.map((t) => t.id)));
    });
    // Main-discovered connection state (SFTP breaker / probe). The dialog host
    // component above consumes it, so App itself stays subscription-free.
    const offRemoteStatus = window.api.remote.onStatus((ev) => useRemoteStore.getState().applyStatusEvent(ev));
    // WSL distro running state (main polls wsl.exe -l -v): feeds the sidebar
    // WSL dot so externally started/stopped distros stay truthful.
    const offWslStatus = window.api.wsl.onStatus((ev) => useWslStore.getState().applyStatusEvent(ev));
    // A damaged config file is preserved (.corrupt-*) and writes to it are
    // refused, so the user must hear about it — otherwise "my projects are gone"
    // looks like the app losing data for no reason.
    const reportConfigProblem = (r: { file: string; backupPath: string; reason: string }) => {
      useUiStore.getState().showToast(`配置文件损坏：${r.file}`, "err", {
        failure: true,
        cause: `${r.reason}${r.backupPath ? `（原内容已备份：${r.backupPath}）` : "（原内容无法移出）"}`,
      });
    };
    window.api.config.problems().then((problems) => {
      for (const r of problems) reportConfigProblem(r);
    }).catch(() => undefined);
    const offConfigCorrupt = window.api.config.onCorrupt(reportConfigProblem);

    // 员工定时轮次连败升级 → 失败中心（反馈闭环：失败必须被看见）。
    const offRunFailed = window.api.onEmployeeRunFailed((payload) => {
      useFailureStore.getState().report({
        error: new Error(payload.error),
        title: `员工「${payload.name}」定时轮次连续失败（${payload.consecutiveFailures} 次）`,
        cause: "检查员工辖区是否可达；连续失败会一直重试到成功。",
      });
    });
    // Main-process lag: surface it with the operation it is waiting on, instead
    // of leaving the user with a UI that is simply slow for no stated reason.
    const offBusy = window.api.onAppBusy((ev) => {
      useUiStore.getState().setBusy(
        ev.busy ? { p95Ms: ev.p95Ms ?? 0, maxMs: ev.maxMs ?? 0, ops: ev.ops ?? "" } : null,
      );
    });
    const offActive = window.api.onActiveTab(async ({ id, cwd: c, isRemote: r, sessions: payloadSessions }) => {
      const prevActive = activeTabRef.current;
      if (!id) {
        useUiStore.getState().setUpdateInfo(null);
        useUiStore.getState().setPackageDrift(null);
        useUiStore.getState().setPackageResult(null);
      } else if (r) {
        useUiStore.getState().setUpdateInfo(null);
        useUiStore.getState().setUpdateResult(null);
        useUiStore.getState().setPackageDrift(null);
        useUiStore.getState().setPackageResult(null);
        window.api.update.checkTarget(id).then((info) => {
          if (activeTabRef.current !== id) return;
          // ADR 0015：可修的漂移（版本不对、没装、装了跑不起来）都该有一条带
          // 动作的横幅，而不只是探测失败的 toast。这里必须用 isPiDriftActionable
          // 而不是 info.hasUpdate —— 后者在 absent/unrunnable 时是 false（没有
          // `current` 可比较），于是那两个最该修的状态反而没有入口。
          //
          // 而且**只给这一个面**：横幅已经是可见、可点、常驻的了，再往
          // FailureCenter 里报一条同样的事实，用户就会在上面一条、下面又一条
          // （实测反馈「提示太多了，很乱」）。FailureCenter 留给「没探明」那种
          // 没有动作的失败。
          // 扩展包落后（ADR 0019）：与 pi 漂移相互独立——pi 已对齐而包落后是常态（
          // 本机升了包、远端还是旧的）。提示面与漂移相同：同一个横幅，但独立一行，
          // 因为它们是两个不同的事实、两个不同的动作。
          const pk = info.packages;
          if (pk && (pk.entries.length > 0 || pk.extra.length > 0)) {
            useUiStore.getState().setPackageDrift({ ...pk, targetLabel: info.target.label, targetTabId: id });
          } else {
            useUiStore.getState().setPackageDrift(null);
          }
          if (isPiDriftActionable(info.drift)) {
            useUiStore.getState().setUpdateInfo({ drift: info.drift, targetLabel: info.target.label, targetTabId: id });
            return;
          }
          // 只是没探明（传输失败 / 超时 / 输出里没有版本）：没有可点的动作，
          // 只能让用户知道为什么。
          if (info.error && !probeErrorShownRef.current.has(id)) {
            probeErrorShownRef.current.add(id);
            useUiStore.getState().showToast(`${info.target.label}：${info.error}`, "err", { failure: true, cause: info.error });
          }
        }).catch(() => {});
      } else if (id && !r) {
        // 本机标签：只说目标机的事（ADR 0009 —— app 不再提示升级本机 pi）。
        useUiStore.getState().setUpdateInfo(null);
        useUiStore.getState().setUpdateResult(null);
        useUiStore.getState().setPackageDrift(null);
        useUiStore.getState().setPackageResult(null);
      }
      activeTabRef.current = id;
      if (!id) {
        // Apply the cleared state atomically: one render pass instead of six
        // setState calls.
        useTabsStore.getState().applyActive({ id: null, cwd: "", isRemote: false, remoteDir: null, remoteLabel: "" });
        remoteDirRef.current = null;
        useTreeStore.setState({ tree: [] });
        return;
      }
      if (r) {
        // The file preview is workbench state, independent of the active
        // session/tab. Its captured tab/root origin keeps reads and saves
        // pointed at the file that was originally opened.
        const browsePath = (await window.api.remote.getBrowsePath(id)) ?? c;
        const remoteInfo = await window.api.remote.getInfo(id);
        // Skip redundant reload only when re-activating the SAME tab at the SAME
        // path — the tree/sessions are already cached. A real tab switch must
        // always reload (paths can coincide across tabs, e.g. two distros with
        // the same $HOME).
        const sameTabSamePath = id === prevActive && browsePath === remoteDirRef.current;
        const wasPreview = useTreeStore.getState().treeOrigin?.rootPath != null;
        useTabsStore.getState().applyActive({
          id,
          cwd: browsePath,
          isRemote: true,
          remoteDir: browsePath,
          remoteLabel: remoteInfo && (remoteInfo as any).isWsl ? `WSL ${(remoteInfo as any).host}` : remoteInfo ? `${remoteInfo.user}@${remoteInfo.host}` : "远程",
        });
        remoteDirRef.current = browsePath;
        if (!sameTabSamePath || wasPreview) void useTreeStore.getState().loadTree(browsePath, id);
      } else {
        const wasPreview = useTreeStore.getState().treeOrigin?.rootPath != null;
        const sameTabSameCwd = id === prevActive && c === activeCwdRef.current;
        activeCwdRef.current = c;
        useTabsStore.getState().applyActive({ id, cwd: c, isRemote: false, remoteDir: null, remoteLabel: "" });
        remoteDirRef.current = null;
        const sessionsStore = useSessionsStore.getState();
        if (payloadSessions) {
          // Main attached a warm cached list (SessionIndex) — skip the
          // session:list round-trip entirely.
          sessionsStore.setSessions(payloadSessions);
          const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
          const allProjects = sessionsStore.projects;
          sessionsStore.setProjectSessions((prev) => {
            let changed = false;
            const next = { ...prev };
            for (const p of allProjects) {
              if (p.type !== "local" || !p.cwd) continue;
              if (norm(p.cwd) !== norm(c)) continue;
              next[p.id] = payloadSessions as SessionItem[];
              changed = true;
            }
            return changed ? next : prev;
          });
        } else {
          void sessionsStore.loadSessions(c);
        }
        // A real tab activation must always win over a sidebar preview
        // (treeOrigin.rootPath): clicking back to the already-active tab
        // would otherwise skip the reload and leave the preview's tree up.
        if (!sameTabSameCwd || wasPreview) void useTreeStore.getState().loadTree(undefined, id);
      }
    });
    // Initial fetch in case the main process already created the first tab.
    window.api.tab.list().then((list) => useTabsStore.setState({ tabs: list }));
    return () => {
      offTabs();
      offActive();
      offRemoteStatus();
      offWslStatus();
      offBusy();
      offConfigCorrupt();
      offRunFailed();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // --- Local project: native dir picker → project + tab --------------------
  const handleSelectDir = useCallback(async (): Promise<boolean> => {
    const dir = await window.api.selectDir();
    if (!dir) return false;
    try {
      await useSessionsStore.getState().addLocalProject(dir);
      await window.api.tab.create({ cwd: dir });
      return true;
    } catch (error) {
      // The project could not be persisted (e.g. a damaged projects.json blocks
      // the write to protect the user's data) — say so instead of failing quietly.
      useUiStore.getState().showToast(error instanceof Error ? error.message : "添加项目失败", "err", { failure: true });
      return false;
    }
  }, []);

  const skipOnboarding = useCallback(() => {
    setShowOnboarding(false);
  }, []);

  const completeOnboarding = useCallback(() => {
    setShowOnboarding(false);
    void window.api.settings.set({ onboarding: { completedAt: Date.now() } }).catch(() => {});
  }, []);

  // Native menu commands share the same deep actions as the in-page controls,
  // so keyboard/menu behavior cannot drift from the visible workbench.
  useEffect(() => {
    return window.api.onWorkbenchCommand((command) => {
      switch (command) {
        case "project:open": void handleSelectDir(); break;
        case "remote:connect": setShowRemote(true); break;
        case "session:new": void useTabsStore.getState().createTab(); break;
        case "session:close": {
          const id = useTabsStore.getState().activeTab;
          if (id) void useTabsStore.getState().closeTab(id);
          break;
        }
        case "view:toggle-viewer": useLayoutStore.getState().toggleViewer(); break;
        case "view:toggle-sidebar": useLayoutStore.getState().toggleSidebar(); break;
        case "view:toggle-theme": setTheme((t) => t === "dark" ? "light" : "dark"); break;
        case "models:configure": setShowModelConfig(true); break;
        case "help:shortcuts":
          useUiStore.getState().showToast("快捷键：Ctrl+B 展开/收起侧栏 · Ctrl+O 打开项目 · Ctrl+N 新建会话 · Ctrl+W 关闭会话 · Ctrl+Shift+P 显示/隐藏预览 · Ctrl+Shift+L 切换主题 · 输入框为空时 ↑/↓ 回溯历史提问", "ok");
          break;
      }
    });
  }, [handleSelectDir]);

  // --- Remote server nodes + directory pickers ---------------------------
  /** "远程服务器" section header +: open the connect dialog (new server). */
  const handleAddRemoteServer = useCallback(() => setShowRemote(true), []);

  /** In-flight shell spawns: a second click must reuse the optimistic tab the
   *  first one registered, not spawn a twin ssh. */
  const serverConnectingRef = useRef<Set<string>>(new Set());

  /** 「终端」按钮（服务器行）：打开并聚焦该服务器的**原始 SSH shell**。
   *
   *  这是唯一仍然创建连接标签的路径——用户明确要一个终端，而终端也正好是
   *  需要密码时的输入面。它是**任何状态都可点**的：没探测过 / 曾失败的服务器
   *  同样开一个 shell（ssh 会在终端里问密码），而不是点了没反应。
   *
   *  两处顺序是刻意的：
   *  ① **先上屏再等握手**——需要密码的服务器是在**这个终端里**提示输入的，
   *     若等 10s 状态超时才切过去，用户先看到的是十秒“点了没反应”；
   *  ② **复用只认健康的连接 shell 标签**（`pickServerTerminalTab`）——pi 会话
   *     标签虽然携带同一个 remoteKey，但渲染的是聊天视图，复用它等于用户点
   *     「终端」却落到对话里。 */
  const handleOpenServerTerminal = useCallback(async (server: RemoteServerGroup): Promise<void> => {
    const existing = pickServerTerminalTab(useTabsStore.getState().tabs, server.key);
    if (existing) {
      const ok = await window.api.tab.activate(existing.id);
      if (ok) useTabsStore.getState().setActiveTab(existing.id);
      return;
    }
    if (serverConnectingRef.current.has(server.key)) return; // in flight
    serverConnectingRef.current.add(server.key);
    let id: string | undefined;
    try {
      id = await window.api.tab.create({
        cwd: useTabsStore.getState().cwd || ".",
        remote: {
          host: server.host,
          user: server.user,
          port: server.port,
          password: server.password,
          path: server.path || undefined,
          agentDir: server.agentDir,
          startPi: false,
        },
      });
    } catch (e) {
      // Only the spawn itself is a connection failure; everything below must
      // not be reported as one (the shell may well be fine).
      useUiStore.getState().showToast(`连接 ${server.user}@${server.host} 失败: ${e instanceof Error ? e.message : String(e)}`, "err");
      return;
    } finally {
      serverConnectingRef.current.delete(server.key);
    }
    if (!id) return;
    // Register the tab in the renderer BEFORE waiting for anything: the
    // terminal must be on screen while the SSH handshake runs, and the
    // optimistic record is what a second click reuses. main's tabs:update
    // then confirms it (title + resolved browse path).
    const browsePath = server.path || "~";
    useTabsStore.getState().showTabImmediately(
      {
        id, kind: "connection", cwd: browsePath, title: `${server.user}@${server.host} · 连接`,
        isRemote: true, remoteKey: server.key, remoteHost: server.host, remoteUser: server.user,
        remotePort: server.port, remoteAgentDir: server.agentDir, pi: false, mode: "pty",
      },
      { cwd: browsePath, isRemote: true, remoteDir: browsePath, remoteLabel: `${server.user}@${server.host}` },
    );
    // main does not steal activation for startPi:false tabs, so move it here.
    await window.api.tab.activate(id).catch(() => {});
    // Honest readout afterwards: ready (marker seen) / failed (ssh exited) /
    // timeout → the tab is up but silent, most likely at a password prompt.
    const state = await window.api.tab.waitConnState(id, 10000, 250);
    if (state === "failed") {
      useUiStore.getState().showToast(`连接失败: ${server.user}@${server.host}（请检查地址/密码/免密配置）`, "err");
      return;
    }
    if (state === "ready") useUiStore.getState().showToast(`已连接到 ${server.user}@${server.host}`, "ok");
    else useUiStore.getState().showToast(`已发起连接；如服务器要求密码，请在终端标签页输入`, "ok");
    // tab:create already persisted the history entry on the main side;
    // refresh the renderer copy so the node survives restarts with password.
    window.api.remote.listHistory().then((list) => useSessionsStore.getState().setRemoteHistory(list as RemoteHistoryItem[])).catch(() => {});
  }, []);

  /** Probe a server and make it the connection — NO tab is created, so the
   *  middle pane never changes when the user clicks a server. When auth needs
   *  a password the login dialog takes over (the credential is remembered
   *  through remote-history, which is what the next probe reads). */
  const connectRemoteProfile = useCallback(async (remote: RemoteProfileTarget, options?: { remember?: boolean; quiet?: boolean }): Promise<boolean> => {
    const outcome = await useRemoteStore.getState().probe(remote, { remember: options?.remember });
    if (outcome.ok) {
      if (!options?.quiet) useUiStore.getState().showToast(`已连接到 ${remote.user}@${remote.host}`, "ok");
      return true;
    }
    if (outcome.needPassword) {
      // The dialog is owned by RemoteLoginDialogHost; the click path and main's
      // own status events funnel into the same request.
      useRemoteStore.getState().requestLogin(remote, outcome.error);
      return false;
    }
    useUiStore.getState().showToast(
      `连接失败: ${remote.user}@${remote.host}${outcome.error ? `（${outcome.error}）` : "（请检查地址/端口/免密配置）"}`,
      "err",
    );
    return false;
  }, []);

  /** Server node click: probe only. The SSH handle stays out of the tab bar. */
  const handleConnectServer = useCallback(async (server: RemoteServerGroup): Promise<boolean> => {
    return connectRemoteProfile(serverProfile(server));
  }, [connectRemoteProfile]);

  /** Server node +: browse THAT server's directories (never the first tab).
   *  Needs a working connection, but a probe — not a tab — decides that. */
  const handleAddRemoteProjectForServer = useCallback(async (server: RemoteServerGroup) => {
    const remote = serverProfile(server);
    const ok = await connectRemoteProfile(remote, { quiet: true });
    if (!ok) return;
    pickerTargetRef.current = { remote };
    setShowRemotePicker(true);
  }, [connectRemoteProfile]);

  /** Connect a WSL distro: activate its tab if open, otherwise create one. */
  /** In-flight WSL connects: a double-click must not open two tabs for one
   *  distro (tabs:update arrives async, so the `existing` lookup races). */
  const wslConnectingRef = useRef<Set<string>>(new Set());
  const connectWslDistro = useCallback(async (distro: string) => {
    const tabsState = useTabsStore.getState();
    const existing = tabsState.tabs.find((t) => t.isWsl && t.wslDistro === distro);
    if (existing) {
      await window.api.tab.activate(existing.id);
      tabsState.setActiveTab(existing.id);
      return;
    }
    if (wslConnectingRef.current.has(distro)) return; // already connecting
    wslConnectingRef.current.add(distro);
    useWslStore.getState().setConnecting(distro, true);
    try {
      await window.api.tab.create({ cwd: tabsState.cwd || ".", wsl: { distro } });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      useWslStore.getState().recordFailure(distro, message);
      useUiStore.getState().showToast(`WSL ${distro} 连接失败: ${message}`, "err");
    } finally {
      wslConnectingRef.current.delete(distro);
      useWslStore.getState().setConnecting(distro, false);
    }
  }, []);

  /** WSL connection node +: open the dir picker rooted at that distro's home. */
  const addWslProject = useCallback(async (distro: string) => {
    // Use the created tab id directly (tabs state updates asynchronously, so
    // a find() right after create() could miss the new tab).
    try {
      const tabs = useTabsStore.getState().tabs;
      const existing = tabs.find((t) => t.isWsl && t.wslDistro === distro);
      const id = existing?.id ?? await window.api.tab.create({ cwd: useTabsStore.getState().cwd || ".", wsl: { distro } });
      pickerTargetRef.current = id;
      setShowRemotePicker(true);
    } catch (e) {
      useUiStore.getState().showToast(`WSL ${distro} 连接失败: ${e instanceof Error ? e.message : String(e)}`, "err");
    }
  }, []);

  // --- Horizontal pane resizers (left/right widths → layoutStore) ---------
  const leftPaneDragRef = useRef(false);
  const rightPaneDragRef = useRef(false);
  const pendingPaneWidthsRef = useRef<{ left?: number; right?: number }>({});
  const paneResizeFrameRef = useRef<number | null>(null);
  const flushPaneResize = useCallback(() => {
    paneResizeFrameRef.current = null;
    const pending = pendingPaneWidthsRef.current;
    pendingPaneWidthsRef.current = {};
    const layout = useLayoutStore.getState();
    if (pending.left !== undefined) layout.setLeftWidth(pending.left);
    if (pending.right !== undefined && !layout.viewerCollapsed) layout.setRightWidth(pending.right);
  }, []);
  const onLeftPaneResizerDown = useCallback((e: React.MouseEvent) => {
    // Same reason as the sidebar divider: a mousedown on a divider must not
    // become a text selection dragged across the pane next to it.
    e.preventDefault();
    leftPaneDragRef.current = true;
    document.body.classList.add("is-col-resizing");
  }, []);
  const onRightPaneResizerDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    rightPaneDragRef.current = true;
    document.body.classList.add("is-col-resizing");
  }, []);
  useEffect(() => {
    const endDrag = () => {
      if (!leftPaneDragRef.current && !rightPaneDragRef.current) return;
      leftPaneDragRef.current = false;
      rightPaneDragRef.current = false;
      document.body.classList.remove("is-col-resizing");
      if (paneResizeFrameRef.current !== null) {
        cancelAnimationFrame(paneResizeFrameRef.current);
        paneResizeFrameRef.current = null;
      }
      flushPaneResize(); // commit the final pointer position immediately
    };
    const onMove = (e: MouseEvent) => {
      // Released outside the window: no `mouseup` reaches us, so the drag — and
      // with it the document-wide `user-select: none` — would stay stuck.
      if ((leftPaneDragRef.current || rightPaneDragRef.current) && e.buttons === 0) {
        endDrag();
        return;
      }
      if (leftPaneDragRef.current) {
        // 左栏也要守中栏保底；上界随右栏当前有效宽度走。
        const s = useLayoutStore.getState();
        const limit = leftWidthLimit(window.innerWidth, resolvedRightWidth(s));
        pendingPaneWidthsRef.current.left = Math.max(LEFT_MIN, Math.min(limit, e.clientX));
      }
      if (rightPaneDragRef.current && !useLayoutStore.getState().viewerCollapsed) {
        // 拖拽也要守中栏保底：先按指针算，再夹到 rightWidthLimit 内。
        const s = useLayoutStore.getState();
        const limit = rightWidthLimit(window.innerWidth, resolvedSidebarWidth(s));
        pendingPaneWidthsRef.current.right = Math.max(RIGHT_MIN, Math.min(limit, window.innerWidth - e.clientX));
      }
      // Pointer events can arrive far more often than the display refresh.
      // One layout-store update per frame prevents a resize drag from causing
      // repeated React layouts and terminal fit() work between painted frames.
      if (paneResizeFrameRef.current === null && (leftPaneDragRef.current || rightPaneDragRef.current)) {
        paneResizeFrameRef.current = requestAnimationFrame(flushPaneResize);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", endDrag);
    window.addEventListener("blur", endDrag);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", endDrag);
      window.removeEventListener("blur", endDrag);
      document.body.classList.remove("is-col-resizing");
      if (paneResizeFrameRef.current !== null) cancelAnimationFrame(paneResizeFrameRef.current);
    };
  }, [flushPaneResize]);

  return (
    <div className="app">
      <SidebarPane
        theme={theme}
        toggleTheme={toggleTheme}
        onNewLocalProject={() => void handleSelectDir()}
        onAddRemoteServer={handleAddRemoteServer}
        onConnectServer={handleConnectServer}
        onOpenServerTerminal={(server) => void handleOpenServerTerminal(server)}
        onAddRemoteProjectForServer={(server) => void handleAddRemoteProjectForServer(server)}
        onWslConnect={(distro) => void connectWslDistro(distro)}
        onAddWslProject={(distro) => void addWslProject(distro)}
      />

      <LeftPaneResizer onMouseDown={onLeftPaneResizerDown} />

      {/* Middle: tabs + terminal */}
      <TerminalPane theme={theme} onShowRemote={() => setShowRemote(true)} onShowModels={() => setShowModelConfig(true)} />

      <RightPaneResizer onMouseDown={onRightPaneResizerDown} />

      <ViewerPane />

      <OnboardingDialog
        open={showOnboarding}
        onConfigureModel={() => setShowModelConfig(true)}
        onAddLocalProject={handleSelectDir}
        onConnectRemote={() => setShowRemote(true)}
        onSkip={skipOnboarding}
        onComplete={completeOnboarding}
      />
      {modelConfigOpen && <ModelConfigDialog onClose={closeModelConfig} />}
      <EmployeeDialog />
      {/* pi agent auto-install progress — main-driven, self-contained. */}
      <PiInstallDialog />
      {showRemote && <RemoteDialog onClose={() => setShowRemote(false)} />}
      {showRemotePicker && pickerTargetRef.current && (
        <RemoteDirPicker
          target={pickerTargetRef.current}
          onClose={() => { setShowRemotePicker(false); pickerTargetRef.current = null; }}
        />
      )}

      {/* Toast notification */}
      <RemoteLoginDialogHost />
      <ToastHost />
      <ConfirmHost />
      <FailureCenter />
      <BusyPill />
      <UpdateBanner />
    </div>
  );
}
