# 画布设计合约

> 版本：第②步主题与令牌接入。面向客户端画布、客户端表单与管理后台的实现者。
> `tokens.css` 已接入客户端与管理后台；本文件继续约束静态唯一所有者、运行时合并和逐引用迁移。

目标是把现有「石墨中性 + 单一品牌青」整理成可执行、可回退、可白标的设计规则，而不是重新发明一套视觉语言。证据来自当前 `packages/shared/src/theme.ts`、`apps/server/theme/default.json`、`apps/client/src/index.css`、`apps/admin/src/theme.ts` 与 UI/UX 计划第 4 节。共享主题与服务端默认主题是品牌事实来源；后台通过 shared `mergeTheme` 复用同一来源，不另建第二品牌。

- **Keep**：石墨层级、画布密度、系统字体、内容本身的色彩、现有 ThemeConfig 白标入口。
- **Change**：散落的字面值、后台主色漂移、无层级的 z-index、超出 8 档的字阶、多套动效时长。
- **Do not copy**：后台当前靛蓝、其他产品的品牌色或素材、参考系统的布局与装饰、无证据的新主题。

## 1. 品牌与氛围

界面保持安静、克制、工具化。近黑石墨表面依靠亮度与半透描边分层，不依赖彩色渐变、玻璃拟态或大面积阴影。画布中的图片、视频、模型与作品颜色是内容，不被界面主题染色。

品牌青只有 `#04caf6`，悬停为 `#3fdafd`，其上文字为 `#000000`。它只用于运行、添加、选中、链接及与之等价的主操作；成功、警告、危险使用各自状态色，不能另造紫色、靛蓝或第二种强调色。

- 普通界面每屏可见的品牌强调不超过 2 处；同一主操作组只保留一个最强强调。
- 画布多节点选中是豁免：统一使用独立的 `--selection`，默认引用 `--brand`，不计入每屏 2 处上限。
- 导航选中可使用品牌色的低透明度底色，不能让所有卡片、标题、图标都变成品牌青。
- 品牌资产由 `ThemeConfig.brand` 管理；不得把品牌名、Logo、favicon 或登录背景写进颜色令牌。

## 2. 色彩角色

### 表面与内容

全局表面只有 4 级。节点表面属于画布扩展，不是第 5 级全局表面；悬停是派生状态，也不新增表面层级。

| 角色 | 令牌 | 当前真实值 | 用途 |
|---|---|---:|---|
| 页面 | `--body-bg` → `--surface-page` | `#0d1114` | 客户端页面底色 |
| 画布 | `--canvas-bg` → `--surface-canvas` | `#101315` | 画布区域 |
| 面板 | `--float-bg` → `--surface-panel` | `#191e22` | 弹窗、菜单、浮层 |
| 抬升 | `--controls-bg` → `--surface-raised` | `#20262b` | 工具条、控件与抬升面 |
| 节点（C-extension） | `--canvas-node-bg` | `#171b1f` | 仅画布节点 |
| 主文字 | `--text-primary` | `#f5f7fa` | 标题、正文、关键数据 |
| 次文字 | `--text-secondary` | `#b2bbc5` | 说明、次级信息 |
| 弱文字 | `--text-tertiary` | `#89949f` | 元信息；仍须满足实际背景对比度 |
| 装饰描边 1 / 2 / 3 | `--border-l1/l2/l3` | `#ffffff12` / `#ffffff1c` / `#ffffff2b` | 仅装饰分隔与非交互强调，不作控件唯一边界 |
| 交互控件边界 | `--control-border` → `--stroke-control` | `#89949f` | 输入、按钮、Select 与 listbox；验证值见第 5 节 |

### 品牌、选中与状态

| 角色 | 令牌 | 值 / 来源 | 规则 |
|---|---|---:|---|
| 品牌 | `--brand` / `--accent` | `#04caf6` | `--accent` 只作品牌别名，不是新颜色 |
| 品牌悬停 | `--brand-hover` | `#3fdafd` | 仅主操作交互 |
| 品牌文字 | `--brand-ink` | `var(--brand, #04caf6)` | 品牌色**当文字**时用它。深色主题等于品牌色；白标换成浅底后，`ThemeProvider` 会按背景亮度把它压到对比度 ≥ 4.5:1 的最亮版本（品牌青直接当文字在白底上只有 1.95:1） |
| 品牌上文字 | `--on-brand` | `#000000` | 白标改色时必须重验对比度 |
| 选中 | `--selection` | `var(--brand, #04caf6)` | 画布多选豁免的独立语义 |
| 成功 | `--success` | `#22c55e` | 沿用后台现有状态色 |
| 警告 | `--warning` | `#f59e0b` | 沿用后台现有状态色 |
| 危险 | `--danger` | `#ef4444` | 沿用后台现有状态色 |

