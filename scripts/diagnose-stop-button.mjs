// diagnose-stop-button.mjs — 用户症状「agent 在回复，但输入框右侧没有停止按钮」的反馈回路。
//
// 红线条件（= 用户的原始症状）：按钮消失后，助手消息文本**仍在增长**（pi 还在输出、
// 气泡还在动），即 store 的 isStreaming 在回合中途被翻 false。
// 判据与实现：
//   - 按钮 `.chat-btn.stop` 与 placeholder 都由 isStreaming 推导（同一次渲染），二者必一致；
//   - 「正在回复」的地面真值 = 最后一条助手消息文本持续变长，且还没数到目标行数；
//   - 每次采样落盘 JSONL，事后可回放分析。
//
// 用法：node scripts/diagnose-stop-button.mjs [轮数，默认2] [目标行数，默认600]
// 依赖：out/ 构建（npm run build）；WSL Ubuntu-22.04 内有可用 pi。
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9341;
const PROFILE = ".smoke-profile-stopbtn";
const ROUNDS = Number(process.argv[2] ?? 2);
const TARGET_LINES = Number(process.argv[3] ?? 600);
const OUT = "docs/diagnosis/stop-button-trace.jsonl";
const electron = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=./${PROFILE}`], {
  cwd: process.cwd(),
  stdio: ["ignore", "ignore", "pipe"],
});
let mainErrTail = "";
electron.stderr.on("data", (d) => {
  mainErrTail = (mainErrTail + String(d)).slice(-4000);
});

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(500);
  }
  return null;
}
let msgId = 0;
const pending = new Map();
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = (e) => reject(e);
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
  const r = await send(ws, "Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
  return r.result?.result?.value ?? r.result?.exceptionDetails?.exception?.description;
}

// 一次采样：按钮、placeholder、最后一条助手消息的（行数、长度、尾部）。
const SAMPLE = `(() => {
  const stop = !!document.querySelector('.chat-btn.stop');
  const ph = document.querySelector('.chat-textarea')?.placeholder ?? '';
  const all = document.querySelectorAll('.chat-msg.assistant');
  const lastMsg = all[all.length - 1];
  let text = '';
  if (lastMsg) for (const b of lastMsg.querySelectorAll('.chat-msg-md')) text += (b.textContent ?? '');
  const lines = text ? text.split('\\n').filter(l => l.trim()).length : 0;
  return { stop, ph, lines, len: text.length, tail: text.slice(-60) };
})()`;

try {
  rmSync(PROFILE, { recursive: true, force: true });
  mkdirSync(PROFILE, { recursive: true });
  const wsUrl = await getWsUrl();
  if (!wsUrl) {
    console.log("FAIL: no CDP target");
    console.log("main stderr tail:", mainErrTail);
    process.exit(2);
  }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");

  const tabId = await evaluate(ws, `window.api.tab.create({ cwd: ".", wsl: { distro: "Ubuntu-22.04", path: "~" } })`, true);
  console.log("wsl rpc tab:", tabId);

  let booted = false;
  for (let i = 0; i < 60; i++) {
    await sleep(1000);
    const model = await evaluate(ws, `document.querySelector('.chat-model-btn')?.textContent ?? ''`);
    if (model && String(model).trim().length > 0 && !/启动|连接/.test(String(model))) {
      booted = true;
      console.log(`booted at ${i + 1}s`);
      break;
    }
  }
  if (!booted) {
    console.log("FAIL: WSL pi 没有在 60s 内 boot");
    process.exit(2);
  }

  writeFileSync(OUT, "");
  let totalRed = 0;
  for (let round = 1; round <= ROUNDS; round++) {
    const t0 = Date.now();
    // 页内观察器：只记录（按钮 × placeholder）的**转变**，避免每次 mutation 都推。
    await evaluate(ws, `(() => {
      window.__sbLog = [];
      window.__sbPrev = null;
      window.__sbObs && window.__sbObs.disconnect();
      window.__sbObs = new MutationObserver(() => {
        const stop = !!document.querySelector('.chat-btn.stop');
        const ph = document.querySelector('.chat-textarea')?.placeholder ?? '';
        const key = stop + '|' + ph;
        if (key !== window.__sbPrev) { window.__sbPrev = key; window.__sbLog.push({ t: Date.now(), stop, ph: ph.slice(0, 30) }); }
      });
      window.__sbObs.observe(document.body, { childList: true, subtree: true, characterData: true });
    })()`, true);
    const steerRound = round % 2 === 0;
    await evaluate(ws, `window.api.tab.rpcSend(${JSON.stringify(tabId)}, { type: "prompt", message: "请输出 ${TARGET_LINES} 行，每行一个数字：第 i 行就是 i。从 1 到 ${TARGET_LINES}，不要省略，不要解释，不要 markdown 代码块。" })`, true);
    // steer 实验：在输出到一半时（用户真实行为：Enter 追加第二条），追加一条 steer。
    let steered = false;

    let prevLen = 0;
    let prevLines = 0;
    let prevTail = "";
    let sawButton = false;
    let redCount = 0;
    let samples = 0;
    let lastGrewAt = Date.now();
    let btnGoneAt = null;
    const tRound = Date.now();
    while (Date.now() - tRound < 300_000) {
      await sleep(400);
      const s = await evaluate(ws, SAMPLE);
      if (!s || typeof s !== "object") continue;
      samples += 1;
      const dt = Date.now() - t0;
      appendFileSync(OUT, JSON.stringify({ round, dt, ...s }) + "\n");
      if (s.stop) { sawButton = true; btnGoneAt = null; }
      else if (sawButton && btnGoneAt === null) btnGoneAt = dt;
      const grew = s.len > prevLen && s.tail !== prevTail;
      const progressed = s.lines > prevLines;
      if (grew || progressed) lastGrewAt = Date.now();
      prevLen = s.len; prevLines = s.lines; prevTail = s.tail;
      // steer：输出到一半时追加一条（模拟用户 Enter 连发），只插一次。
      if (steerRound && !steered && s.stop && s.lines >= TARGET_LINES / 3) {
        steered = true;
        await evaluate(ws, `window.api.tab.rpcSend(${JSON.stringify(tabId)}, { type: "prompt", message: "再接着输出 ${TARGET_LINES} 行数字，从 ${TARGET_LINES + 1} 到 ${TARGET_LINES * 2}，不要省略。", streamingBehavior: "steer" })`, true);
        console.log(`  steer sent @${dt}ms lines=${s.lines}`);
      }
      // 红线：按钮已经消失（且本轮出现过按钮），而文本**仍在长出行**——流没断，store 却
      // 认为不在流式。行数增长比字符长度可靠（markdown 重渲染会改长度，不会改行数）。
      if (sawButton && !s.stop && progressed) {
        redCount += 1;
        if (redCount <= 3) console.log(`  RED @${dt}ms btnGoneAt=${btnGoneAt}ms lines=${s.lines}/${TARGET_LINES} ph=${JSON.stringify(s.ph.slice(0, 20))}`);
      }
      // 结束：按钮消失且行数达到目标（回合正常完成）。
      const doneLines = steerRound ? TARGET_LINES * 2 : TARGET_LINES;
      if (!s.stop && s.lines >= doneLines && Date.now() - lastGrewAt > 8000) break;
      // 或按钮消失后 20s 内毫无增长（回合结束/卡死）。
      if (!s.stop && sawButton && Date.now() - lastGrewAt > 20000) break;
    }
    console.log(`round ${round}: samples=${samples} sawButton=${sawButton} btnGoneAt=${btnGoneAt}ms steered=${steered} RED(按钮消失后仍在长出行)=${redCount}`);
    const log = (await evaluate(ws, `window.__sbLog`, true)) ?? [];
    for (const e of log) console.log(`  [mut +${e.t - t0}ms] ${e.stop ? "按钮在" : "按钮无"} ph=${JSON.stringify(e.ph)}`);
    totalRed += redCount;
    await sleep(1500);
  }
  console.log(totalRed > 0 ? `FAIL: 共 ${totalRed} 次采样「按钮消失后 pi 仍在输出」` : "PASS: 按钮覆盖了整个输出窗口");
  await evaluate(ws, `window.api.tab.close(${JSON.stringify(tabId)})`, true);
  process.exit(totalRed > 0 ? 1 : 0);
} finally {
  electron.kill();
  setTimeout(() => process.exit(0), 500);
}
