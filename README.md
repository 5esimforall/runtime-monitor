# Runtime Monitor · 运行态监视器

面向 Foundry VTT V13（13.351）的轻量级纯本机运行态诊断工作台。用于在任意客户端（GM 或玩家）按需观测启动与切场景瀑布耗时、运行态 Hook 挂载与可选 `libWrapper` 包装链、本地帧率上限对照与画布负载、Socket 通道收发流量、会话内失败静态资源，并支持限时深度采样与一键导出 `schemaVersion: 1` 诊断快照 JSON。

产品愿景与成功标准见 [DESIGN.md](DESIGN.md)；实现规范见 [docs/implementation.md](docs/implementation.md)；用户手册与边界说明见 [module/README.md](module/README.md)。

## 目录结构

- `module/`：可直接放入 Foundry `Data/modules/runtime-monitor/` 的零构建原生 ESM 模块。
  - `module/scripts/constants.mjs`：模块标识、默认采样时长、环形缓冲与容量上限枚举。
  - `module/scripts/models.mjs`：栈帧归因解析、`WaterfallTracker`、Hook 竞争聚合、可选 `libWrapper` 归一化、帧率与主线程双路分类、环境基线归一化、有界字节估算、URL 归一化、`SocketTracker`、`FailedAssetTracker` 与非递归画布负载扫描。
  - `module/scripts/snapshot.mjs`：`normalizeFocusTarget`、`buildSummary` 与 `schemaVersion: 1` `buildSnapshot`。
  - `module/scripts/probes.mjs`：`Hooks` 探针（含 `pre-monitor` 原地包装计时与异步标记）、`Socket.IO` 旁路探针、静态资源失败探针（`buffered: true`）与 `libWrapper` 只读/注册旁路观察器。
  - `module/scripts/sampler.mjs`：限时深度采样状态机（`idle -> sampling -> completed`、单定时器自动停止、`longtask` 采集与不可变 `lastReport`）。
  - `module/scripts/controller.mjs`：`RuntimeController`，协调瀑布生命周期、双路帧采样（`canvas.app.ticker` + `rAF`）、按需画布与环境采集、报错计数与界面订阅。
  - `module/scripts/workbench.mjs`：`RuntimeMonitorApp`（`ApplicationV2` 直接构建 DOM、6 标签工作台、500ms 节流刷新、`data-focus-key` 焦点恢复与 `Esc` 清除搜索）。
  - `module/scripts/main.mjs`：以 `"library": true` 优先级安装早期 `Hooks` 与 `libWrapper` 观察器、`init` 注册设置/菜单/快捷键、`ready` 暴露 `RuntimeMonitorApi` 并向可选 `sidebar-layout` 注册动作。
  - `module/styles/`：`runtime-monitor.css` 工作台样式，以及由 `tools/sync-shared.mjs` 从同级 `bifrost` 生成的共享主题 `shared/theme.css`。
- `types/`：`api.d.ts` 与 `foundry.d.ts` 类型声明（位于 `module/` 之外）。
- `tools/`：`check-lang.mjs`、`check-syntax.mjs`、`sync-shared.mjs`、`package.mjs`。
- `tests/`：`models.test.mjs`、`snapshot.test.mjs`、`sampler.test.mjs`、`probes.test.mjs`、`workbench.test.mjs`、`style.test.mjs`。

## 开发与验证

在项目根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm run check
```

脚本说明：

- `pnpm test`：运行 `node --test tests/*.test.mjs`（覆盖纯领域逻辑与 jsdom/Foundry 夹具测试）。
- `pnpm run typecheck`：运行 `tsc --noEmit` 检查 `types/**/*.d.ts` 与 `module/**/*.mjs`（全部启用 `// @ts-check`）。
- `pnpm run check`：依次执行 `node tools/sync-shared.mjs --check`（共享主题与同级 `bifrost` 零漂移，缺少 `bifrost` 检出时跳过）、`node tools/check-lang.mjs`、`node tools/check-syntax.mjs` 与 `tsc --noEmit`。
- `pnpm run sync:shared`：从同级 `bifrost` 重新生成 `module/styles/shared/theme.css`。
- `pnpm run package`：执行 `node tools/package.mjs`，仅将 `module/` 打包至 `dist/runtime-monitor-v0.2.0.zip`（顶层目录为 `runtime-monitor/`，排除 `.DS_Store` 与 `.claude/`）。

自动测试基于 Node 与 `jsdom` 模拟夹具，实际 Foundry 页面行为（100+ 模组重度世界启动瀑布、真实 `core.maxFPS` / `core.noCanvas` 切换与真实丢失纹理/音频捕获）需在隔离 Foundry V13 实例中另行核验。

## 打包与部署

```sh
pnpm run package
unzip -l dist/runtime-monitor-v0.2.0.zip
```

将压缩包中的 `runtime-monitor/` 目录解压至 Foundry 数据目录 `Data/modules/`，重启 Foundry 后在世界模组管理中启用 **Runtime Monitor · 运行态监视器**。
