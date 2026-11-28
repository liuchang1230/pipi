// Middle pane: tab bar + one xterm per tab. Subscribes only to the tabs
// slice; tab lifecycle actions (create/close/select) are tabsStore actions,
// so the only props are the theme and the two dialog openers.
//
// Live color-scheme push lives here, keyed on theme ONLY: new tabs get their
// palette from main's COLORFGBG injection, so a running pi only needs a
// `CSI ?997` nudge when the mode actually flips. (The old effect depended on
// [theme, tabs] and re-pushed to every running pi on every tab-list change.)
import { memo, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { TERMINAL_THEMES } from "../../../shared/terminal-theme";
import { openExternalSafe } from "../openExternal";
// Keep Windows IME candidate/preedit anchored to pi's visible TUI caret.
import { attachImeHeuristic } from "../xterm-ime-anchor";
import { useTabsStore } from "../stores/tabsStore";
import { useViewerStore } from "../stores/viewerStore";
import { useChatStore } from "../stores/chatStore";
import { useExtensionUiStore } from "../stores/extensionUiStore";
import { projectLabelForTab, tabHoverInfo } from "../project-label";
import { decodeOsc52, OSC7501_SUPPORT_REPLY, parseProgramStatus } from "../terminal-protocol";
import { useUiStore } from "../stores/uiStore";
import type { TabInfo } from "../stores/types";
import { ChatView } from "./ChatPane";
import { Icon } from "../components/Icon";

interface TerminalViewProps {
  tabId: string;
  theme: "dark" | "light";
  active: boolean;
  onResize: (cols: number, rows: number) => void;
}

/** One line for the tab badge's tooltip: what pi says it is doing. */
function statusTooltip(status: { state: string; kind?: string; msg?: string; progress?: number }): string {
  const label =
    status.state === "working"
      ? "运行中"
      : status.state === "blocked"
        ? status.kind === "permission"
          ? "等待授权"
          : status.kind === "auth"
            ? "等待登录"
            : "等待输入"
        : status.state === "done"
          ? "已完成"
          : status.state === "error"
            ? "已失败"
            : "空闲";
  const parts = [label];
  if (status.progress !== undefined) parts.push(`${status.progress}%`);
  if (status.msg) parts.push(status.msg);
  return parts.join(" · ");
}

function TerminalView({ tabId, theme, active, onResize }: TerminalViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sizeRef = useRef({ width: 0, height: 0 });
  const themeRef = useRef(theme);
  themeRef.current = theme;

  useEffect(() => {
    if (!containerRef.current) return;
    const term = new Terminal({
      fontFamily: '"Cascadia Code", "Sarasa Mono SC", "Microsoft YaHei Mono", "Noto Sans Mono CJK SC", "Microsoft YaHei", "Consolas", monospace',
      fontSize: 13,
      cursorBlink: false,
      cursorStyle: "bar",
      allowProposedApi: true,
      scrollback: 50000,
      smoothScrollDuration: 0,
      scrollOnUserInput: true,
      // pi's TUI redraws with `\x1b[2J` (ED2) inside DEC 2026 sync blocks
      // (tui.ts fullRender). xterm's default ED2 blanks the visible rows IN
      // PLACE — while the user is scrolled up reading history, pi's next
      // redraw would erase the very lines being read (xtermjs#5620/#5801,
      // same pattern as claude-code/codex). PuTTY-style: push the erased
      // rows into scrollback instead, so history survives redraws.
      scrollOnEraseInDisplay: true,
      theme: TERMINAL_THEMES[theme].xterm,
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: async (_event, uri) => {
          const resolved = await window.api.file.resolveLink({ href: uri, tabId });
          if (resolved.ok) {
            await useViewerStore.getState().openFile(resolved.relPath, false, { tabId: resolved.tabId, rootPath: resolved.rootPath });
          } else {
            openExternalSafe(uri);
          }
        },
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(containerRef.current);
    fit.fit();
    // fit() depends on the font measurement (cellHeight); on the FIRST call
    // the font may not be ready yet and fit() returns early (cellHeight===0
    // guard), leaving the terminal at its initial rows with a big empty band
    // of --terminal-bg below it. Retry until the rows settle: once on the
    // first render (font measured), plus a bounded fallback timer chain.
    let fitTries = 0;
    let fitTimer: ReturnType<typeof setTimeout> | null = null;
    const retryFit = () => {
      fitTimer = null;
      if (fitTries >= 15) return;
      fitTries++;
      const before = { cols: term.cols, rows: term.rows };
      try {
        fit.fit();
      } catch {
        /* container not ready */
      }
      if (term.cols !== before.cols || term.rows !== before.rows) {
        onResize(term.cols, term.rows); // pty must learn the real size
        return;
      }
      fitTimer = setTimeout(retryFit, 120); // still not measured — wait
    };
    const retryOnFirstRender = term.onRender(() => {
      retryOnFirstRender.dispose();
      retryFit();
    });
    fitTimer = setTimeout(retryFit, 300); // fallback if no render fires
    // Instant feedback while the pty/pi boots: a dim placeholder that the
    // first real frame (pi TUI / shell prompt) overwrites. Without it the
    // pane sits blank for the ~1s pi takes to start.
    term.write("\r\n\x1b[2m正在启动会话…\x1b[0m\r\n");
    termRef.current = term;
    fitRef.current = fit;
    // Focus the input textarea while THIS tab is active — xterm only
    // receives keystrokes while its helper textarea is focused, and a
    // freshly opened session starts unfocused (typing would do nothing).
    if (active) termRef.current?.focus();
    const ime = attachImeHeuristic(term);

    // Pipe user input → pty. This deliberately uses one-way IPC: invoke()
    // allocates a Promise and a reply message for every key. During pi's
    // frequent full-screen redraws that backlog can starve the renderer and
    // make Windows IME / typing look frozen.
    const disp = term.onData((data) => {
      window.api.tab.writeInput(tabId, data);
    });

    // OSC 52 — a program asking "the terminal" to set the clipboard (pi's
    // /copy over SSH, nvim, tmux). xterm.js ignores it unless a handler is
    // registered, which is exactly why remote copies silently did nothing.
    const osc52 = term.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52(data);
      if (text !== null) void window.api.clipboard.writeText(text);
      return true;
    });

    // OSC 7501 (Program Status Protocol) — pi only reports after the terminal
    // answers its support query, so answering is what turns the feature on.
    // The record lands in the tabs store and is drawn on the tab: a pi running
    // in a pty is otherwise invisible to the app.
    const osc7501 = term.parser.registerOscHandler(7501, (data) => {
      const parsed = parseProgramStatus(data);
      if (parsed.kind === "query") {
        void window.api.tab.write(tabId, OSC7501_SUPPORT_REPLY);
      } else if (parsed.kind === "report") {
        const record = parsed.record;
        if (record.state === "clear") {
          useTabsStore.getState().setProgramStatus(tabId, null);
        } else {
          useTabsStore.getState().setProgramStatus(tabId, { ...record, at: Date.now() });
        }
      }
      return true;
    });

    // Copy / paste handling — terminal eats Ctrl+C/V so we intercept here.
    const keyHandler = (e: KeyboardEvent) => {
      // Shift+Enter → insert newline (pi keybinding `tui.input.newLine`)
      if (e.key === "Enter" && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.type === "keydown") {
        window.api.tab.writeInput(tabId, "\n");
        return false;
      }
      if (e.ctrlKey && e.key === "c" && term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection()).catch(() => {
          document.execCommand("copy");
        });
        return false;
      }
      if (e.ctrlKey && e.key === "v" && e.type === "keydown") {
        navigator.clipboard.readText().then((text) => {
          term.paste(text);
        }).catch(() => {});
        return false;
      }
      return true;
    };
    term.attachCustomKeyEventHandler(keyHandler);

    // Right-click context menu for copy/paste.
    const ctxHandler = (e: MouseEvent) => {
      e.preventDefault();
      if (term.hasSelection()) {
        navigator.clipboard.writeText(term.getSelection()).catch(() => {
          document.execCommand("copy");
        });
      } else {
        navigator.clipboard.readText().then((text) => {
          term.paste(text);
        }).catch(() => {});
      }
    };
    term.element?.addEventListener("contextmenu", ctxHandler);
    // Pipe pty output → terminal. pi queries the terminal's color scheme
    // with `CSI ? 996 n` at startup; answer it (1=dark, 2=light) so pi's
    // auto theme resolves to the app's mode deterministically, and so pi
    // keeps its color-scheme notification listener armed (auto sync).
    let schemeBuf = "";
    // Let xterm drain output once per animation frame. Calling write() for
    // every IPC delivery competes directly with keyboard/IME event handling
    // when pi redraws rapidly; batching preserves byte order while keeping
    // input responsive.
    let pendingOutput = "";
    let outputFrame: number | null = null;
    const flushOutput = () => {
      outputFrame = null;
      if (!pendingOutput) return;
      const output = pendingOutput;
      pendingOutput = "";
      term.write(output);
    };
    const offData = window.api.onTabData(tabId, (data) => {
      pendingOutput += data;
      if (outputFrame === null) outputFrame = requestAnimationFrame(flushOutput);
      schemeBuf += data;
      if (schemeBuf.includes("\x1b[?996n")) {
        schemeBuf = "";
        window.api.tab.write(tabId, themeRef.current === "dark" ? "\x1b[?997;1n" : "\x1b[?997;2n");
      } else if (schemeBuf.length > 32) {
        schemeBuf = schemeBuf.slice(-32);
      }
    });
    const offExit = window.api.onTabExit(tabId, () => {
      term.write("\r\n\x1b[2m[进程已退出]\x1b[0m\r\n");
      // OSC 7501 lifetime: working/blocked/idle die with the process; done and
      // error are meant to survive until the user has looked at them.
      const status = useTabsStore.getState().programStatus[tabId];
      if (status && (status.state === "working" || status.state === "blocked" || status.state === "idle")) {
        useTabsStore.getState().setProgramStatus(tabId, null);
      }
    });

    // Report initial size.
    onResize(term.cols, term.rows);

    // Resize observer → refit + notify pty.
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      if (width === sizeRef.current.width && height === sizeRef.current.height) return;
      sizeRef.current = { width, height };
      try {
        const viewportY = term.buffer.active.viewportY;
        fit.fit();
        if (viewportY > 0) term.scrollToLine(viewportY);
        onResize(term.cols, term.rows);
      } catch {
        /* container not ready */
      }
    });
    const rect = containerRef.current.getBoundingClientRect();
    sizeRef.current = { width: Math.round(rect.width), height: Math.round(rect.height) };
    ro.observe(containerRef.current);

    return () => {
      if (fitTimer) clearTimeout(fitTimer);
      term.element?.removeEventListener("contextmenu", ctxHandler);
      disp.dispose();
      if (outputFrame !== null) cancelAnimationFrame(outputFrame);
      // Do not discard output already delivered by main during unmount.
      flushOutput();
      offData();
      offExit();
      osc52.dispose();
      osc7501.dispose();
      ro.disconnect();
      ime.detach();
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  // OSC 7501 lifetime: done/error survive process exit and the shell prompt on
  // purpose, so the user finds them after looking away. Coming back to the tab
  // is that "looking" moment — clear then, and only then.
  useEffect(() => {
    if (!active) return;
    const status = useTabsStore.getState().programStatus[tabId];
    if (status && (status.state === "done" || status.state === "error")) {
      useTabsStore.getState().setProgramStatus(tabId, null);
    }
  }, [active, tabId]);

  // Refocus when THIS tab becomes the active one (switching tabs must hand
  // the keyboard straight back to the terminal, not leave it unfocused).
  // The window-focus listener lives here too so its closure always sees the
  // CURRENT active value (a stale first-render value would skip refocus);
  // switching away and back would otherwise leave the previous tab's
  // textarea swallowing keystrokes invisibly.
  useEffect(() => {
    if (!active) return;
    termRef.current?.focus();
    const onWinFocus = () => termRef.current?.focus();
    window.addEventListener("focus", onWinFocus);
    return () => window.removeEventListener("focus", onWinFocus);
  }, [active]);

  // Update theme without destroying the terminal.
  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    t.options.theme = TERMINAL_THEMES[theme].xterm;
  }, [theme]);

  return <div className="terminal-container" ref={containerRef} />;
}