状态色只表达状态，不作装饰或品牌替代。状态必须同时有文字、图标或形状，不得只靠颜色区分。状态底色通过 `color-mix()` 从对应状态色派生；只有至少两个组件需要相同比例时才新增混合令牌。

画布专属扩展保留 `--canvas-node-border: #2a3035`、`--canvas-node-border-selected: var(--brand, #04caf6)`、`--canvas-dot: #343b40`、`--edge: #86909c`。它们只服务节点、连接点与边，不能泄漏成后台通用色板。CSS 别名只是首帧回退；primary-only 白标必须由第 8 节的主题来源层同步解析，不能靠这个别名掩盖服务端合并后的旧值。

### 异色回退清理与 Canvas2D

第②步按下列文件逐项清理，不以「变量存在」代替实际颜色验收：

- `apps/client/src/components/Select.tsx`：将 `#1f1f1f`、`#ffffff1f`、`#ffffff80`、`#262626`、`#ffffff` 分别归到 `#191e22`、`#ffffff1c`、`#89949f`、`#20262b`、`#f5f7fa` 对应的真实主题回退；hover 的 `rgba(255,255,255,0.08)` 归到 `--surface-hover`。`zIndex: 2147483000` 改为 `--z-overlay`，触发器使用 `--stroke-control`，不再以 inline 默认值阻止主题覆盖。
- `apps/client/src/onboarding/NodeGuide.css`：清理 `#3b82f6` 品牌蓝回退以及 `#111`、`#999`、`#555`、`#9ca3af`、`#f3f4f6`、`#e5e7eb` 等异色浅色回退，分别使用品牌、三级文字、表面与对应描边令牌。节点类型圆点的分类色是内容图例，不是第二品牌色，可以保留；`z-index: 200` 按弹窗语义归入 `--z-modal`。
- `apps/client/src/studios/StudioLibraryPicker.css`：`#4c8dff` 与 `rgba(76,141,255,0.12)` 改用 `--brand` / `--selection` 及其透明混合，`#f53f3f` 改用 `--danger`，幽灵 `--bg-hover` 改用 `--surface-hover`，主按钮文字使用 `--on-brand`；`z-index: 70` 归入 `--z-modal`。`--accent-soft` 未定义前不得继续使用。
- `apps/client/src/components/Select.css`：清理 `--brand` 的 `#4c8dff` 回退及其 `color-mix()` 内同一回退，文字回退改用三级文字真实值。
- `apps/client/src/canvas/audio-extract/VideoAudioExtractDialog.css`：清理 `--accent` 的 `#6c8cff`、`--danger` 的 `#ff6b6b` 与异色灰阶回退，分别接入品牌、状态与主题令牌。
- `apps/client/src/canvas/grid-split/ImageGridSplitDialog.css`：清理 `#5b8def` 品牌回退及 `#ececf1` / `#a0a0aa` / `#7c7c86` 等异色灰阶、嵌套画布回退。
- `apps/client/src/canvas/asr/BrowserAsrAction.css`：清理 `#5b8def` 品牌回退与同类异色文字、描边、嵌套 `--canvas-node-bg` / `--canvas-bg` 回退。
- `apps/client/src/canvas/frame-capture/VideoFrameCaptureDialog.css`：清理 `#5b8def` 品牌回退与同类异色灰阶、描边、画布回退。
- `apps/client/src/canvas/film-analysis/FilmAnalysisDialog.css`：清理 `#5b8def` 品牌回退与同类异色灰阶、描边、画布回退。
- `apps/client/src/canvas/case-library/CaseLibraryDialog.css`：清理 `--accent` 的 `#6aa8ff` 及其 `color-mix()` 内回退，状态色字面混合改接 `--success` / `--danger`，并清除 `--input-bg`、`--surface-l1/l2`、`--radius-card` 等未注册槽和异色回退。
- `apps/client/src/canvas/waveform/WaveformTimeline.tsx` 等以 Canvas2D 绘制 UI 的组件：`fillStyle` / `strokeStyle` 不识别 `var()`，禁止把 CSS 变量字符串直接交给画布。必须通过附着于组件的探针元素读取 `getComputedStyle(probe).color`，把 `var(--token, fallback)` 解析为浏览器计算后的 `rgb[a](...)`；读取、附着或解析失败时使用同主题 JS 回退（品牌 `#04caf6`、文字 `#f5f7fa`、状态色同 Layer 1），选区的 18% 品牌在 JS 中合成透明度。
- 主题变更必须触发重绘：使用 `MutationObserver` 监听 `document.documentElement` 的 `style` 属性，在 ThemeProvider 写完 inline 变量后的下一动画帧重绘，并在卸载时断开 observer、取消帧。只依赖 mount、`peaks` 或选中态依赖不完整。测试要模拟主题写入并验证重绘后的实际 `fillStyle` / 像素，而非断言 `'var(--brand)'` 字符串。作品、模型等场景自身颜色不属于 UI 令牌，不强制改写。

