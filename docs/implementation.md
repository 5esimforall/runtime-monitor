# Runtime Monitor 实现说明

本文规定实现结构、核心数据模型、探针与采样机制、视图结构与验证要求；产品愿景见 [../DESIGN.md](../DESIGN.md)。
目标平台为 Foundry VTT V13，源码依据为 13.351（`client/client.mjs`、`client/game.mjs`、`client/helpers/hooks.mjs`、`client/helpers/localization.mjs`、`client/canvas/board.mjs`、`client/canvas/groups/effects.mjs`、`client/canvas/loader.mjs`、`client/audio/sound.mjs`、`client/helpers/client-settings.mjs`、`client/helpers/interaction/client-keybindings.mjs`、`client/applications/api/application.mjs` 及 `node_modules/socket.io-client/build/esm/socket.js`）。

## 1. 原生 Foundry 13.351 与运行环境约束

Runtime Monitor 坚持纯本机观测、零世界数据库写入与零闲置性能损耗。以下约束直接决定探针边界与数据口径：

| 约束 | 13.351 源码 / 环境依据 | 实现规则 |
| --- | --- | --- |
| 启动阶段存在并发重叠 | `Game#setupGame`（`client/game.mjs:727-791`）在 `setup` 后并发启动 `canvas.initializing = initializeCanvas()` 与 `initializeUI()`、`DocumentSheetConfig.initializeSheets()`、`documentIndex.index()`，最后 `await this.canvas.initializing` 再置 `ready = true` 并调用 `Hooks.callAll("ready")` | 启动瀑布同时记录每条阶段的相对起止时间戳与总墙钟跨度；不把各阶段耗时直接相加当成总启动耗时 |
| 无画布模式会跳过 PIXI 创建 | `Canvas#initialize`（`client/canvas/board.mjs:545`）在 `core.noCanvas` 为真时直接返回，不创建 `canvas.app`；空白场景走 `#drawBlank`（`:1209`） | 画布探测先检查 `game.settings.get("core", "noCanvas")`、`canvas?.initialized` 与 `canvas?.ready`，缺失时返回明确的非画布状态 |
| `Hooks.off` 以引用等值匹配 | `Hooks.events` 只读暴露 `#events`（`client/helpers/hooks.mjs:20-58`）；`Hooks.once` 委托 `Hooks.on`（`:70`）；`Hooks.off(hook, fn)` 传入函数时以 `h.fn === fn` 匹配（`:98`）；`Hooks.call` 遇到回调返回 `false` 立即中止（`:146`） | 在 `Hooks.on` 包装回调时同步包装 `Hooks.off` 做 `(hook, originalFn) -> wrapperFn` 映射，并原样透传回调返回值以保留 `false` 拦截语义 |
| 模块加载顺序早于 `init` | `client/client.mjs` 与 `dist/server/views/view.mjs` 按优先级加载：`foundry.mjs`（2）→ `library` 模组（3/4）→ 游戏系统（5/6）→ 普通模组 `scripts`/`esmodules`（7/8） | 在 `module.json` 中声明 `"library": true` 使监视器先于系统与普通模组加载；顶层安装 `Hooks` 观察器时，对先前已写入 `Hooks.events` 且 `fn` 可写的 `pre-monitor` 回调原地安全包装计时（`dispose()` 还原），并保持 `Hooks.off(hook, originalFn)` 一致性 |
| Socket.IO 事件监听边界 | `game.socket` 为 `socket.io-client` 4.8.1 实例；`Game.connect` 使用 `prependAny` 缓冲事件并于 `activateSocketListeners`（`client/game.mjs:1827`）`offAny`；`socket.js:724, 801` 提供 `onAny` 与 `onAnyOutgoing`（注：不含服务端 ack） | 通过 `onAny` / `onAnyOutgoing` 只读统计进出通道频次与有界浅层体量估算，不改写 `game.socket.emit`；`game.socket` 缺席时（如测试夹具）安全跳过 |
| 渲染帧率与主线程 `rAF` 口径不同 | `Canvas##addListeners`（`client/canvas/board.mjs:1784`）在画布就绪后默认调用 `activateFPSMeter()`；`Canvas#_configurePerformanceMode`（`:843-899`）将 `core.maxFPS` 与 `core.performanceMode` 写入 `canvas.app.ticker.maxFPS`（`MAX` + `60` 档设为 `0` 表示不限），而浏览器 `requestAnimationFrame` 不受 `core.maxFPS` 限速 | 不篡改 `ticker.maxFPS`；打开诊断台或深度采样期间同时观测 `canvas.app.ticker`（优先用于对照 `core.maxFPS`）与浏览器 `rAF`（独立度量主线程帧间隔与尖峰）；无样本时归类为 `"idle"` 而非 `"below-cap"`；关闭窗口且未深度采样时立即停止 `rAF` 与 ticker 监听 |
| 资源加载失败不冒泡全局 `error` | `TextureLoader#load`（`client/canvas/loader.mjs:334-433`）与 `Sound#load`（`client/audio/sound.mjs:334-365`）在内部 `catch` 失败并记录日志，不向 `window` 派发错误；DOM 静态元素失败走 `window` 捕获阶段 `error` | 组合 `window` 捕获阶段静态标签 `error`、对 `TextureLoader.prototype.loadTexture` 与 `Sound.prototype.load` 的透明旁路观察，以及 `PerformanceObserver("resource")`（`buffered: true`，补齐早期 4xx/5xx 资源） |
| `longtask` 属于可选浏览器能力 | `PerformanceObserver` 并非所有引擎都支持 `"longtask"`（Firefox / Safari / jsdom 受限） | 接入前检测 `typeof PerformanceObserver === "function"` 及 `supportedEntryTypes?.includes("longtask")` 并包裹 `try/catch`，仅在采样期间挂载 |
| 快捷键与菜单注册时机 | `game.keybindings.register` 必须在 `init` 中调用（`client/helpers/interaction/client-keybindings.mjs:166` 在 `bindings` 初始化后抛错）；`registerMenu` 支持 `restricted: false`（`client/helpers/client-settings.mjs:185`） | 在 `init` 注册客户端设置、非受限菜单（GM 与玩家均可打开）与默认未绑定快捷键 |
| `libWrapper` 无核心注册表 | Foundry 13.351 核心不含方法包装登记表；`lib-wrapper` 为可选第三方库且仅公开 `register` / `unregister` / `unregister_all` | 适配器在运行时只读探测可读链结构；若对象非回退且 `register` 可写，另通过模块私有 `WeakMap` 旁路观察 `register`/`unregister`/`unregister_all`（于顶层、`libWrapper.Ready` 与 `init` 安装）；冻结或不可读时平稳降级为 `"unreadable"` |

