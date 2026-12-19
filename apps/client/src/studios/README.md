# 内置创作工作台（图像编辑台 / 视频剪辑台）

本目录是**本项目内置**的图像/视频工作台集成层。它们不是外链，也不是假界面：
iframe 里跑的是固定上游版本的 WebAssembly **中文增强派生构建**，产物放在
`apps/client/public/studios/`；上游 commit、release zip sha256、我们的源码补丁、
字体来源与每个产物的 sha256 全部钉死并可校验（`integrations/studios/language/`）。

为什么需要派生构建：两套上游的界面字符串目录本身自带简体中文（22 / 12 种语言），
但官方 Web 产物没有简体中文字形（PhotoCraft 的界面只读系统字体，浏览器里不存在；
FilmCraft 会直接拒绝切中文），FilmCraft 的 Web 版另外没有偏好持久化。
派生构建只改这一件事，不碰上游的编辑/渲染逻辑。

| 模块 | 上游 | 版本 | 许可 | 位置 |
|---|---|---|---|---|
| 图像编辑台 | [PhotoCraft](https://github.com/storytold/photocraft) | 0.17.0（commit b8c3f3aa…）+ 中文补丁 | MIT OR Apache-2.0 · 字体 OFL-1.1 | `public/studios/photocraft/` |
| 视频剪辑台 | [FilmCraft](https://github.com/storytold/filmcraft) | 0.14.0（commit a2d8e9ce…）+ 中文补丁 | MIT OR Apache-2.0 · 字体 OFL-1.1 | `public/studios/filmcraft/` |

## 结构

```
types.ts                 对外契约（StudioSeed / StudioExportArtifact / StudioHostProps）
bridge/protocol.ts       频道、协议版本、结构校验、origin 策略、体积闸门
bridge/rpc.ts            宿主侧 RPC（source / origin / id 三重校验、超时、清理）
media/files.ts           文件名清洗、MIME 白名单、体积上限、ObjectURL 登记簿
resources/registry.ts    钉死的版本 / sha256 / 许可 / 上游限制文案
resources/availability.ts 入口探测；缺资源→明确报缺，不渲染 iframe
host/StudioHost.tsx      宿主壳（加载、错误、重试、能力徽章、导出回存、未保存提示、署名）
host/StudioLauncher.tsx  画布素材 → 工作台会话的胶水（外层只需给 loadAssetBlob/onExported）
photocraft/PhotoStudio.tsx  + photoBridge.ts（页内适配器真身）
filmcraft/FilmStudio.tsx    + filmBridge.ts（页内桥接真身）
__tests__/               协议 / RPC / 媒体 / 两个桥接 / 宿主 UI 的回归用例
__fixtures__/            tiny.png、tiny.mp4（纯合成测试信号，无版权素材）
```

## 能力边界（不粉饰）

- **图像编辑台**：上游 Web 版没有控制/命令 API，因此只做「合成 drop 注入素材」+「导出捕获」
  （包装 `URL.createObjectURL` 与 `<a download>`）。编辑动作必须用户在画布上完成。
- **视频剪辑台**：上游 Web 版暴露 `window.filmcraft`，因此可以 `importFiles` 送素材、
  `execute('file.exportMedia')` 触发导出、`readFile()` 取回字节、列举/读取虚拟文件。
- 上游缺什么，界面就写什么；没有对应能力时不渲染按钮。

## 加载异常排查（不是"已知 WebGPU 缺陷"）

- 2026-10-31 的"PhotoCraft 一直 Loading"根因是官方 zip 的 `app/snippets/…` 缺镜像（404），
  由 `integrations/studios/apply-shims.mjs` 修复；修复后**默认自动模式**即可启动、导入并真菜单导出。
- 宿主仍保留 25 秒看门狗与「WebGL2 / CPU」切换（上游官方 URL 参数 `?webgl` / `?cpu`，选择会记住），
  定位是**资源已就绪却仍不出画面时的排查入口**；启动期脚本错误会转成 `notice(error)` 直接进失败态，
  不会出现"无限 Loading 却没有任何提示"。
- 视频台新会话带 `?empty` 跳过内置 demo 工程；不再加 `norecover`/`fresh`，
  FilmCraft 会自动恢复上次未保存的工程与 OPFS 媒体（关闭重开接着上次进度）；
  导出走后端 `/api/upload/video`，`/exports/` 之外的路径不会被当成导出产物。

## 资源与构建

```bash
node integrations/studios/fetch-vendor.mjs --install   # 下载并校验官方 zip → public/studios/
node integrations/studios/fetch-vendor.mjs --verify    # 逐文件 sha256 与 pins 比对
node integrations/studios/build-bridges.mjs            # TS 桥接 → public/**/studio-bridge.js
node integrations/studios/build-bridges.mjs --check    # 生成物是否与源码同步
node integrations/studios/language/build-derived.mjs --app both   # 中文界面派生构建（需 Rust wasm 工具链）
node integrations/studios/language/install-derived.mjs --verify    # 派生产物与账本比对
```

`public/studios/.gitignore` 忽略两套上游二进制产物，只保留
`studio.html`、`studio-bridge.js`、`VENDOR.json` 与说明文档；大体积资源靠 `--install` 重建。

## 界面语言（默认简体中文）

- **唯一事实来源**：`src/studios/language.ts`。手动偏好键 `huabu.studio.language.<photo|film>`，
  只有用户在宿主里明确选过才有值；没有它一律 `zh-CN`（不看 `navigator.language`，
  也不接受旧上游文档里的 `auto` / `system` / `en`）。只暴露「简体中文 / English」两个值。
- **写的是内核自己的偏好文档**，不是 DOM 覆盖：PhotoCraft 的 `photocraft.preferences`
  的 `interface.language`（`zh-hans`/`en`），FilmCraft 的 `filmcraft.preferences` 的
  `general.interfaceLanguage`（`zh-cn`/`en`）。合并写入，用户其它编辑设置原样保留。
- **三条时序**：① `studio.html` 在加载 wasm 前预置语言（内核第一帧就是中文）；
  ② 宿主握手后用桥接 `language.set` 再确认一次；③ 用户在内核自己的设置面板里改语言时，
  宿主每 2 秒比对 `language.get`，发现变化就记进手动键——所以不会被下次启动又改回中文。
- **切换不重载**：`language.set` 走内核的偏好通道（PhotoCraft 是本项目派生构建新增的
  `photocraft.language.request` 请求键 → 内核自己的 `prefs.set`；FilmCraft 直接
  `window.filmcraft.request('prefs.set', …)`），打开的工程与素材不丢。
- **字形**：上游官方 Web 产物没有简体中文字形（PhotoCraft 的 UI 只读系统字体、FilmCraft 会直接拒绝切中文）。
  中文界面由可复现的派生构建提供，见 `integrations/studios/language/README.md`：
  PhotoCraft 把字体作为站点静态文件按需加载，FilmCraft 内嵌子集；覆盖范围是「全部界面译文 + GB2312」，
  超纲生僻字仍是缺字方框（这条边界写在 `resources/registry.ts` 的限制列表里，界面可见）。

## 测试

```bash
cd apps/client && ./node_modules/.bin/vitest run src/studios
```

覆盖：协议结构校验、origin/source/id 三重校验、超时与清理、文件名清洗与体积闸门、
ObjectURL 回收、合成 drop 的事件序列与坐标、导出捕获去重、FilmCraft 导出/回存路径、
宿主在「资源缺失 / 失败 / 就绪 / 回存失败 / 无回存回调」各状态下的行为。

## 许可与商标

上游代码与资源为 MIT OR Apache-2.0，包内 `NOTICE`、`LICENSE-MIT`、`LICENSE-APACHE`、
`ATTRIBUTION.md` 原样保留。ArtCraft / PhotoCraft / FilmCraft 名称与标识是上游商标，
不随代码许可授权；本项目的修改版界面里使用「图像编辑台 / 视频剪辑台」作为模块名，
并在页脚保留上游产品名、仓库与许可的准确署名。
