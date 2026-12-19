/**
 * MCP 测试：另一个入口（`huabu-plugin mcp`）—— 行分隔 JSON-RPC 2.0。
 *
 * 三件事：
 *   1. 协议往返（initialize / notifications/initialized / tools/list / tools/call / ping / 坏 JSON）；
 *   2. 工具面就是白名单那 14 个 `huabu_*`，后台工具**调不到**（-32602）；
 *   3. 扣费闸门在 MCP 层同样生效：`huabu_run_start` 没 `yes:true` 时拒绝，且不发 generate。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PLUGIN_MCP_INSTRUCTIONS, handlePluginMessage, servePluginMcp } from '../src/mcp.mjs';
import { CREATOR_OPERATIONS, PLUGIN_VERSION } from '../src/operations.mjs';
import { pluginEnv } from '../src/credentials.mjs';

const KEY = 'hb_mcp_testkey_0123456789';
const CANVAS = {
  version: 3,
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: [{ id: 'node-9', kind: 'image', params: { model_id: 'mdl-9', prompt: '屋顶上的猫' } }],
  edges: [],
  groups: [],
};

async function stubServer(t, routes) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      const route = routes[`${req.method} ${req.url.split('?')[0]}`] ?? routes.default ?? [404, {}];
      const [status, payload] = route;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { calls, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

/** 与 src/index.mjs 的 buildMcpContext 同形，只是 baseUrl 指向桩服务、Key 直接给。 */
function makeCtx(baseUrl) {
  return {
    baseUrl,
    token: KEY,
    keySource: 'flag',
    timeoutMs: 5000,
    env: pluginEnv({}),
    out: () => {},
    err: () => {},
    readStdin: async () => '',
  };
}

function tempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-plugin-mcp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { HUABU_PLUGIN_KEY_FILE: path.join(dir, 'plugin-key.json') };
}

test('initialize：serverInfo 是插件自己的名字/版本，instructions 是创作者口径', async (t) => {
  const stub = await stubServer(t, {});
  const res = await handlePluginMessage(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } },
    },
    makeCtx(stub.baseUrl)
  );
  assert.equal(res.result.serverInfo.name, 'huabu-plugin');
  assert.equal(res.result.serverInfo.version, PLUGIN_VERSION);
  assert.equal(res.result.instructions, PLUGIN_MCP_INSTRUCTIONS);
  assert.match(res.result.instructions, /dry_run/);
  assert.deepEqual(res.result.capabilities.tools, { listChanged: false });
  assert.equal(stub.calls.length, 0, 'initialize 不该发请求');
});