## 2. 目录结构

```
projects/runtime-monitor/
  AGENTS.md  DESIGN.md  README.md  package.json  tsconfig.json
  docs/implementation.md
  types/api.d.ts        公开 API、核心快照与状态模型类型声明
  module/
    module.json  README.md
    scripts/
      constants.mjs   模块 id、默认采样时长、环形容量上限与状态枚举
      models.mjs      纯逻辑：栈归因解析、瀑布构造、Hook/Socket/资源聚合、帧率分类
      snapshot.mjs    纯逻辑：统一 schemaVersion: 1 快照外框与 summary() 投影
      probes.mjs      运行时探针：Hooks 归因与按需计时、Socket 统计、资源失败捕获、可选 libWrapper 只读适配器
      sampler.mjs     限时深度采样状态机（idle/sampling/completed、自动停止定时与结果冻结）
      controller.mjs  RuntimeController：协调瀑布、采样状态、按需画布规模采集与视图刷新
      workbench.mjs   RuntimeMonitorApp（ApplicationV2 自建 DOM、六标签工作台、导出与协同跳转）
      main.mjs        加载即安装早期 Hooks 观察器、init 注册菜单/快捷键、ready 暴露 api 与注册动作
    styles/
      runtime-monitor.css  工作台布局与组件样式，颜色只取 Bifrost `--bf-*` 令牌
      shared/theme.css     Bifrost 共享灰紫主题（由 tools/sync-shared.mjs 生成）
    lang/en.json  lang/cn.json
  tests/              models、snapshot、sampler 纯逻辑，probes、workbench 的 jsdom 夹具与样式约束测试
  tools/              check-lang.mjs、语法检查、共享主题同步与打包脚本
```

