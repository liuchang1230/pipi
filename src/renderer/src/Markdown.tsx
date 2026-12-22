/**
 * Shared Markdown renderer for chat messages and file previews.
 *
 * Uses react-markdown + remark-gfm (tables, strikethrough, task lists) +
 * remark-math（$…$ / $$…$$，以及 math-text.ts 把 \[…\] \(…\) 归一后的形态）
 * + rehype-highlight (syntax-highlighted code blocks). The highlight.js theme
 * is toggled via CSS `data-theme` so it follows the app theme.
 */
import React, { cloneElement, isValidElement, lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import type { PluggableList } from "unified";
import ReactMarkdown from "react-markdown";
import { openExternalSafe } from "./openExternal";
import { useViewerStore } from "./stores/viewerStore";
import { useTabsStore } from "./stores/tabsStore";
import { useUiStore } from "./stores/uiStore";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import { preprocessLatexDelimiters } from "./math-text";
import { useLinkMenuStore } from "./link-context-menu";
import { linkIconName } from "./link-icon";
import { splitCjkRuns, terminalGridExtra } from "./terminal-grid";
import { Icon } from "./components/Icon";
import { CopyButton } from "./components/CopyButton";

// Import the light theme globally. Dark-mode overrides live in styles.css
// under [data-theme="dark"] so they scope correctly without theme-specific JS.
import "highlight.js/styles/github.css";

// KaTeX 是懒加载 chunk（见 MathKatex.tsx 文件头）：加载期间原样显示 LaTeX 源码。
const MathKatex = lazy(() => import("./MathKatex"));

function MathView({ latex, display }: { latex: string; display: boolean }) {
  return (
    <Suspense fallback={<code className="math-raw">{latex}</code>}>
      <MathKatex latex={latex} display={display} />
    </Suspense>
  );
}

interface MarkdownProps {
  content: string;
  /** Above this size, skip syntax highlighting to keep the renderer responsive. */
  plainCode?: boolean;
  /** Chat/terminal transcripts may contain literal `~~` decorations. */
  disableStrikeThrough?: boolean;
  className?: string;
  onContextMenu?: (e: React.MouseEvent) => void;
  currentPath?: string;
}

/**
 * Markdown <img>: renders external/data URLs directly; local relative paths
 * are resolved against the current file and served as base64 data URLs (same
 * origin as the right-panel viewer, so images work in file previews and chat).
 */
const MarkdownImage = memo(function MarkdownImage({
  src,
  alt,
  currentPath,
}: {
  src?: string;
  alt?: string;
  currentPath?: string;
}) {
  const isExternal = !src || /^(https?:|data:)/i.test(src);
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (isExternal) return; // render src as-is
    let alive = true;
    setDataUrl(null);
    setFailed(false);
    const st = useViewerStore.getState();
    void (async () => {
      const resolved = await window.api.file.resolveLink({
        currentPath,
        href: src!,
        tabId: st.currentFile?.tabId,
        rootPath: st.currentFile?.rootPath,
      });
      if (!alive) return;
      if (!resolved.ok) {
        setFailed(true);
        return;
      }
      const res = await window.api.file.read(resolved.tabId, resolved.relPath, resolved.rootPath);
      if (!alive) return;
      if (res.error) {
        setFailed(true);
        return;
      }
      if (res.image) {
        setDataUrl(`data:${res.image.mimeType};base64,${res.image.base64}`);
        return;
      }
      if (res.isBinary) {
        setFailed(true); // over the preview size cap (or unsupported binary) — same visible outcome
        return;
      }
      setFailed(true); // text file referenced as an image
    })().catch(() => {
      if (alive) setFailed(true);
    });
    return () => {
      alive = false;
    };
  }, [src, currentPath, isExternal]);

  if (isExternal) return <img src={src} alt={alt ?? ""} loading="lazy" />;
  if (dataUrl) return <img src={dataUrl} alt={alt ?? ""} loading="lazy" />;
  if (failed) return <span className="markdown-img-failed" title={src}><Icon name="image" /> 图片加载失败</span>;
  return <span className="markdown-img-loading"><Icon name="image" /> 图片加载中…</span>;
});

/**
 * Plugin/config arrays are hoisted to module level: React.memo compares props
 * shallowly, and an inline `[remarkGfm]` array was a NEW identity on every
 * render, so every parent re-render (a streamed token on a SIBLING message is
 * enough) re-ran remark+rehype-highlight for every already-finished message.
 * With stable identities the memo actually stops that work.
 */
const REMARK_PLUGINS: PluggableList = [remarkGfm, remarkMath];
/** Tilde-as-strikethrough off (see the note in Markdown below). */
const REMARK_PLUGINS_NO_STRIKE: PluggableList = [
  remarkGfm,
  // remark-gfm's options object keyed by plugin — cast because Pluggable is a
  // function union and the option-tuple form is valid at runtime.
  [remarkGfm, { singleTilde: false }] as unknown as NonNullable<PluggableList[number]>,
  remarkMath,
];
const REHYPE_PLUGINS: PluggableList = [rehypeHighlight];
const MarkdownImageComponent = (props: { src?: string; alt?: string; node?: unknown }) => (
  <MarkdownImage src={props.src} alt={props.alt} />
);

