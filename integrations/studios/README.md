# integrations/studios — 内嵌工作室内核的取包器

`apps/client/public/studios/` 下那两套体积巨大的上游 Web 发行包**不进版本库**。这个目录是它们的可复现来源：一份 pins 清单 + 一个零依赖 Node 脚本。

```
integrations/studios/
├── manifest.json       # pins：repo / tag / commit / asset / zip sha256 / 目标目录 / 保留文件
├── fetch-vendor.mjs    # 取包 → 校验 → 解包 → 生成 VENDOR.json（Node >= 22，零依赖）
├── README.md
└── .cache/             # 下载缓存（已 gitignore），默认 integrations/studios/.cache
```

## 为什么公共目录放解包产物

`apps/client/public/` 是 Vite 的静态根，构建时原样拷贝进 `dist/`。上游这两套包是**已经构建好的 WASM 应用**（Rust + wasm-bindgen + eframe），我们没有任何办法在构建期重新生成它们：

- 内嵌的宿主页是我们自己的 `studios/<app>/studio.html`（加载官方发行包 + `studio-bridge.js`）；上游自带的 `index.html` 原样保留，供对照与排查。宿主页必须与主页面**同源**：桥接是 `postMessage`，PhotoCraft 的素材注入/导出捕获还依赖同源 DOM。
- 所以它们必须是「站点静态资源」，只能落在 `public/` 下。
- 但它们同时是 56 MiB 的二进制，进 git 会让 clone / CI 缓存 / code review 全部变慢，因此：**放 public、忽略 git、用脚本取**。

### 关于 COOP/COEP（按上游实际文档，不是我们的猜测）

这两个发行包**都不需要**跨源隔离头：

- PhotoCraft `HOSTING.md` 明确写了 "PhotoCraft doesn't use `SharedArrayBuffer`, so it doesn't need `Cross-Origin-Opener-Policy` or `Cross-Origin-Embedder-Policy`"。
- FilmCraft `docs/web.md` 说 wasm 线程需要「cross-origin isolated page **且** 带 atomics 的 wasm 构建」，而官方 release 是**单线程**构建，所以同样不需要隔离；`filmcraft.info()` 只是把 `crossOriginIsolated` 报出来，方便将来线程版本自行选择。

真正的要求只有两条：`.wasm` 以 `application/wasm` 提供；页面处于 secure context（`https://` 或 `http://localhost`）才能用 WebGPU，退化为 WebGL2 时普通 http 也能跑。如果站点自己已经发了 COEP `require-corp`，再给这些文件补 `Cross-Origin-Resource-Policy: same-origin`（同源内嵌时无需额外处理）。

## 为什么 Electron 打包前必须跑 --install

`electron-builder`（或任何 `dist` 打包）只拷 `apps/client/dist`。如果没装资源：

- 开发期（vite dev server 直接读 `public/`）可能「看起来正常」——因为本地磁盘上资源还在；
- CI / 干净 checkout 上直接打包就会得到**缺内核的空壳**，用户点开工作室是 404 白屏。

所以发布流程的固定顺序是：

```bash
node integrations/studios/ensure-vendor.mjs            # 校验→(缺失则取包)→兼容补丁→桥接生成/校验
pnpm --filter @huabu/client build
pnpm --filter @huabu/client package                    # vite build + electron-builder
node integrations/studios/fetch-vendor.mjs --verify    # 打包后复核一遍
```

`apps/client/package.json` 已经把这条闸门接进生命周期，正常走 pnpm 脚本即可：

| 脚本 | 作用 |
|---|---|
| `pnpm --filter @huabu/client studios:ensure` | 闸门：校验/取包 → 应用兼容补丁 → 生成并校验桥接 |
| `pnpm --filter @huabu/client studios:verify` | 只校验（CI 用）：zip/文件 sha256 + snippets 镜像 + 桥接漂移 |
| `pnpm --filter @huabu/client studios:vendor` | 强制重新安装上游包 |
| `prebuild` | 自动跑 `studios:ensure`，所以 `build` / `pnpm -r build` 不会静默出空壳 |
| `package` | 打包前同样自动跑闸门，再 `vite build && electron-builder` |

`--verify` 也可以在 CI 的 post-install 步骤里跑，防止有人手改了 vendor 目录。

## 命令

```bash
# 只读校验：已安装文件 vs VENDOR.json（本地有 zip 缓存时直接和 zip 逐字节比对）
node integrations/studios/fetch-vendor.mjs --verify
node integrations/studios/fetch-vendor.mjs --verify --from /path/to/zips

# 安装/更新：下载（或 --from 本地目录）→ sha256 校验 → 解包 → 生成 VENDOR.json
node integrations/studios/fetch-vendor.mjs --install
node integrations/studios/fetch-vendor.mjs --install --from /path/to/zips --force
```

行为要点：

