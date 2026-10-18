/**
 * Remote pi 探测失败 → 给人看的话术（纯文本映射）。命令怎么造、探测怎么
 * 分类，看 pi-version.test.ts；这里只测「原文 → 用户读到的句子」。
 */
import { describe, expect, it } from "vitest";
import { PiCommandError } from "../pi-version";
import { friendlyRemoteInstallError, friendlyRemoteProbeError, remoteProbeFailureText, remoteProbeOutcome, stripShellNoise } from "../update-check";

describe("remoteProbeFailureText", () => {
  it("keeps the remote stderr verbatim (the friendly mapper reads it)", () => {
    const e = new PiCommandError("failed", undefined, "bash: pi: command not found\n", "exit 127", "");
    expect(remoteProbeFailureText(e)).toBe("bash: pi: command not found");
  });

  it("falls back to 远程 pi 不可用 for a bare exit code", () => {
    expect(remoteProbeFailureText(new PiCommandError("failed", "install", "", "exit 1", ""))).toBe("远程 pi 不可用");
  });

  it("treats a signal death (no exit code) as noise too", () => {
    // ssh2 的 channel 可以不给退出码就关掉（被信号杀掉）：旧实现同样退到
    // “远程 pi 不可用”，而不是把 `exit signal` 当诊断原文给用户。
    expect(remoteProbeFailureText(new PiCommandError("failed", undefined, "", "exit signal", ""))).toBe("远程 pi 不可用");
  });

  it("surfaces a transport reason that is not an exit code", () => {
    expect(remoteProbeFailureText(new PiCommandError("failed", undefined, "", "ssh not found", ""))).toBe("ssh not found");
  });

  it("names the timeout in our own words", () => {
    expect(remoteProbeFailureText(new PiCommandError("timeout", undefined, "", "timeout", ""))).toBe("远程 pi 版本检查超时");
  });

  it("passes non-PiCommandError through", () => {
    expect(remoteProbeFailureText(new Error("boom"))).toBe("boom");
    expect(remoteProbeFailureText("boom")).toBe("boom");
  });
});

describe("friendlyRemoteInstallError", () => {
  it("maps stale-cache ETARGET to the paste-ready npmmirror install command", () => {
    const raw =
      "npm error code ETARGET\n" +
      "npm error notarget No matching version found for @earendil-works/pi-coding-agent@0.85.1\n";
    const hint = friendlyRemoteInstallError(raw, "0.85.1");
    expect(hint).toContain("过期缓存");
    expect(hint).toContain("--registry=https://registry.npmmirror.com");
    expect(hint).toContain("@0.85.1");
  });

  it("maps FETCH_ERROR/network failures to the same actionable command", () => {
    const hint = friendlyRemoteInstallError("npm error code FETCH_ERROR\nnpm error network timeout at: https://registry.npmjs.org/…", "0.85.1");
    expect(hint).toContain("网络连接失败");
    expect(hint).toContain("--registry=https://registry.npmmirror.com");
    const hint2 = friendlyRemoteInstallError("getaddrinfo EAI_AGAIN registry.npmjs.org", "0.85.0");
    expect(hint2).toContain("npmmirror.com");
    expect(hint2).toContain("@0.85.0");
  });

  it("maps a missing npm / Node to the official installer one-liner", () => {
    // 服务器上连 npm 都没有：再推荐 registry 镜像 / 再重跑 npm 都是空话。
    // pi 官方安装器自己带 Node，但它无终端时拒绍自动装，所以只能给可复制的命令。
    const hint = friendlyRemoteInstallError("bash: npm: command not found\nbash: npm: command not found", "1.0.4");
    expect(hint).toContain("服务器上没有 npm / Node");
    expect(hint).toContain("curl -fsSL https://pi.dev/install.sh | sh");
    expect(hint).not.toContain("--registry=");
  });

  it("maps the pi-node managed-install guard to the upgrade path that actually works", () => {
    // 装了官方安装器之后，npm 对齐会被守卫拒绍（2026-10-07）；这条建议必须把
    // 用户引到 pi 自己的升级命令，而不是让横幅按钮永远失败。
    const raw = "pipi-align-blocked: pi 来自 pi.dev 安装器（pi-node 托管树），请在目标机上用 pi 自带的升级命令更新，或卸载托管版后重试对齐";
    const hint = friendlyRemoteInstallError(raw, "1.0.4");
    expect(hint).toContain("pi update");
    expect(hint).toContain("官方安装器");
  });

  it("returns empty for unrelated failures (no misleading hint)", () => {
    expect(friendlyRemoteInstallError("npm error code EACCES", "0.85.1")).toBe("");
    expect(friendlyRemoteInstallError("", "0.85.1")).toBe("");
  });

  it("does not recommend the mirror when npmmirror itself answered the ETARGET", () => {
    // Mirror-lag sub-case: fresh bundle not yet synced. The mirror command
    // just failed — the hint must not tell the user to re-run it.
    const raw =
      "npm error code ETARGET\n" +
      "npm error 404 Not Found - GET https://registry.npmmirror.com/@earendil-works%2fpi-coding-agent - No matching version found for @earendil-works/pi-coding-agent@0.86.0\n";
    const hint = friendlyRemoteInstallError(raw, "0.86.0");
    expect(hint).toContain("尚未同步");
    expect(hint).not.toContain("--registry=");
  });

  it("keeps the stale-cache hint when only the official registry is mentioned", () => {
    const raw =
      "npm error code ETARGET\n" +
      "npm error notarget No matching version found for @earendil-works/pi-coding-agent@0.85.1 (at https://registry.npmjs.org)\n";
    const hint = friendlyRemoteInstallError(raw, "0.85.1");
    expect(hint).toContain("过期缓存");
    expect(hint).toContain("--registry=https://registry.npmmirror.com");
  });

  it("composes with stripShellNoise: bash noise stripped, hint still maps from raw", () => {
    const raw =
      "bash: cannot set terminal process group (-1): Inappropriate ioctl for device\n" +
      "bash: no job control in this shell\n" +
      "npm error code ETARGET\n" +
      "npm error notarget No matching version found for @earendil-works/pi-coding-agent@0.85.1\n";
    const cleaned = stripShellNoise(raw);
    expect(cleaned).toContain("No matching version found");
    expect(cleaned).not.toContain("ioctl");
    // The hint runs on the RAW text (npm's verdict lines live on stderr) and
    // must still classify it after noise would have been stripped away.
    expect(friendlyRemoteInstallError(raw, "0.85.1")).toContain("npmmirror.com");
  });
});

