# R77 站内信 / 公告中心契约

> 依赖：R75 个人中心入口（ProfileView 已有「站内信」Tab 占位）。

## 目标

登录用户在个人中心查看站内公告（多条、可标已读）；管理员在后台发布/管理公告。

## 语义决策

1. **Announcement 表**：`id`(Uuid PK)、`title`(String 255)、`content`(Text)、`created_at`/`updated_at`(DateTime tz)。公告是**广播**（所有用户可见）。
2. **AnnouncementRead 表**：`user_id`(FK users.id) + `announcement_id`(FK announcements.id)，`(user_id, announcement_id)` 唯一，`read_at`(DateTime tz)。已读按用户记录。
3. **端点**：
   - `GET /api/announcements`（登录）：倒序列表，每项带 `read: bool`；返回 `{items, total, unread}`。
   - `POST /api/announcements/{id}/read`（登录）：标记已读（幂等，已读再标 no-op）。
   - `GET /api/admin/announcements`（admin）：倒序列表（含 `read_count` 可选，先不做）。
   - `POST /api/admin/announcements`（admin）：发公告（title+content）。
   - `DELETE /api/admin/announcements/{id}`（admin）：删除公告（级联删已读记录）。
4. **客户端**：ProfileView「站内信」Tab 换掉占位 → 公告列表（标题/时间/未读红点）→ 点开详情（标题+正文+时间）并自动标记已读。
5. **admin**：`Announcements.tsx`（新）：列表 + 发布 Drawer（title+content）+ 删除 Popconfirm；NAV 归入「运营」组（意见反馈旁）。
6. 保留现有 `client_notice` 单条公告（NoticeBanner），R77 是独立的多条公告中心，两者并存。

## 文件清单

- 改 `apps/server/app/models.py`：`Announcement`、`AnnouncementRead` 表。
- 改 `apps/server/app/schemas.py`：`AnnouncementIn`/`AnnouncementOut`。
- 新 `apps/server/app/routers/announcements.py`：列表/已读/发布/删除。
- 改 `apps/server/app/main.py`：挂 `announcements.router`。
- 新 `apps/server/scripts_migrate_r77.py`：建表（幂等）。
- 新 `apps/server/tests/test_announcements.py`。
- 改 `apps/client/src/api/client.ts`：`listAnnouncements`/`markAnnouncementRead`。
- 改 `apps/client/src/pages/ProfileView.tsx` + `.css`：站内信 Tab 列表 + 详情。
- 改 `apps/client/src/pages/ProfileView.test.tsx`。
- 改 `apps/admin/src/api.ts` + 新 `apps/admin/src/pages/Announcements.tsx` + 改 `apps/admin/src/App.tsx`。

## 门禁

typecheck / lint / build，服务端 pytest + 客户端 vitest，全 exit 0。
