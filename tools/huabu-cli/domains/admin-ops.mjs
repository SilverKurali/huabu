/**
 * 管理员运维域能力表（admin-ops，53 条路由）。
 *
 * 覆盖：admin-agent / console 审计与 CSV 导出 / dashboard 待办 / free-quota /
 * ledger 别名 / mailboxes / models & catalog / providers & keys & 模板 /
 * recharge-requests / settings / tasks / trends / usage budget / users。
 *
 * 安全红线：
 *   - 仅由运维版 CLI/MCP 加载，绝不进入创作者插件产物；
 *   - 所有写操作（scope='write'）一律标 `danger: true`，无 `--yes` / `yes: true` 零请求拒绝；
 *   - 所有非 danger 操作一律为只读 GET（scope='read'）。
 */
import { UsageError } from '../parse.mjs';
import { SSE_TIMEOUT_MS, makeRouteOp } from '../transport.mjs';

const AGENT_CHAT_OPTIONS = [
  { name: 'message', type: 'string', required: true, desc: '发给管理助手的自然语言指令（1..2000 字）' },
  { name: 'model-id', type: 'string', required: true, desc: '已启用的文本模型业务 id 或上架 uid' },
  { name: 'session-id', type: 'string', desc: '已有会话 UUID（省略则新建会话）' },
  {
    name: 'history',
    type: 'json',
    desc: '兼容旧前端的历史消息数组 JSON（如 [{"role":"user","content":"..."}]；有 session-id 时服务端以库内记录为准）',
  },
];

function buildTodoKeyBody(p) {
  const body = {};
  if (p.key !== undefined) body.key = p.key;
  if (p['todo-id'] !== undefined) body.todo_id = p['todo-id'];
  if (!body.key && !body.todo_id) {
    throw new UsageError('必须提供 --key 或 --todo-id 指定待办类别键');
  }
  return body;
}

function buildPartialBody(fields, p, hint) {
  const body = {};
  for (const field of fields) {
    if (p[field] !== undefined) {
      body[field.replace(/-/g, '_')] = p[field];
    }
  }
  if (Object.keys(body).length === 0) {
    throw new UsageError(`至少要提供一个修改字段：${hint}`);
  }
  return body;
}

