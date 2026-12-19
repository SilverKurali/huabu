/**
 * CLI 测试：两个入口之一（`huabu-plugin <命令>`）。
 *
 * 全部打本地桩服务（127.0.0.1 随机端口），不碰真实服务端、不触发真实生成：
 * 断言的是「发出去的请求」（method / path / Authorization 头 / body）与「退出码」。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli.mjs';
import { CREATOR_OPERATIONS } from '../src/operations.mjs';

const KEY = 'hb_cli_testkey_0123456789';

/** 起一个桩服务：记录所有请求，按 `routes` 表回包。 */
async function stubServer(t, routes) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      calls.push(entry);
      const route = routes[`${req.method} ${req.url.split('?')[0]}`] ?? routes.default;
      const [status, payload] = typeof route === 'function' ? route(entry) : (route ?? [404, { code: 'not_found' }]);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { calls, baseUrl: `http://127.0.0.1:${port}` };
}

/** 跑一次 CLI，收集 stdout / stderr / 退出码。 */
async function run(argv, { env = {}, fetchImpl } = {}) {
  const out = [];
  const err = [];
  const exitCode = await runCli(argv, {
    env: { ...env },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    fetchImpl,
  });
  const stdout = out.join('');
  let json = null;
  try {
    json = stdout ? JSON.parse(stdout.trim()) : null;
  } catch {
    json = null;
  }
  return { exitCode, stdout, stderr: err.join(''), json };
}

function tempEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-plugin-cli-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, HUABU_PLUGIN_KEY_FILE: path.join(dir, 'plugin-key.json') };
}

const CANVAS = {
  version: 7,
  viewport: { x: 0, y: 0, zoom: 1 },
  nodes: [
    {
      id: 'node-1',
      kind: 'image',
      params: { model_id: 'mdl-image-1', prompt: '一只猫在屋顶' },
    },
  ],
  edges: [],
  groups: [],
};

test('--help 打印用法与全部能力，支持 help <域> 过滤且不提后台/盘点', async (t) => {
  const env = tempEnv(t);
  const res = await run(['--help'], { env });
  assert.equal(res.exitCode, 0);
  assert.match(res.stderr, /Key 优先级：--key {2}> {2}环境变量 HUABU_KEY {2}> {2}~\/\.huabu\/plugin-key\.json/);
  assert.match(res.stderr, /huabu-plugin mcp/);
  for (const cli of ['auth whoami', 'auth login', 'canvas list', 'canvas get', 'project create', 'canvas create', 'node add', 'node set-prompt', 'node connect', 'node delete', 'run start', 'run status', 'run wait', 'library list', 'upload image', 'app config', 'doctor']) {
    assert.ok(res.stderr.includes(cli), `--help 里缺 ${cli}`);
  }
  assert.ok(!/admin/i.test(res.stderr), '--help 不许出现后台字样');
  assert.ok(!/coverage/i.test(res.stderr), '--help 不许出现 coverage');

  const filtered = await run(['help', 'upload'], { env });
  assert.equal(filtered.exitCode, 0);
  assert.ok(filtered.stderr.includes('upload image'));
  assert.ok(!filtered.stderr.includes('forum topics'));
});

test('version 输出 JSON：144 条能力、144 个工具名', async (t) => {
  const env = tempEnv(t);
  const res = await run(['version'], { env });
  assert.equal(res.exitCode, 0);
  assert.equal(res.json.name, 'huabu-plugin');
  assert.equal(res.json.operations, CREATOR_OPERATIONS.length);
  assert.equal(res.json.tools, CREATOR_OPERATIONS.length);
  assert.equal(res.json.operations, 144);
});

test('不给命令 → 用法错误（退出码 2），stderr 有用法', async (t) => {
  const env = tempEnv(t);
  const res = await run([], { env });
  assert.equal(res.exitCode, 2);
  assert.match(res.stderr, /用法：huabu-plugin/);
});

test('后台命令：本插件不提供，退出码 2，且不列出后台子命令名', async (t) => {
  const env = tempEnv(t);
  const res = await run(['admin', 'users', 'list'], { env });
  assert.equal(res.exitCode, 2);
  assert.match(res.stderr, /本插件不提供命令：admin users list/);
  assert.match(res.stderr, /创作者版不含后台管理能力/);
  assert.ok(!res.stderr.includes('admin users adjust-credits'), '不许泄漏后台子命令清单');
});

test('coverage / verify：同样不提供，提示是「研发验收工具」', async (t) => {
  const env = tempEnv(t);
  for (const argv of [['coverage'], ['verify', 'http']]) {
    const res = await run(argv, { env });
    assert.equal(res.exitCode, 2, `${argv.join(' ')} 应退出 2`);
    assert.match(res.stderr, /创作者版不含研发验收工具/);
  }
});

