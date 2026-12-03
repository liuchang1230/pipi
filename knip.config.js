// knip 配置：renderer 入口给 src/renderer/src/main.tsx（index.html 里的 module
// script）；main/preload 的入口 package.json/electron.vite.config.ts 已覆盖。
// - scripts/ 下的真机回归工具被 docs/（diagnosis/adr/invariants）点名，
//   package.json 的 npm scripts 挂上的不再报；没挂的探针允许保留。
// - clipboard-guard-probe.mjs 是 clipboard-guard.test.ts 运行时 spawn 的 fixture。
// - where.exe 是 find-exe.ts 在 Windows 上调用的系统二进制。
export default {
  entry: ["src/renderer/src/main.tsx"],
  ignoreBinaries: ["where.exe"],
  ignore: ["src/main/__tests__/fixtures/clipboard-guard-probe.mjs"],
};
