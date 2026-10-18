import { describe, expect, it } from "vitest";
import { canRollbackFiles, canStartNavigation, dockPhase, docksPrompt } from "../tree-dock";

describe("dockPhase", () => {
  it("有一个阻塞式提问时，提问压过一切（包括正在导航）", () => {
    expect(dockPhase({ navPhase: "navigating", hasPrompt: true })).toBe("prompt");
    expect(dockPhase({ navPhase: "choose-summary", hasPrompt: true })).toBe("prompt");
    expect(dockPhase({ navPhase: "idle", hasPrompt: true })).toBe("prompt");
  });

  it("没有提问时就是导航相本身", () => {
    expect(dockPhase({ navPhase: "idle", hasPrompt: false })).toBe("idle");
    expect(dockPhase({ navPhase: "choose-summary", hasPrompt: false })).toBe("choose-summary");
    expect(dockPhase({ navPhase: "custom-instructions", hasPrompt: false })).toBe("custom-instructions");
    expect(dockPhase({ navPhase: "navigating", hasPrompt: false })).toBe("navigating");
  });
});

describe("docksPrompt", () => {
  const frame = { reqId: "r1", method: "select" };

  it("导航等待期间到达的对话框停靠到操作栏（pi-rewind 的 Restore Options）", () => {
    expect(docksPrompt({ treeOpen: true, navigating: true, dockedId: null, ...frame })).toBe(true);
  });

  it("树窗口没开：一律不停靠 —— 提问是阻塞式的，必须还能画出来", () => {
    expect(docksPrompt({ treeOpen: false, navigating: true, dockedId: null, ...frame })).toBe(false);
    // 已经停靠过的那条也一样：窗口关了就该回到叠加层，不能因为「停靠过」而消失
    expect(docksPrompt({ treeOpen: false, navigating: true, dockedId: "r1", ...frame })).toBe(false);
  });

  it("不在等待导航时：照旧弹叠加层（代理在跑的时候问的问题不该塞进会话树窗口）", () => {
    expect(docksPrompt({ treeOpen: true, navigating: false, dockedId: null, ...frame })).toBe(false);
  });

  it("已经停靠的那条继续停靠：等待结束也不在窗口里跳一次位置", () => {
    expect(docksPrompt({ treeOpen: true, navigating: false, dockedId: "r1", ...frame })).toBe(true);
    // 但只认那一条 id
    expect(docksPrompt({ treeOpen: true, navigating: false, dockedId: "r1", reqId: "r2", method: "select" })).toBe(false);
  });

  it("非对话框帧不停靠（notify / set_editor_text / 面帧不归这条规则管）", () => {
    for (const method of ["notify", "set_editor_text", "setStatus", "setWidget", "setTitle", undefined]) {
      expect(docksPrompt({ treeOpen: true, navigating: true, dockedId: null, reqId: "r1", method })).toBe(false);
    }
  });

  it("四种对话框方法都能停靠", () => {
    for (const method of ["select", "confirm", "input", "editor"]) {
      expect(docksPrompt({ treeOpen: true, navigating: true, dockedId: null, reqId: "r1", method })).toBe(true);
    }
  });
});

describe("canStartNavigation", () => {
  it("选中一个非叶子节点就能导航", () => {
    expect(canStartNavigation({ hasSelection: true, isLeaf: false })).toBe(true);
  });

  it("没选中、或选中的就是当前叶子 → 不能导航", () => {
    expect(canStartNavigation({ hasSelection: false, isLeaf: false })).toBe(false);
    expect(canStartNavigation({ hasSelection: true, isLeaf: true })).toBe(false);
  });

  it("签名里没有「等待中」这一项：等待期间再点一次就是改主意（旧等待作废）", () => {
    // 这条用例的存在本身就是契约：以前的签名带着 navigatingId，于是远端等待的
    // 60s 里按钮一直是暗的（scripts/diagnose-tree-dock.mjs 实测 59.8s）。
    expect(canStartNavigation.length).toBe(1);
    expect(Object.keys(canStartNavigation({ hasSelection: true, isLeaf: false }))).toEqual([]);
  });
});

describe("canRollbackFiles", () => {
  it("有回退目标且没在回退中 → 可点（等不等待导航都与它无关）", () => {
    expect(canRollbackFiles({ hasTarget: true, rollingBack: false })).toBe(true);
  });

  it("没有目标 / 正在回退 → 不可点", () => {
    expect(canRollbackFiles({ hasTarget: false, rollingBack: false })).toBe(false);
    expect(canRollbackFiles({ hasTarget: true, rollingBack: true })).toBe(false);
  });
});
