# R53 · 课程 / 学院（course）契约

> 对标 LibTV `/api/course/v1/*`（教程 / 学院 / 大师课）。教用户怎么做 AI 短剧的图文教程，
> 获客 / 留存内容。纯工程、可验证。

---

## 0. 语义决策

1. **课程是图文教程**：正文是 Markdown 文本（不做视频托管，视频 URL 可选字段）。
2. **分类**：`tutorial`（教程）/ `academy`（学院）/ `masterclass`（大师课）。
3. **公开只读**：课程列表 / 详情公开（对标广场，产品能力不做匿名门槛之外的限制）。
4. **课程由管理后台 / 种子创建**，客户端只读。

---

## 1. 数据模型（`models.py` 一张新表）

```python
class Course(Base):
    __tablename__ = "courses"
    id, category(str16), title(str128), description(Text),
    body(Text), cover_asset_id(uuid nullable), created_at
```

迁移：新表进 `EXPECTED_NEW_TABLES`（`courses`）。

---

## 2. API 契约（`routers/courses.py`，prefix `/api/courses`）

### `GET /api/courses?category=` — 课程列表（公开）

按 `created_at` 倒序；`category` 可选筛选。返回摘要（不含 body）。

### `GET /api/courses/{course_id}` — 课程详情（公开）

返回完整 body。

---

## 3. 客户端契约

- `api/client.ts`：`CourseItem/CourseDetail` DTO + `fetchCourses/fetchCourse`。
- 侧栏（ProjectsView）加「学院」入口 → `CoursesView`（课程卡片列表 + 分类筛选）。
- 详情：正文渲染（Markdown → 纯文本/简单换行，不引入 markdown 库）。

---

## 4. 文件所有权

| 文件 | 归属 |
|---|---|
| `apps/server/app/models.py` | 服务端（Course 表） |
| `apps/server/app/routers/courses.py` | 服务端（新建） |
| `apps/server/app/schemas.py` | 服务端（Course* schema） |
| `apps/server/app/main.py` | 服务端（include） |
| `apps/server/tests/test_courses.py` | 服务端（新建） |
| `apps/server/tests/test_migrate.py` | 服务端（EXPECTED_NEW_TABLES） |
| `apps/client/src/api/client.ts` | 客户端 |
| `apps/client/src/project/CoursesView.tsx` + `.css` | 客户端（新建） |
| `apps/client/src/project/store.ts` / `App.tsx` / `ProjectsView.tsx` | 客户端 |

**不碰**：`generate.py`、`canvas.py`。

---

## 5. 验收

```bash
cd apps/server && .venv/bin/python -m pytest tests/test_courses.py tests/test_migrate.py -q
npm run typecheck && npm run lint && npm run test && npm run build
```

---

## 6. 边界

1. 课程正文是 Markdown 文本，前端做简单换行渲染，不引入 markdown 解析库。
2. 课程由管理后台/种子创建，本卡不做课程 CRUD。
3. 不做视频托管（video_url 是可选外部链接）。
