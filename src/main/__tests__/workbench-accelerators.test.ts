// 去掉原生菜单栏之后，快捷键由 before-input-event + 纯函数兑现。
// 这里钉住三件事：菜单里原有的快捷键都还在；不该接管的键放行；修饰键不能串。
import { describe, expect, it } from "vitest";
import { workbenchActionFor, type KeyInput } from "../workbench-accelerators";

const key = (k: string, mods: Partial<Omit<KeyInput, "key">> = {}): KeyInput => ({
  key: k,
  control: false,
  meta: false,
  shift: false,
  alt: false,
  ...mods,
});

describe("workbenchActionFor", () => {
  it("菜单里原有的快捷键全部保留", () => {
    expect(workbenchActionFor(key("o", { control: true }))).toBe("project:open");
    expect(workbenchActionFor(key("O", { control: true, shift: true }))).toBe("remote:connect");
    expect(workbenchActionFor(key("n", { control: true }))).toBe("session:new");
    expect(workbenchActionFor(key("w", { control: true }))).toBe("session:close");
    expect(workbenchActionFor(key("P", { control: true, shift: true }))).toBe("view:toggle-viewer");
    expect(workbenchActionFor(key("L", { control: true, shift: true }))).toBe("view:toggle-theme");
    expect(workbenchActionFor(key(",", { control: true }))).toBe("models:configure");
    expect(workbenchActionFor(key("/", { control: true }))).toBe("help:shortcuts");
    expect(workbenchActionFor(key("F11"))).toBe("fullscreen");
  });

  it("shift 不串档：Ctrl+O 与 Ctrl+Shift+O 是两件事", () => {
    expect(workbenchActionFor(key("o", { control: true }))).toBe("project:open");
    expect(workbenchActionFor(key("o", { control: true, shift: true }))).toBe("remote:connect");
    expect(workbenchActionFor(key("n", { control: true, shift: true }))).toBeNull();
  });

  it("编辑动作放行：Chromium 自己处理复制/粘贴/全选", () => {
    for (const k of ["c", "v", "x", "a", "z", "y", "f"]) {
      expect(workbenchActionFor(key(k, { control: true }))).toBeNull();
    }
  });

  it("不接管打字与刷新", () => {
    expect(workbenchActionFor(key("Enter"))).toBeNull();
    expect(workbenchActionFor(key("Escape"))).toBeNull();
    expect(workbenchActionFor(key("r", { control: true }))).toBeNull();
    expect(workbenchActionFor(key("o"))).toBeNull();
  });

  it("带 alt 的组合不接管（留给系统/输入法）", () => {
    expect(workbenchActionFor(key("o", { control: true, alt: true }))).toBeNull();
  });

  it("macOS 的 ⌘ 与 Ctrl 等价", () => {
    expect(workbenchActionFor(key("n", { meta: true }))).toBe("session:new");
  });

  it("Ctrl+B 收起/展开侧栏（与 VSCode 同键）", () => {
    expect(workbenchActionFor(key("b", { control: true }))).toBe("view:toggle-sidebar");
    expect(workbenchActionFor(key("B", { meta: true }))).toBe("view:toggle-sidebar");
    expect(workbenchActionFor(key("b"))).toBeNull();
    expect(workbenchActionFor(key("b", { control: true, alt: true }))).toBeNull();
  });
});
