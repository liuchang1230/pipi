/**
 * 文件链接的类型图标 —— 一个纯判定。
 *
 * 为什么单独一个文件：Markdown 锚点组件里放一堆扩展名集合既不可读也不可测；
 * 「这个链接该配哪把图标」是纯数据判断，脱离 React 才好钉测试。http/mailto
 * 等外链返回 null（保持纯文字，不加图标）。
 */
import type { IconName } from "./components/Icon";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "avif"]);
const DOC_EXT = new Set(["md", "markdown", "txt", "pdf", "doc", "docx", "rtf", "log"]);
const CODE_EXT = new Set([
  "py", "js", "mjs", "cjs", "ts", "tsx", "jsx", "json", "yaml", "yml", "toml", "ini", "cfg",
  "sh", "bash", "ps1", "bat", "cmd", "c", "h", "cpp", "hpp", "cc", "hh", "cs", "java",
  "go", "rs", "rb", "php", "lua", "sql", "html", "htm", "css", "scss", "vue", "swift",
  "kt", "scala", "ipynb", "xml",
]);

/** 文件链接的类型图标；非文件链接（外链 / 空）返回 null。 */
export function linkIconName(href: string | undefined): IconName | null {
  if (!href || /^(https?:|mailto:|data:|#)/i.test(href)) return null;
  const clean = href.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const ext = clean.includes(".") ? (clean.split(".").pop() ?? "").toLowerCase() : "";
  if (!ext) return "file";
  if (IMAGE_EXT.has(ext)) return "image";
  if (DOC_EXT.has(ext)) return "file-text";
  if (CODE_EXT.has(ext)) return "file-code";
  return "file";
}
