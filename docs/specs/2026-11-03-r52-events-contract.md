# R52 · 活动/比赛（events）契约

> 对标 LibTV `/events/*`（AI 视频节、动漫大赛、导演挑战）。平台运营活动：用户把自己的
> 项目投稿参赛。纯工程、可验证。

---

## 0. 语义决策

1. **活动由管理后台创建**，客户端只做「浏览 + 详情 + 投稿」。
2. **投稿 = 关联一个自己的项目**（作品 = 已分享或未分享的项目均可，投稿时选项目）。
3. **状态**：`upcoming`（未开始）/ `ongoing`（进行中）/ `ended`（已结束），按起止时间算。
4. **公开只读**：活动列表 / 详情 / 投稿列表是公开的（对标广场，产品能力不做匿名门槛之外的限制）；
   投稿（enter）要求登录 + 项目 owner。

---

## 1. 数据模型（`models.py` 两张新表）

```python
class Event(Base):
    __tablename__ = "events"
    id, name(str128), description(Text), cover_asset_id(uuid nullable),
    start_at(datetime), end_at(datetime), created_at
    # status 不落库，按 start_at/end_at 现算

class EventEntry(Base):
    __tablename__ = "event_entries"
    __table_args__ = (UniqueConstraint("event_id", "project_id"),)
    id, event_id(FK), project_id(FK), user_id(FK), created_at
```

迁移：两张新表进 `EXPECTED_NEW_TABLES`（`events` + `event_entries`）。

---

## 2. API 契约（`routers/events.py`，prefix `/api/events`）

### `GET /api/events` — 活动列表（公开）

按状态分组或直接列表，`ended` 排最后。响应含 `status`（现算）。

### `GET /api/events/{event_id}` — 活动详情（公开）

含 `entry_count`（投稿数）+ 当前用户是否已投稿（若登录）。

### `POST /api/events/{event_id}/enter` — 投稿（登录）

body `{ project_id }`。校验：项目 owner、活动未结束、未重复投稿（409）。

### `GET /api/events/{event_id}/entries` — 投稿列表（公开）

返回投稿的作品（project 摘要 + 作者 + 投稿时间）。

---

## 3. 客户端契约

- `api/client.ts`：`EventItem/EventEntry` DTO + `fetchEvents/fetchEvent/enterEvent/fetchEventEntries`。
- 侧栏（ProjectsView）加「活动」入口 → `EventsView`（活动卡片列表）。
- 活动详情：投稿按钮（选自己的项目 → enter）+ 投稿列表。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（Event/EventEntry） |
| `apps/server/app/routers/events.py` | 服务端（新建） |
| `apps/server/app/schemas.py` | 服务端（Event* schema） |
| `apps/server/app/main.py` | 服务端（include） |
| `apps/server/tests/test_events.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/EventsView.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/project/store.ts` / `App.tsx` / `ProjectsView.tsx` | 客户端（view + 入口） |

**不碰**：`generate.py`、`canvas.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_events.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 活动由管理后台/种子创建，本卡不做管理后台活动 CRUD（后续）。
2. 投稿 = 关联项目，不做「上传独立作品」。
3. 不做投票/评分（依赖运营规则，后续）。
