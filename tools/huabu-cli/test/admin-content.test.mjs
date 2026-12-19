import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ADMIN_CONTENT_OPERATIONS } from '../domains/admin-content.mjs';
import { EXIT, OPERATIONS, executeOperation } from '../operations.mjs';
import { main as cliMain } from '../huabu.mjs';
import { handleMessage, schemaFor } from '../mcp.mjs';
import { operationRoutes, readServerRoutes, routeKey } from '../coverage.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

/** 与 /tmp/huabu-mcp-slices.json 中 slices["admin-content"] 严格一一对应的 17 条路由基线。 */
const EXPECTED_ROUTES = [
  ['GET', '/api/admin/announcements'],
  ['POST', '/api/admin/announcements'],
  ['DELETE', '/api/admin/announcements/{announcement_id}'],
  ['GET', '/api/admin/case-submissions'],
  ['POST', '/api/admin/case-submissions/{submission_id}/approve'],
  ['POST', '/api/admin/case-submissions/{submission_id}/reject'],
  ['GET', '/api/admin/feedback'],
  ['PUT', '/api/admin/feedback/{feedback_id}'],
  ['POST', '/api/admin/forum/categories'],
  ['DELETE', '/api/admin/forum/categories/{category_id}'],
  ['DELETE', '/api/admin/forum/posts/{post_id}'],
  ['DELETE', '/api/admin/forum/topics/{topic_id}'],
  ['GET', '/api/admin/messages'],
  ['POST', '/api/admin/messages'],
  ['DELETE', '/api/admin/messages/{message_id}'],
  ['GET', '/api/admin/reports'],
  ['POST', '/api/admin/reports/{report_id}/resolve'],
];

const ADMIN_OPS_PREFIXES = new Set([
  'providers',
  'models',
  'users',
  'tasks',
  'ledger',
  'free-quota',
  'recharges',
  'settings',
  'mailboxes',
  'agent',
  'dashboard',
  'console',
]);

const opByName = (name) => ADMIN_CONTENT_OPERATIONS.find((o) => o.name === name);

