/**
 * 去掉原生菜单栏之后，快捷键住哪里。
 *
 * 背景（2026-10-20 用户反馈）：「软件上方的『项目』『编辑』『视图』『窗口』『帮助』
 * 这些按钮感觉不需要」。那是 Electron 的应用菜单 —— Windows/Linux 上它永远占一行
 * 高度，而里面的动作**全都能从别处到达**（侧边栏、顶部按钮、模型配置对话框）。
 * percho 在非 macOS 平台直接 `Menu.setApplicationMenu(null)`。
 *
 * 但菜单同时是**快捷键的唯一载体**：删掉菜单，`Ctrl+O` / `Ctrl+N` / `Ctrl+Shift+P`
 * 等就一起消失。所以这里把「按键 → 工作台命令」抽成纯函数，由主进程用
 * `webContents.on("before-input-event")` 兑现（只作用于我们这个窗口，不是系统级
 * 全局快捷键）。macOS 保留系统菜单栏——那是平台惯例，也是 Cmd+C/V/Q 的载体。
 *
 * 判据只有一条：**菜单项有、且别处没有等价入口的按键才保留**。
 */
export type WorkbenchCommand =
  | "project:open"
  | "remote:connect"
  | "session:new"
  | "session:close"
  | "view:toggle-viewer"
  | "view:toggle-sidebar"
  | "view:toggle-theme"
  | "models:configure"
  | "help:shortcuts";

/** 与工作台命令并列的窗口级动作（不是工作台命令，直接作用于窗口）。 */
export type WindowAction = "fullscreen";

export interface KeyInput {
  /** `input.key`（未归一化：可能是 "O"、"o"、"F11"、","）。 */
  key: string;
  control: boolean;
  /** macOS 的 ⌘：这里同样认，方便将来在别的平台复用。 */
  meta: boolean;
  shift: boolean;
  alt: boolean;
}

/**
 * 按键 → 命令。`null` = 不是我们接管的键（放行给页面，别 preventDefault）。
 *
 * 刻意**不**接管：
 * - 无修饰键的键（打字、Esc、F5）；
 * - `Ctrl+C/V/X/A/Z`（编辑动作）：Chromium 在输入框与页面上原样处理，
 *   菜单里的 `role: copy/paste` 只是菜单能点的版本，删掉不丢功能；
 * - `Ctrl+R`（刷新）：生产里刷新会丢掉聊天状态，菜单原本也没有它。
 */
export function workbenchActionFor(input: KeyInput): WorkbenchCommand | WindowAction | null {
  const key = input.key.toLowerCase();
  if (key === "f11" && !input.control && !input.meta) return "fullscreen";

  const chord = input.control || input.meta;
  if (!chord || input.alt) return null;

  if (input.shift) {
    switch (key) {
      case "o": return "remote:connect";
      case "p": return "view:toggle-viewer";
      case "l": return "view:toggle-theme";
      default: return null;
    }
  }
  switch (key) {
    case "o": return "project:open";
    case "n": return "session:new";
    case "w": return "session:close";
    // 侧栏是工作台的第一根轴：与编辑器/VSCode 的 Ctrl+B 同键。
    case "b": return "view:toggle-sidebar";
    case ",": return "models:configure";
    case "/": return "help:shortcuts";
    default: return null;
  }
}