- 下载 URL 固定为 `https://github.com/<repo>/releases/download/<tag>/<asset>`，`--from` 时完全不联网。
- **sha256 或体积与 manifest 不符 → 立即以退出码 2 结束，目标目录一个字节都不写**；下载来的坏包会被删掉。
- 解包用系统 `unzip`（`child_process` 调用，不 shell 展开），不用 `--force`/未安装时会先检查目标目录是否已有上游文件，有就退出码 3 并提示加 `--force`。
- `studio.html` / `studio-bridge.js` 属于本项目外壳：**任何模式下都不覆盖、不删除**（`preserve` 白名单）。
- `--force` 升级时会清掉「上一版 VENDOR.json 记录过、新包已不再提供」的残留文件，避免新旧分包混在一起。
- 不执行上游任何脚本，不 sudo，不做校验以外的网络动作。

## 上游兼容补丁（必须，缺了会卡在 Loading）

官方 PhotoCraft 0.17.0 的 web zip 把 `snippets/` 放在**站点根目录**，而 `app/photocraft-web.js` 用相对路径 `./snippets/...` 引用它，解析结果 `app/snippets/...` 是 404 → 模块图加载失败 → 页面里的 `init()` 永远不 resolve。表现：一直显示加载、canvas 停在 300×150、控制台没有任何报错。

`apply-shims.mjs` 把根目录的 `snippets/**` 镜像到 `app/snippets/**`（不改上游任何字节，幂等）。真实浏览器（Electron/Chromium 无头）实测：

- 修复前：`GET /studios/photocraft/app/snippets/eframe-…/inline0.js` → **404**，20 秒后仍 `loading=true`、`wasmBindings=undefined`；
- 修复后：同一页面加载出完整 PhotoCraft 界面（画布 1280×770、loading 移除、`wasmBindings` 为 object）。

`fetch-vendor.mjs --install` 结束时会自动调用它；`ensure-vendor.mjs` 每次构建前也会校验镜像是否还在（`apply-shims.mjs --check`，缺失退出码 3）。

退出码语义：

| 码 | 含义 |
|---|---|
| 0 | 成功 / 校验通过 |
| 1 | 用法错误（参数不认识、`--verify` 与 `--install` 同时给） |
| 2 | sha256 或文件一致性校验失败 |
| 3 | 安装状态冲突（目标已被占用且未加 `--force`） |
| 4 | 环境或下载失败（缺 `unzip`、网络错误、zip 结构异常/含非法路径） |

## 校验方法

三个层次，任何一层对不上都说明磁盘上的东西不是 pins 描述的东西：

1. **发行包层**：`manifest.json.zipSha256` 与下载到的 zip 比对（同时校验 `assetBytes`）。
2. **安装层**：`apps/client/public/studios/<app>/VENDOR.json` 的 `files` 清单（逐文件 `bytes` + `sha256`）与实际磁盘比对。
3. **交叉层**：`--verify` 把 zip 解到临时目录再逐字节比对，能发现「VENDOR.json 被伪造来迁就坏文件」这种情况。

手工抽查也可以：

```bash
sha256sum /tmp/studios-vendor/photocraft-web-0.17.0.zip
# 9dbc979e138e83136d5958acd0cf7d1832aeae5095409eb4691dca577db5fc99
cd apps/client/public/studios/filmcraft && sha256sum filmcraft_web_bg.wasm
python3 -c "import json;d=json.load(open('VENDOR.json'));print(d['files']['filmcraft_web_bg.wasm'])"
```

## 升级流程

1. 在上游 Release 页找到新 tag，取 `SHA256SUMS` 里 `<asset>` 那一行。
2. 更新 `manifest.json`：`tag`、`commit`、`asset`、`assetBytes`、`zipSha256`、必要时 `archiveRoot`。
3. `node integrations/studios/fetch-vendor.mjs --install --force`
4. `node integrations/studios/fetch-vendor.mjs --verify`
5. 检查外壳是否还能加载（`studio.html` 里写死的入口 JS 名可能随版本变化，例如 `photocraft-web-boot-<hash>.js`、`filmcraft_web.js`）。
6. 提交：`manifest.json` + 两个 `VENDOR.json` + 必要时改过的外壳文件。**不要提交 vendor 二进制。**

回滚：把 `manifest.json` 改回旧 pin，重跑 `--install --force`（`--force` 会清掉新版多出来的文件）。

## 体积策略小结

| 项 | 体积 |
|---|---|
| photocraft 发行包 zip | 12 955 028 B |
| filmcraft 发行包 zip | 14 300 479 B |
| 两套解包后 | 58 640 265 B |
| 进 git 的部分 | `manifest.json` + 2×`VENDOR.json` + 外壳 + 文档，几十 KB |
| `.cache/` | 已 gitignore；纯下载缓存，删了不影响（下次重新下载） |

`.cache/` 的存在只为让 `--verify` 能在离线状态下做第三层（zip 交叉）校验。CI 里要么带 zip 工件、要么用 `--from`，要么接受只做前两层。