`module.json`：id `runtime-monitor`，标题 `Runtime Monitor · 运行态监视器`，版本 `0.2.0`，`"library": true`，兼容 `minimum 13 / verified 13.351 / maximum 13`，**不声明任何 `requires`**。语言映射沿用工作区惯例（`en` 与 `cn`/`zh`/`zh-CN`/`zh-Hans` 指向 `lang/cn.json`），本地化键前缀为 `RUNTIMEMONITOR.`。

## 3. 领域术语

| 术语 | 含义 |
| --- | --- |
| 阶段跨度（phase span） | 一次启动或场景切换中某个生命节点的耗时区间，含名称、相对起止毫秒数与是否并发标志 |
| 瀑布记录（waterfall run） | 单次 `boot` 或 `scene` 切换的完整阶段列表及该窗口内按模组聚合的 Hook 耗时 |
| Hook 归因（hook attribution） | 将已注册 Hook 回调绑定到 `moduleId`、核心或系统的过程；来源分为 `stack`、`pre-monitor` 与 `unknown` |
| 竞争入口（contended entry） | 注册了至少 2 个回调或跨越至少 2 个模组的 Hook，或存在多层包装的方法目标 |
| 采样会话（sampling session） | 用户手动触发的限时深度采样周期（15 秒或 30 秒，硬上限 60 秒），到期自动冻结为不可变报告 |
| 通道统计（channel stat） | 按 Socket 事件名聚合的本机收发次数、近似字节量、单包峰值与最近活跃时间 |
| 失败资源记录（failed asset record） | 会话内加载失败的静态资源 URL（按类型与规范化路径去重），附失败次数与触发场景 |
| 画布负载快照（canvas load summary） | 按需扫描得到的各图层置入物数量、通用显示对象数、活跃滤镜数、光源/视野源数与近似纹理显存 |
| 诊断快照（diagnostic snapshot） | 符合跨模组 `schemaVersion: 1` 规范的自包含 JSON 报告，用于 GM/玩家离线共享或对比 |
| 目标定位（focus target） | 外部或内部打开工作台时传入的聚焦条件 `{ tab?, moduleId?, hookName? }` |

## 4. 核心数据模型（`models.mjs` 与 `snapshot.mjs`）

### 瀑布记录（`WaterfallRun`）

保留 1 条 `boot` 记录与最近最多 10 条 `scene` 切换记录（环形缓冲）：

```js
{
  id: "boot" | "scene-1",
  kind: "boot" | "scene",
  sceneId: string | null,
  sceneName: string | null,
  startedAt: number,          // performance.now() 基准偏移或 Unix ms
  finishedAt: number | null,
  totalMs: number | null,     // 墙钟总跨度
  phases: [
    { name: "init" | "i18nInit" | "setup" | "canvasInit" | "loadTextures" | "canvasDraw" | "canvasReady" | "ready" | "canvasTearDown",
      startMs: number, endMs: number | null, durationMs: number | null, concurrent: boolean }
  ],
  moduleHooks: [
    { moduleId: string, hookCount: number, asyncCount: number, totalMs: number, maxMs: number }
  ]
}
```

### Hook 挂载与可选包装链模型

- `HookEntryRecord`：`{ hookName, id, fnName, once, order, moduleId, attributionSource: "stack" | "pre-monitor" | "unknown", calls, asyncCalls, totalMs, maxMs }`。
- `HookGroupSummary`：按 `hookName` 汇总 `{ hookName, count, moduleCount, contended, totalMs, maxMs, entries }`。当 `moduleIds.size > 1` 或 `entries.length > 1` 时标记为竞争候选（视图支持筛选“多模组竞争”或“多回调”）。
- `WrapperProbeResult`：外部 `libWrapper` 只读探针及非侵入注册观察器输出经 `normalizeWrapperProbe(raw)` 归一化为 `{ state: "ok" | "absent" | "unreadable", chains: [{ target, contended, wrappers: [{ moduleId, mode, order }] }] }`。任何字段异常或冻结不可写只产生 `"unreadable"`，绝不抛出未捕获异常。

### 帧率、长任务、通用画布负载与环境基线

