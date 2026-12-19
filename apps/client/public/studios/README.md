# 内嵌工作室资源（vendor）

本目录存放两张「工作室内核」的**原样内嵌 Web 发行包**，供 client 端的 ArtCraft 外壳以 iframe + postMessage 方式加载：

| 目录 | 产品 | 上游 | 版本 | 大小（解包） |
|---|---|---|---|---|
| `photocraft/` | PhotoCraft 图像工作室内核 | [`storytold/photocraft`](https://github.com/storytold/photocraft) | `v0.17.0` | 13 253 507 字节 / 15 个文件 |
| `filmcraft/` | FilmCraft 影音工作室内核 | [`storytold/filmcraft`](https://github.com/storytold/filmcraft) | `v0.14.0` | 45 386 758 字节 / 13 个文件 |

合计解包体积 **58 640 265 字节（约 55.9 MiB）**，对应发行包 zip 体积 12 955 028 + 14 300 479 = **27 255 507 字节（约 26.0 MiB）**。

## 这是什么，不是什么

- 是：上游 GitHub Release 里 `*-web-*.zip` 的**逐字节解包产物**，目录结构、文件名全部保持原样。
- 不是：我们的源码，也不是我们重新构建的产物。**不要在这里改代码**——改了就无法与 `VENDOR.json` 的哈希对上，`--verify` 会直接失败。

目录里这些文件是上游托管与许可要求的一部分，**不得删除或重命名**：

- `NOTICE`、`LICENSE-MIT`、`LICENSE-APACHE`（两套都带）
- `ATTRIBUTION.md`（photocraft 额外带，内含第三方 crate 署名清单）
- `README.md`、`HOSTING.md`（上游部署说明；`HOSTING.md` 里的 COOP/COEP、MIME、缓存头要求对 WASM 线程很关键）
- `_headers`（Netlify/Cloudflare 风格头）、`.htaccess`（Apache 回退）
- `snippets/`（wasm-bindgen 的 JS 片段，运行时按需 import，缺了就白屏）

## 版本固定方式

版本不是「大概」固定的，而是三重固定：

1. `integrations/studios/manifest.json` 里写死 `repo` / `tag` / `commit` / `asset` / `zipSha256` / `assetBytes`。
2. 本目录下每套资源的 `VENDOR.json` 记录发行包 sha256、解包总字节数、**逐文件 sha256 清单**，`installedAt` 固定为字符串 `"pinned"`（不写时间戳，避免每次构建产生无意义 diff）。
3. `node integrations/studios/fetch-vendor.mjs --verify` 把「已安装文件 ⇄ VENDOR.json ⇄ 发行包 zip」三方对齐比对，任一不符退出码非 0。

## 许可与署名

- 两套上游均为 **MIT OR Apache-2.0 双许可**（`LICENSE-MIT` + `LICENSE-APACHE` 随包分发）。
- 分发时必须保留 `NOTICE`、`LICENSE-MIT`、`LICENSE-APACHE`，photocraft 还需保留 `ATTRIBUTION.md`。
- **商标**：上游许可只给代码授权，不含商标授权。本项目的品牌是 ArtCraft；**任何修改版都必须移除 PhotoCraft / FilmCraft / ArtCraft 的名称与标识**（包内 `index.html` 标题、favicon、README、UI 内的产品名字样），不得暗示上游为本项目背书。若只是原样内嵌、不改动二进制，则按上游要求保留其 NOTICE 并在产品「关于」页注明「内嵌 PhotoCraft v0.17.0 / FilmCraft v0.14.0，MIT OR Apache-2.0」。
- 我们对外壳层（`studio.html` / `studio-bridge.js`）的改动属于本项目代码，与上游许可无关。

## 外壳文件（不进 git 忽略名单）

以下文件由本项目创建，**不属于上游包**，重装资源时必须保留：

- `photocraft/studio.html`、`photocraft/studio-bridge.js`
- `filmcraft/studio.html`、`filmcraft/studio-bridge.js`

`fetch-vendor.mjs` 在 `--install` / `--force` 时会显式跳过这两个名字，因此重复安装不会踩掉外壳。

## 更新资源的步骤

```bash
# 1) 改 integrations/studios/manifest.json 里的 tag / commit / asset / zipSha256 / assetBytes
#    （sha256 从上游 Release 的 SHA256SUMS 里取，别信自己算的那份）
# 2) 装/更新（会下载并校验 sha256，失败就退出且不写目标目录）
node integrations/studios/fetch-vendor.mjs --install --force
# 3) 如果上游换了文件名或目录结构，顺手核对 studio.html 里引用的入口文件路径
# 4) 校验 + 跑 client 端测试
node integrations/studios/fetch-vendor.mjs --verify
pnpm --filter @work5/client test
```

离线或内网构建：

```bash
node integrations/studios/fetch-vendor.mjs --install --from /path/to/zips --force
```

`--from` 指向的目录里放同名 zip 即可（`photocraft-web-0.17.0.zip`、`filmcraft-web-0.14.0.zip`）。

## 为什么大文件不进 git

解包后 ~56 MiB 的 WASM/分包产物是构建输入，不是源码。全部放进版本库会让 clone 和 CI 缓存膨胀，所以 `.gitignore` 把两个目录下除 `studio.html` / `studio-bridge.js` 之外的**一切**都忽略掉，只提交：

- 本 README、`.gitignore`
- 两套 `VENDOR.json`（哈希清单，体积几十 KB，足以复现与审计）
- 四个外壳文件

重新拿到字节的方式就是 `fetch-vendor.mjs --install`；卸载就是删掉两个目录（`rm -rf photocraft filmcraft`）后重跑 `--install`。详见 `integrations/studios/README.md`。