/** 代码块 = 原 <pre> + 右上角复制。文本取自 DOM 的 textContent（点击时），所以
 *  高亮插入的 <span> 不影响内容，复制出来与源码逐字一致。
 *  例外：块级数学（remark-math 产出的 pre>code.language-math）不走 pre ——
 *  MathCode 自己渲染 KaTeX，套 pre+复制按钮是错的形状。 */
type PreProps = React.ComponentProps<"pre"> & { node?: unknown };
function MarkdownPre({ node: _node, children, ...rest }: PreProps) {
  const mathChild = isValidElement<{ className?: string }>(children)
    ? /(?:^|\s)(?:language-math|math-display)(?:\s|$)/.test(children.props.className ?? "")
    : false;
  const ref = useRef<HTMLPreElement>(null);
  if (mathChild) return <>{children}</>;
  // 代码块套上网格标记（MarkdownCode 只对带 data-grid 的块做 CJK 步进补偿）。
  // children 是 react-markdown 给的 <code> 元素，cloneElement 传标记。
  const gridChild = isValidElement<Record<string, unknown>>(children)
    ? cloneElement(children, { "data-grid": true })
    : children;
  return (
    <div className="md-code">
      <pre ref={ref} {...rest}>{gridChild}</pre>
      <CopyButton className="md-code-copy" label="复制代码" getText={() => (ref.current?.textContent ?? "").replace(/\n$/, "")} />
    </div>
  );
}

/** 网格补偿块的 children → 每段 CJK 连续段包一个 letter-spacing span。
 *  补偿值实测自当前字体（terminal-grid.ts），为 0 时原样渲染（不包 span）。 */
function GridChildren({ text }: { text: string }) {
  const extra = terminalGridExtra(text);
  if (!extra) return <>{text}</>;
  return (
    <>
      {splitCjkRuns(text).map((run, i) =>
        run.cjk ? (
          <span key={i} style={{ letterSpacing: `${extra}px` }}>
            {run.text}
          </span>
        ) : (
          <span key={i}>{run.text}</span>
        ),
      )}
    </>
  );
}

type CodeProps = React.ComponentProps<"code"> & { node?: unknown; "data-grid"?: boolean };
function MarkdownCode({ node: _node, className, children, ...rest }: CodeProps) {
  // remark-math：行内 = code.math-inline，块级 = pre>code.math-display（两者都
  // 同时带 language-math，所以判定必须**专指** math-inline，不能取第一个匹配。
  const isInline = /(?:^|\s)math-inline(?:\s|$)/.test(className ?? "");
  if (/(?:^|\s)(?:language-math|math-inline|math-display)(?:\s|$)/.test(className ?? "")) {
    const latex = String(children ?? "").replace(/\n$/, "");
    return <MathView latex={latex} display={!isInline} />;
  }
  // 终端网格：含框线制表符的代码块（ASCII 图）里，中文步进补到恰为拉丁的 2 倍。
  if (rest["data-grid"] && typeof children === "string") {
    return <code className={className} {...rest}><GridChildren text={children} /></code>;
  }
  return <code className={className} {...rest}>{children}</code>;
}

/**
 * Resolve a link href once per (currentPath, href) pair: the answer is pure
 * path math in main (no I/O), but the IPC round trip still adds up across a
 * transcript full of links, so finished messages share one cached promise.
 */
const linkResolveCache = new Map<string, Promise<Awaited<ReturnType<typeof window.api.file.resolveLink>>>>();
function resolveMarkdownLink(href: string, currentPath: string | undefined, tabId?: string, rootPath?: string) {
  const key = `${currentPath ?? ""}|${rootPath ?? ""}|${tabId ?? ""}|${href}`;
  let p = linkResolveCache.get(key);
  if (!p) {
    p = window.api.file.resolveLink({ currentPath, href, tabId, rootPath });
    // Don't cache rejections or dead ends — a retry after connect may succeed.
    p.then((r) => {
      if (!r.ok) linkResolveCache.delete(key);
    }).catch(() => linkResolveCache.delete(key));
    linkResolveCache.set(key, p);
  }
  return p;
}

async function revealMarkdownLink(href: string, currentPath: string | undefined): Promise<void> {
  const st = useViewerStore.getState();
  const resolved = await resolveMarkdownLink(href, currentPath, st.currentFile?.tabId, st.currentFile?.rootPath);
  if (!resolved.ok) {
    useUiStore.getState().showToast("无法定位该链接对应的文件", "err");
    return;
  }
  // SSH：文件在服务器磁盘上，Windows 没有它的位置 —— 在动作发生的地方说清楚。
  if (!resolved.rootPath && resolved.tabId) {
    const tab = useTabsStore.getState().tabs.find((t) => t.id === resolved.tabId);
    if (tab?.isRemote && !tab.isWsl) {
      useUiStore.getState().showToast("SSH 远程文件在服务器磁盘上，Windows 资源管理器无法定位（本地与 WSL 文件支持定位）", "err");
      return;
    }
  }
  try {
    const res = await window.api.file.reveal({ tabId: resolved.tabId, rootPath: resolved.rootPath, relPath: resolved.relPath });
    if (!res.ok) useUiStore.getState().showToast(res.error || "无法在资源管理器中定位", "err");
  } catch (e) {
    useUiStore.getState().showToast(e instanceof Error ? e.message : "无法在资源管理器中定位", "err");
  }
}

