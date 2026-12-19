# 桌面打包与 Windows 交付（打包会话专用）

基线 `cfbd236`，最终版本 **0.2.0**，唯一维护者：打包会话。本文只写本会话负责的范围：`apps/client/electron/**`、`apps/client/package.json` 的 `version`/`scripts`/`build`、`scripts/verify-desktop-package.mjs`、本专用文档；渲染层与语言内核不在本文范围内。

## 1. 产物与命名

| 目标 | 配置位置 | 产物名 |
| --- | --- | --- |
| NSIS 安装包 | `build.win.target` + `build.win.artifactName` | `画布-<version>-win-x64.exe` |
| 便携版 | `build.portable.artifactName` | `画布-<version>-win-portable-x64.exe` |

两个名字都带 `x64`，互不覆盖；即使将来加 ia32/arm64 也不会撞名。`appId` = `com.huabu.canvas`，`productName` = `画布`，图标 `build/icon.ico`（16/24/32/48/64/128/256 七档，实测）。

## 2. 构建（本机 Fedora，离线可行）

```bash
cd apps/client
export ELECTRON_CACHE="$HOME/.cache/electron" ELECTRON_BUILDER_CACHE="$HOME/.cache/electron-builder"
pnpm build                                   # prebuild: ensure-vendor 校验 + 中文派生校验 + vite build
pnpm exec electron-builder --win nsis portable --x64 --publish never
```

依赖已验证在本地、不需要联网：

- `electron 33.4.11`、`electron-builder 25.1.8`、`app-builder-bin 5.0.0-alpha.10`
- `~/.cache/electron/electron-v33.4.11-win32-x64.zip`
- `~/.cache/electron-builder/{nsis/nsis-3.0.4.1 (linux/makensis, Bin/makensis.exe), nsis/nsis-resources-3.4.1, winCodeSign/winCodeSign-2.6.0}`
- `wine 11.20 (Staging)`；`unzip 6.00`；`7z`（用于结构校验）

> 2026-10-31 试构建实测：vite 构建 1.91s，electron-builder 走完 `packaging → asar integrity → nsis → portable`，退出码 0，未下载任何东西。**这是 Linux 上产出 Windows 产物，不等于 Windows 已验证。**

## 3. 打包内容硬闸

`build.files` 收窄为 `dist/**/*`、`electron/**/*`、`package.json`，排除 `node_modules/**/*`、`electron/*.test.cjs`、`electron/protocol-selfcheck.cjs`（测试与自检 CLI 留在仓库，不进客户包）。主进程只 require `electron` 与 `node:` 内置模块（`main.cjs`/`preload.cjs` 已核对），渲染层依赖由 vite 打进 `dist/assets`，因此运行期不需要 node_modules。

唯一残留是 workspace 生产依赖 `node_modules/@huabu/shared`（约 7.3KB，主进程不 require）。锁文件受保护，本会话不动 `dependencies`，门禁按白名单容忍它、其它包一律判失败。

硬闸（缺一即不交付）：

1. `dist/` 资源账本（相对路径 + 字节数 + sha256）生成成功，且必含 filmcraft wasm / photocraft wasm / 分片 `parts.txt` / 中文子集字体 / `studios/language.js`；
2. asar 内 `dist/**` 与账本**逐文件哈希一致**，`dist/studios` 条目 > 0；
3. asar 内无非白名单 `node_modules`；
4. 安装包与便携版都通过 PE/NSIS/7z 结构检查，且 `SHA256SUMS.txt` 记录逐文件哈希。

## 4. 校验命令

```bash
# 1) 资源账本（也记录来源 commit）
node scripts/verify-desktop-package.mjs ledger --dist apps/client/dist --out release/resource-ledger-<ver>.json
# 2) asar 与账本逐文件比对（含 studios 硬闸、node_modules 白名单）
node scripts/verify-desktop-package.mjs asar --asar apps/client/release/win-unpacked/resources/app.asar \
  --ledger release/resource-ledger-<ver>.json --json-out release/asar-check-<ver>.json
# 3) Windows 产物结构 + 7z 载荷 + sha256
node scripts/verify-desktop-package.mjs win \
  --exe "apps/client/release/画布-<ver>-win-x64.exe" \
  --exe "apps/client/release/画布-<ver>-win-portable-x64.exe" \
  --json-out release/windows-artifacts-<ver>.json
# 4) 主进程协议自检（真实 asar，Electron 内跑真实请求）
cd apps/client && ./node_modules/.bin/electron electron/protocol-selfcheck.cjs \
  --asar release/win-unpacked/resources/app.asar
```