第②步执行**全源码扫描清零**，以上清单只是已知命中，不是清理边界。扫描范围为仓库全部自持 UI 源码：`apps/client/src`、`apps/admin/src` 的 CSS / TS / TSX，以及客户端实际加载的自持 JS / CSS；同时检查 `packages/shared/src` 的主题映射。构建产物只用于复核，不能替代源码扫描。

扫描必须覆盖所有 `var()` 回退、未注册变量和直接颜色值，特别是 `--brand` / `--accent` 的异色回退、Canvas `fillStyle` / `strokeStyle` 中未解析的 CSS 字符串、`color-mix()` 内外回退及嵌套 `var()`。品牌回退只能是当前 `#04caf6`（hover 为 `#3fdafd`），其他品牌蓝、靛蓝、灰阶或状态色回退按真实 ThemeConfig 校正；未注册变量与违规命中清零后才算完成，不能以本清单以外的文件未打开为由放行。

只允许两类有证据的排除：**NodeGuide 类型图例** `.ng-dot-*` 的分类色，以及图片、视频、缩略图、模型材质和场景等**作品内容色**。它们不是界面品牌或状态令牌，不得借清理之名改写；其他路径、组件或「看起来相近」的颜色不得自行加入豁免。扫描脚本须输出违规计数为 0 和排除项清单，并用 computed style / Canvas 实际填色复核，不能只靠正则命中数宣称视觉正确。

## 3. 字体排印

字体沿用当前系统栈：`-apple-system` / `system-ui`、`Segoe UI`、`PingFang SC`、`Microsoft YaHei`、`Noto Sans CJK SC`、`Source Han Sans SC`、`WenQuanYi Micro Hei`、`sans-serif`。不新增 WebFont 下载或外部字体请求。代码使用系统等宽字体；成列数字使用 `font-variant-numeric: tabular-nums`。

字阶固定为以下 8 档，禁止再增加 10、15、20、26、30px 等平行档位：

| 令牌 | 字号 | 用途 |
|---|---:|---|
| `--fs-micro` | 11px | 极短辅助标记，不用于关键正文 |
| `--fs-meta` | 12px | 元信息、说明 |
| `--fs-label` | 13px | 画布密集区正文与标签 |
| `--fs-body` | 14px | 表单、后台正文 |
| `--fs-subtitle` | 16px | 小节标题、强调正文 |
| `--fs-heading` | 18px / 600 | 通用区块与面板标题 |
| `--fs-page-title` | 22px / 600 | 页面标题，独立于弹窗 |
| `--fs-display` | 28px / 600 | 仅关键指标或单一展示标题 |
| `--fs-dialog-title` | `var(--fs-heading, 18px)` / 600 | 弹窗标题组件槽，不增加第 9 档字号 |

只允许 400、500、600 三个字重。标题行高 1.3–1.4，中文正文 1.7–1.8，密集标签区 1.4；中文不加负字距，默认 `letter-spacing: normal`。`ThemeConfig.typography.baseSize = 13` 继续描述客户端基础密度，表单与后台明确使用 14px 的 `--fs-body`，不再各自发明正文尺寸。

第②步必须逐引用迁移，禁止把根 `--fs-title: 26px` 统一改成 22px 后就算完成。先为每个 `var(--fs-title)` / `var(--fs-heading)` 建立「文件 + selector + 语义 + 目标令牌」清单，再修改引用，最后删除旧令牌：

