// Left pane: project/session sidebar + file tree, plus the context menus and
// prompt/confirm dialogs those rows own. Subscribes only to sessions/tree
// slices (plus tab context for active-state); App stays out of the render
// path for every sidebar change.
//
// Cross-pane events (open a session → create a tab, open a file → viewer)
// route through store actions (sessionsStore.openSession, viewerStore.openFile)
// instead of App callbacks. The only props are the theme and the four dialog
// openers that belong to App's dialog suite.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { FileContextMenu, PromptDialog, ConfirmDialog } from "../FileDialogs";
import { sortFileNodes, useTreeStore } from "../stores/treeStore";
import { canRevealInExplorer } from "./reveal-in-explorer";
import { isLocalProjectActive as isLocalProjectActiveOf, isRemoteProjectActive as isRemoteProjectActiveOf } from "./sidebar-active";
import type { TabInfo } from "../stores/types";
import {
  useSessionsStore,
  needsHydration,
  sessionLabel,
  remoteSessionCacheKey,
  buildRemoteKey,
} from "../stores/sessionsStore";
import { groupRemoteServers } from "../stores/remote-servers";
// 员工区（ADR 0033）：列表 + 新对话 + 数据目录 + 删除；新建入口在区头。
import { EmployeesSection } from "./EmployeesSection";
import { targetOfOrigin } from "../stores/remote-target";
import { useRemoteStore } from "../stores/remoteStore";
import { wslDotFor, useWslStore } from "../stores/wslStore";
import { useTabsStore } from "../stores/tabsStore";
import { useViewerStore } from "../stores/viewerStore";
import { useUiStore } from "../stores/uiStore";
import { useLayoutStore } from "../stores/layoutStore";
import { SIDEBAR_RAIL, sidebarIsRail } from "./layout-columns";
import { Icon, type IconName } from "../components/Icon";
import { useOverlayDismiss } from "../components/overlay-dismiss";
import { frameFor, readSavedSplit, splitFromPointer, SPLIT_DEFAULT, type SplitFrame } from "./sidebar-split";
import { isRepeatedTreeToggle, type LastTreeToggle } from "./tree-toggle";
import type {
  FileNode,
  ProjectGroup,
  SessionItem,
  WslConnectionGroup,
  RemoteHydrationState,
  RemoteServerGroup,
} from "../stores/types";

type Updater<T> = T | ((prev: T) => T);

interface SidebarPaneProps {
  theme: "dark" | "light";
  toggleTheme: () => void;
  onNewLocalProject: () => void;
  onAddRemoteServer: () => void;
  onConnectServer: (server: RemoteServerGroup) => Promise<boolean> | void;
  onOpenServerTerminal: (server: RemoteServerGroup) => void;
  onAddRemoteProjectForServer: (server: RemoteServerGroup) => void;
  onWslConnect: (distro: string) => void;
  onAddWslProject: (distro: string) => void;
}