`protocol-selfcheck.cjs` 的边界：`app.ready` 后注册 `app://huabu`，用 Electron `net.fetch` 打真实请求；**不建 BrowserWindow、不加载页面、不开 CDP、不动 sandbox/contextIsolation/webSecurity、不写文件**。它证明的是「主进程协议 + asar 虚拟文件系统」，不是 Windows GUI。

`--asar` 模式先做完整性核验，再跑协议检查：

1. 从**目标 asar** require `electron/protocol.cjs`、`electron/app-protocol.cjs`（不是仓库副本）；
2. asar 内 electron 运行期模块逐文件 sha256 必须等于仓库、`package.main`/`version` 必须一致、asar 内不得有 `*.test.cjs` / `protocol-selfcheck.cjs` / `selfcheck-rules.cjs`；
3. 任一项不符直接 `exit 1`（这就是「包旧主进程」的拦截点）；
4. 每项检查的通过条件包含 `hasRoot`、`accept-ranges`、`cache-control`、`content-range`、长度与 `fs.stat` 一致、wasm 魔数等，不只看状态码。

`ledger` 账本是 v2：dist 逐文件 + electron 运行期模块 + `package.main/version` + 被打包器剔除的文件清单。

## 5. 桌面协议实现要点

- 决策层 `electron/protocol.cjs`（纯函数）：`app://huabu` 识别、路径归一、根校验、Range 解析、MIME、响应计划；
- IO 层 `electron/app-protocol.cjs`：`createReadStream` 区间读（47MB wasm 不整块进内存）、HEAD 无体、206/416、`realpath` 二次确认（dist 内符号链接指向系统文件会被 403）；
- 导航 `electron/navigation.cjs`：生产页面内只允许 `app://huabu`；`isDev` 仅额外放行精确 `http://localhost:5173` / `http://127.0.0.1:5173`（不做通配，任意其它 http 仍阻止）；
- `electron:dev` 的 IPC 来源同样按上述精确 origin 放行主框架（`frame.parent === null`）；studio iframe 无论 dev/生产都不被信任；生产不放宽任何 http；新窗口/外链只允许 `http(s)` 交系统浏览器，`file/javascript/data/blob/app` 一律拒绝；`will-attach-webview` 直接拒绝；
- IPC `electron/export-grants.cjs`：导出凭证绑定 **工作台代次 token**（每次 `studio:session active=true` 重新发代次）+ `webContents`，一次性消费；`studio:session` 与 `studio:read-export` 都要求可信主框架（`frame.parent === null` 且 `app://huabu`）；下载完成时代次已换/窗口已销毁则不授权并删文件；
- 临时文件：`randomUUID()-净化名` 命名；取消/超限/读回后/关闭工作台/窗口销毁都会回收（读回即删），退出时只清理本次进程登记过的文件，不扫描目录；
- 下载接管必须是**同步** `will-download` 监听器（Electron 只在回调内接受 `setSavePath`，且会递归创建父目录）；导出目录在 `app.whenReady()` 预建，绝不在该回调里 await；
- 关闭确认：`will-prevent-unload` 中只有用户选「仍然关闭」才 `preventDefault()`（Electron 33 语义：preventDefault = 允许卸载）；默认按钮是「继续编辑」，不会自动丢未保存工作；
- 缓存策略：`html` / `parts.txt` / 未带哈希的 `studio-bridge.js` 一律 `no-cache`，`wasm` 与 `assets/*` 长缓存；
- MIME 补齐 `mp4/m4v/mov/webm/mkv/mp3/m4a/aac/wav/ogg/flac/weba/avif`，不再退化成 `application/octet-stream`。

