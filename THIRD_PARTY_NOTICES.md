# 第三方开源组件与独立资产许可声明（THIRD-PARTY NOTICES）

本仓库源代码主协议为根目录 [`LICENSE`](LICENSE)（`Copyright (c) 2026 SilverKurali`）。以下列明本项目中**独立许可的自研资产**以及**内嵌、派生构建、引用或依赖的第三方开源组件**，它们均受各自原许可证与商标要求约束，不受主仓库商业分成条款覆盖。

---

## 一、独立按 MIT 许可的仓库自研资产

### 1. 默认 3D 人物模型 `silver-haired-girl.glb`

- **位置**：`apps/client/public/studios/director3d/assets/silver-haired-girl.glb`
- **原作者与版权**：`Copyright (c) 2026 SilverKurali`
- **许可证**：**MIT License**（独立于主仓库 [`LICENSE`](LICENSE)）
- **完整许可与技术规格**：见 [`apps/client/public/studios/director3d/assets/NOTICE.txt`](apps/client/public/studios/director3d/assets/NOTICE.txt)

---

## 二、内嵌、派生构建与仓库随附的第三方开源组件

### 1. PhotoCraft（`v0.17.0`）

- **上游仓库**：`https://github.com/storytold/photocraft`（Tag `v0.17.0`，Commit `b8c3f3aa8e2918032cadc0e042664414a03be333`）
- **许可证**：**MIT OR Apache-2.0**
- **仓库集成方式**：通过 [`integrations/studios/manifest.json`](integrations/studios/manifest.json) 固定上游 Release 资产与 SHA-256，并在 [`integrations/studios/language/`](integrations/studios/language/) 维护可复现的简体中文派生构建补丁（WASM 二进制产物不进 Git，于构建/打包时拉取或编译并逐文件校验）。
- **上游商标与再分发合规要求**（详见 `integrations/studios/manifest.json` 及上游 `LICENSE-MIT` / `NOTICE` / `ATTRIBUTION.md`）：
  - 修改版或派生构建**必须移除 `PhotoCraft` / `ArtCraft` 品牌名称与标识**，不得以原品牌名义对外发布修改后的派生产物；
  - 随客户端分发的构建产物必须完整保留上游 `LICENSE-MIT`、`LICENSE-APACHE`、`NOTICE` 与 `ATTRIBUTION.md`。

### 2. FilmCraft（`v0.14.0`）

- **上游仓库**：`https://github.com/storytold/filmcraft`（Tag `v0.14.0`，Commit `a2d8e9ce269aba9c399e36262522e11456df6fbf`）
- **许可证**：**MIT OR Apache-2.0**
- **仓库集成方式**：通过 [`integrations/studios/manifest.json`](integrations/studios/manifest.json) 固定上游 Release 资产与 SHA-256，并在 [`integrations/studios/language/`](integrations/studios/language/) 维护可复现的简体中文及偏好持久化派生构建补丁。
- **上游商标与再分发合规要求**（详见 `integrations/studios/manifest.json` 及上游 `LICENSE-MIT` / `NOTICE`）：
  - 修改版或派生构建**必须移除 `FilmCraft` / `ArtCraft` 品牌名称与标识**，不得以原品牌名义对外发布修改后的派生产物；
  - 随客户端分发的构建产物必须完整保留上游 `LICENSE-MIT`、`LICENSE-APACHE` 与 `NOTICE`。

### 3. Noto Sans SC（简体中文字形子集）

- **上游来源**：Google Fonts (`https://github.com/google/fonts`，Commit `2894aab31764f10f29c421bdfd2340d3b382d384`，`ofl/notosanssc/NotoSansSC[wght].ttf`)
- **版权声明**：`Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'`
- **许可证**：**SIL Open Font License 1.1 (`OFL-1.1`)**
- **仓库随附完整许可**：[`integrations/studios/language/fonts/OFL-NotoSansSC.txt`](integrations/studios/language/fonts/OFL-NotoSansSC.txt)
- **用途与约束**：由 [`integrations/studios/language/font-pin.json`](integrations/studios/language/font-pin.json) 确定性裁剪生成的常规字重子集，用于内嵌工作台的简体中文界面渲染；字形文件本身不得单独出售，随软件再分发时须保留上述版权与 `OFL-1.1` 许可文本。