- **帧率与帧时间分类**（滚动窗口最近 120 帧）：
  - 优先采集 `canvas.app.ticker` 帧间隔（`source: "ticker"`）与 `core.maxFPS` / `core.performanceMode`（与 `Canvas#_configurePerformanceMode` 规则一致：`mode === MAX && fps === 60` 时有效上限为 `0` 表示不限）对照；缺失 ticker 时退回 `rAF`（`source: "raf"`）。同时基于 `rAF` 间隔独立输出 `mainThreadP95Ms`、`mainThreadMaxMs` 与 `mainThreadSpikes`。
  - 状态枚举：`no-canvas`、`idle`（画布可用但尚无帧样本，不误报 `warn`）、`uncapped`、`capped`（均值接近有效上限且无明显尖峰）、`below-cap`（均值低于上限或存在 > 2× 目标帧间隔的掉帧尖峰）。
  - 产出 `{ active, source, fpsAvg, fpsMin, p95FrameMs, maxFrameMs, dropSpikes, mainThreadP95Ms, mainThreadMaxMs, mainThreadSpikes, capFps, performanceMode, capStatus }`。
- **画布对象概览**（仅在打开画布标签、点击刷新或生成快照时按需遍历，不在每帧执行）：
  - `{ available, reason, sceneId, sceneName, layerPlaceables, totalPlaceables, displayObjects, activeFilters, blurFilters, lightSources, darknessSources, visionSources, approxTextureMemoryBytes, cacheTextureMemoryBytes }`。
  - `displayObjects` 与 `activeFilters` 通过深度优先非递归栈遍历 `canvas.stage` 子节点计数获得，无任何第三方特效模组特判；同时并行读取 Foundry 原生 `TextureLoader.approximateTotalMemoryUsage` 作为 `cacheTextureMemoryBytes`。
- **本机环境基线**（`ClientEnvironmentSummary`）：
  - 只读读取 `game.time.averageLatency`、既有 WebGL 上下文渲染器名称（复用 `SupportDetails.getWebGLRendererInfo` 或 `WEBGL_debug_renderer_info`）、`MAX_TEXTURE_SIZE`、`canvas.supported.webGL2`、SwiftShader / `hardwareAccel` 软件渲染标志、性能模式、帧率上限、视口与 DPR（绝不新建临时 `<canvas>`）。

### Socket 通道统计与有界体量估算

- 按 `channel` 归一化为 `{ channel, scope: "core" | "module" | "other", moduleId, inCount, outCount, inBytesEst, outBytesEst, maxPayloadEst, lastSeenAt }`，通道数上限 `256`（超出按最久未活跃淘汰）。
- `estimatePayloadBytes(args)` 采用深度上限 4、节点预算上限 64、带 `WeakSet` 环检测的轻量估算器估算大致字节量，避免对 Foundry 大型文档包执行 `JSON.stringify` 卡死主线程。

### 失败静态资源清单

- 按 `${kind}:${normalizedUrl}` 去重，上限 `200` 条：
  `{ url, kind: "texture" | "audio" | "media" | "script" | "style" | "other", count, firstAt, lastAt, sceneId, sceneName, sourceHint, reason }`。
- URL 归一化去掉 Foundry `getCacheBustURL` 附带的随机查询参数以便合并同源失败；若为同源本地路径则保留相对路径以保护宿主地址隐私。

### 统一快照外框（`snapshot.mjs`）

`snapshot()` 与工作台一键导出共用统一外框，与 `event-trace`、`rule-lens` 保持一致：

```js
{
  schemaVersion: 1,
  producer: "runtime-monitor",
  moduleVersion,
  exportedAt,       // ISO 8601 UTC 字符串
  foundryVersion,   // game.version
  systemId,         // game.system.id
  worldId,          // game.world.id
  userRole,         // 当前用户角色名称（如 GAMEMASTER / PLAYER）
  data: {
    summary,
    environment,    // 本机延迟、GPU 渲染器、最大纹理、WebGL2 与软件渲染检测
    activeModules,  // [{ id, title, version }]
    waterfall,      // { boot, scenes }
    hooks,          // 聚合后的 Hook 清单与耗时排行（受条数上限保护）
    wrappers,       // { state, chains }
    canvas,         // 帧率摘要 + 最新一次按需画布负载快照
    socketChannels, // 按频次/体量排序的通道清单
    failedAssets,   // 会话失败资源清单
    lastSampling,   // 最近一次深度采样报告（无则为 null）
    moduleErrors    // 按模组归因的轻量化报错计数（来自 Hooks "error" 与全局错误）
  }
}
```