安全基线不变：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity` 未改。

## 6. 客户端连接要求（部署侧前置，不在本会话改动）

- 桌面来源是 `app://huabu`，服务端 CORS 必须精确允许它（`apps/server/app/config.py` 默认值已含；已有部署若显式配 `CORS_ORIGINS` 必须追加，见 `deploy/README.md`）。
- 页面是 secure context（`app:` 注册为 secure）。Chromium 对 `http://localhost` / `127.0.0.1` 视为 potentially trustworthy，可直连；**其它明文 `http://` 局域网地址会按混合内容被拦**。本会话未开 `allowRunningInsecureContent`，也未在本阶段实测 LAN http（需真实另一台主机），因此对客户的建议是：用 HTTPS 域名，或本机/隧道方式暴露 `localhost`。
- 默认地址仍是 `http://localhost:8000`，登录页「服务器设置」可改；UI 由画布会话维护，本会话不改。

## 7. 签名与已知限制

- 无代码签名证书：构建日志明确 `no signing info identified, signing is skipped`。交付话术与发行说明必须写「未签名」，并附 `SHA256SUMS.txt`；不宣称已签名。
- 便携版首次启动要解包到临时目录，比安装版慢；安装版是 per-user、可选安装目录、建桌面/开始菜单快捷方式。
- 未验证：Windows 真机安装/启动/编辑/导出、SmartScreen 行为、真实客户服务器联调；Wine 不作证据。

## 8. 客户上手说明与交付前文案校对

面向客户的中文说明在 `docs/customer-windows-quickstart.md`（安装版/便携版区别、服务器地址与登录、画布操作、免费/付费额度、编辑台语言与导出回存、保存失败与冲突找回、管理员开户/模型配置指引、报障信息、真机确认清单）。最终包构建后需同步更新其「交付目录」里的源码提交号与 sha256。

### 交付前必须按实际 UI 复核的文案点（已按源码核过的部分）

| 项 | 当前结论（源码） | 交付前动作 |
| --- | --- | --- |
| 「运行全部」位置 | `RunBar` 挂在 `TopBar`（`TopBar.tsx:403`）→ **顶栏**，不是底部 | 已在说明改正；最终包打开界面再确认一次 |
| 本机草稿提供条件 | 服务器内容与草稿不一致即提供（`canvas.ts:1320-1326` 注释与 `describeDraftOffer`），**旧基线/空画布也提供** | 已改文案；界面横幅再核对 |
| 自助注册 | 客户端登录页代码里没有注册入口；服务端公开注册默认关闭 | 说明写「本版登录页没有自助注册入口，是否开放由管理员决定」，不承诺以后也不出现 |
| 便携版数据位置 | 登录地址/偏好/草稿跟随 Windows 用户；exe 每次启动解包到临时目录（启动行为），U 盘不携带服务端工程与本机数据 | 已改表格；不再暗示「数据随身带走」 |
| 欠款来源 | 按量文本任务结算补扣可把余额扣成负数（`settlement.py:8`），欠款期间新付费任务被拒；固定价任务余额不足直接 `insufficient_credits`，不会先生成 | 已区分「欠款」与「余额不足」两段 |
| Task2 状态 | 撤销/重做、流程导入导出已提交 `42ebfff` 并进入构建，客户端599项回归通过 | 上手说明按源码更新；最终修复后的实际页面验收仍待浏览器权限恢复，不把源码与测试结论冒充界面验收 |

## 9. Wine 隔离静默探针（有临时写入）与最终检查预案

定位：这是**隔离静默探针，不是只读检查**——它会在临时 `WINEPREFIX` 内解包、安装、卸载真实文件，并已观察到会短暂写宿主桌面（见下方坑 1，探针产生的文件已清理）。可行性已在 prepatch 包上实测。**Wine 不是 Windows 10/11 真机**，GUI 不通过 Wine 启，只能经 CUA 验收；本预案不启动任何 GUI 程序。

### 隔离与依赖

- 前缀：`WINEPREFIX=/tmp/<unique> wine64`，环境 `WINEDEBUG=-all`、`WINEDLLOVERRIDES="mscoree,mshtml="`；**不使用 `~/.wine`**（本次实测后 `~/.wine` mtime 未变）；
- 依赖：`wine 11.20 (Staging)`（自带 32 位 WoW64，NSIS stub 是 x86）、`7z`（解 `$PLUGINSDIR/app-64.7z`）、`/tmp` 需 ≥3GB 余量（本次前缀 1.7G + 载荷/解包约 0.7G）；
- 每条命令 `timeout ≤60s`；只清理本前缀与本次生成的文件。

