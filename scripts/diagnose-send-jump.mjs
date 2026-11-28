/**
 * /diagnose 反馈环 —— 「长会话中途发一条消息，转录跳上去就不动了」。
 *
 * 症状（用户报告，2026-10-16）：长会话里输入一段文字按回车 → 页面向上跳、
 * 而且**停在那边不再跟随**（不是小幅抖动，是跟随死掉）。
 *
 * 这个探针把那条路走一遍并留下数字：
 *
 *   1. 种子一条 300 轮的会话文件（1200 条消息，远超 60 条挂载上限）；
 *   2. 起一份**工作树**构建的 Electron（out/，独立 profile），开这个会话；
 *   3. 等窗口补满、读者贴底（distFromBottom ≤ 60）后采样基线；
 *   4. 用真实的输入路径发一条消息：写 textarea → input 事件 → Enter keydown；
 *   5. 之后每 40ms 采一次 scrollTop / scrollHeight / clientHeight / 离底距离 /
 *      挂载行数 / 视口顶端那一行的文本 / 状态条文字，共 6s。
 *
 * 两段：
 *   A 贴底发一条：判据 = 结束后离底 ≤ 60px（跟随活着），中途离底 > 400px 且 1.5s
 *     后没回底 → FAIL「上跳后停住」。
 *   B **上滚读历史（跟随已停）后发一条**：发送 = 「我要看最新」（ChatGPT / Claude /
 *     Slack 同一规矩）。判据 = 结束时离底 ≤ 60px（回到底部、跟随活着）。
 *     2026-11-11 改判据：旧判据是「他读的那一行不许动」，于是发出去的问题和回答都长在
 *     视口下方，用户报告「输入一个对话后，页面会突然跳转到之前的对话位置」。
 *   C **贴底时触摸板往上蹭了几像素后发一条**（真机日志里最常见的形状：跟随在离底
 *     0–13px 处被暂停）：判据同 B。
 *
 * 用法：node scripts/diagnose-send-jump.mjs [--keep] [--phase=a|b|both]
 *   --keep  保留 profile / 种子会话目录，便于手动查看
 * 代价：一次真实模型调用（极小 prompt；探针只关心发送后 6s 的几何）。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9355;
const KEEP = process.argv.includes("--keep");
const PROFILE = ".smoke-profile-sendjump";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");

rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
// 复制真实 profile 的模型/项目配置，让 pi 能真的接受这条 prompt（否则会拒绝，
// 走的就不是用户那条路了）。
for (const f of ["models.json", "projects.json", "settings.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}

const workDir = mkdtempSync(join(tmpdir(), "pipi-sendjump-"));
const sessionsDir = join(workDir, "sessions-test");
mkdirSync(sessionsDir, { recursive: true });

// --- 种子会话：300 轮 × 4 条 = 1200 条消息 ---------------------------------
function entry(o) { return JSON.stringify(o); }
const lines = [entry({ type: "session", id: "s0", cwd: workDir, timestamp: new Date().toISOString() })];
let parent = null;
let n = 0;
const next = () => `e${n++}`;
for (let i = 0; i < 300; i += 1) {
  const u = next();
  lines.push(entry({ type: "message", id: u, parentId: parent, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: `问题 ${i}：这件事怎么做？` }] } }));
  parent = u;
  const a = next();
  lines.push(entry({ type: "message", id: a, parentId: parent, timestamp: new Date().toISOString(), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `回答 ${i}：\n\n- 要点一\n- 要点二\n\n一些正文内容用于撑起高度，好让窗口真的需要滚动。` }] } }));
  parent = a;
  const u2 = next();
  lines.push(entry({ type: "message", id: u2, parentId: parent, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: `补充 ${i}：那这个呢？` }] } }));
  parent = u2;
  const a2 = next();
  lines.push(entry({ type: "message", id: a2, parentId: parent, timestamp: new Date().toISOString(), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `再答 ${i}：可以，按下面的顺序做。\n\n1. 第一步\n2. 第二步\n3. 第三步` }] } }));
  parent = a2;
}
const sessionFile = join(sessionsDir, "sendjump-session.jsonl");
writeFileSync(sessionFile, lines.join("\n") + "\n");
console.log(`种子会话：${lines.length - 1} 条消息 → ${sessionFile}`);

let app = null;
let msgId = 0;
const pending = new Map();
const consoleErrors = [];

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
    } catch { /* booting */ }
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
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
      if (m.method === "Runtime.exceptionThrown") {
        consoleErrors.push(String(m.params?.exceptionDetails?.exception?.description ?? "").slice(0, 200));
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

/** 页面内采样器：40ms 一次，采完再读，往返不算进曲线。 */
const SAMPLER = `
window.__sj = { samples: [] };
window.__sjStart = () => {
  window.__sj.samples = [];
  window.__sj.t0 = performance.now();
  window.__sj.timer = setInterval(() => {
    const sc = document.querySelector(".chat-scroll");
    if (!sc) return;
    const box = sc.getBoundingClientRect();
    const rows = [...document.querySelectorAll(".chat-msg")];
    const topVisible = rows.find((r) => r.getBoundingClientRect().bottom > box.top);
    window.__sj.samples.push([
      Math.round(performance.now() - window.__sj.t0),
      Math.round(sc.scrollTop),
      sc.scrollHeight,
      sc.clientHeight,
      Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
      rows.length,
      (topVisible?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 22),
      (document.querySelector(".chat-turn-status")?.textContent ?? "").trim().slice(0, 16),
      document.querySelectorAll(".chat-msg.user").length,
      document.querySelector(".chat-error-banner")?.textContent?.slice(0, 60) ?? "",
      // [10..13] 几何归因：锚点在**内容坐标**里的绝对位置（scrollTop + 视口内偏移）、
      // 回合尾部 chip 数、助手消息数、挂载窗口首行（滑动会换人）。B 段的
      // 「上跳」到底是「读者被滚了」还是「他上方内容变高/变矮」，只看 dist 分不清。
      (() => {
        const el = document.querySelector("[data-sj-anchor]");
        return el ? Math.round(sc.scrollTop + (el.getBoundingClientRect().top - box.top)) : -1;
      })(),
      document.querySelectorAll(".chat-turn-chip").length,
      document.querySelectorAll(".chat-msg.assistant").length,
      (rows[0]?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 14),
    ]);
  }, 40);
};
"ok";
`;
const READER = `
(() => {
  clearInterval(window.__sj.timer);
  const s = window.__sj.samples;
  return {
    n: s.length,
    dist: s.map((x) => x[4]),
    rows: s.map((x) => x[5]),
    top: s.map((x) => x[6]),
    status: s.map((x) => x[7]),
    abs: s.map((x) => x[10]),
    chips: s.map((x) => x[11]),
    assistants: s.map((x) => x[12]),
    windowTop: s.map((x) => x[13]),
    userRows: s.map((x) => x[8]),
    lastUserRows: s[s.length - 1]?.[8] ?? 0,
    errorBanner: s.find((x) => x[9])?.[9] ?? "",
    baseline: s[0] ?? null,
  };
})()
`;

app = launch();
try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) throw new Error("no CDP target");
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");
  await evaluate(ws, SAMPLER);
  await sleep(2500);

  const tabId = await evaluate(
    ws,
    `window.api.tab.create({ cwd: ${JSON.stringify(workDir)}, sessionPath: ${JSON.stringify(sessionFile)} })`,
    true,
  );
  console.log("tab:", tabId);

  // 等窗口补满 + 读者贴底（长会话的正常稳定态）。
  let baseline = null;
  for (let i = 0; i < 80; i += 1) {
    await sleep(500);
    const st = await evaluate(
      ws,
      `(() => { const sc = document.querySelector(".chat-scroll"); if (!sc) return null;
        return { dist: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight), rows: document.querySelectorAll(".chat-msg").length, textarea: !!document.querySelector(".chat-textarea") } })()`,
    );
    if (st && st.textarea && st.dist <= 60 && st.rows >= 55) { baseline = st; break; }
    if (i % 6 === 0) console.log(`  [${(i * 0.5).toFixed(0)}s] 等待稳定:`, JSON.stringify(st));
  }
  if (!baseline) throw new Error("会话没有到达稳定基线（窗口未补满或读者不贴底）");
  console.log("基线（期望 rows≈60 / dist≈0）:", JSON.stringify(baseline));
  console.log(
    "基线视口顶端那一行:",
    await evaluate(ws, `(() => { const sc = document.querySelector(".chat-scroll"); const box = sc.getBoundingClientRect();
      const r = [...document.querySelectorAll(".chat-msg")].find((x) => x.getBoundingClientRect().bottom > box.top);
      return (r?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 40); })()`),
  );

  /** 真实的发送路径：写 textarea → input 事件 → Enter keydown。 */
  const sendPrompt = async (prompt) => {
    await evaluate(ws, `window.__sjStart()`);
    await evaluate(
      ws,
      `(() => {
        const ta = document.querySelector(".chat-textarea");
        ta.focus();
        const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, ${JSON.stringify(prompt)});
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        return "sent";
      })()`,
    );
    console.log("已发送:", prompt);
  };

  /** 等回合结束（状态条空两拍）+ 重新贴底。 */
  const waitSettled = async (maxMs = 60000) => {
    let quiet = 0;
    for (let i = 0; i * 500 < maxMs; i += 1) {
      await sleep(500);
      const s = await evaluate(ws, `(() => { const sc = document.querySelector(".chat-scroll"); return { status: (document.querySelector(".chat-turn-status")?.textContent ?? "").trim(), dist: sc ? Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) : -1 }; })()`);
      quiet = s?.status ? 0 : quiet + 1;
      if (quiet >= 2 && s.dist <= 60) return true;
    }
    return false;
  };

  /** 锚：视口中的一行 + 它在容器里的位置；挂载窗口首行（滑动会换人）。 */
  const ANCHOR_MAKE = `(() => {
    const sc = document.querySelector(".chat-scroll"); const box = sc.getBoundingClientRect(); const mid = box.top + box.height / 2;
    const rows = [...document.querySelectorAll(".chat-msg")];
    const row = rows.find((r) => { const b = r.getBoundingClientRect(); return b.top <= mid && b.bottom >= mid; });
    document.querySelectorAll("[data-sj-anchor]").forEach((e) => e.removeAttribute("data-sj-anchor"));
    row?.setAttribute("data-sj-anchor", "1");
    return { text: (row?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 22),
             offset: row ? Math.round(row.getBoundingClientRect().top - box.top) : null,
             windowTop: (rows[0]?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 22),
             rows: rows.length, scrollTop: Math.round(sc.scrollTop), dist: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) };
  })()`;
  const ANCHOR_READ = `(() => {
    const sc = document.querySelector(".chat-scroll"); const box = sc.getBoundingClientRect();
    const el = document.querySelector("[data-sj-anchor]");
    const rows = [...document.querySelectorAll(".chat-msg")];
    return { found: !!el, offset: el ? Math.round(el.getBoundingClientRect().top - box.top) : null,
             text: (el?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 22),
             windowTop: (rows[0]?.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 22),
             rows: rows.length, scrollTop: Math.round(sc.scrollTop), dist: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) };
  })()`;

  const PHASE = (process.argv.find((a) => a.startsWith("--phase=")) ?? "--phase=both").slice(8);
  const problems = [];

  if (PHASE === "a" || PHASE === "both") {
    // ---- A：贴底发一条（用户报告的形态）------------------------------
    console.log("\n--- A：贴底发一条 ---");
    await sendPrompt('说"收到"两个字，不要用工具。');
    await sleep(6000);
    const read = await evaluate(ws, READER);
    if (!read || read.n === 0) throw new Error("采样为空");
    console.log("离底(px):", read.dist.filter((_, i) => i % 5 === 0).join(" → "));
    console.log("挂载行数:", read.rows.filter((_, i) => i % 5 === 0).join(" → "));
    console.log("状态条  :", [...new Set(read.status)].filter(Boolean).join(" | "));
    console.log("视口顶端行（发送前 → 后）:", [...new Set(read.top)].slice(0, 6).map((t) => `«${t}»`).join(" → "));
    console.log(`user 气泡数: 发送前 ${read.baseline?.[8] ?? "-"} → 结束 ${read.lastUserRows}`);
    if (read.errorBanner) console.log("错误横幅:", read.errorBanner);
    const maxDist = Math.max(...read.dist);
    const finalDist = read.dist[read.dist.length - 1] ?? 0;
    const after1p5 = read.dist[Math.floor(1500 / 40)] ?? finalDist;
    console.log(`A: 最大离底 ${maxDist}px · 1.5s 时 ${after1p5}px · 结束 ${finalDist}px`);
    if (finalDist > 60) problems.push(`A 结束时离底 ${finalDist}px（跟随死掉，「上跳后停住」）`);
    if (maxDist > 400 && after1p5 > 60) problems.push(`A 中途最大离底 ${maxDist}px 且 1.5s 后仍在 ${after1p5}px`);
  }

  if (PHASE === "b" || PHASE === "both") {
    // ---- B：上滚读历史（跟随已停）后发一条 ----------------------------
    console.log("\n--- B：上滚后发一条（读者不在底部）---");
    const settled = await waitSettled();
    console.log("  上一回合结束:", settled);
    await evaluate(
      ws,
      `(async () => {
        const sc = document.querySelector(".chat-scroll");
        for (let i = 0; i < 8; i += 1) {
          sc.dispatchEvent(new WheelEvent("wheel", { deltaY: -180, bubbles: true, cancelable: true }));
          sc.scrollBy(0, -180);
          await new Promise((r) => setTimeout(r, 30));
        }
        await new Promise((r) => setTimeout(r, 500));
        return Math.round(sc.scrollTop);
      })()`,
      true,
    );
    const before = await evaluate(ws, ANCHOR_MAKE);
    console.log("  上滚后锚点:", JSON.stringify(before));
    if ((before?.dist ?? 0) <= 60) problems.push("B 前置条件不成立：上滚后仍在底部（跟随没停）");
    await sendPrompt('再说"好"两个字，不要用工具。');
    await sleep(4000);
    const after = await evaluate(ws, ANCHOR_READ);
    const readB = await evaluate(ws, READER);
    console.log("  发送后锚点:", JSON.stringify(after));
    console.log("  B 离底(px):", readB.dist.filter((_, i) => i % 5 === 0).join(" → "));
    console.log("  B 锚点绝对位置:", readB.abs.filter((_, i) => i % 5 === 0).join(" → "));
    console.log(`  B chip 数: ${[...new Set(readB.chips)].join("/")} · 助手消息数: ${[...new Set(readB.assistants)].join("/")}`);
    console.log(`  B 窗口首行: ${[...new Set(readB.windowTop)].map((t) => `«${t}»`).join(" → ")}`);
    if (readB.errorBanner) console.log("  错误横幅:", readB.errorBanner);
    const drift = after?.found && before?.offset !== null && after?.offset !== null ? after.offset - before.offset : null;
    console.log(`  B: 锚点位移 ${drift === null ? "（锚行消失了）" : `${drift}px`} · 窗口首行 ${before?.windowTop === after?.windowTop ? "未换人" : `«${before?.windowTop}» → «${after?.windowTop}»`}`);
    const endB = readB.dist[readB.dist.length - 1] ?? after?.dist ?? 0;
    console.log(`  B: 结束离底 ${endB}px`);
    if (endB > 60) problems.push(`B 上滚后发送，结束时离底 ${endB}px（新问题与回答在视口外，读者停在旧位置）`);
  }

  if (PHASE === "c" || PHASE === "both") {
    // ---- C：贴底时轻微上蹭（跟随被暂停）后发一条 --------------------------
    console.log("\n--- C：贴底轻蹭几像素后发一条 ---");
    console.log("  上一回合结束:", await waitSettled());
    const pre = await evaluate(
      ws,
      `(async () => {
        const sc = document.querySelector(".chat-scroll");
        sc.scrollTop = sc.scrollHeight;
        await new Promise((r) => setTimeout(r, 300));
        sc.dispatchEvent(new WheelEvent("wheel", { deltaY: -4, bubbles: true, cancelable: true }));
        sc.scrollBy(0, -4);
        await new Promise((r) => setTimeout(r, 300));
        return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight);
      })()`,
      true,
    );
    console.log("  轻蹭后离底:", pre);
    await sendPrompt("只回一个字：嗯。不要用工具。");
    await sleep(6000);
    const readC = await evaluate(ws, READER);
    console.log("  C 离底(px):", readC.dist.filter((_, i) => i % 5 === 0).join(" → "));
    const endC = readC.dist[readC.dist.length - 1] ?? 0;
    console.log(`  C: 结束离底 ${endC}px`);
    if (endC > 60) problems.push(`C 贴底轻蹭后发送，结束时离底 ${endC}px（回答长在视口外）`);
  }

  if (consoleErrors.length) console.log("renderer exceptions:", consoleErrors.slice(0, 3));
  if (problems.length > 0) {
    console.log(`\nFAIL: ${problems.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("\nPASS: 发送后回到底部并跟随");
  }
  await evaluate(ws, `window.api.tab.close(${JSON.stringify(tabId)})`).catch(() => {});
} catch (e) {
  console.log("FAIL:", e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
} finally {
  try { app?.kill(); } catch { /* gone */ }
  if (!KEEP) {
    try { rmSync(PROFILE, { recursive: true, force: true }); } catch { /* Windows file lock */ }
    try { rmSync(workDir, { recursive: true, force: true }); } catch { /* Windows file lock */ }
  }
}
