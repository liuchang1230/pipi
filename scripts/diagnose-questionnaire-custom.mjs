/**
 * 「Type something.」哨兵行**单独使用**的端到端探针（用户 2026-11-13：单选问卷里
 * 只点哨兵行、输入自定义文本提交，疑似没生效）。判据读会话文件里的工具结果信封，
 * 必须包含用户输入的自定义文本。
 * 用法：node scripts/diagnose-questionnaire-custom.mjs
 */
/**
 * 「选项 + 附加补充」端到端探针（用户 2026-11-12：问卷单选想选某个选项、又想
 * 附一段补充说明）。
 *
 * 走**真实模型**（本地 SDK tab）：让它调 ask_user_question 问一个单选题，然后：
 *   1. 完整问卷 UI（.qq-dialog）出现；
 *   2. 点一个选项 → 出现「附加补充」输入框 → 填入备注；
 *   3. 提交 → walker 的两个对话框（select 收到哨兵行 → Type your answer 输入框
 *      收到「选项 — 补充」）被自动回答；
 *   4. 判据 = 模型收到的答案信封（转录里那一行 "User has answered your questions:"）
 *      同时含有选项标签与补充文本；且工具结果没有 "User declined"。
 *
 * 用法：node scripts/diagnose-questionnaire-note.mjs
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9401;
const PROFILE = ".smoke-profile-qqcustom";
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
  console.log(problems.length ? `FAIL: ${problems.join("; ")}` : "PASS: 哨兵行自定义文本进了答案信封");
  process.exit(code ?? 0);
};
const waitFor = async (expr, ms = 60000) => {
  for (let t = 0; t < ms; t += 300) {
    if (await ev(expr)) return true;
    await sleep(300);
  }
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
  // 点「Type something.」哨兵行 → 输入自定义答案
  await ev(`document.querySelector('.qq-dialog .qq-option-custom').click()`);
  await sleep(200);
  const inputShown = await ev(`!!document.querySelector('.qq-dialog .qq-custom-input')`);
  if (!inputShown) problems.push("点哨兵行后没有出现自定义输入框");
  await ev(`(() => { const i = document.querySelector('.qq-dialog .qq-custom-input'); i.focus(); const s = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; s.call(i, '全部走本地内网，不要云'); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(150);
  await ev(`[...document.querySelectorAll('.qq-footer-nav .btn')].find(b => b.textContent.includes('下一步'))?.click()`);
  await sleep(150);
  const summary = await ev(`document.querySelector('.qq-summary-a')?.textContent ?? ""`);
  console.log("提交页摘要:", summary);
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