test('key set / show / path / clear：只写本机 600 文件，联网只为记账号名', async (t) => {
  const env = tempEnv(t);
  const seen = [];
  // 2026-11-30 起 `key set` 会问一次 `GET /api/me` 记下"这把 key 是谁的"，
  // 所以这里允许**且只允许**这一次请求；其余 key 子命令仍然一个请求都不发。
  const fetchImpl = async (url, init) => {
    seen.push({ url: String(url), auth: init?.headers?.authorization });
    return new Response(JSON.stringify({ account: 'alice' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const set = await run(['key', 'set', KEY], { env, fetchImpl });
  assert.equal(set.exitCode, 0);
  assert.equal(set.json.mode, '600');
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /\/api\/me$/);
  assert.equal(seen[0].auth, `Bearer ${KEY}`);
  assert.equal(fs.statSync(env.HUABU_PLUGIN_KEY_FILE).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(env.HUABU_PLUGIN_KEY_FILE, 'utf8')).key, KEY);

  const show = await run(['key', 'show'], { env, fetchImpl });
  assert.equal(show.exitCode, 0);
  assert.equal(show.json.present, true);
  assert.equal(show.json.source, 'file');
  assert.ok(!show.json.key.includes(KEY.slice(8, -4)), 'key show 必须打码');

  const p = await run(['key', 'path'], { env, fetchImpl });
  assert.equal(p.json.key_file, env.HUABU_PLUGIN_KEY_FILE);

  const clear = await run(['key', 'clear'], { env, fetchImpl });
  assert.equal(clear.exitCode, 0);
  assert.equal(clear.json.removed, true);
  assert.equal(fs.existsSync(env.HUABU_PLUGIN_KEY_FILE), false);
  assert.equal(seen.length, 1, 'key show / path / clear 一个请求都不该发（只有 set 那一次）');
});

test('key set 粘错（JWT / 短串）→ 本地就挡住，退出码 2，不写文件', async (t) => {
  const env = tempEnv(t);
  const res = await run(['key', 'set', 'eyJhbGciOiJIUzI1NiJ9.payload.sig'], { env });
  assert.equal(res.exitCode, 2);
  assert.match(res.stderr, /不是创作者 Key/);
  assert.equal(fs.existsSync(env.HUABU_PLUGIN_KEY_FILE), false);
});

test('凭据三级优先级实测：--key > HUABU_KEY > 文件，落到 Authorization 头上', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, { 'GET /api/me': [200, { id: 'u1', account: 'creator', role: 'user', credits: 10 }] });
  fs.writeFileSync(
    env.HUABU_PLUGIN_KEY_FILE,
    `${JSON.stringify({ key: 'hb_from_file_0000000' })}\n`,
    { mode: 0o600 }
  );

  const shadowedEnv = { ...env, HUABU_KEY: 'hb_from_env_00000000' };

  // 1) 只给文件 → 文件里那把
  await run(['auth', 'whoami', '--base-url', stub.baseUrl], { env });
  assert.equal(stub.calls.at(-1).headers.authorization, 'Bearer hb_from_file_0000000');

  // 2) 文件 + 环境变量 → 环境变量赢
  await run(['auth', 'whoami', '--base-url', stub.baseUrl], { env: shadowedEnv });
  assert.equal(stub.calls.at(-1).headers.authorization, 'Bearer hb_from_env_00000000');

  // 3) 三者都给 → --key 赢
  await run(['auth', 'whoami', '--key', KEY, '--base-url', stub.baseUrl], { env: shadowedEnv });
  assert.equal(stub.calls.at(-1).headers.authorization, `Bearer ${KEY}`);

  // 4) HUABU_TOKEN（运维 JWT）永远不生效
  await run(['auth', 'whoami', '--base-url', stub.baseUrl], {
    env: { ...env, HUABU_TOKEN: 'jwt.should.be.ignored' },
  });
  assert.equal(stub.calls.at(-1).headers.authorization, 'Bearer hb_from_file_0000000');
});

test('canvas get：GET 到正确路径，返回服务端 JSON', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, { 'GET /api/canvases/cv-1': [200, CANVAS] });
  const res = await run(['canvas', 'get', 'cv-1', '--key', KEY, '--base-url', stub.baseUrl], { env });
  assert.equal(res.exitCode, 0);
  const call = stub.calls.at(-1);
  assert.equal(call.method, 'GET');
  assert.equal(call.url, '/api/canvases/cv-1');
  assert.equal(call.headers.authorization, `Bearer ${KEY}`);
  assert.equal(res.json.version, 7);
});

