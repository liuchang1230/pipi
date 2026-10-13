/**
 * 流式跟随的真机验证：转录视口（`panes/transcript-viewport.ts`）里「流式追加时跟随
 * 底部」那条路，只有真实模型在流的时候才走得通 —— 转移用例只覆盖了规则，覆盖不了接线。
 *
 * 它做的事：起打包版 → 开一个本地聊天标签（SDK 后端）→ 发一句最小 prompt → **在流式
 * 期间**每 100ms 从页面里采一次：
 *
 *   distFromBottom  容器离底部还有多少 px。跟随成立的话它应该始终贴着 0（不漂）、
 *                   而且**不许出现「滚上去了还继续拽」**（那是陈旧的 stickiness）。
 *   rows            已挂载的 `.chat-msg` 条数（流式期间会增加）。
 *   longTasks       超过 50ms 的任务数与总时长。视口的契约是「每次事件至多一次布局读」，
 *                   所以流式期间不该出现成片的卡顿。
 *
 * 采样本轮在页面内（`MutationObserver` 不参与，纯 `setInterval`），所以 devtools 往返
 * 不算进数字。判据：流式结束时 distFromBottom ≤ 60 且中途最大 dist ≤ 200px（允许图片/
 * 代码块落定的抖动），长任务不得有 > 400ms 的单次。
 *
 * 用法：node scripts/diagnose-stream-follow.mjs ["要发的 prompt"]
 * 代价：一次最小模型调用（几百 token）。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const PORT = 9378;
const PROFILE = ".smoke-profile-stream";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
const PROMPT = process.argv[2] ?? "请用中文写一段 200 字左右的说明：什么是深模块。不要用工具，直接输出。";

rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}

const electron = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
  cwd: process.cwd(),
  stdio: ["ignore", "pipe", "pipe"],
});
electron.stderr.on("data", () => {});
electron.stdout.on("data", () => {});

let msgId = 0;
const pending = new Map();
function send(ws, method, params = {}) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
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
async function evaluate(ws, expression, awaitPromise = false) {
  const r = await send(ws, "Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
  if (r.result?.exceptionDetails) return `__error: ${r.result.exceptionDetails.exception?.description}`;
  return r.result?.result?.value;
}
async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const page = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(500);
  }
  return null;
}

/** 页面内的采样器：一次装好，之后只读它攒下的曲线。 */
const SAMPLER = `
window.__stream = { samples: [], longTasks: 0, worstLongTask: 0, streaming: false };
new PerformanceObserver((l) => { for (const e of l.getEntries()) { window.__stream.longTasks++; window.__stream.worstLongTask = Math.max(window.__stream.worstLongTask, Math.round(e.duration)); } })
  .observe({ type: "longtask", buffered: false });
window.__streamStart = () => { window.__stream.samples = []; window.__stream.t0 = performance.now();
  window.__stream.timer = setInterval(() => {
    const sc = document.querySelector(".chat-scroll");
    const rows = document.querySelectorAll(".chat-msg").length;
    const userRows = document.querySelectorAll(".chat-msg.user").length;
    const asstRows = document.querySelectorAll(".chat-msg.assistant").length;
    const text = document.querySelector(".chat-msg.assistant") ? document.body.innerText.length : 0;
    if (sc) window.__stream.samples.push([Math.round(performance.now() - window.__stream.t0), Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight), rows, text, userRows, asstRows]);
  }, 100);
};
window.__streamRead = () => { clearInterval(window.__stream.timer); const s = window.__stream.samples; const dists = s.map((x) => x[1]);
  return { samples: s.length, maxDist: Math.max(...dists), finalDist: dists[dists.length - 1], rows: s[s.length - 1]?.[2] ?? 0,
           grew: (s[s.length - 1]?.[2] ?? 0) > (s[0]?.[2] ?? 0), longTasks: window.__stream.longTasks, worstLongTask: window.__stream.worstLongTask,
           firstText: s[0]?.[3] ?? 0, lastText: s[s.length - 1]?.[3] ?? 0,
           userRows: s.map((x) => x[4]), asstRows: s.map((x) => x[5]),
           curve: s.filter((_, i) => i % 5 === 0 || i === s.length - 1).map((x) => x[1]) };
};
"ok";
`;

