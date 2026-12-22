// Right pane: the editable file viewer + auto-follow. Subscribes only to the
// viewer slice (plus tab context for the badge/save target and layout for the
// pane width). Auto-follow lives here end-to-end: it consumes main's
// file:autofollow events, debounces them, and routes through the viewer
// store's race-safe openFile action.
import { hasModalScope } from "../components/modal-scope";
import { useCallback, useEffect, useRef, useState } from "react";
import FileViewer, { type CurrentFile } from "../FileViewer";
import { useTabsStore } from "../stores/tabsStore";
import { useTreeStore } from "../stores/treeStore";
import { useUiStore } from "../stores/uiStore";
import { useViewerStore, isManualOpenPending, VIEWER_TASK } from "../stores/viewerStore";
import { useTask } from "../stores/tasksStore";
import { ChangesView } from "./ChangesView";
import { useLayoutStore } from "../stores/layoutStore";
import { resolvedRightWidth, resolvedSidebarWidth, sidebarIsRail } from "./layout-columns";
import { Icon } from "../components/Icon";
import { createPortal } from "react-dom";
import { FileContextMenu } from "../FileDialogs";

/** How often a remote/WSL tree is re-listed while it is the shown origin.
 *  Above the main process's 5s remote-file TTL so most ticks reuse its cache
 *  instead of paying an SFTP round trip; a server has no fs.watch. */
const REMOTE_TREE_POLL_MS = 6000;

