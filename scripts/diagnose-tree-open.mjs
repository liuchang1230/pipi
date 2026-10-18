/**
 * Tree-dialog open probe (--remote): turns 「分支窗口打开慢」 into numbers, with
 * attribution to the two legs the open is made of:
 *
 *   leg A  file read   main `tree:from-file` → TargetFs channel (SFTP/ssh) —
 *                      measured twice: page-side (renderer `window.api.tree.fromFile`
 *                      wrapper) and main-side (the app's own `[tree] … from-file` log line)
 *   leg B  parse+render  JSON parse + projection + tree build + React mount of the
 *                      windowed rows (renderer long tasks during the open)
 *
 * Per open it reports:
 *   click→overlay, click→first row, click→stable (polling settled / spinner gone),
 *   fromFile calls (tail/before) with page-side ms, long tasks, and the dialog's
 *   own progress copy.
 *
 * Steps (mirrors diagnose-click-latency.mjs --remote):
 *   baseline tab → connect remote (blank session) → list remote sessions →
 *   open the LARGEST one → wait for chat ready → [open 分支 → measure → close] × runs
 *   → optional 加载更早 measurement inside the dialog → warm re-open.
 *
 * 凭据处理与 diagnose-click-latency 相同：只从本机真实 profile 的 remote-history.json
 * 读，不打印、不写进本文件。
 *
 * 用法：
 *   node scripts/diagnose-tree-open.mjs [--runs=2] [--earlier] [--keep] [--index=N]
 *   PIPI_DIAG_… 不适用；凭据从不进入输出。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const PORT = 9379;
const PROFILE = ".smoke-profile-treeopen";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
const KEEP = process.argv.includes("--keep");
const RUNS = Number(process.argv.find((a) => a.startsWith("--runs="))?.slice(7) ?? 2);
const WITH_EARLIER = process.argv.includes("--earlier");
/** Which session from the size-sorted list to open (0 = largest). */
const PICK_INDEX = Number(process.argv.find((a) => a.startsWith("--index="))?.slice(8) ?? 0);
const OPEN_TIMEOUT_MS = Number(process.argv.find((a) => a.startsWith("--open-timeout="))?.slice("--open-timeout=".length) ?? 90_000);