`summary()` 同步返回轻量投影（不触发画布全树遍历与大数组拷贝）：
`{ status: "ok" | "warn", readyMs, lastSceneSwitchMs, latencyMs, fpsAvg, capFps, capStatus, activeModules, hookCount, contendedHooks, failedAssets, socketEventsTotal, sampling: { state, remainingMs }, errorModuleCount }`（当存在失败资源、模块错误、`capStatus === "below-cap"` 或软件 WebGL 渲染时标为 `"warn"`，空闲未采样 `"idle"` 保持 `"ok"`）。

## 5. 探针、采样状态机与零闲置开销

### 低开销探针管线（`probes.mjs`）

1. **Hooks 归因与按需计时**：
   - 在脚本加载阶段包装 `Hooks.on`、`Hooks.off`、`Hooks.call`、`Hooks.callAll`（在 `Hooks` 原生静态方法之上），并对此前已写入 `Hooks.events` 且 `fn` 可写的 `pre-monitor` 条目原地安全包装计时（`dispose()` 还原）。
   - `Hooks.on(hook, fn, options)` 仅在注册瞬间解析一次 `new Error().stack`，提取首个命中 `/modules/<id>/` 或 `/systems/<id>/` 的栈帧记录归因；同时为回调建立轻量包装器，记录 `(hook, originalFn) -> wrapperFn` 的一对多列表以便 `Hooks.off(hook, originalFn)` 精准移除。
   - **零闲置耗时开关与异步标记**：包装器内部仅判断单个布尔标志 `isMeasuringHooks()`；处于 `boot`、`scene` 切换或 `sampling` 阶段时用 `performance.now()` 记录同步主线程耗时，通过同步 `isThenable(result)` 标记 `asyncCalls`（不向返回 Promise 附加 `.then()`/`.finally()` 以免改变未捕获拒绝语义），其余时间直接透传 `fn.apply(this, args)` 并返回原始值。
   - `Hooks.call` / `Hooks.callAll` 仅在阶段标记或 `sampling` 激活时统计整个 `hookName` 的总耗时，并通知控制器在所有监听器完成后关闭 `init`、`canvasReady` 与 `ready` 阶段跨度。
2. **Socket 旁路观察**：
   - 若 `game.socket?.onAny` 与 `onAnyOutgoing` 可用，在初始化后挂载轻量监听器更新频道计数器；`sampling` 激活期间额外向当前采样会话写入窗口内增量与单包峰值。
3. **失败静态资源捕获**：
   - `window.addEventListener("error", onResourceError, true)` 过滤 `IMG`、`AUDIO`、`VIDEO`、`LINK`、`SCRIPT` 元素的加载失败；
   - 对 `foundry.canvas?.TextureLoader?.prototype?.loadTexture` 与 `foundry.audio?.Sound?.prototype?.load` 安装透明只读包装：不改变参数、返回值与抛错，仅在返回空值/抛错或 `sound.failed === true` 时登记失败 URL 与当前 `canvas.scene` 上下文；
   - 浏览器支持 `PerformanceObserver` 的 `resource` 条目且暴露 `responseStatus >= 400` 时作为补充（启用 `buffered: true` 并带特征探测与去重）。
4. **局部错误计数与 `libWrapper` 注册观察**：
   - 监听 `Hooks.on("error", ...)` 统计按模组归因的异常次数（不保留完整堆栈历史，完整历史由 `event-trace` 承担）。
   - `installLibWrapperObserver()` 在顶层、`libWrapper.Ready` 与 `init` 检查 `globalThis.libWrapper`（非回退且 `register` 可写时），以模块私有 `WeakMap` 旁路记录 `register` / `unregister` / `unregister_all` 调用；`readLibWrapperChains()` 优先读取公开链接口与该观察器记录并经 `normalizeWrapperProbe` 校验，对象冻结或不可读时平稳退回 `"unreadable"`。

### 限时深度采样状态机（`sampler.mjs`）

