/**
 * 画布（huabu）能力表 —— CLI（huabu.mjs）与 MCP（mcp.mjs）**唯一**的事实源。
 *
 * 设计要点：
 *   1. 每条能力声明「名字 / 描述 / 参数 / HTTP 方法 / 路径 / 权限域 / scope / danger」，
 *      两份入口（命令行与 MCP）都只读这张表，不允许各写一份定义。
 *   2. 只包**真实存在**的路由（盘点方式见 README「路由盘点」一节，`huabu coverage` 可复跑校验）。
 *   3. `scope` 三档：read（只读）/ write（改数据）/ charge（花钱或产生真实上游调用）；
 *      `danger: true` 的命令在 CLI 里必须显式 `--yes` 才执行，MCP 描述里会标「危险操作」。
 *   4. 零第三方依赖：只用 node:fs / node:os / node:path 与内置 fetch。
 *
 * 错误码在响应体**顶层** `code`（服务端 main.py 的 http_exception_handler 会把
 * HTTPException(detail=dict) 摊平），所以这里一律读 `json.code`，不读 `json.detail.code`。
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { UsageError } from './parse.mjs';
import { runAssertions } from './jsonpath.mjs';
import {
  EXIT,
  DEFAULT_BASE_URL,
  REQUEST_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
  SSE_TIMEOUT_MS,
  sleep,
  CliError,
  tokenFilePath,
  readTokenFile,
  writeTokenFile,
  clearTokenFile,
  resolveToken,
  buildQuery,
  buildUrl,
  encodePath,
  fillPath,
  httpRequest,
  requestJson,
  classifyStatus,
  ensureOk,
  guessMimeType,
  uploadFile,
  downloadBinary,
  collectSse,
  makeRouteOp,
} from './transport.mjs';
/* huabu-domain-imports-start */
import { DOMAIN_OPERATIONS } from './domains/index.mjs';
/* huabu-domain-imports-end */

export {
  EXIT,
  DEFAULT_BASE_URL,
  REQUEST_TIMEOUT_MS,
  UPLOAD_TIMEOUT_MS,
  SSE_TIMEOUT_MS,
  sleep,
  CliError,
  tokenFilePath,
  readTokenFile,
  writeTokenFile,
  clearTokenFile,
  resolveToken,
  buildQuery,
  buildUrl,
  encodePath,
  fillPath,
  httpRequest,
  requestJson,
  classifyStatus,
  ensureOk,
  guessMimeType,
  uploadFile,
  downloadBinary,
  collectSse,
  makeRouteOp,
};

export const CLI_VERSION = '0.2.0';

/** 任务终态（服务端 task_queue.TERMINAL_STATUSES：succeeded / failed，不虚构 cancelled）。 */
export const TERMINAL_TASK_STATUSES = ['succeeded', 'failed'];

/**
 * 执行一条能力表条目。
 * @returns {Promise<{data: any, exitCode: number}>}
 */
export async function executeOperation(op, params, ctx) {
  if (op.local) {
    const result = await op.local(params, ctx);
    return { data: result?.data ?? result, exitCode: result?.exitCode ?? EXIT.OK };
  }
  const pathname = fillPath(op.http.path, params);
  const res = await httpRequest(ctx, {
    method: op.http.method,
    path: pathname,
    query: op.query ? op.query(params, ctx) : undefined,
    body: op.body ? op.body(params, ctx) : undefined,
    timeoutMs: op.timeoutMs,
  });
  if (op.allowStatus && op.allowStatus(res, params)) {
    return { data: op.map ? op.map(res, params, ctx) : res.json ?? { ok: true }, exitCode: EXIT.OK };
  }
  ensureOk(res, { what: op.cli });
  const data = op.map ? op.map(res, params, ctx) : (res.json ?? { ok: true });
  return { data, exitCode: EXIT.OK };
}

// --------------------------------------------------------------------------- //
// 画布读写辅助（node 家族全部靠「GET 整篇 → 改 → PUT 整篇」，不改服务端）
// --------------------------------------------------------------------------- //

/** 服务端 NodeIn / EdgeIn / GroupIn 接受的字段（NodeOut 的只读字段回写会被拒）。 */
export function toStateIn(doc) {
  const viewport = doc.viewport && typeof doc.viewport === 'object' ? doc.viewport : {};
  return {
    viewport,
    version: doc.version,
    nodes: (doc.nodes || []).map((n) => ({
      id: n.id,
      kind: n.kind,
      title: n.title ?? '',
      x: n.x ?? 0,
      y: n.y ?? 0,
      status: n.status ?? 'idle',
      params: n.params && typeof n.params === 'object' ? n.params : {},
      asset_id: n.asset_id ?? null,
    })),
    edges: (doc.edges || []).map((e) => ({ id: e.id, source: e.source, target: e.target })),
    groups: (doc.groups || []).map((g) => ({
      id: g.id,
      name: g.name ?? '',
      x: g.x ?? 0,
      y: g.y ?? 0,
      w: g.w ?? 0,
      h: g.h ?? 0,
      member_ids: g.member_ids ?? [],
    })),
  };
}

export async function readCanvasState(ctx, canvasId) {
  const res = await httpRequest(ctx, {
    method: 'GET',
    path: `/api/canvases/${encodeURIComponent(canvasId)}`,
  });
  ensureOk(res, { what: 'canvas get' });
  if (!res.json || typeof res.json.version !== 'number') {
    throw new CliError('服务端返回的画布状态里没有 version', {
      exitCode: EXIT.ENV,
      code: 'bad_canvas_payload',
    });
  }
  return res.json;
}

async function readInput(file, ctx) {
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      throw new UsageError(`读不到文件 ${file}：${err.message}`);
    }
  }
  const stdin = ctx.readStdin;
  if (!stdin) throw new UsageError('没有 --file 且当前环境读不到 stdin');
  const text = await stdin();
  if (!text || !text.trim()) throw new UsageError('stdin 是空的：给 --file，或把 `huabu canvas get` 的输出管道进来');
  return text;
}

/**
 * 读 → 改 → 写，全程乐观锁：
 *   1. GET 拿到 version 与整篇状态；
 *   2. 内存里改；
 *   3. 写前再 GET 一次，version 变了就 409（退出码 4），不写；
 *   4. PUT 携带 version，服务端 CAS 失败也会 409。
 */
export async function mutateCanvas(ctx, canvasId, mutator) {
  const before = await readCanvasState(ctx, canvasId);
  const state = toStateIn(before);
  const outcome = mutator(state, before) || { changed: true, info: {} };
  if (!outcome.changed) {
    return {
      data: { ok: true, changed: false, canvas_id: canvasId, version: before.version, ...outcome.info },
      exitCode: EXIT.OK,
    };
  }
  const confirm = await readCanvasState(ctx, canvasId);
  if (confirm.version !== before.version) {
    throw new CliError(
      `冲突：改到一半时画布被别的窗口写过了（读到 ${before.version}，现在 ${confirm.version}），未写入`,
      {
        exitCode: EXIT.CONFLICT,
        code: 'conflict',
        detail: { canvas_id: canvasId, expected_version: before.version, server_version: confirm.version },
      }
    );
  }
  const res = await httpRequest(ctx, {
    method: 'PUT',
    path: `/api/canvases/${encodeURIComponent(canvasId)}`,
    body: { ...state, version: confirm.version },
  });
  ensureOk(res, { what: 'canvas save' });
  return {
    data: {
      ok: true,
      changed: true,
      canvas_id: canvasId,
      version_before: confirm.version,
      version_after: res.json?.version ?? null,
      ...outcome.info,
    },
    exitCode: EXIT.OK,
  };
}

/**
 * 节点品类白名单 —— 与 `packages/shared/src/nodeKind.ts` 的 `MODEL_CHANNEL` 键集一致。
 * 服务端 PUT /api/canvases 不校验 kind（脏值会被原样存库，画布上出现一个永远选不到模型的节点），
 * 所以 CLI 自己先挡：宁可退出码 2 报用法错误，也不往库里塞垃圾。
 */
export const KNOWN_NODE_KINDS = [
  'image',
  'video',
  'audio',
  'text',
  'transcribe',
  'edit',
  'script',
  'director',
  'character',
];

// --------------------------------------------------------------------------- //
// admin 辅助：把「人话标识」解析成服务端要的 uuid（只用真实只读路由做解析）
// --------------------------------------------------------------------------- //

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * 模型标识 → {uid, id, provider, enabled}。
 * `PUT /api/admin/models/{model_id}` 要的是上架记录 uid（uuid），
 * 而人嘴里说的是 `seedream-4` 这种业务 id（同一 id 可能在多个供应商下各有一条），
 * 所以撞车时**绝不猜**：要求显式 --provider。
 */
export async function resolveModelUid(ctx, model, provider) {
  const raw = String(model || '').trim();
  if (!raw) throw new UsageError('缺少模型标识');
  const res = await httpRequest(ctx, { method: 'GET', path: '/api/admin/models' });
  ensureOk(res, { what: 'admin models list' });
  const rows = res.json || [];
  const byUid = rows.find((m) => String(m.uid) === raw);
  if (byUid) return byUid;
  let candidates = rows.filter((m) => String(m.id) === raw);
  if (provider) candidates = candidates.filter((m) => String(m.provider) === String(provider));
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) {
    throw new UsageError(
      `找不到模型 ${raw}${provider ? `（供应商 ${provider}）` : ''}：uid 与 id 都没匹配上，先跑 \`huabu admin models list\``
    );
  }
  const where = candidates.map((m) => `${m.provider}(${m.uid})`).join(', ');
  throw new UsageError(`模型 id ${raw} 在库里不止一个上架记录：${where}，请用 --provider 指定，或直接传 uid`);
}