- 页面标题：`apps/client/src/project/ProjectOverview.css` 的 `.po-title` 从 `--fs-title` 迁到 `--fs-page-title`。后台 `.console-page` 等页面标题也按实际 selector 归类，不能沿用弹窗槽。
- 已知弹窗标题：`StoryboardDialog.css` 的 `.storyboard-title`、`StoryboardTableDialog.css`、`VideoAssemblyDialog.css`、`MediaLibraryDialog.css` 的 `.ml-title`、`SkillLibraryDialog.css` 的 `.sk-title` 与另一处标题、`CaseLibraryDialog.css` 等当前 `--fs-title` 引用，全部迁到 `--fs-dialog-title`，并移除 `16px` 异档回退。
- 当前 `*Dialog.css` 中的 `--fs-heading` 也要按 selector 逐一判断：真正的弹窗主标题迁到 `--fs-dialog-title`，弹窗内小节仍用 `--fs-heading`；`ProjectsView.css`、`MarketView.css` 等非弹窗引用不得批量改名。
- 验收同时检查旧引用为零，以及页面、弹窗、弹窗内小节三类实际 `getComputedStyle(title).fontSize` 分别为 22px、18px、18px；不拿令牌声明或字符串匹配代替渲染结果。

## 4. 间距与密度

所有内外边距、间隙与定位偏移采用 4pt 网格。令牌编号对应 4px 的倍数，未使用的倍数不预留令牌：

| 令牌 | 值 | 常见用途 |
|---|---:|---|
| `--space-1` | 4px | 图标与短标签间隙 |
| `--space-2` | 8px | 紧凑控件内部 |
| `--space-3` | 12px | 控件组、紧凑卡片 |
| `--space-4` | 16px | 表单项、面板内边距 |
| `--space-5` | 20px | 宽松控件组 |
| `--space-6` | 24px | 页面与弹窗内容区 |
| `--space-8` | 32px | 大区块分隔 |
| `--space-12` | 48px | 页面级分隔，谨慎使用 |

当前 `index.css` 的 `--space-5 = 24px`、`--space-6 = 32px` 与本目标刻度不同。第②步只允许以下两种完整迁移路径，禁止定义改一半、引用改一半或先导入后补引用的半改状态：

1. **原子变更（优先）**：在同一个变更中完成目标定义、全部旧引用、测试与文档迁移；不得把只改根值或只改部分组件的中间态留在工作树或提交中。
2. **保持旧值的兼容桥**：先增加临时 `--space-legacy-5: 24px`、`--space-legacy-6: 32px` 并把现有旧引用全部迁到这两个桥名，确认计算值不变；再接入目标刻度，按语义把桥引用迁到 `--space-6: 24px`、`--space-8: 32px` 或其他目标档。只有旧名与桥名引用都为零后才能删除桥。

两条路径都必须用代表性面板、表单和弹窗的迁移前后 computed padding / gap 对比证明没有意外布局变化。不得直接覆盖编号造成静默布局变化，也不得把临时桥写进最终 `tokens.css`。

两套密度共享同一刻度：

- **画布密集区**：正文 13px，控件高 `--control-h-compact: 32px`，常用 4 / 8 / 12px 间距；热区不能随视觉尺寸一起缩小。
- **表单与后台**：正文 14px，控件高 `--control-h-form: 36px`，常用 12 / 16 / 20 / 24px 间距。
- `--control-h: 34px` 只保留为现有通用控件默认值，逐步归入上述两类，不形成第三套页面密度。

## 5. 圆角、边框、阴影与层级

### 圆角、边框与高度

圆角只有 3 档，并直接保留 ThemeConfig 的真实尺寸与白标能力：

| 通用档位 | 当前映射 | 值 | 组件槽 |
|---|---|---:|---|
| `--radius-sm` | `--radius-button` | 10px | `--radius-control`，按钮、输入、**高度 ≥26px 的中等块** |
| `--radius-chip` | — | 6px | 标签/徽标/页签小块（高度 18–24px）。用 10px 会因圆角 ≥ 半高变成胶囊，2026-12-01 起单独一档 |
| `--radius-md` | `--radius-node` | 12px | 节点与中型卡片，节点直接引用 `--radius-node` |
| `--radius-lg` | `--radius-toolbar` | 14px | `--radius-panel`，工具条、弹窗、面板 |

当前散落的 6 / 7 / 8 / 16px 圆角在第②步按组件语义归并；不能再新增第四档。边框优先使用语义描边，不以阴影代替所有分隔。

### 装饰分隔线与交互控件边界

`--border-l1/l2/l3` 及 `--stroke-subtle/strong/emphasis` 只用于装饰分隔线、卡片分组和非交互强调，不能作为输入框、按钮、Select 触发器或 listbox 的唯一可辨边界。交互控件边界统一使用 `--control-border` → `--stroke-control`；`--button-secondary-border`、`--field-border` 与菜单边界必须接到这一语义，焦点另用 `--focus-ring`，不能用装饰线代替焦点。

