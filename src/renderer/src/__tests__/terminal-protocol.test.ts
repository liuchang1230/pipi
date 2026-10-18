/**
 * 终端协议解析的两组断言：OSC 52（剪贴板）与 OSC 7501（Program Status）。
 *
 * 这些用例的来源是协议正文（superlogical.com/rex 的 program-status 0.4）与 pi
 * 的实际发法，重点全在**边界**：base64 不可解、控制字符、长度上限、malformed
 * pair、未知 state、读请求。写错任何一条，表现都是"功能安静地不生效"。
 */
import { describe, expect, it } from "vitest";
import { decodeOsc52, OSC7501_SUPPORT_REPLY, parseProgramStatus } from "../terminal-protocol";

const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

describe("decodeOsc52", () => {
  it("decodes a normal copy (selection;base64)", () => {
    expect(decodeOsc52(`c;${b64("hello 世界")}`)).toBe("hello 世界");
  });

  it("accepts url-safe base64 and missing padding", () => {
    const raw = Buffer.from("ab?cd", "utf8").toString("base64").replace(/=+$/, "");
    expect(decodeOsc52(`c;${raw}`)).toBe("ab?cd");
  });

  it("ignores a read request instead of answering it", () => {
    // Answering would let a remote program exfiltrate the user's clipboard.
    expect(decodeOsc52("c;?")).toBeNull();
  });

  it("ignores empty selections, missing separators and garbage", () => {
    expect(decodeOsc52("c;")).toBeNull();
    expect(decodeOsc52("no-separator")).toBeNull();
    expect(decodeOsc52("c;@@@@")).toBeNull();
  });

  it("refuses an absurdly large payload", () => {
    expect(decodeOsc52(`c;${"A".repeat(1_000_001)}`)).toBeNull();
  });
});

describe("parseProgramStatus", () => {
  it("recognises the support query", () => {
    expect(parseProgramStatus("?")).toEqual({ kind: "query" });
  });

  it("parses a working report", () => {
    expect(parseProgramStatus(`state=working:app=pi:msg=${b64("Reading files")}`)).toEqual({
      kind: "report",
      record: { state: "working", app: "pi", msg: "Reading files" },
    });
  });

  it("parses a blocked report with kind and progress", () => {
    expect(parseProgramStatus("state=blocked:kind=permission:progress=40")).toEqual({
      kind: "report",
      record: { state: "blocked", kind: "permission", progress: 40 },
    });
  });

  it("drops kind/progress when the state does not allow them", () => {
    expect(parseProgramStatus("state=done:kind=permission:progress=40")).toEqual({
      kind: "report",
      record: { state: "done" },
    });
  });

  it("parses clear with and without an id", () => {
    expect(parseProgramStatus("state=clear")).toEqual({ kind: "report", record: { state: "clear" } });
    expect(parseProgramStatus("state=clear:id=build/test")).toEqual({
      kind: "report",
      record: { state: "clear", id: "build/test" },
    });
  });

  it("ignores reports with a missing or unknown state (forward compatibility)", () => {
    expect(parseProgramStatus(`msg=${b64("x")}`)).toEqual({ kind: "ignore" });
    expect(parseProgramStatus("state=teleporting")).toEqual({ kind: "ignore" });
  });

  it("skips a malformed pair but keeps the rest of the report", () => {
    // "app" has no "=", "BAD" is not a lowercase key, the last value has a space.
    expect(parseProgramStatus(`nonsense:state=working:BAD=x:app=pi:msg=${b64("a b")}`)).toEqual({
      kind: "report",
      record: { state: "working", app: "pi", msg: "a b" },
    });
  });

  it("rejects decoded text containing control characters", () => {
    expect(parseProgramStatus(`state=working:msg=${b64("line\nbreak")}`)).toEqual({ kind: "ignore" });
  });

  it("drops a msg pair whose value is outside the charset, keeping the report", () => {
    // 协议：malformed pair 只丢这一对（不同于 base64 解不开——那种整条丢）。
    expect(parseProgramStatus("state=working:msg=@@@@")).toEqual({
      kind: "report",
      record: { state: "working" },
    });
  });

  it("rejects an msg that is charset-valid but not decodable base64", () => {
    // 长度 %4==1 时 atob 抛错（补 padding 也救不回来）。
    expect(parseProgramStatus("state=working:msg=A")).toEqual({ kind: "ignore" });
  });

  it("rejects an oversized msg (hard cap from the spec)", () => {
    expect(parseProgramStatus(`state=working:msg=${b64("x".repeat(2100))}`)).toEqual({ kind: "ignore" });
  });

  it("treats an out-of-spec app as absent instead of dropping the report", () => {
    expect(parseProgramStatus(`state=working:app=${"a".repeat(33)}`)).toEqual({
      kind: "report",
      record: { state: "working" },
    });
  });

  it("rejects ids outside the grammar", () => {
    expect(parseProgramStatus("state=working:id=bad id")).toEqual({ kind: "ignore" });
  });

  it("takes the last value when a key repeats", () => {
    expect(parseProgramStatus("state=working:app=a:app=b")).toEqual({
      kind: "report",
      record: { state: "working", app: "b" },
    });
  });

  it("answers detection with a reply that carries nothing from any report", () => {
    expect(OSC7501_SUPPORT_REPLY).toContain("states=idle,working,done,blocked,error");
    expect(OSC7501_SUPPORT_REPLY).toContain("kinds=permission,question,auth");
    expect(OSC7501_SUPPORT_REPLY.startsWith("\x1b]7501;?")).toBe(true);
    expect(OSC7501_SUPPORT_REPLY.endsWith("\x1b\\")).toBe(true);
  });
});
