/**
 * 「输入框上方一直/长时间显示『正在启动 Pi…』」探针。
 *
 * 打开一条会话后每 100ms 采一次：状态行文字（`.chat-turn-status`）、转录条数、
 * 输入框是否可用。报告：
 *   firstMsgs   点开 → 转录第一次有内容
 *   bootLine    状态行显示「正在启动 Pi / 正在连接」的总时长
 *   overlap     **转录已经有内容、状态行仍说「正在启动 Pi」** 的时长（用户看到的症状）
 *   final       窗口结束时状态行还在说什么（一直不消失 = 卡死）
 *
 * 判红：final 仍是启动文案，或 overlap > OVERLAP_BUDGET_MS。
 *
 * 用法：
 *   node scripts/diagnose-boot-status.mjs                 本地：侧栏第一条会话
 *   node scripts/diagnose-boot-status.mjs --remote[=N]    远端：remote-history.json 第 N 条（默认 0），挑最近的一条会话
 *   --window=ms  采样窗口（默认 本地 15000 / 远端 60000）
 *   --reload     会话就绪后**重载渲染层**再采样（托盘重开窗口 / dev 热重载 / 渲染层崩溃恢复
 *                都是「pi 早已在跑、渲染层从零开始」这一形状）
 *
 * 凭据只从本机真实 profile 读，不打印。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9383;
const PROFILE = ".smoke-profile-boot";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
const remoteArg = process.argv.find((a) => a.startsWith("--remote"));
const REMOTE_INDEX = remoteArg ? Number(remoteArg.split("=")[1] ?? 0) : null;
const WINDOW_MS = Number(process.argv.find((a) => a.startsWith("--window="))?.slice(9) ?? (remoteArg ? 60000 : 15000));
const OVERLAP_BUDGET_MS = 1500;
const BOOT_RE = /正在启动 Pi|正在连接远程 Pi/;

rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json", "openrouter-models-cache.json"]) {
  if (existsSync(join(REAL_PROFILE, f))) cpSync(join(REAL_PROFILE, f), join(PROFILE, f));
}
const app = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], { stdio: "ignore" });
let ws;
let id = 0;
const pend = new Map();
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expression) => {
  const r = (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result;
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.slice(0, 300) ?? "eval");
  return r?.result?.value;
};
const done = (code) => { try { app.kill(); } catch {} process.exit(code); };

const SAMPLER = `(() => {
  window.__boot = { t0: performance.now(), s: [] };
  const tick = () => {
    const pane = document.querySelector('.terminal-pane.active') ?? document;
    const st = pane.querySelector('.chat-turn-status');
    const ta = pane.querySelector('.chat-textarea, textarea');
    window.__boot.s.push([Math.round(performance.now() - window.__boot.t0), (st?.textContent ?? '').trim().slice(0, 40), pane.querySelectorAll('.chat-msg').length, ta ? (ta.placeholder ?? '').slice(0, 20) : null]);
  };
  window.__boot.timer = setInterval(tick, 100);
  return true;
})()`;

try {
  let url;
  for (let i = 0; i < 80 && !url; i++) {
    try { url = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === "page" && t.url.includes("index.html"))?.webSocketDebuggerUrl; } catch {}
    if (!url) await sleep(250);
  }
  ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  for (let i = 0; i < 80; i++) { if (await ev(`!!document.querySelector('.project-row')`)) break; await sleep(100); }
  await sleep(1500);

  if (REMOTE_INDEX === null) {
    await ev(`(async()=>{const w=(m)=>new Promise(r=>setTimeout(r,m));for(let i=0;i<10;i++){const r=[...document.querySelectorAll('.project-row')].find(r=>!r.closest('.group-block')?.querySelector('.session-row[data-session-path]'));if(!r)break;r.click();await w(400);if(document.querySelector('.session-row[data-session-path]'))break;}})()`);
    await sleep(400);
    await ev(SAMPLER);
    await ev(`document.querySelector('.session-row[data-session-path]').click()`);
    console.log("本地：点开侧栏第一条会话");
  } else {
    const history = JSON.parse(readFileSync(join(REAL_PROFILE, "remote-history.json"), "utf8"));
    const p = history[REMOTE_INDEX];
    if (!p) { console.log("no remote profile"); done(2); }
    const remote = { host: p.host, user: p.user, port: p.port, password: p.password, path: p.path, agentDir: p.agentDir };
    console.log(`远端：${p.user}@${p.host}:${p.port ?? 22}`);
    const conn = await ev(`(async()=>{ window.__r = { remote: ${JSON.stringify(remote)} }; window.__r.tab = await window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: window.__r.remote }); return window.__r.tab; })()`);
    await sleep(8000);
    const list = await ev(`(async()=>{ const res = await window.api.session.listRemote(window.__r.tab, ${JSON.stringify(p.path ?? "~")}); const l=(res?.sessions??[]).slice().sort((a,b)=>(b.modified??b.mtime??0)-(a.modified??a.mtime??0)); window.__r.pick=l[0]?.path??null; return { n: l.length, err: res?.error ?? null, mb: Math.round((l[0]?.size??0)/1048576*10)/10 }; })()`);
    console.log("连接标签", conn, "会话列表", JSON.stringify(list));
    if (!list?.n) done(2);
    await ev(SAMPLER);
    await ev(`(async()=>{ window.__r.open = await window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: window.__r.remote, sessionPath: window.__r.pick }); return true; })()`);
  }

  if (process.argv.includes("--reload")) {
    await sleep(remoteArg ? 15000 : 6000);
    const before = await ev(`(clearInterval(window.__boot.timer), (document.querySelector('.terminal-pane.active .chat-turn-status')?.textContent ?? '').trim())`);
    console.log(`重载前状态行：「${before}」`);
    await send("Page.reload", {});
    await sleep(1500);
    for (let i = 0; i < 50; i++) { try { if (await ev(`!!document.querySelector('.project-row')`)) break; } catch {} await sleep(100); }
    await ev(SAMPLER);
    console.log("已重载渲染层，开始采样");
    if (process.argv.includes("--poke")) {
      await sleep(3000);
      const r = await ev(`(async()=>{ const l = await window.api.tab.list(); const a = l.find(t=>t.active) ?? l[0]; const ok = await window.api.tab.rpcSend(a.id, { type: "get_state" }); return JSON.stringify({ tabs: l.map(t=>({id:t.id, active:t.active, kind:t.kind ?? t.type})), sent: ok }); })()`);
      console.log("[poke] 手动 get_state:", r);
    }
  }
  await sleep(WINDOW_MS);
  const s = await ev(`(clearInterval(window.__boot.timer), window.__boot.s)`);
  let firstMsgs = null; let bootMs = 0; let overlapMs = 0;
  let prevText = null;
  const transitions = [];
  for (const [t, text, n] of s) {
    if (firstMsgs === null && n > 0) firstMsgs = t;
    if (BOOT_RE.test(text)) { bootMs += 100; if (n > 0) overlapMs += 100; }
    if (text !== prevText) { transitions.push(`${t}ms「${text || "∅"}」msgs=${n}`); prevText = text; }
  }
  const final = s[s.length - 1];
  console.log("状态行变化：\n  " + transitions.slice(0, 30).join("\n  "));
  console.log(`firstMsgs=${firstMsgs}ms bootLine=${bootMs}ms overlap=${overlapMs}ms final=「${final?.[1]}」msgs=${final?.[2]}`);
  const red = BOOT_RE.test(final?.[1] ?? "") || overlapMs > OVERLAP_BUDGET_MS;
  console.log(red ? "RED: 转录已上屏后仍长时间/一直显示启动文案" : "GREEN");
  if (REMOTE_INDEX !== null) await ev(`(async()=>{ for (const t of await window.api.tab.list()) { try { await window.api.tab.close(t.id); } catch {} } })()`);
  done(red ? 1 : 0);
} catch (e) {
  console.log("ERR", e?.message ?? e);
  done(2);
}
