/**
 * /diagnose — 重命名对话框输入框的「紫色焦点环被裁剪」。
 *
 * 症状（用户报告，2026-11-06）：重命名对话框的输入框周围有紫色，但紫色的环
 * **没有完全包裹**住输入框 —— 外观不好看。
 *
 * 归因链（在页面里直接量，不猜）：
 *   1. 全局 `:focus-visible { outline: 2px solid …; outline-offset: 1px }`（styles.css
 *      4686–4689）落在 `.dialog-input` 上；`.dialog-input` 自己 `outline: none`（1701）
 *      + `:focus` 只变 border（1703）——**两条规则的层叠顺序**决定哪个赢。
 *   2. `.dialog` 是 `overflow: hidden`（1628）的圆角浮层：如果赢的是 outline，
 *      offset 1px + 2px 环会被对话框圆角裁掉一部分 —— 正是「没有完全包裹」。
 *
 * 探针把两层事实都量出来：
 *   - computed style：input focus 时 outline-width / offset / style / border-color，
 *     谁赢（outline 有宽度 = 环在画；宽度 0 = 只剩 border 变色）；
 *   - 几何：环外沿（rect 外扩 offset+width）相对 .dialog 内边缘四条边的余量；
 *     任一边 < 0 即被裁（圆角处更明显）。
 *
 * 两个候选修法用临时样式模拟（不动源码），各量一遍 + 截图对比：
 *   A. 环改成贴边画（offset 0），或输入框自己画内环 —— 不需要额外空间；
 *   B. 给 .dialog-body 留出环的空间（padding）—— 保留 offset 环。
 *
 * 用法：node scripts/diagnose-rename-focus.mjs [--shots]
 *   --shots：截图（修前 / 候选 A / 候选 B），路径打印出来，不进仓库。
 *   需要 profile 里已有至少一条会话（.smoke-profile-renamefocus 会从真实 profile
 *   抄 projects.json/models.json/settings.json；会话列表为空时探针会明确失败）。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9369;
const PROFILE = ".smoke-profile-renamefocus";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
const SHOTS = process.argv.includes("--shots");
const SHOT_DIR = SHOTS ? mkdtempSync(join(tmpdir(), "pipi-shots-")) : null;

if (!existsSync("out/renderer/index.html")) {
  console.log("FAIL: out/ 未构建 —— 先 npm run build");
  process.exit(2);
}
rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
// 只抄「能起一个会话」所必需的那几个文件（与 diagnose-tree-dock.mjs 同一做法）。
for (const f of ["models.json", "projects.json", "settings.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}

// --- CDP 客户端（与 diagnose-tree-dock.mjs 同一套最小实现） -------------------
let msgId = 0;
const pending = new Map();

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error("ws error"));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    };
  });
}
function send(ws, method, params = {}) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(ws, expression, awaitPromise = false) {
  const r = await send(ws, "Runtime.evaluate", { expression, awaitPromise, returnByValue: true, userGesture: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? "eval failed");
  return r.result?.result?.value;
}
async function probe(ws, expression) {
  const raw = await evaluate(ws, `(async () => JSON.stringify(await (${expression})))()`, true);
  if (typeof raw !== "string") throw new Error(`probe returned ${typeof raw}: ${String(raw).slice(0, 300)}`);
  return JSON.parse(raw);
}
async function shot(ws, name) {
  if (!SHOT_DIR) return;
  const r = await send(ws, "Page.captureScreenshot", { format: "png" });
  const data = r.result?.data;
  if (typeof data !== "string") return;
  const file = join(SHOT_DIR, `${name}.png`);
  writeFileSync(file, Buffer.from(data, "base64"));
  console.log(`shot: ${file}`);
}

async function getWsUrl() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* booting */
    }
    await sleep(500);
  }
  return null;
}

// --- 页面探针 -----------------------------------------------------------------
/** 第一步：右键一条会话行（真实用户路径）。返回行的存在性，菜单点击在主流程做。 */
const OPEN_PROBE = `(() => {
  const row = document.querySelector(".session-row[data-session-path]");
  if (!row) return { found: false };
  const r = row.getBoundingClientRect();
  row.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, button: 2,
    clientX: Math.round(r.x + r.width / 2), clientY: Math.round(r.y + r.height / 2),
  }));
  return { found: true };
})()`;