默认控件边界为现有 `#89949f`，按 WCAG 相对亮度公式得到：

| 验证面 | 对比度 |
|---|---:|
| 页面 `#0d1114` | 6.141:1 |
| 画布 `#101315` | 6.039:1 |
| 节点 `#171b1f` | 5.606:1 |
| 面板 `#191e22` | 5.440:1 |
| 抬升面 `#20262b` | 4.951:1 |

最低值 4.951:1 高于 3:1。第②步必须在上述五种真实背景上验证静态边界，并额外检查 Select 在页面与弹窗面板上的闭合力、listbox 边界和焦点态；白标改变表面或边界来源后重新计算，不能用 `prefers-contrast` 弥补默认不达标。装饰分隔线保留低对比是刻意选择，但一旦它承担控件识别或状态表达，就必须改接 `--stroke-control`。

高度只有 3 级：`--elev-flat: none`、`--elev-ring` 的单像素描边环、`--elev-raised` 的轻量浮层阴影。石墨界面优先用表面亮度和描边表达高度，`--elev-raised` 只给菜单、弹窗等真正浮层，不用于每张卡片。

### z-index 七级刻度

| 级别 | 值与令牌 | 用途 |
|---|---|---|
| 1 | `0` · `--z-canvas` | 画布内容 |
| 2 | `10` · `--z-node-sticky` | 节点内吸顶 |
| 3 | `20` · `--z-node-actions` | 节点操作条 |
| 4 | `30` · `--z-chrome`；`40` · `--z-dock` | 顶栏 / 侧栏；Dock / 面板小标签 |
| 5 | `80` · `--z-modal` | 弹窗与抽屉 |
| 6 | `90` · `--z-overlay` | portal 菜单与 tooltip；必须高于 modal |
| 7 | `100` · `--z-toast` | 非模态 Toast / 引导提示（NodeGuide 模态弹窗特例归 `--z-modal: 80`） |

第 4 级是同一应用外壳层级内的两个固定档位，不是额外浮层体系。菜单、弹窗、Toast 在第②步一律通过 portal 进入明确挂载点；组件不得用 `z-index: 9999`、`2147483000` 或局部加值参与层级竞赛。即使菜单与弹窗 portal 到同一个 `document.body`，仍由 `--z-overlay: 90` 高于 `--z-modal: 80`，不能依赖 JSX 顺序或极大字面值。

**弹窗内 Select 验收**：在 z-index 80 的弹窗中打开 Select，listbox 与弹窗同样挂载到 `document.body`，computed z-index 必须为 90；选项不被弹窗 overflow 裁切，不被遮罩覆盖，`elementFromPoint` 与真实点击均命中选项，键盘可选择并在关闭后归还焦点。再覆盖向上展开、靠近视口边缘和弹窗内滚动态。NodeGuide / StudioLibraryPicker 按 modal 80 接入，不能保留 200 / 70 的私有层级。

## 6. 动效

| 令牌 | 时长 | 用途 |
|---|---:|---|
| `--motion-instant` | 100ms | hover、按下、焦点等即时反馈 |
| `--motion-fast` | 150ms | 选中、状态确认、颜色与透明度变化 |
| `--motion-enter` | 250ms | 菜单、弹窗、面板进入 |
| `--ease-standard` | `cubic-bezier(0.2, 0, 0, 1)` | 唯一标准曲线 |

空间运动只使用 `transform` 与 `opacity`，不为宽度、高度、top/left 或阴影做持续过渡。位移、缩放、旋转优先在 `prefers-reduced-motion: no-preference` 中按需启用；不要在所有组件前添加一套无法验证最终状态的全局动画。

非空间颜色反馈单独处理：`color`、`background-color`、`border-color`、`fill`、`stroke` 的变化不包含空间运动，可以用 100ms 即时反馈或 150ms 状态确认，不把「transform / opacity 专用」误写成禁止颜色过渡。它们仍不得引发闪烁，也不能用颜色作为唯一状态提示。

`prefers-reduced-motion: reduce` 下，动画与空间运动只保留短透明度反馈：位移、缩放、旋转、视差与循环动画取消，而不是简单加速。非空间颜色反馈可以保留 100ms 过渡或直接切换，因为它不造成空间运动；这与透明度规则不冲突。`tokens.css` 将三档时长覆盖为 0 / 100 / 100ms，这些时长在 reduce 下只能服务透明度或非空间颜色反馈。组件必须直接呈现最终可见状态，不能停留在 `opacity: 0`，也不能依赖未必触发的 `animationend` / `transitionend` 完成关键流程。