### 实测数据（2026-10-31，用上一轮 prepatch 包验证流程，不代表最终包）

| 步骤 | 命令 | 结果 |
| --- | --- | --- |
| 前缀创建 | `wineboot --init` | 12s，1.7G；`wine cmd /c ver` → `Windows 10.0.19045`（**Wine 自报版本，不是真机验证**） |
| 静默安装 | `wine 画布-<ver>-win-x64.exe /S` | 5s；落盘 `%LOCALAPPDATA%\Programs\@huabuclient\`（355MB） |
| 安装内容 | `sha256sum resources/app.asar` | 与安装包载荷、构建目录**完全一致**（`c2330572…`） |
| 快捷方式 | Start Menu | `画布.lnk` 生成；卸载注册表项 `HKCU\...\Uninstall\<GUID>` 存在 |
| 静默卸载 | `wine "Uninstall 画布.exe" /S` | 2s 返回，但**异步**：约 8s 后目录、开始菜单项、注册表项才消失 |
| 卸载作用域 | 预置 `%APPDATA%\画布`、`%APPDATA%\@huabuclient` 哨兵 | 卸载后两个目录与哨兵**保留**（`deleteAppDataOnUninstall: false` 生效） |

**同源哈希不需要 Wine**：`7z x` 安装包与便携包各取 `$PLUGINSDIR/app-64.7z`，两者 sha256 相同（本次 `f3225dcf…`），再解出 `resources/app.asar` 与构建目录一致 → 安装版与便携版同源可证。

### 必须注意的两个坑

1. **Desktop 映射泄漏**：Wine 把 `drive_c/users/<user>/Desktop` 指向宿主 `~/桌面`，静默安装会真的在用户桌面写 `画布.lnk` 与 `画布.desktop`（本次已发生，已只删这两个文件）。最终检查前必须先把该映射改到隔离目录，或安装后立刻按「本次新增且只属于画布」清理并核对宿主桌面无残留。
2. **卸载异步**：`/S` 返回不等于完成，必须**有界轮询**（≤30s）确认安装目录为空、开始菜单项与注册表项消失，再判结论。

另外：Wine 控制台输出里的中文可能是编码乱码（如 Registry 的 `����.exe`），以磁盘上的真实文件名/哈希为准，不据此判包坏。

### 最终包检查清单（Wine 隔离静默探针，全部有界）

1. 前缀创建成功、`cmd /c ver` 可运行（仅证明 32 位 stub 能跑）；
2. 安装版 `/S` 安装 → 安装目录存在、`resources/app.asar` 哈希 = 账本/载荷、`dist/studios` 中文资源在其中（可解 asar 抽查）；
3. 便携版只做**解包/载荷哈希**对比，不启动 GUI；
4. 卸载 `/S` → 有界轮询确认安装目录/快捷方式/注册表项清除，AppData 保留符合配置；
5. 全程结束：`wineserver -k`、删前缀、核对宿主桌面与 `~/.wine` 未被改动；
6. 记录为「Wine 隔离静默探针（有临时写入）」：可写文件级/静默交互结论，**不写成** Windows 真机通过；GUI/编辑台/导出回存仍需 CUA 或真机。

## 10. 复现条件

版本号 + Git commit（账本里的 `commit` 字段；账本是按工作区算的，未提交改动不在 commit 里，所以最终包必须在冻结提交之后重建）+ 上列缓存版本 + `integrations/studios/manifest.json` 与语言派生账本的 pin + 产物 sha256。asar 打包顺序与时间戳不追求 bit 级可复现，交付以「同 commit 同账本同哈希」为准。

## 11. 本轮冻结包的实际结论

已从`42ebfff`构建安装版与便携版；56文件哈希、产物结构、相同内层载荷及真实asar协议17项检查通过。桌面专项62项通过。最终Wine静默安装成功，但卸载的严格目录清理检查失败：后续确认程序文件、注册项和Windows快捷方式已删除，留下空目录和Wine生成的Linux桌面项。保留部分通过结论，不能沿用第9节prepatch探针的全通过结论。

浏览器权限在用户重启后仍被工具拒绝，最后返修后的页面验收及Windows真机清单未完成（历史候选包验证证据已归档），不能称最终生产交付完成。