try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) { console.log("FAIL: no CDP page target"); process.exit(1); }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");
  await evaluate(ws, SAMPLER);
  await sleep(8000);

  const tabId = await evaluate(ws, `window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())} })`, true);
  console.log("chat tab:", tabId);
  await sleep(7000); // SDK 后端启动 + 首屏

  const hasTextarea = await evaluate(ws, `!!document.querySelector(".chat-textarea")`);
  if (!hasTextarea) { console.log("FAIL: 没有 .chat-textarea（标签不是聊天视图？）"); process.exit(1); }

  console.log("发送 prompt:", PROMPT.slice(0, 40) + "…");
  await evaluate(ws, `window.__streamStart()`);
  await evaluate(
    ws,
    `(() => {
      const ta = document.querySelector(".chat-textarea");
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, ${JSON.stringify(PROMPT)});
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      return "sent";
    })()`,
  );

  // 等助手文本出现并稳定（最多 120s）。判据只看**助手**那一条：
  // 拿 document.body 的长度会立刻满足「非 0」，于是提前收工（第一版就是这样）。
  let reply = "";
  let stable = 0;
  for (let i = 0; i < 120; i++) {
    await sleep(1000);
    const t = await evaluate(ws, `(() => { const a = document.querySelector(".chat-msg.assistant"); return a ? a.textContent.trim().length : 0; })()`);
    const len = typeof t === "number" ? t : -1;
    if (i % 5 === 0 || (len > 0 && len === reply.length)) {
      console.log(`  [${i}s] 助手文本 ${len} 字${len > 0 && len === reply.length ? "（稳定）" : ""}`);
    }
    if (len > 0 && len === reply.length) stable++;
    else stable = 0;
    reply = "x".repeat(Math.max(0, len)); // 只记长度，避免每帧拉全文
    if (stable >= 3) break;
  }
  console.log(reply.length > 0 ? `助手回复长度: ${reply.length} 字` : "助手回复: 无（超时）");
  console.log("发送后诊断:", JSON.stringify(await evaluate(ws, `(() => {
    const msgs = [...document.querySelectorAll(".chat-msg")];
    return {
      msgCount: msgs.length,
      roles: msgs.map((m) => m.className.replace("chat-msg ", "")).slice(0, 8),
      userText: document.querySelector(".chat-msg.user")?.textContent?.slice(0, 30) ?? null,
      assistantText: document.querySelector(".chat-msg.assistant")?.textContent?.slice(0, 60) ?? null,
      errorBanner: document.querySelector(".chat-error-banner")?.textContent?.slice(0, 160) ?? null,
      msgError: document.querySelector(".chat-msg-error")?.textContent?.slice(0, 160) ?? null,
    };
  })()`)));

  const r = await evaluate(ws, `window.__streamRead()`);
  console.log("\n=== 流式期间（每 100ms 采样一次）===");
  console.log(JSON.stringify(r, null, 2));

  const pinned = r.finalDist <= 60;
  const noDrift = r.maxDist <= 200;
  const noFreeze = r.worstLongTask <= 400;
  const streamed = r.lastText > r.firstText && r.lastText > 0;
  console.log(
    "\n" +
      `跟随（结束时贴底 ≤60px）: ${pinned ? "PASS" : "FAIL"} (${r.finalDist}px)\n` +
      `不漂（全程最大 ≤200px）: ${noDrift ? "PASS" : "FAIL"} (${r.maxDist}px)\n` +
      `无冻结（最长任务 ≤400ms）: ${noFreeze ? "PASS" : "FAIL"} (${r.worstLongTask}ms, ${r.longTasks} 次)\n` +
      `确实在流式（行数增长）: ${streamed ? "PASS" : "FAIL"}\n` +
      `曲线（离底 px，每 5 个样本）: ${r.curve.join(" → ")}`,
  );
  console.log(pinned && noDrift && noFreeze && streamed ? "\nSTREAM-FOLLOW PASS" : "\nSTREAM-FOLLOW FAIL");
  await evaluate(ws, `window.api.tab.close(${JSON.stringify(tabId)})`);
} finally {
  await sleep(500);
  electron.kill();
  setTimeout(() => process.exit(0), 500);
}
