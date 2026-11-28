/**
 * 托盘：关窗不等于退出。
 *
 * 定位决定的：我们卖的是「远程跑 AI」。一次任务常常要几分钟到几十分钟，
 * 用户关窗只是去看别的东西——点 × 就杀掉远端 pi 是数据损失，不是习惯问题。
 * 所以默认「关闭 = 隐藏」，「退出」必须显式点托盘菜单。
 *
 * 边界：图标文件缺失时宁可不装托盘（装上也是一个点不开的隐形图标），返回
 * null 让调用方保持「关窗 = 退出」的老行为——绝不能出现「关了窗、又没托盘、
 * 进程还在后台」这种找不回来的状态。
 */
import { Menu, Tray, nativeImage } from "electron";

export interface TrayHooks {
  iconPath: string;
  show(): void;
  quit(): void;
  getCloseToTray(): boolean;
  setCloseToTray(value: boolean): void;
}

export function installTray(hooks: TrayHooks): Tray | null {
  let image;
  try {
    image = nativeImage.createFromPath(hooks.iconPath);
  } catch {
    return null;
  }
  if (image.isEmpty()) return null;

  let tray: Tray;
  try {
    tray = new Tray(image);
  } catch {
    return null;
  }
  tray.setToolTip("pipi · 远程 AI 编程工作台");

  const rebuild = (): void => {
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: "显示 pipi", click: () => hooks.show() },
      {
        label: "关闭窗口时隐藏到托盘（远程任务继续跑）",
        type: "checkbox",
        checked: hooks.getCloseToTray(),
        click: (item) => {
          hooks.setCloseToTray(item.checked);
          rebuild();
        },
      },
      { type: "separator" },
      { label: "退出 pipi", click: () => hooks.quit() },
    ]));
  };
  rebuild();

  // 单击托盘把窗口叫回来（Windows 的惯例；macOS 由 setContextMenu 弹菜单，
  // 菜单里的「显示 pipi」是同一动作）。双击补上 macOS 的手势习惯。
  tray.on("click", () => hooks.show());
  tray.on("double-click", () => hooks.show());
  return tray;
}
