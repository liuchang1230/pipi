/**
 * Shared Markdown renderer for chat messages and file previews.
 *
 * Uses react-markdown + remark-gfm (tables, strikethrough, task lists) +
 * rehype-highlight (syntax-highlighted code blocks). The highlight.js theme
 * is toggled via CSS `data-theme` so it follows the app theme.
 */
import React, { memo, useEffect, useRef, useState } from "react";
import type { PluggableList } from "unified";
import ReactMarkdown from "react-markdown";
import { openExternalSafe } from "./openExternal";
import { useViewerStore } from "./stores/viewerStore";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { Icon } from "./components/Icon";
import { CopyButton } from "./components/CopyButton";

// Import the light theme globally. Dark-mode overrides live in styles.css
// under [data-theme="dark"] so they scope correctly without theme-specific JS.
import "highlight.js/styles/github.css";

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
const REMARK_PLUGINS: PluggableList = [remarkGfm];
/** Tilde-as-strikethrough off (see the note in Markdown below). */
const REMARK_PLUGINS_NO_STRIKE: PluggableList = [
  remarkGfm,
  // remark-gfm's options object keyed by plugin — cast because Pluggable is a
  // function union and the option-tuple form is valid at runtime.
  [remarkGfm, { singleTilde: false }] as unknown as NonNullable<PluggableList[number]>,
];
const REHYPE_PLUGINS: PluggableList = [rehypeHighlight];
const MarkdownImageComponent = (props: { src?: string; alt?: string; node?: unknown }) => (
  <MarkdownImage src={props.src} alt={props.alt} />
);

/**
 * 代码块 = 原 <pre> + 右上角复制。文本取自 DOM 的 textContent（点击时），所以
 * 高亮插入的 <span> 不影响内容，复制出来与源码逐字一致。
 */
type PreProps = React.ComponentProps<"pre"> & { node?: unknown };
function MarkdownPre({ node: _node, children, ...rest }: PreProps) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="md-code">
      <pre ref={ref} {...rest}>{children}</pre>
      <CopyButton className="md-code-copy" label="复制代码" getText={() => (ref.current?.textContent ?? "").replace(/\n$/, "")} />
    </div>
  );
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
    cached = (props) => (
      <a
        {...(props as React.AnchorHTMLAttributes<HTMLAnchorElement>)}
        onClick={async (e) => {
          e.preventDefault();
          const href = (props as { href?: string }).href;
          if (!href) return;
          const resolved = await window.api.file.resolveLink({
            currentPath,
            href,
            tabId: useViewerStore.getState().currentFile?.tabId,
            rootPath: useViewerStore.getState().currentFile?.rootPath,
          });
          if (resolved.ok) {
            await useViewerStore.getState().openFile(resolved.relPath, false, { tabId: resolved.tabId, rootPath: resolved.rootPath });
          } else {
            openExternalSafe(href);
          }
        }}
      />
    );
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
  const markdownContent = content;
  return (
    <div className={`markdown-body${className ? ` ${className}` : ""}`} onContextMenu={onContextMenu}>
      <ReactMarkdown
        remarkPlugins={disableStrikeThrough ? REMARK_PLUGINS_NO_STRIKE : REMARK_PLUGINS}
        rehypePlugins={plainCode ? [] : REHYPE_PLUGINS}
        components={{ a: anchorFor(currentPath), img: MarkdownImageComponent, pre: MarkdownPre }}
      >
        {markdownContent}
      </ReactMarkdown>
    </div>
  );
});

export default Markdown;