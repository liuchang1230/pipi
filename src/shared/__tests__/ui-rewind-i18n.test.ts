// ui-rewind-i18n — pi-rewind 弹窗的显示层翻译（白名单）。
//
// 契约（为什么必须有这些测试）：pi-rewind 按**精确英文串**匹配选择
// （`choice === "Keep current files"`），所以翻译只能改显示、不能改回传值。
// 这组测试钉住三件事：白名单覆盖 pi-rewind 硬编码的全部字符串（commands.ts
// 逐字核对）、isRewindSelect 只在「title 或选项整串命中」时判定成立（别的
// 扩展撞词不误翻）、未收录串原样透传（扩展升级换文案时安全降级回英文）。
import { describe, expect, it } from "vitest";
import { isRewindSelect, rewindNotifyLabel, rewindOptionLabel, rewindTitleLabel } from "../ui-rewind-i18n";

describe("rewindOptionLabel", () => {
  it("translates every pi-rewind tree-restore option verbatim", () => {
    expect(rewindOptionLabel("Keep current files")).toBe("保留当前文件（只回退对话）");
    expect(rewindOptionLabel("Restore files to that point")).toBe("把文件也回退到那个时点");
    expect(rewindOptionLabel("Cancel navigation")).toBe("取消导航");
    expect(rewindOptionLabel("↩ Undo last rewind")).toBe("↩ 撤销上次回退");
  });

  it("translates every pi-rewind fork-restore option verbatim", () => {
    expect(rewindOptionLabel("Conversation only (keep files)")).toBe("只回退对话（保留文件）");
    expect(rewindOptionLabel("Restore all (files + conversation)")).toBe("全部回退（文件 + 对话）");
    expect(rewindOptionLabel("Code only (restore files, keep conversation)")).toBe("只回退文件（保留对话）");
    expect(rewindOptionLabel("Cancel")).toBe("取消");
  });

  it("passes unknown options through untouched (extension upgrades degrade to English, never mis-answer)", () => {
    expect(rewindOptionLabel("Keep current file")).toBe("Keep current file"); // 单数：未收录
    expect(rewindOptionLabel("keep current files")).toBe("keep current files"); // 大小写敏感
    expect(rewindOptionLabel("  Restore files to that point")).toBe("  Restore files to that point"); // 带空格
  });
});

describe("rewindTitleLabel", () => {
  it("translates the shared title", () => {
    expect(rewindTitleLabel("Restore Options")).toBe("回退选项");
  });
  it("passes unknown titles through", () => {
    expect(rewindTitleLabel("Restore options")).toBe("Restore options");
  });
});

describe("isRewindSelect", () => {
  it("recognises the rewind dialog by title alone", () => {
    expect(isRewindSelect("Restore Options", ["something else"])).toBe(true);
  });
  it("recognises by any whole-option hit even without the title", () => {
    expect(isRewindSelect(undefined, ["Keep current files"])).toBe(true);
  });
  it("does not misfire on generic words or other extensions' dialogs", () => {
    // "Cancel" 是通用词，不参与「靠选项判定」（只能靠标题判定）。
    expect(isRewindSelect("Branch navigation", ["Cancel"])).toBe(false);
    expect(isRewindSelect("Continue with the summarized branch?", ["Yes", "No"])).toBe(false);
  });
  it("requires whole-string hits (no substring)", () => {
    expect(isRewindSelect(undefined, ["Keep current files now"])).toBe(false);
    expect(isRewindSelect(undefined, [])).toBe(false);
    expect(isRewindSelect(undefined, undefined)).toBe(false);
  });
});

describe("rewindNotifyLabel", () => {
  it("translates the four performRestore broadcasts", () => {
    expect(rewindNotifyLabel("Files restored from checkpoint")).toBe("文件已回退到检查点");
    expect(rewindNotifyLabel("Files restored to checkpoint")).toBe("文件已回退到检查点");
    expect(rewindNotifyLabel("Files restored to before last rewind")).toBe("已撤销上次回退，文件恢复原状");
    expect(rewindNotifyLabel("No checkpoint available")).toBe("没有可用的检查点");
  });
  it("passes unknown messages through", () => {
    expect(rewindNotifyLabel("Something else")).toBe("Something else");
  });
});