### 4. `grok-bot-avatar-engine`（`0.1.0`）

- **上游仓库**：`https://github.com/RongleCat/grok-bot-avatar-engine`（Commit `5b6fc0314a732f1cec91bd93def0c065e800d0b7`）
- **版权声明**：`Copyright (c) 2026 RongleCat`
- **许可证**：**MIT License**
- **仓库位置与随附许可**：
  - 源码与上游说明：`apps/client/src/vendor/grok-bot-avatar-engine/`（含 `UPSTREAM.md`、`LICENSE`）
  - 公共静态许可文件：`apps/client/public/licenses/grok-bot-avatar-engine.txt`
- **说明**：独立社区项目，非 xAI 官方库。

### 5. Toonflow 方法论技能模板（`Toonflow-app`）

- **上游仓库**：`https://github.com/HBAI-Ltd/Toonflow-app`（`packages/skills`）
- **版权声明**：`Copyright (c) 2026 HBAI-Ltd`
- **许可证**：**MIT License**
- **用途**：用于内置技能库（`apps/server/app/data/skill_catalog.json` 与 `apps/server/app/data/skill_docs.jsonl`）中的 Toonflow 导演/光影/叙事/流程方法论条目，每篇技能文档头部均保留上游来源与 MIT 版权声明。

---

## 三、主要开源框架与运行时依赖

本项目前后端与桌面端构建依赖以下主要开源框架（完整传递依赖清单见 `pnpm-lock.yaml`、`apps/server/requirements.txt` 与 `apps/server/rust/*/Cargo.toml`）：

| 组件 | 用途 | 所在模块 | 许可证 |
|---|---|---|---|
| **React** (`react` / `react-dom`) | 客户端（19.x）与管理后台（18.x）UI 框架 | `apps/client`, `apps/admin` | MIT |
| **React Flow** (`@xyflow/react`) | 无限节点画布与连线编排引擎 | `apps/client` | MIT |
| **Three.js** (`three`) | 3D 导演台 WebGL 场景与 glTF 渲染 | `apps/client` | MIT |
| **Ant Design** (`antd`) | 运营管理后台组件库 | `apps/admin` | MIT |
| **Electron** (`electron`) | 跨平台桌面客户端运行时壳层 | `apps/client` | MIT |
| **electron-updater** / **electron-builder** | 桌面端打包与 `.blockmap` 块级增量自动更新 | `apps/client` | MIT |
| **Zustand** / **Vite** / **Tailwind CSS** | 前端状态管理、构建工具与样式框架 | `apps/client`, `apps/admin` | MIT |
| **FastAPI** (`fastapi`) | 后端异步 HTTP API 框架 | `apps/server` | MIT |
| **SQLAlchemy** (`sqlalchemy`) | SQLite / PostgreSQL ORM 与迁移核心 | `apps/server` | MIT |
| **Uvicorn** / **Pydantic** / **Alembic** / **HTTPX** | ASGI 服务、数据校验、迁移工具与异步客户端 | `apps/server` | BSD-3-Clause / MIT |
| **psycopg** (`psycopg[binary]`) | PostgreSQL 驱动 | `apps/server` | LGPL-3.0 |
| **PyO3** (`pyo3`) | Rust-Python 原生扩展绑定框架 | `apps/server/rust/*` | Apache-2.0 OR MIT |
| **Serde** (`serde`, `serde_json`) | Rust 序列化与 JSON 解析 | `apps/server/rust/*` | Apache-2.0 OR MIT |

---

## 四、随附第三方 MIT 许可证全文

### `Toonflow-app`（MIT License）

```text
MIT License

Copyright (c) 2026 HBAI-Ltd

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT, OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### `grok-bot-avatar-engine`（MIT License）

```text
MIT License

Copyright (c) 2026 RongleCat

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT, OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