/** Anchor needs the Markdown instance's `currentPath`, so it is bound
 *  per-render — but cached by path, so identities stay stable while a message
 *  is mounted and the memo keeps working. */
type AnchorProps = React.ComponentProps<"a"> & { node?: unknown };
const anchorCache = new Map<string, (props: AnchorProps) => React.JSX.Element>();
function anchorFor(currentPath: string | undefined): (props: AnchorProps) => React.JSX.Element {
  const key = currentPath ?? "";
  let cached = anchorCache.get(key);
  if (!cached) {
    cached = (props) => {
      const href = (props as { href?: string }).href ?? "";
      const isFileLink = href !== "" && !/^(https?:|mailto:|data:)/i.test(href);
      // 悬停显示完整路径（2026-12-05 用户要求）：初始是模型写的 href（远程
      // 绝对路径就是全路径）；相对路径解析一次后换成解析结果。resolveLink 在
      // 主进程是纯路径运算（无 IO），挂载时解析一次不构成负担。
      const [title, setTitle] = useState(href);
      useEffect(() => {
        if (!isFileLink) return;
        let alive = true;
        void resolveMarkdownLink(href, currentPath, useViewerStore.getState().currentFile?.tabId, useViewerStore.getState().currentFile?.rootPath)
          .then((resolved) => {
            if (alive && resolved.ok) setTitle(resolved.relPath);
          })
          .catch(() => {});
        return () => {
          alive = false;
        };
      }, [href, isFileLink]);
      // 文件链接前置类型图标（2026-12-21 用户要求）：一眼看出是图片 / 文档 / 代码。
      // 外链（http/mailto）保持纯文字。
      const linkIcon = linkIconName(href);
      return (
        <a
          {...(props as React.AnchorHTMLAttributes<HTMLAnchorElement>)}
          title={title}
          onClick={async (e) => {
            e.preventDefault();
            if (!href) return;
            const resolved = await resolveMarkdownLink(
              href,
              currentPath,
              useViewerStore.getState().currentFile?.tabId,
              useViewerStore.getState().currentFile?.rootPath,
            );
            if (resolved.ok) {
              await useViewerStore.getState().openFile(resolved.relPath, false, { tabId: resolved.tabId, rootPath: resolved.rootPath });
            } else {
              openExternalSafe(href);
            }
          }}
          onContextMenu={(e) => {
            if (!isFileLink) return; // http 等外链保持默认行为
            e.preventDefault();
            e.stopPropagation();
            // 菜单项**永远两项都在**（2026-12-21 用户反馈：藏掉「打开文件所在位置」
            // 让人以为功能丢了）。SSH 上点了给一句明确解释 —— 错误出现在动作
            // 发生的地方，而不是让能力凭空消失。
            useLinkMenuStore.getState().open(e.clientX, e.clientY, [
              {
                label: "打开文件所在位置",
                icon: "external-link" as const,
                onSelect: () => {
                  void revealMarkdownLink(href, currentPath);
                },
              },
              {
                label: "复制路径",
                icon: "copy" as const,
                onSelect: () => {
                  void navigator.clipboard.writeText(title).catch(() => {});
                },
              },
            ]);
          }}
        >
          {linkIcon && <Icon name={linkIcon} className="markdown-link-icon" />}
          {(props as { children?: React.ReactNode }).children}
        </a>
      );
    };
    anchorCache.set(key, cached);
  }
  return cached;
}

const Markdown = memo(function Markdown({ content, plainCode = false, disableStrikeThrough = false, className, onContextMenu, currentPath }: MarkdownProps) {
  // Terminal/TUI transcripts frequently use tilde characters as literal
  // numeric-range decoration (for example `0.05~0.1`). GFM's default
  // singleTilde mode interprets that as strikethrough and can draw a line
  // through nearby text. Disable the syntax at the parser seam rather than
  // escaping the text, so the displayed/copyable content remains byte-faithful.
  // LaTeX 定界符在**同一条缝**归一（math-text.ts）：模型写的 \[…\] / \(…\)
  // 不预处理就会被 CommonMark 吃掉反斜杠，剩下一段没渲染的原文。
  const markdownContent = preprocessLatexDelimiters(content);
  return (
    <div className={`markdown-body${className ? ` ${className}` : ""}`} onContextMenu={onContextMenu}>
      <ReactMarkdown
        remarkPlugins={disableStrikeThrough ? REMARK_PLUGINS_NO_STRIKE : REMARK_PLUGINS}
        rehypePlugins={plainCode ? [] : REHYPE_PLUGINS}
        components={{ a: anchorFor(currentPath), img: MarkdownImageComponent, pre: MarkdownPre, code: MarkdownCode }}
      >
        {markdownContent}
      </ReactMarkdown>
    </div>
  );
});

export default Markdown;
