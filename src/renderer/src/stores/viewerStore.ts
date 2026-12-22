// Right-pane viewer state: the open file, follow settings, and their flags.
// openFile lives here as a store action so tree clicks and auto-follow share
// one race-safe seam (seq-guarded, latest-wins). The counters are module-level
// (like treeReqSeq) — they are not reactive state.
import { create } from "zustand";
import { useTasksStore } from "./tasksStore";
import { useTabsStore } from "./tabsStore";
import { useTreeStore, treeRevealPathOf } from "./treeStore";
import { useUiStore } from "./uiStore";
import { useLayoutStore } from "./layoutStore";
import { targetOfOrigin, type RemoteProfileTarget, type TargetRef, type WslProfileTarget } from "./remote-target";
import type { CurrentFile } from "../FileViewer";
import type { AutoFollowSettings } from "./types";

/** Task key for "a file read is in flight" (viewer store + ViewerPane + FileViewer). */
export const VIEWER_TASK = "viewer:open";
/** Task key for an explicit refresh. Separate from VIEWER_TASK on purpose:
 *  ViewerPane renders VIEWER_TASK as a full "读取中…" placeholder, which would
 *  blank the preview (and lose scroll position) on every refresh. The refresh
 *  task only drives the button's spinner; it is still registry-managed, so the
 *  wait is bounded (no eternal spinner) and offers retry. */
export const VIEWER_REFRESH_TASK = "viewer:refresh";

/** Module-level open sequencing: every open gets a number; only the latest
 *  may render. `manualSeq` marks an in-flight MANUAL open so auto-follow
 *  stands down until it settles (a follow read must never clobber a manual
 *  open, and vice versa). */
const openReq = { seq: 0, manualSeq: null as number | null };

/** True while a manual open is in flight — consulted by the viewer's
 *  auto-follow debounce (which stays out of the store). */
export const isManualOpenPending = (): boolean => openReq.manualSeq !== null;

/** Write-tool race: auto-follow fires when pi's toolCall is recorded in the
 *  session JSONL, possibly BEFORE a just-created file exists on disk
 *  (ENOENT locally, "No such file" over SFTP). Only those are worth retrying;
 *  a permission/unreachable error should fail fast, not stall ~1s. */
function isRetryableReadError(error: string): boolean {
  return error.includes("ENOENT") || error.includes("No such file");
}

interface ViewerState {
  currentFile: CurrentFile | null;
  /** Right-pane mode: file viewer or changes/version-compare panel. */
  viewerMode: "viewer" | "changes";
  setViewerMode: (mode: "viewer" | "changes") => void;
  /** File to focus when the changes panel opens (e.g. the file in the viewer). */
  changesFocusPath: string | null;
  setChangesFocusPath: (path: string | null) => void;
  followCfg: AutoFollowSettings;
  followDegraded: boolean;
  setCurrentFile: (file: CurrentFile | null) => void;
  setFollowCfg: (cfg: AutoFollowSettings | ((prev: AutoFollowSettings) => AutoFollowSettings)) => void;
  setFollowDegraded: (v: boolean) => void;
  /** Open a file (relative to the tree origin) into the viewer. `followed`
   *  marks auto-follow opens (retried on ENOENT, never clobbering a manual
   *  open). Resolves reads against the TREE's origin, not the active tab. */
  openFile: (relPath: string, followed: boolean, originOverride?: { tabId?: string; remote?: RemoteProfileTarget; wsl?: WslProfileTarget; rootPath?: string }) => Promise<void>;
  /** Re-read the CURRENTLY SHOWN file from where it was ORIGINALLY opened
   *  (tab / profile / preview root recorded on the file itself), updating the
   *  preview in place. Refresh must not re-resolve against the tree origin or
   *  the active tab: the user may have switched either since opening. Keeps
   *  the `followed` pin (a manual refresh never unpins auto-follow). */
  refreshFile: () => Promise<void>;
}

