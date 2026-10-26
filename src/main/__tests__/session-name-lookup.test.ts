// Server-side session-name lookup — the command's SHAPE and the answer's
// parsing are the interface, so both are pinned here without a server. The
// last group runs the real command through `bash` (skipped when bash is not
// installed) because a shell string that is only ever unit-tested by string
// comparison is exactly how "renamed session loses its title" came back before.
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UNREADABLE_SENTINEL,
  execOnConnection,
  parseSessionNameLookup,
  sessionNameLookupCommand,
  shellQuote,
  type ExecCapableConnection,
  type ExecChannel,
} from "../session-name-lookup";

const info = (name: string) =>
  JSON.stringify({ type: "session_info", id: "aabbccdd", parentId: null, timestamp: "2026-01-02T03:04:05.000Z", name });
const message = (text: string) =>
  JSON.stringify({ type: "message", id: "11112222", parentId: null, message: { role: "user", content: text } });

const bashAvailable = spawnSync("bash", ["-c", "echo ok"], { encoding: "utf8" }).stdout?.trim() === "ok";

describe("shellQuote", () => {
  it("wraps in single quotes and escapes embedded ones", () => {
    expect(shellQuote("/home/u/proj")).toBe("'/home/u/proj'");
    expect(shellQuote("/data/liuchang/CRSCU Intelligence Algorithm Platform")).toBe(
      "'/data/liuchang/CRSCU Intelligence Algorithm Platform'",
    );
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe("sessionNameLookupCommand", () => {
  it("quotes the directory and every file, greps the last session_info, exits 0", () => {
    const command = sessionNameLookupCommand("/d/with space/it's", ["a.jsonl", "b c.jsonl"]);
    expect(command).toContain(`cd -- '/d/with space/it'\\''s' || exit 3`);
    expect(command).toContain(`for f in 'a.jsonl' 'b c.jsonl'; do`);
    expect(command).toContain(`grep -a '"type":"session_info"' -- "$f"`);
    expect(command).toContain("tail -n 1");
    // grep's status decides "no session_info" (1) vs "unreadable" (>1).
    expect(command).toContain("st=$?");
    expect(command).toContain(UNREADABLE_SENTINEL);
    // The command's own status must not depend on the loop's last test.
    expect(command.trimEnd().endsWith("exit 0")).toBe(true);
  });

  it("is a no-op (still successful) for an empty file list", () => {
    expect(sessionNameLookupCommand("/x", [])).toBe("exit 0");
  });
});

describe("parseSessionNameLookup", () => {
  it("maps each file to its last session_info name", () => {
    const stdout = [`a.jsonl\t${info("第一个")}`, `b.jsonl\t${info("第二个")}`].join("\n");
    const names = parseSessionNameLookup(stdout);
    expect(names.get("a.jsonl")).toEqual({ name: "第一个" });
    expect(names.get("b.jsonl")).toEqual({ name: "第二个" });
  });

  it("lets the last line win and keeps an empty name as an explicit clear", () => {
    const stdout = [`a.jsonl\t${info("旧名")}`, `a.jsonl\t${info("   ")}`].join("\n");
    expect(parseSessionNameLookup(stdout).get("a.jsonl")).toEqual({ name: null });
  });

  it("skips torn / non-session_info lines instead of inventing a name", () => {
    const stdout = [
      `torn.jsonl\t{"type":"session_info","name":"半截`,
      `wrong.jsonl\t${JSON.stringify({ type: "message", name: "不是名字" })}`,
      "no-tab-here",
      "",
      `ok.jsonl\t${info("好的")}`,
    ].join("\n");
    const names = parseSessionNameLookup(stdout);
    expect(names.has("torn.jsonl")).toBe(false);
    expect(names.has("wrong.jsonl")).toBe(false);
    expect(names.has("ok.jsonl")).toBe(true);
  });

  it("tolerates CRLF line endings and name whitespace", () => {
    const stdout = `a.jsonl\t${info("  带空格的名字  ")}\r\n`;
    expect(parseSessionNameLookup(stdout).get("a.jsonl")).toEqual({ name: "带空格的名字" });
  });

  it("keeps 'unreadable' apart from 'no session_info'", () => {
    const stdout = `locked.jsonl\t${UNREADABLE_SENTINEL}`;
    expect(parseSessionNameLookup(stdout).get("locked.jsonl")).toEqual({ unreadable: true });
  });
});

/** A fake ssh2 connection: `exec` hands back a channel the test drives. */
function fakeConnection(
  behaviour: (channel: ExecChannel, emit: (event: "data" | "close", value: unknown) => void) => void,
): ExecCapableConnection {
  return {
    exec(_command, callback) {
      const handlers = new Map<string, ((value: never) => void)[]>();
      const channel: ExecChannel = {
        on(event, listener) {
          const list = handlers.get(event) ?? [];
          list.push(listener as (value: never) => void);
          handlers.set(event, list);
          return channel;
        },
        stderr: { on: () => channel },
        destroy: () => undefined,
      };
      const emit = (event: "data" | "close", value: unknown): void => {
        for (const listener of handlers.get(event) ?? []) (listener as (v: unknown) => void)(value);
      };
      callback(null, channel);
      behaviour(channel, emit);
    },
  };
}

describe("execOnConnection", () => {
  it("collects stdout and reports success on exit 0", async () => {
    const connection = fakeConnection((_channel, emit) => {
      emit("data", Buffer.from("hello"));
      emit("data", " world");
      emit("close", 0);
    });
    await expect(execOnConnection(connection, "cmd", 1000)).resolves.toEqual({ ok: true, stdout: "hello world" });
  });

  it("reports a non-zero exit as a failure (the caller then falls back)", async () => {
    const connection = fakeConnection((_channel, emit) => emit("close", 3));
    const result = await execOnConnection(connection, "cmd", 1000);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("3");
  });

  it("turns a refused channel into ok:false, never a throw", async () => {
    const connection: ExecCapableConnection = {
      exec(_command, callback) {
        callback(new Error("exec request failed on channel 0"), undefined as unknown as ExecChannel);
      },
    };
    const result = await execOnConnection(connection, "cmd", 1000);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("channel 0");
  });

  it("turns a synchronous transport throw into ok:false", async () => {
    const connection: ExecCapableConnection = {
      exec() {
        throw new Error("not connected");
      },
    };
    const result = await execOnConnection(connection, "cmd", 1000);
    expect(result).toEqual({ ok: false, stdout: "", error: "not connected" });
  });

  it("gives up on timeout instead of hanging hydration forever", async () => {
    const connection = fakeConnection(() => {
      /* channel opens, then the server says nothing */
    });
    const result = await execOnConnection(connection, "cmd", 20);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("超时");
  });
});

describe.skipIf(!bashAvailable)("sessionNameLookupCommand on real files", () => {
  it("finds a rename entry buried megabytes away from EOF (the reported bug)", () => {
    const dir = mkdtempSync(join(tmpdir(), "pipi-name-lookup-"));
    try {
      const buried = join(dir, "buried.jsonl");
      writeFileSync(
        buried,
        [
          JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-02T03:04:05.000Z", cwd: dir }),
          info("大型机械检测"),
          // The rename is followed by ~2 MB of conversation, i.e. far outside
          // any head/tail window a sidebar hydration would read.
          ...Array.from({ length: 40 }, (_, i) => message(`第 ${i} 条：${"x".repeat(50_000)}`)),
        ].join("\n") + "\n",
      );
      writeFileSync(join(dir, "unnamed.jsonl"), [JSON.stringify({ type: "session", version: 3, id: "s2" }), message("hi")].join("\n") + "\n");
      writeFileSync(join(dir, "twice.jsonl"), [info("旧名"), message("hi"), info("新 名")].join("\n") + "\n");
      // A path grep cannot read (a directory) must arrive as the sentinel, not
      // as "this session has no name".
      mkdirSync(join(dir, "locked.jsonl"));

      const command = sessionNameLookupCommand(dir, ["buried.jsonl", "unnamed.jsonl", "twice.jsonl", "locked.jsonl"]);
      const run = spawnSync("bash", ["-c", command], { encoding: "utf8" });
      expect(run.status).toBe(0);
      const names = parseSessionNameLookup(run.stdout);
      expect(names.get("buried.jsonl")).toEqual({ name: "大型机械检测" });
      expect(names.has("unnamed.jsonl")).toBe(false);
      expect(names.get("twice.jsonl")).toEqual({ name: "新 名" });
      expect(names.get("locked.jsonl")).toEqual({ unreadable: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails hard (not empty-handed) when the directory does not exist", () => {
    const run = spawnSync("bash", ["-c", sessionNameLookupCommand("/definitely/not/here", ["a.jsonl"])], { encoding: "utf8" });
    expect(run.status).toBe(3);
  });
});
