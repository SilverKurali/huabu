# 编辑台中文界面：派生构建与语言资源

本目录是「编辑台默认简体中文」的**全部可复现输入**。两套内嵌编辑台（PhotoCraft 0.17.0 /
FilmCraft 0.14.0）自己就有完整的语言目录与偏好系统，但官方 Web 产物缺简体中文字形，
FilmCraft 的 Web 版还没有偏好持久化。这里记录改了什么、怎么重建、边界在哪。

## 一句话结论

| | PhotoCraft 0.17.0 | FilmCraft 0.14.0 |
|---|---|---|
| 中文目录（上游自带） | `crates/ui-egui/src/i18n/zh-hans.tsv`（菜单全覆盖） | `crates/ui-egui/src/i18n/zh-cn.tsv` |
| 语言通道 | `interface.language` 偏好（默认 `auto`，Web 上 system 探测为空 ⇒ 英文） | `general.interfaceLanguage`（默认 `system`，Web 会读 `navigator.languages`） |
| 缺的东西 | Web 版不嵌任何 CJK 字面，UI 又只读系统字体 ⇒ 切中文是豆腐块 | 同上（切中文会被拒绝）+ Web 版没有偏好持久化 |
| 我们的做法 | **字体可分离加载**：`fonts/` + `fonts/manifest.txt` 由站点提供，wasm 只多一小段「把到达的 served 字体接进 egui UI 字族」的补丁 | 没有可分离加载通道，改为**内嵌** Hans 子集（放行 `crates/text/build.rs` 的 wasm 过滤）+ localStorage 偏好持久化 |

两套都**不**改宿主 DOM、不在 canvas 上盖假菜单：语言由内核自己的偏好文档决定，菜单文字由内核自己绘制。

## 目录

| 文件 | 作用 |
|---|---|
| `patches/photocraft-0.17.0-cjk-language.patch` | 源码补丁：served 字体 → egui UI 字族、`photocraft.language.request` 运行时通道、`serde_json` 依赖 |
| `patches/filmcraft-0.14.0-cjk-language.patch` | 源码补丁：wasm 放行 Hans 字面、`Session.prefs_store`、Web 端 localStorage 偏好读写 |
| `font-pin.json` | 字体来源 URL + sha256、子集参数、子集 sha256、覆盖边界 |
| `build-font.py` | 变量字体实例化 + 子集 + **cmap 闸门**（界面译文缺一个字就构建失败） |
| `sources.json` | 上游 tar.gz URL + sha256、commit、需要的工具 |
| `build-derived.mjs` | 一键重建：取源码 → 打补丁 → 造 craft-fonts → 构建 → 安装 → 记账 |
| `install-derived.mjs` | 安装单个站点目录并写账本；`--verify` 校验已安装产物 |
| `derived-<app>.json` | **进版本库**的产物账本：上游 pin、补丁 sha、字体 sha、工具链版本、每个文件 sha256 |
| `fonts/OFL-NotoSansSC.txt` | 字体许可（SIL OFL 1.1），随产物一起发布 |

## 资源策略：二进制不进 git，构建与校验进 git

- `apps/client/public/studios/**` 的产物（含派生 wasm 与字体文件）沿用的是仓库既有策略：
  **二进制产物不进版本库**，进版本库的是 pin + 补丁 + 脚本 + 账本。
- `node integrations/studios/fetch-vendor.mjs --verify` 会同时校验上游发行包与派生账本：
  被派生构建替换的文件（`filmcraft_web_bg.wasm` 等）按 `derived-*.json` 里的 sha256 接受，
  其余仍按上游 `VENDOR.json` 校验。
- 干净 checkout 上没有派生产物时，`ensure-vendor.mjs` 会明确失败并指向
  `node integrations/studios/language/build-derived.mjs`——不会静默产出一个「菜单是英文」的安装包。
- 换了 Rust/fonttools 版本重建后哈希会变：`install-derived.mjs --verify` 会报差异，
  用 `--accept-drift` 重记账（这是显式动作，不是自动放过）。

## R1 受控真实重建（2026-11-01）：输入一致 ≠ 位级复现

恢复卡 R1 在这台机器上**真实重建**了两套站点，并正常安装重记账（`install-derived.mjs --app photo|film --dist …`）。
必须明确三件事，不要读成"账本没有差异"或"产物逐字节复现"：

1. **输入一致**（经 root 独立核对，证据 `/tmp/work5-restore-r1-build-inputs.json`）：两份上游 source tar.gz、
   修复前的两份源码补丁、字体五项 sha256 全部与既有 pin 匹配（随后Film补丁按下述编译缺陷修复更新，真实新sha已写入ledger）；工具链（rustc/cargo 1.99.0、trunk 0.21.14、
   wasm-bindgen 0.2.129、fonttools 4.60.1）逐项与 `sources.json#toolchain` 一致。构建过程**没有**使用
   任何 `--allow-source-drift` / `--allow-toolchain-drift`。
