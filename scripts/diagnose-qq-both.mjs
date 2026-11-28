/**
 * 「选项 + 哨兵行自由文本同时生效」探针（2026-11-13 远端反馈）。
 * 路径：问卷 UI 点「Type something.」→ 输入文本 → **再点回一个选项** → 提交。
 * 期望（本次修复后的语义）：customText 非空时无论走哪条行，都按 custom 提交；
 * 判据读会话文件信封，必须含自定义文本。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9403;
const PROFILE = ".smoke-profile-qqboth";
const REAL = join(process.env.APPDATA ?? "", "pipi");
rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json"]) {
  if (existsSync(join(REAL, f))) cpSync(join(REAL, f), join(PROFILE, f));
}
const app = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], { stdio: "ignore" });
let ws;
let id = 0;
const pend = new Map();
const send = (m, p = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (x) => {
  const r = (await send("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true, userGesture: true })).result;
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.slice(0, 300) ?? "eval");
  return r?.result?.value;
};
const problems = [];
const finish = (code) => {
  try { app.kill(); } catch {}
  if (code === undefined && problems.length) code = 1;
  console.log(problems.length ? `FAIL: ${problems.join("; ")}` : "PASS: 自由文本与选择共存，信封完整");
  process.exit(code ?? 0);
};
const waitFor = async (expr, ms = 60000) => {
  for (let t = 0; t < ms; t += 300) { if (await ev(expr)) return true; await sleep(300); }
  return false;
};

try {
  let url;
  for (let i = 0; i < 80 && !url; i++) { try { url = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === "page" && t.url.includes("index.html"))?.webSocketDebuggerUrl; } catch {} if (!url) await sleep(250); }
  ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  for (let i = 0; i < 80; i++) { if (await ev(`!!document.querySelector('.project-row')`)) break; await sleep(100); }
  await sleep(1500);
  const tabId = await ev(`window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())} })`);
  console.log("tab:", tabId);
  await sleep(4000);
  await ev(`window.api.tab.rpcSend(${JSON.stringify(tabId)}, { type: "prompt", message: "请调用 ask_user_question 工具问我一个问题：部署方式选哪个？header 用「部署」，选项两个：云服务器、本地内网。只问这一个单选题，不要做任何其他事。" })`);
  const qShown = await waitFor(`!!document.querySelector('.qq-dialog')`, 90000);
  if (!qShown) { problems.push("完整问卷 UI 没有出现"); finish(); }
  // 场景：先点哨兵行输入文本，再点回选项（远端用户的顺序）
  await ev(`document.querySelector('.qq-dialog .qq-option-custom').click()`);
  await sleep(200);
  await ev(`(() => { const i = document.querySelector('.qq-dialog .qq-custom-input'); i.focus(); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '全部走本地内网，不要云'); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(150);
  await ev(`[...document.querySelectorAll('.qq-dialog .qq-option')].find(o => o.textContent.includes('本地内网'))?.click()`);
  await sleep(200);
  console.log("选回选项后 custom 高亮:", await ev(`document.querySelector('.qq-dialog .qq-option-custom')?.className`), "备注框存在:", await ev(`!!document.querySelector('.qq-dialog .qq-option-note')`));
  await ev(`[...document.querySelectorAll('.qq-footer-nav .btn')].find(b => b.textContent.includes('下一步'))?.click()`);
  await sleep(150);
  console.log("提交页摘要:", await ev(`document.querySelector('.qq-summary-a')?.textContent ?? ""`));
  await ev(`[...document.querySelectorAll('.qq-footer-nav .btn')].find(b => b.textContent.trim() === '提交')?.click()`);
  await waitFor(`(() => { const st = (document.querySelector('.terminal-pane.active .chat-turn-status')?.textContent ?? '').trim(); const ta = document.querySelector('.terminal-pane.active .chat-textarea'); return !st && ta && !ta.disabled; })()`, 120000);
  await sleep(2500);
  const tab = (await ev(`window.api.tab.list()`)).find((t) => t.id === tabId);
  const { readFileSync } = await import("node:fs");
  let envelope = "";
  for (let i = 0; i < 10; i++) {
    const entries = readFileSync(tab.sessionPath, "utf8").split(String.fromCharCode(10)).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
    const tr = entries.find((e2) => e2?.type === "message" && e2?.message?.role === "toolResult" && JSON.stringify(e2).includes("User has answered"))
      ?? entries.find((e2) => e2?.type === "message" && e2?.message?.role === "toolResult" && JSON.stringify(e2).includes("ask_user_question"));
    envelope = tr ? JSON.stringify(tr.message.content) : "";
    if (envelope.includes("User has answered")) break;
    await sleep(1000);
  }
  console.log("会话文件里的工具结果:", JSON.stringify(envelope.slice(0, 500)));
  if (!envelope.includes("User has answered")) problems.push("会话文件里没有答案信封");
  if (!envelope.includes("全部走本地内网，不要云")) problems.push("信封里没有自定义文本");
  await ev(`(async()=>{ for (const t of await window.api.tab.list()) { try { await window.api.tab.close(t.id); } catch {} } })()`);
  finish();
} catch (e) { problems.push(String(e?.message ?? e)); finish(); }