自动运动超过 5 秒必须提供可键盘操作的暂停、停止或隐藏控制；reduced-motion 不替代该控制。任何偏好下都不得出现每秒超过 3 次的闪烁。

## 7. 可访问性基线

- 以 WCAG 2.2 AA 为验收线：普通文字对比度至少 4.5:1，大号文字至少 3:1；控件边界、状态图形与焦点指示至少 3:1。白标改色和后台合并主题后必须在真实背景上复测，不能仅凭色值名称推定通过。
- 使用 `--focus-ring` 提供可见 `:focus-visible`，不得无替代地清除 outline；焦点环不被父级裁切。
- 所有功能可键盘到达，顺序与视觉一致。第②步补齐弹窗初始焦点、Tab 陷阱、Esc、关闭后焦点归还与背景 inert。
- WCAG 2.2 目标尺寸至少 24×24 CSS px；触屏或连续精细操作优先 44×44px。视觉图标可以更小，但热区必须达标且不与相邻目标重叠。
- 图标按钮有可访问名称，表单有持久标签，错误与字段关联；关键说明不能只依赖原生 `title`。
- 状态、选中、禁用和错误均使用文字或图形冗余表达；禁用操作在合适时给出行内原因。
- 200% 缩放与文本放大后仍可读、可操作，不以固定高度裁切正文。动画遵守第 6 节，状态变化不只依赖运动。

本节是后续实现与实测合约；本次只写文件，未进行浏览器、对比度工具或键盘实走验收。

## 8. 白标与主题

### 唯一所有者、导入顺序与回退

每类令牌只有一个可编辑所有者，镜像必须由测试锁住，不能在多处独立维护：

| 范围 | 唯一所有者 | 镜像 / 禁止项 |
|---|---|---|
| ThemeConfig 默认值与合并规则 | `packages/shared/src/theme.ts` 的 `DEFAULT_THEME` / `mergeTheme` | `apps/server/theme/default.json` 是序列化镜像，必须有 parity 测试，禁止单独改色 |
| 静态 CSS 字面值、语义、通用 UI 与组件槽 | `design/contract/tokens.css` | 接入时删除 `index.css` 的重复定义；组件 CSS 不得重新声明同名全局令牌 |
| 服务端合并后的运行时 CSS 值 | `ThemeProvider` 写入 `:root` inline；后台复用同一来源 | 只写 `themeToCssVars()` 返回的键，不拥有新的设计决策或本地品牌色 |
| antd 映射 | 从同一个 merged ThemeConfig 派生的单一 mapper | 不从 admin `COLORS` 另建主题 |

客户端在 `src/index.css` 首行使用以下语句，且必须位于 Tailwind 指令和本地规则之前；后台在 `main.tsx` 中于 `./index.css` 前导入同一路径：

```css
@import '../../../design/contract/tokens.css';
```

导入顺序固定为：`tokens.css` 静态回退 → Tailwind base / components / utilities 与本地组件规则 → ThemeProvider 合并主题后写入 inline 运行时值。CSS 自定义属性在使用处求值，但所有静态定义仍只由首份文件拥有；inline ThemeProvider 值覆盖同名 Layer 1 首帧值。antd `ConfigProvider` 从相同 merged ThemeConfig 取值，不参与 CSS 文件级联。

目标数据流为：服务端 `default.json` / 白标 partial → `mergeTheme(DEFAULT_THEME)` 补齐缺字段并解析派生规则 → `themeToCssVars()` 拍平 → `ThemeProvider` 写入 `:root` inline 自定义属性 → 语义、通用 UI 与组件槽。后台启动时读取 `/api/public/theme`，用同一份 merged ThemeConfig 驱动 root、`createAdminAntdTheme()` 与 `theme.brand` 的品牌名/Logo。

CSS 回退分两层：服务端缺字段由 `mergeTheme` 回退；运行时变量缺失由每个 `var(--token, fallback)` 回退。组件槽不是新的服务端配置入口，白标仍只维护 ThemeConfig。`tokens.css` 的 Layer 1 镜像当前首帧值，Layer 2 是语义，Layer 3 是通用 UI，Layer 4 是组件槽。画布专属变量按 **C-extension** 管理，直接消费 Layer 1 的既有名称，不为别名而别名。状态色与控件边界已加入 shared ThemeConfig / 默认 JSON / `themeToCssVars()`，Layer 1 与运行时默认值由 parity 测试约束。