2. **产物哈希会变**（证据 `/tmp/work5-restore-r1-photo-compare.json`）：同版本同源码，换构建目录/依赖目录也会得到不同字节。
   PhotoCraft 主 wasm 的 gzip 分片 12,855,776 B（旧 12,855,433 B）、boot wasm 102,538 B（旧 102,542 B），
   内容哈希文件名随之改变（`photocraft-web-boot-b8b7ccbf…` vs 旧 `…732dcd0b…`）。根因已被检出：
   **wasm 里内嵌了 885 处 `/tmp/work5-r1` 绝对构建/依赖路径**（`~/.cargo/registry/...` 被隔离 `CARGO_HOME` 改写）。
   因此"同 pin 重建"只能保证**输入与逻辑一致**，不能保证位级复现。
3. **账本差异只允许这几类**（root 已批准的范围）：`files` 里的文件名 / 字节数 / sha256，以及
   `toolchain` 的实际记录字段。上游 pin（repo/tag/commit/release sha）、字体 sha、`sources.json`、
   `manifest.json` **均未改动**；唯一的补丁 sha 变化是 FilmCraft 补丁的最小修复（见下节，预期之内）；旧账本仍在 Git 历史里，可追溯。
   实测结果：两套 `install-derived --verify` 与 `ensure-vendor` 退出码均为 **0**（新账本自洽，≠ 与旧账本位级一致）。

## FilmCraft 补丁修复（R1 实测，最小改动）

原 `patches/filmcraft-0.14.0-cjk-language.patch` 把新增的偏好读写块**插在 `#[wasm_bindgen]` 之后**，
于是属性落到新增的 `const PREFS_KEY` 上，构建直接失败：

```
error: #[wasm_bindgen] will not work on constants unless you are defining a #[wasm_bindgen(typescript_custom_section)].
   --> apps/filmcraft-web/src/lib.rs:125:1
```

**修法**：只改插入锚点——新增块整体移到 `/// Entry point …` 注释**之前**，让入口 doc 注释与
`#[wasm_bindgen]` 保持紧邻 `pub async fn start(...)`。偏好逻辑、中文逻辑、`localStorage` 键名一字未改；
hunk 行数不变（`@@ -124,6 +124,28 @@`）。验证顺序：干净源码 `patch -p1 --forward -i <patch>` → 检查
`#[wasm_bindgen]` 与 `start` 相邻 → 再跑 `--app film --skip-font --skip-install` 重建。
重编后的新补丁 sha256（`3d713c7f…bc402`）由 `install-derived` 正常写进 `derived-filmcraft.json`；
FilmCraft wasm 47,828,208 → 47,827,516 B、`index.html` 同字节数不同哈希——同样是绝对构建路径所致，
上游 repo/tag/commit/release sha 一字未改。两套 `install-derived --verify` 与 `ensure-vendor` 实测退出码均为 0
（这是**新账本自洽**，不是与旧账本位级一致）。

## 前置（版本已固定，见 `sources.json` 的 `toolchain`）

`build-derived.mjs` 会先把工具链和 `sources.json` 记录逐个比对，不一致直接停下并给命令；
确实要换版本时才加 `--allow-toolchain-drift`（产物哈希会变，之后要 `--accept-drift` 重记账）。

```bash
# 1) Rust 1.99.0 + wasm 目标（本任务实际用 /tmp 隔离的 RUSTUP_HOME/CARGO_HOME，不动用户配置）
rustup toolchain install 1.99.0 --profile minimal --target wasm32-unknown-unknown
cargo +1.99.0 --version          # cargo 1.99.0 (5f94df478 2026-08-27)
# 2) PhotoCraft 的打包器与 FilmCraft 的 wasm 绑定器
cargo install trunk --version 0.21.14 --locked
cargo install wasm-bindgen-cli --version 0.2.129 --locked
# 3) 字体子集工具（版本必须一致：子集 sha256 被 font-pin.json 固定）
python3 -m venv .venv && .venv/bin/pip install "fonttools[woff]==4.60.1"
export PYTHON=$PWD/.venv/bin/python
```

## 重建（干净 checkout 的实际顺序）

`install-derived` 要读上游 `VENDOR.json`，所以在干净 checkout 上必须**先 vendor 再 build**；
`build-derived.mjs` 已经内置这一步（先跑 `fetch-vendor --verify`，不通过就自动 `--install`）：

```bash
node integrations/studios/fetch-vendor.mjs --install      # 1) 上游发行包（也可由 build-derived 自动完成）
node integrations/studios/language/build-derived.mjs --app both   # 2) 源码 + 补丁 + 字体 → 派生 wasm
node integrations/studios/fetch-vendor.mjs --verify       # 3) 上游 pin + 派生账本一起校验
node integrations/studios/build-bridges.mjs --check        # 4) 桥接生成物与 TS 源码同步
```

