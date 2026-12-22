// 横幅那一行字：目标机 pi 的状态怎么说。两个面板（全局横幅与聊天通知条）读同一
// 个函数，所以这里守着「状态即文案」这条决策（ADR 0008 / 0009）。
import { describe, expect, it } from "vitest";
import { classifyPiDrift, type PiDrift } from "../../../shared/pi-drift";
import { packageDriftActionTitle, packageDriftText, packageSyncResultText } from "../pi-drift-text";
import {
  actionVerb,
  driftText,
  updateActionLabel,
  updateActionTitle,
  updateBannerText,
  updateProgressText,
  updateResultText,
} from "../pi-drift-text";
import type { UpdateNoticeInfo } from "../stores/uiStore";

const bundled = "0.85.1";

function drift(state: PiDrift["state"], detail?: string): PiDrift {
  const found = state === "pinned" ? bundled : state.startsWith("drifted") ? (state === "drifted-newer" ? "0.90.0" : "0.84.2") : null;
  return { state, bundled, found, ...(detail ? { detail } : {}) };
}

function remote(patch: Partial<UpdateNoticeInfo> = {}): UpdateNoticeInfo {
  return { targetLabel: "u@h", drift: drift("drifted-older"), ...patch };
}

describe("driftText", () => {
  it("says nothing when the pi IS the contract version", () => {
    expect(driftText(drift("pinned"))).toBe("");
  });

  it("名状态：比契约旧/新是两句话，且都说清了动作", () => {
    expect(driftText(drift("drifted-older"))).toContain("比应用配套的 0.85.1 旧");
    expect(driftText(drift("drifted-older"))).toContain("对齐会把它装到配套版本");
    // 「比契约新」不是错，但对齐会把它换回去 —— 这句话必须说清。
    expect(driftText(drift("drifted-newer"))).toContain("比应用配套的 0.85.1 新");
    expect(driftText(drift("drifted-newer"))).toContain("对齐会把它装回配套版本");
  });

  it("says WHERE the pi is (带 label 说主机，没有就说「目标机上」)", () => {
    // 没装 / 跑不起来：**一行事实**就够（ADR 0015）。按下去会发生什么由按钮
    // 与其 tooltip 承担 —— 两者都塞在句子末尾就是「提示太多」（实测反馈）。
    expect(driftText(drift("absent"), "u@h")).toBe("没有找到 u@h 的 pi（未安装或不在 PATH）");
    expect(driftText(drift("unrunnable", "Cannot find module 'x'"), "u@h")).toBe(
      "u@h 的 pi 跑不起来：Cannot find module 'x'",
    );
    expect(driftText(drift("unknown"))).toBe("目标机上的 pi 版本未探明");
  });
});

describe("the action a banner offers", () => {
  it("button / progress / result speak the same verb", () => {
    expect(updateActionLabel(drift("absent"))).toBe("安装 pi");
    expect(updateActionLabel(drift("unrunnable"))).toBe("重装 pi");
    expect(updateActionLabel(drift("drifted-older"))).toBe("对齐版本");

    expect(updateProgressText(drift("absent"))).toBe("正在安装目标机上的 pi…");
    expect(updateProgressText(drift("unrunnable"))).toBe("正在重装目标机上的 pi…");
    expect(updateProgressText(drift("drifted-newer"))).toBe("正在对齐目标机上的 pi…");

    expect(updateResultText({ ok: true, version: "0.85.1", action: "install" })).toBe("已安装配套版本 0.85.1，请重启标签页生效");
    expect(updateResultText({ ok: true, version: "0.85.1", action: "align" })).toBe("已对齐到配套版本 0.85.1，请重启标签页生效");
    expect(updateResultText({ ok: false, error: "npm: not found", action: "install" })).toBe("安装失败：npm: not found");
    // 老调用点 / 没带 action 时退回「对齐」，旧文案一字不变。
    expect(updateResultText({ ok: false, error: "boom" })).toBe("对齐失败：boom");
    expect(updateResultText({ ok: true, version: "1.0.0" })).toBe("已对齐到配套版本 1.0.0，请重启标签页生效");
    expect(actionVerb("reinstall")).toBe("重装");
  });

  it("keeps the long explanations in the button tooltip, not on the banner line", () => {
    expect(updateActionTitle(drift("absent"))).toContain("0.85.1");
    // 「重装也未必能解决」这种诚实边界只能放这里。
    expect(updateActionTitle(drift("unrunnable"))).toContain("重装解决不了");
    expect(updateActionTitle(drift("drifted-older"))).toContain("换成应用配套版本 0.85.1");
  });
});