interface TerminalHostProps {
  visibleTabs: TabInfo[];
  activeTab: string | null;
  theme: "dark" | "light";
}

const TerminalHost = memo(function TerminalHost({ visibleTabs, activeTab, theme }: TerminalHostProps) {
  // The extension UI surface is bound to the TAB's lifetime, not to a view's
  // mount: a tab in terminal mode renders TerminalView (ChatView unmounts) and
  // pi's setStatus/setWidget frames are one-shot, so a view-owned subscription
  // would lose them permanently. Main owns the state; this subscribes per open
  // tab and pulls the snapshot once (see stores/extensionUiStore.ts).
  const syncAttached = useExtensionUiStore((s) => s.syncAttached);
  const tabIds = visibleTabs.map((t) => t.id).join("\u0000");
  useEffect(() => {
    syncAttached(tabIds ? tabIds.split("\u0000") : []);
  }, [tabIds, syncAttached]);

  // A tab is "painted" when it is the active one. All tabs stay mounted
  // (hidden ones too) — a connection tab's terminal is the SSH pty, so it
  // must never unmount or the remote disconnects. Only the active tab is
  // visible; when nothing is active (e.g. the first connect left only a
  // background connection tab) show a hint overlay instead of a blank pane.
  const activeShown = visibleTabs.some((t) => t.id === activeTab);
  return (
    <div className="terminal-wrap">
      {visibleTabs.map((tab) => {
        const active = tab.id === activeTab;
        return (
          <div key={tab.id} className={`terminal-pane${active ? " active" : " hidden"}`}>
            {tab.mode === "rpc" || tab.mode === "sdk" ? (
              <ChatView tabId={tab.id} active={active} />
            ) : (
              <TerminalView
                tabId={tab.id}
                theme={theme}
                active={active}
                onResize={(cols, rows) => window.api.tab.resize(tab.id, cols, rows)}
              />
            )}
          </div>
        );
      })}
      {!activeShown && <div className="terminal-empty">从左侧连接服务器/选择项目，开始远程编程</div>}
    </div>
  );
});

