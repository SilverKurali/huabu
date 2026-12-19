import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

import { OPERATIONS, selectOperations } from '../operations.mjs';
import { handleMessage, mcpTools, schemaFor, denormalizeArgs, buildMcpContext, resolveMcpScope } from '../mcp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP = path.join(HERE, '..', 'mcp.mjs');

async function withServer(handler, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
    const reply = handler(req, raw ? JSON.parse(raw) : null) || {};
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const ctx = { baseUrl: `http://127.0.0.1:${port}`, token: 'tk', fetch, env: {}, err: () => {} };
  try {
    return await fn({ ctx, calls });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const call = (name, args, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

test('CLI 与 MCP 共用一张表：工具名一一对应、无重复、无孤儿', () => {
  const tools = mcpTools();
  assert.ok(tools.length > 20);
  const names = tools.map((t) => t.tool.name);
  assert.equal(new Set(names).size, names.length, '工具名不许重复');
  for (const { op, tool } of tools) {
    assert.equal(tool.name, op.mcp);
    // 每个 MCP 工具都能在能力表里按 cli 找到同一条
    const same = OPERATIONS.find((o) => o.cli === op.cli);
    assert.equal(same, op, `${op.cli} 在表里出现了两份定义`);
    assert.ok(tool.description.includes(op.cli), '描述里要能看出对应的 CLI 命令');
    assert.ok(['read', 'write', 'charge'].includes(op.scope));
  }
  // CLI 独有能力（coverage）不该出现在 MCP 里
  assert.equal(names.some((n) => n.includes('coverage')), false);
});

test('schema：draft-07 子集、required 跟着能力表、danger 工具带 yes 开关', () => {
  const canvasGet = OPERATIONS.find((o) => o.mcp === 'huabu_canvas_get');
  const schema = schemaFor(canvasGet);
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['canvas_id']);
  assert.equal(schema.properties.canvas_id.type, 'string');

  const toggle = mcpTools().find((t) => t.tool.name === 'huabu_admin_models_toggle');
  assert.equal(toggle.tool.inputSchema.properties.yes.type, 'boolean');
  assert.match(toggle.tool.description, /危险操作/);
  assert.match(toggle.tool.description, /yes:true/);

  const freeQuota = mcpTools().find((t) => t.tool.name === 'huabu_admin_free_quota_set');
  assert.equal(freeQuota.tool.inputSchema.properties.daily_grant.type, 'integer');

  const verifyHttp = mcpTools().find((t) => t.tool.name === 'huabu_verify_http');
  assert.equal(verifyHttp.tool.inputSchema.properties.expect_json.type, 'array');
});

test('initialize：回显客户端协议版本，声明 tools 能力与 serverInfo', async () => {
  const res = await handleMessage(
    { jsonrpc: '2.0', id: 7, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    buildMcpContext()
  );
  assert.equal(res.result.protocolVersion, '2025-06-18');
  assert.deepEqual(res.result.capabilities, { tools: { listChanged: false } });
  assert.equal(res.result.serverInfo.name, 'huabu');
});

test('通知（无 id）不产生响应；非法方法给 -32601；非法 JSON-RPC 给 -32600', async () => {
  assert.equal(await handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, buildMcpContext()), null);
  const unknown = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }, buildMcpContext());
  assert.equal(unknown.error.code, -32601);
  const bad = await handleMessage({ id: 2, method: 'x' }, buildMcpContext());
  assert.equal(bad.error.code, -32600);
});

test('tools/call：危险操作没有 yes:true 时直接拒绝，服务端零请求', async () => {
  await withServer(
    () => ({ body: [] }),
    async ({ ctx, calls }) => {
      const res = await handleMessage(call('huabu_admin_models_toggle', { model: 'uid-a', flip: true }), ctx);
      assert.equal(res.result.isError, true);
      assert.equal(res.result.structuredContent.code, 'danger_requires_confirmation');
      assert.equal(calls.length, 0);
    }
  );
});

test('tools/call：yes:true 才真正执行，返回结构化结果与退出码元信息', async () => {
  await withServer(
    (req) => {
      if (req.url === '/api/admin/models') return { body: [{ uid: 'uid-a', id: 'm', provider: 'p', kind: 'image', enabled: true }] };
      if (req.url === '/api/admin/models/uid-a') return { body: { uid: 'uid-a', id: 'm', provider: 'p', kind: 'image', enabled: false } };
      return { status: 404, body: {} };
    },
    async ({ ctx, calls }) => {
      const res = await handleMessage(call('huabu_admin_models_toggle', { model: 'uid-a', flip: true, yes: true }), ctx);
      assert.equal(res.result.isError, false);
      assert.equal(res.result.structuredContent.enabled_after, false);
      assert.equal(res.result._meta.exitCode, 0);
      assert.equal(calls.filter((c) => c.method === 'PUT').length, 1);
    }
  );
});

test('tools/call：snake_case 入参映射到能力表参数（verify http 的 expect_json 折成 expect-json）', async () => {
  await withServer(
    () => ({ body: { models: [1, 2] } }),
    async ({ ctx }) => {
      const res = await handleMessage(
        call('huabu_verify_http', { method: 'GET', path: '/api/models', expect_status: 200, expect_json: ['models.#>1'] }),
        ctx
      );
      assert.equal(res.result.structuredContent.ok, true);
      assert.deepEqual(res.result.structuredContent.checks.map((c) => c.expr), ['status==200', 'models.#>1']);
    }
  );
});

