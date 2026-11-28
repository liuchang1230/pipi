/**
 * Click-latency probe: turns "点了按钮感觉有延迟" into numbers, WITH attribution.
 *
 * Everything is measured from INSIDE the page (CDP evaluate), so the devtools
 * round trip is never part of a number. Per interaction:
 *
 *   feedback     click → first DOM mutation (how long until SOMETHING on screen
 *                reacts). This is the "点了没反应" number.
 *   expect       click → a specific expected change (e.g. the tab highlight
 *                moved). This is the "状态更新了没" number, and the gap between
 *                feedback and expect is the part the app owes the user.
 *   frame gap    longest gap between consecutive animation frames after the
 *                click — how long the UI actually stopped painting.
 *   handler      processingEnd - processingStart of the click's `event` timing
 *                entry: our handlers + the React render they trigger.
 *   input delay  processingStart - startTime: the click sat queued because the
 *                main thread was already busy.
 *   long tasks   count / sum / worst longtask (>50ms) in the window — the
 *                "为什么后半秒没动" evidence.
 *
 * `--profile` adds a V8 CPU profile per interaction, aggregated by SELF time, so
 * 慢 comes with a function name. `--runs=N` repeats every step and reports the
 * median (this machine's baseline jitters by ~30ms between runs).
 *
 * Uses the REAL app (out/, built) in an isolated profile seeded from the user's
 * real config, with REAL trusted mouse events (Input.dispatchMouseEvent).
 *
 * 三种场景：
 *   默认           左侧点击路径（主题/展开项目/打开会话/切标签/对话框/文件树…）
 *   --bg-load      后台加载：建标签后立刻切走，让转录在隐藏时落地，再切回来量离底多少
 *   --remote       真远程（SSH）：列远端会话 → 挑最长的一条打开 → 切走再切回
 *
 * 用法：
 *   node scripts/diagnose-click-latency.mjs [--runs=2] [--profile] [--keep] [--only=<substr>] [--bg-load|--remote]
 *   PIPI_DIAG_CWD=… PIPI_DIAG_SESSION=… 可钉住一条固定会话做前后对比
 *
 * --remote 的凭据处理：只从本机真实 profile 的 `remote-history.json` 读，**不打印、不写进本文件**；
 *   它会出现在一次发给页面的 `Runtime.evaluate` 里（本机 CDP，不出网）。别把探针输出连同
 *   那段表达式一起贴到外面去。
 */
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const PORT = 9377;
const PROFILE = ".smoke-profile-clicks"; // matches .gitignore's .smoke-profile*/ pattern
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
const KEEP = process.argv.includes("--keep");
const WITH_PROFILE = process.argv.includes("--profile");
const RUNS = Number(process.argv.find((a) => a.startsWith("--runs="))?.slice(7) ?? 1);
const ONLY = process.argv.find((a) => a.startsWith("--only="))?.slice(7) ?? null;
/** Keep the app alive after the last step: the renderer's interaction-lag window
 *  is 10s, so a report for the last click can only be written after it closes. */
const LINGER_MS = Number(process.argv.find((a) => a.startsWith("--linger="))?.slice(9) ?? 0);
/** How long after the click `earlyFacts` is read: late enough to include the
 *  event handler + first React commit, early enough to exclude idle growth. */