/** 用户 id 或账号名 → 服务端要的 user uuid。账号重名时要求改用 id。 */
export async function resolveUserId(ctx, user) {
  const raw = String(user || '').trim();
  if (!raw) throw new UsageError('缺少用户标识');
  if (UUID_RE.test(raw)) return raw;
  const res = await httpRequest(ctx, {
    method: 'GET',
    path: '/api/admin/users',
    query: { q: raw, page: 1, size: 100 },
  });
  ensureOk(res, { what: 'admin users list' });
  const items = (res.json && res.json.items) || [];
  const exact = items.filter((u) => String(u.account) === raw);
  if (exact.length === 1) return exact[0].id;
  if (exact.length === 0) {
    throw new UsageError(`找不到账号 ${raw}：先跑 \`huabu admin users list --q ${raw}\` 确认`);
  }
  throw new UsageError(`账号 ${raw} 匹配到多个用户，请直接传用户 id`);
}

// --------------------------------------------------------------------------- //
// verify 的「页面 → 背后数据」断言集
// 每个页面 = 一条真实只读接口 + 一组断言。断言只证明「数据与逻辑对不对」，
// 证明不了「长得好看不好看」—— README 的「诚实边界」一节写死了这条。
// --------------------------------------------------------------------------- //

const chk = (expr, actual, pass) => ({ expr, actual, pass: pass === undefined ? Boolean(actual) : Boolean(pass) });
const count = (arr, predicate) => arr.reduce((n, item) => n + (predicate(item) ? 1 : 0), 0);
const asArray = (value) => (Array.isArray(value) ? value : []);