test('tools/call：业务失败（断言不成立）返回 isError + 真实退出码 1', async () => {
  await withServer(
    () => ({ body: { models: [] } }),
    async ({ ctx }) => {
      const res = await handleMessage(call('huabu_verify_http', { method: 'GET', path: '/api/models', expect_json: ['models.#>0'] }), ctx);
      assert.equal(res.result.isError, true);
      assert.equal(res.result._meta.exitCode, 1);
      assert.equal(res.result.structuredContent.ok, false);
    }
  );
});

test('tools/call：未知工具 / 缺必填参数都给明确错误，不崩', async () => {
  const unknown = await handleMessage(call('huabu_nope', {}), buildMcpContext());
  assert.equal(unknown.error.code, -32602);
  const missing = await handleMessage(call('huabu_canvas_get', {}), buildMcpContext());
  assert.equal(missing.result.isError, true);
  assert.equal(missing.result.structuredContent.code, 'usage_error');
});

test('denormalizeArgs：按能力表真实名字归一（选项 snake→kebab，位置参数保持 snake），yes 保留', () => {
  const verifyHttp = OPERATIONS.find((o) => o.mcp === 'huabu_verify_http');
  assert.deepEqual(denormalizeArgs({ method: 'GET', path: '/api/x', expect_json: ['a'], yes: true }, verifyHttp), {
    method: 'GET',
    path: '/api/x',
    'expect-json': ['a'],
    yes: true,
  });
  const canvasGet = OPERATIONS.find((o) => o.mcp === 'huabu_canvas_get');
  assert.deepEqual(denormalizeArgs({ canvas_id: 'c1' }, canvasGet), { canvas_id: 'c1' });
  const quotaSet = OPERATIONS.find((o) => o.mcp === 'huabu_admin_free_quota_set');
  assert.deepEqual(denormalizeArgs({ daily_grant: 40 }, quotaSet), { 'daily-grant': 40 });
});

test('子进程真跑 mcp.mjs：行分隔 JSON-RPC 全链路（initialize → tools/list → tools/call）', async () => {
  await withServer(
    () => ({ body: { canvas_id: 'c1', version: 2, viewport: {}, nodes: [], edges: [], groups: [] } }),
    async ({ ctx, calls }) => {
      const input = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        JSON.stringify(call('huabu_canvas_get', { canvas_id: 'c1' }, 3)),
        '',
      ].join('\n');
      const output = await new Promise((resolve, reject) => {
        const child = execFile(
          process.execPath,
          [MCP],
          { env: { ...process.env, HUABU_BASE_URL: ctx.baseUrl, HUABU_TOKEN: 'tk', HUABU_TOKEN_FILE: '/nonexistent/t.json' } },
          (err, stdout) => (err ? reject(err) : resolve(stdout))
        );
        child.stdin.end(input);
      });
      const messages = output
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(messages.length, 3, '通知不该有响应');
      assert.equal(messages[0].id, 1);
      assert.equal(messages[1].id, 2);
      assert.ok(messages[1].result.tools.length > 20);
      assert.equal(messages[2].result.structuredContent.version, 2);
      assert.equal(calls[0].url, '/api/canvases/c1');
      assert.equal(calls[0].method, 'GET');
    }
  );
});

test('纯管理员作用域（scope=admin / --scope admin / HUABU_MCP_SCOPE=admin）：仅暴露 admin+auth+verify+doctor', async () => {
  assert.equal(resolveMcpScope({ argv: ['--scope', 'admin'], env: {} }), 'admin');
  assert.equal(resolveMcpScope({ argv: ['--scope=admin'], env: {} }), 'admin');
  assert.equal(resolveMcpScope({ argv: [], env: { HUABU_MCP_SCOPE: 'admin' } }), 'admin');
  assert.equal(resolveMcpScope({ argv: [], env: {} }), 'all');

  const ctx = buildMcpContext({ env: { HUABU_MCP_SCOPE: 'admin' } });
  const init = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, ctx);
  assert.equal(init.result.serverInfo.name, 'huabu-admin');

  const listed = await handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, ctx);
  const tools = listed.result.tools;
  const adminCliOps = selectOperations('admin');
  const adminMcpOps = adminCliOps.filter((o) => Boolean(o.mcp));
  assert.equal(adminCliOps.length, 91, `纯管理员 CLI 应为 91 条，实际 ${adminCliOps.length}`);
  assert.equal(tools.length, 90, `纯管理员 MCP 应为 90 个工具，实际 ${tools.length}`);
  assert.equal(tools.length, adminMcpOps.length);
  assert.ok(tools.some((t) => t.name === 'huabu_admin_users_list'));
  assert.ok(tools.some((t) => t.name === 'huabu_auth_login'));
  assert.ok(tools.some((t) => t.name === 'huabu_doctor'));
  assert.ok(!tools.some((t) => t.name === 'huabu_auth_register'), '纯管理员作用域不应暴露自助注册工具');
  assert.ok(!tools.some((t) => t.name === 'huabu_auth_captcha'), '纯管理员作用域不应暴露人机验证码工具');
  assert.ok(!tools.some((t) => t.name === 'huabu_auth_send_email_code'), '纯管理员作用域不应暴露邮箱验证码工具');
  assert.ok(!tools.some((t) => t.name === 'huabu_canvas_get'), '纯管理员作用域不应暴露用户画布工具');
  assert.ok(!tools.some((t) => t.name === 'huabu_forum_topics'), '纯管理员作用域不应暴露用户社区工具');

  const rejected = await handleMessage(call('huabu_canvas_get', { canvas_id: 'c1' }, 3), ctx);
  assert.equal(rejected.error.code, -32602);
});