export const ADMIN_OPS_OPERATIONS = [
  // ========================================================================= //
  // 1. 管理助手（Admin Agent，7 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.agent.chat',
    cli: 'admin agent chat',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/agent/chat',
    summary: '向管理助手发起一次对话（同步返回回复、查询表格与待确认提案，调用上游文本模型并落库会话消息）',
    scope: 'write',
    danger: true,
    timeoutMs: 60000,
    options: AGENT_CHAT_OPTIONS,
    body: ['message', 'model-id', 'session-id', 'history'],
  }),
  makeRouteOp({
    name: 'admin.agent.chat-stream',
    cli: 'admin agent chat-stream',
    domain: 'admin',
    mode: 'sse',
    method: 'POST',
    path: '/api/admin/agent/chat/stream',
    summary: '流式向管理助手发起对话（消费 SSE 事件流直至结束，返回结构化 events、拼接 text 与 done 提案载荷）',
    scope: 'write',
    danger: true,
    timeoutMs: SSE_TIMEOUT_MS,
    options: AGENT_CHAT_OPTIONS,
    body: ['message', 'model-id', 'session-id', 'history'],
  }),
  makeRouteOp({
    name: 'admin.agent.proposal-get',
    cli: 'admin agent proposal-get',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/agent/proposals/{proposal_id}',
    summary: '查询管理助手单条提案详情（内容、状态、过期时间与执行结果）',
    scope: 'read',
    danger: false,
    args: [{ name: 'proposal_id', type: 'string', required: true, desc: '提案 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.agent.proposal-confirm',
    cli: 'admin agent proposal-confirm',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/agent/proposals/{proposal_id}/confirm',
    summary: '确认并原子执行一条管理助手提案（会修改真实业务配置并写入审计记录）',
    scope: 'write',
    danger: true,
    args: [{ name: 'proposal_id', type: 'string', required: true, desc: '待确认的提案 UUID' }],
    options: [
      { name: 'confirm-token', type: 'string', desc: '一次性确认口令（来自提案响应，默认空串）' },
    ],
    body: (p) => ({ confirm_token: p['confirm-token'] ?? '' }),
  }),
  makeRouteOp({
    name: 'admin.agent.sessions',
    cli: 'admin agent sessions',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/agent/sessions',
    summary: '列出当前管理员的管理助手历史会话概要（按最近更新时间倒序）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.agent.session-delete',
    cli: 'admin agent session-delete',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/agent/sessions/{session_id}',
    summary: '删除管理助手会话及其全部消息（不可撤销；独立提案与审计留痕不受影响）',
    scope: 'write',
    danger: true,
    args: [{ name: 'session_id', type: 'string', required: true, desc: '会话 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.agent.session-messages',
    cli: 'admin agent session-messages',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/agent/sessions/{session_id}/messages',
    summary: '读取指定管理助手会话的全部历史消息与查询表格',
    scope: 'read',
    danger: false,
    args: [{ name: 'session_id', type: 'string', required: true, desc: '会话 UUID' }],
  }),

  // ========================================================================= //
  // 2. 控制台审计与 CSV 导出（Console，3 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.console.audit',
    cli: 'admin console audit',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/console/audit',
    summary: '分页查看后台操作审计记录（管理 Agent 经提案确认执行及人工审计动作）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'page', type: 'int', desc: '页码（默认 1）' },
      { name: 'size', type: 'int', desc: '每页条数（默认 20）' },
    ],
    query: ['page', 'size'],
  }),
  makeRouteOp({
    name: 'admin.ledger.export',
    cli: 'admin ledger export',
    domain: 'admin',
    mode: 'binary',
    method: 'GET',
    path: '/api/admin/console/ledger/export',
    summary: '按筛选条件导出账本流水 CSV（不分页上限 1 万行；传 --out 落盘，否则返回 base64）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'q', type: 'string', desc: '关键字（账号/备注/关联 id）' },
      { name: 'wallet', type: 'string', desc: '钱包类型（paid / free）' },
      { name: 'kind', type: 'string', desc: '流水类型（如 consume / recharge / manual / refund）' },
      { name: 'user-id', type: 'string', desc: '指定用户 UUID' },
      { name: 'window', type: 'string', desc: '时间窗（省略则导出全部匹配流水）' },
      { name: 'date-from', type: 'string', desc: '自定义起始日期（YYYY-MM-DD）' },
      { name: 'date-to', type: 'string', desc: '自定义结束日期（YYYY-MM-DD）' },
    ],
    query: ['q', 'wallet', 'kind', 'user-id', 'window', 'date-from', 'date-to'],
  }),
  makeRouteOp({
    name: 'admin.tasks.export',
    cli: 'admin tasks export',
    domain: 'admin',
    mode: 'binary',
    method: 'GET',
    path: '/api/admin/console/tasks/export',
    summary: '按筛选条件导出全局任务列表 CSV（传 --out 保存到本地文件，否则返回 base64）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'q', type: 'string', desc: '关键字（账号/节点/错误码）' },
      { name: 'status', type: 'string', desc: '任务状态（pending / running / succeeded / failed）' },
      { name: 'wallet', type: 'string', desc: '钱包类型（paid / free）' },
    ],
    query: ['q', 'status', 'wallet'],
  }),

  // ========================================================================= //
  // 3. 工作台待办（Dashboard Todos，3 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.dashboard.todo-dismiss',
    cli: 'admin dashboard todo-dismiss',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/dashboard/todos/dismiss',
    summary: '忽略一条工作台待办提醒（写入 app_settings，默认 7 天后自动失效）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'key', type: 'string', desc: '待办类别键（与 --todo-id 二选一）' },
      { name: 'todo-id', type: 'string', desc: '待办 id（兼容旧字段名，与 --key 等价）' },
    ],
    body: buildTodoKeyBody,
  }),
  makeRouteOp({
    name: 'admin.dashboard.todos-dismissed',
    cli: 'admin dashboard todos-dismissed',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/dashboard/todos/dismissed',
    summary: '查看工作台已忽略待办清单（含到期时间、操作人与是否已过期）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.dashboard.todo-restore',
    cli: 'admin dashboard todo-restore',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/dashboard/todos/restore',
    summary: '恢复（撤销忽略）一条工作台待办提醒（写回 app_settings）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'key', type: 'string', desc: '待办类别键（与 --todo-id 二选一）' },
      { name: 'todo-id', type: 'string', desc: '待办 id（兼容旧字段名，与 --key 等价）' },
    ],
    body: buildTodoKeyBody,
  }),

  // ========================================================================= //
  // 4. 免费额度运维（Free Quota，5 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.free-quota.adjust',
    cli: 'admin free-quota adjust',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/free-quota/adjust',
    summary: '人工增减单个用户的免费积分余额（仅影响免费钱包并记账本与审计，不幂等）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'user-id', type: 'string', required: true, desc: '目标用户 UUID' },
      { name: 'amount', type: 'int', required: true, desc: '调整免费积分数（正数发放、负数扣减）' },
      { name: 'note', type: 'string', desc: '写进账本与审计的调整备注' },
    ],
    body: ['user-id', 'amount', 'note'],
  }),
  makeRouteOp({
    name: 'admin.free-quota.audits',
    cli: 'admin free-quota audits',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/free-quota/audits',
    summary: '查看免费额度策略修改、人工发放与人工调整的历史审计日志',
    scope: 'read',
    danger: false,
    options: [{ name: 'limit', type: 'int', desc: '返回条数上限（默认 20，最大 200）' }],
    query: ['limit'],
  }),
  makeRouteOp({
    name: 'admin.free-quota.grant',
    cli: 'admin free-quota grant',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/free-quota/grant',
    summary: '人工触发当日免费额度发放（支持单用户或全体启用用户，当日幂等并写入审计）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'scope', type: 'string', desc: '发放范围：user（单用户，默认）或 all（全体启用用户）' },
      { name: 'user-id', type: 'string', desc: '目标用户 UUID（scope=user 时必填）' },
      { name: 'day', type: 'string', desc: '发放日期（YYYY-MM-DD，服务端仅允许当日，省略默认今天）' },
    ],
    body: (p) => {
      const scope = p.scope ?? 'user';
      if (scope !== 'user' && scope !== 'all') {
        throw new UsageError('--scope 只能是 user 或 all');
      }
      if (scope === 'user' && !p['user-id']) {
        throw new UsageError('--scope user 时必须提供 --user-id');
      }
      const body = { scope };
      if (p['user-id'] !== undefined) body.user_id = p['user-id'];
      if (p.day !== undefined) body.day = p.day;
      return body;
    },
  }),
  makeRouteOp({
    name: 'admin.free-quota.preview',
    cli: 'admin free-quota preview',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/free-quota/preview',
    summary: '预览全站发放一轮免费额度将影响的用户人数与总积分（只读，不落库）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.free-quota.user',
    cli: 'admin free-quota user',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/free-quota/user',
    summary: '按账号名查询单个用户的当日免费额度余额与发放现状',
    scope: 'read',
    danger: false,
    options: [{ name: 'account', type: 'string', required: true, desc: '用户账号名' }],
    query: ['account'],
  }),

  // ========================================================================= //
  // 5. 账本统一前缀别名（Ledger Alias，1 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.ledger.list',
    cli: 'admin ledger list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/ledger',
    summary: '查询账本流水（/api/admin/ledger 统一前缀端点，支持时间窗、日期区间与游标/页码翻页）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'q', type: 'string', desc: '关键字（账号/备注/关联 id）' },
      { name: 'wallet', type: 'string', desc: '钱包类型（paid / free）' },
      { name: 'kind', type: 'string', desc: '流水类型（如 consume / recharge / manual / refund）' },
      { name: 'user-id', type: 'string', desc: '指定用户 UUID' },
      { name: 'window', type: 'string', desc: '时间窗（today / 7d / 30d / all，默认近 7 天）' },
      { name: 'date-from', type: 'string', desc: '自定义起始日期（YYYY-MM-DD）' },
      { name: 'date-to', type: 'string', desc: '自定义结束日期（YYYY-MM-DD）' },
      { name: 'cursor', type: 'string', desc: '游标分页 token（上一页返回的 next_cursor）' },
      { name: 'page', type: 'int', desc: '页码（偏移分页兼容参数）' },
      { name: 'size', type: 'int', desc: '每页条数' },
    ],
    query: ['q', 'wallet', 'kind', 'user-id', 'window', 'date-from', 'date-to', 'cursor', 'page', 'size'],
  }),

  // ========================================================================= //
  // 6. 发件邮箱管理（Mailboxes，5 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.mailboxes.list',
    cli: 'admin mailboxes list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/mailboxes',
    summary: '列出所有 SMTP 发件邮箱配置（不回显 SMTP 密码）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.mailboxes.create',
    cli: 'admin mailboxes create',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/mailboxes',
    summary: '新增一个 SMTP 发件邮箱配置（用于注册验证码等系统邮件发送）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'name', type: 'string', required: true, desc: '发件邮箱显示名称（1..64 字）' },
      { name: 'smtp-host', type: 'string', required: true, desc: 'SMTP 服务器主机名' },
      { name: 'smtp-port', type: 'int', desc: 'SMTP 端口（1..65535，默认 587）' },
      { name: 'smtp-username', type: 'string', required: true, desc: 'SMTP 登录用户名' },
      { name: 'smtp-password', type: 'string', required: true, secret: true, desc: 'SMTP 登录密码' },
      { name: 'from-email', type: 'string', required: true, desc: '发件人邮箱地址' },
      { name: 'from-name', type: 'string', desc: '发件人展示名（可选）' },
      { name: 'use-tls', type: 'boolean', desc: '是否启用 TLS（默认 true）' },
      { name: 'enabled', type: 'boolean', desc: '是否启用该发件邮箱（默认 true）' },
    ],
    body: [
      'name',
      'smtp-host',
      'smtp-port',
      'smtp-username',
      'smtp-password',
      'from-email',
      'from-name',
      'use-tls',
      'enabled',
    ],
  }),
  makeRouteOp({
    name: 'admin.mailboxes.delete',
    cli: 'admin mailboxes delete',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/mailboxes/{mailbox_id}',
    summary: '永久删除指定 SMTP 发件邮箱配置（不可撤销）',
    scope: 'write',
    danger: true,
    args: [{ name: 'mailbox_id', type: 'string', required: true, desc: '发件邮箱 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.mailboxes.update',
    cli: 'admin mailboxes update',
    domain: 'admin',
    method: 'PUT',
    path: '/api/admin/mailboxes/{mailbox_id}',
    summary: '全量更新指定 SMTP 发件邮箱配置（省略 --smtp-password 表示保持原密码不变）',
    scope: 'write',
    danger: true,
    args: [{ name: 'mailbox_id', type: 'string', required: true, desc: '发件邮箱 UUID' }],
    options: [
      { name: 'name', type: 'string', required: true, desc: '发件邮箱显示名称（1..64 字）' },
      { name: 'smtp-host', type: 'string', required: true, desc: 'SMTP 服务器主机名' },
      { name: 'smtp-port', type: 'int', desc: 'SMTP 端口（1..65535，默认 587）' },
      { name: 'smtp-username', type: 'string', required: true, desc: 'SMTP 登录用户名' },
      { name: 'smtp-password', type: 'string', secret: true, desc: '新 SMTP 密码（省略则保持原密码不变）' },
      { name: 'from-email', type: 'string', required: true, desc: '发件人邮箱地址' },
      { name: 'from-name', type: 'string', desc: '发件人展示名（可选）' },
      { name: 'use-tls', type: 'boolean', desc: '是否启用 TLS（默认 true）' },
      { name: 'enabled', type: 'boolean', desc: '是否启用该发件邮箱（默认 true）' },
    ],
    body: [
      'name',
      'smtp-host',
      'smtp-port',
      'smtp-username',
      'smtp-password',
      'from-email',
      'from-name',
      'use-tls',
      'enabled',
    ],
  }),
  makeRouteOp({
    name: 'admin.mailboxes.test',
    cli: 'admin mailboxes test',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/mailboxes/{mailbox_id}/test',
    summary: '触发该发件邮箱向自身发送一封真实测试邮件以验证 SMTP 连通性',
    scope: 'write',
    danger: true,
    args: [{ name: 'mailbox_id', type: 'string', required: true, desc: '发件邮箱 UUID' }],
  }),

  // ========================================================================= //
  // 7. 模型目录与上架管理（Models & Catalog，5 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.models.catalog',
    cli: 'admin models catalog',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/model-catalog',
    summary: '获取全量模型目录（已上架模型 + 各供应商下尚未上架的候选模型）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.models.create',
    cli: 'admin models create',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/models',
    summary: '在指定供应商下新上架一条模型记录（含单价、免费通道与参数能力配置）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'id', type: 'string', required: true, desc: '上游模型业务 id（1..64 字，如 seedream-4）' },
      { name: 'provider-id', type: 'string', required: true, desc: '所属供应商 UUID' },
      { name: 'display-name', type: 'string', required: true, desc: '前端展示名称（1..64 字）' },
      { name: 'kind', type: 'string', desc: '通道类型（image / video / audio / text / transcribe / edit，默认 image）' },
      { name: 'credit-rate', type: 'int', desc: '付费积分单价（0..100000，默认 10）' },
      { name: 'supports-reference', type: 'boolean', desc: '是否支持参考图（默认 false）' },
      { name: 'enabled', type: 'boolean', desc: '是否立即启用（默认 true）' },
      { name: 'sort', type: 'int', desc: '排序权重（默认 100）' },
      { name: 'is-free', type: 'boolean', desc: '是否开放免费通道（默认 false）' },
      { name: 'free-credit-rate', type: 'int', desc: '免费通道积分单价（1..10000，默认 1）' },
      { name: 'media-operation', type: 'string', desc: '媒体编辑能力标识（可选）' },
      { name: 'supported-params', type: 'json', desc: '支持的生成参数能力 JSON 对象（可选）' },
    ],
    body: [
      'id',
      'provider-id',
      'display-name',
      'kind',
      'credit-rate',
      'supports-reference',
      'enabled',
      'sort',
      'is-free',
      'free-credit-rate',
      'media-operation',
      'supported-params',
    ],
  }),
  makeRouteOp({
    name: 'admin.models.backfill-params',
    cli: 'admin models backfill-params',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/models/backfill-params',
    summary: '一键回填存量生成模型缺失的 supported_params（幂等；不覆盖已手动配置的行）',
    scope: 'write',
    danger: true,
  }),
  makeRouteOp({
    name: 'admin.models.bulk-create',
    cli: 'admin models bulk-create',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/models/bulk',
    summary: '在指定供应商下批量上架多条模型记录',
    scope: 'write',
    danger: true,
    options: [
      { name: 'provider-id', type: 'string', required: true, desc: '所属供应商 UUID' },
      {
        name: 'models',
        type: 'json',
        required: true,
        desc: '模型条目 JSON 数组（每项必填 id 与 display_name，可选 kind/credit_rate/enabled 等）',
      },
    ],
    body: ['provider-id', 'models'],
  }),
  makeRouteOp({
    name: 'admin.models.delete',
    cli: 'admin models delete',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/models/{model_id}',
    summary: '删除一条已上架模型记录（按上架记录 uid，不可撤销）',
    scope: 'write',
    danger: true,
    args: [{ name: 'model_id', type: 'string', required: true, desc: '上架模型记录 uid（UUID）' }],
  }),

  // ========================================================================= //
  // 8. 供应商、平台模板与 Key 池（Providers & Keys，10 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.providers.templates',
    cli: 'admin providers templates',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/platform-templates',
    summary: '查看内置供应商平台模板（预设 base_url 与调用协议适配器）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.providers.create',
    cli: 'admin providers create',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/providers',
    summary: '新增一个上游模型供应商配置（含适配器、根地址、限速与可选初始 Key）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'name', type: 'string', required: true, desc: '供应商名称（1..64 字）' },
      { name: 'base-url', type: 'string', required: true, desc: '供应商 API 根地址（4..255 字）' },
      { name: 'adapter', type: 'string', desc: '协议适配器名（默认 chat_completions）' },
      { name: 'api-key', type: 'string', secret: true, desc: '初始 API Key（可选，留空后可走 key-add 添加）' },
      { name: 'enabled', type: 'boolean', desc: '是否启用（默认 true）' },
      { name: 'rpm-limit', type: 'int', desc: '每分钟请求限速（1..10000，默认 10）' },
      { name: 'bridge-url', type: 'string', desc: '桥接服务地址（可选）' },
      { name: 'notes', type: 'string', desc: '运营备注（可选）' },
    ],
    body: ['name', 'adapter', 'base-url', 'api-key', 'enabled', 'rpm-limit', 'bridge-url', 'notes'],
  }),
  makeRouteOp({
    name: 'admin.providers.delete',
    cli: 'admin providers delete',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/providers/{provider_id}',
    summary: '删除指定供应商及其关联配置（高危操作，不可撤销）',
    scope: 'write',
    danger: true,
    args: [{ name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.providers.update',
    cli: 'admin providers update',
    domain: 'admin',
    method: 'PATCH',
    path: '/api/admin/providers/{provider_id}',
    summary: '部分更新供应商配置（名称、适配器、根地址、启停、限速或备注）',
    scope: 'write',
    danger: true,
    args: [{ name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' }],
    options: [
      { name: 'name', type: 'string', desc: '新供应商名称' },
      { name: 'adapter', type: 'string', desc: '新适配器标识' },
      { name: 'base-url', type: 'string', desc: '新 API 根地址' },
      { name: 'api-key', type: 'string', secret: true, desc: '更新主 API Key' },
      { name: 'enabled', type: 'boolean', desc: '是否启用该供应商' },
      { name: 'rpm-limit', type: 'int', desc: '每分钟请求上限' },
      { name: 'bridge-url', type: 'string', desc: '桥接服务地址' },
      { name: 'notes', type: 'string', desc: '运营备注' },
    ],
    body: (p) =>
      buildPartialBody(
        ['name', 'adapter', 'base-url', 'api-key', 'enabled', 'rpm-limit', 'bridge-url', 'notes'],
        p,
        '--name / --adapter / --base-url / --api-key / --enabled / --rpm-limit / --bridge-url / --notes'
      ),
  }),
  makeRouteOp({
    name: 'admin.providers.available-models',
    cli: 'admin providers available-models',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/providers/{provider_id}/available-models',
    summary: '实时拉取指定供应商的上游可用模型清单并推断类型、建议倍率与上架状态',
    scope: 'read',
    danger: false,
    args: [{ name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.providers.keys',
    cli: 'admin providers keys',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/providers/{provider_id}/keys',
    summary: '列出指定供应商 Key 池中的脱敏记录与冷却状态（不返回 Key 明文）',
    scope: 'read',
    danger: false,
    args: [{ name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.providers.key-add',
    cli: 'admin providers key-add',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/providers/{provider_id}/keys',
    summary: '向指定供应商的 Key 池新增一条上游 API Key',
    scope: 'write',
    danger: true,
    args: [{ name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' }],
    options: [
      { name: 'api-key', type: 'string', required: true, secret: true, desc: '上游 API Key 明文（至少 8 位）' },
      { name: 'name', type: 'string', desc: 'Key 别名/备注（默认「默认」）' },
    ],
    body: ['name', 'api-key'],
  }),
  makeRouteOp({
    name: 'admin.providers.key-delete',
    cli: 'admin providers key-delete',
    domain: 'admin',
    method: 'DELETE',
    path: '/api/admin/providers/{provider_id}/keys/{key_id}',
    summary: '从供应商 Key 池中永久删除一条 API Key',
    scope: 'write',
    danger: true,
    args: [
      { name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' },
      { name: 'key_id', type: 'string', required: true, desc: 'Key 记录 UUID' },
    ],
  }),
  makeRouteOp({
    name: 'admin.providers.key-update',
    cli: 'admin providers key-update',
    domain: 'admin',
    method: 'PATCH',
    path: '/api/admin/providers/{provider_id}/keys/{key_id}',
    summary: '更新供应商 Key 池中的单条 Key（改名、替换密钥、启停或清除失败冷却）',
    scope: 'write',
    danger: true,
    args: [
      { name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' },
      { name: 'key_id', type: 'string', required: true, desc: 'Key 记录 UUID' },
    ],
    options: [
      { name: 'name', type: 'string', desc: 'Key 新别名' },
      { name: 'api-key', type: 'string', secret: true, desc: '替换后的 API Key 明文' },
      { name: 'enabled', type: 'boolean', desc: '是否启用该 Key' },
      { name: 'reset-cooldown', type: 'boolean', desc: '是否重置该 Key 的失败冷却时间' },
    ],
    body: (p) =>
      buildPartialBody(
        ['name', 'api-key', 'enabled', 'reset-cooldown'],
        p,
        '--name / --api-key / --enabled / --reset-cooldown'
      ),
  }),
  makeRouteOp({
    name: 'admin.providers.probe',
    cli: 'admin providers probe',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/providers/{provider_id}/probe',
    summary: '用 Key 池中的密钥探测供应商 /models 连通性并返回可用模型列表（触发上游请求）',
    scope: 'write',
    danger: true,
    args: [{ name: 'provider_id', type: 'string', required: true, desc: '供应商 UUID' }],
  }),

  // ========================================================================= //
  // 9. 充值工单管理（Recharge Requests，4 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.recharges.list',
    cli: 'admin recharges list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/recharge-requests',
    summary: '列出用户提交的充值工单（默认按 pending 状态筛选）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'status', type: 'string', desc: '工单状态筛选（pending / approved / rejected / all，默认 pending）' },
    ],
    query: ['status'],
  }),
  makeRouteOp({
    name: 'admin.recharges.create',
    cli: 'admin recharges create',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/recharge-requests',
    summary: '创建一条充值工单记录（财务类写入，需审单通过后才入账）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'amount-cny', type: 'int', required: true, desc: '充值金额（人民币整数元，须大于 0）' },
      { name: 'credits', type: 'int', required: true, desc: '对应积分数量（整数，须大于 0）' },
      { name: 'screenshot-key', type: 'string', desc: '转账凭证截图对象 key（可选）' },
      { name: 'note', type: 'string', desc: '工单备注（可选）' },
    ],
    body: ['amount-cny', 'credits', 'screenshot-key', 'note'],
  }),
  makeRouteOp({
    name: 'admin.recharges.approve',
    cli: 'admin recharges approve',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/recharge-requests/{req_id}/approve',
    summary: '审核通过充值工单并向用户付费钱包入账积分（涉及真实资金入账，不可撤销）',
    scope: 'write',
    danger: true,
    args: [{ name: 'req_id', type: 'string', required: true, desc: '充值工单 UUID' }],
  }),
  makeRouteOp({
    name: 'admin.recharges.reject',
    cli: 'admin recharges reject',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/recharge-requests/{req_id}/reject',
    summary: '驳回一条待审核充值工单（不入账并记录驳回原因）',
    scope: 'write',
    danger: true,
    args: [{ name: 'req_id', type: 'string', required: true, desc: '充值工单 UUID' }],
    options: [{ name: 'reason', type: 'string', desc: '驳回原因（最多 200 字，默认空串）' }],
    body: (p) => ({ reason: p.reason ?? '' }),
  }),

  // ========================================================================= //
  // 10. 客户端全局开关与公告设置（Settings，2 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.settings.get',
    cli: 'admin settings get',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/settings',
    summary: '读取当前站点配置（功能开关 feature_video/feature_recharge、客户端公告、桌面端增量更新源等）',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.settings.set',
    cli: 'admin settings set',
    domain: 'admin',
    method: 'PUT',
    path: '/api/admin/settings',
    summary: '更新站点白名单配置（feature_video / feature_recharge / client_notice / desktop_update_url，即时影响全站客户端）',
    scope: 'write',
    danger: true,
    options: [
      {
        name: 'settings',
        type: 'json',
        desc: '配置键值对 JSON 对象（如 {"feature_video":true,"client_notice":"...","desktop_update_url":"https://..."}）',
      },
      { name: 'feature-video', type: 'boolean', desc: '是否开启视频功能开关' },
      { name: 'feature-recharge', type: 'boolean', desc: '是否开启充值入口开关' },
      { name: 'client-notice', type: 'string', desc: '客户端顶部公告文案' },
      {
        name: 'desktop-update-url',
        type: 'string',
        desc: '企业桌面端增量更新源 URL（HTTPS 或本机回环 HTTP；传空串清空并回退默认源）',
      },
    ],
    body: (p) => {
      const merged = {};
      if (p.settings !== undefined) {
        if (!p.settings || typeof p.settings !== 'object' || Array.isArray(p.settings)) {
          throw new UsageError('--settings 必须是 JSON 对象');
        }
        Object.assign(merged, p.settings);
      }
      if (p['feature-video'] !== undefined) merged.feature_video = p['feature-video'];
      if (p['feature-recharge'] !== undefined) merged.feature_recharge = p['feature-recharge'];
      if (p['client-notice'] !== undefined) merged.client_notice = p['client-notice'];
      if (p['desktop-update-url'] !== undefined) merged.desktop_update_url = p['desktop-update-url'];
      if (Object.keys(merged).length === 0) {
        throw new UsageError(
          '至少要提供一个配置项：--settings / --feature-video / --feature-recharge / --client-notice / --desktop-update-url'
        );
      }
      return merged;
    },
  }),

  // ========================================================================= //
  // 11. 增强版任务观测与代取消（Tasks，3 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.tasks.list',
    cli: 'admin tasks list',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/tasks',
    summary: '按多维条件查询任务日志（默认近 7 天，支持游标分页、异常/慢任务、模型、供应商与错误码筛选）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'q', type: 'string', desc: '关键字（账号/模型/任务 id/错误码）' },
      { name: 'status', type: 'string', desc: '任务状态（pending / running / succeeded / failed 等）' },
      { name: 'wallet', type: 'string', desc: '钱包类型（paid / free）' },
      { name: 'user-id', type: 'string', desc: '用户 UUID' },
      { name: 'model-id', type: 'string', desc: '模型业务 id' },
      { name: 'provider', type: 'string', desc: '供应商筛选' },
      { name: 'phase', type: 'string', desc: '任务阶段筛选' },
      { name: 'only-problem', type: 'int', desc: '仅看异常/慢任务（1 开启 / 0 关闭，默认 0）' },
      { name: 'finished', type: 'int', desc: '是否已结束（1 已结束 / 0 未结束）' },
      { name: 'error-code', type: 'string', desc: '错误码精确筛选' },
      { name: 'slow-ms', type: 'int', desc: '慢任务阈值（毫秒，默认 60000）' },
      { name: 'window', type: 'string', desc: '时间窗（如 today / 7d / 30d / all，默认近 7 天）' },
      { name: 'date-from', type: 'string', desc: '自定义起始日期（YYYY-MM-DD）' },
      { name: 'date-to', type: 'string', desc: '自定义结束日期（YYYY-MM-DD）' },
      { name: 'cursor', type: 'string', desc: '游标分页 token（上一页 next_cursor）' },
      { name: 'page', type: 'int', desc: '页码（默认 1）' },
      { name: 'size', type: 'int', desc: '每页条数（默认 50）' },
    ],
    query: [
      'q',
      'status',
      'wallet',
      'user-id',
      'model-id',
      'provider',
      'phase',
      'only-problem',
      'finished',
      'error-code',
      'slow-ms',
      'window',
      'date-from',
      'date-to',
      'cursor',
      'page',
      'size',
    ],
  }),
  makeRouteOp({
    name: 'admin.tasks.summary',
    cli: 'admin tasks summary',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/tasks/summary',
    summary: '查看时间窗内任务汇总（状态分布、模型 Top20、错误码 Top10 与采样延迟 P50/P95）',
    scope: 'read',
    danger: false,
    options: [
      { name: 'window', type: 'string', desc: '时间窗（默认近 7 天）' },
      { name: 'date-from', type: 'string', desc: '自定义起始日期（YYYY-MM-DD）' },
      { name: 'date-to', type: 'string', desc: '自定义结束日期（YYYY-MM-DD）' },
      { name: 'slow-ms', type: 'int', desc: '慢任务阈值（毫秒，默认 60000）' },
    ],
    query: ['window', 'date-from', 'date-to', 'slow-ms'],
  }),
  makeRouteOp({
    name: 'admin.tasks.cancel',
    cli: 'admin tasks cancel',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/tasks/{task_id}/cancel',
    summary: '运营代用户取消一条尚未提交上游的排队任务并原路退回预扣积分（写入人工审计；已提交上游将 409 拒绝）',
    scope: 'write',
    danger: true,
    args: [{ name: 'task_id', type: 'string', required: true, desc: '任务 UUID' }],
  }),

  // ========================================================================= //
  // 12. 趋势与月度预算（Trends & Usage Budget，3 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.trends',
    cli: 'admin trends',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/trends',
    summary: '按小时聚合最近 N 小时的任务总数与失败数趋势（1..168 小时）',
    scope: 'read',
    danger: false,
    options: [{ name: 'hours', type: 'int', desc: '回看小时数（1..168，默认 24）' }],
    query: ['hours'],
  }),
  makeRouteOp({
    name: 'admin.usage.budget-get',
    cli: 'admin usage budget-get',
    domain: 'admin',
    method: 'GET',
    path: '/api/admin/usage/budget',
    summary: '查看月度消费预算配置与本月已用比例',
    scope: 'read',
    danger: false,
  }),
  makeRouteOp({
    name: 'admin.usage.budget-set',
    cli: 'admin usage budget-set',
    domain: 'admin',
    method: 'PUT',
    path: '/api/admin/usage/budget',
    summary: '设置或清空月度消费预算上限（人民币元，写入 app_settings）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'monthly-cny', type: 'number', desc: '月度预算上限（人民币元，0..10000000）' },
      { name: 'clear', type: 'boolean', desc: '清空预算上限（发送 monthly_cny=null）' },
    ],
    body: (p) => {
      if (p.clear) return { monthly_cny: null };
      if (p['monthly-cny'] === undefined) {
        throw new UsageError('必须提供 --monthly-cny <金额> 或 --clear');
      }
      return { monthly_cny: p['monthly-cny'] };
    },
  }),

  // ========================================================================= //
  // 13. 用户开号与状态/角色变更（Users，2 条）
  // ========================================================================= //
  makeRouteOp({
    name: 'admin.users.create',
    cli: 'admin users create',
    domain: 'admin',
    method: 'POST',
    path: '/api/admin/users',
    summary: '管理员创建普通用户账号（固定 role=user、付费初始余额 0；发放积分请另走 adjust-credits）',
    scope: 'write',
    danger: true,
    options: [
      { name: 'account', type: 'string', required: true, desc: '新用户账号名（3..64 字）' },
      { name: 'password', type: 'string', required: true, secret: true, desc: '初始登录密码（6..72 字）' },
    ],
    body: ['account', 'password'],
  }),
  makeRouteOp({
    name: 'admin.users.update',
    cli: 'admin users update',
    domain: 'admin',
    method: 'PATCH',
    path: '/api/admin/users/{user_id}',
    summary: '修改用户账号状态（启用/禁用）或角色（user/operator/admin），涉及权限变更',
    scope: 'write',
    danger: true,
    args: [{ name: 'user_id', type: 'string', required: true, desc: '目标用户 UUID' }],
    options: [
      { name: 'status', type: 'string', desc: '账号状态（active / disabled）' },
      { name: 'role', type: 'string', desc: '账号角色（user / operator / admin）' },
    ],
    body: (p) => buildPartialBody(['status', 'role'], p, '--status 或 --role'),
  }),
];
