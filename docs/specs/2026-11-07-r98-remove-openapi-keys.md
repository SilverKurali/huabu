# R98 · 对外 API Key 功能下线（业主决策：暂不开放外界调用）

日期：2026-11-07
关联：`app/routers/openapi.py`、`project/ProjectsView.tsx`

## 0. 决策

业主确认不准备让外界通过 API 调用本平台，开放平台钥匙管理功能整体下线。
该功能此前只有钥匙管理（`/api/openapi/keys` CRUD + `/me`），**外部调用端点
本身从未实现**，属半成品——下线无任何存量用户影响。

## 1. 改动（全部可逆）

**客户端**：
- `ProjectsView.tsx`：侧栏「API Key」导航按钮、`apiKeysOpen` state、
  `KeyIcon` 图标组件、对话框渲染全部移除；
- `api/client.ts`：`createApiKey` / `listApiKeys` / `deleteApiKey` 三个函数与
  `ApiKeySummary` / `ApiKeyCreated` 类型删除；
- `ApiKeyDialog.tsx` 文件删除（无独立测试，无其他引用）。

**服务端**：
- `main.py`：`app.include_router(openapi.router)` 注释下线，注释写明原因与
  一行恢复方式；`openapi.py` 代码原样保留；
- `tests/test_openapi_keys.py`：模块级 `pytestmark = skip`（4 skipped），
  恢复路由后删一行即回。

## 2. 验证

- 活接口：`GET /api/openapi/keys` → **404**（uvicorn 热载后实测）；
- 服务端冒烟 `test_auth + test_canvases` 16 例绿（全量 1052 于本日早些时候全绿，
  本轮服务端仅动挂载注释与 skip 标记）；
- 客户端 tsc / build / 全量 2891 例绿；真浏览器主页导航确认「API Key」入口消失、
  无控制台报错。

## 3. 恢复方式（未来要开放时）

1. `app/main.py` 取消 `# app.include_router(openapi.router)` 注释；
2. `tests/test_openapi_keys.py` 删除 `pytestmark` 行；
3. 恢复客户端入口（git revert 本提交即可拿到按钮/对话框/API 函数）。