export const useViewerStore = create<ViewerState>()((set, get) => ({
  currentFile: null,
  followCfg: { enabled: true, followReads: true },
  followDegraded: false,
  viewerMode: "viewer",
  setViewerMode: (mode) => set({ viewerMode: mode }),
  changesFocusPath: null,
  setChangesFocusPath: (path) => set({ changesFocusPath: path }),
  setCurrentFile: (currentFile) => set({ currentFile }),
  setFollowCfg: (cfg) =>
    set((s) => ({ followCfg: typeof cfg === "function" ? (cfg as (prev: AutoFollowSettings) => AutoFollowSettings)(s.followCfg) : cfg })),
  setFollowDegraded: (followDegraded) => set({ followDegraded }),

  openFile: async (relPath, followed, originOverride) => {
    const tabs = useTabsStore.getState();
    const origin = useTreeStore.getState().treeOrigin;
    // Precedence: an explicit caller target (chat link / follow event) wins;
    // then the tree origin — which may be a connection PROFILE with no tab;
    // then the active tab.
    const explicit = !!originOverride && !!(originOverride.tabId || originOverride.remote || originOverride.wsl);
    const target: TargetRef | undefined = explicit
      ? { tabId: originOverride!.tabId, remote: originOverride!.remote, wsl: originOverride!.wsl }
      : targetOfOrigin(origin) ?? tabs.activeTab ?? undefined;
    const tabId = typeof target === "string" ? target : origin?.tabId;
    const remote = originOverride?.remote ?? origin?.remote;
    const wslProfile = originOverride?.wsl ?? origin?.wsl;
    const rootPath = originOverride?.rootPath ?? origin?.rootPath;
    const seq = ++openReq.seq;
    if (!followed) openReq.manualSeq = seq;
    // The wait is a TASK, not a boolean: it cannot be forgotten, it says how
    // long it has been waiting, and it offers a retry (docs/robustness-plan.md
    // B1/B3). The read itself is bounded too (preload channel deadline +
    // main-side SFTP op-guard), so this cannot become an eternal spinner.
    const tasks = useTasksStore.getState();
    tasks.begin(VIEWER_TASK, {
      label: "读取中…",
      restart: true,
      retry: () => void get().openFile(relPath, followed, originOverride),
    });
    try {
      let res = await window.api.file.read(target, relPath, rootPath);
      // Write-tool race: auto-follow fires when pi's toolCall is recorded in
      // the session JSONL, possibly BEFORE a just-created file exists on disk
      // (ENOENT). Retry briefly so the viewer lands on the real content.
      if (followed && res.error && isRetryableReadError(res.error) && seq === openReq.seq) {
        for (let attempt = 0; attempt < 4 && seq === openReq.seq; attempt++) {
          await new Promise((r) => setTimeout(r, 250));
          res = await window.api.file.read(target, relPath, rootPath);
          if (!res.error) break;
        }
      }
      if (seq !== openReq.seq) return; // a newer request already won
      if (res.error) {
        if (followed) return; // don't clobber the current view for a follow miss
        // Stale tree row (file deleted/moved): refresh the listing at its
        // origin so the dead row disappears, then show a clear error pane.
        void useTreeStore.getState().refresh();
        set({
          currentFile: {
            path: relPath,
            content: res.content,
            bytes: res.bytes,
            isBinary: false,
            followed: false,
            error: res.error,
            tabId,
            remote,
            wsl: wslProfile,
            rootPath,
            source: tabs.isRemote ? "remote" : "local",
            sourceLabel: tabs.isRemote ? `${tabs.remoteLabel}${tabs.remoteDir ? `:${tabs.remoteDir}` : ""}` : tabs.cwd,
          },
        });
        // Opening a file always reveals the viewer, even if the user had
        // collapsed it (a click means they want to see the content).
        useLayoutStore.getState().setViewerCollapsed(false);
        return;
      }
      set({
        currentFile: {
          path: relPath,
          content: res.content,
          bytes: res.bytes,
          isBinary: res.isBinary,
          image: res.image,
          document: res.document,
          truncated: res.truncated,
          followed,
          tabId,
          remote,
          wsl: wslProfile,
          rootPath,
          source: tabs.isRemote ? "remote" : "local",
          sourceLabel: tabs.isRemote ? `${tabs.remoteLabel}${tabs.remoteDir ? `:${tabs.remoteDir}` : ""}` : tabs.cwd,
        },
      });
      // Opening a file always reveals the viewer, even if the user had
      // collapsed it (a click means they want to see the content).
      useLayoutStore.getState().setViewerCollapsed(false);
      // Highlight the file in the left tree (expand ancestors so it's
      // visible) — the user must know which file the preview shows.
      // 树寻址翻译：远程/WSL 树的节点是绝对 linux 路径，聊天链接解析出的
      // 相对路径要先拼上树的根（见 treeRevealPathOf）。
      const treePath = treeRevealPathOf(
        relPath,
        useTreeStore.getState().treeOrigin,
        useTabsStore.getState().remoteDir,
      );
      void useTreeStore.getState().revealPath(treePath);
      useTreeStore.getState().setPreviewPath(treePath);
    } catch (error) {
      if (seq === openReq.seq) {
        useUiStore.getState().showToast(error instanceof Error ? error.message : "读取文件失败", "err", {
          failure: true,
          retry: () => void get().openFile(relPath, followed, originOverride),
        });
      }
    } finally {
      if (openReq.manualSeq === seq) openReq.manualSeq = null;
      // Only the newest request owns the task (a superseded read must not clear
      // the spinner of the one that replaced it).
      if (seq === openReq.seq) useTasksStore.getState().settle(VIEWER_TASK);
    }
  },

  refreshFile: async () => {
    const cur = get().currentFile;
    if (!cur) return;
    // Re-read from the file's OWN origin, exactly as it was opened — including
    // the preview root — so a refresh can never hop to another project.
    const target: TargetRef | undefined = cur.remote ? { remote: cur.remote } : cur.wsl ? { wsl: cur.wsl } : cur.tabId;
    const seq = ++openReq.seq;
    openReq.manualSeq = seq;
    const tasks = useTasksStore.getState();
    tasks.begin(VIEWER_REFRESH_TASK, {
      label: "刷新中…",
      restart: true,
      retry: () => void get().refreshFile(),
    });
    try {
      const res = await window.api.file.read(target, cur.path, cur.rootPath);
      if (seq !== openReq.seq) return; // a newer request already won
      if (res.error) {
        // The file vanished (or the channel broke): keep showing what we have,
        // surface the failure as a toast instead of clobbering the preview.
        useUiStore.getState().showToast(res.error.includes("ENOENT") ? "文件已不存在（可能已被移动或删除）" : `刷新失败：${res.error}`, "err");
        return;
      }
      set({
        // Rebuilt field-by-field, NOT spread from `cur`: a refresh that succeeds
        // must also CLEAR a previous read's `error` (the retry path), and stale
        // fields must never leak through.
        currentFile: {
          path: cur.path,
          content: res.content,
          bytes: res.bytes,
          isBinary: res.isBinary,
          image: res.image,
          document: res.document,
          truncated: res.truncated,
          // Keep the pin: refresh is the user re-reading, not a follow event.
          followed: cur.followed,
          tabId: cur.tabId,
          remote: cur.remote,
          wsl: cur.wsl,
          rootPath: cur.rootPath,
          source: cur.source,
          sourceLabel: cur.sourceLabel,
        },
      });
    } catch (error) {
      if (seq === openReq.seq) {
        useUiStore.getState().showToast(error instanceof Error ? error.message : "刷新文件失败", "err", {
          failure: true,
          retry: () => void get().refreshFile(),
        });
      }
    } finally {
      if (openReq.manualSeq === seq) openReq.manualSeq = null;
      if (seq === openReq.seq) useTasksStore.getState().settle(VIEWER_REFRESH_TASK);
    }
  },
}));

export type { AutoFollowSettings };
