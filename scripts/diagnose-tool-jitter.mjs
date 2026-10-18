/**
 * 工具/思考阶段「整页抖动」确定性探针。
 *
 * 症状（用户）：agent 思考 → 输出一堆文字 → 调用工具；工具执行期间，上方那些
 * 文字乃至整个会话页面上下抖动。
 *
 * 为什么不再依赖真实模型：默认模型（crscu/glm-5.3-flash）思考阶段 20 分钟无输出，
 * 回合不结束，探针等不到工具帧（2026-10-14 实测，profile 日志只有 agent_start）。
 * 抖动是**渲染几何**问题，不依赖模型可用性 —— 所以改为**确定性回路**：对真实运行
 * 中的 app 注入生产形状的 store 事件（chatStore.applyEvent 的完整序列），覆盖
 * 思考流 → 长文本流 → toolcall 参数流 → 工具执行 8s（保持 running）→ 工具完成 →
 * agent_settled，每 80ms 采样一次几何。
 *
 * 「整页抖动」的几何含义三种，分开归因：
 *   A) 转录容器本身变高/变矮（.chat-scroll clientHeight 振荡）→ 输入区在下方
 *      伸缩，把整个转录顶上/放下；文本一行没变也全页抖。
 *   B) 内容总高变化而 scrollTop 没跟上（|ΔS−ΔH| > 8px，行数不变）→ 视口补偿
 *      不跟手，文字被顶走/拽回。
 *   C) 无内容增长时某条已渲染消息的 top 变了（布局回流）。
 *
 * 用法：node scripts/diagnose-tool-jitter.mjs
 */
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const PORT = 9383;
const PROFILE = ".smoke-profile-jitter";
const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
/** --batch：模拟远程链路的事件批次到达（每 350ms 一大段，而非本地逐 token）。 */
const BATCH = process.argv.includes("--batch");

rmSync(PROFILE, { recursive: true, force: true });
mkdirSync(PROFILE, { recursive: true });
for (const f of ["models.json", "projects.json", "settings.json"]) {
  const src = join(REAL_PROFILE, f);
  if (existsSync(src)) cpSync(src, join(PROFILE, f));
}

const electron = spawn("node_modules/electron/dist/electron.exe", [".", `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`], {
  cwd: process.cwd(),
  stdio: ["ignore", "pipe", "pipe"],
});
electron.stderr.on("data", () => {});
electron.stdout.on("data", () => {});

let msgId = 0;
const pending = new Map();
function send(ws, method, params = {}) {
  return new Promise((resolve) => {
    const id = ++msgId;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.onopen = () => resolve(ws);
    ws.onerror = reject;
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
    };
  });
}
async function evaluate(ws, expression, awaitPromise = false) {
  const r = await send(ws, "Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
  if (r.result?.exceptionDetails) return { __error: r.result.exceptionDetails.exception?.description ?? "eval error" };
  return r.result?.result?.value;
}
async function getWsUrl() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const page = (await res.json()).find((t) => t.type === "page" && t.url.includes("index.html"));
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(500);
  }
  return null;
}

const SAMPLER = `
window.__jit = { samples: [], t0: 0, timer: null, longTasks: [], worst: 0 };
new PerformanceObserver((l) => {
  for (const e of l.getEntries()) {
    window.__jit.longTasks.push({ t: Math.round(e.startTime), ms: Math.round(e.duration) });
    window.__jit.worst = Math.max(window.__jit.worst, Math.round(e.duration));
  }
}).observe({ entryTypes: ["longtask"] });
window.__jitStart = () => {
  window.__jit.t0 = performance.now();
  window.__jit.timer = setInterval(() => {
    const el = document.querySelector(".terminal-pane.active .chat-scroll") ?? document.querySelector(".chat-scroll");
    if (!el) return;
    const msgs = [...document.querySelectorAll(".chat-msg")];
    const tools = [...document.querySelectorAll(".chat-tool")];
    const input = document.querySelector(".chat-input-wrap");
    const bar = document.querySelector(".chat-turn-status");
    const boxes = msgs.slice(-8).map((m, i) => ({
      id: Math.max(0, msgs.length - 8) + i,
      top: Math.round(m.getBoundingClientRect().top),
      cls: m.className.replace("chat-msg", "").trim().slice(0, 12) || "assistant",
    }));
    window.__jit.samples.push({
      t: Math.round(performance.now() - window.__jit.t0),
      st: Math.round(el.scrollTop),
      sh: Math.round(el.scrollHeight),
      ch: el.clientHeight,
      n: msgs.length,
      tools: tools.length,
      running: document.querySelectorAll(".chat-tool-dot.running").length,
      inputH: input ? Math.round(input.getBoundingClientRect().height) : -1,
      barH: bar ? Math.round(bar.getBoundingClientRect().height) : 0,
      barText: bar ? bar.textContent.trim().slice(0, 20) : "",
      boxes,
    });
  }, 30);
};
window.__jitRead = () => { clearInterval(window.__jit.timer); return { samples: window.__jit.samples, longTasks: window.__jit.longTasks.length, worstLongTask: window.__jit.worst }; };
"ok";
`;