/** 第二步：量 focus/blur 两态的 computed style + 环外沿 vs 对话框内边缘的余量。 */
const MEASURE_PROBE = `(async () => {
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  await frame();
  const input = document.querySelector(".dialog-overlay .dialog .dialog-input");
  if (!input) return { error: "no .dialog-input in an open dialog" };
  const dlg = input.closest(".dialog");
  const read = () => {
    const cs = getComputedStyle(input);
    const ds = getComputedStyle(dlg);
    return {
      outlineWidth: cs.outlineWidth,
      outlineStyle: cs.outlineStyle,
      outlineColor: cs.outlineColor,
      outlineOffset: cs.outlineOffset,
      borderColor: cs.borderColor,
      boxShadow: cs.boxShadow === "none" ? "none" : "set",
      dlgOverflow: ds.overflow,
      dlgRadius: ds.borderRadius,
    };
  };
  // 真聚焦（键盘 Tab 也走同一条 :focus-visible 链）
  input.focus({ focusVisible: true });
  await frame();
  const focused = read();
  // 几何：环外沿 = rect 外扩 (offset + width)；余量 = 对话框内边缘 − 环外沿
  const ir = input.getBoundingClientRect();
  const dr = dlg.getBoundingClientRect();
  const off = parseFloat(focused.outlineOffset) || 0;
  const w = parseFloat(focused.outlineWidth) || 0;
  const ring = off + w;
  const margin = {
    left: Math.round(ir.left - ring - dr.left),
    right: Math.round(dr.right - (ir.right + ring)),
    top: Math.round(ir.top - ring - dr.top),
    bottom: Math.round(dr.bottom - (ir.bottom + ring)),
  };
  const clipped = Object.values(margin).some((m) => m < 0);
  const minMargin = Math.min(margin.left, margin.right, margin.top, margin.bottom);
  input.blur();
  await frame();
  const blurred = read();
  return { focused, blurred, ringPx: ring, margin, minMargin, clipped };
})()`;

/** 候选 A：环贴边画（offset → 0；2px 环仍向外扩 2px，若上下余量 <2px 仍会裁）。
 *  更彻底的变体 A2：输入框 focus 时改画内环（outline 向内），绝不会被裁。 */
const CANDIDATE_A = `(() => {
  const s = document.createElement("style");
  s.id = "diag-fix-a";
  s.textContent = ".dialog-overlay .dialog-input:focus-visible { outline-offset: 0; }";
  document.head.appendChild(s);
  return true;
})()`;
const CANDIDATE_A2 = `(() => {
  const s = document.createElement("style");
  s.id = "diag-fix-a2";
  s.textContent = ".dialog-overlay .dialog-input:focus-visible { outline-offset: -3px; outline: 2px solid color-mix(in srgb, var(--accent) 70%, transparent); border-radius: 6px; }";
  document.head.appendChild(s);
  return true;
})()`;

/** 候选 B：给 .dialog-body 左右留出环的空间（offset 1 + 2 环 = 3px）。 */
const CANDIDATE_B = `(() => {
  const s = document.createElement("style");
  s.id = "diag-fix-b";
  s.textContent = ".dialog-overlay .dialog .dialog-body { padding-left: 3px; padding-right: 3px; }";
  document.head.appendChild(s);
  return true;
})()`;

const CLEAR_CANDIDATES = `(() => {
  for (const id of ["diag-fix-a", "diag-fix-a2", "diag-fix-b"]) document.getElementById(id)?.remove();
  return true;
})()`;