describe("updateBannerText", () => {
  it("状态就是文案（不再说「不一致」这种没信息量的话）", () => {
    expect(updateBannerText(remote())).toBe("u@h 的 pi 是 0.84.2（比应用配套的 0.85.1 旧，RPC 协议可能不匹配；对齐会把它装到配套版本 0.85.1）");
    expect(updateBannerText(remote({ drift: drift("drifted-newer") }))).toContain("对齐会把它装回配套版本");
  });

  it("状态说不出话时也有一句话（横幅不会空着还带按钮）", () => {
    expect(updateBannerText(remote({ drift: drift("pinned") }))).toBe(
      "u@h 上的 pi 与配套版本（0.85.1）不一致；对齐会把它装回配套版本",
    );
    expect(updateBannerText({ drift: drift("pinned") })).toBe(
      "目标机 上的 pi 与配套版本（0.85.1）不一致；对齐会把它装回配套版本",
    );
  });

  it("agrees with the classifier it is fed from", () => {
    const classified = classifyPiDrift({ bundled, probe: { kind: "absent" } });
    expect(updateBannerText({ targetLabel: "u@h", drift: classified })).toBe(
      "没有找到 u@h 的 pi（未安装或不在 PATH）",
    );
  });
});


describe("packageDriftText (目标机扩展包 vs 本机已装版本，ADR 0019)", () => {
  const info = {
    entries: [
      { name: "pi-web-access", remote: "0.35.0", local: "0.40.0", direction: "behind" as const },
      { name: "pi-subagents", local: "0.78.0", direction: "missing" as const },
    ],
    extra: [],
    targetLabel: "crscu@192.168.10.49",
  };

  it("says WHO, WHICH packages and how far — and names this machine as the reference", () => {
    const text = packageDriftText(info);
    expect(text).toContain("crscu@192.168.10.49");
    expect(text).toContain("pi-web-access 0.35.0 → 0.40.0");
    expect(text).toContain("pi-subagents 未装");
    // The reference must be visible, or the user reads it as "chasing npm
    // latest" — the exact thing ADR 0009 removed.
    expect(text).toContain("与本机不一致");
  });

  it("collapses more than two differences into 等 N 项 (the banner is one line)", () => {
    const text = packageDriftText({
      entries: [
        { name: "a", remote: "1.0.0", local: "2.0.0", direction: "behind" },
        { name: "b", remote: "1.0.0", local: "2.0.0", direction: "behind" },
        { name: "c", remote: "1.0.0", local: "2.0.0", direction: "behind" },
      ],
      extra: [],
    });
    expect(text).toContain("a 1.0.0 → 2.0.0；b 1.0.0 → 2.0.0；等 3 项");
  });

  it("mentions extra packages, because the same button would remove them", () => {
    const text = packageDriftText({ entries: [], extra: ["pi-somepkg"] });
    expect(text).toContain("另有 1 个本机没有的包会被移除");
  });
});

describe("packageDriftActionTitle / packageSyncResultText", () => {
  it("states the direction and the cost before the click", () => {
    const title = packageDriftActionTitle({
      entries: [
        { name: "a", local: "2.0.0", direction: "missing" },
        { name: "b", remote: "3.0.0", local: "2.0.0", direction: "ahead" },
      ],
      extra: ["x"],
    });
    expect(title).toContain("对齐到本机已装的版本");
    expect(title).toContain("安装/升级 1 个");
    expect(title).toContain("降级 1 个");
    expect(title).toContain("移除 1 个");
    expect(title).toContain("npm install");
  });

  it("says what actually changed, or that nothing needed to change", () => {
    expect(packageSyncResultText({ ok: true, changed: ["npm:pi-web-access"] })).toContain("npm:pi-web-access");
    expect(packageSyncResultText({ ok: true, changed: [] })).toContain("无需改动");
    expect(packageSyncResultText({ ok: false, error: "exit 1" })).toContain("exit 1");
  });
});