interface TabBarProps {
  visibleTabs: TabInfo[];
  activeTab: string | null;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  onShowRemote: () => void;
  onShowModels: () => void;
}

const TabBar = memo(function TabBar({ visibleTabs, activeTab, onSelectTab, onCloseTab, onShowRemote, onShowModels }: TabBarProps) {
  // Connection tabs are live SSH terminals. They remain visible so a pending
  // password/keyboard-interactive prompt always has an accessible input surface.
  const active = visibleTabs.find((t) => t.id === activeTab);
  // One map for every tab: the tab bar is the only consumer, and subscribing
  // per-tab would mean one selector per rendered tab.
  const programStatus = useTabsStore((s) => s.programStatus);
  // A pty-backed pi tab can switch to the chat view (local → in-process SDK,
  // remote/WSL → RPC). Chat-backed tabs (rpc/sdk) are already in the chat view.
  const canSwitchToChat = !!active && active.pi && (active.mode === "pty" || active.mode === undefined);
  const [switching, setSwitching] = useState(false);
  return (
    <div className="tab-bar">
      <div className="tabs">
        {visibleTabs.map((t) => {
          // Project prefix: with several sessions of one project open, the tab
          // label (session name) alone does not say where the session lives.
          // Shown only when it adds information — a fresh tab is titled after
          // its folder and a connection tab after its host, so "agent · agent"
          // and "host · host" are both suppressed.
          const project = projectLabelForTab(t);
          const hover = tabHoverInfo(t, project);
          const panelStatus = programStatus[t.id];
          const showProject =
            !!project &&
            t.title.trim().length > 0 &&
            !t.title.includes(project.short) &&
            !project.short.includes(t.title.trim());
          return (
            <div
              key={t.id}
              className={`tab ${activeTab === t.id ? "active" : ""}${t.isRemote ? " remote" : ""}`}
              onClick={() => onSelectTab(t.id)}
            >
              {t.isWsl && <span className="tab-remote-icon"><Icon name="penguin" /></span>}
              {t.isRemote && !t.isWsl && <span className="tab-remote-icon"><Icon name="globe" /></span>}
              {t.isRemote && !t.isWsl && t.kind === "connection" && (
                <span
                  className={`tab-connection-state${t.sshState === "ready" ? " ready" : t.sshState === "failed" ? " failed" : " connecting"}`}
                  title={t.sshState === "ready" ? "SSH 已连接" : t.sshState === "failed" ? "SSH 连接失败" : "SSH 连接中"}
                  role="img"
                  aria-label={t.sshState === "ready" ? "SSH 已连接" : t.sshState === "failed" ? "SSH 连接失败" : "SSH 连接中"}
                />
              )}
              {panelStatus && (
                <span
                  className={`tab-status ${panelStatus.state}${panelStatus.kind ? ` ${panelStatus.kind}` : ""}`}
                  title={statusTooltip(panelStatus)}
                  role="img"
                  aria-label={statusTooltip(panelStatus)}
                />
              )}
              {showProject && (
                <span className="tab-project" title={project.full}>
                  {project.short}
                </span>
              )}
              <span className="tab-title">{t.title}</span>
              <button
                className="tab-close"
                onClick={(e) => { e.stopPropagation(); onCloseTab(t.id); }}
                title="关闭"
              >×</button>
              {hover && (
                // Instant hover card instead of a native title tooltip: the
                // native one delays ~1s, which defeats "glance and know which
                // conversation this is". pointer-events:none in CSS keeps the
                // card from stealing the tab's hover state.
                <span className="tab-tip" role="tooltip">
                  <span className="tab-tip-title">{hover.title}</span>
                  {hover.path && <span className="tab-tip-path">{hover.path}</span>}
                </span>
              )}
            </div>
          );
        })}
      </div>
      {canSwitchToChat && (
        <button
          className="tab-chat"
          disabled={switching}
          onClick={async () => {
            setSwitching(true);
            try {
              // Drop stale chat state so the remounted ChatView re-boots
              // (messages + stats come from pi via --session resume).
              useChatStore.getState().clear(activeTab!);
              await window.api.tab.rpcSwitchToChat(activeTab!);
              // tabs:update flips this tab to mode "rpc"; TerminalPane re-renders.
            } catch (e) {
              useUiStore.getState().showToast(`切换到聊天视图失败: ${e instanceof Error ? e.message : String(e)}`, "err");
            } finally {
              setSwitching(false);
            }
          }}
          title="切换为聊天视图"
        >
          聊天视图
        </button>
      )}
      <button className="tab-remote" onClick={onShowModels} title="模型配置"><Icon name="robot" /></button>
      <button className="tab-remote" onClick={onShowRemote} title="连接远程服务器（SSH）· 不是网络状态"><Icon name="globe" /></button>
    </div>
  );
});