async function main() {
  const app = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ELECTRON_DISABLE_SECURITY_WARNINGS: "1" },
  });
  app.stdout.on("data", () => {});
  app.stderr.on("data", () => {});
  let ws = null;
  try {
    const wsUrl = await getWsUrl();
    if (!wsUrl) throw new Error("no CDP target");
    ws = await connect(wsUrl);
    await send(ws, "Runtime.enable");
    await sleep(2500);

    // ① 需要至少一个本地项目 + 会话。profile 里没有时：把本仓库加为项目
    //    （project:add-local），再 seed 一条会话 jsonl 并开 tab。
    let seeded = false;
    const row0 = await probe(ws, `(() => ({ rows: document.querySelectorAll(".session-row[data-session-path]").length }))()`);
    if (!row0.rows) {
      const workDir = mkdtempSync(join(tmpdir(), "pipi-renamefocus-"));
      // pi 的会话索引扫 ~/.pi/agent/sessions/<编码后的 cwd>/，种子必须写在那里。
      const stripped = workDir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
      const sessDir = join(homedir(), ".pi", "agent", "sessions", `--${stripped}--`);
      mkdirSync(sessDir, { recursive: true });
      const lines = [JSON.stringify({ type: "session", id: "rf-diag", version: 3, cwd: workDir, timestamp: new Date().toISOString() })];
      let parent = null;
      let n = 0;
      const stamp = () => new Date().toISOString();
      const ask = (par, text) => { const id = `e${n++}`; lines.push(JSON.stringify({ type: "message", id, parentId: par, timestamp: stamp(), message: { role: "user", content: [{ type: "text", text }] } })); return id; };
      const reply = (par, text) => { const id = `e${n++}`; lines.push(JSON.stringify({ type: "message", id, parentId: par, timestamp: stamp(), message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } })); return id; };
      parent = ask(parent, "探针种子问题：这段逻辑怎么改？");
      reply(parent, "好的，分两步：先改入口，再补测试。");
      writeFileSync(join(sessDir, "rename-focus-session.jsonl"), `${lines.join("\n")}\n`);
      await evaluate(ws, `window.api.project.addLocal(${JSON.stringify(workDir)})`, true);
      await sleep(800);
      await evaluate(ws, `window.api.tab.create({ cwd: ${JSON.stringify(workDir)}, sessionPath: ${JSON.stringify(join(sessDir, "rename-focus-session.jsonl"))} })`, true);
      await sleep(5000);
      // 新项目默认收起：把它展开（store 的 key 是 project.key，直接遍历点第一个
      // 收起的本地项目行最可靠）。
      await probe(
        ws,
        `(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          for (let i = 0; i < 12; i += 1) {
            const rows = [...document.querySelectorAll('.project-row')];
            // 收起的行：chevron 是 ▸；点第一行没有对应 .session-row 的本地项目
            const target = rows.find((r) => !r.closest('.group-block')?.querySelector('.session-row'));
            if (!target) break;
            target.click();
            await wait(600);
          }
          return { rows: document.querySelectorAll('.session-row[data-session-path]').length };
        })()`,
        true
      );
      seeded = true;
    }

    // ② 右键一条会话行 → 点菜单里的「重命名」
    const seed = await probe(ws, OPEN_PROBE);
    console.log("open:", JSON.stringify(seed), seeded ? "(seeded)" : "");
    console.log("open:", JSON.stringify(seed));
    if (!seed.found) {
      console.log("FAIL: 右键没找到会话行 —— 检查侧栏是否渲染");
      process.exit(3);
    }
    await sleep(400);
    const clicked = await probe(
      ws,
      `(() => {
        const item = [...document.querySelectorAll('.ctx-menu .ctx-item')].find((b) => /重命名/.test(b.textContent || ''));
        if (!item) return { clicked: false, menuOpen: !!document.querySelector('.ctx-menu') };
        item.click();
        return { clicked: true };
      })()`
    );
    console.log("rename menu:", JSON.stringify(clicked));
    if (!clicked.clicked) {
      console.log("FAIL: 上下文菜单没出现或没有「重命名」项");
      process.exit(3);
    }
    await sleep(400);

    // ② 修前：focus + 几何
    const before = await probe(ws, MEASURE_PROBE);
    console.log("BEFORE:", JSON.stringify(before));
    await shot(ws, "1-before");

    // ③ 候选 A：offset → 0
    await probe(ws, CLEAR_CANDIDATES);
    await probe(ws, CANDIDATE_A);
    const afterA = await probe(ws, MEASURE_PROBE);
    console.log("A(offset=0):", JSON.stringify(afterA));
    await shot(ws, "2-fix-a-offset0");

    // ④ 候选 A2：内环（绝不被裁）
    await probe(ws, CLEAR_CANDIDATES);
    await probe(ws, CANDIDATE_A2);
    const afterA2 = await probe(ws, MEASURE_PROBE);
    console.log("A2(inset ring):", JSON.stringify(afterA2));
    await shot(ws, "3-fix-a2-inset");

    // ⑤ 候选 B：body 加 padding
    await probe(ws, CLEAR_CANDIDATES);
    await probe(ws, CANDIDATE_B);
    const afterB = await probe(ws, MEASURE_PROBE);
    console.log("B(body padding):", JSON.stringify(afterB));
    await shot(ws, "4-fix-b-padding");
    await probe(ws, CLEAR_CANDIDATES);

    // ⑥ 判据：修前环若被裁即复现用户症状；候选各报「还裁不裁」。
    const fails = [];
    if (before.error) {
      fails.push(`探针没量到：${before.error}`);
    } else {
      const outlineWins = parseFloat(before.focused.outlineWidth) > 0 && before.focused.outlineStyle !== "none";
      console.log(`outline wins: ${outlineWins} (width=${before.focused.outlineWidth}, style=${before.focused.outlineStyle}, offset=${before.focused.outlineOffset})`);
      if (outlineWins && before.clipped) {
        fails.push(`复现：焦点环被对话框裁剪（minMargin=${before.minMargin}px, ring=${before.ringPx}px, margin=${JSON.stringify(before.margin)}）`);
      } else if (!outlineWins && before.focused.borderColor === before.blurred.borderColor) {
        fails.push("focus 时既没有 outline 也没有 border 变化 —— 焦点反馈完全缺失");
      } else {
        console.log("修前未复现裁剪（环完整或反馈走 border）—— 症状可能只在特定 DPI/主题出现");
      }
      for (const [name, r] of [["A", afterA], ["A2", afterA2], ["B", afterB]]) {
        if (r.error) { console.log(`候选${name}: ${r.error}`); continue; }
        const wins = parseFloat(r.focused.outlineWidth) > 0 && r.focused.outlineStyle !== "none";
        console.log(`候选${name}: clipped=${r.clipped} (minMargin=${r.minMargin}px)`);
      }
    }
    console.log(fails.length ? `FAIL: ${fails.join("; ")}` : "PASS");
    process.exitCode = fails.length ? 1 : 0;
  } catch (e) {
    console.log("ERROR:", e.message);
    process.exitCode = 2;
  } finally {
    ws?.close();
    app.kill();
    await sleep(300);
  }
}

main();