const EARLY_MS = Number(process.argv.find((a) => a.startsWith("--early="))?.slice(8) ?? 150);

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
async function clickAt(ws, x, y) {
  await send(ws, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
  await send(ws, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await send(ws, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

const INSTRUMENT = `
window.__diag = { longtasks: [], events: [] };
new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__diag.events.push({ name: e.name, start: e.startTime, ps: e.processingStart, pe: e.processingEnd, dur: e.duration }); })
  .observe({ type: "event", durationThreshold: 0, buffered: true });
new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__diag.longtasks.push({ start: e.startTime, dur: e.duration }); })
  .observe({ type: "longtask", buffered: true });
window.__diagArm = (expectExpr, windowMs, captureExpr, sampleMsgs) => {
  const WINDOW_MS = windowMs || 1500;
  window.__diagWindowMs = WINDOW_MS;
  const d = window.__diag;
  d.evFrom = d.events.length; d.ltFrom = d.longtasks.length; d.frames = []; d.mutations = [];
  d.expectMs = null; d.firstMutationMs = null;
  d.t0 = performance.now();
  const loop = (ts) => { d.frames.push(ts); if (performance.now() - d.t0 < WINDOW_MS) requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  d.msgSamples = []; d.windowMs = WINDOW_MS;
  try { d.capture = captureExpr ? eval(captureExpr) : undefined; } catch { d.capture = undefined; }
  const sampler = sampleMsgs ? setInterval(() => { if (performance.now() - d.t0 > WINDOW_MS) { clearInterval(sampler); return; } d.msgSamples.push([Math.round(performance.now() - d.t0), document.querySelectorAll(".chat-msg").length]); }, 40) : null;
  const mo = new MutationObserver((recs) => { for (const r of recs) if (d.firstMutationMs === null) d.firstMutationMs = Math.round(performance.now() - d.t0); });
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
  d.mo = mo;
  if (expectExpr) {
    const check = () => {
      let ok = false; try { ok = !!eval(expectExpr); } catch {}
      if (ok) { d.expectMs = Math.round(performance.now() - d.t0); return; }
      if (performance.now() - d.t0 > WINDOW_MS) { d.expectMs = -1; return; }
      requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
  }
  return d.t0;
};
window.__diagRead = () => {
  const d = window.__diag;
  if (d.mo) { d.mo.disconnect(); d.mo = null; }
  const frames = d.frames.filter((t) => t >= d.t0);
  let maxGap = 0;
  for (let i = 1; i < frames.length; i++) maxGap = Math.max(maxGap, frames[i] - frames[i - 1]);
  const ev = d.events.slice(d.evFrom).filter((e) => e.start >= d.t0);
  const ltAll = d.longtasks.slice(d.ltFrom).filter((e) => e.start >= d.t0);
  const windowMs = d.windowMs ?? 1500;
  const lt = ltAll.filter((e) => e.start <= d.t0 + windowMs);
  const clicks = ev.filter((e) => e.name === "click" || e.name === "pointerup" || e.name === "mousedown" || e.name === "mouseup");
  const worst = ev.slice().sort((a, b) => b.dur - a.dur)[0];
  return {
    feedbackMs: d.firstMutationMs,
    expectMs: d.expectMs,
    maxGapMs: Math.round(maxGap),
    longTaskMs: Math.round(lt.reduce((a, e) => a + e.dur, 0)),
    longTasks: lt.length,
    lateLongTaskMs: Math.round(ltAll.filter((e) => e.start > d.t0 + (d.windowMs ?? 1500)).reduce((a, e) => a + e.dur, 0)),
    worstLongTaskMs: Math.round(lt.reduce((a, e) => Math.max(a, e.dur), 0)),
    clickHandlerMs: clicks.length ? Math.round(Math.max(...clicks.map((e) => e.pe - e.ps))) : null,
    clickInputDelayMs: clicks.length ? Math.round(Math.max(...clicks.map((e) => e.ps - e.start))) : null,
    worstEvent: worst ? { name: worst.name, dur: Math.round(worst.dur) } : null,
    msgSamples: d.msgSamples,
    capture: d.capture,
  };
};
"installed";
`;

function topSelfTime(profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const self = new Map();
  const { samples, timeDeltas } = profile;
  for (let i = 0; i < samples.length; i++) {
    const id = samples[i];
    const dt = timeDeltas?.[i] ?? 0;
    self.set(id, (self.get(id) ?? 0) + dt);
  }
  const merged = new Map();
  for (const [id, us] of self) {
    const n = byId.get(id);
    if (!n) continue;
    const cf = n.callFrame;
    const url = (cf.url || "").replace(/^file:\/\/\//, "").replace(/^.*\/out\/renderer\/assets\//, "…/").replace(/^.*\/out\/main\//, "…/main/");
    const fn = cf.functionName || "(anonymous)";
    const k = `${fn} @ ${url}:${cf.lineNumber + 1}`;
    const prev = merged.get(k);
    if (prev) prev.ms += us / 1000;
    else merged.set(k, { fn, url, line: cf.lineNumber + 1, ms: us / 1000 });
  }
  return [...merged.values()].sort((a, b) => b.ms - a.ms);
}

/**
 * Find the click target, arm the page-side measurement, dispatch, read back.
 *
 * `pre`   runs before arming (tag the target / record a before-count)
 * `sel`   CSS selector, or `selText` for an exact-text button
 * `expect` page expression polled every frame after the click
 * `post`  runs after reading (undo whatever this step changed, so the next
 *         step measures a cold path rather than a cache hit)
 */
async function step(ws, label, { sel, selText = null, nth = 0, settle = 1000, expect = null, pre = null, post = null, facts = null, early = null, run = null, capture = null, curve = false } = {}) {
  // With --only, prerequisite steps still RUN (so the app is in the right
  // state) but only the matching one is measured.
  const record = !ONLY || label.includes(ONLY);
  const measuredCurve = curve;
  if (pre) await evaluate(ws, pre);
  const findExpr = run
    ? "document.body"
    : selText
      ? `[...document.querySelectorAll(${JSON.stringify(sel ?? "button, .btn")})].find((e) => (e.textContent || "").trim() === ${JSON.stringify(selText)})`
      : `document.querySelectorAll(${JSON.stringify(sel)})[${nth}]`;
  const target = await evaluate(ws, `(() => {
    const el = ${findExpr};
    if (!el) return null;
    el.scrollIntoView({ block: "nearest" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return { hidden: true };
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, text: (el.textContent || "").trim().slice(0, 20) };
  })()`);
  if (!target || target.__error || target.hidden) {
    if (post) await evaluate(ws, post);
    if (!record) return { label, skipped: true };
    return { label, skipped: !target ? "not-found" : target.__error ? "eval-error" : "hidden" };
  }
  await evaluate(ws, `window.__diagArm(${expect ? JSON.stringify(expect) : "null"}, ${settle + 500}, ${capture ? JSON.stringify(capture) : "null"}, ${measuredCurve})`);
  const prof = WITH_PROFILE && record;
  if (prof) await send(ws, "Profiler.start", { interval: 200 });
  let runResult;
  if (run) runResult = await evaluate(ws, run, true);
  else await clickAt(ws, Math.round(target.x), Math.round(target.y));
  // Early facts: what the FIRST frame mounted, before any idle growth lands.
  const earlyFacts = early ? (await sleep(EARLY_MS), await evaluate(ws, early)) : undefined;
  await sleep(Math.max(0, settle - (early ? EARLY_MS : 0)));
  let profileTop;
  if (prof) {
    const p = await send(ws, "Profiler.stop");
    if (p.result?.profile?.nodes) profileTop = topSelfTime(p.result.profile).slice(0, 8);
  }
  let awaitPost = false;
  if (post === "@closeRun") { post = `window.api.tab.close(${JSON.stringify(runResult)})`; awaitPost = true; }
  const factsValue = facts ? await evaluate(ws, facts) : undefined;
  const read = await evaluate(ws, `window.__diagRead()`);
  if (post) await evaluate(ws, post, awaitPost);
  if (!record) return { label, skipped: true };
  return { label, target: target.text, ...read, facts: factsValue, earlyFacts, profileTop };
}

const median = (xs) => {
  const v = xs.filter((x) => typeof x === "number" && x >= 0).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
};

try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) { console.log("FAIL: no CDP page target (is the app window opening?)"); process.exit(1); }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");
  if (WITH_PROFILE) { await send(ws, "Profiler.enable"); await send(ws, "Profiler.setSamplingInterval", { interval: 200 }); }
  console.log("instrumented:", await evaluate(ws, INSTRUMENT));
  console.log(`runs=${RUNS} profile=${WITH_PROFILE} — settling…`);
  await sleep(9000);

  /**
   * Steps run in this order, each one leaving the app in the state the next one
   * expects. Target selection tags the element with a data attribute in `pre` so
   * `expect` can name it no matter how the DOM reorders afterwards.
   */
  const TAB_COUNT = `window.__tabs0 = document.querySelectorAll(".tab").length`;
  const FIXED_CWD = process.env.PIPI_DIAG_CWD;
  const FIXED_SESSION = process.env.PIPI_DIAG_SESSION;
  const FIXED_STEPS = [{
    label: "打开指定会话(固定)", settle: 6000, curve: true, run: `window.api.tab.create({ cwd: ${JSON.stringify(FIXED_CWD)}, sessionPath: ${JSON.stringify(FIXED_SESSION)}, title: "diag" })`,
    label: "打开指定会话(固定)", settle: 6000, run: `window.api.tab.create({ cwd: ${JSON.stringify(FIXED_CWD)}, sessionPath: ${JSON.stringify(FIXED_SESSION)}, title: "diag" })`,
    facts: `(() => {
      const msgs = document.querySelectorAll(".chat-msg").length;
      const bar = document.querySelector(".chat-load-older")?.textContent?.trim().slice(0, 26) ?? null;
      // 一次强制同步布局在这里值多少。live-follow effect 的 deps 含 messages，
      // 也就是流式追加时每个 token 读一次 scrollHeight/clientHeight —— 这个数决定
      // 视口 module 每次事件允许读几次布局。
      const sc = document.querySelector(".terminal-pane.active .chat-scroll") || document.querySelector(".chat-scroll");
      const last = [...document.querySelectorAll(".chat-msg")].pop();
      let perForcedLayoutMs = null;
      if (sc && last) {
        const t0 = performance.now();
        const N = 20;
        for (let i = 0; i < N; i++) { last.appendChild(document.createTextNode(".")); void sc.scrollHeight; }
        perForcedLayoutMs = Math.round(((performance.now() - t0) / N) * 100) / 100;
        while (last.lastChild && last.lastChild.nodeType === 3 && last.lastChild.data.endsWith(".")) last.lastChild.data = last.lastChild.data.slice(0, -1);
      }
      return { msgs, collapsedBar: bar, perForcedLayoutMs, distFromBottom: sc ? Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) : -1 };
    })()`,
    // 故意不关标签：紧跟着的「加载更早」步骤要用这条转录（关标签是异步的，会打架）。
  },
  // The explicit "load older" step: the window must grow and the reader's
  // position must NOT move (the anchor machinery this repo has broken twice).
  { label: "加载更早(固定会话)", sel: ".chat-load-older", settle: 2500,
    capture: `(function(){const sc=document.querySelector(".chat-scroll");if(!sc)return null;const top=sc.getBoundingClientRect().top;const row=[...document.querySelectorAll(".chat-msg")].find(r=>r.getBoundingClientRect().bottom>top+2);return row?row.textContent.slice(0,40):null;})()`,
    facts: `({ msgs: document.querySelectorAll(".chat-msg").length, topRowHeld: (function(){const sc=document.querySelector(".chat-scroll");if(!sc)return null;const top=sc.getBoundingClientRect().top;const row=[...document.querySelectorAll(".chat-msg")].find(r=>r.getBoundingClientRect().bottom>top+2);return row?row.textContent.slice(0,40):null;})() === window.__diag.capture, scrollTop: Math.round(document.querySelector(".chat-scroll")?.scrollTop ?? -1) })`,
    post: "@closeRun",
  }];
  const INTERACTIVE_STEPS = [
    // A fresh profile opens NO tab, so the first click would create one and leave
    // nothing to switch away from. This standing tab also makes every later step
    // comparable across runs.
    { label: "预备标签(基线)", settle: 3500, run: `window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())} })`,
      facts: `document.querySelectorAll(".tab").length` },
    { label: "主题切换", sel: ".sidebar-header .icon-btn", settle: 700 },
    { label: "展开项目", sel: ".project-row", nth: 0, settle: 2500,
      expect: `!!document.querySelector(".project-row").parentElement.querySelector(".project-sessions")` },
    { label: "打开会话(冷)", sel: ".session-row", settle: 3500, pre: TAB_COUNT, curve: true,
      expect: `document.querySelectorAll(".tab").length > window.__tabs0`,
      early: `document.querySelectorAll(".chat-msg").length`,
      facts: `({ msgs: document.querySelectorAll(".chat-msg").length, collapsedBar: !!document.querySelector(".chat-load-older") })` },
    { label: "切换标签页", settle: 1500,
      pre: `(() => { const el = document.querySelector(".tab:not(.active)"); if (el) el.setAttribute("data-diag", "1"); return true; })()`,
      sel: '.tab[data-diag="1"]',
      expect: `document.querySelector('.tab[data-diag="1"]')?.classList.contains("active")`,
      post: `document.querySelector('.tab[data-diag="1"]')?.removeAttribute("data-diag")` },
    { label: "关闭标签页(后台)", settle: 1500,
      pre: `(() => { document.querySelector(".tab:not(.active) .tab-close")?.setAttribute("data-diag", "1"); return true; })()`,
      sel: '.tab-close[data-diag="1"]',
      expect: `document.querySelector('.tab-close[data-diag="1"]') === null` },
    { label: "面板折叠", sel: ".panel-toggle-btn", settle: 700 },
    { label: "打开模型配置", sel: '.tab-remote[title="模型配置"]', settle: 1800,
      expect: `!!document.querySelector(".dialog")`,
      post: `[...document.querySelectorAll(".dialog .btn")].find((b) => b.textContent.trim() === "关闭")?.click()` },
    { label: "打开远程连接", sel: '.tab-remote[title="远程连接"]', settle: 1500,
      expect: `!!document.querySelector(".dialog")`, post: `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))` },
    { label: "文件树节点", sel: ".tree-row", settle: 2500 },
    { label: "展开子目录", sel: ".tree-row.tree-dir", settle: 2500 },
  ];
  // 后台加载场景：一条会话在**隐藏**的标签里加载完，然后切回去 —— 量「离底部还有多少」。
  // 这是「容器从没被量过」那个洞的现场：量不出高度时欠下的那一跳，必须在能量出真实高度
  // 的时候补上（否则读者被丢在尾部窗口的顶部，得自己往下滚）。
  const BG_STEPS = [
    { label: "建一个基线标签(pty)", settle: 3500,
      run: `(async () => { window.__bg = {}; window.__bg.other = await window.api.tab.create({ cwd: ${JSON.stringify(FIXED_CWD ?? "")} }); return window.__bg.other; })()`,
      facts: `({ other: window.__bg?.other ?? null })` },
    { label: "后台加载一条会话(立刻切走)", settle: 15000,
      run: `(async () => { const id = await window.api.tab.create({ cwd: ${JSON.stringify(FIXED_CWD ?? "")}, sessionPath: ${JSON.stringify(FIXED_SESSION ?? "")}, title: "bg-diag" }); window.__bg.chat = id; await window.api.tab.activate(window.__bg.other); return id; })()`,
      facts: `(() => {
        // 关键事实：隐藏的标签用的是 visibility:hidden（不是 display:none），所以它的
        // 布局盒还在 —— 视口能在后台正常测量与跳底。这个数就是「我假设的洞到底存不存在」
        // 的直接证据。
        // 注意：基线标签也是聊天视图（本地标签默认 SDK 聊天），所以**必须**按
        // 「隐藏的那个 pane」取数 —— 取第一个 .chat-scroll 读到的是空基线（我踩过）。
        const hidden = document.querySelector(".terminal-pane.hidden .chat-scroll");
        return {
          chat: window.__bg?.chat ?? null,
          rowsInHiddenPane: hidden ? hidden.querySelectorAll(".chat-msg").length : null,
          hiddenPaneBox: hidden ? { clientHeight: hidden.clientHeight, scrollHeight: hidden.scrollHeight, scrollTop: Math.round(hidden.scrollTop) } : null,
        };
      })()` },
    { label: "切回这条会话", settle: 3000,
      run: `(async () => { window.__bg.timeline = []; window.__bg.t0 = performance.now(); const tick = () => { const sc = document.querySelector(".terminal-pane.active .chat-scroll"); if (sc) window.__bg.timeline.push([Math.round(performance.now() - window.__bg.t0), sc.scrollHeight, Math.round(sc.scrollTop), document.querySelectorAll('.terminal-pane.active .chat-msg').length]); }; const it = setInterval(tick, 150); setTimeout(() => clearInterval(it), 2000); await window.api.tab.activate(window.__bg.chat); tick(); return true; })()`,
      facts: `(() => { const pane = document.querySelector(".terminal-pane.active"); const sc = pane?.querySelector(".chat-scroll"); return { distFromBottom: sc ? Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) : -1, rowsInActivePane: pane ? pane.querySelectorAll(".chat-msg").length : null,
        // [t, scrollHeight, scrollTop, 已挂载行数]：分清楚「是生长把它推走的」还是「别的什么写的」
        timeline: (window.__bg.timeline || []).filter((_, i) => i % 3 === 0).map((x) => x.join("/")) }; })()`,
      post: `window.api.tab.close(window.__bg.chat)` },
  ];

  // --- 远程模式（--remote）：同一条判据，换到远端路径 ------------------------
  // 为什么要有它：本仓库 2026-10-12 的全部数字都是**本地**路径的，而
  // `docs/invariants.md` 自己写着「远端/WSL 路径只能靠真机使用验证（smoke 覆盖不到）」。
  // 凭据从真实 profile 的 remote-history.json 读：不打印、不落进本文件。
  let REMOTE_STEPS = null;
  if (process.argv.includes("--remote")) {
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
    REMOTE_STEPS = [
      // 顺序很重要：先建一个远端标签把连接建起来（也可以顺便量「连远端」本身），
      // 再用**它的 tab id** 去列会话（`listRemote` 按 tab 解析目标 —— 直接传 profile
      // 形状的 ref 会解析失败，我第一次就是这么拿到 count:0 的）。
      { label: "连远端（空白会话）", settle: 10000,
        run: `(async () => { window.__bg = {}; window.__bg.tab = await window.api.tab.create(${JSON.stringify({ cwd: process.cwd(), remote })}); return window.__bg.tab; })()`,
        facts: `({ tab: window.__bg?.tab ?? null })` },
      { label: "列出远端会话并挑最长的一条", settle: 6000,
        run: `(async () => {
          const res = await window.api.session.listRemote(window.__bg.tab, ${JSON.stringify(remote.path ?? "~")});
          const list = (res?.sessions ?? []).slice().sort((a, b) => (b.size ?? 0) - (a.size ?? 0));
          window.__bg.pick = list[0]?.path ?? null;
          window.__bg.count = list.length;
          window.__bg.biggestMb = Math.round(((list[0]?.size ?? 0) / 1048576) * 10) / 10;
          window.__bg.listError = res?.error ?? null;
          return { count: window.__bg.count, biggestMb: window.__bg.biggestMb, error: window.__bg.listError };
        })()`,
        facts: `({ count: window.__bg?.count ?? 0, biggestMb: window.__bg?.biggestMb ?? 0, listError: window.__bg?.listError ?? null, picked: (window.__bg?.pick ?? "").split("/").pop() ?? null })` },
      { label: "打开远端最长的那条（新标签）", settle: 30000, curve: true,
        run: `(async () => { const id = await window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: ${JSON.stringify(remote)}, sessionPath: window.__bg.pick }); window.__bg.remote = id; return id; })()`,
        facts: `(() => {
          const pane = document.querySelector(".terminal-pane.active");
          const sc = pane?.querySelector(".chat-scroll");
          return {
            rows: pane ? pane.querySelectorAll(".chat-msg").length : null,
            distFromBottom: sc ? Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) : -1,
            errorBanner: sc?.querySelector(".chat-error-banner")?.textContent?.slice(0, 120) ?? null,
            bar: sc?.querySelector(".chat-load-older")?.textContent?.trim().slice(0, 22) ?? null,
          };
        })()` },
      // 发一句最小 prompt：只为让远端 pi 走完一个回合 —— 守卫的决策日志（窗口信念、
      // 触发线）只在回合结束时写一行，而那正是「为什么这时候压了」缺的那个数。
      ...(process.argv.includes("--remote-prompt") ? [{
        label: "远端发一句最小 prompt（取守卫决策数字）", settle: 25000,
        run: `(async () => {
          const ta = document.querySelector(".terminal-pane.active .chat-textarea");
          if (!ta) return "no textarea";
          ta.focus();
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
          setter.call(ta, "只回一个字：好");
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
          return "sent";
        })()`,
        facts: `(() => { const p = document.querySelector(".terminal-pane.active"); return { rows: p ? p.querySelectorAll(".chat-msg").length : null }; })()` }] : []),
      { label: "切到别的标签再切回远端", settle: 6000,
        pre: `window.api.tab.list().then((l) => { const other = l.find((t) => t.id !== window.__bg.remote); window.__bg.other = other?.id ?? null; return true; })`,
        run: `(async () => { await window.api.tab.activate(window.__bg.other); await new Promise((r) => setTimeout(r, 1200)); await window.api.tab.activate(window.__bg.remote); return true; })()`,
        facts: `(() => { const pane = document.querySelector(".terminal-pane.active"); const sc = pane?.querySelector(".chat-scroll"); return { rows: pane ? pane.querySelectorAll(".chat-msg").length : null, distFromBottom: sc ? Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) : -1 }; })()`,
        post: `(async () => { await window.api.tab.close(window.__bg.remote); await window.api.tab.close(window.__bg.tab); })()` },
    ];
  }

  const steps = REMOTE_STEPS ?? (process.argv.includes("--bg-load") ? BG_STEPS : FIXED_CWD && FIXED_SESSION ? FIXED_STEPS : INTERACTIVE_STEPS);

  // On verifying the app's OWN interaction-lag layer (`src/renderer/src/interaction-lag.ts`):
  // a stall injected from here does NOT work as a test — `Runtime.evaluate` busy
  // loops are not attributed as long tasks, so the layer correctly sees nothing
  // (measured: a 300ms injected stall produced 0 long tasks in both instruments).
  // The layer is verified on a REAL slow path instead: run the pinned session
  // (PIPI_DIAG_CWD / PIPI_DIAG_SESSION) and compare the probe's numbers with the
  // line the app wrote into `<profile>/pipi-debug.log`, e.g.
  //   [renderer] interaction 阻塞=100ms 上屏=11ms 最长=100ms 长任务=1 目标=div.session-preview
  const all = [];
  for (let run = 0; run < RUNS; run++) {
    if (RUNS > 1) console.log(`\n--- run ${run + 1}/${RUNS} ---`);
    for (const s of steps) {
      const r = await step(ws, s.label, s);
      if (!r) continue;
      if (r.skipped === true) continue; // not the measured step (--only)
      if (r.skipped) { if (run === 0) console.log(`· ${s.label} → skipped: ${r.skipped}`); continue; }
      all.push(r);
      if (r.msgSamples && r.msgSamples.length) {
        const changes = r.msgSamples.filter(([, n], i) => n !== r.msgSamples[i - 1]?.[1]);
        console.log("  挂载曲线(条数@ms):", changes.map(([t, n]) => `${n}@${t}`).join(" "));
      }
      const line = `· ${s.label} → feedback=${r.feedbackMs}ms expect=${r.expectMs}ms gap=${r.maxGapMs}ms longtasks=${r.longTasks}(${r.longTaskMs}ms, worst ${r.worstLongTaskMs}ms)` + (r.earlyFacts !== undefined ? ` mounted@${EARLY_MS}ms=${r.earlyFacts}` : "") + (r.facts !== undefined ? ` final=${JSON.stringify(r.facts)}` : "");
      if (WITH_PROFILE) {
        console.log(line);
        if (r.profileTop) for (const t of r.profileTop) console.log(`      ${t.ms.toFixed(0).padStart(5)}ms  ${t.fn}  (${t.url}:${t.line})`);
      } else {
        console.log(`  run ${run + 1}: ${line}`);
      }
    }
  }

  // 远程模式下顺带核对「同一次打开读了几次历史」：`force` 只该让内容变了的触发重跑，
  // 挂载 / `state_ready` 这类合并型触发不许白读第二遍（远端一次就是几秒，见诊断 §十）。
  if (process.argv.includes("--remote")) {
    try {
      const logText = readFileSync(join(PROFILE, "pipi-debug.log"), "utf8");
      // 一次「读」= 一个 read-budget 计划周期（handler 每进一次就规划一次）。同一个周期里
      // 可能落两行带 bytes 的日志（`transcript-ready notified` 是早读先上屏那条，
      // `from-file tail OK` 是主路径结论那条）—— 它们是**同一次传输**，所以取 max，不能相加。
      //
      // 旧版只数 `from-file tail OK`：2026-11-04 真机抓到一次白读（窗口完整而 pi 多 1 条，
      // 后台对账让渲染层再读 1.28MB，拿回同一份 108 条），那次打的是
      // `complete but pi disagrees`，于是断言全绿 —— 盲区就在这里。现在按周期数读量，
      // 任何一次真的传输都会被看见。
      const perTab = new Map(); // tab -> [{bytes, failed}]
      for (const l of logText.split("\n")) {
        if (!l.includes("[transcript]")) continue;
        const tab = /tab (\S+)/.exec(l)?.[1];
        if (!tab) continue;
        const cycles = perTab.get(tab) ?? [];
        if (l.includes("read-budget channel=")) {
          cycles.push({ bytes: 0, failed: false });
        } else if (l.includes("transcript-ready notified") || l.includes("from-file tail OK") || l.includes("from-file FAILED")) {
          if (cycles.length === 0) cycles.push({ bytes: 0, failed: false });
          const cycle = cycles[cycles.length - 1];
          if (l.includes("FAILED")) {
            cycle.failed = true;
          } else {
            const bytes = Number(/bytes=(\d+)/.exec(l)?.[1] ?? 0);
            cycle.bytes = Math.max(cycle.bytes, Number.isFinite(bytes) ? bytes : 0);
          }
        }
        perTab.set(tab, cycles);
      }
      // 空白会话那次 FAILED 是设计内的回退（文件还没落盘），不是重复读：只有**真的传了
      // 字节**的周期才算一次读，>1 就是白读。
      const offenders = [...perTab].filter(([, v]) => v.filter((c) => c.bytes > 0).length > 1);
      console.log("\n=== 每个标签读了几次历史（同一标签 >1 次**有字节的**读就是白读）:");
      for (const [tab, v] of perTab) {
        const shown = v.map((c, i) => `#${i + 1}${c.bytes > 0 ? ` ${c.bytes}B` : ""}${c.failed ? " FAILED" : ""}`).join(" / ");
        const total = v.reduce((sum, c) => sum + c.bytes, 0);
        console.log(`   ${tab}: ${shown}  → 合计 ${total}B`);
      }
      console.log(offenders.length === 0 ? "   → 没有白读 ✓" : `   → 白读: ${offenders.map(([t]) => t).join(", ")}`);
    } catch (e) {
      console.log("\n=== 读日志失败:", String(e).slice(0, 80));
    }
  }
  console.log(`\n=== click latency (median of ${RUNS}) — fb = click→first on-screen reaction, exp = click→expected change, gap = longest frame gap, lt = longtask sum ===`);
  const labels = [...new Set(all.map((r) => r.label))];
  const pad = (s, n) => String(s).padEnd(n);
  console.log(pad("interaction", 24) + pad("fb", 8) + pad("exp", 8) + pad("gap", 8) + pad("lt sum", 10) + pad("lt worst", 10) + "handler");
  for (const label of labels) {
    const rs = all.filter((r) => r.label === label);
    const row = [median(rs.map((r) => r.feedbackMs)), median(rs.map((r) => r.expectMs)), median(rs.map((r) => r.maxGapMs)), median(rs.map((r) => r.longTaskMs)), median(rs.map((r) => r.worstLongTaskMs)), median(rs.map((r) => r.clickHandlerMs))];
    console.log(pad(label, 24) + row.map((v, i) => pad(v === null ? "-" : `${v}ms`, [8, 8, 8, 10, 10, 8][i])).join(""));
  }
} finally {
  if (LINGER_MS > 0) { console.log(`lingering ${LINGER_MS}ms so the app can flush its own numbers…`); await sleep(LINGER_MS); }
  await sleep(300);
  electron.kill();
  setTimeout(() => process.exit(0), 500);
}
