// 聚焦状态截图：把探针的注入样式替换为当前被测样式。
// 用法：node scripts/shot-rename-style.mjs <outPng> [styleText]
// styleText 缺省 = 空（测修前基线）。
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const PORT = 9369;
const PROFILE = ".smoke-profile-renamefocus";
const OUT = process.argv[2] ?? join("C:/Users/chang/AppData/Local/Temp", "pipi-shot-focus.png");
const STYLE = process.argv[3] ?? "";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const app = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
  cwd: process.cwd(),
  stdio: ["ignore", "pipe", "pipe"],
});

let msgId = 0;
const pending = new Map();
const send = (ws, method, params = {}) =>
  new Promise((res) => {
    const id = ++msgId;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params }));
  });
const evalJs = async (ws, expression, awaitPromise = false) => {
  const r = await send(ws, "Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description?.slice(0, 300) ?? "eval");
  return r.result?.result?.value;
};

function fail(e) {
  console.log("ERR:", e?.message ?? e);
  try { app.kill(); } catch {}
  process.exit(2);
}

let ws = null;
const onMessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (!m.id || !pending.has(m.id)) return;
  pending.get(m.id)(m);
  pending.delete(m.id);
};

const EXPAND_PROBE = `(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let i = 0; i < 30; i += 1) {
    const rows = [...document.querySelectorAll('.project-row')];
    const target = rows.find((r) => !r.closest('.group-block')?.querySelector('.session-row[data-session-path]'));
    if (!target) break;
    target.click();
    await wait(500);
    if (document.querySelector('.session-row[data-session-path]')) break;
  }
  return { rows: document.querySelectorAll('.session-row[data-session-path]').length };
})()`;

try {
  let page = null;
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const t = await res.json();
      page = t.find((x) => x.type === "page");
      if (page) break;
    } catch {}
    await sleep(500);
  }
  if (!page) throw new Error("no CDP page target");
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = onMessage;
  await send(ws, "Runtime.enable");
  await sleep(2000);

  const expanded = await evalJs(ws, EXPAND_PROBE, true);
  console.log("expand:", expanded);

  const open = await evalJs(ws, `(() => {
    const row = document.querySelector('.session-row[data-session-path]');
    if (!row) return 'no-row';
    const r = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
    return 'ctx';
  })()`);
  console.log("open:", open);
  if (open === "no-row") fail(new Error("没有会话行"));
  await sleep(400);
  const menu = await evalJs(ws, `(() => {
    const item = [...document.querySelectorAll('.ctx-menu .ctx-item')].find((b) => /重命名/.test(b.textContent || ''));
    if (!item) return 'no-item';
    item.click();
    return 'ok';
  })()`);
  console.log("menu:", menu);
  await sleep(400);

  if (STYLE) {
    await evalJs(ws, `(() => {
      const s = document.createElement('style');
      s.id = 'diag-candidate';
      s.textContent = ${JSON.stringify(STYLE)};
      document.head.appendChild(s);
      return true;
    })()`);
    console.log("style injected");
  }

  const state = await evalJs(ws, `(async () => {
    const input = document.querySelector('.dialog-overlay .dialog .dialog-input');
    if (!input) return 'no-input';
    input.focus({ focusVisible: true });
    await new Promise((r2) => requestAnimationFrame(() => setTimeout(r2, 80)));
    const cs = getComputedStyle(input);
    const r = input.getBoundingClientRect();
    return JSON.stringify({ focused: document.activeElement === input, ow: cs.outlineWidth, oo: cs.outlineOffset, dpr: window.devicePixelRatio, rect: { x: r.x, y: r.y, w: r.width, h: r.height } });
  })()`, true);
  console.log("STATE:", state);
  if (state === "no-input") fail(new Error("对话框没打开"));

  await sleep(300);
  const shot = await send(ws, "Page.captureScreenshot", { format: "png" });
  const data = shot.result?.data;
  if (typeof data !== "string") throw new Error("no screenshot data");
  writeFileSync(OUT, Buffer.from(data, "base64"));
  console.log("saved:", OUT);
  console.log("STATE_JSON:", state);
  ws.close();
  app.kill();
  process.exit(0);
} catch (e) {
  fail(e);
}