/** 事件序列（生产形状，见 chatStore.applyEvent）。--batch 模拟远程批次：事件 350ms 一大段到达。 */
function buildScript() {
  const thinkText = Array.from({ length: 120 }, (_, i) => `思考第 ${i} 步：先看目录结构，再看入口文件，然后检查配置。这里写长一点让 thinking 块跨多次 400ms 节流重渲染。`).join(String.fromCharCode(10));
  const bigText = [
    "## 分析结果",
    "",
    "这是一个前端项目，包含以下部分：",
    "",
    "1. **主进程**（`src/main`）——Electron 主进程，负责窗口、IPC 与文件系统。",
    "2. **渲染层**（`src/renderer`）——React 界面，包括聊天、侧栏、查看器。",
    "3. **共享层**（`src/shared`）——两端共用的类型与纯函数。",
    "",
    "下面我来执行一个命令验证环境。",
    "",
    "```bash",
    "echo probe-ok",
    "```",
    "",
    "上面的命令只是回显一个字符串，用于验证 bash 工具通路正常。",
  ].join("\n");
  const argsJson = JSON.stringify({ command: "echo probe-ok", cwd: process.cwd(), timeout: 120000 }, null, 2);
  const esc = (s) => JSON.stringify(s);
  // 生产事件序列；工具执行期间持续 ~8s 的 tool_execution_update（结果逐步增长）
  return `
    (async () => {
      const BATCH = ${BATCH};
      const st = () => window.useChatStore.getState();
      const app = (e) => st().applyEvent(window.tabIdRef, e);
      // 先灌历史（让转录溢出、贴底 —— 用户的真实场景是长对话，不是一屏内）
      const hist = [];
      for (let i = 0; i < 40; i++) {
        hist.push({ role: "user", id: "u" + i, content: [{ type: "text", text: "历史提问第 " + i + "：请继续分析这个项目的结构（第 " + i + " 轮，占位内容让转录溢出屏幕，每条几行高）。" }] });
        hist.push({ role: "assistant", id: "a" + i, content: [{ type: "text", text: "回答第 " + i + "：这里是上一轮的分析结论，包含几行正文与一个小列表。\\n\\n- 要点一：模块划分清晰\\n- 要点二：依赖关系简单\\n- 要点三：仍有改进空间\\n\\n以上是第 " + i + " 轮的总结，占位内容继续。" }] });
      }
      st().initMessages(window.tabIdRef, hist, { total: hist.length });
      await new Promise((r) => setTimeout(r, 800));
      // turn 开启
      app({ type: "agent_start" });
      // assistant 气泡落位（生产里 pi 先发 message_start，delta 才有归属）
      app({ type: "message_start", message: { role: "assistant", id: "probe-live-1", content: [] } });
      // 思考流（~1.2s）
      app({ type: "message_update", assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
      for (const chunk of ${esc(thinkText)}.match(/.{1,24}/gs) ?? []) {
        app({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: chunk } });
        await new Promise((r) => setTimeout(r, BATCH ? 120 : 40));
      }
      app({ type: "message_update", assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: ${esc(thinkText)} } });
      // 长文本流（~2.5s，多段 + 多代码块，撑出真实 Markdown 形态）
      app({ type: "message_update", assistantMessageEvent: { type: "text_start", contentIndex: 1 } });
      for (const chunk of ${esc(bigText)}.repeat(6).match(BATCH ? /[\s\S]{1,600}/g : /.{1,60}/gs) ?? []) {
        app({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: chunk } });
        await new Promise((r) => setTimeout(r, BATCH ? 120 : 35));
      }
      app({ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 1, content: ${esc(bigText)}.repeat(6) } });
      // toolcall 参数流
      app({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, id: "tc-probe-1", name: "bash" } });
      const args = ${esc(argsJson)};
      for (const chunk of args.match(/.{1,40}/gs) ?? []) {
        app({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 2, delta: chunk } });
        await new Promise((r) => setTimeout(r, 30));
      }
      const argsObj = JSON.parse(args);
      app({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: { id: "tc-probe-1", name: "bash", arguments: argsObj } } });
      // 工具执行 8s（持续 partial 结果增长 —— 这是用户看见「抖」的时段）
      app({ type: "tool_execution_start", toolCallId: "tc-probe-1", toolName: "bash", args: argsObj });
      const phase1 = "probe-ok\\n";
      const phase2 = phase1 + "（探针输出第二段：这一行在工具执行中段到达）\\n";
      const phase3 = phase2 + "（探针输出第三段：结尾）\\n";
      app({ type: "tool_execution_update", toolCallId: "tc-probe-1", partialResult: { content: [{ type: "text", text: phase1 }] } });
      await new Promise((r) => setTimeout(r, 2500));
      app({ type: "tool_execution_update", toolCallId: "tc-probe-1", partialResult: { content: [{ type: "text", text: phase2 }] } });
      await new Promise((r) => setTimeout(r, 2500));
      app({ type: "tool_execution_update", toolCallId: "tc-probe-1", partialResult: { content: [{ type: "text", text: phase3 }] } });
      await new Promise((r) => setTimeout(r, 3000));
      app({ type: "tool_execution_end", toolCallId: "tc-probe-1", result: { content: [{ type: "text", text: phase3 }], details: {} }, isError: false });
      app({ type: "agent_settled" });
      return "done";
    })()
  `;
}

