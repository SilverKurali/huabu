# R89 原生 select 全量换自绘下拉 + 工作台开源入口收进「使用说明与许可」

> 依赖：`apps/client/src/components/Select.tsx`（新增共享控件）、工作台外壳
> `apps/client/src/studios/host/StudioHost.tsx`、资源登记表 `studios/resources/registry.ts`。

## 目标

1. **彻底解决原生 `<select>` 弹层配色**：白底白字、选项不可读、个别环境交互异常。
2. **内置编辑器的启动页不再露出官网 / Discord / 源码链接**，这些入口统一收进外壳的
   「使用说明与许可」面板。

## 语义决策

### 一、原生 select 换自绘下拉

- 原生 `<select>` 的弹层由浏览器 / 桌面环境（GTK、Electron 内嵌 WebView）自己绘制，
  **不继承页面 CSS**。此前两次尝试（`color-scheme`、`option` 上色 + `!important`）
  在部分环境仍失败，且视频剪辑台的导出格式下拉在 MOV 上会闪退。
  结论：**不再修原生弹层，直接换方案**。
- 新控件 `components/Select.tsx`：
  - 触发按钮 `role="combobox"`，带 `data-value`（当前值）与 `data-testid`；
  - 菜单 portal 到 `document.body`，`position: fixed`，空间不足自动上翻，
    因此不会被弹窗/滚动容器的 `overflow: hidden` 裁掉；
  - 选项 `role="option"` 按钮，带 `data-value`；支持 `group` 分组标题、`disabled`；
  - 点外部 / Esc 关闭，滚动与窗口尺寸变化时重定位。
- 基础样式 `Select.css` 用 `:where(.hb-select)` 把特异性压到 0，
  调用方的 `.dp-input` / `.cp-input` / `.ev-select` 等类名可稳定覆盖，不依赖打包顺序。
- **与原生行为对齐**：当前值不在选项里（模型下架、目录刷新）时按钮显示为空，
  不把已经选不到的 id 当标签展示。
- 替换范围：工作台外壳 3 个、提示词面板 3 个、转写 / 配音 / 角色卡 / 导演台 /
  技能库 / 分镜表 / AI 拆镜 / 引导模板 / 事件视图 / 素材库筛选 / 角色分享，共 21 处。

### 二、工作台开源入口收拢

- `registry.ts` 新增 `website`（项目官网）与 `issues`（问题反馈）两个固定字段：
  - PhotoCraft：`https://getartcraft.com/apps/photocraft`；
  - FilmCraft：`https://getartcraft.com/apps/filmcraft`。
- 「使用说明与许可」面板列出：项目官网 / 源码仓库 / 使用文档 / 问题反馈，
  开源项目的对外入口只在这里给，外壳其它地方不再重复。
- **诚实边界**：内置编辑器启动页里的「加入 ArtCraft Discord」与页脚
  「官网 · GitHub · ArtCraft」是**上游 Rust/egui 画在 canvas 上的**，
  字串编译进 WASM（PhotoCraft 的还在 gzip 分包里），宿主无法用 DOM/CSS 删除。
  移除它们必须按 `integrations/studios/language/` 的派生构建流程改上游源码后重编 WASM
  （需要 trunk 0.21.14 / wasm-bindgen 0.2.129 + 上游 tar 包）。
  本次不改 WASM；`VENDOR.json` 与发行包哈希保持不变。

## 文件清单

- 新 `apps/client/src/components/Select.tsx`、`Select.css`。
- 新 `apps/client/src/test/selectHelpers.ts`（`selectOption` / `pickOption` /
  `selectValue` / `optionValues` / `optionLabels` / `optionEntries`）。
- 改 21 处调用点（见上）+ 7 个测试文件迁移到「点开 → 点选项」写法。
- 改 `studios/resources/registry.ts`、`studios/host/StudioHost.tsx`（面板链接）。
- 改 `studios/__tests__/host.test.tsx`（断言官网/仓库/issues 三个链接）。

## 非目标

- 不重编两套工作室的 WASM，不改上游发行包与许可文件。
- 不引入第三方 UI 库（antd 只在管理端用），避免带进整套主题。

## 门禁

client tsc + vitest（162 文件 / 2852 例）+ 全仓 lint + `npm run build`，
服务端 pytest 全绿。