test('library list：GET /api/library?limit=… 返回紧凑素材列表', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, {
    'GET /api/library': [200, [{ id: 'a1', kind: 'image', name: 'cat.png' }]],
  });
  const res = await run(['library', 'list', '--limit', '5', '--key', KEY, '--base-url', stub.baseUrl], { env });
  assert.equal(res.exitCode, 0);
  const call = stub.calls.at(-1);
  assert.equal(call.method, 'GET');
  assert.equal(call.url, '/api/library?limit=5');
  assert.equal(res.json.count, 1);
  assert.equal(res.json.items[0].name, 'cat.png');
});

test('公开接口（auth: none）无需 Key 可直接调用；写操作 danger 缺 --yes 零请求拦截', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, {
    'GET /api/app-config': [200, { app_name: '画布' }],
    default: [500, { code: 'should_not_be_called' }],
  });
  // 无 Key 调公开配置 → 成功且不发 Authorization 头
  const pub = await run(['app', 'config', '--base-url', stub.baseUrl], { env });
  assert.equal(pub.exitCode, 0);
  assert.equal(pub.json.app_name, '画布');
  assert.equal(stub.calls.at(-1).headers.authorization, undefined);

  // 破坏性写操作 canvas delete 缺 --yes → 退出码 2 且不发 DELETE
  const before = stub.calls.length;
  const del = await run(['canvas', 'delete', 'cv-1', '--key', KEY, '--base-url', stub.baseUrl], { env });
  assert.equal(del.exitCode, 2);
  assert.match(del.stderr, /拒绝执行：canvas delete/);
  assert.equal(stub.calls.length, before);
});

test('run start 没 --yes 也没 --dry-run → 退出码 2，一个请求都不发', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, { default: [200, {}] });
  const res = await run(['run', 'start', 'cv-1', '--nodes', 'node-1', '--key', KEY, '--base-url', stub.baseUrl], {
    env,
  });
  assert.equal(res.exitCode, 2);
  assert.match(res.stderr, /拒绝执行：run start 会真实扣费/);
  assert.equal(stub.calls.length, 0, '扣费闸门必须在发请求之前');
});

test('run start --dry-run：只读画布、绝不 POST generate', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, {
    'GET /api/canvases/cv-1': [200, CANVAS],
    default: [500, { code: 'should_not_be_called' }],
  });
  const res = await run(
    ['run', 'start', 'cv-1', '--nodes', 'node-1', '--dry-run', '--key', KEY, '--base-url', stub.baseUrl],
    { env }
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.json.dry_run, true);
  assert.equal(res.json.planned.length, 1);
  assert.equal(res.json.planned[0].method, 'POST');
  assert.equal(res.json.planned[0].path, '/api/nodes/node-1/generate');
  assert.equal(res.json.planned[0].body.model_id, 'mdl-image-1');
  // 只有读画布这一次请求，没有任何 generate
  assert.deepEqual(
    stub.calls.map((c) => `${c.method} ${c.url.split('?')[0]}`),
    ['GET /api/canvases/cv-1']
  );
});

test('doctor：服务可达 + Key 有效时 ok=true，且输出里没有后台角色位', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, {
    'GET /api/health': [200, { status: 'ok', version: '9.9.9', build: 'test' }],
    'GET /api/me': [200, { account: 'creator', role: 'admin', credits: 5, free_credits: 3 }],
  });
  const res = await run(['doctor', '--key', KEY, '--base-url', stub.baseUrl], { env });
  assert.equal(res.exitCode, 0);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.server.version, '9.9.9');
  assert.equal(res.json.key.valid, true);
  assert.equal(res.json.key.account, 'creator');
  assert.equal(res.json.key_file, env.HUABU_PLUGIN_KEY_FILE);
  assert.equal(res.json.plugin.name, 'huabu-plugin');
  assert.equal(res.json.key.prefix, 'hb_cli_…', 'doctor 报 Key 前缀（对账用，不是明文）');
  assert.ok(!res.stdout.includes(KEY), 'doctor 不打印明文 Key');
  assert.ok(!('admin' in res.json.key), 'doctor 不输出后台角色位');
  assert.ok(!JSON.stringify(res.json).includes('token.json'), 'doctor 不指向运维 token 文件');
});

test('没 Key 时调需要鉴权的接口 → 退出码 3（环境不可用），且一个请求都不发', async (t) => {
  const env = tempEnv(t);
  const stub = await stubServer(t, { default: [401, { code: 'unauthorized' }] });
  const res = await run(['auth', 'whoami', '--base-url', stub.baseUrl], { env });
  assert.equal(res.exitCode, 3);
  assert.equal(res.json.ok, false);
  // 没有 Key 就别把请求裸着发出去：服务端只会回 401，用户会误判成「服务不通」。
  assert.equal(res.json.code, 'missing_key');
  assert.equal(stub.calls.length, 0, '缺 Key 时不发请求');
  assert.match(res.stderr, /HUABU_KEY/);
  assert.match(res.stderr, /~\/|plugin-key\.json/);
});
