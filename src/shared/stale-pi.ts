/**
 * 升级后旧 pi 进程的失效信号（纯文本分类，主进程与渲染层共用）。
 *
 * 现象：`npm install -g @earendil-works/pi-coding-agent@<new>`（app 的「对齐版本」
 * 或用户自己的 `pi update`）是**原地替换** package 目录。一个在升级前就已经启动的
 * `pi --mode rpc` 进程，内存里是旧版 bundle；它下一次惰性 import 某个 provider
 * chunk 时，那个旧文件已经被新版本删掉，于是整个进程以
 *
 *   Cannot find module '/…/pi-coding-agent/dist/bundle/chunks/openai-completions-XXX.js'
 *   imported from /…/pi-coding-agent/dist/bundle/chunks/chunk-YYY.js
 *
 * 退出。新开的标签用新文件，所以「新对话没事、旧对话报错」——这不是会话数据坏了，
 * 也不是安装残缺，而是**旧进程**还在。一次干净的重开（沿用同一 session file）即可。
 *
 * 已知实例：2026-10-07 的 pi-node 托管树事故（`pi-version.ts` 的守卫注释）；2026-11-03
 * 升级 1.5.0 后的 nvm 全局安装（`chunk-66G7ITPS.js` → 缺失
 * `openai-completions-BGCEXFAB.js`，两个哈希都属于 1.3.0）。
 *
 * 匹配刻意收窄到 pi 自己的 `dist/bundle/chunks/`：其它模块缺失（真的少依赖、坏安装）
 * 必须继续以真实错误暴露，不能被误判成「升级一下就好」。
 */
const STALE_PI_BUNDLE_CHUNK =
  /Cannot find module ['"][^'"]*[\\/]pi-coding-agent[\\/]dist[\\/]bundle[\\/]chunks[\\/][^'"]+\.js['"]/;

/** Does this stderr/error text look like a pi process that predates an in-place upgrade? */
export function isStalePiBundleError(text: string | null | undefined): boolean {
  return typeof text === "string" && STALE_PI_BUNDLE_CHUNK.test(text);
}
