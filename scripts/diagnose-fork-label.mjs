/**
 * 会话树「打标签」与「从这里分支」的端到端探针（用户 2026-11-11：
 * 「分支按钮中的历史对话标签怎么打，fork 功能也不太好用，fork 之后不知道哪个是新的，哪个是旧的」）。
 *
 * 种子一条 3 轮的小会话（临时目录，不碰真实会话），起 out/ 构建的应用（独立 profile），然后：
 *   1. 打开会话树 → 选第 2 条用户消息 → 「打标签」→ 输入 → 回车；
 *      判据：≤ 6s 内树里那一行出现 `[标签]`，会话文件里多一条 `type:"label"`。
 *   2. 选同一条 → 「从这里分支」；
 *      判据：标签页的 sessionPath 换成新文件（侧栏「当前打开」高亮跟过去）；新文件头带 `parentSession` = 原文件；
 *            新文件有 `session_info`，名字含「· 分支」；输入框里是那条消息原文（没有自动重发）；
 *            原文件一个字节都没变（除了第 1 步追加的 label 条目）。
 *
 * 本地 SDK 后端，不调模型。用法：node scripts/diagnose-fork-label.mjs [--keep]
 *
 * --remote[=N]：远端（remote-history.json 第 N 条）。远端没法种子文件，所以**新建**一条会话、
 *   发两句极小 prompt（两次真实模型调用），再对第 2 句打标签、分支；结束时删除探针自己建的
 *   两个会话文件（原会话 + 分支）。凭据只从本机 profile 读，不打印。
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const PORT = 9387;
const remoteArg = process.argv.find((a) => a.startsWith("--remote"));
let REMOTE = null;
if (remoteArg) {
  const hist = JSON.parse(readFileSync(join(process.env.APPDATA ?? "", "pipi", "remote-history.json"), "utf8"));
  const p = hist[Number(remoteArg.split("=")[1] ?? 0)];
  REMOTE = { host: p.host, user: p.user, port: p.port, password: p.password, path: p.path, agentDir: p.agentDir };
}
let remoteOriginal = null;
const KEEP = process.argv.includes("--keep");
const PROFILE = ".smoke-profile-forklabel";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json"]) {
  if (existsSync(join(REAL_PROFILE, f))) cpSync(join(REAL_PROFILE, f), join(PROFILE, f));
}

const workDir = mkdtempSync(join(tmpdir(), "pipi-forklabel-"));
const sessionsDir = join(workDir, "sessions-test");
mkdirSync(sessionsDir, { recursive: true });
const ts = () => new Date().toISOString();
const lines = [JSON.stringify({ type: "session", version: 3, id: "seed-0", cwd: workDir, timestamp: ts() })];
let parent = null;
const texts = ["第一个问题：怎么读文件？", "第二个问题：怎么写测试？", "第三个问题：怎么发布？"];
texts.forEach((t, i) => {
  const u = `u${i}`;
  lines.push(JSON.stringify({ type: "message", id: u, parentId: parent, timestamp: ts(), message: { role: "user", content: [{ type: "text", text: t }] } }));
  const a = `a${i}`;
  lines.push(JSON.stringify({ type: "message", id: a, parentId: u, timestamp: ts(), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `回答 ${i}` }] } }));
  parent = a;
});
const sessionFile = join(sessionsDir, "2026-11-11T09-00-00-000Z_seed-0.jsonl");
writeFileSync(sessionFile, lines.join("\n") + "\n");

const app = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], { stdio: "ignore" });
let ws;
let id = 0;
const pend = new Map();
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expression) => {
  const r = (await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true })).result;
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.slice(0, 300) ?? "eval");
  return r?.result?.value;
};
const problems = [];
/** fork 产物落在 ~/.pi/agent/sessions/<临时 cwd 编码>/ 下：探针自己生的，探针自己清。 */
let forkDir = null;
const finish = () => {
  try { app.kill(); } catch {}
  if (!KEEP) {
    try { rmSync(workDir, { recursive: true, force: true }); } catch {}
    if (forkDir && /pipi-forklabel-/.test(forkDir)) { try { rmSync(forkDir, { recursive: true, force: true }); } catch {} }
  }
  console.log(problems.length ? `\nFAIL: ${problems.join("; ")}` : "\nPASS: 标签与分支都按预期工作");
  process.exit(problems.length ? 1 : 0);
};
const waitFor = async (expr, ms = 8000) => {
  for (let t = 0; t < ms; t += 200) { if (await ev(expr)) return true; await sleep(200); }
  return false;
};

