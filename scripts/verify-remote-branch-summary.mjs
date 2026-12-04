/**
 * /diagnose 收尾的真机验收（2026-12-03 分支「摘要」）：
 * 把**新桥**（本仓库 src/main/extensions/pipi-tree-nav.ts）铺到 49，然后在 49 上
 * 用 node 直接驱动它的 handler（pi 扩展运行时的最小形状：pi.registerCommand 与
 * ctx.ui.setStatus/notify、ctx.navigateTree 打桩）——测的就是「部署的这份代码」：
 *   ① 失败回执：navigateTree throw → notify + setStatus("pipi-control",
 *     "tree-nav-failed:<id>") 两连写（修前只有 notify，树窗口干等超时）；
 *   ② 解析：--request 前置 + percent-encoding 的提示词原样 decode（含空格/中文）；
 *   ③ 取消回执回归：navigateTree 返回 {cancelled:true} → tree-nav-cancelled:<id>。
 *
 * 结构：桥与驱动脚本都 base64 过境落盘再执行（无嵌套引号；与生产
 * buildSshContentCommand 同款管道写法）。驱动用 pi 自带的 jiti 加载 TS
 * （pi 的安装位置由 readlink 解析，nvm 全局包）。
 *
 * 凭据：只从本机真实 profile 的 remote-history.json 读，不打印。
 * 用法：node scripts/verify-remote-branch-summary.mjs
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { Client } = require("ssh2");

const REAL_PROFILE = join(process.env.APPDATA ?? "", "pipi");
const history = JSON.parse(readFileSync(join(REAL_PROFILE, "remote-history.json"), "utf8"));
const profile = history.find((e) => e.host && e.user && e.password);
if (!profile) {
  console.log("FAIL: no usable remote profile");
  process.exit(1);
}

const bridgeSource = readFileSync(join(process.cwd(), "src/main/extensions/pipi-tree-nav.ts"), "utf8");
const bridgeB64 = Buffer.from(bridgeSource, "utf8").toString("base64");

/** app 侧真实组装（同一份 shared 代码，jiti 本地加载）：线协议的一致性由它保证。 */
const { createJiti } = require("jiti");
const jitiLocal = createJiti(import.meta.url);
const { treeNavPromptMessage } = jitiLocal("./../src/shared/extension-ui.ts");
const assembled = treeNavPromptMessage("entry-1", { summarize: true, instructions: "重点看报错 与超时", requestId: "tree-nav-9" });

// 在 49 上跑的驱动脚本（纯 JS，node - <file>）。
const driverJs = `
const fs = require("fs");
const { pathToFileURL } = require("url");
(async () => {
  const bridgePath = process.argv[2];
  // pi 的安装位置（nvm 全局包）由命令解析；jiti 在它的 node_modules 里。
  const piReal = fs.realpathSync(require("child_process").execSync("command -v pi").toString().trim());
  const m = piReal.match(/^(.*)\\/dist\\//);
  if (!m) { console.log("FAIL-PI-PATH:", piReal); process.exit(2); }
  const piRoot = m[1];
  const jitiPath = piRoot + "/node_modules/jiti/lib/jiti.cjs";
  if (!fs.existsSync(jitiPath)) { console.log("FAIL-JITI:", jitiPath); process.exit(3); }
  const { createJiti } = require(jitiPath);
  const jiti = createJiti(pathToFileURL(bridgePath).href);
  const mod = jiti(bridgePath);
  const factory = mod.default ?? mod;
  if (typeof factory !== "function") { console.log("NO-FACTORY"); process.exit(4); }
  const handlers = {};
  factory({ registerCommand: (name, def) => { handlers[name] = def.handler; } });
  const handler = handlers["pipi-tree-nav"];
  if (typeof handler !== "function") { console.log("NO-HANDLER"); process.exit(5); }
  const calls = [];
  const navArgs = [];
  const makeCtx = (navImpl) => ({
    ui: {
      notify: (t, s) => calls.push(["notify", t, s]),
      setStatus: (k, v) => calls.push(["setStatus", k, v]),
    },
    navigateTree: (...a) => { navArgs.push(a); return navImpl(...a); },
  });
  // ① app 实际组装串 → 部署桥（线协议一致性；串经 TREE_MSG 环境变量过境，避开两层 shell 的引号问题） + 失败回执
  calls.length = 0; navArgs.length = 0;
  const assembledMsg = process.env.TREE_MSG ?? process.argv[3];
  try {
    await handler(assembledMsg, makeCtx(async () => { throw new Error("No model available for summarization"); }));
  } catch (e) { console.log("UNCAUGHT:", e.message.slice(0, 80)); }
  console.log("A-ASSEMBLED:", JSON.stringify(assembledMsg));
  console.log("A-FAIL-PATH:", JSON.stringify(calls));
  console.log("A-NAV-ARGS:", JSON.stringify(navArgs));
  // ③ 取消回执回归
  calls.length = 0;
  await handler("entry-2 --request tree-nav-7", makeCtx(async () => ({ cancelled: true })));
  console.log("B-CANCEL-PATH:", JSON.stringify(calls));
  // ④ 成功 + 无回执（无 --request）
  calls.length = 0;
  await handler("entry-3", makeCtx(async () => ({ cancelled: false })));
  console.log("C-OK-PATH:", JSON.stringify(calls));
  process.exit(0);
})().catch((e) => { console.log("FAIL:", e.message); process.exit(1); });
`;
const driverB64 = Buffer.from(driverJs, "utf8").toString("base64");

const conn = new Client();

const driver = `
set -e
printf %s '$BRIDGE_B64' | base64 -d > "$HOME/.pi/agent/extensions/pipi-tree-nav.ts"
D=$(mktemp -d)/driver.cjs
printf %s '$DRIVER_B64' | base64 -d > "$D"
MSG=$(mktemp)
printf %s '$ASSEMBLED_B64' | base64 -d > "$MSG"
TREE_MSG="$(cat "$MSG")" bash -ic "node \"$D\" \"$HOME/.pi/agent/extensions/pipi-tree-nav.ts\""
rm -f "$MSG"
`.replace("$BRIDGE_B64", bridgeB64).replace("$DRIVER_B64", driverB64).replace("$ASSEMBLED_B64", Buffer.from(assembled, "utf8").toString("base64"));

/** 交互式 shell 里跑（nvm 的 node 只在 .bashrc PATH 上 —— AGENTS.md 的老坑）。 */
function runRemote(script, timeoutMs = 90000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    conn.exec(script, { pty: true }, (err, stream) => {
      if (err) return reject(err);
      const timer = setTimeout(() => { stream.close(); reject(new Error("timeout")); }, timeoutMs);
      stream.on("data", (d) => chunks.push(d));
      stream.stderr.on("data", (d) => chunks.push(d));
      stream.on("close", () => { clearTimeout(timer); resolve(Buffer.concat(chunks).toString("utf8")); });
    });
  });
}

conn.on("ready", () => {
  (async () => {
    console.log(`target: ${profile.user}@${profile.host} (credentials kept local)`);
    const out = await runRemote(driver);
    console.log(out);
    conn.end();
  })().catch((e) => { console.log("FAIL:", e.message); conn.end(); });
});
conn.on("error", (e) => { console.log("FAIL:", e.message); process.exit(1); });
conn.connect({
  host: profile.host,
  port: profile.port ?? 22,
  username: profile.user,
  password: profile.password,
  readyTimeout: 20000,
});
