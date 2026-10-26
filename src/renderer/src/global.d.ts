// 渲染层看到的 `window.api` 面的**唯一来源**（2026-10-20，架构评审候选 #1）。
// 类型住在 `src/shared/api.ts`（preload 与 renderer 两个 project 都编译它），
// 这里只剩一句桥：preload 用 `const api: AppApi` 实现，少一个成员就是编译错。
import type { AppApi } from "../../shared/api";

export {};

declare global {
  interface Window {
    api: AppApi;
  }
}