try {
  let url;
  for (let i = 0; i < 80 && !url; i++) {
    try { url = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).find((t) => t.type === "page" && t.url.includes("index.html"))?.webSocketDebuggerUrl; } catch {}
    if (!url) await sleep(250);
  }
  ws = new WebSocket(url);
  await new Promise((r) => (ws.onopen = r));
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  await sleep(2500);
  let tabId;
  if (REMOTE) {
    await ev(`(async()=>{ window.__r = { remote: ${JSON.stringify(REMOTE)} }; window.__r.conn = await window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: window.__r.remote }); return true; })()`);
    await sleep(6000);
    tabId = await ev(`window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())}, remote: window.__r.remote })`);
    console.log("remote tab:", tabId);
    if (!(await waitFor(`!!document.querySelector('.terminal-pane.active .chat-textarea') && !/正在启动|正在连接/.test(document.querySelector('.terminal-pane.active .chat-turn-status')?.textContent ?? '')`, 60000))) throw new Error("远端会话没有就绪");
    for (let i = 0; i < 2; i++) {
      texts[i] = `${texts[i]} 只回一个字：好。不要用工具。`;
      await ev(`(() => { const ta = document.querySelector('.terminal-pane.active .chat-textarea'); ta.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, ${JSON.stringify(texts[i])}); ta.dispatchEvent(new Event('input', { bubbles: true })); ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
      await sleep(1500);
      if (!(await waitFor(`!/正在|已发送|已受理/.test(document.querySelector('.terminal-pane.active .chat-turn-status')?.textContent ?? '')`, 90000))) throw new Error("远端回合没有结束");
      await sleep(1000);
    }
    remoteOriginal = (await ev(`window.api.tab.list()`)).find((t) => t.id === tabId)?.sessionPath ?? null;
    console.log("远端原会话:", remoteOriginal?.split("/").pop());
  } else {
    tabId = await ev(`window.api.tab.create({ cwd: ${JSON.stringify(workDir)}, sessionPath: ${JSON.stringify(sessionFile)} })`);
    console.log("tab:", tabId);
    if (!(await waitFor(`document.querySelectorAll('.terminal-pane.active .chat-msg').length >= 6 && !/正在启动/.test(document.querySelector('.terminal-pane.active .chat-turn-status')?.textContent ?? '')`, 20000))) throw new Error("会话没有就绪");
  }

  // --- 1. 打标签 -----------------------------------------------------------
  await ev(`[...document.querySelectorAll('.terminal-pane.active button')].find(b => b.title === '会话分支（fork）').click()`);
  if (!(await waitFor(`[...document.querySelectorAll('.tree-row, [class*="tree-row"]')].some(r => r.textContent.includes('第二个问题'))`, 15000))) throw new Error("会话树没有出现目标行");
  await ev(`[...document.querySelectorAll('.tree-row, [class*="tree-row"]')].find(r => r.textContent.includes('第二个问题')).click()`);
  await sleep(300);
  const hasLabelBtn = await ev(`!![...document.querySelectorAll('.tree-dock button')].find(b => b.textContent.trim() === '打标签')`);
  if (!hasLabelBtn) { problems.push("操作栏没有「打标签」"); finish(); }
  await ev(`[...document.querySelectorAll('.tree-dock button')].find(b => b.textContent.trim() === '打标签').click()`);
  await sleep(200);
  await ev(`(() => { const i = document.querySelector('.tree-label-editor input'); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(i, '方案A'); i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
  const shown = await waitFor(`[...document.querySelectorAll('.tree-row, [class*="tree-row"]')].some(r => r.textContent.includes('第二个问题') && r.textContent.includes('[方案A]'))`, 8000);
  const fileHasLabel = REMOTE ? shown : readFileSync(sessionFile, "utf8").split("\n").some((l) => l.includes('"type":"label"') && l.includes("方案A"));
  console.log(`1. 标签：树里显示=${shown} 文件里有 label 条目=${fileHasLabel}`);
  if (!shown) problems.push("标签保存后树里没有显示 [方案A]");
  if (!fileHasLabel) problems.push("会话文件里没有 label 条目");
  const originalAfterLabel = REMOTE ? "" : readFileSync(sessionFile, "utf8");

  // --- 2. 从这里分支 ---------------------------------------------------------
  await ev(`[...document.querySelectorAll('.tree-row, [class*="tree-row"]')].find(r => r.textContent.includes('第二个问题')).click()`);
  await sleep(300);
  await ev(`[...document.querySelectorAll('.tree-dock button')].find(b => b.textContent.includes('从这里分支')).click()`);
  // 装了 pi-rewind 的机器会在 fork 前问「Restore Options」（阻塞式，要人答）：只恢复对话、不动文件。
  if (await waitFor(`[...document.querySelectorAll('.ui-select-item')].some(i => /Conversation only/.test(i.textContent))`, 8000)) {
    await ev(`[...document.querySelectorAll('.ui-select-item')].find(i => /Conversation only/.test(i.textContent)).click()`);
    console.log("   已回答 pi-rewind 的 Restore Options：Conversation only");
  }
  const before = REMOTE ? remoteOriginal : sessionFile;
  const switched = await waitFor(`window.api.tab.list().then(l => { const t = l.find(x => x.id === ${JSON.stringify(tabId)}); return !!t && !!t.sessionPath && t.sessionPath !== ${JSON.stringify(before)}; })`, 20000);
  const tab = (await ev(`window.api.tab.list()`)).find((t) => t.id === tabId);
  if (!switched) {
    const ui = await ev(`JSON.stringify({ toast: document.querySelector('.toast')?.textContent ?? null, dialog: document.querySelector('.ui-dialog, .qq-dialog')?.textContent?.slice(0, 200) ?? null, status: document.querySelector('.terminal-pane.active .chat-turn-status')?.textContent ?? null })`);
    console.log("   分支未发生时的界面：", ui);
  }
  await sleep(1500);
  const input = await ev(`document.querySelector('.terminal-pane.active .chat-textarea')?.value ?? null`);
  const userBubbles = await ev(`[...document.querySelectorAll('.terminal-pane.active .chat-msg.user')].map(e => e.textContent.trim())`);
  console.log(`2. 分支：标签页换到新文件=${switched} (${tab?.sessionPath?.split(/[\\/]/).pop()}) 输入框=「${input}」 用户气泡=${JSON.stringify(userBubbles)}`);
  if (!switched) problems.push("fork 后标签页没有换到新会话文件");
  if (input !== texts[1]) problems.push(`输入框里不是被分支的那条消息原文（是「${input}」）`);
  if (userBubbles.includes(texts[1])) problems.push("被分支的消息被自动重发了（应只放进输入框）");
  // pi 把 fork 出来的文件写进它自己的会话目录（不一定与种子同目录）：以标签页跟过去的路径为准。
  const newFile = switched ? tab.sessionPath : null;
  if (REMOTE) {
    let row = null;
    for (let i = 0; i < 12 && !(row?.name); i++) {
      await sleep(2500);
      const list = await ev(`window.api.session.listRemote(window.__r.conn, ${JSON.stringify(REMOTE.path ?? "~")}).then(r => r.sessions)`);
      row = list.find((x) => x.path === newFile) ?? null;
    }
    console.log(`   远端侧栏行：parentSession=${row?.parentSession ? "有" : "无"} 名字=${row?.name ?? "（无）"}`);
    if (!row) problems.push("远端会话列表里没有分支出来的新会话");
    else {
      if (row.parentSession !== remoteOriginal) problems.push(`远端新会话的 parentSession 不是原会话（${row.parentSession}）`);
      if (!row.name?.includes("· 分支")) problems.push("远端新会话没有自动命名");
    }
    // 清理：探针自己建的两个远端会话。
    await ev(`(async()=>{ for (const t of await window.api.tab.list()) { try { await window.api.tab.close(t.id); } catch {} } return true; })()`);
    await sleep(1500);
    for (const pth of [newFile, remoteOriginal].filter(Boolean)) {
      const r = await ev(`window.api.session.delete(${JSON.stringify(pth)}, { remote: window.__r.remote })`);
      console.log("   清理", pth.split("/").pop(), r?.ok ? "已删" : `失败 ${r?.error}`);
    }
    finish();
  }
  if (newFile) forkDir = newFile.replace(/[\\/][^\\/]+$/, "");
  if (!newFile || !existsSync(newFile)) problems.push("没有拿到新会话文件");
  else {
    await sleep(1000);
    const nl = readFileSync(newFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const head = nl[0];
    const info = nl.filter((e) => e.type === "session_info").pop();
    console.log(`   新文件 parentSession=${head?.parentSession ? "有" : "无"} 名字=${info?.name ?? "（无）"}`);
    if (!head?.parentSession || head.parentSession.replace(/\\/g, "/") !== sessionFile.replace(/\\/g, "/")) problems.push(`新文件头的 parentSession 不是原文件（${head?.parentSession}）`);
    if (!info?.name?.includes("· 分支")) problems.push("新会话没有自动命名（session_info 缺「· 分支」）");
  }
  if (readFileSync(sessionFile, "utf8") !== originalAfterLabel) problems.push("原会话文件在 fork 时被改动了");
  finish();
} catch (e) {
  problems.push(String(e?.message ?? e));
  finish();
}
