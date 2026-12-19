/**
 * 管理员内容治理与沟通域能力表（admin-content，17 条路由）。
 *
 * 覆盖：
 *   - 站内公告：列表 / 发布广播 / 级联删除（3）
 *   - 案例审核：待审与历史列表 / 通过 / 驳回（3）
 *   - 意见反馈：列表 / 更新处理状态（2）
 *   - 论坛治理：新建版块 / 删版块 / 删帖 / 删回复（4）
 *   - 站内私信：已发列表 / 定向发送 / 删除（3）
 *   - 内容举报：举报列表 / 标记已处理（2）
 *
 * 仅由运维版 CLI/MCP 加载，绝不进入创作者插件产物。
 */
import { makeRouteOp } from '../transport.mjs';

export const ADMIN_CONTENT_OPERATIONS = [
  // ---------------- 站内公告（announcements） ----------------
  makeRouteOp({
    name: 'admin.announcements.list',
    cli: 'admin announcements list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/announcements',
    summary: '查看管理后台站内公告列表（倒序）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.announcements.create',
    cli: 'admin announcements create',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/announcements',
    summary: '发布站内公告（广播给所有用户，标题 ≤255 字且正文非空）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'title', type: 'string', required: true, desc: '公告标题（1..255 字）' },
      { name: 'content', type: 'string', required: true, desc: '公告正文内容（非空）' },
    ],
    body: ['title', 'content'],
  }),
  makeRouteOp({
    name: 'admin.announcements.delete',
    cli: 'admin announcements delete',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/announcements/{announcement_id}',
    summary: '删除指定站内公告，并级联删除所有用户的已读记录',
    scope: 'write',
    danger: true,
    args: [{ name: 'announcement_id', type: 'string', required: true, desc: '公告 UUID' }],
  }),

  // ---------------- 案例审核（case-submissions） ----------------
  makeRouteOp({
    name: 'admin.cases.list',
    cli: 'admin cases list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/case-submissions',
    summary: '查看案例发布审核列表（默认全部，可按状态筛选并支持游标或页码分页）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'status', type: 'string', desc: '按审核状态筛选：pending / approved / rejected' },
      { name: 'cursor', type: 'string', desc: '上一页返回的游标 next_cursor（传入时优先按游标翻页）' },
      { name: 'page', type: 'int', desc: '页码（默认 1，传 cursor 时忽略）' },
      { name: 'size', type: 'int', desc: '每页条数（默认 20，上限 100）' },
    ],
    query: ['status', 'cursor', 'page', 'size'],
  }),
  makeRouteOp({
    name: 'admin.cases.approve',
    cli: 'admin cases approve',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/case-submissions/{submission_id}/approve',
    summary: '审核通过案例发布（仅 pending 状态可审；通过后即公开展示于案例库并记审计）',
    scope: 'write',
    danger: true,
    args: [{ name: 'submission_id', type: 'string', required: true, desc: '案例提交记录 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.cases.reject',
    cli: 'admin cases reject',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/case-submissions/{submission_id}/reject',
    summary: '驳回案例发布并向作者展示驳回理由（仅 pending 状态可审，理由必填且 ≤200 字）',
    scope: 'write',
    danger: true,
    args: [{ name: 'submission_id', type: 'string', required: true, desc: '案例提交记录 UUID' }],
    options: [
      { name: 'reason', type: 'string', required: true, desc: '驳回理由（必填，最多 200 字，将原样展示给作者）' },
    ],
    body: ['reason'],
  }),

  // ---------------- 意见反馈（feedback） ----------------
  makeRouteOp({
    name: 'admin.feedback.list',
    cli: 'admin feedback list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/feedback',
    summary: '查看用户意见反馈列表（倒序，含提交人账号与联系方式）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.feedback.update',
    cli: 'admin feedback update',
    domain: 'admin',
    method: 'PUT',
    path: '/api/admin/feedback/{feedback_id}',
    summary: '更新用户意见反馈处理状态（pending / resolved）',
    scope: 'write',
    danger: true,
    args: [{ name: 'feedback_id', type: 'string', required: true, desc: '意见反馈 UUID' }],
    options: [
      { name: 'status', type: 'string', required: true, desc: '目标处理状态：pending 或 resolved' },
    ],
    body: ['status'],
  }),

  // ---------------- 论坛治理（forum） ----------------
  makeRouteOp({
    name: 'admin.forum.create-category',
    cli: 'admin forum create-category',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/forum/categories',
    summary: '新建论坛版块（版块名全局唯一，可设简介与排序权重）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'name', type: 'string', required: true, desc: '版块名称（1..100 字，重名返回 409）' },
      { name: 'description', type: 'string', desc: '版块简介（最多 500 字，默认空串）' },
      { name: 'sort-order', type: 'int', desc: '排序权重（整数，数值越小越靠前，默认 0）' },
    ],
    body: ['name', 'description', 'sort-order'],
  }),
  makeRouteOp({
    name: 'admin.forum.delete-category',
    cli: 'admin forum delete-category',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/forum/categories/{category_id}',
    summary: '删除论坛版块，并级联删除其下全部帖子与回复',
    scope: 'write',
    danger: true,
    args: [{ name: 'category_id', type: 'string', required: true, desc: '论坛版块 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.forum.delete-post',
    cli: 'admin forum delete-post',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/forum/posts/{post_id}',
    summary: '删除论坛单条回复，并将所属帖子回复数减 1',
    scope: 'write',
    danger: true,
    args: [{ name: 'post_id', type: 'string', required: true, desc: '论坛回复 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.forum.delete-topic',
    cli: 'admin forum delete-topic',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/forum/topics/{topic_id}',
    summary: '删除论坛帖子，并级联删除其下所有回复',
    scope: 'write',
    danger: true,
    args: [{ name: 'topic_id', type: 'string', required: true, desc: '论坛帖子 UUID' }],
  }),

  // ---------------- 站内私信（messages） ----------------
  makeRouteOp({
    name: 'admin.messages.list',
    cli: 'admin messages list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/messages',
    summary: '查看管理员已发站内私信列表（倒序，含收信人账号与已读状态）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.messages.send',
    cli: 'admin messages send',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/messages',
    summary: '管理员按账号向指定用户发送站内私信',
    scope: 'write',
    danger: true,
    options: [
      { name: 'recipient-account', type: 'string', required: true, desc: '收信人账号名（1..64 字，需为已存在用户）' },
      { name: 'title', type: 'string', required: true, desc: '私信标题（1..255 字）' },
      { name: 'content', type: 'string', required: true, desc: '私信正文内容（非空）' },
    ],
    body: ['recipient-account', 'title', 'content'],
  }),
  makeRouteOp({
    name: 'admin.messages.delete',
    cli: 'admin messages delete',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/messages/{message_id}',
    summary: '删除指定站内私信（管理后台内容治理）',
    scope: 'write',
    danger: true,
    args: [{ name: 'message_id', type: 'string', required: true, desc: '私信 UUID' }],
  }),

  // ---------------- 内容举报（reports） ----------------
  makeRouteOp({
    name: 'admin.reports.list',
    cli: 'admin reports list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/reports',
    summary: '查看用户内容举报列表（倒序，含被举报作品名、举报人账号与公开分享令牌）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.reports.resolve',
    cli: 'admin reports resolve',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/reports/{report_id}/resolve',
    summary: '标记指定内容举报为已处理（status 置为 resolved）',
    scope: 'write',
    danger: true,
    args: [{ name: 'report_id', type: 'string', required: true, desc: '举报记录 UUID' }],
  }),
];