- 状态枚举：`idle` → `sampling` → `completed`（再次启动进入新 `sampling`，支持手动提前停止）。
- 预设时长：`15_000` ms 或 `30_000` ms，内部归一化限制在 `[5_000, 60_000]` ms；启动时必然登记单一防忘关 `setTimeout` 定时器。
- **采样期间开启、结束即停的能力**：
  - 打开 `isMeasuringHooks()` 细粒度计时；
  - 若 `PerformanceObserver.supportedEntryTypes?.includes("longtask")`，临时启用 `longtask` 观察器（上限 100 条），结束立即 `disconnect()`；
  - 确保 `canvas.app.ticker` 与 `rAF` 双路帧间隔采样运行，统计窗口内主画面 `p95FrameMs`/`maxFrameMs`/`dropSpikes` 及主线程 `mainThreadP95Ms`/`mainThreadMaxMs`；若工作台窗口未打开，结束即停止两路循环；
  - 记录窗口起止期间各 Socket 频道的增量频次与峰值体量。
- 到期自动停止或手动 `stop()` 时：清除定时器、断开 `longtask` 观察器、生成不可变的 `lastReport`（保留 Top N Hook 热点、异步调用计数、双路帧时间分位、长任务与 Socket 突发榜）、通知控制器刷新工作台视图。

## 6. 工作台视图与交互（`workbench.mjs`）

`RuntimeMonitorApp` 继承 `foundry.applications.api.ApplicationV2`（窗口 id `runtime-monitor-workbench`，单例，可调整尺寸，默认约 `760 × 580`），实现 `_renderHTML` 与 `_replaceHTML` 直接构建 DOM，不使用 Handlebars 模板，以便在 `jsdom` 中完整验证交互与焦点行为。

### 结构与行为

- **顶部状态与操作条**（跨标签常驻）：
  - 本机健康指示（含空闲 `-- FPS`、服务端延迟与启动耗时）与当前 `moduleId` / `hookName` 过滤标签（可一键清除）；
  - 限时采样控制：15 秒 / 30 秒启动按钮，采样中显示实时倒计时与“立即停止”；
  - “导出快照 JSON”按钮：调用 `snapshot.mjs` 构建 `schemaVersion: 1` 对象并触发 `foundry.utils.saveDataToFile`（测试或非浏览器下载环境回退为可复制提示）。
- **六个观测标签**：
  - `startup`（启动瀑布）：展示 `boot` 与最近场景切换阶段条（含非零 `canvasReady` 钩子链跨度），以及按模组累计同步 Hook 耗时表与异步标记；点击模组行可筛选 `hooks` 标签或按需跳转到 `event-trace`。
  - `hooks`（代码接管）：展示 `Hooks` 清单（含 `pre-monitor`、`once`、`async`、顺序与竞争高亮）及可选 `libWrapper` 包装链区；支持按 Hook、模组或“仅看竞争入口”筛选。
  - `canvas`（帧率与画布）：展示帧率来源（`PIXI Ticker` / `浏览器 rAF`）、实时 FPS、主线程 P95/最大帧间隔、与 `core.maxFPS`/`core.performanceMode` 的对比结论（含 `idle` 与 `core.noCanvas` 提示），按图层置入物、总显示对象、活跃/模糊滤镜、光源/视野源、舞台纹理显存估算与 `TextureLoader` GPU 缓存估算，以及本机环境基线卡片（延迟、GPU 渲染器、SwiftShader 警告、最大纹理、WebGL2 与性能模式）；提供“刷新画布扫描”按钮，不自动每帧遍历场景树。
  - `socket`（Socket 流量）：区分核心通道与模组通道，按收发频次、近似体量与单包峰值排序；点击模组通道可定位到对应模组筛选。
  - `assets`（失败资源）：列出会话内去重后的失败静态资源 URL、类型、次数、时间与触发场景，支持按类型筛选与复制路径。
  - `sampler`（深度采样）：展示最近一次完成或正在进行的深度采样明细（同步 Hook 耗时热点与异步标记、长任务阻塞、帧时间尖峰与 Socket 突发排行）及快捷导出入口。