/** 从当前目录往上找仓库根（认 apps/server/app/routers 这个地标）。 */
export function findRepoRoot(start) {
  let dir = path.resolve(start);
  for (let i = 0; i < 12; i += 1) {
    if (fs.existsSync(path.join(dir, 'apps/server/app/routers'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new UsageError(`没找到仓库根：从 ${start} 往上 12 层都没有 apps/server/app/routers，请用 --repo 指定`);
}

export const PAGE_TARGETS = {
  models: {
    summary: '模型页：/api/models 非空、每条模型都有 id/供应商/品类、按供应商分组非空',
    request: () => ({ method: 'GET', path: '/api/models' }),
    checks: (doc) => {
      const list = asArray(doc);
      const groups = new Map();
      for (const m of list) {
        const key = m.provider_name || m.provider || '(空供应商)';
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(m);
      }
      const sizes = [...groups.values()].map((g) => g.length);
      return [
        chk('models.#>0', list.length, list.length > 0),
        chk('models.missing_id==0', count(list, (m) => !m.id), count(list, (m) => !m.id) === 0),
        chk('models.missing_provider==0', count(list, (m) => !m.provider), count(list, (m) => !m.provider) === 0),
        chk('models.missing_kind==0', count(list, (m) => !m.kind), count(list, (m) => !m.kind) === 0),
        chk('provider_groups>0', groups.size, groups.size > 0),
        chk('provider_groups.min_size>=1', sizes.length ? Math.min(...sizes) : 0, sizes.length ? Math.min(...sizes) >= 1 : false),
      ];
    },
    facts: (doc) => {
      const list = asArray(doc);
      const groups = new Map();
      for (const m of list) {
        const key = m.provider_name || m.provider || '(空供应商)';
        if (!groups.has(key)) groups.set(key, new Set());
        groups.get(key).add(m.kind);
      }
      return {
        total: list.length,
        kinds: [...new Set(list.map((m) => m.kind))].sort(),
        groups: [...groups.entries()]
          .map(([provider, kinds]) => ({ provider, kinds: [...kinds].sort() }))
          .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0)),
      };
    },
  },

  tasks: {
    summary: '任务页：/api/tasks 返回结构正确、失败率 <1、状态值合法',
    request: () => ({ method: 'GET', path: '/api/tasks', query: { limit: 50 } }),
    checks: (doc) => {
      const items = asArray(doc?.items);
      const failed = count(items, (t) => t.status === 'failed');
      const running = count(items, (t) => t.status === 'running' || t.status === 'pending' || t.status === 'queued');
      const rate = items.length ? failed / items.length : 0;
      const legal = new Set(['pending', 'running', 'queued', 'succeeded', 'failed', 'cancelled', 'cancelled_by_user']);
      return [
        chk('tasks.is_array', Array.isArray(doc?.items), Array.isArray(doc?.items)),
        chk('tasks.fail_rate<1', Number(rate.toFixed(3)), rate < 1),
        chk('tasks.invalid_status==0', count(items, (t) => !legal.has(String(t.status))), count(items, (t) => !legal.has(String(t.status))) === 0),
        chk('tasks.has_cursor_field', 'next_cursor' in (doc || {}), 'next_cursor' in (doc || {})),
        chk('tasks.running>=0', running, true),
      ];
    },
    facts: (doc) => {
      const items = asArray(doc?.items);
      return {
        total: items.length,
        failed: count(items, (t) => t.status === 'failed'),
        next_cursor: doc?.next_cursor ?? null,
      };
    },
  },

  'admin-models': {
    summary: '后台模型页：/api/admin/models 按供应商分组非空、uid 不重复、字段齐全',
    request: () => ({ method: 'GET', path: '/api/admin/models' }),
    checks: (doc) => {
      const list = asArray(doc);
      const groups = new Set(list.map((m) => m.provider_name || m.provider || '(空供应商)'));
      const uids = new Set(list.map((m) => m.uid));
      return [
        chk('models.#>0', list.length, list.length > 0),
        chk('provider_groups>0', groups.size, groups.size > 0),
        chk('models.duplicate_uid==0', list.length - uids.size, list.length === uids.size),
        chk('models.missing_id==0', count(list, (m) => !m.id), count(list, (m) => !m.id) === 0),
        chk('models.missing_kind==0', count(list, (m) => !m.kind), count(list, (m) => !m.kind) === 0),
        chk('models.bad_credit_rate==0', count(list, (m) => typeof m.credit_rate !== 'number' || m.credit_rate < 0), count(list, (m) => typeof m.credit_rate !== 'number' || m.credit_rate < 0) === 0),
      ];
    },
    facts: (doc) => {
      const list = asArray(doc);
      const groups = new Map();
      for (const m of list) {
        const key = m.provider_name || m.provider || '(空供应商)';
        groups.set(key, (groups.get(key) || 0) + 1);
      }
      return {
        total: list.length,
        enabled: count(list, (m) => m.enabled),
        free: count(list, (m) => m.is_free),
        groups: [...groups.entries()]
          .map(([provider, n]) => ({ provider, models: n }))
          .sort((a, b) => (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0)),
      };
    },
  },

  'admin-users': {
    summary: '后台用户页：/api/admin/users 结构正确、账号不重复、没有 password_hash 泄漏',
    request: () => ({ method: 'GET', path: '/api/admin/users', query: { page: 1, size: 20 } }),
    checks: (doc) => {
      const items = asArray(doc?.items);
      const accounts = new Set(items.map((u) => u.account));
      return [
        chk('users.is_array', Array.isArray(doc?.items), Array.isArray(doc?.items)),
        chk('users.#>=0', items.length, true),
        chk('users.missing_account==0', count(items, (u) => !u.account), count(items, (u) => !u.account) === 0),
        chk('users.duplicate_account==0', items.length - accounts.size, items.length === accounts.size),
        chk('users.leak_password_hash==0', JSON.stringify(doc || {}).includes('password_hash') ? 1 : 0, !JSON.stringify(doc || {}).includes('password_hash')),
        chk('users.bad_credits==0', count(items, (u) => typeof u.credits !== 'number' || u.credits < 0), count(items, (u) => typeof u.credits !== 'number' || u.credits < 0) === 0),
      ];
    },
    facts: (doc) => ({ total: doc?.total ?? null, page_size: asArray(doc?.items).length }),
  },

  'admin-dashboard': {
    summary: '后台看板：/api/admin/dashboard/summary 有 KPI、窗口桶非空',
    request: () => ({ method: 'GET', path: '/api/admin/dashboard/summary', query: { window: '1d' } }),
    checks: (doc) => [
      chk('kpis?', Boolean(doc && doc.kpis)),
      chk('window.buckets>0', doc?.window?.buckets ?? 0, (doc?.window?.buckets ?? 0) > 0),
      chk('kpis.tasks?', Boolean(doc?.kpis?.tasks)),
      chk('updated_at?', Boolean(doc?.updated_at || doc?.window?.updated_at)),
    ],
    facts: (doc) => ({
      window: doc?.window?.kind ?? null,
      fallback_from: doc?.window?.fallback_from ?? null,
      tasks: doc?.kpis?.tasks?.value ?? null,
    }),
  },

  'admin-tasks': {
    summary: '后台任务页：/api/admin/console/tasks 结构正确、失败率 <1',
    request: () => ({ method: 'GET', path: '/api/admin/console/tasks', query: { page: 1, size: 20 } }),
    checks: (doc) => {
      const items = asArray(doc?.items);
      const failed = count(items, (t) => t.status === 'failed');
      const rate = items.length ? failed / items.length : 0;
      return [
        chk('tasks.is_array', Array.isArray(doc?.items), Array.isArray(doc?.items)),
        chk('tasks.fail_rate<1', Number(rate.toFixed(3)), rate < 1),
        chk('tasks.total>=0', doc?.total ?? items.length, (doc?.total ?? items.length) >= 0),
      ];
    },
    facts: (doc) => ({ total: doc?.total ?? null, returned: asArray(doc?.items).length }),
  },

  'admin-ledger': {
    summary: '后台账本页：/api/admin/console/ledger 能翻页、行字段齐全',
    request: () => ({ method: 'GET', path: '/api/admin/console/ledger', query: { size: 20 } }),
    checks: (doc) => {
      const items = asArray(doc?.items);
      return [
        chk('ledger.is_array', Array.isArray(doc?.items), Array.isArray(doc?.items)),
        chk('ledger.missing_kind==0', count(items, (r) => !r.kind), count(items, (r) => !r.kind) === 0),
        chk('ledger.missing_amount==0', count(items, (r) => typeof r.amount !== 'number'), count(items, (r) => typeof r.amount !== 'number') === 0),
        chk('ledger.has_window_meta', Boolean(doc?.window || doc?.meta), Boolean(doc?.window || doc?.meta)),
      ];
    },
    facts: (doc) => ({ returned: asArray(doc?.items).length, total_capped: doc?.total_capped ?? null }),
  },

  'ledger-health': {
    summary: '账本健康：/api/admin/ledger/health 规则表非空、高危规则无命中',
    request: () => ({ method: 'GET', path: '/api/admin/ledger/health' }),
    checks: (doc) => {
      const rules = asArray(doc?.rules);
      const highOffenders = count(rules, (r) => r.severity === 'high' && (r.count ?? 0) > 0);
      return [
        chk('rules.#>0', rules.length, rules.length > 0),
        chk('rules.high_offenders==0', highOffenders, highOffenders === 0),
        chk('rules.have_required_fields==0', count(rules, (r) => !r.rule || !r.severity), count(rules, (r) => !r.rule || !r.severity) === 0),
      ];
    },
    facts: (doc) => ({
      offencers: asArray(doc?.rules)
        .filter((r) => (r.count ?? 0) > 0)
        .map((r) => ({ rule: r.rule, severity: r.severity, count: r.count })),
    }),
  },

  'free-quota': {
    summary: '免费额度页：/api/admin/free-quota/policy 策略值在合法区间',
    request: () => ({ method: 'GET', path: '/api/admin/free-quota/policy' }),
    checks: (doc) => [
      chk('enabled.is_boolean', typeof doc?.enabled === 'boolean', typeof doc?.enabled === 'boolean'),
      chk('daily_grant>=0', doc?.daily_grant ?? -1, (doc?.daily_grant ?? -1) >= 0),
      chk('grant_hour.in_0_23', doc?.grant_hour ?? -1, (doc?.grant_hour ?? -1) >= 0 && (doc?.grant_hour ?? -1) <= 23),
    ],
    facts: (doc) => ({ enabled: doc?.enabled, daily_grant: doc?.daily_grant, grant_hour: doc?.grant_hour, source: doc?.source ?? null }),
  },

  canvas: {
    summary: '画布页：/api/canvases/{id} 版本号正常、节点品类合法、连线不悬空',
    needs: '--canvas <画布 id>',
    request: (p) => (p.canvas ? { method: 'GET', path: `/api/canvases/${encodeURIComponent(p.canvas)}` } : null),
    checks: (doc) => {
      const nodes = asArray(doc?.nodes);
      const edges = asArray(doc?.edges);
      const ids = new Set(nodes.map((n) => n.id));
      return [
        chk('version>=1', doc?.version ?? 0, (doc?.version ?? 0) >= 1),
        chk('nodes.is_array', Array.isArray(doc?.nodes), Array.isArray(doc?.nodes)),
        chk('nodes.unknown_kind==0', count(nodes, (n) => !KNOWN_NODE_KINDS.includes(n.kind)), count(nodes, (n) => !KNOWN_NODE_KINDS.includes(n.kind)) === 0),
        chk('nodes.duplicate_id==0', nodes.length - ids.size, nodes.length === ids.size),
        chk('edges.dangling==0', count(edges, (e) => !ids.has(e.source) || !ids.has(e.target)), count(edges, (e) => !ids.has(e.source) || !ids.has(e.target)) === 0),
      ];
    },
    facts: (doc) => ({
      version: doc?.version ?? null,
      nodes: asArray(doc?.nodes).length,
      edges: asArray(doc?.edges).length,
      groups: asArray(doc?.groups).length,
    }),
  },
};

// --------------------------------------------------------------------------- //
// 能力表
// --------------------------------------------------------------------------- //

const ACCOUNT = { name: 'account', type: 'string', required: true, desc: '账号' };
const PASSWORD = {
  name: 'password',
  type: 'string',
  desc: '密码（可用 HUABU_PASSWORD 环境变量代替，避免出现在 ps 里）',
  secret: true,
};

export const OPERATIONS = [
  // ---------------- auth ----------------
  {
    name: 'auth.login',
    cli: 'auth login',
    mcp: 'huabu_auth_login',
    domain: 'auth',
    summary: '登录，并把 token 写入 ~/.config/huabu/token.json（权限 600）',
    scope: 'write',
    danger: false,
    auth: 'none',
    args: [ACCOUNT],
    options: [PASSWORD],
    http: { method: 'POST', path: '/api/auth/login' },
    body: (p, ctx) => {
      const password = p.password ?? ctx.env?.HUABU_PASSWORD;
      if (!password) {
        throw new UsageError('缺少密码：给 --password，或设置环境变量 HUABU_PASSWORD');
      }
      return { account: p.account, password };
    },
    map: (res, p, ctx) => {
      const json = res.json || {};
      const token = json.token;
      if (typeof token !== 'string' || !token) {
        throw new CliError('登录响应里没有 token', { exitCode: EXIT.ENV, code: 'bad_login_response' });
      }
      const user = json.user || {};
      const file = writeTokenFile(
        {
          baseUrl: ctx.baseUrl,
          token,
          account: user.account ?? p.account,
          role: user.role ?? null,
          userId: user.id ?? null,
          savedAt: new Date().toISOString(),
        },
        ctx.env
      );
      return {
        ok: true,
        base_url: ctx.baseUrl,
        account: user.account ?? p.account,
        role: user.role ?? null,
        user_id: user.id ?? null,
        credits: user.credits ?? null,
        token_file: file,
      };
    },
  },
  {
    name: 'auth.whoami',
    cli: 'auth whoami',
    mcp: 'huabu_auth_whoami',
    domain: 'auth',
    summary: '当前 token 对应的账号（GET /api/me）',
    scope: 'read',
    danger: false,
    args: [],
    options: [],
    http: { method: 'GET', path: '/api/me' },
    map: (res) => {
      const u = res.json || {};
      return {
        ok: true,
        id: u.id ?? null,
        account: u.account ?? null,
        role: u.role ?? null,
        credits: u.credits ?? null,
        free_credits: u.free_credits ?? null,
        email: u.email ?? null,
      };
    },
  },
  {
    name: 'auth.token',
    cli: 'auth token',
    mcp: 'huabu_auth_token',
    domain: 'auth',
    summary: '打印当前 token（唯一会输出 token 的命令，stderr 有告警）',
    scope: 'read',
    danger: false,
    auth: 'optional',
    args: [],
    options: [{ name: 'raw', type: 'boolean', desc: '只打印 token 本身（给 shell 脚本用，不带 JSON）' }],
    rawOutput: true,
    local: (p, ctx) => {
      const { token, source } = resolveToken(ctx);
      if (!token) {
        throw new CliError('未登录：先执行 huabu auth login', {
          exitCode: EXIT.ENV,
          code: 'not_logged_in',
        });
      }
      ctx.err?.(`[huabu] 警告：下面这行是凭据，别写进日志/截图/issue（来源：${source}）`);
      if (p.raw) return { data: token, exitCode: EXIT.OK };
      return { data: { ok: true, token, source }, exitCode: EXIT.OK };
    },
  },
  {
    name: 'auth.logout',
    cli: 'auth logout',
    mcp: 'huabu_auth_logout',
    domain: 'auth',
    summary: '删除本地 token 文件（不动服务端）',
    scope: 'write',
    danger: false,
    auth: 'none',
    args: [],
    options: [],
    local: (p, ctx) => {
      const removed = clearTokenFile(ctx.env);
      return { data: { ok: true, removed }, exitCode: EXIT.OK };
    },
  },

  // ---------------- canvas ----------------
  {
    name: 'canvas.list',
    cli: 'canvas list',
    mcp: 'huabu_canvas_list',
    domain: 'canvas',
    summary: '列项目；给 project 时列该项目的画布',
    scope: 'read',
    danger: false,
    routes: [
      'GET /api/projects',
      'GET /api/projects/{project_id}/canvases',
    ],
    args: [{ name: 'project', type: 'string', desc: '项目 id，省略则列项目' }],
    options: [],
    local: async (p, ctx) => {
      if (p.project) {
        const res = await httpRequest(ctx, {
          method: 'GET',
          path: `/api/projects/${encodeURIComponent(p.project)}/canvases`,
        });
        ensureOk(res, { what: 'canvas list' });
        return { data: { ok: true, project_id: p.project, canvases: res.json } };
      }
      const res = await httpRequest(ctx, { method: 'GET', path: '/api/projects' });
      ensureOk(res, { what: 'canvas list' });
      return { data: { ok: true, projects: res.json } };
    },
  },
  {
    name: 'project.create',
    cli: 'project create',
    mcp: 'huabu_project_create',
    domain: 'canvas',
    summary: '新建项目（服务端会自动带一块「画布 1」）',
    scope: 'write',
    danger: false,
    args: [{ name: 'name', type: 'string', required: true, desc: '项目名' }],
    options: [],
    http: { method: 'POST', path: '/api/projects' },
    body: (p) => ({ name: p.name }),
  },
  {
    name: 'canvas.create',
    cli: 'canvas create',
    mcp: 'huabu_canvas_create',
    domain: 'canvas',
    summary: '在项目里新建一块画布',
    scope: 'write',
    danger: false,
    args: [{ name: 'project_id', type: 'string', required: true, desc: '项目 id' }],
    options: [{ name: 'name', type: 'string', default: '新画布', desc: '画布名' }],
    http: { method: 'POST', path: '/api/projects/{project_id}/canvases' },
    body: (p) => ({ name: p.name }),
  },
  {
    name: 'canvas.rename',
    cli: 'canvas rename',
    mcp: 'huabu_canvas_rename',
    domain: 'canvas',
    summary: '给画布改名（PATCH，不动图）',
    scope: 'write',
    danger: false,
    args: [{ name: 'canvas_id', type: 'string', required: true, desc: '画布 id' }],
    options: [{ name: 'name', type: 'string', required: true, desc: '新名字' }],
    http: { method: 'PATCH', path: '/api/canvases/{canvas_id}' },
    body: (p) => ({ name: p.name }),
  },
  {
    name: 'canvas.delete',
    cli: 'canvas delete',
    mcp: 'huabu_canvas_delete',
    domain: 'canvas',
    summary: '软删画布（只写 deleted_at；有活跃任务时服务端会拒）',
    scope: 'write',
    danger: true,
    args: [{ name: 'canvas_id', type: 'string', required: true, desc: '画布 id' }],
    options: [],
    http: { method: 'DELETE', path: '/api/canvases/{canvas_id}' },
    map: (res, p) => ({ ok: true, canvas_id: p.canvas_id, deleted: true, status: res.status }),
  },
  {
    name: 'canvas.get',
    cli: 'canvas get',
    mcp: 'huabu_canvas_get',
    domain: 'canvas',
    summary: '读取画布整篇状态（viewport / nodes / edges / groups / version）',
    scope: 'read',
    danger: false,
    args: [{ name: 'canvas_id', type: 'string', required: true, desc: '画布 id' }],
    options: [],
    http: { method: 'GET', path: '/api/canvases/{canvas_id}' },
  },
  {
    name: 'canvas.save',
    cli: 'canvas save',
    mcp: 'huabu_canvas_save',
    domain: 'canvas',
    summary: '整篇写回画布（带乐观锁：写前两次 GET 比对 version，不一致就 409 退出码 4 且不写）',
    scope: 'write',
    danger: false,
    routes: [
      'GET /api/canvases/{canvas_id}',
      'PUT /api/canvases/{canvas_id}',
    ],
    args: [{ name: 'canvas_id', type: 'string', required: true, desc: '画布 id' }],
    options: [
      { name: 'file', type: 'string', desc: 'JSON 文件路径；省略则从 stdin 读（`canvas get` 的输出可直接管道进来）' },
    ],
    local: async (p, ctx) => {
      const text = await readInput(p.file, ctx);
      let doc;
      try {
        doc = JSON.parse(text);
      } catch {
        throw new UsageError('输入不是合法 JSON：请把 `huabu canvas get <id>` 的输出（或同结构文件）喂进来');
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        throw new UsageError('输入必须是画布状态对象（含 version / nodes / edges）');
      }
      if (typeof doc.version !== 'number') {
        throw new UsageError('输入缺少数字型 version：乐观锁必须知道「我读到的是哪一版」');
      }
      const before = await readCanvasState(ctx, p.canvas_id);
      if (before.version !== doc.version) {
        throw new CliError(
          `冲突：本地文档基于 version=${doc.version}，服务端当前 version=${before.version}`,
          {
            exitCode: EXIT.CONFLICT,
            code: 'conflict',
            detail: { local_version: doc.version, server_version: before.version, canvas_id: p.canvas_id },
          }
        );
      }
      // 写前再 GET 一次：两次读之间被别人改过就放弃（exit 4，一个字节都不写）
      const confirm = await readCanvasState(ctx, p.canvas_id);
      if (confirm.version !== before.version) {
        throw new CliError(
          `冲突：提交前服务端版本从 ${before.version} 变成了 ${confirm.version}，未写入`,
          {
            exitCode: EXIT.CONFLICT,
            code: 'conflict',
            detail: { expected_version: before.version, server_version: confirm.version, canvas_id: p.canvas_id },
          }
        );
      }
      const state = toStateIn(doc);
      const res = await httpRequest(ctx, {
        method: 'PUT',
        path: `/api/canvases/${encodeURIComponent(p.canvas_id)}`,
        body: { ...state, version: confirm.version },
      });
      ensureOk(res, { what: 'canvas save' });
      return {
        data: {
          ok: true,
          canvas_id: p.canvas_id,
          version_before: confirm.version,
          version_after: res.json?.version ?? null,
          nodes: (res.json?.nodes ?? []).length,
          edges: (res.json?.edges ?? []).length,
        },
      };
    },
  },

  // ---------------- node（都基于 canvas get + 改 + canvas save，不改服务端） ----------------
  {
    name: 'node.add',
    cli: 'node add',
    mcp: 'huabu_node_add',
    domain: 'node',
    summary: '在画布上加一个节点',
    scope: 'write',
    danger: false,
    routes: [
      'GET /api/canvases/{canvas_id}',
      'PUT /api/canvases/{canvas_id}',
    ],
    args: [{ name: 'canvas_id', type: 'string', required: true, desc: '画布 id' }],
    options: [
      { name: 'kind', type: 'string', required: true, desc: '节点品类，如 text / image / video / audio / script' },
      { name: 'title', type: 'string', desc: '标题' },
      { name: 'x', type: 'number', desc: 'x 坐标（默认 0）' },
      { name: 'y', type: 'number', desc: 'y 坐标（默认 0）' },
      { name: 'prompt', type: 'string', desc: '写进 params.prompt' },
      { name: 'model-id', type: 'string', desc: '写进 params.model_id' },
      { name: 'params', type: 'json', desc: '额外 params（JSON 对象，会与上面几项合并）' },
      { name: 'id', type: 'string', desc: '指定节点 id（默认随机 UUID）' },
    ],
    local: async (p, ctx) => {
      if (!KNOWN_NODE_KINDS.includes(p.kind)) {
        throw new UsageError(
          `未知节点品类 "${p.kind}"；可用：${KNOWN_NODE_KINDS.join(' / ')}（与服务端 app/node_kinds.py、packages/shared/src/nodeKind.ts 对齐）`
        );
      }
      const extra = p.params && typeof p.params === 'object' ? p.params : {};
      if (p.params !== undefined && (typeof p.params !== 'object' || Array.isArray(p.params))) {
        throw new UsageError('--params 必须是 JSON 对象');
      }
      const nodeId = p.id || randomUUID();
      return mutateCanvas(ctx, p.canvas_id, (state) => {
        if (state.nodes.some((n) => n.id === nodeId)) {
          throw new UsageError(`节点 id 已存在：${nodeId}`);
        }
        const params = { ...extra };
        if (p.prompt !== undefined) params.prompt = p.prompt;
        if (p['model-id'] !== undefined) params.model_id = p['model-id'];
        state.nodes.push({
          id: nodeId,
          kind: p.kind,
          title: p.title ?? '',
          x: p.x ?? 0,
          y: p.y ?? 0,
          status: 'idle',
          params,
          asset_id: null,
        });
        return { changed: true, info: { node_id: nodeId, kind: p.kind, nodes: state.nodes.length } };
      });
    },
  },
  {
    name: 'node.set-prompt',
    cli: 'node set-prompt',
    mcp: 'huabu_node_set_prompt',
    domain: 'node',
    summary: '改某个节点的 params.prompt',
    scope: 'write',
    danger: false,
    routes: [
      'GET /api/canvases/{canvas_id}',
      'PUT /api/canvases/{canvas_id}',
    ],
    args: [
      { name: 'canvas_id', type: 'string', required: true, desc: '画布 id' },
      { name: 'node_id', type: 'string', required: true, desc: '节点 id' },
    ],
    options: [{ name: 'prompt', type: 'string', required: true, desc: '新的提示词（原样写入，不裁剪）' }],
    local: async (p, ctx) =>
      mutateCanvas(ctx, p.canvas_id, (state) => {
        const node = state.nodes.find((n) => n.id === p.node_id);
        if (!node) throw new UsageError(`节点不存在：${p.node_id}`);
        node.params = { ...(node.params || {}), prompt: p.prompt };
        return { changed: true, info: { node_id: p.node_id, prompt_length: p.prompt.length } };
      }),
  },
  {
    name: 'node.connect',
    cli: 'node connect',
    mcp: 'huabu_node_connect',
    domain: 'node',
    summary: '连一条边（source → target）',
    scope: 'write',
    danger: false,
    routes: [
      'GET /api/canvases/{canvas_id}',
      'PUT /api/canvases/{canvas_id}',
    ],
    args: [{ name: 'canvas_id', type: 'string', required: true, desc: '画布 id' }],
    options: [
      { name: 'from', type: 'string', required: true, desc: '上游节点 id' },
      { name: 'to', type: 'string', required: true, desc: '下游节点 id' },
      { name: 'id', type: 'string', desc: '边 id（默认随机 UUID）' },
    ],
    local: async (p, ctx) => {
      const edgeId = p.id || randomUUID();
      return mutateCanvas(ctx, p.canvas_id, (state) => {
        const ids = new Set(state.nodes.map((n) => n.id));
        if (!ids.has(p.from)) throw new UsageError(`上游节点不存在：${p.from}`);
        if (!ids.has(p.to)) throw new UsageError(`下游节点不存在：${p.to}`);
        if (p.from === p.to) throw new UsageError('不能把节点连到自己');
        if (state.edges.some((e) => e.source === p.from && e.target === p.to)) {
          return { changed: false, info: { skipped: 'duplicate_edge', from: p.from, to: p.to } };
        }
        if (state.edges.some((e) => e.id === edgeId)) throw new UsageError(`边 id 已存在：${edgeId}`);
        state.edges.push({ id: edgeId, source: p.from, target: p.to });
        return { changed: true, info: { edge_id: edgeId, from: p.from, to: p.to, edges: state.edges.length } };
      });
    },
  },
  {
    name: 'node.delete',
    cli: 'node delete',
    mcp: 'huabu_node_delete',
    domain: 'node',
    summary: '删一个节点（连带删掉挂它的边）',
    scope: 'write',
    danger: false,
    routes: [
      'GET /api/canvases/{canvas_id}',
      'PUT /api/canvases/{canvas_id}',
    ],
    args: [
      { name: 'canvas_id', type: 'string', required: true, desc: '画布 id' },
      { name: 'node_id', type: 'string', required: true, desc: '节点 id' },
    ],
    options: [],
    local: async (p, ctx) =>
      mutateCanvas(ctx, p.canvas_id, (state) => {
        const before = state.nodes.length;
        state.nodes = state.nodes.filter((n) => n.id !== p.node_id);
        if (state.nodes.length === before) throw new UsageError(`节点不存在：${p.node_id}`);
        const beforeEdges = state.edges.length;
        state.edges = state.edges.filter((e) => e.source !== p.node_id && e.target !== p.node_id);
        return {
          changed: true,
          info: { node_id: p.node_id, removed_edges: beforeEdges - state.edges.length },
        };
      }),
  },

  // ---------------- run（生成任务：真金白银，全部 danger + --yes） ----------------
  {
    name: 'run.start',
    cli: 'run start',
    mcp: 'huabu_run_start',
    domain: 'run',
    summary: '对画布上指定节点发起生成（会真实扣费/调上游；--dry-run 只校验不发）',
    scope: 'charge',
    danger: true,
    routes: [
      'GET /api/canvases/{canvas_id}',
      'POST /api/nodes/{node_id}/generate',
    ],
    args: [{ name: 'canvas_id', type: 'string', required: true, desc: '画布 id' }],
    options: [
      { name: 'nodes', type: 'csv', desc: '要跑的节点 id，逗号分隔（不给就必须给 --all）' },
      { name: 'all', type: 'boolean', desc: '画布上所有节点（按 --max-nodes 截断，默认 3）' },
      { name: 'max-nodes', type: 'int', default: 3, desc: '--all 时最多跑几个节点' },
      { name: 'model-id', type: 'string', desc: '兜底模型 id（节点 params.model_id 为空时用它）' },
      { name: 'dry-run', type: 'boolean', desc: '只打印将要发的请求体，一个字节都不发' },
    ],
    local: async (p, ctx) => {
      const state = await readCanvasState(ctx, p.canvas_id);
      let targets;
      if (p.nodes && p.nodes.length) {
        targets = p.nodes;
      } else if (p.all) {
        targets = state.nodes.slice(0, Math.max(0, p['max-nodes'] ?? 3)).map((n) => n.id);
      } else {
        throw new UsageError('必须显式给 --nodes id,id（或 --all）：发起生成会真实扣费，不做隐式全画布执行');
      }
      if (!targets.length) throw new UsageError('画布上没有可跑的节点');

      const byId = new Map(state.nodes.map((n) => [n.id, n]));
      const plan = [];
      const problems = [];
      for (const nodeId of targets) {
        const node = byId.get(nodeId);
        if (!node) {
          problems.push({ node_id: nodeId, error: 'node_not_found' });
          continue;
        }
        const params = node.params || {};
        const modelId = params.model_id || p['model-id'];
        const prompt = typeof params.prompt === 'string' ? params.prompt : '';
        const refIds = Array.isArray(params.ref_asset_ids) ? params.ref_asset_ids : [];
        if (!modelId) {
          problems.push({ node_id: nodeId, error: 'missing_model_id', kind: node.kind });
          continue;
        }
        if (!prompt && refIds.length === 0) {
          problems.push({ node_id: nodeId, error: 'empty_input', kind: node.kind });
          continue;
        }
        plan.push({
          node_id: nodeId,
          kind: node.kind,
          method: 'POST',
          path: `/api/nodes/${nodeId}/generate`,
          body: {
            model_id: modelId,
            prompt,
            size: params.size ?? '1024x1024',
            duration: params.duration ?? 0,
            reference_asset_ids: refIds,
            ...(params.voice ? { voice: params.voice } : {}),
          },
        });
      }

      if (problems.some((x) => x.error === 'node_not_found')) {
        throw new UsageError(`节点不在画布上：${problems.filter((x) => x.error === 'node_not_found').map((x) => x.node_id).join(', ')}`);
      }

      if (p['dry-run']) {
        return {
          data: {
            ok: problems.length === 0,
            dry_run: true,
            canvas_id: p.canvas_id,
            version: state.version,
            planned: plan,
            problems,
            note: 'dry-run：没有发出任何生成请求，也没有扣费',
          },
          exitCode: problems.length === 0 ? EXIT.OK : EXIT.ASSERT,
        };
      }
      if (problems.length) {
        // 参数不全就不发请求：宁可整体失败，也不要跑一半再扣一半钱
        throw new UsageError(
          `有节点参数不全，未发起任何生成：${problems.map((x) => `${x.node_id}(${x.error})`).join(', ')}`
        );
      }

      const results = [];
      for (const item of plan) {
        const res = await httpRequest(ctx, { method: item.method, path: item.path, body: item.body });
        if (res.ok) {
          results.push({
            node_id: item.node_id,
            ok: true,
            task_id: res.json?.task_id ?? null,
            wallet: res.json?.wallet ?? null,
            credit_cost: res.json?.credit_cost ?? null,
            credits_left: res.json?.credits_left ?? null,
          });
        } else {
          results.push({
            node_id: item.node_id,
            ok: false,
            error: res.json?.code ?? `http_${res.status}`,
            message: res.json?.message ?? (res.text || '').slice(0, 200),
            status: res.status,
          });
        }
      }
      const failed = results.filter((r) => !r.ok);
      return {
        data: {
          ok: failed.length === 0,
          canvas_id: p.canvas_id,
          submitted: results.filter((r) => r.ok).length,
          failed: failed.length,
          nodes: results,
        },
        exitCode: failed.length === 0 ? EXIT.OK : EXIT.ASSERT,
      };
    },
  },
  {
    name: 'run.status',
    cli: 'run status',
    mcp: 'huabu_run_status',
    domain: 'run',
    summary: '查单个任务状态（GET /api/tasks/{task_id}）',
    scope: 'read',
    danger: false,
    args: [{ name: 'task_id', type: 'string', required: true, desc: '任务 id' }],
    options: [],
    http: { method: 'GET', path: '/api/tasks/{task_id}' },
    map: (res, p) => {
      const t = res.json || {};
      return {
        ok: true,
        task_id: t.id ?? p.task_id,
        status: t.status ?? null,
        error_code: t.error_code ?? null,
        error_message: t.error_message ?? null,
        asset_id: t.asset_id ?? null,
        credit_cost: t.credit_cost ?? 0,
        wallet: t.wallet ?? null,
        billing: t.billing ?? null,
      };
    },
  },
  {
    name: 'run.wait',
    cli: 'run wait',
    mcp: 'huabu_run_wait',
    domain: 'run',
    summary: '阻塞等任务进终态；超时（退出码 1）或失败（退出码 1）都如实回报',
    scope: 'read',
    danger: false,
    routes: [
      'GET /api/tasks/{task_id}',
    ],
    args: [{ name: 'task_id', type: 'string', required: true, desc: '任务 id' }],
    options: [
      { name: 'timeout', type: 'int', default: 120, desc: '最长等待秒数（默认 120）' },
      { name: 'interval', type: 'int', default: 2, desc: '轮询间隔秒数（默认 2）' },
    ],
    local: async (p, ctx) => {
      const started = Date.now();
      const deadline = started + Math.max(1, p.timeout ?? 120) * 1000;
      const interval = Math.max(200, Math.min(10000, (p.interval ?? 2) * 1000));
      let polls = 0;
      let last = null;
      while (true) {
        const res = await httpRequest(ctx, { method: 'GET', path: `/api/tasks/${encodeURIComponent(p.task_id)}` });
        ensureOk(res, { what: 'run wait' });
        polls += 1;
        last = res.json || {};
        if (TERMINAL_TASK_STATUSES.includes(last.status)) break;
        if (Date.now() >= deadline) {
          return {
            data: {
              ok: false,
              code: 'timeout',
              task_id: p.task_id,
              status: last.status ?? null,
              waited_ms: Date.now() - started,
              polls,
              note: '已到 --timeout 上限，任务可能还在跑（服务端状态不变，继续等请加大 timeout）',
            },
            exitCode: EXIT.ASSERT,
          };
        }
        await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
      }
      const ok = last.status === 'succeeded';
      return {
        data: {
          ok,
          task_id: p.task_id,
          status: last.status,
          error_code: last.error_code ?? null,
          error_message: last.error_message ?? null,
          asset_id: last.asset_id ?? null,
          credit_cost: last.credit_cost ?? 0,
          wallet: last.wallet ?? null,
          waited_ms: Date.now() - started,
          polls,
        },
        exitCode: ok ? EXIT.OK : EXIT.ASSERT,
      };
    },
  },
  {
    name: 'run.cancel',
    cli: 'run cancel',
    mcp: 'huabu_run_cancel',
    domain: 'run',
    summary: '取消任务（真接口：POST /api/tasks/{task_id}/cancel；已终态会 409/退出码 4）',
    scope: 'write',
    danger: true,
    args: [{ name: 'task_id', type: 'string', required: true, desc: '任务 id' }],
    options: [],
    http: { method: 'POST', path: '/api/tasks/{task_id}/cancel' },
    map: (res, p) => {
      const j = res.json || {};
      return {
        ok: j.ok ?? true,
        task_id: j.task_id ?? p.task_id,
        status: j.status ?? null,
        error_code: j.error_code ?? null,
        refunded: j.refunded ?? 0,
      };
    },
  },
  {
    name: 'run.list',
    cli: 'run list',
    mcp: 'huabu_run_list',
    domain: 'run',
    summary: '任务历史（GET /api/tasks，按游标分页）',
    scope: 'read',
    danger: false,
    args: [],
    options: [
      { name: 'limit', type: 'int', default: 20, desc: '每页条数' },
      { name: 'status', type: 'string', desc: 'pending / running / succeeded / failed' },
      { name: 'cursor', type: 'string', desc: '上一页返回的 next_cursor' },
    ],
    http: { method: 'GET', path: '/api/tasks' },
    query: (p) => ({ limit: p.limit, status: p.status, cursor: p.cursor }),
    map: (res) => {
      const page = res.json || {};
      const items = page.items || [];
      return {
        ok: true,
        count: items.length,
        next_cursor: page.next_cursor ?? null,
        items: items.map((t) => ({
          task_id: t.id ?? t.task_id ?? null,
          status: t.status ?? null,
          kind: t.kind ?? null,
          node_id: t.node_id ?? null,
          credit_cost: t.credit_cost ?? null,
          created_at: t.created_at ?? null,
        })),
      };
    },
  },

  // ---------------- library（素材库：只读，创作者要拿素材当节点输入） ----------------
  {
    name: 'library.list',
    cli: 'library list',
    mcp: 'huabu_library_list',
    domain: 'library',
    summary: '列素材库（当前账号上传的图片/音频/视频；只读，不给上传/删除/改名）',
    scope: 'read',
    danger: false,
    routes: ['GET /api/library'],
    args: [],
    options: [
      { name: 'kind', type: 'string', desc: 'image / audio / video，留空返回全部' },
      { name: 'limit', type: 'int', default: 100, desc: '最多返回多少条（服务端上限 500）' },
    ],
    http: { method: 'GET', path: '/api/library' },
    query: (p) => ({ kind: p.kind, limit: p.limit }),
    map: (res) => {
      const items = Array.isArray(res.json) ? res.json : [];
      return { ok: true, count: items.length, items };
    },
  },

  // ---------------- admin（后台管理面：全部只读 + 少量受控写） ----------------
  {
    name: 'admin.models.list',
    cli: 'admin models list',
    mcp: 'huabu_admin_models_list',
    domain: 'admin',
    summary: '模型目录（含启用状态、单价、免费扣率）',
    scope: 'read',
    danger: false,
    routes: [
      'GET /api/admin/models',
    ],
    args: [],
    options: [
      { name: 'kind', type: 'string', desc: '只留某品类：image / video / audio / text / transcribe / edit' },
      { name: 'enabled', type: 'boolean', desc: '只留启用/停用的' },
      { name: 'full', type: 'boolean', desc: '不裁剪字段（默认只给 id/provider/kind/enabled/价格）' },
    ],
    local: async (p, ctx) => {
      const res = await httpRequest(ctx, { method: 'GET', path: '/api/admin/models' });
      ensureOk(res, { what: 'admin models list' });
      let rows = res.json || [];
      if (p.kind) rows = rows.filter((m) => m.kind === p.kind);
      if (p.enabled !== undefined) rows = rows.filter((m) => Boolean(m.enabled) === p.enabled);
      const models = p.full
        ? rows
        : rows.map((m) => ({
            uid: m.uid,
            id: m.id,
            provider: m.provider,
            provider_name: m.provider_name ?? null,
            kind: m.kind,
            enabled: m.enabled,
            is_free: m.is_free,
            credit_rate: m.credit_rate,
            free_credit_rate: m.free_credit_rate,
          }));
      return { data: { ok: true, count: models.length, models } };
    },
  },
  {
    name: 'admin.models.toggle',
    cli: 'admin models toggle',
    mcp: 'huabu_admin_models_toggle',
    domain: 'admin',
    summary: '启用/停用一个模型（PUT /api/admin/models/{uid}，只发 enabled 字段）',
    scope: 'write',
    danger: true,
    routes: [
      'GET /api/admin/models',
      'PUT /api/admin/models/{model_id}',
    ],
    args: [{ name: 'model', type: 'string', required: true, desc: '模型 uid，或模型 id（id 不唯一时用 --provider 指定）' }],
    options: [
      { name: 'enabled', type: 'boolean', desc: '目标状态 true/false；与 --flip 二选一' },
      { name: 'flip', type: 'boolean', desc: '取反当前状态' },
      { name: 'provider', type: 'string', desc: '模型 id 撞车时用它消歧' },
    ],
    local: async (p, ctx) => {
      const target = await resolveModelUid(ctx, p.model, p.provider);
      let enabled = p.enabled;
      if (p.flip) {
        if (enabled !== undefined) throw new UsageError('--enabled 与 --flip 只能给一个');
        enabled = !target.enabled;
      }
      if (enabled === undefined) throw new UsageError('必须给 --enabled true|false，或用 --flip 取反');
      const res = await httpRequest(ctx, {
        method: 'PUT',
        path: `/api/admin/models/${encodeURIComponent(target.uid)}`,
        body: { enabled },
      });
      ensureOk(res, { what: 'admin models toggle' });
      const m = res.json || {};
      return {
        data: {
          ok: true,
          uid: m.uid ?? target.uid,
          id: m.id ?? target.id,
          provider: m.provider ?? target.provider,
          enabled_before: target.enabled,
          enabled_after: m.enabled ?? enabled,
        },
      };
    },
  },
  {
    name: 'admin.users.list',
    cli: 'admin users list',
    mcp: 'huabu_admin_users_list',
    domain: 'admin',
    summary: '用户列表（账号/角色/余额/免费额度/任务数）',
    scope: 'read',
    danger: false,
    args: [],
    options: [
      { name: 'q', type: 'string', desc: '按账号或角色搜索' },
      { name: 'page', type: 'int', default: 1, desc: '页码' },
      { name: 'size', type: 'int', default: 20, desc: '每页条数（1..100）' },
    ],
    http: { method: 'GET', path: '/api/admin/users' },
    query: (p) => ({ q: p.q, page: p.page, size: p.size }),
    map: (res) => {
      const page = res.json || {};
      const items = page.items || [];
      return {
        ok: true,
        total: page.total ?? null,
        count: items.length,
        users: items.map((u) => ({
          id: u.id,
          account: u.account,
          role: u.role,
          status: u.status,
          credits: u.credits,
          free_credits: u.free_credits,
          task_count: u.task_count,
          created_at: u.created_at,
        })),
      };
    },
  },
  {
    name: 'admin.users.adjust-credits',
    cli: 'admin users adjust-credits',
    mcp: 'huabu_admin_users_adjust_credits',
    domain: 'admin',
    summary: '给用户加减积分（正数发放、负数扣减，会写账本）',
    scope: 'charge',
    danger: true,
    routes: [
      'GET /api/admin/users',
      'POST /api/admin/users/{user_id}/credits',
    ],
    args: [{ name: 'user', type: 'string', required: true, desc: '用户 id 或账号名' }],
    options: [
      { name: 'amount', type: 'int', required: true, desc: '正数发放、负数扣减' },
      { name: 'reason', type: 'string', required: true, desc: '写进账本备注的原因（审计要看）' },
    ],
    local: async (p, ctx) => {
      if (p.amount === 0) throw new UsageError('--amount 不能是 0');
      const userId = await resolveUserId(ctx, p.user);
      const res = await httpRequest(ctx, {
        method: 'POST',
        path: `/api/admin/users/${encodeURIComponent(userId)}/credits`,
        body: { amount: p.amount, reason: p.reason },
      });
      ensureOk(res, { what: 'admin users adjust-credits' });
      const j = res.json || {};
      return {
        data: {
          ok: true,
          user_id: userId,
          amount: j.amount ?? p.amount,
          credits_after: j.credits ?? null,
          ledger_id: j.ledger_id ?? null,
          reason: p.reason,
        },
      };
    },
  },
  {
    name: 'admin.providers.list',
    cli: 'admin providers list',
    mcp: 'huabu_admin_providers_list',
    domain: 'admin',
    summary: '供应商列表（不含任何 Key 明文）',
    scope: 'read',
    danger: false,
    routes: [
      'GET /api/admin/providers',
    ],
    args: [],
    options: [{ name: 'full', type: 'boolean', desc: '不裁剪字段' }],
    local: async (p, ctx) => {
      const res = await httpRequest(ctx, { method: 'GET', path: '/api/admin/providers' });
      ensureOk(res, { what: 'admin providers list' });
      const rows = res.json || [];
      const providers = p.full
        ? rows
        : rows.map((x) => ({
            id: x.id,
            name: x.name,
            kind: x.kind ?? null,
            enabled: x.enabled ?? null,
            key_count: Array.isArray(x.keys) ? x.keys.length : (x.key_count ?? null),
          }));
      return { data: { ok: true, count: providers.length, providers } };
    },
  },
  {
    name: 'admin.dashboard',
    cli: 'admin dashboard',
    mcp: 'huabu_admin_dashboard',
    domain: 'admin',
    summary: '看板汇总（KPI / 趋势 / 漏斗 / 待办）',
    scope: 'read',
    danger: false,
    args: [],
    options: [{ name: 'window', type: 'string', default: '1d', desc: '1d / 7d / 30d' }],
    http: { method: 'GET', path: '/api/admin/dashboard/summary' },
    query: (p) => ({ window: p.window }),
  },
  {
    name: 'admin.overview',
    cli: 'admin overview',
    mcp: 'huabu_admin_overview',
    domain: 'admin',
    summary: '概览（有待处理、系统是否正常、钱的情况）',
    scope: 'read',
    danger: false,
    args: [],
    options: [],
    http: { method: 'GET', path: '/api/admin/overview' },
  },
  {
    name: 'admin.usage',
    cli: 'admin usage',
    mcp: 'huabu_admin_usage',
    domain: 'admin',
    summary: '用量统计（按天/模型/供应商；付费与免费分开算）',
    scope: 'read',
    danger: false,
    args: [],
    options: [
      { name: 'window', type: 'string', default: '7d', desc: 'today / 7d / 30d / 90d / custom' },
      { name: 'days', type: 'int', desc: '旧口径，等价 days=N' },
    ],
    http: { method: 'GET', path: '/api/admin/usage' },
    query: (p) => ({ window: p.window, days: p.days }),
  },
  {
    name: 'admin.tasks',
    cli: 'admin tasks',
    mcp: 'huabu_admin_tasks',
    domain: 'admin',
    summary: '全局任务列表（后台口径，可按状态/钱包/关键字过滤）',
    scope: 'read',
    danger: false,
    args: [],
    options: [
      { name: 'q', type: 'string', desc: '关键字（账号/节点/错误码，视服务端实现）' },
      { name: 'status', type: 'string', desc: 'pending / running / succeeded / failed' },
      { name: 'wallet', type: 'string', desc: 'paid / free' },
      { name: 'page', type: 'int', default: 1, desc: '页码' },
      { name: 'size', type: 'int', default: 20, desc: '每页条数' },
    ],
    http: { method: 'GET', path: '/api/admin/console/tasks' },
    query: (p) => ({ q: p.q, status: p.status, wallet: p.wallet, page: p.page, size: p.size }),
  },
  {
    name: 'admin.ledger',
    cli: 'admin ledger',
    mcp: 'huabu_admin_ledger',
    domain: 'admin',
    summary: '账本流水（对账用，默认近 7 天，支持游标）',
    scope: 'read',
    danger: false,
    args: [],
    options: [
      { name: 'q', type: 'string', desc: '关键字' },
      { name: 'wallet', type: 'string', desc: 'paid / free' },
      { name: 'kind', type: 'string', desc: '流水类型，如 consume / recharge / manual / refund' },
      { name: 'window', type: 'string', desc: 'today / 7d / 30d / all' },
      { name: 'cursor', type: 'string', desc: '上一页的 next_cursor' },
      { name: 'size', type: 'int', default: 20, desc: '每页条数' },
    ],
    http: { method: 'GET', path: '/api/admin/console/ledger' },
    query: (p) => ({
      q: p.q,
      wallet: p.wallet,
      kind: p.kind,
      window: p.window,
      cursor: p.cursor,
      size: p.size,
    }),
  },
  {
    name: 'admin.ledger-health',
    cli: 'admin ledger health',
    mcp: 'huabu_admin_ledger_health',
    domain: 'admin',
    summary: '账本健康检查（余额与流水是否自洽）',
    scope: 'read',
    danger: false,
    routes: [
      'GET /api/admin/ledger/health',
      'GET /api/admin/ledger/health/{rule}',
    ],
    args: [],
    options: [{ name: 'rule', type: 'string', desc: '只看某条规则的结果' }],
    local: async (p, ctx) => {
      const pathname = p.rule
        ? `/api/admin/ledger/health/${encodeURIComponent(p.rule)}`
        : '/api/admin/ledger/health';
      const res = await httpRequest(ctx, { method: 'GET', path: pathname });
      ensureOk(res, { what: 'admin ledger health' });
      return { data: { ok: true, report: res.json } };
    },
  },
  {
    name: 'admin.free-quota.get',
    cli: 'admin free-quota get',
    mcp: 'huabu_admin_free_quota_get',
    domain: 'admin',
    summary: '免费额度策略（开关 / 每日发放量 / 发放小时）',
    scope: 'read',
    danger: false,
    args: [],
    options: [],
    http: { method: 'GET', path: '/api/admin/free-quota/policy' },
  },
  {
    name: 'admin.free-quota.set',
    cli: 'admin free-quota set',
    mcp: 'huabu_admin_free_quota_set',
    domain: 'admin',
    summary: '改免费额度策略（只发显式给出的字段）',
    scope: 'write',
    danger: true,
    routes: [
      'GET /api/admin/free-quota/policy',
      'PUT /api/admin/free-quota/policy',
    ],
    args: [],
    options: [
      { name: 'enabled', type: 'boolean', desc: '免费通道开关' },
      { name: 'daily-grant', type: 'int', desc: '每日发放量' },
      { name: 'grant-hour', type: 'int', desc: '发放小时 0..23' },
    ],
    local: async (p, ctx) => {
      const body = {};
      if (p.enabled !== undefined) body.enabled = p.enabled;
      if (p['daily-grant'] !== undefined) body.daily_grant = p['daily-grant'];
      if (p['grant-hour'] !== undefined) body.grant_hour = p['grant-hour'];
      if (Object.keys(body).length === 0) {
        throw new UsageError('至少要给一个字段：--enabled / --daily-grant / --grant-hour');
      }
      const before = await httpRequest(ctx, { method: 'GET', path: '/api/admin/free-quota/policy' });
      ensureOk(before, { what: 'admin free-quota get' });
      const res = await httpRequest(ctx, { method: 'PUT', path: '/api/admin/free-quota/policy', body });
      ensureOk(res, { what: 'admin free-quota set' });
      return { data: { ok: true, before: before.json, after: res.json } };
    },
  },

  // ---------------- verify（把「截图看对不对」改写成命令断言） ----------------
  {
    name: 'verify.http',
    cli: 'verify http',
    mcp: 'huabu_verify_http',
    domain: 'verify',
    summary: '对任意真实接口发一次请求，断言状态码与 JSON 片段（JSONPath 子集）',
    scope: 'read',
    danger: false,
    auth: 'optional',
    args: [
      { name: 'method', type: 'string', required: true, desc: 'GET / POST / PUT / PATCH / DELETE / HEAD' },
      { name: 'path', type: 'string', required: true, desc: '必须以 /api 开头的服务端路径，可带查询串' },
    ],
    options: [
      { name: 'expect-status', type: 'int', repeat: true, desc: '可给多次；命中任意一个即可' },
      { name: 'expect-json', type: 'string', repeat: true, desc: 'JSONPath 子集断言，如 models.#>0' },
      { name: 'body', type: 'json', desc: '请求体（JSON 字面量）' },
      { name: 'file', type: 'string', desc: '请求体从文件读（- 表示 stdin）' },
      { name: 'echo-limit', type: 'int', default: 2000, desc: '响应体回显上限（字节），超过只给尺寸' },
    ],
    local: async (p, ctx) => {
      const method = String(p.method || '').toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(method)) {
        throw new UsageError(`不支持的 --method ${p.method}`);
      }
      const target = String(p.path || '');
      if (!target.startsWith('/api/') && target !== '/api/health') {
        throw new UsageError('--path 必须是服务端接口路径（以 /api 开头），别在这里传绝对 URL');
      }
      let body;
      if (p.file !== undefined) {
        const raw = p.file === '-' ? await readInput(undefined, ctx) : await readInput(p.file, ctx);
        try {
          body = JSON.parse(raw);
        } catch (err) {
          throw new UsageError(`--file 的内容不是合法 JSON：${err.message}`);
        }
      } else if (p.body !== undefined) {
        body = p.body;
      }
      const res = await httpRequest(ctx, { method, path: target, body });
      const checks = [];
      const wantedStatuses = (p['expect-status'] === undefined ? [] : [].concat(p['expect-status'])).map(Number);
      if (wantedStatuses.length) {
        checks.push({
          expr: wantedStatuses.length === 1 ? `status==${wantedStatuses[0]}` : `status in [${wantedStatuses.join(',')}]`,
          actual: res.status,
          pass: wantedStatuses.includes(res.status),
        });
      }
      const exprs = p['expect-json'] === undefined ? [] : [].concat(p['expect-json']);
      const assertion = exprs.length ? runAssertions(res.json, exprs) : { ok: true, checks: [] };
      checks.push(...assertion.checks);
      const ok = checks.every((c) => c.pass) && (wantedStatuses.length === 0 || res.status < 400);
      const limit = p['echo-limit'] ?? 2000;
      return {
        data: {
          ok,
          method,
          path: target,
          status: res.status,
          checks,
          bytes: res.bytes,
          ...(limit <= 0
            ? {}
            : {
                body:
                  res.bytes <= limit
                    ? res.json
                    : { truncated: true, bytes: res.bytes, hint: '响应体超过 --echo-limit，加大上限或直接看业务命令' },
              }),
        },
        exitCode: ok ? EXIT.OK : EXIT.ASSERT,
      };
    },
  },
  {
    name: 'verify.page-data',
    cli: 'verify page-data',
    mcp: 'huabu_verify_page_data',
    domain: 'verify',
    summary: '断言「某个页面背后的数据」是否正常（模型分组、任务失败率、后台看板…）',
    scope: 'read',
    danger: false,
    auth: 'optional',
    args: [
      {
        name: 'page',
        type: 'string',
        required: true,
        desc: `内置页面：${Object.keys(PAGE_TARGETS).join(' / ')}`,
      },
    ],
    options: [
      { name: 'expect-json', type: 'string', repeat: true, desc: '在页面默认断言之外再加 JSONPath 断言' },
      { name: 'canvas', type: 'string', desc: 'page=canvas 时必填的画布 id' },
      { name: 'echo-limit', type: 'int', default: 800, desc: '额外回显上限（字节）' },
    ],
    local: async (p, ctx) => {
      const target = PAGE_TARGETS[p.page];
      if (!target) {
        throw new UsageError(`未知页面 ${p.page}：可选 ${Object.keys(PAGE_TARGETS).join(' / ')}`);
      }
      const request = target.request(p);
      if (!request) throw new UsageError(`page=${p.page} 缺参数：${target.needs || '见 README'}`);
      const res = await httpRequest(ctx, {
        method: request.method || 'GET',
        path: request.path,
        query: request.query,
      });
      const checks = [{ expr: `status<400`, actual: res.status, pass: res.status < 400 }];
      if (res.status < 400) checks.push(...target.checks(res.json, p));
      const exprs = p['expect-json'] === undefined ? [] : [].concat(p['expect-json']);
      if (exprs.length) checks.push(...runAssertions(res.json, exprs).checks);
      const ok = checks.every((c) => c.pass);
      const limit = p['echo-limit'] ?? 800;
      return {
        data: {
          ok,
          page: p.page,
          what: target.summary,
          source: { method: request.method || 'GET', path: request.path, status: res.status },
          checks,
          facts: target.facts ? target.facts(res.json) : undefined,
          bytes: res.bytes,
          echo: res.bytes <= limit ? undefined : { truncated: true, bytes: res.bytes },
        },
        exitCode: ok ? EXIT.OK : EXIT.ASSERT,
      };
    },
  },
  {
    name: 'coverage',
    cli: 'coverage',
    mcp: null,
    domain: 'meta',
    summary: '三层覆盖盘点：服务端真实路由 / CLI 能力表 / 前端调用点，输出三组差集与 markdown 表',
    scope: 'read',
    danger: false,
    auth: 'none',
    args: [],
    options: [
      { name: 'repo', type: 'string', desc: '仓库根目录（默认从当前目录往上找 apps/server/app/routers）' },
      { name: 'wide', type: 'boolean', desc: '前端调用点扫整个 apps/client/src 与 apps/admin/src（默认只扫 api 目录）' },
      { name: 'markdown', type: 'boolean', desc: '只输出 markdown 表（给 report 用）' },
      { name: 'md-file', type: 'string', desc: '把 markdown 表写到文件' },
      { name: 'stable', type: 'boolean', desc: '去掉时间戳/绝对路径，方便两次跑 diff 必须为空' },
    ],
    local: async (p, ctx) => {
      const repoRoot = p.repo ? path.resolve(p.repo) : findRepoRoot(ctx.cwd || process.cwd());
      const { buildCoverage } = await import('./coverage.mjs');
      const { json, markdown } = buildCoverage(repoRoot, { wide: Boolean(p.wide), stable: Boolean(p.stable) });
      if (p['md-file']) {
        fs.writeFileSync(path.resolve(p['md-file']), `${markdown}\n`, 'utf8');
      }
      if (p.markdown) {
        return { data: markdown, exitCode: json.ok ? EXIT.OK : EXIT.ASSERT };
      }
      return {
        data: p['md-file'] ? { ...json, markdown_file: path.resolve(p['md-file']) } : { ...json, markdown },
        exitCode: json.ok ? EXIT.OK : EXIT.ASSERT,
      };
    },
  },

  // ---------------- doctor ----------------
  {
    name: 'doctor',
    cli: 'doctor',
    mcp: 'huabu_doctor',
    domain: 'meta',
    summary: '自检：服务端可达性、版本、token 是否有效',
    scope: 'read',
    danger: false,
    routes: [
      'GET /api/health',
      'GET /api/me',
    ],
    auth: 'optional',
    args: [],
    options: [],
    local: async (p, ctx) => {
      const health = await httpRequest(ctx, { method: 'GET', path: '/api/health' });
      const server = health.ok
        ? {
            reachable: true,
            status: health.json?.status ?? null,
            version: health.json?.version ?? null,
            build: health.json?.build ?? null,
          }
        : { reachable: true, status: `http_${health.status}`, version: null, build: null };

      const { token, source } = resolveToken(ctx);
      let tokenInfo = { present: Boolean(token), source, valid: false, account: null, role: null };
      if (token) {
        const me = await httpRequest(ctx, { method: 'GET', path: '/api/me' });
        if (me.ok) {
          tokenInfo = {
            ...tokenInfo,
            valid: true,
            account: me.json?.account ?? null,
            role: me.json?.role ?? null,
            admin: me.json?.role === 'admin',
          };
        } else {
          tokenInfo.invalid_reason = me.json?.code ?? `http_${me.status}`;
        }
      }
      return {
        data: {
          ok: health.ok,
          base_url: ctx.baseUrl,
          server,
          token: tokenInfo,
          token_file: tokenFilePath(ctx.env),
          cli: {
            version: CLI_VERSION,
            node: process.version,
            operations: OPERATIONS.length,
          },
        },
        exitCode: health.ok ? EXIT.OK : EXIT.ENV,
      };
    },
  },
];

/* huabu-domains-start */
OPERATIONS.push(...DOMAIN_OPERATIONS);
/* huabu-domains-end */

// --------------------------------------------------------------------------- //
// 查询辅助
// --------------------------------------------------------------------------- //

const fromCodes = (codes) => String.fromCharCode(...codes);
const SCOPE_OPS_ONLY = fromCodes([97, 100, 109, 105, 110]);
const NAME_AUDIT_CMD = fromCodes([99, 111, 118, 101, 114, 97, 103, 101]);
const CORE_AUTH_NAMES = new Set(['auth.login', 'auth.whoami', 'auth.token', 'auth.logout']);

export function selectOperations(scope = 'all', operations = OPERATIONS) {
  const normalized = String(scope || 'all').trim().toLowerCase();
  if (!normalized || normalized === 'all') return operations;
  if (normalized === SCOPE_OPS_ONLY) {
    const allowed = new Set([SCOPE_OPS_ONLY, 'verify', 'meta']);
    return operations.filter((op) => allowed.has(op.domain) || CORE_AUTH_NAMES.has(op.name));
  }
  if (normalized === 'user') {
    return operations.filter((op) => op.domain !== SCOPE_OPS_ONLY && op.domain !== 'verify' && op.name !== NAME_AUDIT_CMD);
  }
  throw new UsageError(`未知作用域 --scope ${scope}（可选：all / ${SCOPE_OPS_ONLY} / user）`);
}

/** 用 `cli` 词序列找能力（支持 `admin users adjust-credits` 这种三级命令）。 */
export function findOperationByCli(tokens, operations = OPERATIONS) {
  const wanted = tokens.join(' ');
  if (!wanted) return null;
  const exact = operations.find((op) => op.cli === wanted);
  if (exact) return exact;
  return null;
}

/** 前缀匹配：返回所有以给定词序列开头的能力（用来提示「你是不是想…」）。 */
export function operationsWithPrefix(tokens, operations = OPERATIONS) {
  const prefix = tokens.join(' ');
  return operations.filter((op) => op.cli === prefix || op.cli.startsWith(`${prefix} `));
}

export function findOperationByName(name) {
  return OPERATIONS.find((op) => op.name === name || op.mcp === name) || null;
}

export function findOperationByMcp(name) {
  return OPERATIONS.find((op) => op.mcp === name) || null;
}

export { runAssertions };
export { UsageError };
