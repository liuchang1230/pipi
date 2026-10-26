/**
 * ChatHero —— 空会话（`wait.kind === "empty"`）的中置空态。
 *
 * 借鉴 percho 的 `WordmarkConstruct`：字标不是「一个 logo 图片」，而是一张
 * **制图构造稿** —— 空心描边的字 + cap/x-height/base 规线 + 黄金分割圆 + φ 注记。
 * 它比一行灰色提示更能说明「这是一个工作台」，也不会在空白页上显得空荡。
 *
 * 两条边界：
 * 1. **不动布局**：hero 绝对定位在 `.chat-pane-transcript` 上（`pointer-events: none`），
 *    输入框仍在原位。percho 的做法是把 Composer 搬到页面中央，那会碰到我们
 *    `transcript-viewport` 对 scrollTop 的所有权与贴底跟随（2026-10-14），不值得为一个空态去赌。
 * 2. **纯装饰**：所有构造线都是 `aria-hidden`，屏幕阅读器只听到外层 `aria-label`
 *    与下面那行真正可用的提示文案。
 *
 * 颜色全部来自语义 token（`--text` / `--text-dim` / `--border` / `--accent`），
 * 深浅色跟随主题切换 —— 不写死任何色值。
 */
export function ChatHero({ hint }: { hint: string }) {
  // 构造线颜色走 --lg-* token（percho 的 WordmarkConstruct 同款：描边 / 主构造线 /
  // 次级虚线 / 标注文字各一档），深浅主题各一套，不在这里调透明度。
  const c1 = "var(--lg-c1)";
  const c2 = "var(--lg-c2)";
  const c3 = "var(--lg-c2)";
  const label = "var(--lg-lb)";

  return (
    <div className="chat-hero">
      <svg
        className="chat-hero-mark"
        viewBox="0 0 520 258"
        role="img"
        aria-label="pipi —— 远程 AI 编程工作台"
      >
        <g aria-hidden="true">
          {/* cap / x / base / desc 规线与端点刻度（跨度比字面宽，像一张真规线稿） */}
          <g stroke={c1} strokeWidth="0.8" fill="none">
            <line x1="96" y1="118" x2="424" y2="118" />
            <path d="M 96 115.2 V 120.8 M 424 115.2 V 120.8" />
            <line x1="96" y1="178" x2="424" y2="178" />
            <path d="M 96 175.2 V 180.8 M 424 175.2 V 180.8" />
          </g>
          <g stroke={c2} strokeWidth="0.8" fill="none" strokeDasharray="3 2.4">
            <line x1="96" y1="134" x2="424" y2="134" />
            <line x1="96" y1="197" x2="424" y2="197" />
            {/* 字面矩形（cap 带）= 实测字宽 176px + 两侧各 10px */}
            <rect x="160" y="118" width="196" height="60" />
            <line x1="258" y1="96" x2="258" y2="214" />
          </g>
          {/* 黄金分割：外接圆与 φ 内圆 */}
          <g stroke={c3} strokeWidth="0.8" fill="none" strokeDasharray="3 2.4">
            <circle cx="258" cy="148" r="30" />
            <circle cx="258" cy="148" r="18.5" />
            <path d="M 228 148 H 288 M 258 118 V 178" />
          </g>
          {/* 规线标注 */}
          <g fill={label} style={{ font: "7.6px ui-monospace, 'SF Mono', Menlo, monospace" }}>
            <text x="430" y="120.6">cap</text>
            <text x="430" y="136.6">x</text>
            <text x="430" y="180.6">base</text>
            <text x="430" y="199.6">desc</text>
          </g>
          <text
            x="152"
            y="114"
            textAnchor="end"
            fill="color-mix(in srgb, var(--accent) 70%, var(--lg-lb))"
            style={{ font: "italic 10.5px Georgia, 'Times New Roman', serif" }}
          >
            φ
          </text>
          {/* 字标本体：空心描边（fill:none）—— 构造稿的气质来自「没被填实」 */}
          <text
            className="chat-hero-word"
            x="258"
            y="178"
            textAnchor="middle"
            fill="none"
            stroke="var(--lg-ol)"
            strokeWidth="1.25"
            strokeLinejoin="round"
          >
            pipi
          </text>
        </g>
      </svg>
      <div className="chat-hero-caption">remote · ai · workbench</div>
      <div className="chat-hero-hint">{hint}</div>
    </div>
  );
}