async function withMockServer(handler, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    };
    calls.push(record);
    const reply = (await handler(record, calls)) || {};
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body ?? { ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const ctx = {
    baseUrl,
    token: 'admin-content-token',
    fetch,
    env: {},
    out: () => {},
    err: () => {},
  };
  try {
    return await fn({ baseUrl, ctx, calls });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('admin-content 数量、命名规范、无重名且不侵占 admin-ops 前缀', () => {
  assert.equal(ADMIN_CONTENT_OPERATIONS.length, 17, 'admin-content 必须恰好包含 17 条能力');

  for (const op of ADMIN_CONTENT_OPERATIONS) {
    assert.equal(op.domain, 'admin', `${op.name} 必须归属 admin 域`);
    assert.match(op.name, /^admin\.[a-z-]+\.[a-z-]+$/, `${op.name} 命名不符合 admin.<subarea>.<action>`);
    assert.ok(op.cli.startsWith('admin '), `${op.name} 的 cli 必须以 "admin " 开头`);
    const subarea = op.cli.split(/\s+/)[1];
    assert.equal(ADMIN_OPS_PREFIXES.has(subarea), false, `${op.cli} 占用了 admin-ops 前缀 ${subarea}`);
    assert.equal(
      op.mcp,
      `huabu_${op.cli.replace(/[ -]/g, '_')}`,
      `${op.name} 的 mcp 名必须由 cli 派生`
    );
    assert.ok(typeof op.summary === 'string' && op.summary.length >= 6, `${op.name} 缺少中文描述`);
    assert.ok(op.http && op.http.method && op.http.path, `${op.name} 缺少 http 元数据`);

    if (op.http.method === 'GET') {
      assert.equal(op.scope, 'read', `${op.name} GET 路由必须为 read`);
      assert.equal(op.danger, false, `${op.name} GET 路由不该标 danger`);
    } else {
      assert.equal(op.scope, 'write', `${op.name} 变更路由必须为 write`);
      assert.equal(op.danger, true, `${op.name} 管理员内容治理写操作必须标 danger: true`);
    }
  }

  // 全量 OPERATIONS 零重复校验（name / cli / mcp）
  const names = OPERATIONS.map((o) => o.name);
  const clis = OPERATIONS.map((o) => o.cli);
  const mcps = OPERATIONS.map((o) => o.mcp).filter(Boolean);
  assert.equal(new Set(names).size, names.length, 'OPERATIONS 中存在重复 name');
  assert.equal(new Set(clis).size, clis.length, 'OPERATIONS 中存在重复 cli');
  assert.equal(new Set(mcps).size, mcps.length, 'OPERATIONS 中存在重复 mcp');

  for (const op of ADMIN_CONTENT_OPERATIONS) {
    assert.ok(OPERATIONS.includes(op), `${op.name} 未注入 OPERATIONS`);
  }
});

test('admin-content 与 slices["admin-content"] 及服务端真实路由 1-to-1 精确对应', () => {
  const actualExact = ADMIN_CONTENT_OPERATIONS.map((o) => `${o.http.method} ${o.http.path}`).sort();
  const expectedExact = EXPECTED_ROUTES.map(([m, p]) => `${m} ${p}`).sort();
  assert.deepEqual(actualExact, expectedExact, '17 条路由 method+path 必须与基线一一对应');

  // 若分片清单文件存在，再交叉核对一次
  const sliceFile = '/tmp/huabu-mcp-slices.json';
  if (fs.existsSync(sliceFile)) {
    const parsed = JSON.parse(fs.readFileSync(sliceFile, 'utf8'));
    const sliceRoutes = parsed.slices['admin-content'].routes;
    assert.equal(sliceRoutes.length, 17);
    const sliceExact = sliceRoutes.map((r) => `${r.method} ${r.path}`).sort();
    assert.deepEqual(actualExact, sliceExact, '必须与 /tmp/huabu-mcp-slices.json 的 admin-content 完全一致');
  }

  // 校验 coverage.mjs 能识别全部 17 条且每条都落在服务端已挂载路由表中
  const server = readServerRoutes(REPO_ROOT);
  const mountedKeys = new Set(server.routes.filter((r) => r.mounted).map((r) => routeKey(r.method, r.path)));
  const opKeys = new Set();
  for (const op of ADMIN_CONTENT_OPERATIONS) {
    const extracted = operationRoutes(op);
    assert.equal(extracted.length, 1, `${op.name} 应恰好声明 1 条路由`);
    const key = routeKey(extracted[0].method, extracted[0].path);
    assert.ok(mountedKeys.has(key), `服务端未挂载路由：${key}`);
    opKeys.add(key);
  }
  assert.equal(opKeys.size, 17, '17 条路由归一化后不得重复');
});

test('5 条只读 GET 路由：请求路径、Authorization 头与查询参数传递正确', async () => {
  await withMockServer(
    (req) => ({ body: { items: [], total: 0, echo_url: req.url } }),
    async ({ ctx, calls }) => {
      const r1 = await executeOperation(opByName('admin.announcements.list'), {}, ctx);
      assert.equal(r1.exitCode, EXIT.OK);
      assert.equal(calls[0].method, 'GET');
      assert.equal(calls[0].url, '/api/admin/announcements');
      assert.equal(calls[0].headers.authorization, 'Bearer admin-content-token');

      const r2 = await executeOperation(
        opByName('admin.cases.list'),
        { status: 'pending', cursor: 'cur-123', page: 2, size: 50 },
        ctx
      );
      assert.equal(r2.exitCode, EXIT.OK);
      assert.equal(calls[1].url, '/api/admin/case-submissions?status=pending&cursor=cur-123&page=2&size=50');

      // 未传可选查询参数时不拼多余 query
      await executeOperation(opByName('admin.cases.list'), { status: 'approved' }, ctx);
      assert.equal(calls[2].url, '/api/admin/case-submissions?status=approved');

      await executeOperation(opByName('admin.feedback.list'), {}, ctx);
      assert.equal(calls[3].url, '/api/admin/feedback');

      await executeOperation(opByName('admin.messages.list'), {}, ctx);
      assert.equal(calls[4].url, '/api/admin/messages');

      await executeOperation(opByName('admin.reports.list'), {}, ctx);
      assert.equal(calls[5].url, '/api/admin/reports');
    }
  );
});

test('POST / PUT 写操作：JSON 请求体字段映射、路径编码与错误码分类准确', async () => {
  await withMockServer(
    (req) => {
      if (req.url === '/api/admin/case-submissions/sub-done/approve') {
        return { status: 409, body: { code: 'already_reviewed', message: '这条发布已经审过了' } };
      }
      if (req.url === '/api/admin/case-submissions/sub-bad/reject') {
        return { status: 422, body: { code: 'invalid_reason', message: '驳回理由必填' } };
      }
      return { status: 200, body: { ok: true, method: req.method, url: req.url, body: req.body } };
    },
    async ({ ctx, calls }) => {
      // 1. 发布公告
      await executeOperation(
        opByName('admin.announcements.create'),
        { title: '维护通知', content: '今晚 23:00 升级维护' },
        ctx
      );
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].url, '/api/admin/announcements');
      assert.deepEqual(calls[0].body, { title: '维护通知', content: '今晚 23:00 升级维护' });

      // 2. 通过案例（带特殊字符测试路径 URL 编码）
      await executeOperation(opByName('admin.cases.approve'), { submission_id: 'sub/1 2' }, ctx);
      assert.equal(calls[1].method, 'POST');
      assert.equal(calls[1].url, '/api/admin/case-submissions/sub%2F1%202/approve');
      assert.equal(calls[1].body, null);

      // 3. 驳回案例
      await executeOperation(
        opByName('admin.cases.reject'),
        { submission_id: 'sub-2', reason: '封面图不清晰，请重新上传' },
        ctx
      );
      assert.equal(calls[2].method, 'POST');
      assert.equal(calls[2].url, '/api/admin/case-submissions/sub-2/reject');
      assert.deepEqual(calls[2].body, { reason: '封面图不清晰，请重新上传' });

      // 4. 更新反馈状态
      await executeOperation(
        opByName('admin.feedback.update'),
        { feedback_id: 'fb-001', status: 'resolved' },
        ctx
      );
      assert.equal(calls[3].method, 'PUT');
      assert.equal(calls[3].url, '/api/admin/feedback/fb-001');
      assert.deepEqual(calls[3].body, { status: 'resolved' });

      // 5. 新建论坛版块（含 sort-order -> sort_order 与 0 值保留）
      await executeOperation(
        opByName('admin.forum.create-category'),
        { name: '作品交流', description: '分享短剧与漫剧工作流', 'sort-order': 0 },
        ctx
      );
      assert.equal(calls[4].method, 'POST');
      assert.equal(calls[4].url, '/api/admin/forum/categories');
      assert.deepEqual(calls[4].body, {
        name: '作品交流',
        description: '分享短剧与漫剧工作流',
        sort_order: 0,
      });

      // 5b. 新建论坛版块仅传必填 name 时不发多余字段
      await executeOperation(opByName('admin.forum.create-category'), { name: '公告区' }, ctx);
      assert.deepEqual(calls[5].body, { name: '公告区' });

      // 6. 定向发送站内私信（recipient-account -> recipient_account）
      await executeOperation(
        opByName('admin.messages.send'),
        { 'recipient-account': 'creator_a', title: '案例已收录', content: '恭喜你的作品入选精选' },
        ctx
      );
      assert.equal(calls[6].method, 'POST');
      assert.equal(calls[6].url, '/api/admin/messages');
      assert.deepEqual(calls[6].body, {
        recipient_account: 'creator_a',
        title: '案例已收录',
        content: '恭喜你的作品入选精选',
      });

      // 7. 标记举报已处理
      await executeOperation(opByName('admin.reports.resolve'), { report_id: 'rep/99' }, ctx);
      assert.equal(calls[7].method, 'POST');
      assert.equal(calls[7].url, '/api/admin/reports/rep%2F99/resolve');
      assert.equal(calls[7].body, null);

      // 8. 409 冲突与 422 业务校验失败映射到正确退出码
      await assert.rejects(
        () => executeOperation(opByName('admin.cases.approve'), { submission_id: 'sub-done' }, ctx),
        (err) => err.exitCode === EXIT.CONFLICT && err.code === 'already_reviewed'
      );
      await assert.rejects(
        () => executeOperation(opByName('admin.cases.reject'), { submission_id: 'sub-bad', reason: '' }, ctx),
        (err) => err.exitCode === EXIT.ASSERT && err.code === 'invalid_reason'
      );
    }
  );
});

