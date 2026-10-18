/**
 * Remote-open bottom-position probe: after opening a remote session, is the reader
 * at the BOTTOM of the transcript (§五/§八's contract) or stranded elsewhere?
 * Samples the geometry timeline during the open so we can see WHEN the offset
 * appears (at mount? after the bar? after growth?) and what the last visible row is.
 *
 * 凭据处理与 diagnose-click-latency 相同：只读本机真实 profile，不打印、不落盘。
 *
 * 用法：node scripts/diagnose-remote-bottom.mjs
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const PORT = 9382;
const PROFILE = ".smoke-profile-remotebottom";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");

const electron = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
  cwd: process.cwd(),
  stdio: ["ignore", "pipe", "pipe"],
});
electron.stderr.on("data", () => {});
electron.stdout.on("data", () => {});

async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const targets = await res.json();
      const page = targets.find((t) => t.type === "page" && t.url.includes("index.html"));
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
  if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.exception?.description ?? "eval error" };
  return r.result?.result?.value;
}

const GEO = `(() => {
  const pane = document.querySelector(".terminal-pane.active");
  const sc = pane?.querySelector(".chat-scroll");
  if (!sc) return null;
  const rows = [...pane.querySelectorAll(".chat-msg")];
  const first = rows[0]?.getBoundingClientRect();
  const last = rows[rows.length - 1]?.getBoundingClientRect();
  const box = sc.getBoundingClientRect();
  return {
    rows: rows.length,
    scrollTop: Math.round(sc.scrollTop),
    scrollHeight: Math.round(sc.scrollHeight),
    clientHeight: Math.round(sc.clientHeight),
    distFromBottom: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
    firstRowTop: first ? Math.round(first.top - box.top) : null,
    lastRowBottom: last ? Math.round(last.bottom - box.top) : null,
    lastRowText: rows[rows.length - 1]?.textContent?.trim().slice(0, 40) ?? null,
    bar: pane.querySelector(".chat-load-older")?.textContent?.trim().slice(0, 26) ?? null,
  };
})()`;

try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) { console.log("FAIL: no CDP target"); process.exit(1); }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");

  const history = JSON.parse(readFileSync(join(REAL_PROFILE, "remote-history.json"), "utf8"));
  const profile = history.find((e) => e.host && e.user) ?? null;
  if (!profile) { console.log("FAIL: no remote profile"); process.exit(1); }
  const remote = { host: profile.host, user: profile.user, port: profile.port, password: profile.password, path: profile.path, agentDir: profile.agentDir };

  const connTab = await evaluate(ws, `(async () => window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: ${JSON.stringify(remote)} }))()`, true);
  await sleep(9000);
  const listed = await evaluate(ws, `(async () => {
    const res = await window.api.session.listRemote(${JSON.stringify(connTab)}, ${JSON.stringify(remote.path ?? "~")});
    const list = (res?.sessions ?? []).slice().sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
    return list[0]?.path ?? null;
  })()`, true);

  // Timeline sampler: geometry every 300ms during the open.
  const chatTab = await evaluate(ws, `(async () => window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: ${JSON.stringify(remote)}, sessionPath: ${JSON.stringify(listed)} }))()`, true);
  const timeline = [];
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const g = await evaluate(ws, GEO);
    if (g && (g.rows > 0 || timeline.length > 0)) timeline.push({ t: (i + 1) * 300, ...g });
    if (g && g.rows >= 12 && i > 12) break;
  }
  console.log("打开远端会话的几何时间线（t/ms · rows · scrollTop/scrollHeight/client · 离底 · 首行top/末行bottom · bar）:");
  for (const s of timeline) {
    console.log(`  t=${String(s.t).padStart(5)} rows=${String(s.rows).padStart(3)} st=${String(s.scrollTop).padStart(5)}/${String(s.scrollHeight).padStart(6)}/${String(s.clientHeight).padStart(4)} 离底=${String(s.distFromBottom).padStart(5)} 首行=${s.firstRowTop} 末行=${s.lastRowBottom} bar=${JSON.stringify(s.bar)} 末行文本=${JSON.stringify(s.lastRowText)}`);
  }
  // 5s later — did anything settle it?
  await sleep(5000);
  console.log("5s 后:", JSON.stringify(await evaluate(ws, GEO)));
  await evaluate(ws, `(async () => { await window.api.tab.close(${JSON.stringify(chatTab)}); await window.api.tab.close(${JSON.stringify(connTab)}); return true; })()`, true);
  console.log("DONE");
} catch (e) {
  console.log("PROBE ERROR:", e instanceof Error ? e.stack : String(e));
} finally {
  electron.kill();
  process.exit(0);
}
