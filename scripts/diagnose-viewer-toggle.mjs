/**
 * /diagnose 反馈环 —— 「打开/关闭右侧预览卡顿严重」。
 *
 * 症状（用户报告，2026-10-21）：点预览面板的收起/展开，界面明显卡一下。
 *
 * 怀疑：`.viewer` 上那条 `transition: width 160ms ease`。宽度参与 flex 布局，
 * 那 160ms 里**每一帧**中间面板都在变宽/变窄 —— 长转录的几十条 Markdown 要重新
 * 折行、xterm 每帧 fit 一次、预览内容（可能是几万行文件）也要逐帧重排。
 *
 * 这个探针把「同一次切换」在两种状态下各测一遍（**不需要模型调用**）：
 *   - 默认（修后）：瞬时切换；
 *   - `--with-transition`：把旧的 inline transition 注回去（等价于修前的行为）。
 * 两种状态都在同一份构建上跑，唯一变量就是那条过渡。
 *
 * 判据（每次切换后 700ms 窗口内）：
 *   - 最长帧间隔（主线程被占住的最长时间）；
 *   - 超过 50ms 的帧数（人眼可感的卡顿次数）；
 *   - long task 总时长（PerformanceObserver）。
 *
 * 用法：node scripts/diagnose-viewer-toggle.mjs [--with-transition] [--rounds=3]
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9357;
const WITH_TRANSITION = process.argv.includes("--with-transition");
/** chat（默认）= 60 条 Markdown 的聊天页；terminal = pty 里的 pi TUI（xterm canvas）。
 *  两种中间面板在切换预览时的重排代价完全不同，必须分开测。 */
const MODE = (process.argv.find((a) => a.startsWith("--mode=")) ?? "--mode=chat").slice(7);
/** 模拟修前的收起行为：`.viewer.collapsed` 不再 `content-visibility: hidden`，
 *  于是宽度 0 时预览内容仍会被排布（一份几千行的文件会逐字折行）。 */
const OLD_COLLAPSE = process.argv.includes("--old-collapse");
/** 往预览里塞一份 N 行的「文件正文」（真实预览里就是 FileViewer 的正文）。 */
const INJECT_LINES = Number((process.argv.find((a) => a.startsWith("--inject=")) ?? "--inject=0").slice(9)) || 0;
const ROUNDS = Number((process.argv.find((a) => a.startsWith("--rounds=")) ?? "--rounds=3").slice(9)) || 3;
const PROFILE = ".smoke-profile-viewertoggle";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");

// 上一轮残留的 Electron 可能还握着 profile 里的文件（DIPS/LOCK）：
// 清理是尽力而为，拿不掉就换个目录名，不要让探针死在这里。
try {
  rmSync(PROFILE, { recursive: true, force: true });
} catch {
  /* 被占用：下面 mkdir 会沿用旧目录，Chromium 自己会复用 */
}
mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}

const workDir = mkdtempSync(join(tmpdir(), "pipi-viewertoggle-"));
const sessionsDir = join(workDir, "sessions-test");
mkdirSync(sessionsDir, { recursive: true });

// 种子：1200 条消息（窗口会挂满 60 条 Markdown，切换时的重排代价才真实）。
const lines = [JSON.stringify({ type: "session", id: "s0", cwd: workDir, timestamp: new Date().toISOString() })];
let parent = null;
let n = 0;
const next = () => `e${n++}`;
for (let i = 0; i < 300; i += 1) {
  for (const [role, text] of [
    ["user", `问题 ${i}：这件事怎么做？`],
    ["assistant", `回答 ${i}：\n\n- 要点一\n- 要点二\n\n一些正文内容用于撑起高度，好让窗口真的需要滚动。`],
    ["user", `补充 ${i}：那这个呢？`],
    ["assistant", `再答 ${i}：按下面的顺序做。\n\n1. 第一步\n2. 第二步\n3. 第三步`],
  ]) {
    const id = next();
    lines.push(
      JSON.stringify({
        type: "message",
        id,
        parentId: parent,
        timestamp: new Date().toISOString(),
        message: {
          role,
          ...(role === "assistant" ? { stopReason: "stop" } : {}),
          content: [{ type: "text", text }],
        },
      }),
    );
    parent = id;
  }
}
const sessionFile = join(sessionsDir, "viewertoggle-session.jsonl");
writeFileSync(sessionFile, lines.join("\n") + "\n");

let msgId = 0;
const pending = new Map();
function launch() {
  return spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}
async function getWsUrl() {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const page = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* booting */
    }
    await sleep(500);
  }
  return null;
}
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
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

/** 页内仪表：一直记 rAF 时间戳 + long task。 */
const INSTRUMENT = `
window.__vt = { frames: [], longs: [], on: false };
const tick = (t) => { if (window.__vt.on) window.__vt.frames.push(t); requestAnimationFrame(tick); };
requestAnimationFrame(tick);
try {
  new PerformanceObserver((list) => {
    if (!window.__vt.on) return;
    for (const e of list.getEntries()) window.__vt.longs.push(Math.round(e.duration));
  }).observe({ entryTypes: ["longtask"] });
} catch { /* 老 Chromium 没有 longtask */ }
"ok";
`;