export function SidebarPane({ theme, toggleTheme, onNewLocalProject, onAddRemoteServer, onConnectServer, onOpenServerTerminal, onAddRemoteProjectForServer, onWslConnect, onAddWslProject }: SidebarPaneProps) {
  // --- Tab context (drives active states) ---
  const isRemote = useTabsStore((s) => s.isRemote);
  const cwd = useTabsStore((s) => s.cwd);
  const remoteDir = useTabsStore((s) => s.remoteDir);
  const setRemoteDir = useTabsStore((s) => s.setRemoteDir);
  const setIsRemote = useTabsStore((s) => s.setIsRemote);
  const setCwd = useTabsStore((s) => s.setCwd);
  const setRemoteLabel = useTabsStore((s) => s.setRemoteLabel);
  const setActiveTab = useTabsStore((s) => s.setActiveTab);
  const activeTab = useTabsStore((s) => s.activeTab);
  const tabs = useTabsStore((s) => s.tabs);

  // --- File tree slice ---
  const tree = useTreeStore((s) => s.tree);
  const expanded = useTreeStore((s) => s.expanded);
  const setExpanded = useTreeStore((s) => s.setExpanded);
  const fileTreeStatus = useTreeStore((s) => s.fileTreeStatus);
  const fileTreeError = useTreeStore((s) => s.fileTreeError);
  const treeOrigin = useTreeStore((s) => s.treeOrigin);

  // --- Sessions / projects slice ---
  const projects = useSessionsStore((s) => s.projects);
  const projectSessions = useSessionsStore((s) => s.projectSessions);
  const setProjectSessions = useSessionsStore((s) => s.setProjectSessions);
  const projectLoading = useSessionsStore((s) => s.projectLoading);
  const projectSessionStatus = useSessionsStore((s) => s.projectSessionStatus);
  const projectErrors = useSessionsStore((s) => s.projectErrors);
  const projectDiagnostics = useSessionsStore((s) => s.projectDiagnostics);
  const remoteSessions = useSessionsStore((s) => s.remoteSessions);
  const remoteHistory = useSessionsStore((s) => s.remoteHistory);
  const setRemoteSessions = useSessionsStore((s) => s.setRemoteSessions);
  const remoteHydration = useSessionsStore((s) => s.remoteHydration);
  const remoteConnectionStatus = useRemoteStore((s) => s.byKey);
  // WSL dot inputs: main's running poll + renderer-side connect lifecycle.
  const wslDistroRunning = useWslStore((s) => s.distroRunning);
  const wslConnecting = useWslStore((s) => s.connecting);
  const wslLastErrors = useWslStore((s) => s.lastError);
  const setRemoteHydration = useSessionsStore((s) => s.setRemoteHydration);
  const expandedProjects = useSessionsStore((s) => s.expandedProjects);
  const selectedSessions = useSessionsStore((s) => s.selectedSessions);
  const setSelectedSessions = useSessionsStore((s) => s.setSelectedSessions);
  // Stable store actions (never recreated) — passing these directly keeps the
  // memoized Sidebar/sections from re-rendering on every session poll.
  const openSession = useSessionsStore((s) => s.openSession);
  const openRemoteSession = useSessionsStore((s) => s.openRemoteSession);
  const deleteSession = useSessionsStore((s) => s.deleteSession);
  const selectAllSessions = useSessionsStore((s) => s.selectAllSessions);
  const toggleSessionSelect = useSessionsStore((s) => s.toggleSessionSelect);

  // --- Viewer slice (openFile for tree clicks; currentFile for rename) ---
  const openFile = useViewerStore((s) => s.openFile);

  // --- Layout (hydration toast position) ---
  const rightWidth = useLayoutStore((s) => s.rightWidth);
  const viewerCollapsed = useLayoutStore((s) => s.viewerCollapsed);
  const leftWidth = useLayoutStore((s) => s.leftWidth);
  // 侧栏图标轨（Ctrl+B / 窄屏自动收起）：几何判据在 layout-columns，这里只读结果。
  const rail = useLayoutStore(sidebarIsRail);
  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar);

  // --- Local state owned by this pane ---
  const [sidebarSplit, setSidebarSplit] = useState(() => {
    try {
      return readSavedSplit(localStorage.getItem("pipi-sidebar-split"));
    } catch {
      return SPLIT_DEFAULT;
    }
  }); // % for the session list (the file tree gets the rest)
  // 当前项目文件 collapsed to its label row. Pane-local like the split, and
  // persisted for the same reason: a layout the user chose outlives the window.
  const [treeCollapsed, setTreeCollapsed] = useState(() => {
    try {
      return localStorage.getItem("pipi-tree-collapsed") === "1";
    } catch {
      return false;
    }
  });
  const sidebarRef = useRef<HTMLDivElement>(null);
  const sideTopRef = useRef<HTMLDivElement>(null);
  const sideBottomRef = useRef<HTMLDivElement>(null);
  const [treeCtx, setTreeCtx] = useState<{ x: number; y: number; node: FileNode | null } | null>(null);
  const [filePrompt, setFilePrompt] = useState<{ kind: "file" | "dir" | "rename"; title: string; node: FileNode | null } | null>(null);
  const [fileConfirm, setFileConfirm] = useState<{ node: FileNode } | null>(null);
  const fsBusyRef = useRef(false); // guards overlapping fs mutations
  const [ctxMenuSession, setCtxMenuSession] = useState<{ session: SessionItem; project?: ProjectGroup } | null>(null);
  const [ctxMenuPos, setCtxMenuPos] = useState({ x: 0, y: 0 });
  // The project the row belongs to travels with the rename: for SSH/WSL rows it
  // IS the target (which server / distro owns the file); for local rows it is
  // undefined and main uses the local path.
  const [renameTarget, setRenameTarget] = useState<{ session: SessionItem; project?: ProjectGroup } | null>(null);
  const [renameValue, setRenameValue] = useState("");
  // Rename dialog: dismiss on a press AND release on the backdrop (a drag from the
  // input out of the dialog used to close it while typing — overlay-dismiss.ts).
  // Declared next to `setRenameTarget` it closes over: the hook reads its callback
  // only from event handlers, but keeping the pair together removes the TDZ trap.
  const overlayDismiss = useOverlayDismiss(() => setRenameTarget(null));

  // --- Remote hydration: main's background hydration → per-project caches ---
  useEffect(() => {
    const off = window.api.session.onRemoteUpdated(({ tabId, remoteKey, remoteCwd, sessions, hydratedCount, totalCount }) => {
      // Which server this event belongs to: the connection profile when main
      // knows it (tab-independent), else the emitting tab (WSL).
      const cacheId = remoteKey ?? tabId;
      setRemoteSessions((prev) => {
        if (!cacheId) return prev;
        const agentDir = projects.find((p) => p.type === "remote" && p.path === remoteCwd && buildRemoteKey(p.host, p.user, p.port, p.agentDir) === remoteKey)?.agentDir
          ?? tabs.find((t) => t.id === tabId)?.remoteAgentDir
          ?? "";
        return { ...prev, [remoteSessionCacheKey(cacheId, remoteCwd, agentDir)]: sessions as SessionItem[] };
      });
      setProjectSessions((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const project of projects) {
          if (project.path !== remoteCwd || !project.id) continue;
          if (project.type === "wsl") {
            // WSL projects have no remoteKey; match the emitting tab via distro.
            const matchesTab = !!tabId && tabs.some((t) => t.id === tabId && t.isWsl && t.wslDistro === project.distro);
            if (matchesTab) {
              next[project.id] = sessions as SessionItem[];
              changed = true;
            }
          } else if (project.type === "remote") {
            if (!project.host || !project.user) continue;
            const projectRemoteKey = buildRemoteKey(project.host, project.user, project.port, project.agentDir);
            const matches = remoteKey
              ? projectRemoteKey === remoteKey
              : !!tabId && tabs.some((t) => t.id === tabId && t.isRemote && t.remoteKey === projectRemoteKey);
            if (matches) {
              next[project.id] = sessions as SessionItem[];
              changed = true;
            }
          }
        }
        return changed ? next : prev;
      });
      setRemoteHydration((prev) => {
        // The main process keeps hydrating in batches of 4 after the first
        // pass (head 5 → +4 each) — the FIRST event must not clear the
        // "正在补全远程会话信息" state while rows still say 同步中. Clear
        // only when every session in this event is hydrated, and this event
        // is still ours (profile/tab + cwd match).
        const allHydrated = typeof hydratedCount === "number" && typeof totalCount === "number"
          ? hydratedCount >= totalCount
          : (sessions as SessionItem[]).every((s) => !(s.name === null && s.firstMessage === "" && s.messageCount === 0));
        if (!allHydrated) return prev;
        const sameTarget = remoteKey
          ? prev.remoteKey === remoteKey && prev.remoteCwd === remoteCwd
          : prev.tabId === tabId && prev.remoteCwd === remoteCwd;
        return sameTarget ? { phase: "idle" } : prev;
      });
    });
    return off;
  }, [projects, setProjectSessions, setRemoteHydration, setRemoteSessions, tabs]);

  // --- Live local session sync: main polls the active project's session dir
  //     while pi writes, so sidebar counts/timestamps stay fresh. ---
  useEffect(() => {
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
    const off = window.api.session.onLocalUpdated(({ cwd: updatedCwd, sessions }) => {
      const updated = norm(updatedCwd);
      setProjectSessions((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const p of projects) {
          if (p.type !== "local" || !p.cwd) continue;
          if (norm(p.cwd) !== updated) continue;
          next[p.id] = sessions as SessionItem[];
          changed = true;
        }
        return changed ? next : prev;
      });
    });
    return off;
  }, [projects, setProjectSessions]);

  // --- Sidebar vertical resizer (sidebarSplit is this pane's local state) ---
  const sidebarDragRef = useRef(false);
  const sidebarFrameRef = useRef<SplitFrame | null>(null);
  const sidebarSplitRef = useRef(sidebarSplit);
  const sidebarSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onSidebarResizerDown = useCallback((e: React.MouseEvent) => {
    // preventDefault() is load-bearing, not tidiness: without it the browser
    // treats the press as the start of a text selection and then tracks the
    // pointer over whatever the cursor happens to be above — which is session
    // rows, because the handle sits just below the cursor. See
    // docs/diagnosis/2026-09-30.md ("分界线拖动会选中文字").
    e.preventDefault();
    const top = sideTopRef.current;
    const bottom = sideBottomRef.current;
    if (!top || !bottom) return;
    sidebarFrameRef.current = frameFor(top.getBoundingClientRect(), bottom.getBoundingClientRect(), e.clientY);
    sidebarDragRef.current = true;
    document.body.classList.add("is-row-resizing");
  }, []);
  const toggleTreeCollapsed = useCallback(() => setTreeCollapsed((prev) => !prev), []);
  useEffect(() => {
    sidebarSplitRef.current = sidebarSplit;
  }, [sidebarSplit]);
  useEffect(() => {
    try { localStorage.setItem("pipi-tree-collapsed", treeCollapsed ? "1" : "0"); } catch { /* best effort */ }
  }, [treeCollapsed]);
  useEffect(() => {
    return () => {
      if (sidebarSaveTimerRef.current) clearTimeout(sidebarSaveTimerRef.current);
      document.body.classList.remove("is-row-resizing");
    };
  }, []);
  useEffect(() => {
    const endDrag = () => {
      if (!sidebarDragRef.current) return;
      sidebarDragRef.current = false;
      sidebarFrameRef.current = null;
      document.body.classList.remove("is-row-resizing");
      if (sidebarSaveTimerRef.current) clearTimeout(sidebarSaveTimerRef.current);
      try { localStorage.setItem("pipi-sidebar-split", String(Math.round(sidebarSplitRef.current))); } catch { /* best effort */ }
    };
    const onMove = (e: MouseEvent) => {
      // A release outside the window never reaches `mouseup` in here; without
      // this the drag — and with it the document-wide `user-select: none` —
      // would stick until the next click. buttons === 0 on a move means no
      // mouse button is down any more.
      if (sidebarDragRef.current && e.buttons === 0) {
        endDrag();
        return;
      }
      const frame = sidebarFrameRef.current;
      if (sidebarDragRef.current && frame) {
        setSidebarSplit(splitFromPointer(frame, e.clientY));
        if (sidebarSaveTimerRef.current) clearTimeout(sidebarSaveTimerRef.current);
        sidebarSaveTimerRef.current = setTimeout(() => {
          try { localStorage.setItem("pipi-sidebar-split", String(Math.round(sidebarSplitRef.current))); } catch { /* best effort */ }
        }, 160);
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", endDrag);
    window.addEventListener("blur", endDrag);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", endDrag);
      window.removeEventListener("blur", endDrag);
    };
  }, []);

  // --- Tree mutations (create / rename / delete / save-refresh) ---
  const openTreeMenu = useCallback((e: React.MouseEvent, node: FileNode | null) => {
    e.preventDefault();
    e.stopPropagation();
    setTreeCtx({ x: e.clientX, y: e.clientY, node });
  }, []);
  const closeTreeMenu = useCallback(() => setTreeCtx(null), []);

  /** "打开文件所在位置" — reveal a tree node in the OS file explorer. Works
   *  when the browsed files ARE reachable from Windows: a local preview
   *  (rootPath), a non-remote tab, or a WSL tab (\\wsl$ UNC mapping). SSH
   *  origins are excluded — the files live on a remote disk. */
  const handleRevealInExplorer = useCallback(async (node: FileNode) => {
    const origin = useTreeStore.getState().treeOrigin;
    if (!origin) return;
    // 判据是树列表自己的来源（见 reveal-in-explorer.ts）：SSH 来源没有 Windows 位置。
    if (!canRevealInExplorer(origin)) return;
    try {
      const res = await window.api.file.reveal({ tabId: origin.tabId, remote: origin.remote, wsl: origin.wsl, rootPath: origin.rootPath, relPath: node.path });
      if (!res.ok) useUiStore.getState().showToast(res.error || "无法在资源管理器中定位", "err");
    } catch (e) {
      useUiStore.getState().showToast(e instanceof Error ? e.message : "无法在资源管理器中定位", "err");
    }
  }, []);

  /** Parent dir for new files: the right-clicked node, or the tree root.
   *  For a FILE node, creations land in its parent directory. The null-node
   *  (empty-area right-click) case resolves against the TREE's origin like
   *  treeOp does — NOT the active tab — so a local preview under a remote
   *  tab never writes into a linux path inside the preview root. */
  const treeParentDir = useCallback(
    (node: FileNode | null): string => {
      if (!node) {
        const origin = useTreeStore.getState().treeOrigin;
        if (origin?.rootPath) return ""; // local preview: root is the preview root
        return origin?.isRemote ? (origin.dirPath ?? remoteDir ?? "") : "";
      }
      if (node.type === "file") {
        const i = node.path.lastIndexOf("/");
        return i >= 0 ? node.path.slice(0, i) : "";
      }
      return node.path;
    },
    [remoteDir],
  );

  const joinRel = useCallback((parent: string, name: string): string => (parent ? `${parent}/${name}` : name), []);

  /** Reload the tree after a mutation, expanding ancestors so new nodes show.
   *  Re-lists at the tree's ORIGIN (preview root or tab), keeping the header
   *  and the listing consistent even when previewing another project. */
  const refreshTree = useCallback(
    async (expandPath?: string) => {
      await useTreeStore.getState().refresh();
      if (expandPath) {
        const absolute = expandPath.startsWith("/");
        const parts = expandPath.split("/").filter(Boolean);
        const ancestors: string[] = [];
        for (let i = 1; i < parts.length; i++) {
          ancestors.push(`${absolute ? "/" : ""}${parts.slice(0, i).join("/")}`);
        }
        if (ancestors.length) {
          setExpanded((prev) => new Set([...prev, ...ancestors]));
          // Lazy: fetch the newly-expanded ancestors too, or they'd sit on
          // the "…加载中" placeholder until the next refresh/toggle.
          for (const a of ancestors) void useTreeStore.getState().expandDir(a);
        }
      }
    },
    [setExpanded],
  );

  /** File-op context from the tree origin: preview mode targets rootPath
   *  (no tab — the active tab may be a remote/WSL tab), normal mode targets
   *  the origin (active) tab. */
  const treeOp = useCallback(() => {
    const origin = useTreeStore.getState().treeOrigin;
    if (origin?.rootPath) return { target: undefined, rootPath: origin.rootPath };
    return { target: targetOfOrigin(origin) ?? activeTab ?? undefined, rootPath: undefined };
  }, [activeTab]);

  const handleNewFile = useCallback(
    async (name: string) => {
      const prompt = filePrompt;
      if (!prompt) return;
      if (fsBusyRef.current) {
        useUiStore.getState().showToast("已有操作进行中，请稍候", "err");
        return;
      }
      fsBusyRef.current = true;
      try {
        const { target, rootPath } = treeOp();
        const rel = joinRel(treeParentDir(prompt.node), name);
        const res = await window.api.file.write(target, rel, "", rootPath);
        if (!res.ok) {
          useUiStore.getState().showToast(res.error || "新建文件失败", "err");
          return;
        }
        useUiStore.getState().showToast(`已创建 ${name}`, "ok");
        await refreshTree(rel);
        await useViewerStore.getState().openFile(rel, false);
      } catch (error) {
        useUiStore.getState().showToast(error instanceof Error ? error.message : "新建文件失败", "err");
      } finally {
        fsBusyRef.current = false;
      }
    },
    [filePrompt, treeParentDir, joinRel, treeOp, refreshTree],
  );

  const handleNewDir = useCallback(
    async (name: string) => {
      const prompt = filePrompt;
      if (!prompt) return;
      if (fsBusyRef.current) {
        useUiStore.getState().showToast("已有操作进行中，请稍候", "err");
        return;
      }
      fsBusyRef.current = true;
      try {
        const { target, rootPath } = treeOp();
        const rel = joinRel(treeParentDir(prompt.node), name);
        const res = await window.api.file.mkdir(target, rel, rootPath);
        if (!res.ok) {
          useUiStore.getState().showToast(res.error || "新建文件夹失败", "err");
          return;
        }
        useUiStore.getState().showToast(`已创建文件夹 ${name}`, "ok");
        setExpanded((prev) => new Set(prev).add(rel));
        await refreshTree(rel);
      } catch (error) {
        useUiStore.getState().showToast(error instanceof Error ? error.message : "新建文件夹失败", "err");
      } finally {
        fsBusyRef.current = false;
      }
    },
    [filePrompt, treeParentDir, joinRel, treeOp, refreshTree, setExpanded],
  );

  const handleRename = useCallback(
    async (newName: string) => {
      const prompt = filePrompt;
      if (!prompt?.node || fsBusyRef.current) return;
      const node = prompt.node;
      if (newName === node.name) return; // nothing to do
      fsBusyRef.current = true;
      try {
        const { target, rootPath } = treeOp();
        const res = await window.api.file.rename(target, node.path, newName, rootPath);
        if (!res.ok) {
          useUiStore.getState().showToast(res.error || "重命名失败", "err");
          return;
        }
        useUiStore.getState().showToast("已重命名", "ok");
        const parent = node.path.includes("/") ? node.path.slice(0, node.path.lastIndexOf("/")) : "";
        const newPath = parent ? `${parent}/${newName}` : isRemote ? `/${newName}` : newName;
        await refreshTree(parent);
        // Re-open the viewer when the open file (or a directory containing it) was renamed.
        const currentFile = useViewerStore.getState().currentFile;
        if (currentFile && (currentFile.path === node.path || currentFile.path.startsWith(node.path + "/"))) {
          const relSuffix = currentFile.path.startsWith(node.path + "/") ? currentFile.path.slice(node.path.length) : "";
          await useViewerStore.getState().openFile(newPath + relSuffix, false);
        }
      } catch (error) {
        useUiStore.getState().showToast(error instanceof Error ? error.message : "重命名失败", "err");
      } finally {
        fsBusyRef.current = false;
      }
    },
    [filePrompt, isRemote, treeOp, refreshTree],
  );

  const handleDelete = useCallback(
    async (node: FileNode) => {
      if (fsBusyRef.current) {
        useUiStore.getState().showToast("已有操作进行中，请稍候", "err");
        return;
      }
      fsBusyRef.current = true;
      try {
        const { target, rootPath } = treeOp();
        const res = await window.api.file.delete(target, node.path, rootPath);
        if (!res.ok) {
          useUiStore.getState().showToast(res.error || "删除失败", "err");
          return;
        }
        useUiStore.getState().showToast(`已删除 ${node.name}`, "ok");
        await refreshTree();
        // Clear the viewer if the open file (or a directory containing it) was deleted.
        const currentFile = useViewerStore.getState().currentFile;
        if (currentFile && (currentFile.path === node.path || currentFile.path.startsWith(node.path + "/"))) {
          useViewerStore.getState().setCurrentFile(null);
        }
      } catch (error) {
        useUiStore.getState().showToast(error instanceof Error ? error.message : "删除失败", "err");
      } finally {
        fsBusyRef.current = false;
      }
    },
    [treeOp, refreshTree],
  );

  // --- Session context menu (every section: local / SSH / WSL) ---
  const handleSessionCtx = useCallback((e: React.MouseEvent, session: SessionItem, project?: ProjectGroup) => {
    e.preventDefault();
    setCtxMenuSession({ session, project });
    setCtxMenuPos({ x: e.clientX, y: e.clientY });
  }, []);

  const handleRenameStart = useCallback(() => {
    if (!ctxMenuSession) return;
    setRenameTarget(ctxMenuSession);
    setRenameValue(ctxMenuSession.session.name || "");
    setCtxMenuSession(null);
  }, [ctxMenuSession]);

  const handleRenameSubmit = useCallback(async () => {
    if (!renameTarget) return;
    const r = await useSessionsStore.getState().renameSession(renameTarget.session, renameValue, renameTarget.project);
    if (!r.ok) { useUiStore.getState().showToast(`重命名失败: ${r.error}`, "err"); return; }
    setRenameTarget(null);
  }, [renameTarget, renameValue]);

  const handleCtxDelete = useCallback(async () => {
    if (!ctxMenuSession) return;
    // The project carries the remote/WSL target: without it a remote row's
    // delete fell back to the active tab and reported "文件不存在".
    await useSessionsStore.getState().deleteSession(ctxMenuSession.session, ctxMenuSession.project);
    setCtxMenuSession(null);
  }, [ctxMenuSession]);

  // --- Project explorer orchestration (hydration phases + cache fast paths) ---
  // Deepened into sessionsStore actions (O2): the pane calls one action per
  // user gesture; the hydration phases and cache fast paths live with the
  // session/project state they mutate.
  const toggleProject = useSessionsStore((s) => s.toggleProject);
  const deleteProject = useSessionsStore((s) => s.deleteProject);
  const newProjectSession = useSessionsStore((s) => s.newProjectSession);

  // --- Tree rendering ---
  /** 上一次点击的是哪一行、什么时候：见 `tree-toggle.ts`（双击 = 打开，而不是打开再关）。 */
  const lastTreeToggleRef = useRef<LastTreeToggle | null>(null);
  const toggleDir = useCallback((path: string) => {
    const now = Date.now();
    if (isRepeatedTreeToggle(lastTreeToggleRef.current, path, now)) return;
    lastTreeToggleRef.current = { path, at: now };
    const s = useTreeStore.getState();
    const willExpand = !s.expanded.has(path);
    setExpanded((prev) => {
      const n = new Set(prev);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });
    // One lazy-tree interaction for local, SSH, and WSL projects alike.
    // The tree store chooses the appropriate filesystem adapter from origin.
    if (willExpand) void useTreeStore.getState().expandDir(path);
  }, [setExpanded]);

  const renderTree = useCallback((nodes: FileNode[], depth: number): ReactNode => {
    return nodes.map((node) => (
      <TreeBranch
        key={node.path}
        node={node}
        depth={depth}
        expandedPaths={expanded}
        onToggle={toggleDir}
        onOpen={openFile}
        onContextMenu={openTreeMenu}
      />
    ));
  }, [expanded, toggleDir, openFile, openTreeMenu]);

  // Memoize derived sidebar data so a pane re-render (e.g. a session count
  // bump) doesn't rebuild the project groups and bust the memoized sections.
  const localProjectGroups = useMemo<ProjectGroup[]>(
    () =>
      projects
        .filter((p) => p.type === "local" && p.cwd)
        .map((p) => ({
          key: p.id,
          label: p.name,
          cwd: p.cwd!,
          type: "local" as const,
          sessions: projectSessions[p.id] ?? [],
        })),
    [projects, projectSessions],
  );

  // SSH servers as connection nodes (user@host), each with its project
  // folders underneath — mirrors the WSL section. Derived in one place from
  // saved history + projects + open tabs (see remote-servers.ts).
  const remoteServers = useMemo<RemoteServerGroup[]>(
    () =>
      groupRemoteServers({
        projects,
        remoteHistory,
        tabs,
        projectSessions,
        remoteSessions,
        projectErrors,
        projectDiagnostics,
        remoteHydration,
        remoteStatus: remoteConnectionStatus,
      }),
    [projects, remoteHistory, tabs, projectSessions, remoteSessions, projectErrors, projectDiagnostics, remoteHydration, remoteConnectionStatus],
  );

  // WSL: distro is a CONNECTION node (like an SSH host); its projects are the
  // folders the user added via the 🐧 section's + picker. Group by distro.
  const wslConnections: WslConnectionGroup[] = useMemo(() => {
    const distros = new Set<string>();
    for (const t of tabs) if (t.isWsl && t.wslDistro) distros.add(t.wslDistro);
    for (const p of projects) if (p.type === "wsl" && p.distro) distros.add(p.distro);
    return [...distros].sort().map((distro) => {
      const wslTab = tabs.find((t) => t.isWsl && t.wslDistro === distro);
      const projs = projects
        .filter((p) => p.type === "wsl" && p.distro === distro && p.path && p.path !== "~")
        .map((p) => {
          const tab = wslTab;
          return {
            key: p.id,
            label: p.name,
            cwd: p.path!,
            type: "remote" as const,
            tabId: tab?.id,
            host: p.distro,
            user: "",
            port: 0,
            sessions: projectSessions[p.id] ?? (tab ? (remoteSessions[remoteSessionCacheKey(tab.id, p.path!)] ?? []) : []),
            disabled: !wslTab,
            error: projectErrors[p.id],
            hydrationPhase: "idle" as const,
            diagnostics: projectDiagnostics[p.id],
          };
        });
      return { distro, tabId: wslTab?.id, connected: !!wslTab, dot: wslDotFor({ distro, hasTab: !!wslTab, distroRunning: wslDistroRunning[distro], connecting: !!wslConnecting[distro], lastError: wslLastErrors[distro] }), projects: projs };
    });
  }, [tabs, projects, projectSessions, remoteSessions, projectErrors, projectDiagnostics, wslDistroRunning, wslConnecting, wslLastErrors]);

  // The session (if any) the active tab is linked to — drives the "current
  // session" highlight in the left sidebar when switching middle tabs.
  const activeSessionPath = useMemo(
    () => tabs.find((t) => t.id === activeTab)?.sessionPath ?? null,
    [tabs, activeTab],
  );

  // Latest project groups (incl. WSL projects) for locating a session's owning
  // group. Read via a ref so the scroll effect below does NOT re-run on every
  // session poll (which would re-center the sidebar on each 4s refresh).
  const sessionOwnerRef = useRef<ProjectGroup[]>([]);
  sessionOwnerRef.current = [
    ...localProjectGroups,
    ...remoteServers.flatMap((s) => s.projects),
    ...wslConnections.flatMap((c) => c.projects),
  ];

  // Switching middle tabs locates the linked session in the left sidebar: the
  // owning project group auto-expands if collapsed, then the row scrolls to
  // the CENTER of the session list ("点击标签页 → 左侧定位并居中显示"). rAF
  // defers one frame so the freshly-rendered rows exist before we look them up.
  useEffect(() => {
    if (!activeSessionPath) return;
    const owner = sessionOwnerRef.current.find((g) => g.sessions.some((s) => s.path === activeSessionPath));
    if (owner) {
      const st = useSessionsStore.getState();
      if (!st.expandedProjects.has(owner.key)) {
        st.setExpandedProjects((prev) => new Set(prev).add(owner.key));
      }
    }
    const raf = requestAnimationFrame(() => {
      const rows = document.querySelectorAll<HTMLElement>(".session-row[data-session-path]");
      for (const el of rows) {
        if (el.dataset.sessionPath === activeSessionPath) {
          el.scrollIntoView({ block: "center" });
          return;
        }
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [activeSessionPath]);

  // Stable wrapper so the memoized Sidebar never re-renders from changing
  // closure identities (only from actual data changes).
  const handleBatchDeleteClick = useCallback(() => {
    const sessions = useSessionsStore.getState();
    const selected = sessions.selectedSessions;
    // Batch delete refreshes the owning REMOTE project's cache afterwards; the
    // owner is the remote group containing a selected session (local groups
    // need no remote refresh).
    const owner = sessionOwnerRef.current.find((g) => g.type === "remote" && g.sessions.some((s) => selected.has(s.path)));
    void sessions.batchDelete(owner);
  }, []);

  return (
    <>
      {rail ? (
        <aside className="sidebar sidebar-rail" style={{ width: SIDEBAR_RAIL, flex: "0 0 auto" }} aria-label="侧栏（已收起）">
          <button className="rail-btn" onClick={toggleSidebar} title="展开侧栏（Ctrl+B）" aria-label="展开侧栏">
            <Icon name="chevron-down" className="rail-expand" />
          </button>
          <button className="rail-btn" onClick={onNewLocalProject} title="新增本地项目" aria-label="新增本地项目">
            <Icon name="plus" />
          </button>
          <button className="rail-btn" onClick={onAddRemoteServer} title="连接远程服务器" aria-label="连接远程服务器">
            <Icon name="globe" />
          </button>
          <div className="rail-spacer" />
          <button className="rail-btn" onClick={toggleTheme} title={theme === "dark" ? "浅色主题" : "深色主题"} aria-label={theme === "dark" ? "浅色主题" : "深色主题"}>
            <Icon name={theme === "dark" ? "sun" : "moon"} />
          </button>
        </aside>
      ) : (
      <Sidebar
        tabs={tabs}
        leftWidth={leftWidth}
        sidebarRef={sidebarRef}
        sideTopRef={sideTopRef}
        sideBottomRef={sideBottomRef}
        sidebarSplit={sidebarSplit}
        treeCollapsed={treeCollapsed}
        onToggleTreeCollapsed={toggleTreeCollapsed}
        theme={theme}
        toggleTheme={toggleTheme}
        selectedSessions={selectedSessions}
        handleBatchDelete={handleBatchDeleteClick}
        setSelectedSessions={setSelectedSessions}
        localProjectGroups={localProjectGroups}
        remoteServers={remoteServers}
        wslConnections={wslConnections}
        onWslConnect={onWslConnect}
        onAddWslProject={onAddWslProject}
        isRemote={isRemote}
        cwd={cwd}
        remoteDir={remoteDir}
        expandedProjects={expandedProjects}
        projectLoading={projectLoading}
        projectSessionStatus={projectSessionStatus}
        activeTab={activeTab}
        activeSessionPath={activeSessionPath}
        tree={tree}
        remoteHydration={remoteHydration}
        fileTreeStatus={fileTreeStatus}
        fileTreeError={fileTreeError}
        onSidebarResizerDown={onSidebarResizerDown}
        onToggleProject={toggleProject}
        onNewLocalProject={onNewLocalProject}
        onDeleteProject={deleteProject}
        onNewProjectSession={newProjectSession}
        onAddRemoteServer={onAddRemoteServer}
        onConnectServer={onConnectServer}
        onOpenServerTerminal={onOpenServerTerminal}
        onAddRemoteProjectForServer={onAddRemoteProjectForServer}
        onOpenSession={openSession}
        onOpenRemoteSession={openRemoteSession}
        onDeleteSession={deleteSession}
        onHandleSessionCtx={handleSessionCtx}
        onSelectAllSessions={selectAllSessions}
        onToggleSessionSelect={toggleSessionSelect}
        renderTree={renderTree}
        onTreeCtx={openTreeMenu}
      />
      )}

      {/* Session context menu */}
      {ctxMenuSession && (
        <>
          <div className="ctx-backdrop" onClick={() => setCtxMenuSession(null)} />
          <div className="ctx-menu" style={{ left: ctxMenuPos.x, top: ctxMenuPos.y }}>
            <button className="ctx-item" onClick={handleRenameStart}><Icon name="pencil" /> 重命名</button>
            <button className="ctx-item ctx-danger" onClick={handleCtxDelete}><Icon name="trash" /> 删除</button>
          </div>
        </>
      )}

      {/* Rename dialog. Empty is refused (pi's own `set_session_name` does the
          same), so a rename can never silently clear the name. */}
      {renameTarget && (
        <div className="dialog-overlay" {...overlayDismiss}>
          <div className="dialog" onClick={(e) => e.stopPropagation()}>
            <div className="dialog-title">重命名会话</div>
            <div className="dialog-body">
              <input
                className="dialog-input"
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                placeholder="输入新名称"
                autoFocus
                onKeyDown={(e) => { if (e.key === "Enter") void handleRenameSubmit(); }}
              />
            </div>
            <div className="dialog-actions">
              <button className="btn" onClick={() => setRenameTarget(null)}>取消</button>
              <button className="btn btn-primary" disabled={!renameValue.trim()} onClick={() => void handleRenameSubmit()}>确定</button>
            </div>
          </div>
        </div>
      )}

      {/* File tree context menu + create/rename/delete dialogs */}
      {/* The synthetic ".." entry points outside the browse dir: mutations are
          contained to the browse root, so no menu items apply to it. */}
      {treeCtx && treeCtx.node?.name !== ".." && (
        <FileContextMenu
          x={treeCtx.x}
          y={treeCtx.y}
          onClose={closeTreeMenu}
          items={[
            { label: "新建文件", icon: "file" as const, onSelect: () => setFilePrompt({ kind: "file", title: "新建文件", node: treeCtx.node }) },
            { label: "新建文件夹", icon: "folder" as const, onSelect: () => setFilePrompt({ kind: "dir", title: "新建文件夹", node: treeCtx.node }) },
            ...(treeCtx.node
              ? [
                  { label: "重命名", icon: "pencil" as const, onSelect: () => setFilePrompt({ kind: "rename", title: "重命名", node: treeCtx.node }) },
                  // Local browse or WSL (\\wsl$ UNC) only: SSH files have no
                  // Windows location to reveal.
                  ...(canRevealInExplorer(treeOrigin)
                    ? [{ label: "打开文件所在位置", icon: "external-link" as const, onSelect: () => void handleRevealInExplorer(treeCtx.node!) }]
                    : []),
                  { label: "删除", icon: "trash" as const, danger: true, onSelect: () => setFileConfirm({ node: treeCtx.node! }) },
                ]
              : []),
          ]}
        />
      )}
      {filePrompt && (
        <PromptDialog
          title={filePrompt.title}
          placeholder={filePrompt.kind === "rename" ? "新名称" : "名称（如 utils/helper.ts）"}
          initial={filePrompt.kind === "rename" ? filePrompt.node?.name ?? "" : ""}
          hint={filePrompt.kind === "rename" ? "仅改名称，保持在当前目录" : undefined}
          confirmLabel={filePrompt.kind === "rename" ? "重命名" : "创建"}
          onConfirm={(value) => {
            const p = filePrompt;
            setFilePrompt(null);
            if (p.kind === "file") void handleNewFile(value);
            else if (p.kind === "dir") void handleNewDir(value);
            else void handleRename(value);
          }}
          onCancel={() => setFilePrompt(null)}
        />
      )}
      {fileConfirm && (
        <ConfirmDialog
          title="删除"
          message={<>确定删除 <code className="confirm-path">{fileConfirm.node.path}</code> ？</>}
          danger
          confirmLabel="删除"
          onConfirm={() => {
            const node = fileConfirm.node;
            setFileConfirm(null);
            void handleDelete(node);
          }}
          onCancel={() => setFileConfirm(null)}
        />
      )}
    </>
  );
}

// --- Tree mutation handlers (create / rename / delete) ----------------------

// --- Sidebar (presentational; receives store slices via the pane) ----------

interface SidebarProps {
  leftWidth: number;
  sidebarRef: React.RefObject<HTMLDivElement>;
  sideTopRef: React.RefObject<HTMLDivElement>;
  sideBottomRef: React.RefObject<HTMLDivElement>;
  sidebarSplit: number;
  treeCollapsed: boolean;
  onToggleTreeCollapsed: () => void;
  theme: "dark" | "light";
  toggleTheme: () => void;
  selectedSessions: Set<string>;
  handleBatchDelete: () => void;
  setSelectedSessions: (next: Set<string>) => void;
  localProjectGroups: ProjectGroup[];
  remoteServers: RemoteServerGroup[];
  wslConnections: WslConnectionGroup[];
  onWslConnect: (distro: string) => void;
  onAddWslProject: (distro: string) => void;
  isRemote: boolean;
  cwd: string;
  remoteDir: string | null;
  expandedProjects: Set<string>;
  projectLoading: Record<string, boolean>;
  projectSessionStatus: Record<string, "idle" | "loading" | "ready" | "empty" | "error">;
  activeTab: string | null;
  activeSessionPath: string | null;
  /** 全量标签：远程项目的「当前」判定要读标签自己的落点（remoteKey/remoteDir），
   *  不能再用服务器共享的 tabId（2026-10-21 真机回归，见 sidebar-active.ts）。 */
  tabs: TabInfo[];
  tree: FileNode[];
  remoteHydration: RemoteHydrationState;
  fileTreeStatus: "idle" | "loading" | "refreshing" | "error";
  fileTreeError: string | null;
  onSidebarResizerDown: (e: React.MouseEvent) => void;
  onToggleProject: (project: ProjectGroup) => void;
  onNewLocalProject: () => void;
  onDeleteProject: (project: ProjectGroup) => void;
  onNewProjectSession: (project: ProjectGroup) => void;
  onAddRemoteServer: () => void;
  onConnectServer: (server: RemoteServerGroup) => Promise<boolean> | void;
  onOpenServerTerminal: (server: RemoteServerGroup) => void;
  onAddRemoteProjectForServer: (server: RemoteServerGroup) => void;
  onOpenSession: (session: SessionItem, projectCwd?: string) => void;
  onOpenRemoteSession: (project: ProjectGroup, session: SessionItem) => void;
  onDeleteSession: (session: SessionItem, project?: ProjectGroup) => void;
  onHandleSessionCtx: (e: React.MouseEvent, session: SessionItem, project?: ProjectGroup) => void;
  onSelectAllSessions: (sessions: SessionItem[]) => void;
  onToggleSessionSelect: (path: string) => void;
  renderTree: (nodes: FileNode[], depth: number) => ReactNode;
  onTreeCtx: (e: React.MouseEvent, node: FileNode | null) => void;
}

const Sidebar = memo(function Sidebar({
  leftWidth,
  sidebarRef,
  sideTopRef,
  sideBottomRef,
  sidebarSplit,
  treeCollapsed,
  onToggleTreeCollapsed,
  theme,
  toggleTheme,
  selectedSessions,
  handleBatchDelete,
  setSelectedSessions,
  localProjectGroups,
  remoteServers,
  isRemote,
  cwd,
  remoteDir,
  expandedProjects,
  projectLoading,
  projectSessionStatus,
  activeTab,
  activeSessionPath,
  tabs,
  tree,
  remoteHydration,
  fileTreeStatus,
  fileTreeError,
  onSidebarResizerDown,
  onToggleProject,
  onNewLocalProject,
  onDeleteProject,
  onNewProjectSession,
  onAddRemoteServer,
  onConnectServer,
  onOpenServerTerminal,
  onAddRemoteProjectForServer,
  onOpenSession,
  onOpenRemoteSession,
  onDeleteSession,
  onHandleSessionCtx,
  onSelectAllSessions,
  onToggleSessionSelect,
  renderTree,
  onTreeCtx,
  wslConnections,
  onWslConnect,
  onAddWslProject,
}: SidebarProps) {
  // Stable per-section active predicates (memoized) so the memoized section
  // components don't re-render on every Sidebar render.
  // 谁是「当前项目」由纯判定拥有（sidebar-active.ts，2026-10-21 真机回归：
  // 旧写法拿 `project.tabId === activeTab` 比较，而 remote-servers 给同一服务器的
  // **每个**项目都写同一个 tabId —— 打开一条会话会把整台服务器的项目都点亮）。
  const activeCtx = useMemo(
    () => ({ tabs, activeTab, activeSessionPath }),
    [tabs, activeTab, activeSessionPath],
  );
  const isLocalProjectActive = useCallback(
    (project: ProjectGroup) => isLocalProjectActiveOf(project, { ...activeCtx, cwd, isRemote }),
    [activeCtx, cwd, isRemote],
  );
  const isRemoteProjectActive = useCallback(
    (project: ProjectGroup) => isRemoteProjectActiveOf(project, activeCtx),
    [activeCtx],
  );
  return (
    <aside className={`sidebar${treeCollapsed ? " tree-collapsed" : ""}`} ref={sidebarRef} style={{ width: leftWidth, flex: "0 0 auto" }}>
      <div className="sidebar-header">
        <span className="sidebar-title" title={isRemote && remoteDir ? remoteDir : cwd}>项目与会话</span>
        <div className="sidebar-actions">
          <button className="icon-btn" onClick={toggleTheme} title={theme === "dark" ? "浅色主题" : "深色主题"}>
            <Icon name={theme === "dark" ? "sun" : "moon"} />
          </button>
        </div>
      </div>
      {/* Collapsed 当前项目文件: the panes take their height from CSS (top pane
          fills, bottom pane hugs its label) and the divider is unmounted — a
          handle that cannot move anything is worse than no handle. */}
      <div className="sidebar-top" ref={sideTopRef} style={treeCollapsed ? undefined : { height: `${sidebarSplit}%` }}>
        {/* 这里曾有一行「项目 / 会话」分组头，与上面的 sidebar-title 逐字重复
            （用户 2026-10-17 指出）。Apple 侧边栏只有一个区块标题：标题留在
            header（它旁边是主题按钮），列表里直接用「本地项目 / 远程服务器 /
            WSL」这些真正的分组头，不再先重复一遍总标题。 */}
        {selectedSessions.size > 0 && (
          <div className="batch-bar">
            <span>已选 {selectedSessions.size} 个</span>
            <button className="btn btn-danger btn-small" onClick={handleBatchDelete}>删除选中</button>
            <button className="btn btn-small" onClick={() => setSelectedSessions(new Set())}>取消</button>
          </div>
        )}
        <div className="session-scroll">
          <EmployeesSection />
          <ProjectGroupSection
            title="本地项目"
            emptyText="（暂无本地项目）"
            addTitle="新增本地项目"
            onAdd={onNewLocalProject}
            projects={localProjectGroups}
            expandedProjects={expandedProjects}
            projectLoading={projectLoading}
            projectSessionStatus={projectSessionStatus}
            selectedSessions={selectedSessions}
            activeSessionPath={activeSessionPath}
            isProjectActive={isLocalProjectActive}
            onToggleProject={onToggleProject}
            onDeleteProject={onDeleteProject}
            onNewProjectSession={onNewProjectSession}
            onOpenSession={onOpenSession}
            onDeleteSession={onDeleteSession}
            onHandleSessionCtx={onHandleSessionCtx}
            onSelectAllSessions={onSelectAllSessions}
            onToggleSessionSelect={onToggleSessionSelect}
          />
          <RemoteServerSection
            title="远程服务器"
            titleIcon="globe"
            emptyText="（暂无服务器，点 + 连接）"
            servers={remoteServers}
            expandedProjects={expandedProjects}
            projectLoading={projectLoading}
            projectSessionStatus={projectSessionStatus}
            selectedSessions={selectedSessions}
            activeSessionPath={activeSessionPath}
            isProjectActive={isRemoteProjectActive}
            onToggleProject={onToggleProject}
            onDeleteProject={onDeleteProject}
            onNewProjectSession={onNewProjectSession}
            onOpenRemoteSession={onOpenRemoteSession}
            onDeleteSession={onDeleteSession}
            onHandleSessionCtx={onHandleSessionCtx}
            onSelectAllSessions={onSelectAllSessions}
            onToggleSessionSelect={onToggleSessionSelect}
            onAddServer={onAddRemoteServer}
            onConnectServer={onConnectServer}
            onOpenServerTerminal={onOpenServerTerminal}
            onAddProjectForServer={onAddRemoteProjectForServer}
          />
          <WslConnectionSection
            title="WSL"
            titleIcon="penguin"
            emptyText="（暂无 WSL 连接）"
            connections={wslConnections}
            expandedProjects={expandedProjects}
            projectLoading={projectLoading}
            projectSessionStatus={projectSessionStatus}
            selectedSessions={selectedSessions}
            activeSessionPath={activeSessionPath}
            isProjectActive={isRemoteProjectActive}
            onToggleProject={onToggleProject}
            onDeleteProject={onDeleteProject}
            onNewProjectSession={onNewProjectSession}
            onOpenRemoteSession={onOpenRemoteSession}
            onDeleteSession={onDeleteSession}
            onHandleSessionCtx={onHandleSessionCtx}
            onSelectAllSessions={onSelectAllSessions}
            onToggleSessionSelect={onToggleSessionSelect}
            onWslConnect={onWslConnect}
            onAddWslProject={onAddWslProject}
          />
        </div>
      </div>
      {treeCollapsed ? null : <div className="sidebar-resizer" onMouseDown={onSidebarResizerDown} />}
      <div className="sidebar-bottom" ref={sideBottomRef} style={treeCollapsed ? undefined : { height: `${100 - sidebarSplit}%` }}>
        <div className="panel-label">
          当前项目文件
          {/* A background re-list of an ALREADY visible tree is not a state the
              user must act on, so it never becomes a placeholder row above the
              listing (that pushed the tree down, moved the whole column, and —
              when the flag leaked — sat there claiming to refresh forever). */}
          {fileTreeStatus === "refreshing" ? (
            <span className="tree-refresh-hint" title="正在后台重新列出远程目录">
              刷新中…
            </span>
          ) : null}
          <button
            className="panel-toggle-btn"
            onClick={onToggleTreeCollapsed}
            title={treeCollapsed ? "展开「当前项目文件」" : "收起「当前项目文件」"}
            aria-label={treeCollapsed ? "展开当前项目文件" : "收起当前项目文件"}
            aria-expanded={!treeCollapsed}
          >
            <Icon name="chevron-down" />
          </button>
        </div>
        {(isRemote ? remoteDir : cwd) ? (
          <div className="tree-path" title={isRemote ? remoteDir! : cwd}>
            <Icon name="folder-open" className="tree-path-icon" /> {(isRemote ? remoteDir! : cwd).replace(/^\/home\/[^/]+/, "~")}
          </div>
        ) : null}
        <div className="tree-scroll" onContextMenu={(e) => onTreeCtx(e, null)}>
          {fileTreeStatus === "loading" ? (
            <div className="placeholder">远程文件加载中…</div>
          ) : fileTreeStatus === "error" ? (
            <div className="placeholder">远程文件加载失败{fileTreeError ? `：${fileTreeError}` : "，请重试"}</div>
          ) : tree.length === 0 && !isRemote ? (
            <div className="placeholder">（无文件）</div>
          ) : tree.length === 0 && isRemote ? (
            <div className="placeholder">加载中…</div>
          ) : (
            renderTree(tree, 0)
          )}
        </div>
      </div>
    </aside>
  );
});

// --- Project sections --------------------------------------------------------

interface ProjectGroupSectionProps {
  title: string;
  titleIcon?: IconName;
  emptyText: string;
  addTitle: string;
  onAdd: () => void;
  projects: ProjectGroup[];
  expandedProjects: Set<string>;
  projectLoading: Record<string, boolean>;
  projectSessionStatus: Record<string, "idle" | "loading" | "ready" | "empty" | "error">;
  selectedSessions: Set<string>;
  activeSessionPath: string | null;
  isProjectActive: (project: ProjectGroup) => boolean;
  onToggleProject: (project: ProjectGroup) => void;
  onDeleteProject: (project: ProjectGroup) => void;
  onNewProjectSession: (project: ProjectGroup) => void;
  onOpenSession?: (session: SessionItem, projectCwd?: string) => void;
  onOpenRemoteSession?: (project: ProjectGroup, session: SessionItem) => void;
  onDeleteSession: (session: SessionItem, project?: ProjectGroup) => void;
  onHandleSessionCtx?: (e: React.MouseEvent, session: SessionItem, project?: ProjectGroup) => void;
  onSelectAllSessions: (sessions: SessionItem[]) => void;
  onToggleSessionSelect: (path: string) => void;
  isRemoteSection?: boolean;
  isWslSection?: boolean;
}

interface ProjectItemProps {
  project: ProjectGroup;
  expanded: boolean;
  isRemoteSection?: boolean;
  isWslSection?: boolean;
  active: boolean;
  projectLoading: Record<string, boolean>;
  projectSessionStatus: Record<string, "idle" | "loading" | "ready" | "empty" | "error">;
  selectedSessions: Set<string>;
  activeSessionPath: string | null;
  onToggleProject: (project: ProjectGroup) => void;
  onDeleteProject: (project: ProjectGroup) => void;
  onNewProjectSession: (project: ProjectGroup) => void;
  onOpenSession?: (session: SessionItem, projectCwd?: string) => void;
  onOpenRemoteSession?: (project: ProjectGroup, session: SessionItem) => void;
  onDeleteSession: (session: SessionItem, project?: ProjectGroup) => void;
  onHandleSessionCtx?: (e: React.MouseEvent, session: SessionItem, project?: ProjectGroup) => void;
  onSelectAllSessions: (sessions: SessionItem[]) => void;
  onToggleSessionSelect: (path: string) => void;
}

/** A single project row + its expanded session list (shared by all sections). */
const ProjectItem = memo(function ProjectItem({
  project, expanded, isRemoteSection, isWslSection, active,
  projectLoading, projectSessionStatus, selectedSessions, activeSessionPath,
  onToggleProject, onDeleteProject, onNewProjectSession, onOpenSession,
  onOpenRemoteSession, onDeleteSession, onHandleSessionCtx,
  onSelectAllSessions, onToggleSessionSelect,
}: ProjectItemProps) {
  // How many of THIS project's rows are still metadata-only, and whether that
  // has stopped moving (main dequeues a failed hydration, so nothing arrives).
  // Derived from the rows themselves — never from a separate flag — so the note
  // below cannot outlive the state it describes.
  const pendingHydration = isRemoteSection ? project.sessions.filter(needsHydration).length : 0;
  const [hydrationStalled, setHydrationStalled] = useState(false);
  useEffect(() => {
    if (pendingHydration === 0) {
      setHydrationStalled(false);
      return;
    }
    const timer = setTimeout(() => setHydrationStalled(true), 20_000);
    return () => clearTimeout(timer);
  }, [pendingHydration]);

  const disabled = !!project.disabled;
  const onOpen = (session: SessionItem) => {
    if (isRemoteSection) {
      if (onOpenRemoteSession) onOpenRemoteSession(project, session);
      return;
    }
    onOpenSession?.(session, project.cwd);
  };
  return (
    <div className="project-group">
      <div
        className={`project-row${active ? " active" : ""}${disabled ? " disabled" : ""}`}
        onClick={() => {
          // The row is a DISCLOSURE toggle (ADR 0020): collapsing it hides the
          // session rows and touches nothing else — in particular it must not
          // activate a tab, or "collapse the list" would switch the middle pane.
          // WSL / server projects: clicking a disconnected project auto-connects
          // its host (handled inside toggleProject) rather than no-op.
          if (!disabled || isWslSection || isRemoteSection) onToggleProject(project);
        }}
        title={disabled ? `未连接：${isWslSection ? project.host : `${project.user}@${project.host}`}` : isWslSection ? `🐧 ${project.host}:${project.cwd}` : isRemoteSection ? `${project.user}@${project.host}:${project.cwd}` : project.cwd}
      >
        <span className="tree-chevron">{expanded ? "▾" : "▸"}</span>
        <span className="project-icon"><Icon name={isWslSection ? "penguin" : isRemoteSection ? "globe" : "folder"} /></span>
        <span className="project-name">{project.label}</span>
        <button className="row-action" disabled={disabled} onClick={(e) => { e.stopPropagation(); onNewProjectSession(project); }} title={disabled ? "请先连接远程" : "新建会话"}>+</button>
        <button className="row-delete" onClick={(e) => { e.stopPropagation(); onDeleteProject(project); }} title="删除项目">×</button>
      </div>
      {expanded && (
        <div className="project-sessions">
          {isRemoteSection && <div className="remote-project-path">{project.cwd}</div>}
          {/* Completion progress belongs to THIS project's list (the previous
              floating toast was global: it showed while some other project was
              hydrating — even for a brand-new session — and, sitting on the
              composer, its position made no sense). Derived from the rows
              themselves, so it cannot outlive them. */}
          {isRemoteSection && pendingHydration > 0 && (
            <div className="remote-hydration-note">
              <span>
                正在补全会话信息（{project.sessions.length - pendingHydration}/{project.sessions.length}）
                {hydrationStalled ? " · 停滞较久" : ""}
              </span>
              <button
                className="link-btn"
                title="重新读取该项目的会话列表（补全失败时需要的重试）"
                onClick={(e) => {
                  e.stopPropagation();
                  void useSessionsStore.getState().refreshRemoteSessions(project);
                }}
              >
                重试
              </button>
            </div>
          )}
          {/* A non-empty list is NEVER replaced by a loading placeholder: the
              sessions were already fetched, so swapping them out for "加载中…"
              on every re-list is what made the sidebar look like it kept
              reloading. Placeholders are for the EMPTY case only. */}
          {isRemoteSection && project.error && project.sessions.length === 0 ? <div className="placeholder">远程会话加载失败：{project.error}</div> : project.sessions.length > 0 ? (
            <>
              <div className="session-select-all" onClick={() => onSelectAllSessions(project.sessions)}>
                {project.sessions.every((s) => selectedSessions.has(s.path)) ? "☑" : "☐"} 全选
              </div>
              {project.sessions.map((session) => (
                <SessionRow
                  key={session.path}
                  session={session}
                  parentLabel={session.parentSession ? forkParentLabel(session.parentSession, project.sessions) : undefined}
                  active={session.path === activeSessionPath}
                  checked={selectedSessions.has(session.path)}
                  onToggleChecked={onToggleSessionSelect}
                  onOpen={() => onOpen(session)}
                  onDelete={() => onDeleteSession(session, isRemoteSection ? project : undefined)}
                  onContextMenu={onHandleSessionCtx ? (e) => onHandleSessionCtx(e, session, isRemoteSection ? project : undefined) : undefined}
                />
              ))}
            </>
          ) : isRemoteSection && (projectSessionStatus[project.key] === "loading" || projectSessionStatus[project.key] === "idle") ? <div className="placeholder">远程会话加载中…</div> : projectLoading[project.key] ? <div className="placeholder">加载中…</div> : <div className="placeholder">（无会话，点 + 新建）</div>}
        </div>
      )}
    </div>
  );
});

const ProjectGroupSection = memo(function ProjectGroupSection({
  title,
  titleIcon,
  emptyText,
  addTitle,
  onAdd,
  projects,
  expandedProjects,
  projectLoading,
  projectSessionStatus,
  selectedSessions,
  activeSessionPath,
  isProjectActive,
  onToggleProject,
  onDeleteProject,
  onNewProjectSession,
  onOpenSession,
  onOpenRemoteSession,
  onDeleteSession,
  onHandleSessionCtx,
  onSelectAllSessions,
  onToggleSessionSelect,
  isRemoteSection,
  isWslSection,
}: ProjectGroupSectionProps) {
  return (
    <div className="group-block">
      <div className="group-title group-title-row"><span className="group-title-label">{titleIcon && <Icon name={titleIcon} />}{title}</span><button className="group-add" onClick={onAdd} title={addTitle}>+</button></div>
      {projects.length === 0 ? <div className="placeholder">{emptyText}</div> : projects.map((project) => (
        <ProjectItem
          key={project.key}
          project={project}
          expanded={expandedProjects.has(project.key)}
          isRemoteSection={isRemoteSection}
          isWslSection={isWslSection}
          active={isProjectActive(project)}
          projectLoading={projectLoading}
          projectSessionStatus={projectSessionStatus}
          selectedSessions={selectedSessions}
          activeSessionPath={activeSessionPath}
          onToggleProject={onToggleProject}
          onDeleteProject={onDeleteProject}
          onNewProjectSession={onNewProjectSession}
          onOpenSession={onOpenSession}
          onOpenRemoteSession={onOpenRemoteSession}
          onDeleteSession={onDeleteSession}
          onHandleSessionCtx={onHandleSessionCtx}
          onSelectAllSessions={onSelectAllSessions}
          onToggleSessionSelect={onToggleSessionSelect}
        />
      ))}
    </div>
  );
});

interface WslConnectionSectionProps {
  title: string;
  titleIcon?: IconName;
  emptyText: string;
  connections: WslConnectionGroup[];
  expandedProjects: Set<string>;
  projectLoading: Record<string, boolean>;
  projectSessionStatus: Record<string, "idle" | "loading" | "ready" | "empty" | "error">;
  selectedSessions: Set<string>;
  activeSessionPath: string | null;
  isProjectActive: (project: ProjectGroup) => boolean;
  onToggleProject: (project: ProjectGroup) => void;
  onDeleteProject: (project: ProjectGroup) => void;
  onNewProjectSession: (project: ProjectGroup) => void;
  onOpenRemoteSession?: (project: ProjectGroup, session: SessionItem) => void;
  onDeleteSession: (session: SessionItem, project?: ProjectGroup) => void;
  onHandleSessionCtx?: (e: React.MouseEvent, session: SessionItem, project?: ProjectGroup) => void;
  onSelectAllSessions: (sessions: SessionItem[]) => void;
  onToggleSessionSelect: (path: string) => void;
  onWslConnect: (distro: string) => void;
  onAddWslProject: (distro: string) => void;
}

/** WSL sidebar section: each distro is a connection node with a + that opens
 *  the folder picker; projects (folders) hang beneath it. */
const WslConnectionSection = memo(function WslConnectionSection({
  title, titleIcon, emptyText, connections, expandedProjects, projectLoading,
  projectSessionStatus, selectedSessions, activeSessionPath, isProjectActive,
  onToggleProject, onDeleteProject, onNewProjectSession, onOpenRemoteSession,
  onDeleteSession, onHandleSessionCtx, onSelectAllSessions, onToggleSessionSelect,
  onWslConnect, onAddWslProject,
}: WslConnectionSectionProps) {
  const [openConnections, setOpenConnections] = useState<Set<string>>(new Set());
  const toggleConnection = (distro: string) => {
    setOpenConnections((prev) => {
      const next = new Set(prev);
      if (next.has(distro)) next.delete(distro);
      else next.add(distro);
      return next;
    });
  };
  return (
    <div className="group-block">
      <div className="group-title"><span className="group-title-label">{titleIcon && <Icon name={titleIcon} />}{title}</span></div>
      {connections.length === 0 ? <div className="placeholder">{emptyText}</div> : connections.map((conn) => {
        const isOpen = openConnections.has(conn.distro);
        return (
          <div key={conn.distro} className="wsl-connection">
            <div
              className={`project-row${conn.connected ? " wsl-connected" : ""}`}
              onClick={() => {
                if (!conn.connected) { void onWslConnect(conn.distro); return; }
                // Connected: activate the tab AND toggle the project list.
                void onWslConnect(conn.distro);
                toggleConnection(conn.distro);
              }}
              title={conn.connected ? `🐧 ${conn.distro}（点击收起/展开）` : `连接 ${conn.distro}`}
            >
              <span className="tree-chevron">{isOpen ? "▾" : "▸"}</span>
              <span className="project-icon"><Icon name="penguin" /></span>
              <span className="project-name">{conn.distro}</span>
              <span className={`server-state-dot ${conn.dot.cls}`} title={conn.dot.label} role="img" aria-label={conn.dot.label} />
              {!conn.connected && <span className="wsl-connect-hint">连接</span>}
              <button
                className="row-action"
                onClick={(e) => { e.stopPropagation(); void onAddWslProject(conn.distro); }}
                title={`在 ${conn.distro} 中选择目录创建项目`}
              >+</button>
            </div>
            {isOpen && (
              <div className="wsl-projects">
                {conn.projects.length === 0 ? (
                  <div className="placeholder">暂无项目，点击右侧 + 选择目录</div>
                ) : conn.projects.map((project) => (
                  <ProjectItem
                    key={project.key}
                    project={project}
                    expanded={expandedProjects.has(project.key)}
                    isRemoteSection
                    isWslSection
                    active={isProjectActive(project)}
                    projectLoading={projectLoading}
                    projectSessionStatus={projectSessionStatus}
                    selectedSessions={selectedSessions}
                    activeSessionPath={activeSessionPath}
                    onToggleProject={onToggleProject}
                    onDeleteProject={onDeleteProject}
                    onNewProjectSession={onNewProjectSession}
                    onOpenRemoteSession={onOpenRemoteSession}
                    onDeleteSession={onDeleteSession}
                    onHandleSessionCtx={onHandleSessionCtx}
                    onSelectAllSessions={onSelectAllSessions}
                    onToggleSessionSelect={onToggleSessionSelect}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

interface RemoteServerSectionProps {
  title: string;
  titleIcon?: IconName;
  emptyText: string;
  servers: RemoteServerGroup[];
  expandedProjects: Set<string>;
  projectLoading: Record<string, boolean>;
  projectSessionStatus: Record<string, "idle" | "loading" | "ready" | "empty" | "error">;
  selectedSessions: Set<string>;
  activeSessionPath: string | null;
  isProjectActive: (project: ProjectGroup) => boolean;
  onToggleProject: (project: ProjectGroup) => void;
  onDeleteProject: (project: ProjectGroup) => void;
  onNewProjectSession: (project: ProjectGroup) => void;
  onOpenRemoteSession?: (project: ProjectGroup, session: SessionItem) => void;
  onDeleteSession: (session: SessionItem, project?: ProjectGroup) => void;
  onHandleSessionCtx?: (e: React.MouseEvent, session: SessionItem, project?: ProjectGroup) => void;
  onSelectAllSessions: (sessions: SessionItem[]) => void;
  onToggleSessionSelect: (path: string) => void;
  onAddServer: () => void;
  onConnectServer: (server: RemoteServerGroup) => Promise<boolean> | void;
  onOpenServerTerminal: (server: RemoteServerGroup) => void;
  onAddProjectForServer: (server: RemoteServerGroup) => void;
}

/** SSH server section: each server (user@host) is a connection node with its
 *  project folders hanging beneath it — mirrors the WSL section. The header +
 *  opens the connect dialog; each node's + browses THAT server's directories
 *  (the old picker always targeted the first remote tab, which made a second
 *  server impossible to reach). Clicking a connected node toggles its
 *  projects; the terminal icon opens the raw server shell on demand — in any
 *  connection state, since that shell is also where a password is entered. */
const RemoteServerSection = memo(function RemoteServerSection({
  title, titleIcon, emptyText, servers, expandedProjects, projectLoading,
  projectSessionStatus, selectedSessions, activeSessionPath, isProjectActive,
  onToggleProject, onDeleteProject, onNewProjectSession, onOpenRemoteSession,
  onDeleteSession, onHandleSessionCtx, onSelectAllSessions, onToggleSessionSelect,
  onAddServer, onConnectServer, onOpenServerTerminal, onAddProjectForServer,
}: RemoteServerSectionProps) {
  const [openServers, setOpenServers] = useState<Set<string>>(new Set());
  const toggleServer = (key: string) => {
    setOpenServers((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  return (
    <div className="group-block">
      <div className="group-title group-title-row">
        <span className="group-title-label">{titleIcon && <Icon name={titleIcon} />}{title}</span>
        <button className="group-add" onClick={onAddServer} title="连接新的服务器">+</button>
      </div>
      {servers.length === 0 ? <div className="placeholder">{emptyText}</div> : servers.map((server) => {
        const isOpen = openServers.has(server.key);
        const status = server.status;
        // The dot next to the address is the whole connection readout: green =
        // SSH ready, pulsing = connecting, red = failed, hollow = idle. A
        // server whose auth needs a password reads "需要登录" until the dialog
        // supplies one.
        const dotLabel =
          status === "connected" ? `${server.label} 已连接` :
          status === "connecting" ? `${server.label} 连接中…` :
          status === "failed" ? `${server.label} 连接失败` :
          server.needPassword ? `${server.label} 需要登录` : `${server.label} 未连接`;
        return (
          <div key={server.key} className="remote-server-connection">
            <div
              className={`project-row${status === "connected" ? " server-connected" : ""}`}
              onClick={() => {
                if (status !== "connected") {
                  // Connect (or reconnect after a failure) in the background,
                  // then reveal the projects once the shell is confirmed alive.
                  // No tab is opened — the SSH handle stays out of the way.
                  const p = onConnectServer(server) as Promise<boolean> | undefined;
                  if (p?.then) void p.then((ok) => { if (ok) toggleServer(server.key); });
                  return;
                }
                // Connected: just toggle the projects. The live connection is
                // a background handle; use the terminal icon to open its shell.
                toggleServer(server.key);
              }}
              title={status === "connected" ? `${server.label}（点击收起/展开）` : `连接 ${server.label}`}
            >
              <span className="tree-chevron">{isOpen ? "▾" : "▸"}</span>
              <span className="project-icon"><Icon name="globe" /></span>
              <span className="project-name">{server.label}</span>
              <span
                className={`server-state-dot ${status}${status === "disconnected" && server.needPassword ? " need-password" : ""}`}
                title={dotLabel}
                role="img"
                aria-label={dotLabel}
              />
              {/* Always enabled — even when the server reads "未连接"/"连接失败":
                  the terminal IS the login surface (ssh asks for the password in
                  there), so a click must open a shell instead of doing nothing.
                  The dot next to the address carries the connectivity readout. */}
              <button
                className="row-action server-terminal-btn"
                onClick={(e) => { e.stopPropagation(); onOpenServerTerminal(server); }}
                title={
                  status === "connected"
                    ? `打开 ${server.label} 的远程终端`
                    : status === "connecting"
                      ? `打开 ${server.label} 的远程终端（SSH 正在连接）`
                      : `打开 ${server.label} 的远程终端（${status === "failed" ? "上次连接失败" : "尚未连接"}，将新建 SSH 终端；需密码时在终端里输入）`
                }
              ><Icon name="terminal" /></button>
              <button
                className="row-action server-add-btn"
                onClick={(e) => { e.stopPropagation(); void onAddProjectForServer(server); }}
                title={`在 ${server.label} 中选择目录创建项目`}
              >+</button>
              <button
                className="row-delete"
                onClick={(e) => { e.stopPropagation(); void useSessionsStore.getState().deleteServer(server); }}
                title={`删除服务器 ${server.label}`}
              >×</button>
            </div>
            {isOpen && (
              <div className="remote-server-projects">
                {server.projects.length === 0 ? (
                  <div className="placeholder">暂无项目，点击右侧 + 选择目录</div>
                ) : server.projects.map((project) => (
                  <ProjectItem
                    key={project.key}
                    project={project}
                    expanded={expandedProjects.has(project.key)}
                    isRemoteSection
                    active={isProjectActive(project)}
                    projectLoading={projectLoading}
                    projectSessionStatus={projectSessionStatus}
                    selectedSessions={selectedSessions}
                    activeSessionPath={activeSessionPath}
                    onToggleProject={onToggleProject}
                    onDeleteProject={onDeleteProject}
                    onNewProjectSession={onNewProjectSession}
                    onOpenRemoteSession={onOpenRemoteSession}
                    onDeleteSession={onDeleteSession}
                    onHandleSessionCtx={onHandleSessionCtx}
                    onSelectAllSessions={onSelectAllSessions}
                    onToggleSessionSelect={onToggleSessionSelect}
                  />
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
});

/**
 * fork / clone 出来的会话的来源，给「分支」角标的悬停说明用。来源在同一个项目里就用它的
 * 标题（与侧栏那一行同一个 `sessionLabel`）；不在（被删了 / 别的目录）就退回文件名里的
 * 时间戳，至少说得出「哪一次的会话」。
 */
function forkParentLabel(parentPath: string, siblings: readonly SessionItem[]): string {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const parent = siblings.find((s) => norm(s.path) === norm(parentPath));
  if (parent) return sessionLabel(parent);
  const base = norm(parentPath).split("/").pop() ?? parentPath;
  const stamp = base.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})/);
  return stamp ? `${stamp[1]} ${stamp[2]}:${stamp[3]} 的会话（已不在列表中）` : base;
}

interface SessionRowProps {
  session: SessionItem;
  /** 有值 = 这是一条 fork / clone 出来的会话（`parentSession`），值是来源的显示名。 */
  parentLabel?: string;
  active?: boolean;
  checked: boolean;
  onToggleChecked: (path: string) => void;
  onOpen: () => void;
  onDelete: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}

const SessionRow = memo(function SessionRow({ session, parentLabel, active, checked, onToggleChecked, onOpen, onDelete, onContextMenu }: SessionRowProps) {
  // Remote metadata-only entries (not yet hydrated) carry no name/firstMessage
  // and a placeholder count of 0 — rendering "0 条" would be misleading. The
  // predicate is shared with the project-level "正在补全…" note, so the two
  // cannot disagree (stores/sessionsStore.ts: needsHydration).
  const hydrating = needsHydration(session);
  return (
    <div
      className={`session-row${active ? " active" : ""}`}
      data-session-path={session.path}
      onClick={onOpen}
      onContextMenu={onContextMenu}
      title={session.firstMessage || "会话信息加载中…"}
    >
      <input type="checkbox" className="session-check" checked={checked} onChange={() => onToggleChecked(session.path)} onClick={(e) => e.stopPropagation()} />
      <div className="session-body">
        <div className="session-preview">{sessionLabel(session)}</div>
        <div className="session-meta">
          {parentLabel !== undefined && (
            <span className="session-fork-badge" title={`分支自：${parentLabel}`}>分支</span>
          )}
          <span>{hydrating ? "同步中…" : `${session.messageCount} 条`}</span>
          <span>{relativeTime(session.mtime)}</span>
        </div>
      </div>
      <button className="row-delete session-delete" onClick={(e) => { e.stopPropagation(); onDelete(); }} title="删除会话">×</button>
    </div>
  );
});

// --- Tree row ---------------------------------------------------------------

interface TreeRowProps {
  node: FileNode;
  depth: number;
  isExpanded: boolean;
  expandedPaths: Set<string>;
  onToggle: (path: string) => void;
  onOpen: (path: string, followed: boolean) => void;
  onContextMenu: (e: React.MouseEvent, node: FileNode) => void;
}

const TreeRow = memo(function TreeRow({ node, depth, isExpanded, expandedPaths, onToggle, onOpen, onContextMenu }: TreeRowProps) {
  const isDir = node.type === "directory";
  // The previewed file (right pane) is highlighted so its tree row is
  // unambiguous; auto-follow (pi editing) and manual clicks both set it.
  const previewed = useTreeStore((s) => s.previewPath) === node.path;
  return (
    <>
      <div
        className={`tree-row${isDir ? " tree-dir" : ""}${previewed ? " previewed" : ""}`}
        style={{ paddingLeft: `${depth * 12 + 6}px` }}
        onClick={() => (isDir ? onToggle(node.path) : onOpen(node.path, false))}
        onContextMenu={(e) => onContextMenu(e, node)}
      >
        <span className="tree-chevron">{isDir ? (isExpanded ? "▾" : "▸") : ""}</span>
        <span className="tree-icon"><Icon name={isDir ? (isExpanded ? "folder-open" : "folder") : "file"} /></span>
        <span className="tree-name">{node.name}</span>
        {previewed && <span className="tree-previewed-badge" title="右侧预览中">预览</span>}
      </div>
      {isDir && isExpanded && node.children && (
        <>{node.children.map((c) => (
          <TreeBranch
            key={c.path}
            node={c}
            depth={depth + 1}
            expandedPaths={expandedPaths}
            onToggle={onToggle}
            onOpen={onOpen}
            onContextMenu={onContextMenu}
          />
        ))}</>
      )}
      {/* Lazy tree: an expanded dir whose children haven't loaded yet. */}
      {isDir && isExpanded && node.children === undefined && (
        <div className="tree-row" style={{ paddingLeft: `${(depth + 1) * 12 + 6}px` }}>
          <span className="tree-name tree-muted">…加载中</span>
        </div>
      )}
    </>
  );
});

interface TreeBranchProps {
  node: FileNode;
  depth: number;
  expandedPaths: Set<string>;
  onToggle: (path: string) => void;
  onOpen: (path: string, followed: boolean) => void;
  onContextMenu: (e: React.MouseEvent, node: FileNode) => void;
}

const TreeBranch = memo(function TreeBranch({ node, depth, expandedPaths, onToggle, onOpen, onContextMenu }: TreeBranchProps) {
  return (
    <TreeRow
      node={node}
      depth={depth}
      isExpanded={expandedPaths.has(node.path)}
      expandedPaths={expandedPaths}
      onToggle={onToggle}
      onOpen={onOpen}
      onContextMenu={onContextMenu}
    />
  );
});

// --- Helpers ----------------------------------------------------------------

function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  const min = 60_000, hr = 3_600_000, day = 86_400_000;
  if (diff < min) return "刚刚";
  if (diff < hr) return `${Math.floor(diff / min)}分钟前`;
  if (diff < day) return `${Math.floor(diff / hr)}小时前`;
  if (diff < 7 * day) return `${Math.floor(diff / day)}天前`;
  return new Date(ms).toLocaleDateString();
}

