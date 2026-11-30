# Runtime Monitor · 运行态监视器

为 Foundry VTT V13 客户端提供纯本机、零世界数据库写入的运行态诊断工作台。GM 与普通玩家均可各自打开本机诊断台并导出结构化诊断快照。

## 安装

1. 将发行包中的 `runtime-monitor/` 目录放入 Foundry 数据目录的 `Data/modules/runtime-monitor/`（包含 `module.json`）。
2. 重启 Foundry，在世界的“模组管理”中启用 **Runtime Monitor · 运行态监视器**，保存并重载。

## 打开方式

- **设置菜单**：在“配置设定 → 模组设定 → Runtime Monitor · 运行态监视器”中点击 **打开运行态监视器**（对 GM 与玩家均开放）。
- **快捷键**：在“控制设置”中为 **打开 Runtime Monitor** 绑定自定义快捷键（默认未绑定，避免按键冲突）。
- **Sidebar Layout（可选）**：若同时启用了 `sidebar-layout`，可在侧栏动作列表中直接添加 **运行态监视器** 快捷入口。
- **脚本 API**：`game.modules.get("runtime-monitor")?.api?.open({ tab?, moduleId?, hookName? })`。

## 工作台功能

顶部工具条在六个标签页之间保持常驻，包含本机健康指示（空闲 `-- FPS`、服务端延迟与启动耗时）、关键词搜索与当前模组/Hook 筛选芯片、15 秒 / 30 秒限时深度采样控制、条件显示的 `Event Trace` 跳转按钮以及“导出快照 JSON”按钮：

- **启动瀑布（`startup`）**：记录 `boot` 阶段（`init`、`i18nInit`、`setup`、`canvasInit`、`loadTextures`、`canvasDraw`、`canvasReady`、`ready`）以及最近最多 10 次场景切换（含 `canvasTearDown`）的相对起止时间轴与并发标注，按墙钟总跨度计算耗时，并统计该窗口内各模组的同步 Hook 耗时排行与异步回调标记。
- **代码接管（`hooks`）**：展示当前挂载的 `Hooks` 清单，标明注册顺序、`once`、`async`、`pre-monitor` / `stack` / `unknown` 归因来源与多方竞争入口；若环境中启用了 `lib-wrapper` 且公开可读或可旁路观察 `register`/`unregister`，则一并只读展示。
- **帧率与画布（`canvas`）**：仅在诊断台打开或采样期间同时观测 `canvas.app.ticker` 渲染帧率（优先对照 `core.maxFPS` / `core.performanceMode`，无样本时显示“待采样”）与浏览器 `rAF` 主线程帧间隔/尖峰，并在 `core.noCanvas` 模式下给出明确提示；点击“刷新画布扫描”可按需统计各图层置入物、显示对象总数、活跃/模糊滤镜、光源/暗域/视野源、舞台纹理显存与 `TextureLoader` GPU 缓存估算，并附带本机环境基线卡片（延迟、GPU 渲染器、SwiftShader 软件渲染警告、最大纹理尺寸、WebGL2 与性能模式）。
- **Socket 流量（`socket`）**：按通道统计本机收发频次、有界浅层近似体量与单包峰值（最多保留最近活跃的 256 个通道），区分核心通道与模组通道。
- **失败资源（`assets`）**：监听会话内静态元素加载失败（`IMG`、`AUDIO`、`VIDEO`、`LINK`、`SCRIPT`）、`TextureLoader#loadTexture` 与 `Sound#load` 失败及支持的浏览器资源 4xx/5xx 条目（含页面启动早期缓冲条目），按资源类型与规范化路径去重保留最多 200 条（不扫描世界或合集数据库）。
- **深度采样（`sampler`）**：手动开启 15 秒或 30 秒（内部限制 5–60 秒）限时深度采样，到期自动停止；采集窗口内同步 Hook 耗时热点与异步次数、主线程长任务（若浏览器支持 `longtask`）、双路帧时间分位/尖峰与 Socket 突发通道，停止后冻结为不可变报告供查看或导出。

## 行为边界与协作

- **纯本机与只读原则**：不修改世界设置或模组启停状态，不修改 `core.maxFPS` 等核心配置，不向世界数据库持久化历史记录，也不提供跨客户端实时心跳上报或硬件画像遥测。
- **无强依赖**：不依赖任何其他模组。`event-trace` 未启用时自动隐藏跳转按钮；`sidebar-layout` 未启用时仍可通过快捷键与设置菜单使用；未安装或不可读 `lib-wrapper` 时平稳退回纯 `Hooks` 清单。
- **启动早于监视器与异步说明**：模组已标记为 `library` 以优先加载并原地包装早于监视器注册的可写 Hook 回调以计入耗时，但这些早期回调的注册归因仍标为 `pre-monitor`；Hook 耗时仅统计同步主线程执行部分，返回 Promise 的异步回调以“异步”标记提示。
- **导出说明**：在标准浏览器环境下调用 Foundry `saveDataToFile` 下载 `.json` 快照；在剪贴板允许但无文件下载接口的环境中自动回退为剪贴板复制提示。

## 版本记录

### 0.2.1

- 接入 `pnpm`、`fvtt-types-v13` 与全量 `@ts-check` 静态类型检查，并统一使用更安全的 Foundry 全局对象访问检查。

### 0.2.0

- 测量口径与诊断增强：声明 `library: true` 提前加载并原地包装 `pre-monitor` 回调计时；修正 `canvasReady` 阶段跨度并标注异步 Hook 回调；新增 `PIXI Ticker` 与 `rAF` 双路帧率采样及 `idle` 状态；新增 `libWrapper` 注册旁路观察与 `buffered: true` 资源 4xx/5xx 捕获；补充 `TextureLoader` GPU 缓存估算与本机环境基线（延迟、GPU 渲染器、SwiftShader 检测、WebGL2 与最大纹理）。

### 0.1.0

- 初始发布：启动与场景切换瀑布、早期 `Hooks` 归因与零闲置耗时开关、按需画布负载扫描与原生帧率上限对照、Socket 通道流量统计、会话失败静态资源去重记录、15s/30s 限时深度采样与 `schemaVersion: 1` 诊断快照导出。