export function ViewerPane() {
  const currentFile = useViewerStore((s) => s.currentFile);
  // Waiting state comes from the task registry (task phase replaces the old
  // hand-set `fileLoading` boolean).
  const viewerTask = useTask(VIEWER_TASK);
  const fileLoading = viewerTask?.phase === "running" || viewerTask?.phase === "stalled";
  const followCfg = useViewerStore((s) => s.followCfg);
  const setFollowCfg = useViewerStore((s) => s.setFollowCfg);
  const followDegraded = useViewerStore((s) => s.followDegraded);
  const setFollowDegraded = useViewerStore((s) => s.setFollowDegraded);
  const openFile = useViewerStore((s) => s.openFile);
  const viewerMode = useViewerStore((s) => s.viewerMode);
  const setViewerMode = useViewerStore((s) => s.setViewerMode);
  const changesFocusPath = useViewerStore((s) => s.changesFocusPath);
  const setChangesFocusPath = useViewerStore((s) => s.setChangesFocusPath);
  const activeTab = useTabsStore((s) => s.activeTab);
  const isRemote = useTabsStore((s) => s.isRemote);
  const remoteLabel = useTabsStore((s) => s.remoteLabel);
  const rightWidth = useLayoutStore(resolvedRightWidth);
  const viewerCollapsed = useLayoutStore((s) => s.viewerCollapsed);
  const viewerFullscreen = useLayoutStore((s) => s.viewerFullscreen);
  const toggleViewerFullscreen = useLayoutStore((s) => s.toggleViewerFullscreen);
  const toggleViewer = useLayoutStore((s) => s.toggleViewer);
  // 全屏覆盖层要从侧栏右边开始，所以要读侧栏的**有效**宽度与是否图标轨。
  const sidebarWidth = useLayoutStore(resolvedSidebarWidth);
  const sidebarRail = useLayoutStore(sidebarIsRail);
  /** 宽度算出来是 0（窗口放不下预览）时，按收起处理：内容不排版、不绘制。 */
  const hidden = viewerCollapsed || (!viewerFullscreen && rightWidth === 0);
  const wasCollapsedRef = useRef(viewerCollapsed);

  const [followSettingsState, setFollowSettingsState] = useState<"loading" | "ready" | "error">("loading");
  const [followMenuOpen, setFollowMenuOpen] = useState(false);
  const [pathMenu, setPathMenu] = useState<{ x: number; y: number } | null>(null);
  const fileName = currentFile?.path.replace(/\\/g, "/").split("/").pop();
  const basePath = currentFile?.rootPath ?? currentFile?.remote?.path ?? currentFile?.wsl?.path ?? currentFile?.sourceLabel ?? "";
  const fullPath = currentFile ? (/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(currentFile.path) ? currentFile.path : `${basePath.replace(/[\\/]$/, "")}/${currentFile.path}`) : "";
  const revealFile = async () => {
    if (!currentFile) return;
    try {
      const result = await window.api.file.reveal({ tabId: currentFile.tabId, remote: currentFile.remote, wsl: currentFile.wsl, rootPath: currentFile.rootPath, relPath: currentFile.path });
      if (!result.ok) useUiStore.getState().showToast(result.error, "err");
    } catch (error) {
      useUiStore.getState().showToast(error instanceof Error ? error.message : "无法打开所在位置", "err");
    }
  };

  // 收起/展开的几何变化现在是**一次**的（没有宽度动画），中间面板的
  // ResizeObserver 会在那一帧之后自己 fit 一次 —— 这里不再手动补发 `resize`
  // （那会在 180ms 后再触发一轮与本次无关的重排）。保留 ref 只是为了记住
  // 上一次状态，将来若真要加过渡不必重新引入。
  useEffect(() => {
    wasCollapsedRef.current = viewerCollapsed;
  }, [viewerCollapsed]);

  // 全屏预览的退出键。对话框叠加层开着时 Esc 归它（它是阻塞式的一次性帧）。
  useEffect(() => {
    if (!viewerFullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (hasModalScope()) return;
      useLayoutStore.getState().setViewerFullscreen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewerFullscreen]);

  // Refs so the stable auto-follow listener never reads stale closures.
  const currentFileRef = useRef<CurrentFile | null>(null);
  const followCfgRef = useRef(followCfg);
  const followTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    currentFileRef.current = currentFile;
    followCfgRef.current = followCfg;
  });

  // Load persisted auto-follow settings once.
  useEffect(() => {
    let alive = true;
    window.api.settings
      .get()
      .then((s) => {
        if (!alive) return;
        setFollowCfg(s.autoFollow);
        setFollowSettingsState("ready");
      })
      .catch(() => {
        // Load failed: keep UI usable; user toggles will persist (merged with
        // whatever is on disk) once they act.
        if (alive) setFollowSettingsState("error");
      });
    return () => {
      alive = false;
    };
  }, [setFollowCfg]);

  // Persist on change (never during the initial load, to avoid clobbering
  // stored values with defaults).
  useEffect(() => {
    if (followSettingsState === "loading") return;
    void window.api.settings.set({ autoFollow: followCfg }).catch(() => {
      /* persistence is best-effort */
    });
  }, [followCfg, followSettingsState]);

  const handleFollowChange = useCallback(
    (patch: Partial<typeof followCfg>) => {
      setFollowCfg((prev) => ({ ...prev, ...patch }));
    },
    [setFollowCfg],
  );

  // Trailing debounce + latest-wins sequencing: a burst of follow events
  // (e.g. session-resume replay) collapses to the last file, and a stale
  // in-flight read can never overwrite a newer one.
  const scheduleFollow = useCallback((path: string) => {
    if (followTimer.current) clearTimeout(followTimer.current);
    followTimer.current = setTimeout(() => {
      // Re-verify at fire time — the user may have acted during the debounce.
      if (!followCfgRef.current.enabled) return;
      if (isManualOpenPending()) return; // a manual open is in flight
      const cur = currentFileRef.current;
      if (cur && !cur.followed) return; // now pinned by a manual open
      void useViewerStore.getState().openFile(path, true);
    }, 180);
  }, []);

  // Keep the file tree in sync with pi's writes: newly created files must
  // appear and deleted/moved ones must vanish, or stale rows linger and
  // clicking them yields ENOENT. Refreshes at the tree's ORIGIN so previews
  // of other projects are never clobbered by the active tab's activity.
  // Debounced; remote/WSL listings and previews are skipped (they would
  // churn or target the wrong project).
  const treeRefreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleTreeRefresh = useCallback(() => {
    const ts = useTreeStore.getState();
    const origin = ts.treeOrigin;
    if (!origin || origin.isRemote || origin.rootPath) return;
    if (treeRefreshTimer.current) clearTimeout(treeRefreshTimer.current);
    treeRefreshTimer.current = setTimeout(() => {
      treeRefreshTimer.current = null;
      void ts.refresh();
    }, 400);
  }, []);

  // A tab switch makes any pending auto-follow open's context stale.
  useEffect(() => {
    if (followTimer.current) clearTimeout(followTimer.current);
  }, [activeTab, isRemote]);

  // Remote/WSL trees have NO fs.watch — the session JSONL lives on the
  // server, so the local auto-follow watcher never fires and pi-created files
  // stayed invisible in the sidebar until a manual refresh. Poll the shown
  // origin instead: the store no-ops for local/preview origins and respects
  // the main process's 5s remote-file TTL, so each tick costs at most one
  // SFTP/UNC listing per directory. Skipped while the window is hidden.
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void useTreeStore.getState().pollRemote();
    }, REMOTE_TREE_POLL_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const off = window.api.onAutoFollow(({ path, kind, tabId }) => {
      // The preview is workbench state. Ignore a watcher seed/event from a
      // session that has ceased to be active while it was in flight.
      if (tabId && tabId !== useTabsStore.getState().activeTab) return;
      // Preview mode: the tree+viewer show another project; the active tab's
      // pi activity must not hijack them.
      if (useTreeStore.getState().treeOrigin?.rootPath) return;
      const cfg = followCfgRef.current;
      if (!cfg.enabled) return;
      if (kind === "read" && !cfg.followReads) return;
      const cur = currentFileRef.current;
      // Pin: a manually opened file is never yanked away by auto-follow.
      if (cur && !cur.followed) return;
      // Dedup: a read of the currently displayed file changes nothing.
      if (cur && cur.path === path && kind === "read") return;
      // Writes create/mutate files — refresh the tree so new files show up
      // and deleted ones disappear (stale rows currently yield ENOENT).
      if (kind === "write") scheduleTreeRefresh();
      scheduleFollow(path);
    });
    const offStatus = window.api.onAutoFollowStatus((status) => {
      if (status.ok) {
        setFollowDegraded(false);
        return;
      }
      setFollowDegraded(true);
      useUiStore.getState().showToast("自动跟随已降级：会话日志格式不兼容", "err");
    });
    return () => {
      off();
      offStatus();
    };
    // No isRemote guard here: main stops the watcher before activating a remote
    // tab, and IPC ordering guarantees pending follow events arrive first.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scheduleFollow, scheduleTreeRefresh, setFollowDegraded]);

  const handleFileSaved = useCallback(
    async (path: string) => {
      await useTreeStore.getState().refresh();
      await useViewerStore.getState().openFile(path, false);
    },
    [],
  );

  return (
    <aside
      className={`viewer${hidden ? " collapsed" : ""}${viewerFullscreen ? " fullscreen" : ""}`}
      /* 预览为右侧浮层：打开、关闭或拖宽均不改变聊天区的 flex 几何。 */
      style={{
        width: hidden ? 0 : rightWidth,
        // 全屏时不再占 flex 列，改成覆盖在中栏上（侧栏仍然可见）。
        ...(viewerFullscreen ? { left: sidebarWidth + (sidebarRail ? 0 : 5) } : null),
      }}
    >
      <div
        className="viewer-header"
        onDoubleClick={(e) => {
          // 双击标题栏（不是按钮）＝ 全屏/退出全屏，与工具条按钮同一个动作。
          if ((e.target as HTMLElement).closest("button")) return;
          if (!hidden) toggleViewerFullscreen();
        }}
      >
        <button className="viewer-toggle" onClick={toggleViewer} title={viewerCollapsed ? "展开预览" : "收起预览"} aria-label={viewerCollapsed ? "展开预览" : "收起预览"}>
          <span className="viewer-toggle-icon">{viewerCollapsed ? "❮" : "❯"}</span>
        </button>
        {!hidden && (
          <button
            className="viewer-toggle viewer-fullscreen-btn"
            onClick={toggleViewerFullscreen}
            title={viewerFullscreen ? "退出全屏（Esc）" : "全屏预览（Esc 退出）"}
            aria-label={viewerFullscreen ? "退出全屏" : "全屏预览"}
          >
            <Icon name={viewerFullscreen ? "minimize" : "maximize"} />
          </button>
        )}
        {!hidden && (
          <div className="viewer-modes" role="tablist">
            <button
              className={`viewer-mode${viewerMode === "viewer" ? " active" : ""}`}
              onClick={() => setViewerMode("viewer")}
              title="文件查看器"
            >查看</button>
            <button
              className={`viewer-mode${viewerMode === "changes" ? " active" : ""}`}
              onClick={() => {
                setViewerMode("changes");
                // 变更面板默认聚焦当前查看器打开的文件。
                setChangesFocusPath(useViewerStore.getState().currentFile?.path ?? null);
              }}
              title="当前文件的变更与版本对比"
            >变更</button>
          </div>
        )}
        {!hidden && viewerMode === "viewer" && <span className="viewer-path" title={fullPath} onContextMenu={(event) => {
          if (!currentFile) return;
          event.preventDefault();
          setPathMenu({ x: event.clientX, y: event.clientY });
        }}>{fileName ?? "（未选择文件）"}</span>}
        {pathMenu && currentFile && createPortal(<FileContextMenu x={pathMenu.x} y={pathMenu.y} onClose={() => setPathMenu(null)} items={[
          { label: "打开文件所在位置", icon: "folder", onSelect: () => void revealFile() },
        ]} />, document.body)}
        {!hidden && viewerMode === "viewer" && <div className="viewer-meta">
          <div className="viewer-follow-wrap">
            <button
              className={`viewer-follow-btn${followCfg.enabled ? "" : " off"}${followDegraded ? " degraded" : ""}`}
              title={followCfg.enabled ? "自动跟随：开启（点击设置）" : "自动跟随：已关闭（点击设置）"}
              onClick={() => setFollowMenuOpen((v) => !v)}
            >
              {followDegraded ? "跟随 ⚠" : followCfg.enabled ? "跟随 ●" : "跟随 ○"}
            </button>
            {followMenuOpen && (
              <>
                <div className="viewer-follow-overlay" onClick={() => setFollowMenuOpen(false)} />
                <div className="viewer-follow-menu">
                  <label className="follow-option">
                    <input
                      type="checkbox"
                      checked={followCfg.enabled}
                      onChange={(e) => handleFollowChange({ enabled: e.target.checked })}
                    />
                    <span>自动跟随（AI 操作文件时自动显示）</span>
                  </label>
                  <label className={`follow-option${followCfg.enabled ? "" : " disabled"}`}>
                    <input
                      type="checkbox"
                      checked={followCfg.followReads}
                      disabled={!followCfg.enabled}
                      onChange={(e) => handleFollowChange({ followReads: e.target.checked })}
                    />
                    <span>跟随读操作（read 工具）</span>
                  </label>
                  {followDegraded && (
                    <div className="follow-degraded">⚠ 会话日志格式不兼容，自动跟随已失效</div>
                  )}
                </div>
              </>
            )}
          </div>
          {currentFile?.source && (
            <span className={`viewer-badge viewer-badge-${currentFile.source}`} title={currentFile.sourceLabel}>
              {currentFile.source === "remote" ? `远程 · ${remoteLabel || "remote"}` : "本地"}
            </span>
          )}
          {currentFile?.followed && <span className="viewer-auto">自动跟随</span>}
        </div>}
      </div>
      {!hidden && viewerMode === "viewer" && (
        <FileViewer
          file={currentFile}
          loading={fileLoading}
          tabId={activeTab ?? undefined}
          onSaved={handleFileSaved}
          onToast={(msg, type) => useUiStore.getState().showToast(msg, type)}
        />
      )}
      {!hidden && viewerMode === "changes" && (
        <ChangesView
          tabId={activeTab ?? ""}
          focusPath={changesFocusPath}
          onFocusPathHandled={() => setChangesFocusPath(null)}
        />
      )}
    </aside>
  );
}