### ThemeConfig / CSS / antd 映射

下表是当前接入映射。后台 `createAdminAntdTheme()` 从本次服务端合并结果生成配置，不再使用独立靛蓝或编译期静态主题。

| ThemeConfig 字段 | CSS 变量 | antd token / 处理 |
|---|---|---|
| `colors.primary` | `--brand` | `colorPrimary` |
| `colors.primaryHover` | `--brand-hover` | `colorPrimaryHover` |
| `colors.onPrimary` | `--on-brand` | `components.Button.primaryColor`；不得全局覆盖 `colorTextLightSolid` |
| Tooltip 组件槽 | `--tooltip-fg` / `--tooltip-bg` | `components.Tooltip.colorTextLightSolid` / `colorBgSpotlight`，解析后实测对比度 |
| `colors.bodyBg` | `--body-bg` | `colorBgBase` |
| `colors.floatBg` | `--float-bg` | `colorBgContainer` |
| `colors.controlsBg` | `--controls-bg` | `colorBgElevated` |
| `colors.text.primary` | `--text-primary` | `colorText` |
| `colors.text.secondary` | `--text-secondary` | `colorTextSecondary` |
| `colors.text.tertiary` | `--text-tertiary` | `colorTextTertiary`，低对比时从主题源修正 |
| `colors.border.l1` | `--border-l1` | 装饰分隔；可派生 `colorBorderSecondary` |
| `colors.border.l2` | `--border-l2` | 装饰性强分隔，不再映射交互控件 `colorBorder` |
| `colors.border.l3` | `--border-l3` | 非交互强调描边，无强制 antd 一一对应 |
| `colors.border.control`（第②步新增） | `--control-border` → `--stroke-control` | `colorBorder`；默认 `#89949f`，逐表面验证 ≥3:1 |
| `colors.success`（第②步新增） | `--success` | `colorSuccess` |
| `colors.warning`（第②步新增） | `--warning` | `colorWarning` |
| `colors.danger`（第②步新增） | `--danger` | `colorError` |
| `radius.button` | `--radius-button` → `--radius-sm` | `borderRadius` |
| `radius.node` | `--radius-node` → `--radius-md` | 节点 / 中型卡片槽 |
| `radius.toolbar` | `--radius-toolbar` → `--radius-lg` | 面板类 `borderRadiusLG` |
| `typography.fontFamily` | `--font-family` | `fontFamily` |
| `typography.baseSize` | `--base-size` | 客户端画布基础值；antd 表单统一 `fontSize: 14` |
| `brand.name/logoUrl/faviconUrl/loginBgUrl` | 不进入颜色令牌 | 标题、资产与登录背景专用处理 |

画布 C-extension 与 antd 无强制映射：`colors.canvasBg → --canvas-bg`、`nodeBg → --canvas-node-bg`、`nodeBorder → --canvas-node-border`、`nodeBorderSelected → --canvas-node-border-selected`、`canvasDot → --canvas-dot`、`edge → --edge`。`--selection` 默认引用品牌色，但若未来独立下发，必须同时更新 CSS、ThemeConfig 类型与选中态对比测试，不能只在组件里覆盖。

**primary-only 白标继承**：只下发 `colors.primary` 而未下发 `colors.nodeBorderSelected` 时，合并结果的 `nodeBorderSelected` 必须等于本次 `primary`；显式下发的 `nodeBorderSelected` 优先并允许独立覆盖；两者都未下发时才使用默认主题的选中色。该规则必须在主题来源层 `mergeTheme` / 服务端等价合并逻辑中、调用 `themeToCssVars()` 前完成，不能仅在 CSS 写 `var(--brand)`：否则合并结果中的旧 `#04caf6` 会被 ThemeProvider inline 写回并覆盖 CSS 别名。`primary: undefined` 视为未下发，不得触发派生或修改默认对象。

### 测试与行为验收

先修正 `packages/shared/src/theme.test.ts` 的旧字面值断言：嵌套文字回退从 `#ffffff99` 改为 `#b2bbc5`，两处画布底从 `#1a1a1a` 改为 `#101315`，节点底从 `#191e26` 改为 `#171b1f`。这些是校正过期 fixture，不是把实现改去迎合旧测试；同时保留现有深合并、undefined 不覆盖和 DEFAULT_THEME 不可变测试。

