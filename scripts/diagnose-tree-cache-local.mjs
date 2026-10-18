/**
 * Integration probe for the tree-page cache, in the REAL app (out/, built), against a
 * LOCAL session (the repo's own seed sessions) — no remote needed. Exercises all three
 * planTail outcomes through the real IPC handler + real main-process instance:
 *
 *   run 1  cold read        → cache captured (main logs `from-file tail entries=…`)
 *   run 2+  serve           → `SERVED-CACHE`, latency ≈ stat + IPC
 *   after append + REPLAY   → `REPLAY`, fresh=… (delta merged, page grows)
 *
 * The session file is appended to THROUGH THE APP: we send one minimal prompt in the
 * tab's own chat (pi appends its own entries to the session file), so the replay path
 * sees exactly what production sees.
 *
 * 用法：node scripts/diagnose-tree-cache-local.mjs [--session=<name fragment>]
 */
import { spawn } from "node:child_process";
import { readFileSync, readdirSync, statSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9381;
const PROFILE = ".smoke-profile-treecache";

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

const REPO = process.cwd();
/** Find a session file with enough entries (>400 lines) in the repo's own pi sessions. */
function pickSession() {
  const frag = process.argv.find((a) => a.startsWith("--session="))?.slice(9);
  const root = join(process.env.USERPROFILE ?? "", ".pi", "agent", "sessions");
  for (const dir of readdirSync(root)) {
    const d = join(root, dir);
    try {
      if (!statSync(d).isDirectory()) continue;
    } catch { continue; }
    for (const f of readdirSync(d)) {
      if (!f.endsWith(".jsonl")) continue;
      if (frag && !f.includes(frag)) continue;
      const p = join(d, f);
      if (statSync(p).size > 400_000) return p;
    }
  }
  return null;
}

let logSince = new Date(Date.now() - 60_000).toISOString();
function treeLogLines(t0Iso, t1Iso) {
  try {
    const text = readFileSync(join(PROFILE, "pipi-debug.log"), "utf8");
    return text.split("\n").filter((l) => l.includes("[tree] tab") && l > t0Iso && l < t1Iso);
  } catch { return []; }
}

async function openTreeAndSample(ws) {
  const t0Iso = new Date().toISOString();
  const t0 = Date.now();
  // Open via the app's own API surface: clicking the 分支 button needs chat view;
  // commands.ts runs the same dialog. Drive the button if present, else the command.
  const opened = await evaluate(ws, `(async () => {
    const btn = [...document.querySelectorAll("button")].find((b) => b.title === "会话分支（fork）");
    if (btn) { btn.click(); return "btn"; }
    return null;
  })()`, true);
  if (!opened) {
    // fall back to the command route (App command registry)
    await evaluate(ws, `window.dispatchEvent(new KeyboardEvent("keydown", { key: "d", ctrlKey: true, altKey: true, bubbles: true }))`);
  }
  // wait for rows or a terminal empty state
  for (let i = 0; i < 300; i++) {
    await sleep(50);
    const st = await evaluate(ws, `(() => { const dlg = document.querySelector(".tree-dialog"); if (!dlg) return { open: false }; const rows = dlg.querySelectorAll(".tree-row").length; const empty = dlg.querySelector(".tree-empty")?.textContent ?? ""; const progress = /加载中|正在|较慢/.test(empty); return { open: true, rows, done: rows > 0 || (!progress && empty.length > 0) }; })()`);
    if (st?.open && st.done) {
      const t1Iso = new Date().toISOString();
      const lines = treeLogLines(t0Iso, t1Iso);
      // close
      await evaluate(ws, `[...document.querySelectorAll(".dialog .btn")].find((b) => b.textContent.trim() === "关闭")?.click()`);
      await sleep(400);
      return { ms: Date.now() - t0, rows: st.rows, lines };
    }
  }
  return { ms: -1, rows: 0, lines: treeLogLines(t0Iso, new Date().toISOString()) };
}

try {
  const sessionPath = pickSession();
  if (!sessionPath) { console.log("FAIL: 没找到 >400KB 的本地会话"); process.exit(1); }
  console.log(`session: ${sessionPath.split(/[\\\\/]/).pop()} (${Math.round(statSync(sessionPath).size / 1024)}KB)`);

  const wsUrl = await getWsUrl();
  if (!wsUrl) { console.log("FAIL: no CDP target"); process.exit(1); }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");

  // Open a chat tab on that session (local → SDK backend).
  const tabId = await evaluate(ws, `window.api.tab.create({ cwd: ${JSON.stringify(REPO)}, sessionPath: ${JSON.stringify(sessionPath)} })`, true);
  if (!tabId || tabId.__error) { console.log("FAIL: tab create", JSON.stringify(tabId)); process.exit(1); }
  await sleep(6000);

  // run 1: cold — the tab open may already have captured via the transcript path? No:
  // local/SDK tabs don't take the transcript-from-file path (remote/WSL only), so this
  // is a genuine cold read on the projected page.
  const r1 = await openTreeAndSample(ws);
  console.log(`run 1 (cold):      ${r1.ms}ms rows=${r1.rows}`);
  for (const l of r1.lines) console.log("   ", l);

  const r2 = await openTreeAndSample(ws);
  console.log(`run 2 (serve):     ${r2.ms}ms rows=${r2.rows}`);
  for (const l of r2.lines) console.log("   ", l);

  // Append: send one minimal prompt through the tab's chat (SDK backend appends to the
  // session file synchronously enough for the next open).
  const sent = await evaluate(ws, `(async () => {
    const ta = document.querySelector(".terminal-pane.active .chat-textarea");
    if (!ta) return "no textarea";
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, "只回一个字：好");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return "sent";
  })()`, true);
  console.log("append prompt:", sent);
  // Wait for the turn to finish (entries appended + flushed).
  await sleep(12000);

  const r3 = await openTreeAndSample(ws);
  console.log(`run 3 (replay):    ${r3.ms}ms rows=${r3.rows}`);
  for (const l of r3.lines) console.log("   ", l);

  const r4 = await openTreeAndSample(ws);
  console.log(`run 4 (serve):     ${r4.ms}ms rows=${r4.rows}`);
  for (const l of r4.lines) console.log("   ", l);

  console.log("\nDONE");
} catch (e) {
  console.log("PROBE ERROR:", e instanceof Error ? e.stack : String(e));
} finally {
  electron.kill();
  process.exit(0);
}