test('5 条 DELETE 治理操作：方法与路径参数编码正确', async () => {
  await withMockServer(
    (req) => ({ body: { ok: true, deleted_url: req.url } }),
    async ({ ctx, calls }) => {
      await executeOperation(opByName('admin.announcements.delete'), { announcement_id: 'ann/1' }, ctx);
      await executeOperation(opByName('admin.forum.delete-category'), { category_id: 'cat 2' }, ctx);
      await executeOperation(opByName('admin.forum.delete-post'), { post_id: 'post/3' }, ctx);
      await executeOperation(opByName('admin.forum.delete-topic'), { topic_id: 'topic#4' }, ctx);
      await executeOperation(opByName('admin.messages.delete'), { message_id: 'msg?5' }, ctx);

      assert.deepEqual(
        calls.map((c) => `${c.method} ${c.url}`),
        [
          'DELETE /api/admin/announcements/ann%2F1',
          'DELETE /api/admin/forum/categories/cat%202',
          'DELETE /api/admin/forum/posts/post%2F3',
          'DELETE /api/admin/forum/topics/topic%234',
          'DELETE /api/admin/messages/msg%3F5',
        ]
      );
    }
  );
});

test('CLI 危险闸门：全部 12 条 danger 操作省略 --yes 时零请求拒绝，带 --yes 正常发请求', async () => {
  const cliSamples = [
    ['admin', 'announcements', 'create', '--title', 't', '--content', 'c'],
    ['admin', 'announcements', 'delete', 'ann-1'],
    ['admin', 'cases', 'approve', 'sub-1'],
    ['admin', 'cases', 'reject', 'sub-1', '--reason', '不符合规范'],
    ['admin', 'feedback', 'update', 'fb-1', '--status', 'resolved'],
    ['admin', 'forum', 'create-category', '--name', '闲聊', '--sort-order', '5'],
    ['admin', 'forum', 'delete-category', 'cat-1'],
    ['admin', 'forum', 'delete-post', 'post-1'],
    ['admin', 'forum', 'delete-topic', 'topic-1'],
    ['admin', 'messages', 'send', '--recipient-account', 'alice', '--title', 'hi', '--content', 'body'],
    ['admin', 'messages', 'delete', 'msg-1'],
    ['admin', 'reports', 'resolve', 'rep-1'],
  ];
  assert.equal(cliSamples.length, ADMIN_CONTENT_OPERATIONS.filter((o) => o.danger).length);

  await withMockServer(
    (req) => ({ body: { ok: true, method: req.method, url: req.url, body: req.body } }),
    async ({ baseUrl, calls }) => {
      // 未带 --yes：逐条返回 EXIT.USAGE 且服务端零请求
      for (const argv of cliSamples) {
        let stderr = '';
        const code = await cliMain([...argv, '--base-url', baseUrl, '--token', 'tk'], {
          out: () => {},
          err: (s) => {
            stderr += s;
          },
          env: {},
          fetchImpl: fetch,
        });
        assert.equal(code, EXIT.USAGE, `${argv.join(' ')} 缺少 --yes 必须返回退出码 2`);
        assert.match(stderr, /danger/, `${argv.join(' ')} stderr 必须提示 danger 拦截`);
      }
      assert.equal(calls.length, 0, '任何 danger 操作在无 --yes 时都不允许发出 HTTP 请求');

      // 带 --yes：代表性命令真正发出请求并序列化 JSON 体
      let stdout = '';
      const okCode = await cliMain(
        [
          'admin',
          'messages',
          'send',
          '--recipient-account',
          'bob',
          '--title',
          '审核提醒',
          '--content',
          '请补充封面',
          '--yes',
          '--base-url',
          baseUrl,
          '--token',
          'tk',
        ],
        {
          out: (s) => {
            stdout += s;
          },
          err: () => {},
          env: {},
          fetchImpl: fetch,
        }
      );
      assert.equal(okCode, EXIT.OK);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].url, '/api/admin/messages');
      assert.deepEqual(calls[0].body, {
        recipient_account: 'bob',
        title: '审核提醒',
        content: '请补充封面',
      });
      assert.equal(JSON.parse(stdout).ok, true);
    }
  );
});

