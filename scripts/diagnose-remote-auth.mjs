// 诊断工具：对一台远程机复现 app 的三条认证通道（修复后形状）。
// 用法: node scripts/diagnose-remote-auth.mjs <host> <user> [port]
// 密码从 app 的 remote-history.json 读；输出只有 pass/fail 与错误类别，绝不打印凭据。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import SftpClient from "ssh2-sftp-client";

const [host, user, portArg] = process.argv.slice(2);
if (!host || !user) {
  console.error("用法: node scripts/diagnose-remote-auth.mjs <host> <user> [port]");
  process.exit(1);
}
const port = Number(portArg ?? 22);
const history = JSON.parse(readFileSync(join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "pipi", "remote-history.json"), "utf8"));
const entry = history.find((h) => h.host === host && h.user === user && (h.port ?? 22) === port);
const password = entry?.password ?? "";
console.log(`${user}@${host}:${port} password=${password ? "<REDACTED>" : "(未保存)"}`);

// 修复后的 remoteAuthOptions 形状：agent 只在 SSH_AUTH_SOCK 存在时挂；密钥逐把。
const keys = [];
for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"]) {
  try { keys.push(readFileSync(join(homedir(), ".ssh", name))); } catch {}
}
const attempts = [];
if (process.env.SSH_AUTH_SOCK) attempts.push({ agent: process.env.SSH_AUTH_SOCK });
for (const k of keys) attempts.push({ privateKey: k });
if (password) attempts.unshift({ password });

for (const [i, attempt] of attempts.entries()) {
  const kind = attempt.password ? "password" : attempt.agent ? "agent" : `key#${i}`;
  const sftp = new SftpClient();
  try {
    await sftp.connect({ host, port, username: user, readyTimeout: 15_000, ...attempt });
    const list = await sftp.list(".");
    console.log(`[${kind}] PASS (${list.length} entries)`);
  } catch (e) {
    console.log(`[${kind}] FAIL ${(e?.message ?? String(e)).slice(0, 120)}`);
  } finally {
    try { await sftp.end(); } catch {}
  }
}
if (!attempts.length) console.log("（无任何凭据候选：无保存密码且 ~/.ssh 无默认密钥）");
