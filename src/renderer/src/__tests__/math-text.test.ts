// preprocessLatexDelimiters —— LaTeX 定界符归一（\[..\] → $$..$$，\(..\) → $..$），
// 代码围栏/行内代码里的字面内容必须原样保留。
import { describe, expect, it } from "vitest";
import { preprocessLatexDelimiters } from "../math-text";

describe("preprocessLatexDelimiters", () => {
  it("无反斜杠的文本原样返回（快路径）", () => {
    const text = "普通中文 [链接](a.md) 与 $x$";
    expect(preprocessLatexDelimiters(text)).toBe(text);
  });

  it("\\[ .. \\] → flow 形式的 $$（独立成行，走 displaystyle）", () => {
    expect(preprocessLatexDelimiters("权重公式 \\[ w=\\frac{1}{r^2} \\] 如上")).toBe(
      "权重公式 \n$$\nw=\\frac{1}{r^2}\n$$\n 如上",
    );
  });

  it("空的 \\[ \\] 不替换（叙述里的字面符号）", () => {
    expect(preprocessLatexDelimiters("块级二（\\[ \\] 定界符）")).toBe("块级二（\\[ \\] 定界符）");
  });

  it("\\( .. \\) → $ .. $（内侧去空格）", () => {
    expect(preprocessLatexDelimiters("速度 \\( v = s/t \\) 是标量")).toBe("速度 $v = s/t$ 是标量");
  });

  it("代码围栏里的 \\[ 不动", () => {
    const md = "看这个：\n```bash\nrg '\\[' src/\n```\n正文 \\[ x \\] 完";
    expect(preprocessLatexDelimiters(md)).toBe("看这个：\n```bash\nrg '\\[' src/\n```\n正文 \n$$\nx\n$$\n 完");
  });

  it("未闭合围栏吃到结尾（与 markdown 行为一致）", () => {
    const md = "正文 \\[ a \\]\n```\n\\[ b \\]";
    expect(preprocessLatexDelimiters(md)).toBe("正文 \n$$\na\n$$\n\n```\n\\[ b \\]");
  });

  it("行内代码里的 \\( 不动", () => {
    const md = "先跑 `sed 's/\\(/X/' f` 再看 \\( y \\) 值";
    expect(preprocessLatexDelimiters(md)).toBe("先跑 `sed 's/\\(/X/' f` 再看 $y$ 值");
  });

  it("跨多行的 display 数学整块归一（保持独立成行）", () => {
    const md = "\\[\n  w=\\frac{1}{r^2\\cdot\\max(0.01,|e|)}\n\\]";
    expect(preprocessLatexDelimiters(md)).toBe("\n$$\nw=\\frac{1}{r^2\\cdot\\max(0.01,|e|)}\n$$\n");
  });

  it("已经用 $$ 的数学不重复加工", () => {
    const md = "$$\\text{C} \\xrightarrow{标定} P$$";
    expect(preprocessLatexDelimiters(md)).toBe(md);
  });
});