primary-only 与显式覆盖必须有以下行为测试：

1. `mergeTheme({ colors: { primary: '#123456' } })` 的 resolved `colors.primary` 与 `colors.nodeBorderSelected` 都为 `#123456`，`themeToCssVars()` 输出的 `--brand`、`--canvas-node-border-selected` 也为该解析值。
2. 同时下发 `primary: '#123456'` 与 `nodeBorderSelected: '#abcdef'` 时，显式覆盖保持 `#abcdef`；仅 primary 或 selected 为 undefined 时回退正确，且 DEFAULT_THEME 未被修改。
3. 客户端 ThemeProvider 与后台 AdminThemeProvider 在模拟 primary-only 响应后，向真实 DOM root 写入解析后的两个值；后台还须验证最新 AntD 配置与 `theme.brand` 品牌名/Logo。默认 JSON 与 DEFAULT_THEME、tokens Layer 1 与 `themeToCssVars()` 另有 parity 测试，避免镜像漂移。
4. 字符串 var 断言不能当验收：不得以 `expect(style).toBe('var(--brand)')` 或令牌声明文本证明主题、字号、间距或颜色正确。除 resolved 值单元测试外，还要有 ThemeProvider DOM 行为、三类标题 computed font-size、迁移前后 computed spacing、Select portal 的 computed z-index / 点击，以及 Canvas2D 的 computed color、主题变更重绘次数与最终 `fillStyle` / 像素验证。

space computed 验收建议（须在真实浏览器执行，不能用本段代替实测）：固定同一路由、视口、数据和元素，对代表性项目面板、分享页内容区及一个表单弹窗分别保存迁移前后结果。对每个迁移元素 `el` 记录 `const s = getComputedStyle(el); ({ padding: s.padding, gap: s.gap })`，逐项比较；目标刻度与旧值不同的地方必须标明是预期语义迁移，不得把意外布局变化当成令牌修正。

### 与第②步的边界

第①步（历史）只新增设计合约并修正过期 shared 测试断言，不改生产主题实现。

第②步已接入静态令牌、shared ThemeConfig / 默认 JSON、客户端运行时及后台启动动态合并与 antd 映射。其余工作仍按第 3、4 节完成逐引用字阶与空间迁移，按第 2 节清理异色回退和未注册变量，并按本合约执行 computed 值、键盘、弹窗内 Select、主题变更重绘、1280×800 遮挡与前后截图实测；已接入不等于这些实测已经完成。

## 9. Do / Don't

| Do | Don't |
|---|---|
| 颜色先用语义，组件只消费语义或组件槽 | 发明第二品牌色，或把后台靛蓝继续当下游默认值 |
| 保留现有 ThemeConfig / CSS 名称与白标回退 | 为四层结构再造平行命名、逐组件服务端配置或无用途别名 |
| 使用 8 档字阶、4pt 间距、3 档圆角、七级层级与三档既有动效 | 新增「只差一点」的字号、间距、圆角、z-index 或时长 |
| 页面、弹窗、弹窗内小节逐引用选择标题令牌 | 统一修改根字号，或按 `*Dialog.css` 文件名批量替换所有标题引用 |
| 把可复用视觉决策放进 token；一次性结构尺寸留在组件规则 | 在 JSX / TSX 中写 **nontrivial inline 硬编码** 的颜色、字号、间距、圆角、阴影、z-index 或动效 |
| 对 `0`、百分比、纯布局坐标等无主题含义的平凡值保持简单 | 把每个组件内部值都提升为 token，或为统一而统一 CSS 关键字 |
| 用亮度、描边与状态文字建立层级和可访问性 | 使用彩色渐变、玻璃、霓虹、无意义大阴影或只靠颜色表达状态 |
| 装饰分隔使用低对比线，交互控件使用已验证的 `--stroke-control` | 让 `--border-l1/l2` 同时承担装饰与控件唯一可辨边界 |
| reduced-motion 保留最终状态、短透明度与非空间颜色反馈，逐组件取消空间运动 | 全局设置 `animation-duration: 0.01ms`，或让业务依赖动画结束事件 |
| 用原子变更或保值兼容桥完成 space 迁移，并保留 computed 前后证据 | 留下定义与引用不一致的半改状态，或直接覆盖现有 `--space-*` 编号 |
| 用 resolved 值、DOM 行为、computed style 与真实命中验证合约 | 用字符串 var、令牌文本存在或未经实测的声明冒充视觉 / AA 通过 |