test('tools/list：全部 144 个 huabu_* 工具，且每个都有 inputSchema，零后台工具', async (t) => {
  const stub = await stubServer(t, {});
  const res = await handlePluginMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, makeCtx(stub.baseUrl));
  const tools = res.result.tools;
  assert.equal(tools.length, CREATOR_OPERATIONS.length);
  assert.equal(tools.length, 144);
  for (const tool of tools) {
    assert.match(tool.name, /^huabu_/, `${tool.name} 必须沿用 huabu_ 前缀`);
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} 缺 inputSchema`);
    assert.ok(tool.description.includes('——'), `${tool.name} 缺描述`);
  }
  assert.deepEqual(
    tools.map((tool) => tool.name),
    CREATOR_OPERATIONS.map((op) => op.mcp)
  );
  // 后台工具不在清单里
  assert.ok(!tools.some((tool) => tool.name.includes('admin')));
});

test('后台工具调不到：huabu_admin_users_list → -32602，且不发请求', async (t) => {
  const stub = await stubServer(t, {});
  const res = await handlePluginMessage(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'huabu_admin_users_list', arguments: {} } },
    makeCtx(stub.baseUrl)
  );
  assert.equal(res.error.code, -32602);
  assert.match(res.error.message, /未知工具/);
  assert.equal(stub.calls.length, 0);
});

test('tools/call 正常路径：huabu_canvas_get 打 GET /api/canvases/{id}', async (t) => {
  const stub = await stubServer(t, { 'GET /api/canvases/cv-7': [200, CANVAS] });
  const res = await handlePluginMessage(
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'huabu_canvas_get', arguments: { canvas_id: 'cv-7' } } },
    makeCtx(stub.baseUrl)
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.version, 3);
  assert.deepEqual(res.result._meta, { exitCode: 0 });
  assert.equal(stub.calls.at(-1).headers.authorization, `Bearer ${KEY}`);
});

test('扣费闸门：huabu_run_start 没 yes → 拒绝，一个 generate 都没发', async (t) => {
  const stub = await stubServer(t, { default: [500, { code: 'should_not_be_called' }] });
  const res = await handlePluginMessage(
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'huabu_run_start', arguments: { canvas_id: 'cv-7', nodes: ['node-9'] } },
    },
    makeCtx(stub.baseUrl)
  );
  assert.equal(res.result.isError, true);
  assert.equal(res.result.structuredContent.code, 'danger_requires_confirmation');
  assert.equal(stub.calls.length, 0);
});

test('huabu_run_start + dry_run → 只读画布，返回计划', async (t) => {
  const stub = await stubServer(t, {
    'GET /api/canvases/cv-7': [200, CANVAS],
    default: [500, { code: 'should_not_be_called' }],
  });
  const res = await handlePluginMessage(
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'huabu_run_start', arguments: { canvas_id: 'cv-7', nodes: ['node-9'], dry_run: true } },
    },
    makeCtx(stub.baseUrl)
  );
  assert.equal(res.result.isError, false);
  assert.equal(res.result.structuredContent.dry_run, true);
  assert.deepEqual(
    stub.calls.map((c) => `${c.method} ${c.url.split('?')[0]}`),
    ['GET /api/canvases/cv-7']
  );
});

test('ping / notifications / 坏 JSON / 未知方法：协议行为正确', async (t) => {
  const stub = await stubServer(t, {});
  const ctx = makeCtx(stub.baseUrl);

  const ping = await handlePluginMessage({ jsonrpc: '2.0', id: 7, method: 'ping' }, ctx);
  assert.deepEqual(ping.result, {});

  const note = await handlePluginMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, ctx);
  assert.equal(note, null, '通知不该有回包');

  const unknown = await handlePluginMessage({ jsonrpc: '2.0', id: 8, method: 'nope/nope' }, ctx);
  assert.equal(unknown.error.code, -32601);

  const bad = await handlePluginMessage({ jsonrpc: '1.0', id: 9, method: 'ping' }, ctx);
  assert.equal(bad.error.code, -32600);
});

test('servePluginMcp：真实 stdin 流跑完一整轮（initialize → tools/list → tools/call）', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, { 'GET /api/canvases/cv-7': [200, CANVAS] });
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'huabu_canvas_get', arguments: { canvas_id: 'cv-7' } } },
    { jsonrpc: '2.0', id: 9, method: 'no/such/method' },
  ]
    .map((m) => JSON.stringify(m))
    .join('\n')
    .concat('\n');
  const written = [];
  const stdout = { write: (chunk) => written.push(chunk) };
  // 故意把消息切在两个 chunk 之间，验证行缓冲
  const parts = [lines.slice(0, 40), lines.slice(40)];
  const stdin = Readable.from(parts, { objectMode: false });

  await servePluginMcp({ stdin, stdout, ctx: makeCtx(stub.baseUrl) });
  const replies = written.map((line) => JSON.parse(line));
  assert.equal(replies.length, 4, `应有 4 条回包（initialize/list/call + 未知方法），实际 ${replies.length}`);
  assert.equal(replies[0].result.serverInfo.name, 'huabu-plugin');
  assert.equal(replies[1].result.tools.length, CREATOR_OPERATIONS.length);
  assert.equal(replies[2].result.structuredContent.version, 3);
  // 未知方法 → -32601（协议错误不能被吞掉）
  const unknown = replies.find((r) => r.error?.code === -32601);
  assert.ok(unknown, '未知方法必须回 -32601');

  // 全程只用一把 Key，且没读 ~/.huabu/plugin-key.json
  assert.ok(!fs.existsSync(env.HUABU_PLUGIN_KEY_FILE));
  assert.ok(stub.calls.every((c) => c.headers.authorization === `Bearer ${KEY}`));
});
