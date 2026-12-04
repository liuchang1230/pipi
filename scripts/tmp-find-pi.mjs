import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Client } = require("ssh2");
const profile = JSON.parse(readFileSync(join(process.env.APPDATA, "pipi", "remote-history.json"), "utf8")).find(e => e.host && e.user && e.password);
const script = `bash -ic 'command -v pi; PI_BIN=$(command -v pi); PI_DIR=$(dirname "$(readlink -f "$PI_BIN")"); echo "PI_DIR=$PI_DIR"; ls "$PI_DIR/../node_modules/@earendil-works" 2>/dev/null; npm root -g 2>/dev/null'`;
const conn = new Client();
conn.on("ready", () => {
  conn.exec(script, { pty: true }, (err, stream) => {
    const chunks = [];
    stream.on("data", d => chunks.push(d));
    stream.stderr.on("data", d => chunks.push(d));
    stream.on("close", () => { console.log(Buffer.concat(chunks).toString("utf8")); conn.end(); });
  });
});
conn.on("error", e => { console.log("FAIL:", e.message); process.exit(1); });
conn.connect({ host: profile.host, port: profile.port ?? 22, username: profile.user, password: profile.password, readyTimeout: 20000 });