test('MCP 集成：Schema 合规、危险操作缺 yes:true 零请求拦截、snake_case 入参正确映射', async () => {
  // 检查 schemaFor 输出（kebab 选项自动转为 snake_case 属性，danger 附带 yes）
  const msgSendSchema = schemaFor(opByName('admin.messages.send'));
  assert.deepEqual(msgSendSchema.required, ['recipient_account', 'title', 'content']);
  assert.equal(msgSendSchema.properties.yes.type, 'boolean');

  const forumCatSchema = schemaFor(opByName('admin.forum.create-category'));
  assert.deepEqual(forumCatSchema.required, ['name']);
  assert.equal(forumCatSchema.properties.sort_order.type, 'integer');
  assert.equal(forumCatSchema.properties.yes.type, 'boolean');

  const casesListSchema = schemaFor(opByName('admin.cases.list'));
  assert.equal(casesListSchema.properties.yes, undefined, '只读工具不该带 yes 确认位');
  assert.equal(casesListSchema.properties.page.type, 'integer');
  assert.equal(casesListSchema.properties.size.type, 'integer');

  await withMockServer(
    (req) => ({ body: { ok: true, method: req.method, url: req.url, body: req.body } }),
    async ({ ctx, calls }) => {
      // 缺少 yes:true → 零请求拒绝
      const blocked = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'huabu_admin_forum_delete_topic',
            arguments: { topic_id: 'topic-99' },
          },
        },
        ctx
      );
      assert.equal(blocked.result.isError, true);
      assert.equal(blocked.result.structuredContent.code, 'danger_requires_confirmation');
      assert.equal(calls.length, 0);

      // 带 yes:true + snake_case 参数（sort_order）→ 成功发出 POST 并发送 snake_case JSON 体
      const created = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'huabu_admin_forum_create_category',
            arguments: { name: '新手求助', description: '提问与答疑', sort_order: 3, yes: true },
          },
        },
        ctx
      );
      assert.equal(created.result.isError, false);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].url, '/api/admin/forum/categories');
      assert.deepEqual(calls[0].body, {
        name: '新手求助',
        description: '提问与答疑',
        sort_order: 3,
      });
    }
  );
});
