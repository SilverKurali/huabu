# R55 · 举报（report）契约

> 对标 LibTV 的 `report` 端点。内容治理基础：用户举报不当作品，管理后台可见并可处理。
> 纯工程、可验证。

---

## 0. 语义决策

1. **举报对象 = 已分享的项目**（作品），本轮只做 project，不做评论举报。
2. **举报记录状态**：`pending`（待处理）/ `resolved`（已处理）。
3. **同一用户对同一作品只记一次**（`(target_id, reporter_id)` 唯一，重复举报 409）。

---

## 1. 数据模型（`models.py` 一张新表）

```python
class Report(Base):
    __tablename__ = "reports"
    __table_args__ = (UniqueConstraint("target_type", "target_id", "reporter_id"),)
    id, target_type(str16), target_id(uuid), reporter_id(FK users),
    reason(Text), status(str16 default "pending"), created_at
```

迁移：新表进 `EXPECTED_NEW_TABLES`（`reports`）。

---

## 2. API 契约

### `POST /api/reports` — 举报（登录）

body `{ target_type: "project", target_id, reason }`。校验：目标是已分享的项目（share_token 非空）；
reason 非空、≤500 字。重复举报 409。响应 `{ id, status }`。

### `GET /api/admin/reports` — 举报列表（管理后台，admin）

按 `created_at` 倒序，返回举报 + 被举报作品名 + 举报人账号。

### `POST /api/admin/reports/{report_id}/resolve` — 标记已处理（admin）

`status = "resolved"`。

---

## 3. 客户端契约

- 分享页（`ShareView`）加「举报」按钮 → 弹窗填原因 → `POST /api/reports`。
- 管理后台加「举报」页（列表 + 标记已处理）。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（Report 表） |
| `apps/server/app/routers/reports.py` | 服务端（新建，POST /api/reports） |
| `apps/server/app/routers/admin.py` 或 `admin_console.py` | 服务端（举报列表 + resolve） |
| `apps/server/app/schemas.py` | 服务端（Report* schema） |
| `apps/server/app/main.py` | 服务端（include） |
| `apps/server/tests/test_reports.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES） |
| `apps/client/src/pages/ShareView.tsx` | 客户端（举报按钮） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/admin/src/pages/Reports.tsx` | 管理后台（新建） |

**不碰**：`generate.py`、`canvas.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_reports.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 只做 project 举报，不做评论举报。
2. 举报只记录，不下架（下架由管理员手动处理，本卡不做自动下架）。
3. 同一用户对同一作品只记一次。