export function TerminalPane({
  theme,
  onShowRemote,
  onShowModels,
}: {
  theme: "dark" | "light";
  onShowRemote: () => void;
  onShowModels: () => void;
}) {
  const tabs = useTabsStore((s) => s.tabs);
  const activeTab = useTabsStore((s) => s.activeTab);
  const closeTab = useTabsStore((s) => s.closeTab);
  const selectTab = useTabsStore((s) => s.selectTab);

  // Live color-scheme push on mode flip only (deps [theme], tabs read
  // non-reactively). See file header for why the old [theme, tabs] dep was
  // wasteful.
  useEffect(() => {
    const seq = theme === "dark" ? "\x1b[?997;1n" : "\x1b[?997;2n";
    for (const tab of useTabsStore.getState().tabs) {
      if (tab.pi) {
        window.api.tab.write(tab.id, seq).catch(() => {});
      }
    }
  }, [theme]);

  return (
    <main className="main">
      <TabBar
        visibleTabs={tabs}
        activeTab={activeTab}
        onSelectTab={(id) => void selectTab(id)}
        onCloseTab={(id) => void closeTab(id)}
        onShowRemote={onShowRemote}
        onShowModels={onShowModels}
      />
      <TerminalHost visibleTabs={tabs} activeTab={activeTab} theme={theme} />
    </main>
  );
}
