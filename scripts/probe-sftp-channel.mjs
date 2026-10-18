/**
 * Channel-floor probe for the session-file read path: how much of a
 * `tree:from-file` tail is (a) connection, (b) one stat round trip,
 * (c) the 1.5MB window transfer, (d) parse.
 *
 * 凭据处理与 diagnose-click-latency 相同：只从本机真实 profile 的 remote-history.json
 * 读，不打印、不写进本文件、不进输出。输出只有毫秒数与字节数。
 *
 * 用法：node scripts/probe-sftp-channel.mjs [--path=<name fragment>]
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
console.log(`target: ${profile.user}@${profile.host}:${profile.port ?? 22} (credentials kept local)`);

const HOME_AGENT = `/home/${profile.user}/.pi/agent`; // realPath "." below corrects this if home differs
const SESSIONS_ROOT = `${HOME_AGENT}/sessions`;

const conn = new Client();
const t = (ms) => `${Math.round(ms)}ms`;

function readRange(sftp, full, start, end) {
  return new Promise((res, rej) => {
    const chunks = [];
    const stream = sftp.createReadStream(full, { start, end, autoClose: true });
    stream.on("data", (c) => chunks.push(c));
    stream.on("end", () => res(Buffer.concat(chunks)));
    stream.on("error", rej);
  });
}
const statP = (sftp, full) => new Promise((res, rej) => sftp.stat(full, (e, st) => (e ? rej(e) : res(st))));
const readdirP = (sftp, dir) => new Promise((res, rej) => sftp.readdir(dir, (e, l) => (e ? rej(e) : res(l))));

function run() {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    conn.on("ready", () => {
      const connectMs = Date.now() - t0;
      conn.sftp(async (err, sftp) => {
        if (err) return reject(err);
        const sftpReadyMs = Date.now() - t0;
        try {
          const home = await new Promise((res, rej) => sftp.realpath(".", (e, p) => (e ? rej(e) : res(p))));
          const root = `${home}/.pi/agent/sessions`;
          console.log(`home=${home} (connect=${t(connectMs)} sftp-ready=${t(sftpReadyMs)})`);
          // newest session dir (the probe tab's cwd is the newest created one)
          const dirs = (await readdirP(sftp, root))
            .filter((f) => f.longname.startsWith("d"))
            .map((f) => ({ name: f.filename, mtime: Number(f.attrs.mtime) }));
          dirs.sort((a, b) => b.mtime - a.mtime);
          const cwdDir = `${root}/${dirs[0].name}`;
          const list0 = Date.now();
          const files = (await readdirP(sftp, cwdDir))
            .filter((f) => f.filename.endsWith(".jsonl"))
            .map((f) => ({ name: f.filename, size: Number(f.attrs.size), mtime: Number(f.attrs.mtime) }));
          console.log(`list session dir (${files.length} files): ${t(Date.now() - list0)}`);
          files.sort((a, b) => b.size - a.size);
          const pickArg = process.argv.find((a) => a.startsWith("--path="))?.slice(7);
          const pick = pickArg ? files.find((f) => f.name.includes(pickArg)) ?? files[0] : files[0];
          const full = `${cwdDir}/${pick.name}`;
          console.log(`file: ${pick.name}  size=${(pick.size / 1048576).toFixed(1)}MB`);

          // stat round trips (what TargetFs.size costs per page)
          for (let i = 0; i < 3; i++) {
            const s0 = Date.now();
            const st = await statP(sftp, full);
            if (i === 0) console.log(`stat#1: ${t(Date.now() - s0)} size=${st.size}`);
            else console.log(`stat#${i + 1}: ${t(Date.now() - s0)}`);
          }
          // ranged reads: 1.5MB tail window (the page engine's maxBytes)
          const WINDOW = 1_500_000;
          for (let i = 0; i < 3; i++) {
            const r0 = Date.now();
            const buf = await readRange(sftp, full, pick.size - WINDOW, pick.size - 1);
            const ms = Date.now() - r0;
            console.log(`readRange 1.5MB#${i + 1}: ${t(ms)}  (${Math.round((WINDOW / 1024 / Math.max(ms, 1)) * 1000)}KB/s)`);
          }
          // small delta-scale read (16KB)
          const d0 = Date.now();
          await readRange(sftp, full, pick.size - 16384, pick.size - 1);
          console.log(`readRange 16KB: ${t(Date.now() - d0)}`);
          // parse floor: JSON.parse every line of the window
          const w0 = Date.now();
          const big = await readRange(sftp, full, pick.size - WINDOW, pick.size - 1);
          const fetchMs = Date.now() - w0;
          const lines = big.toString("utf8").split("\n");
          let entries = 0;
          const p0 = Date.now();
          for (const l of lines) {
            const s = l.trim();
            if (!s) continue;
            try { JSON.parse(s); entries += 1; } catch {}
          }
          console.log(`parse window: ${t(Date.now() - p0)}  entries=${entries} (fetch was ${t(fetchMs)})`);
        } catch (e) {
          reject(e);
        }
        conn.end();
        resolve();
      });
    });
    conn.on("error", reject);
    conn.connect({
      host: profile.host,
      port: profile.port ?? 22,
      username: profile.user,
      password: profile.password,
      readyTimeout: 15000,
    });
  });
}

run().then(() => process.exit(0)).catch((e) => {
  console.log("PROBE ERROR:", e?.message ?? String(e));
  process.exit(1);
});
