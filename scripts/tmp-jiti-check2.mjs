import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Client } = require("ssh2");
const profile = JSON.parse(readFileSync(join(process.env.APPDATA, "pipi", "remote-history.json"), "utf8")).find(e => e.host && e.user && e.password);
const script = `bash -ic 'PI=$(readlink -f $(command -v pi)); ROOT=\${PI%/dist/*}; echo ROOT=$ROOT; ls "$ROOT/node_modules/jiti/lib/jiti.cjs" 2>&1; ls "$ROOT/dist" 2>/dev/null | head -6'`;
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