let verdict = 1;
try {
  const wsUrl = await getWsUrl();
  if (!wsUrl) { console.log("FAIL: no CDP page target"); process.exit(1); }
  const ws = await connect(wsUrl);
  await send(ws, "Runtime.enable");
  await evaluate(ws, SAMPLER);

  const tabId = await evaluate(ws, `window.api.tab.create({ cwd: ${JSON.stringify(process.cwd())} })`, true);
  console.log("chat tab:", tabId);
  await sleep(6000);
  const ok = await evaluate(ws, `!!document.querySelector(".chat-textarea") && !!window.useChatStore`);
  if (!ok) { console.log("FAIL: 聊天视图或 useChatStore 不可达"); process.exit(1); }
  // 把 tabId 交给页面内的脚本（buildScript 引用 tabIdRef）
  await evaluate(ws, `window.tabIdRef = ${JSON.stringify(tabId)}`);

  // 等真实 SDK 后端就绪：它启动完成后会 initMessages（用真实历史）覆盖我们注入的状态，
  // 在启动中灌历史会得到「sh 6569 → 479」这种被冲掉的假信号（2026-10-14 实测）。
  for (let i = 0; i < 60; i++) {
    const ready = await evaluate(ws, `(() => {
      const st = window.useChatStore.getState().states[${JSON.stringify(tabId)}];
      return st?.bootStage === "ready" || (st?.booted === true && !st?.isStreaming);
    })()`);
    if (ready) break;
    await sleep(500);
  }
  await evaluate(ws, `window.__jitStart()`);
  const t0 = Date.now();
  const done = await evaluate(ws, buildScript(), true);
  const dt = Date.now() - t0;
  if (done?.__error) { console.log("SCRIPT ERROR:", done.__error); process.exit(1); }
  const domCheck = await evaluate(ws, `(() => {
    const els = [...document.querySelectorAll(".chat-scroll")];
    const body = document.querySelector(".chat-transcript-body");
    return JSON.stringify({
      scrolls: els.map((el) => ({ sh: el.scrollHeight, ch: el.clientHeight })),
      bodyH: body ? Math.round(body.getBoundingClientRect().height) : null,
      bodyChildren: body ? body.children.length : 0,
      bubbleH: Math.round(document.querySelector(".chat-bubble.assistant")?.getBoundingClientRect().height ?? 0),
      html: document.querySelector(".chat-msg.assistant")?.outerHTML?.length ?? 0,
    });
  })()`);
  console.log("DOM 容器自检:", domCheck);
  const stateCheck = await evaluate(ws, `(() => {
    const st = window.useChatStore.getState().states[${JSON.stringify(tabId)}];
    return JSON.stringify({
      msgs: st?.messages.length ?? -1,
      blocks: st?.messages[0]?.blocks?.map((b) => ({ kind: b.kind, len: b.text?.length ?? b.argsText?.length ?? b.resultText?.length ?? 0 })),
    });
  })()`);
  console.log("store 自检:", stateCheck);
  console.log(`事件序列完成（${dt}ms，返回 ${JSON.stringify(done).slice(0, 40)}）`);
  await sleep(600);

  const read = await evaluate(ws, `window.__jitRead()`);
  const samples = read.samples;
  const finalDom = await evaluate(ws, `(() => {
    const msgs = [...document.querySelectorAll(".chat-msg")];
    return {
      rows: msgs.length,
      tools: document.querySelectorAll(".chat-tool").length,
      running: document.querySelectorAll(".chat-tool-dot.running").length,
      toolName: document.querySelector(".chat-tool-name")?.textContent ?? null,
      lastText: msgs[msgs.length - 1]?.textContent?.slice(0, 40) ?? null,
      thinkingSummary: document.querySelector(".chat-thinking summary")?.textContent?.slice(0, 30) ?? null,
      thinkingTruncated: !!document.querySelector(".chat-expand-output"),
    };
  })()`);
  console.log(`采样 ${samples.length} 帧 · 最终 DOM:`, JSON.stringify(finalDom));
  if ((finalDom.tools ?? 0) === 0) {
    console.log("PROBE INVALID: 工具块没有渲染（事件形状不对）——结果不作数。");
    process.exit(2);
  }
  // 挂载窗口必须真的补到上限（81 条会话 → 尾部 60 条）：停在 10 条意味着
  // 「首屏后的迟到长高把补足读成读者离底」那类回归回来了，而几何判据会照样全绿。
  const windowRows = finalDom.rows ?? 0;
  const windowGrew = windowRows >= 60;
  console.log(`挂载窗口: ${windowRows} 行（需 ≥60，否则补足被误停）`);

  // --- 归因 ---
  const containerResizes = [];   // A
  const scrollDrifts = [];       // B
  const layoutShifts = [];       // C
  let prev = null;
  for (const s of samples) {
    if (prev) {
      if (s.ch !== prev.ch) containerResizes.push({ t: s.t, ch: `${prev.ch}→${s.ch}`, inputH: `${prev.inputH}→${s.inputH}`, barH: `${prev.barH}→${s.barH}`, bar: `${prev.barText}→${s.barText}` });
      const dS = s.st - prev.st, dH = s.sh - prev.sh;
      if (Math.abs(dS - dH) > 8 && s.n === prev.n && s.ch === prev.ch) scrollDrifts.push({ t: s.t, dS, dH, sh: `${prev.sh}→${s.sh}`, st: `${prev.st}→${s.st}` });
      // 重排检测：内容**收缩**（dH < -8）且消息条数不变 = 不是内容被删，是重排版
      // （流式纯文本 → Markdown、thinking 节流重解析、折叠/展开）。流式期间的增长
      // 是正常渲染，不计入。
      if (dH < -8 && s.n === prev.n && s.ch === prev.ch) {
        // 找出哪条消息扛了这次跳变：boxes 按序对应，top 差异最大的那条
        let worst = null;
        for (let i = 0; i < Math.min(prev.boxes.length, s.boxes.length); i++) {
          const a = prev.boxes[i], b = s.boxes[i];
          if (!a || !b || a.id !== b.id) continue;
          const dTop = b.top - a.top;
          if (!worst || Math.abs(dTop) > Math.abs(worst.dTop)) worst = { msg: a.cls, dTop, id: a.id };
        }
        layoutShifts.push({ t: s.t, kind: "block-swap", dH, sh: `${prev.sh}→${s.sh}`, pushed: worst });
      }
      if (s.sh === prev.sh && s.ch === prev.ch) {
        for (let i = 0; i < Math.min(prev.boxes.length, s.boxes.length); i++) {
          if (prev.boxes[i]?.id === s.boxes[i]?.id && Math.abs(s.boxes[i].top - prev.boxes[i].top) > 1) {
            layoutShifts.push({ t: s.t, msg: s.boxes[i].cls, dTop: s.boxes[i].top - prev.boxes[i].top });
            break;
          }
        }
      }
    }
    prev = s;
  }
  // 贴底锯齿：离底距离 > 8px 的帧之后紧跟回到 ≤2px 的帧 = 一次「顶走→拽回」。
  // 用户看到的「文字上下抖」就是它的可见形态。
  const sawtooth = [];
  for (let i = 1; i < samples.length; i++) {
    const dist = (s) => s.sh - s.st - s.ch;
    if (dist(samples[i - 1]) > 8 && dist(samples[i]) <= 2) {
      sawtooth.push({ t: samples[i].t, from: dist(samples[i - 1]), to: dist(samples[i]) });
    }
  }
  // 高度振荡：相邻 ΔH 的符号反复翻转（增长/收缩交替）= 肉眼看到的「上下抖」。
  let flips = 0;
  let prevSign = 0;
  const flipFrames = [];
  for (let i = 1; i < samples.length; i++) {
    const dH = samples[i].sh - samples[i - 1].sh;
    if (dH === 0) continue;
    const sign = dH > 0 ? 1 : -1;
    if (prevSign !== 0 && sign !== prevSign) {
      flips++;
      flipFrames.push({ t: samples[i].t, dH, sh: `${samples[i - 1].sh}→${samples[i].sh}` });
    }
    prevSign = sign;
  }
  console.log(`高度方向翻转（上下抖）: ${flips} 次`);
  for (const f of flipFrames.slice(0, 8)) console.log("  ", JSON.stringify(f));
  const runningFrames = samples.filter((s) => s.running > 0).length;
  // 流式期间离底 >2px 的帧占比：连续跟随应 ≈0；锯齿跟随会出现一串「顶走帧」。
  const runningSamples = samples.filter((s) => s.running > 0);
  const offBottomFrames = runningSamples.filter((s) => s.sh - s.st - s.ch > 2);
  console.log(`流式帧: ${runningSamples.length} · 其中离底>2px: ${offBottomFrames.length} · 最大离底: ${Math.max(0, ...runningSamples.map((s) => s.sh - s.st - s.ch))}px`);
  const shValues = [...new Set(samples.map((s) => s.sh))];
  console.log(`贴底锯齿（顶走→拽回）: ${sawtooth.length} 次`);
  for (const v of sawtooth.slice(0, 10)) console.log("  ", JSON.stringify(v));
  console.log(`首帧: ${JSON.stringify(samples[0])}`);
  console.log(`工具出现帧: ${JSON.stringify(samples.find((s) => s.tools > 0) ?? null)}`);
  console.log(`末帧: ${JSON.stringify(samples[samples.length - 1])}`);
  console.log(`running 帧: ${runningFrames} · scrollHeight 取值数: ${shValues.length} · 容器高度取值: ${[...new Set(samples.map((s) => s.ch))].join(",")} · 状态条高度取值: ${[...new Set(samples.map((s) => s.barH))].join(",")}`);
  for (const [name, list] of [["A 容器伸缩", containerResizes], ["B 滚动漂移", scrollDrifts], ["C 布局回流", layoutShifts]]) {
    console.log(`\n${name}: ${list.length} 帧`);
    for (const v of list.slice(0, 12)) console.log("  ", JSON.stringify(v));
  }
  // 契约（2026-10-14 定，全部来自实测；回归就用这条判据）：
  //  A 转录容器高度在整个回合内**不变**（turn 状态条预留槽位，不再挤压转录）；
  //  B 只有「打开会话那一次跳底」允许漂移，且 ≤2 帧；
  //  C 只有「折叠条出现/消失」允许 ≤2 帧重排（内容增长不算）；
  //  锯齿只有打开那一次；跳底之后（st > 0）离底 ≤2px（跟随是连续的，不是一帧一补）。
  // 只算**回合期间**（打开会话那次跳底之前读者停在顶部，不算抖动）。
  const offBottomMax = Math.max(0, ...samples.filter((s) => s.st > 0).map((s) => s.sh - s.st - s.ch));
  const pass =
    windowGrew &&
    containerResizes.length === 0 &&
    scrollDrifts.length <= 2 &&
    layoutShifts.length <= 2 &&
    sawtooth.length <= 1 &&
    offBottomMax <= 2;
  console.log(`长任务: ${read.longTasks} 次 · 最长 ${read.worstLongTask}ms`);
  console.log(
    `判据: 窗口=${windowRows}行(需≥60) A=${containerResizes.length}(需 0) B=${scrollDrifts.length}(≤2) C=${layoutShifts.length}(≤2) 锯齿=${sawtooth.length}(≤1) 最大离底=${offBottomMax}px(≤2)`,
  );
  verdict = pass ? 0 : 1;
  console.log(pass ? "\nTOOL-JITTER PASS" : "\nTOOL-JITTER FAIL");
  await evaluate(ws, `window.api.tab.close(${JSON.stringify(tabId)})`);
} catch (e) {
  console.log("PROBE ERROR:", e instanceof Error ? e.stack : String(e));
} finally {
  electron.kill();
  setTimeout(() => process.exit(verdict), 500);
}