- 只验证输入链（下载 + sha256 + 打补丁 + 字体生成/cmap 闸门），不编译：
  `build-derived.mjs --app both --work /tmp/lb --stages-only`（实测：全新 `--work` 下通过）。
- 复用已生成的字体、只重编 wasm：`--skip-font`。
- 工作目录与下载缓存都在 `--work`（默认 `integrations/studios/language/.language-build/`，已 gitignore）；
  源码每次都按「补丁 sha 变了就重新解包」重建，绝不会把新补丁打到已打过补丁的树上。
- 想复用编译缓存：导出 `CARGO_TARGET_DIR` 指向既有 target 目录即可。

## 字体子集是可复现的

`build-font.py` 关掉了字体时间戳重算（`recalcTimestamp = False`、`head.modified = 0`）并开启
`canonical_order`，因此同一输入在任意机器上得到同一 sha256（本机连续两次构建已实测一致）。
`font-pin.json` 固定的是**变量字体源**的 sha256 与**子集产物**的 sha256，`build-derived.mjs`
两者都会校验；不一致就停止，不会静默换字体。

## 字形覆盖与边界

`build-font.py` 的闸门要求子集覆盖：

1. PhotoCraft `zh-hans.tsv` 里的每一个字符；
2. FilmCraft `zh-cn.tsv` 里的每一个字符；
3. GB2312 全部（6763 个汉字 + 符号），保证用户输入常见中文有字形。

**边界**：GB2312 以外的生僻字、方言用字、CJK 扩展 A/B 区、以及用户手打的超纲汉字没有字形
（界面自身的译文 100% 覆盖）。另有一个符号：`⌥`（U+2325，macOS Option 键提示）Noto Sans SC 本身没有、
egui 自带字面也没有，PhotoCraft 中文目录里有 9 条提示用到它，Web 构建里这 9 条会缺这一个符号；
要补齐需再并入一个 OFL 符号字面（Noto Sans Symbols 2），暂未做。`build-font.py --report` 产出的 `coverage.json` 记录实测结果。
其余符号由 egui 的符号字面绘制；上述 `⌥` 缺字仍是已知边界。

## 运行时怎么串起来

1. 宿主 `apps/client/src/studios/language.ts` 决定语言：**手动偏好 → 简体中文**；
   手动键是 `huabu.studio.language.<photo|film>`，没有它一律 `zh-CN`（不看 `navigator.language`，
   不认旧上游文档里的 `auto`/`system`/`en`）。
2. `studio.html` 在加载 wasm **之前**把语言合并进内核偏好文档（只写语言字段，其它设置原样保留）。
3. 宿主通过 postMessage 桥接 `language.get` / `language.set` 与内核对话：
   - PhotoCraft：写 `photocraft.language.request`，派生构建在下一帧用内核自己的 `prefs.set` 应用并持久化；
   - FilmCraft：通过 `window.filmcraft.execute('prefs.set', …)` 包装成 `engine.execute` 请求，补丁让它把偏好写进 localStorage。
4. 用户在内核自己的设置面板里改语言时，宿主每 2 秒比对一次内核当前值，发现变化就记进手动键，
   因此不会被「启动时写中文」反复覆盖。
5. 切换语言不重载 iframe：打开的工程与已导入素材不丢。
6. **唤醒**：PhotoCraft 的派生构建发布 `window.photocraftLanguage.set(code)`，它把请求放进内核槽位
   并**立刻 `request_repaint()`**——否则 eframe 没有新帧，语言要等用户点一下画布才会应用（这是实测过的缺陷）。
   桥接优先调用这个钩子，同时仍写偏好文档供持久化；没有钩子的旧产物退回「写存储键 + 等下一帧」。
7. **存储不可用**（隐私模式）：偏好文档写不进去，但语言请求仍走唤醒钩子/内核命令，本次会话照样能切；
   只是记不住，界面会给一次提示。FilmCraft 的 `prefs.get` 直接问内核，不依赖 localStorage。
8. 宿主只在**内核真的接受**切换后才记手动偏好；失败会恢复下拉框并提示，不留一个假的 English。

## 上游许可

PhotoCraft / FilmCraft 均为 MIT OR Apache-2.0；派生构建保留其 LICENSE-MIT / LICENSE-APACHE /
NOTICE / ATTRIBUTION，字体为 SIL OFL 1.1（`fonts/OFL-NotoSansSC.txt`）。
上游商标规则见 `integrations/studios/manifest.json` 的 `trademarkNote`。


R1追溯边界：`manifest.json` 的 FilmCraft `derivedBuild.sourcePatchSha256` 保留旧补丁哈希，属于当前脚本不读取的历史元数据；实际补丁及产物严格校验以 `derived-filmcraft.json` 为准，新补丁sha为 `3d713c7fde91d8aea2b42129a0dff8c406dc3d3b50ae13af09f180eba2cbc402`。Film产物变化同时包含已批准的补丁锚点修复，不能把它的全部差异仅归为构建路径变化。