describe("friendlyRemoteProbeError", () => {
  it("detects the runtime-too-old case (undici markAsUncloneable)", () => {
    const stderr =
      "bash: cannot set terminal process group (123): Inappropriate ioctl for device\n" +
      "TypeError: webidl.util.markAsUncloneable is not a function (In 'webidl.util.markAsUncloneable(this)')";
    const msg = friendlyRemoteProbeError(stderr);
    expect(msg).toContain("Node ≥20.10");
    expect(msg).toContain("Bun");
  });

  it("detects pi missing / not on PATH", () => {
    expect(friendlyRemoteProbeError("bash: pi: command not found")).toContain("未检测到 pi");
  });

  it("detects a missing remote directory", () => {
    expect(friendlyRemoteProbeError("cd: no such file or directory: /gone/proj")).toContain("远程目录不存在");
  });

  it("filters ioctl noise and returns the useful tail", () => {
    const msg = friendlyRemoteProbeError("bash: no job control in this shell\nError: boom");
    expect(msg).toBe("Error: boom");
  });
});

describe("stripShellNoise", () => {
  it("removes the two bash -ic tty warnings above the real error", () => {
    const stderr =
      "bash: cannot set terminal process group (-1): Inappropriate ioctl for device\n" +
      "bash: no job control in this shell\n" +
      "npm error code ETARGET\n" +
      "npm error notarget No matching version found for @earendil-works/pi-coding-agent@0.85.0\n";
    const cleaned = stripShellNoise(stderr);
    expect(cleaned).not.toContain("ioctl");
    expect(cleaned).not.toContain("job control");
    expect(cleaned).toContain("No matching version found");
    expect(cleaned).toContain("npm error code ETARGET");
  });

  it("keeps both ends of a very long payload", () => {
    const long = stripShellNoise("A".repeat(2000));
    expect(long.length).toBeLessThan(1700);
    expect(long.startsWith("A".repeat(800))).toBe(true);
    expect(long.endsWith("A".repeat(800))).toBe(true);
    expect(long).toContain("…");
  });

  it("passes clean text through untouched", () => {
    expect(stripShellNoise("npm error code ETARGET\n")).toBe("npm error code ETARGET");
  });

  it("collapses an adjacent duplicate (npm missing → the same line twice)", () => {
    // `npm … || npm … --registry=…` 在 npm 不存在时会把同一句印两遍；用户看到
    // 的是一条像是两个错误的失败。
    expect(stripShellNoise("bash: npm: command not found\nbash: npm: command not found\n")).toBe(
      "bash: npm: command not found",
    );
    // 非相邻的相同行不去重（那往往是两次真失败）。
    expect(stripShellNoise("a\nb\na")).toBe("a\nb\na");
  });
});

// 探测失败 → 状态：三种「坏」不是一件事（ADR 0008）。传输层失败尤其不能算
// 「目标上没有 pi」—— 那会让人去重装一个本来装着的 pi。
describe("remoteProbeOutcome", () => {
  it("names a timeout as a timeout (unknown, retryable)", () => {
    expect(remoteProbeOutcome(new PiCommandError("timeout", undefined, "", "timeout", ""))).toEqual({ kind: "timeout" });
  });

  it("reads command-not-found as absent", () => {
    const e = new PiCommandError("failed", undefined, "bash: pi: command not found\n", "exit 127", "");
    expect(remoteProbeOutcome(e)).toEqual({ kind: "absent" });
  });

  it("reads a runtime too old to load pi as unrunnable, with the reason", () => {
    const e = new PiCommandError("failed", undefined, "TypeError: markAsUncloneable is not a function\n", "exit 1", "");
    const outcome = remoteProbeOutcome(e);
    expect(outcome.kind).toBe("unrunnable");
    expect(outcome.kind === "unrunnable" && outcome.detail).toContain("运行时过旧");
  });

  it("keeps transport failures OUT of absent/unrunnable (we learned nothing about the target)", () => {
    for (const text of ["ssh not found", "Permission denied (publickey).", "Connection closed by remote host", "wsl not found"]) {
      expect(remoteProbeOutcome(new PiCommandError("failed", undefined, text, "exit 255", ""))).toEqual({ kind: "unverified" });
    }
  });

  it("keeps a bare exit code unknown (no evidence either way)", () => {
    expect(remoteProbeOutcome(new PiCommandError("failed", "install", "", "exit 1", ""))).toEqual({ kind: "unrunnable", detail: "远程 pi 版本检测失败" });
  });

  it("passes non-PiCommandError through as unverified", () => {
    expect(remoteProbeOutcome(new Error("boom"))).toEqual({ kind: "unverified" });
    expect(remoteProbeOutcome("boom")).toEqual({ kind: "unverified" });
  });
});
