# AGENTS

本文件指导自动化助手在 Runtime Monitor 项目中工作。

开始任务前，必须先阅读并遵循工作区公共规则 [../../AGENTS.md](../../AGENTS.md)，再阅读本文件。以下仅列出项目专属要求。

## 项目入口

- `DESIGN.md`：产品愿景、本地观测定位与成功标准。
- `docs/implementation.md`：Foundry VTT 13.351 源码依据、探针边界、数据模型与测试要求。
- `types/api.d.ts`：公开 API（`RuntimeMonitorApi`）、`schemaVersion: 1` 快照外框与核心模型类型声明（保持在 `module/` 之外）。
- `types/foundry.d.ts`：Foundry 运行时最小全局边界声明（仅用于 `tsc --noEmit` 静态检查，不进入发行包）。
- `README.md`：开发命令、测试检查、实机验证重点与打包说明。
- `module/README.md`：用户使用说明、操作界限与版本记录。
- `module/scripts/`：零构建原生 ESM 运行时代码（全部开启 `// @ts-check`）。
- `tests/`：`models`、`snapshot`、`sampler`、`probes` 与 `workbench` 的 `node:test` + `jsdom` 测试。

## 关键约束

- **零写入与零强依赖**：`module/module.json` 声明 `"library": true` 以提前加载，不声明 `relationships.requires`；对 `lib-wrapper`、`sidebar-layout`、`event-trace` 等周边模组仅做运行时只读探测、注册旁路观察与条件跳转。不写入世界数据库或修改游戏配置。
- **零闲置损耗**：`Hooks` 包装器在非活跃瀑布与非 `sampling` 阶段只执行单布尔判断后直接透传；工作台关闭且未深度采样时立即停止 `rAF`、`canvas.app.ticker` 监听与定时刷新；画布树遍历仅按需执行。
- **Hooks 与跨观测器兼容**：`parseHookAttribution` 必须同时跳过 `/modules/runtime-monitor/scripts/probes.mjs` 与 `/modules/event-trace/scripts/attribution.mjs`，但保留本模组 `scripts/main.mjs` 的自身归因；`Hooks.on`/`once`/`off(hook, id | originalFn)`/`call` 需保持精确返回值、`=== false` 短路语义与一函数多监听注销一致性。
- **UI 与本地化**：`RuntimeMonitorApp` 直接在 `_renderHTML`/`_replaceHTML` 中通过 DOM API 构建界面，不使用 Handlebars，内部交互使用 `data-rm-*` 私有属性。界面新增文案同步维护 `en.json` 与 `cn.json`（前缀 `RUNTIMEMONITOR.`）。

## 验证与打包

在项目根目录执行：

- `npm test`：运行全部纯逻辑与 jsdom 夹具测试。
- `npm run check`：依次校验共享主题与同级 `bifrost` 零漂移（`tools/sync-shared.mjs --check`）、中英文键一致性与覆盖率（`tools/check-lang.mjs`）、脚本语法（`tools/check-syntax.mjs`）以及严格 TypeScript 类型检查（`tsc --noEmit`）。
- `npm run package`：打包 `dist/runtime-monitor-v0.2.0.zip`，包内顶层目录为 `runtime-monitor/`，不包含 `types/`、`tsconfig.json`、`tests/` 或 `node_modules/`。
