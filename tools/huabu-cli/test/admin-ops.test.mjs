import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { ADMIN_OPS_OPERATIONS } from '../domains/admin-ops.mjs';
import { EXIT, OPERATIONS, executeOperation } from '../operations.mjs';
import { main as cliMain } from '../huabu.mjs';
import { handleMessage, schemaFor } from '../mcp.mjs';
import { readCliRoutes, routeKey } from '../coverage.mjs';

const EXPECTED_ROUTES = [
  'POST /api/admin/agent/chat',
  'POST /api/admin/agent/chat/stream',
  'GET /api/admin/agent/proposals/{proposal_id}',
  'POST /api/admin/agent/proposals/{proposal_id}/confirm',
  'GET /api/admin/agent/sessions',
  'DELETE /api/admin/agent/sessions/{session_id}',
  'GET /api/admin/agent/sessions/{session_id}/messages',
  'GET /api/admin/console/audit',
  'GET /api/admin/console/ledger/export',
  'GET /api/admin/console/tasks/export',
  'POST /api/admin/dashboard/todos/dismiss',
  'GET /api/admin/dashboard/todos/dismissed',
  'POST /api/admin/dashboard/todos/restore',
  'POST /api/admin/free-quota/adjust',
  'GET /api/admin/free-quota/audits',
  'POST /api/admin/free-quota/grant',
  'GET /api/admin/free-quota/preview',
  'GET /api/admin/free-quota/user',
  'GET /api/admin/ledger',
  'GET /api/admin/mailboxes',
  'POST /api/admin/mailboxes',
  'DELETE /api/admin/mailboxes/{mailbox_id}',
  'PUT /api/admin/mailboxes/{mailbox_id}',
  'POST /api/admin/mailboxes/{mailbox_id}/test',
  'GET /api/admin/model-catalog',
  'POST /api/admin/models',
  'POST /api/admin/models/backfill-params',
  'POST /api/admin/models/bulk',
  'DELETE /api/admin/models/{model_id}',
  'GET /api/admin/platform-templates',
  'POST /api/admin/providers',
  'DELETE /api/admin/providers/{provider_id}',
  'PATCH /api/admin/providers/{provider_id}',
  'GET /api/admin/providers/{provider_id}/available-models',
  'GET /api/admin/providers/{provider_id}/keys',
  'POST /api/admin/providers/{provider_id}/keys',
  'DELETE /api/admin/providers/{provider_id}/keys/{key_id}',
  'PATCH /api/admin/providers/{provider_id}/keys/{key_id}',
  'POST /api/admin/providers/{provider_id}/probe',
  'GET /api/admin/recharge-requests',
  'POST /api/admin/recharge-requests',
  'POST /api/admin/recharge-requests/{req_id}/approve',
  'POST /api/admin/recharge-requests/{req_id}/reject',
  'GET /api/admin/settings',
  'PUT /api/admin/settings',
  'GET /api/admin/tasks',
  'GET /api/admin/tasks/summary',
  'POST /api/admin/tasks/{task_id}/cancel',
  'GET /api/admin/trends',
  'GET /api/admin/usage/budget',
  'PUT /api/admin/usage/budget',
  'POST /api/admin/users',
  'PATCH /api/admin/users/{user_id}',
];

const op = (name) => ADMIN_OPS_OPERATIONS.find((o) => o.name === name);

