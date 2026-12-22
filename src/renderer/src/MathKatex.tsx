/**
 * KaTeX 渲染器 —— 独立模块，被 React.lazy 动态加载。
 *
 * 为什么单独一个文件：katex（JS ~330KB min + 字体）不能进首屏 bundle
 * （AGENTS.md 性能第一轮把首屏从 2.3MB 砍到 1.34MB，不能在这回退）。
 * 放在这里后 vite 会把它（连同 katex.min.css 与 woff2 字体）切成独立
 * chunk，第一次真正出现公式时才加载 —— 本地文件 chunk 毫秒级，Suspense
 * 的兜底是原样显示 LaTeX 源码，闪一下即可接受。
 */
import katex from "katex";
import "katex/dist/katex.min.css";

export default function MathKatex({ latex, display }: { latex: string; display: boolean }) {
  let html: string;
  try {
    html = katex.renderToString(latex, {
      displayMode: display,
      throwOnError: false,
      strict: "ignore",
      output: "html",
    });
  } catch {
    // renderToString 在 throwOnError:false 下仍可能对极端输入抛错（如空串）：
    // 原样退回源码，永不白屏。
    return <code className="math-raw">{latex}</code>;
  }
  // katex 默认 trust:false，输出不含未转义 HTML —— 模型输出的 LaTeX 在这里
  // 不会变成注入面（真正的 HTML 注入面在 dangerouslySetInnerHTML 之外）。
  return (
    <span
      className={display ? "math-katex-display" : "math-katex-inline"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