- **刷新与焦点**：窗口打开期间每 `500ms` 节流刷新动态读数（帧率、倒计时、Socket 增量），关闭窗口（`close`）立即停止定时刷新与空闲帧采样；重绘时依据 `data-focus-key` 恢复当前控件焦点，搜索框在 `Esc` 时先清空查询再交由 Foundry 关闭窗口。
- **界面主题**：工作台与工作区其他模组共用 Bifrost 的 `theme.css`（见 [Bifrost 界面主题](../../bifrost/README.md#界面主题)）。`pnpm run sync:shared` 把它同步到 `module/styles/shared/theme.css`，清单在 `runtime-monitor.css` 之前加载；窗口根节点添加 `bifrost-theme`，由共享主题绘制外框、标题栏、原生下拉菜单与 Foundry 原生控件，并按所在宿主的 `--color-scheme` 跟随浅色或深色界面。`runtime-monitor.css` 只描述布局与组件：健康指示、帧率上限、竞争与异步徽章、提示横幅、对端跳转与停止采样按钮分别使用 `--bf-success`、`--bf-warning`、`--bf-info`、`--bf-danger` 的文字色、12% 浅底与 45% 描边；标签页选中态由 `aria-selected` 表达，筛选药丸的开关态由 `aria-pressed` 表达；键盘焦点使用 `--bf-focus` 轮廓。

## 7. 公开 API 与低耦合协作（`main.mjs`）

### 入口与权限

- 所有生命周期能力均为客户端本地行为，不写入世界或用户数据库：
  - `game.settings.register("runtime-monitor", "defaultSampleSeconds", { scope: "client", config: true, ... })`（可选 15 / 30）；
  - `game.settings.registerMenu("runtime-monitor", "workbench", { restricted: false, type: RuntimeMonitorApp, ... })`（GM 与玩家均可打开本机诊断台）；
  - `game.keybindings.register("runtime-monitor", "open", { restricted: false, editable: [], onDown: ... })`。

### `game.modules.get("runtime-monitor").api`（在 `ready` 时暴露）

| 成员 | 签名与行为 |
| --- | --- |
| `open(focus?)` | 打开或聚焦单例工作台；`focus` 支持 `{ tab?, moduleId?, hookName? }`。`tab` 取值为 `"startup"` \| `"hooks"` \| `"canvas"` \| `"socket"` \| `"assets"` \| `"sampler"`；省略 `tab` 但传入 `hookName` 或 `moduleId` 时默认切到 `"hooks"` 并预填筛选；未知 `tab` 回退 `"startup"` |
| `snapshot()` | 同步返回完整的 `schemaVersion: 1` 诊断快照对象，同时按需采集一次当前画布负载摘要 |
| `summary()` | 同步返回轻量健康摘要对象，不触发高开销全舞台遍历 |

### 跨模组零依赖协作约定

- **注册 `sidebar-layout` 动作**：在 `ready` 中检查 `game.modules.get("sidebar-layout")?.active && typeof sidebarLayout.api?.registerAction === "function"`，注册 `id: "runtime-monitor.open"`（不传 `visible` 限制，使所有客户端均可将其放入侧栏）；未启用 `sidebar-layout` 时跳过，快捷键与设置菜单保持可用。
- **跳转到 `event-trace`**：当工作台聚焦于某 `moduleId`（或显示模组异常计数）时，仅在 `game.modules.get("event-trace")?.active && typeof eventTrace.api?.open === "function"` 成立时渲染“在 Event Trace 中查看事件”按钮，点击后调用 `eventTrace.api.open({ moduleId })`；`event-trace` 缺席时静默隐藏该按钮。
- **接收 `chat-lens` / `event-trace` 跳转**：对端模组在检测到 `runtime-monitor` 激活且 `api?.open` 存在时，可通过 `api.open({ moduleId })` 或 `api.open({ tab: "hooks", hookName })` 跳转过来；本模组不修改任何聊天卡片或侧栏 DOM，也不向 `getChatMessageContextOptions` 注入多余菜单项。
- **与 `quick-fps`、`mod-manager`、`rule-lens` 共存**：`quick-fps` 仅修改原生 `core.maxFPS`，本模组直接读取原生 `core.maxFPS` 与 `core.performanceMode`，无需探测 `quick-fps`；`mod-manager` 负责静态依赖管理，本模组不声明对其依赖也不假设其私有 API；`rule-lens` 专注于规则与可见性解释，与本模组共享 `schemaVersion: 1` 快照外框约定以支持联合离线诊断。

## 8. 测试要求

使用 `node --test` 与 `jsdom`，不依赖真实 Foundry 运行时即可验证核心逻辑与 DOM：

| 测试文件 | 覆盖重点 |
| --- | --- |
| `models.test.mjs` | 栈帧归因解析（`/modules/<id>/`、`/systems/<id>/`、未知回退）；并发阶段瀑布计算与异步计数；Hook 竞争判定；有界字节估算器；失败资源 URL 规范化去重与容量上限；`idle` / `ticker` / `rAF` 帧率分类、`TextureLoader` 缓存字段与 `ClientEnvironment` 归一化 |
| `snapshot.test.mjs` | `schemaVersion: 1` 快照外框（含 `data.environment`）全部必选字段与类型；`summary()` 轻量字段（`idle` 不误报 `warn`，SwiftShader 触发 `warn`）；`open(focus)` 参数归一化 |
| `sampler.test.mjs` | `idle -> sampling -> completed` 状态转换；15s/30s 定时器自动停止与边界钳位；提前手动停止清理定时器；`longtask`、双路帧采样与 `canvasReady` 跨度计算 |
| `probes.test.mjs` | `Hooks.on`/`once`/`off(hook, id)`/`off(hook, fn)` 兼容与 `Hooks.call` 返回 `false` 中断保持；`pre-monitor` 回调原地计时与还原；异步 Hook 仅标记不吞异常；Socket `onAny`/`onAnyOutgoing` 计数；DOM 捕获资源错误、`TextureLoader`/`Sound` 失败及 `buffered: true` 资源 404；`libWrapper` 缺席、公开 API、旁路注册观察与冻结不可读回退 |
| `workbench.test.mjs` | `ApplicationV2` 夹具下六标签渲染与切换；`-- FPS` 空闲提示、环境基线卡片与 SwiftShader 警告；`focus` 预填筛选；采样按钮与倒计时刷新；`core.noCanvas` 提示；`event-trace` 跳转按激活状态显隐；`sidebar-layout` 动作注册与缺失回退；`libWrapper.Ready` 观察渲染；`Esc` 与焦点恢复 |

`npm run check` 验证 `en.json` 与 `cn.json` 键集一致、脚本所用键全覆盖、全部 `.mjs` 文件语法检查以及 `tsc --noEmit` 类型检查。

隔离实机验证重点（通过工作区 `tools/fvtt-dev.mjs --link runtime-monitor` 在独立测试世界副本运行）：
- 以 GM 与普通玩家身份分别登录，验证均可打开本机诊断台并导出合法的 `schemaVersion: 1` JSON 快照。
- 对比 100+ 模组重度世界下的启动瀑布与切场景耗时，验证顶层 `pre-monitor` 与 `init` 后 `Hooks` 归因正确，且已加载模组的 `Hooks.off` 卸载与 `false` 拦截不出错。
- 切换 `core.maxFPS`（如 30 / 60）及性能模式，验证帧率对比结论与 `core.noCanvas` 提示准确。
- 触发真实丢失贴图与音频，验证不扫描数据库即可捕获并按场景上下文记录；运行 15 秒深度采样并观察自动停止与停止后无残留性能开销。

## 9. 当前边界

- 仅支持 Foundry VTT V13（基于 13.351 源码设计），不兼容 V12 及更早版本。
- 纯本机观测：不提供玩家端向 GM 端的跨端实时状态同步与硬件画像上报；玩家侧排查依赖其本地打开工作台或导出 JSON 快照分享给 GM。
- 早于 `runtime-monitor` ES 模块顶层代码执行前注册的 Hook 回调（主要为核心自身或更早加载的库模块）归因标记为 `pre-monitor`；当 `entry.fn` 可写时可记录其执行耗时，但无法补抓历史注册调用栈。`libWrapper` 包装链在 `globalThis.libWrapper` 对象可写且非回退时记录注册与注销链；若对象被冻结或无可读接口，则保持仅展示原生 `Hooks` 清单并提示使用 `libWrapper` 设置面板。
- 不扫描世界或合集数据库中的引用路径，不写入世界数据库，不包含任何第三方特效/自动化模组或具体游戏系统的规则逻辑。