async function withMockServer(handler, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const text = raw.toString('utf8');
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        /* 非 JSON 请求体留空 */
        json = null;
      }
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body: json, raw };
    calls.push(record);
    await handler(record, res, calls);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const ctx = { baseUrl, token: 'admin-ops-tk', fetch, env: {}, err: () => {} };
  try {
    return await fn({ baseUrl, ctx, calls });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function replyJson(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

test('admin-ops：精确包含 53 条能力，与 slices["admin-ops"] 一一对应且全部被 coverage 计入', () => {
  assert.equal(ADMIN_OPS_OPERATIONS.length, 53);
  assert.equal(EXPECTED_ROUTES.length, 53);

  const gotRoutes = ADMIN_OPS_OPERATIONS.map((o) => `${o.http.method} ${o.http.path}`).sort();
  assert.deepEqual(gotRoutes, [...EXPECTED_ROUTES].sort());

  // 若本地存在切片底表，进一步交叉校验 1-to-1 完全一致
  if (fs.existsSync('/tmp/huabu-mcp-slices.json')) {
    const slices = JSON.parse(fs.readFileSync('/tmp/huabu-mcp-slices.json', 'utf8'));
    const sliceRoutes = slices.slices['admin-ops'].routes.map((r) => `${r.method} ${r.path}`).sort();
    assert.deepEqual(gotRoutes, sliceRoutes);
  }

  // coverage.mjs 路由表必须计入全部 53 条
  const cliRoutes = readCliRoutes();
  for (const o of ADMIN_OPS_OPERATIONS) {
    const key = routeKey(o.http.method, o.http.path);
    assert.ok(cliRoutes.has(key), `coverage 未计入 ${o.name} (${key})`);
  }
});

test('admin-ops：全局 OPERATIONS 内 name / cli / mcp 零重复，命名/权限/Schema 全部合规', () => {
  const names = new Set();
  const clis = new Set();
  const mcps = new Set();
  for (const o of OPERATIONS) {
    assert.equal(names.has(o.name), false, `重复 name: ${o.name}`);
    names.add(o.name);
    assert.equal(clis.has(o.cli), false, `重复 cli: ${o.cli}`);
    clis.add(o.cli);
    if (o.mcp) {
      assert.equal(mcps.has(o.mcp), false, `重复 mcp: ${o.mcp}`);
      mcps.add(o.mcp);
    }
  }

  for (const o of ADMIN_OPS_OPERATIONS) {
    assert.equal(o.domain, 'admin', `${o.name} 必须属于 admin 域`);
    assert.ok(o.cli.startsWith('admin '), `${o.name} cli 必须以 admin 开头`);
    assert.ok(o.cli.split(' ').length <= 4, `${o.name} cli 不超过 4 词以匹配 resolveCommand`);
    assert.equal(o.mcp, `huabu_${o.cli.replace(/[ -]/g, '_')}`, `${o.name} mcp 命名不规范`);
    assert.ok(o.summary && o.summary.length >= 6, `${o.name} 缺少清晰中文描述`);

    const schema = schemaFor(o);
    assert.equal(schema.type, 'object');
    if (o.http.method === 'GET') {
      assert.equal(o.scope, 'read', `${o.name} GET 必须是 read`);
      assert.equal(o.danger, false, `${o.name} GET 不应标 danger`);
      assert.equal(schema.properties.yes, undefined);
    } else {
      assert.equal(o.scope, 'write', `${o.name} 写操作必须是 write`);
      assert.equal(o.danger, true, `${o.name} 管理员写操作必须标 danger: true`);
      assert.equal(schema.properties.yes?.type, 'boolean', `${o.name} MCP schema 必须带 yes 确认位`);
    }
  }
});

test('admin-ops GET：查询参数（含 0 值）与路径参数编码准确透传', async () => {
  await withMockServer(
    (req, res) => replyJson(res, { ok: true, method: req.method, url: req.url }),
    async ({ ctx, calls }) => {
      const r1 = await executeOperation(
        op('admin.tasks.list'),
        {
          q: 'seedream',
          status: 'failed',
          wallet: 'paid',
          'user-id': 'u-1',
          'model-id': 'm-1',
          provider: 'ark',
          phase: 'submit',
          'only-problem': 0,
          finished: 1,
          'error-code': 'timeout',
          'slow-ms': 30000,
          window: '7d',
          'date-from': '2026-12-01',
          'date-to': '2026-12-07',
          cursor: 'cur_abc',
          page: 2,
          size: 25,
        },
        ctx
      );
      assert.equal(r1.exitCode, EXIT.OK);
      const u = new URL(calls[0].url, 'http://localhost');
      assert.equal(u.pathname, '/api/admin/tasks');
      assert.equal(u.searchParams.get('only_problem'), '0');
      assert.equal(u.searchParams.get('finished'), '1');
      assert.equal(u.searchParams.get('error_code'), 'timeout');
      assert.equal(u.searchParams.get('slow_ms'), '30000');
      assert.equal(u.searchParams.get('date_from'), '2026-12-01');
      assert.equal(u.searchParams.get('date_to'), '2026-12-07');
      assert.equal(u.searchParams.get('cursor'), 'cur_abc');

      await executeOperation(op('admin.free-quota.user'), { account: 'alice' }, ctx);
      assert.equal(calls[1].url, '/api/admin/free-quota/user?account=alice');

      await executeOperation(op('admin.providers.keys'), { provider_id: 'prov/1' }, ctx);
      assert.equal(calls[2].url, '/api/admin/providers/prov%2F1/keys');

      await executeOperation(op('admin.trends'), { hours: 48 }, ctx);
      assert.equal(calls[3].url, '/api/admin/trends?hours=48');

      await executeOperation(op('admin.recharges.list'), { status: 'approved' }, ctx);
      assert.equal(calls[4].url, '/api/admin/recharge-requests?status=approved');
    }
  );
});

test('admin-ops POST/PATCH/PUT/DELETE：请求体映射、空参数拦截与 204 删除处理', async () => {
  await withMockServer(
    (req, res) => {
      if (req.method === 'DELETE' && req.url.startsWith('/api/admin/mailboxes/')) {
        res.writeHead(204);
        res.end();
        return;
      }
      replyJson(res, { ok: true, method: req.method, url: req.url, echoed: req.body });
    },
    async ({ ctx, calls }) => {
      // POST: 创建用户
      const uRes = await executeOperation(op('admin.users.create'), { account: 'newuser', password: 'secret-password' }, ctx);
      assert.equal(uRes.exitCode, EXIT.OK);
      assert.equal(calls.at(-1).method, 'POST');
      assert.equal(calls.at(-1).url, '/api/admin/users');
      assert.deepEqual(calls.at(-1).body, { account: 'newuser', password: 'secret-password' });

      // POST: 批量上架模型（含 JSON 数组）
      await executeOperation(
        op('admin.models.bulk-create'),
        { provider_id: undefined, 'provider-id': 'p-1', models: [{ id: 'm1', display_name: '模型1' }] },
        ctx
      );
      assert.equal(calls.at(-1).url, '/api/admin/models/bulk');
      assert.deepEqual(calls.at(-1).body, { provider_id: 'p-1', models: [{ id: 'm1', display_name: '模型1' }] });

      // POST: 提案确认与驳回充值（默认空串仍发送合法 JSON 对象）
      await executeOperation(op('admin.agent.proposal-confirm'), { proposal_id: 'prop-1' }, ctx);
      assert.equal(calls.at(-1).url, '/api/admin/agent/proposals/prop-1/confirm');
      assert.deepEqual(calls.at(-1).body, { confirm_token: '' });

      await executeOperation(op('admin.recharges.reject'), { req_id: 'r-1', reason: '凭证不清' }, ctx);
      assert.equal(calls.at(-1).url, '/api/admin/recharge-requests/r-1/reject');
      assert.deepEqual(calls.at(-1).body, { reason: '凭证不清' });

      // POST: 免费额度发放（scope=all 无需 user-id；scope=user 缺 user-id 零请求报 UsageError）
      await executeOperation(op('admin.free-quota.grant'), { scope: 'all', day: '2026-12-19' }, ctx);
      assert.deepEqual(calls.at(-1).body, { scope: 'all', day: '2026-12-19' });
      const countBeforeInvalid = calls.length;
      await assert.rejects(
        () => executeOperation(op('admin.free-quota.grant'), { scope: 'user' }, ctx),
        (err) => err.exitCode === EXIT.USAGE && /user-id/.test(err.message)
      );
      assert.equal(calls.length, countBeforeInvalid);

      // PATCH: 供应商 Key 更新（支持 reset-cooldown；空更新拦截）
      await executeOperation(
        op('admin.providers.key-update'),
        { provider_id: 'p-1', key_id: 'k-2', enabled: false, 'reset-cooldown': true },
        ctx
      );
      assert.equal(calls.at(-1).method, 'PATCH');
      assert.equal(calls.at(-1).url, '/api/admin/providers/p-1/keys/k-2');
      assert.deepEqual(calls.at(-1).body, { enabled: false, reset_cooldown: true });

      const countBeforeEmptyPatch = calls.length;
      await assert.rejects(
        () => executeOperation(op('admin.users.update'), { user_id: 'u-1' }, ctx),
        (err) => err.exitCode === EXIT.USAGE
      );
      assert.equal(calls.length, countBeforeEmptyPatch);

      // PUT: settings 合并 JSON 与命名开关（含 desktop-update-url）；budget --clear 发 null
      await executeOperation(
        op('admin.settings.set'),
        {
          settings: { feature_video: false },
          'client-notice': '维护公告',
          'desktop-update-url': 'https://updates.example.com/huabu',
        },
        ctx
      );
      assert.equal(calls.at(-1).method, 'PUT');
      assert.deepEqual(calls.at(-1).body, {
        feature_video: false,
        client_notice: '维护公告',
        desktop_update_url: 'https://updates.example.com/huabu',
      });

      // 支持单独传空串清空 desktop-update-url
      await executeOperation(op('admin.settings.set'), { 'desktop-update-url': '' }, ctx);
      assert.equal(calls.at(-1).method, 'PUT');
      assert.deepEqual(calls.at(-1).body, { desktop_update_url: '' });

      await executeOperation(op('admin.usage.budget-set'), { clear: true }, ctx);
      assert.equal(calls.at(-1).url, '/api/admin/usage/budget');
      assert.deepEqual(calls.at(-1).body, { monthly_cny: null });

      await executeOperation(op('admin.usage.budget-set'), { 'monthly-cny': 1500.5 }, ctx);
      assert.deepEqual(calls.at(-1).body, { monthly_cny: 1500.5 });

      // DELETE: 204 无响应体也能正常返回 ok: true
      const delRes = await executeOperation(op('admin.mailboxes.delete'), { mailbox_id: 'mb-1' }, ctx);
      assert.equal(delRes.exitCode, EXIT.OK);
      assert.equal(delRes.data.ok, true);
      assert.equal(calls.at(-1).method, 'DELETE');
      assert.equal(calls.at(-1).url, '/api/admin/mailboxes/mb-1');
    }
  );
});

test('admin-ops 二进制导出：ledger/export 落盘 --out，tasks/export 省略 --out 返回 base64', async () => {
  const csvLedger = Buffer.from('\ufeffid,account,amount\n1,alice,-10\n', 'utf8');
  const csvTasks = Buffer.from('\ufeffid,status\nt1,succeeded\n', 'utf8');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-admin-export-'));
  const outFile = path.join(tmpDir, 'nested', 'ledger.csv');

  try {
    await withMockServer(
      (req, res) => {
        if (req.url.startsWith('/api/admin/console/ledger/export')) {
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="ledger.csv"',
          });
          res.end(csvLedger);
          return;
        }
        if (req.url.startsWith('/api/admin/console/tasks/export')) {
          res.writeHead(200, {
            'content-type': 'text/csv; charset=utf-8',
            'content-disposition': 'attachment; filename="tasks.csv"',
          });
          res.end(csvTasks);
          return;
        }
        replyJson(res, { code: 'not_found' }, 404);
      },
      async ({ ctx, calls }) => {
        const saved = await executeOperation(
          op('admin.ledger.export'),
          { wallet: 'paid', window: '7d', out: outFile },
          ctx
        );
        assert.equal(saved.exitCode, EXIT.OK);
        assert.equal(saved.data.ok, true);
        assert.equal(saved.data.saved, true);
        assert.equal(saved.data.out, outFile);
        assert.equal(saved.data.bytes, csvLedger.length);
        assert.deepEqual(fs.readFileSync(outFile), csvLedger);
        assert.equal(calls[0].url, '/api/admin/console/ledger/export?wallet=paid&window=7d');

        const inline = await executeOperation(op('admin.tasks.export'), { status: 'failed' }, ctx);
        assert.equal(inline.exitCode, EXIT.OK);
        assert.equal(inline.data.saved, false);
        assert.equal(inline.data.base64, csvTasks.toString('base64'));
        assert.equal(calls[1].url, '/api/admin/console/tasks/export?status=failed');
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('admin-ops SSE：admin.agent.chat-stream 消费事件流并拼接回复与 done 提案', async () => {
  await withMockServer(
    async (req, res) => {
      if (req.body?.message === 'trigger-error') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: error\ndata: {"code":"agent_error","message":"上游超时"}\n\n');
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: delta\ndata: {"delta":"已查询到 2 条"}\n\n');
      res.write('event: delta\ndata: {"delta":"异常任务"}\n\n');
      res.write('event: done\ndata: {"reply":"已查询到 2 条异常任务","proposal":{"id":"p-99"}}\n\n');
      res.end();
    },
    async ({ ctx, calls }) => {
      const okRes = await executeOperation(
        op('admin.agent.chat-stream'),
        { message: '查看异常任务', 'model-id': 'deepseek-chat', 'session-id': 's-1' },
        ctx
      );
      assert.equal(okRes.exitCode, EXIT.OK);
      assert.equal(okRes.data.ok, true);
      assert.equal(okRes.data.text, '已查询到 2 条异常任务');
      assert.equal(okRes.data.events.length, 3);
      assert.equal(okRes.data.done.proposal.id, 'p-99');
      assert.equal(calls[0].headers.accept, 'text/event-stream');
      assert.deepEqual(calls[0].body, {
        message: '查看异常任务',
        model_id: 'deepseek-chat',
        session_id: 's-1',
      });

      const errRes = await executeOperation(
        op('admin.agent.chat-stream'),
        { message: 'trigger-error', 'model-id': 'deepseek-chat' },
        ctx
      );
      assert.equal(errRes.data.ok, false);
      assert.equal(errRes.data.error.code, 'agent_error');
    }
  );
});

test('admin-ops 安全闸门：CLI 缺 --yes 与 MCP 缺 yes:true 一律零请求拒绝，带确认才放行', async () => {
  await withMockServer(
    (req, res) => replyJson(res, { ok: true, method: req.method, url: req.url }),
    async ({ baseUrl, ctx, calls }) => {
      // 1) CLI 层无 --yes → 零请求拒绝
      const cliBlockedCases = [
        ['admin', 'users', 'update', 'u-1', '--status', 'disabled'],
        ['admin', 'tasks', 'cancel', 't-1'],
        ['admin', 'recharges', 'approve', 'r-1'],
        ['admin', 'providers', 'delete', 'p-1'],
        ['admin', 'agent', 'proposal-confirm', 'prop-1'],
        ['admin', 'settings', 'set', '--feature-video', 'false'],
        ['admin', 'mailboxes', 'delete', 'mb-1'],
      ];
      for (const argv of cliBlockedCases) {
        let stderr = '';
        const code = await cliMain(['--base-url', baseUrl, '--token', 'tk', ...argv], {
          out: () => {},
          err: (s) => {
            stderr += s;
          },
          env: { HUABU_TOKEN_FILE: '/nonexistent/tk.json' },
          fetchImpl: fetch,
        });
        assert.equal(code, EXIT.USAGE, `${argv.join(' ')} 缺少 --yes 应退出码 2`);
        assert.match(stderr, /danger/);
      }
      assert.equal(calls.length, 0, 'CLI 无 --yes 拒绝时必须零 HTTP 请求');

      // 2) MCP 层无 yes:true → 零请求拒绝
      const mcpBlocked = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'huabu_admin_tasks_cancel', arguments: { task_id: 't-1' } },
        },
        ctx
      );
      assert.equal(mcpBlocked.result.isError, true);
      assert.equal(mcpBlocked.result.structuredContent.code, 'danger_requires_confirmation');
      assert.equal(calls.length, 0, 'MCP 无 yes:true 拒绝时必须零 HTTP 请求');

      // 3) CLI 带 --yes → 正常发出请求
      let cliOut = '';
      const okCode = await cliMain(
        ['--base-url', baseUrl, '--token', 'tk', 'admin', 'tasks', 'cancel', 't-1', '--yes'],
        {
          out: (s) => {
            cliOut += s;
          },
          err: () => {},
          env: { HUABU_TOKEN_FILE: '/nonexistent/tk.json' },
          fetchImpl: fetch,
        }
      );
      assert.equal(okCode, EXIT.OK);
      assert.equal(JSON.parse(cliOut).ok, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].url, '/api/admin/tasks/t-1/cancel');

      // 4) MCP 带 yes:true → 正常发出请求
      const mcpOk = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'huabu_admin_recharges_approve', arguments: { req_id: 'r-9', yes: true } },
        },
        ctx
      );
      assert.equal(mcpOk.result.isError, false);
      assert.equal(mcpOk.result.structuredContent.ok, true);
      assert.equal(calls.length, 2);
      assert.equal(calls[1].url, '/api/admin/recharge-requests/r-9/approve');

      // 5) CLI 与 MCP 均支持 desktop-update-url / desktop_update_url
      assert.equal(schemaFor(op('admin.settings.set')).properties.desktop_update_url?.type, 'string');
      const cliSetCode = await cliMain(
        [
          '--base-url',
          baseUrl,
          '--token',
          'tk',
          'admin',
          'settings',
          'set',
          '--desktop-update-url',
          'https://updates.example.com/huabu',
          '--yes',
        ],
        {
          out: () => {},
          err: () => {},
          env: { HUABU_TOKEN_FILE: '/nonexistent/tk.json' },
          fetchImpl: fetch,
        }
      );
      assert.equal(cliSetCode, EXIT.OK);
      assert.equal(calls.at(-1).method, 'PUT');
      assert.equal(calls.at(-1).url, '/api/admin/settings');
      assert.deepEqual(calls.at(-1).body, { desktop_update_url: 'https://updates.example.com/huabu' });

      const mcpSet = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'huabu_admin_settings_set',
            arguments: { desktop_update_url: 'https://updates.corp.example.com/feed', yes: true },
          },
        },
        ctx
      );
      assert.equal(mcpSet.result.isError, false);
      assert.equal(calls.at(-1).method, 'PUT');
      assert.equal(calls.at(-1).url, '/api/admin/settings');
      assert.deepEqual(calls.at(-1).body, { desktop_update_url: 'https://updates.corp.example.com/feed' });
    }
  );
});