if (!KEEP) rmSync(PROFILE, { recursive: true, force: true });
if (!existsSync(PROFILE)) mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json", "openrouter-models-cache.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}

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
async function clickSel(ws, selector, index = 0) {
  const rect = await evaluate(ws, `(() => { const els = document.querySelectorAll(${JSON.stringify(selector)}); const el = els[${index}]; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  if (!rect) return false;
  await send(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y, button: "none" });
  await send(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await send(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  return true;
}
/** Poll a page fact every `everyMs` until `pred` (a JS predicate string over the fact)
 *  is true or timeout. Returns { ms, last } — ms is from the first poll. */
async function pollUntil(ws, factExpr, predFn, timeoutMs, everyMs = 100) {
  const t0 = Date.now();
  let last = await evaluate(ws, factExpr);
  while (!predFn(last) && Date.now() - t0 < timeoutMs) {
    await sleep(everyMs);
    last = await evaluate(ws, factExpr);
  }
  return { ms: Date.now() - t0, last };
}

const logSinceIso = new Date(Date.now() - 60_000).toISOString();
/** `[tree]` lines of the app's own log inside [t0Iso, t1Iso] — leg A with the
 *  main-side duration the page already measures. Redacted by construction: ids and ms only. */
function mainLogTreeLines(t0Iso, t1Iso) {
  try {
    const text = readFileSync(join(PROFILE, "pipi-debug.log"), "utf8");
    return text.split("\n").filter((l) => l.includes("[tree]") && l > t0Iso && l < t1Iso);
  } catch {
    return [];
  }
}

try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) {
    console.log("FAIL: no CDP target");
    process.exit(1);
  }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");

  // Baseline tab so tab switching/activation behaves normally.
  await evaluate(ws, `window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())} })`, true);
  await sleep(3000);

  // Remote credentials: real profile only, never printed.
  const history = JSON.parse(readFileSync(join(REAL_PROFILE, "remote-history.json"), "utf8"));
  const profile = history.find((e) => e.host && e.user) ?? null;
  if (!profile) {
    console.log("FAIL: remote-history.json 里没有可用的连接配置");
    process.exit(1);
  }
  console.log(`远端目标: ${profile.user}@${profile.host}:${profile.port ?? 22}  path=${profile.path ?? "~"}`);
  const remote = {
    host: profile.host,
    user: profile.user,
    port: profile.port,
    password: profile.password,
    path: profile.path,
    agentDir: profile.agentDir,
  };

  // 1. Connect (blank session tab owns the ssh/SFTP lifecycle).
  const connTab = await evaluate(ws, `(async () => { return await window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: ${JSON.stringify(remote)} }) })()`, true);
  if (!connTab || connTab.__error) {
    console.log("FAIL: 远程连接失败", JSON.stringify(connTab));
    process.exit(1);
  }
  console.log("remote tab:", connTab);
  await sleep(9000);

  // 2. List remote sessions, pick by size.
  const listed = await evaluate(ws, `(async () => {
    const res = await window.api.session.listRemote(${JSON.stringify(connTab)}, ${JSON.stringify(remote.path ?? "~")});
    const list = (res?.sessions ?? []).slice().sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
    return { count: list.length, pick: list[${PICK_INDEX}]?.path ?? null, size: list[${PICK_INDEX}]?.size ?? 0, error: res?.error ?? null };
  })()`, true);
  if (!listed?.pick) {
    console.log("FAIL: 列远端会话失败", JSON.stringify(listed));
    process.exit(1);
  }
  const sizeMb = Math.round(((listed.size ?? 0) / 1048576) * 10) / 10;
  console.log(`候选会话: count=${listed.count} picked(index=${PICK_INDEX})=${listed.pick.split("/").pop()} size=${sizeMb}MB`);

  // 3. Open that session in a NEW remote tab; wait until the chat is interactive.
  const chatTab = await evaluate(ws, `(async () => { return await window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: ${JSON.stringify(remote)}, sessionPath: ${JSON.stringify(listed.pick)} }) })()`, true);
  if (!chatTab || chatTab.__error) {
    console.log("FAIL: 打开远程会话失败", JSON.stringify(chatTab));
    process.exit(1);
  }
  const ready = await pollUntil(
    ws,
    `(() => { const pane = document.querySelector(".terminal-pane.active"); return { msgs: pane ? pane.querySelectorAll(".chat-msg").length : 0, ta: !!pane?.querySelector(".chat-textarea") }; })()`,
    (f) => (f.msgs ?? 0) > 0 && f.ta,
    OPEN_TIMEOUT_MS,
    300,
  );
  console.log(`远程会话已打开: msgs=${ready.last?.msgs} (等待 ${ready.ms}ms)`);

  // Instrument: wrap the tree file-read (best effort — contextBridge may refuse
  // property writes; the probe degrades to rows/empty detection), count long tasks.
  await evaluate(ws, `(() => {
    window.__treeDiag = { calls: [], longTasks: [], wrapOk: false };
    try {
      const orig = window.api.tree.fromFile.bind(window.api.tree);
      window.api.tree.fromFile = (tabId, opts) => {
        const rec = { t0: performance.now(), kind: opts && opts.before ? "before" : "tail", t1: null, ok: null, entries: null, degraded: null };
        window.__treeDiag.calls.push(rec);
        const p = orig(tabId, opts);
        p.then((r) => { rec.t1 = performance.now(); rec.ok = !!r?.ok; rec.entries = r?.ok ? r.entries.length : null; rec.degraded = r?.degraded ?? null; })
         .catch(() => { rec.t1 = performance.now(); rec.ok = false; });
        return p;
      };
      window.__treeDiag.wrapOk = true;
    } catch {} 
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__treeDiag.longTasks.push([Math.round(e.startTime), Math.round(e.duration)]); })
      .observe({ entryTypes: ["longtask"] });
    return window.__treeDiag.wrapOk;
  })()`);

  const BTN = "button.chat-header-btn[title='会话分支（fork）']";
  const FACTS = `(() => {
    const dlg = document.querySelector(".tree-dialog");
    const sc = dlg?.querySelector(".tree-scroll");
    const empty = dlg?.querySelector(".tree-empty")?.textContent?.slice(0, 60) ?? null;
    const earlierBtn = dlg?.querySelector(".tree-earlier-btn")?.textContent?.trim().slice(0, 30) ?? null;
    return {
      dialog: !!dlg,
      overlayClass: document.querySelector(".dialog-overlay")?.firstElementChild?.className ?? null,
      rows: dlg ? dlg.querySelectorAll(".tree-row").length : 0,
      empty,
      earlierBtn,
      calls: (window.__treeDiag?.calls ?? []).map((c) => ({ kind: c.kind, ms: c.t1 ? Math.round(c.t1 - c.t0) : null, ok: c.ok, entries: c.entries, degraded: c.degraded })),
      longTasks: window.__treeDiag?.longTasks ?? [],
    };
  })()`;

  const results = [];
  for (let run = 0; run < RUNS; run++) {
    // Reset per-run markers, then click.
    await evaluate(ws, `(() => { window.__treeDiag.calls.length = 0; window.__treeDiag.longTasks.length = 0; return true; })()`);
    const clicked = await clickSel(ws, BTN);
    if (!clicked) {
      console.log(`run ${run + 1}: FAIL 找不到分支按钮（当前活动标签不是聊天视图？）`);
      break;
    }
    const t0 = Date.now();
    const t0Iso = new Date(t0).toISOString();
    // click → overlay paints
    const overlay = await pollUntil(ws, `!!document.querySelector(".dialog-overlay")`, (v) => v, 5000, 20);
    // click → FIRST TERMINAL STATE (scoped INSIDE .tree-dialog: `.tree-row` also
    // matches the file-tree pane's rows), or an empty state that is NOT a loading copy
    // (加载中/正在/较慢 are all progress, not done).
    const first = await pollUntil(
      ws,
      `(() => { const dlg = document.querySelector(".tree-dialog"); if (!dlg) return { rows: 0, done: false }; const rows = dlg.querySelectorAll(".tree-row").length; if (rows > 0) return { rows, done: true }; const empty = dlg.querySelector(".tree-empty")?.textContent ?? ""; const progress = /加载中|正在|较慢/.test(empty); return { rows: 0, done: !progress && empty.length > 0, empty: progress ? null : empty.slice(0, 60) }; })()`,
      (f) => f.done,
      OPEN_TIMEOUT_MS,
      40,
    );
    // Let the RPC refresh / further snapshots settle a bit, then sample final facts.
    await sleep(1500);
    const facts = await evaluate(ws, FACTS);
    const total = Date.now() - t0;
    const t1Iso = new Date().toISOString();
    const logLines = mainLogTreeLines(t0Iso, t1Iso);
    results.push({ run: run + 1, overlayMs: overlay.ms, firstRowMs: first.ms, firstEmpty: first.empty ?? null, totalMs: total, ...facts, logLines });
    const r = results[results.length - 1];
    console.log(
      `run ${r.run}: overlay=${r.overlayMs}ms(first=${JSON.stringify(overlay.last)}) 首个稳定态=${r.firstRowMs}ms(last=${JSON.stringify(first.last)}) rows=${r.rows}` +
        `${r.firstEmpty ? ` empty="${r.firstEmpty}"` : ""} longtasks=${r.longTasks.length}${r.longTasks.length ? `(${JSON.stringify(r.longTasks)})` : ""}`,
    );
    console.log(`  main [tree]: ${r.logLines.length ? "" : "（无）"}`);
    for (const l of r.logLines) console.log("    " + l);

    // Optional: measure 加载更早 (the `before` page) inside the open dialog.
    if (WITH_EARLIER && run === 0) {
      const btnInfo = await evaluate(ws, `(() => { const b = document.querySelector(".tree-earlier-btn"); return b ? { disabled: b.disabled, text: b.textContent.trim() } : null; })()`);
      if (btnInfo && !btnInfo.disabled) {
        const before0 = facts.rows;
        const b0 = Date.now();
        await clickSel(ws, ".tree-earlier-btn");
        const earlier = await pollUntil(
          ws,
          `(() => { const b = document.querySelector(".tree-earlier-btn"); return { rows: document.querySelectorAll(".tree-dialog .tree-row").length, done: (window.__treeDiag?.calls ?? []).some((c) => c.kind === "before" && c.t1 !== null) || (b && !b.disabled && b.textContent.includes("加载更早") && !b.textContent.includes("加载更早的对话…")) }; })()`,
          (f) => f.done,
          OPEN_TIMEOUT_MS,
          50,
        );
        console.log(`  加载更早: done=${earlier.ms}ms rows ${before0} → ${earlier.last.rows}（真实读取耗时以 main 日志的 from-file before 行为准）`);
      } else {
        console.log(`  加载更早: 按钮不可用或不存在 (${JSON.stringify(btnInfo)})`);
      }
    }

    // Close the dialog (Esc) before the next run.
    await send(ws, "Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await send(ws, "Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await sleep(600);
    const closed = await evaluate(ws, `!document.querySelector(".tree-dialog")`);
    if (!closed) {
      console.log("  WARN: 对话框未关闭（下一轮量到的可能是叠加状态）");
      await evaluate(ws, `[...document.querySelectorAll(".dialog .btn")].find((b) => b.textContent.trim() === "关闭")?.click()`);
      await sleep(600);
    }
  }

  // Cross-check with the app's own main-process log (redacted: ids/numbers only).
  const lines = mainLogTreeLines(new Date(Date.now() - 120_000).toISOString(), new Date().toISOString());
  console.log("\n=== main 日志（本次运行窗口内）:");
  for (const l of lines.slice(-40)) console.log("  " + l);

  await evaluate(ws, `(async () => { await window.api.tab.close(${JSON.stringify(chatTab)}); await window.api.tab.close(${JSON.stringify(connTab)}); return true; })()`, true);
  await sleep(800);
  console.log("\nDONE");
} catch (e) {
  console.log("PROBE ERROR:", e instanceof Error ? e.stack : String(e));
} finally {
  electron.kill();
  process.exit(0);
}