const START = `(() => { window.__vt.frames = []; window.__vt.longs = []; window.__vt.on = true; return "on"; })()`;
const STOP = `(() => {
  window.__vt.on = false;
  const f = window.__vt.frames;
  let max = 0;
  for (let i = 1; i < f.length; i += 1) max = Math.max(max, f[i] - f[i - 1]);
  const over = f.filter((t, i) => i > 0 && t - f[i - 1] > 50).length;
  return { frames: f.length, maxGap: Math.round(max), over50: over, longTotal: window.__vt.longs.reduce((a, b) => a + b, 0), longCount: window.__vt.longs.length };
})()`;

/** 注入/移除那条 160ms 过渡（等价于修前/修后）。 */
const SET_TRANSITION = (on) =>
  `(() => { const v = document.querySelector(".viewer"); if (!v) return "no-viewer"; v.style.transition = ${on ? '"width 160ms ease"' : '""'}; return v.style.transition || "none"; })()`;

const app = launch();
try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) throw new Error("no CDP target");
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");
  await evaluate(ws, INSTRUMENT);
  await sleep(2000);

  const tabId = await evaluate(
    ws,
    `window.api.tab.create({ cwd: ${JSON.stringify(workDir)}, sessionPath: ${JSON.stringify(sessionFile)} })`,
    true,
  );
  if (MODE === "terminal") {
    // 切到终端视图：xterm canvas 才是「宽度变化 → fit → 通知 pty → TUI 重画」
    // 这条链的现场（聊天页没有它）。
    await sleep(1500);
    await evaluate(
      ws,
      `(() => { const b = [...document.querySelectorAll("button")].find((x) => (x.textContent ?? "").trim() === "终端视图"); if (!b) return "no-button"; b.click(); return "clicked"; })()`,
    );
  }
  console.log(
    "tab:",
    tabId,
    "· 中间面板:",
    MODE,
    "·",
    WITH_TRANSITION ? "注入 160ms 过渡（=修前）" : "瞬时切换（=修后）",
  );

  if (MODE === "terminal") {
    // pty 里的 pi 要几百毫秒才画出第一屏；xterm 的行数是「有内容」的诚实信号。
    for (let i = 0; i < 60; i += 1) {
      await sleep(500);
      const lines = await evaluate(ws, `document.querySelector(".xterm-rows")?.children.length ?? 0`);
      if (lines > 10) break;
    }
    console.log("xterm 行数:", await evaluate(ws, `document.querySelector(".xterm-rows")?.children.length ?? 0`));
  } else {
    // 等窗口补满（60 条挂载）再测 —— 重排代价与挂载条数成正比。
    for (let i = 0; i < 80; i += 1) {
      await sleep(500);
      const rows = await evaluate(ws, `document.querySelectorAll(".chat-msg").length`);
      if (rows >= 55) break;
    }
    console.log("挂载行数:", await evaluate(ws, `document.querySelectorAll(".chat-msg").length`));
  }
  await evaluate(ws, SET_TRANSITION(WITH_TRANSITION));
  if (OLD_COLLAPSE) {
    await evaluate(
      ws,
      `(() => { const st = document.createElement("style"); st.id = "vt-old-collapse";
        st.textContent = ".viewer.collapsed { content-visibility: visible !important; }";
        document.head.appendChild(st); return "old-collapse"; })()`,
    );
  }
  if (INJECT_LINES > 0) {
    // 正文在 Node 侧拼好再传：模板字符串里的转义换行会被 CDP 当成字面换行（语法错）。
    const body = Array.from(
      { length: INJECT_LINES },
      (_, i) => `line ${i} · some reasonably long source line that has to wrap when the pane gets narrow`,
    ).join("\n");
    const n = await evaluate(
      ws,
      `(() => { const v = document.querySelector(".viewer"); if (!v) return 0;
        const box = document.createElement("div"); box.id = "vt-body"; box.style.cssText = "padding:8px 12px;font:12px/1.5 monospace;white-space:pre-wrap;overflow:auto";
        box.textContent = ${JSON.stringify(body)};
        v.appendChild(box); return ${INJECT_LINES}; })()`,
    );
    console.log("注入预览正文行数:", n);
  }

  const measure = async (label, clickExpr) => {
    await evaluate(ws, START);
    await evaluate(ws, clickExpr);
    await sleep(700);
    const r = await evaluate(ws, STOP);
    console.log(
      `${label}: 最长帧间隔 ${r.maxGap}ms · >50ms 帧 ${r.over50} · long task ${r.longCount} 次 / ${r.longTotal}ms · 帧数 ${r.frames}`,
    );
    return r;
  };

  const results = [];
  for (let round = 1; round <= ROUNDS; round += 1) {
    console.log(`\n--- 第 ${round} 轮 ---`);
    results.push(await measure("收起", `document.querySelector(".viewer-toggle").click()`));
    await sleep(400);
    results.push(await measure("展开", `document.querySelector(".viewer-expand-btn").click()`));
    await sleep(400);
  }

  const worst = (pick) => Math.max(...results.map(pick));
  console.log(
    `\n汇总: 最长帧间隔 ${worst((r) => r.maxGap)}ms · 累计 >50ms 帧 ${results.reduce((a, r) => a + r.over50, 0)} · 累计 long task ${results.reduce((a, r) => a + r.longTotal, 0)}ms`,
  );
  await evaluate(ws, `window.api.tab.close(${JSON.stringify(tabId)})`).catch(() => {});
} catch (e) {
  console.log("FAIL:", e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  app.kill();
  await sleep(800);
  try {
    rmSync(PROFILE, { recursive: true, force: true });
  } catch {
    /* Electron 还没退干净：下次运行会复用这个 profile */
  }
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* 同上 */
  }
}
