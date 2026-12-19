/**
 * 「这台机器上的 key 是谁的」——`key set` 记账号名 + `doctor` 对不上时直说。
 *
 * 背景：`~/.huabu/plugin-key.json` **只有一个槽位**，而同一台机器上换账号登录是常见操作。
 * 不做这件事的后果是：用户在客户端换了账号，插件仍然拿旧账号的 key 干活，扣的还是旧账号的
 * 额度，而且两边都不报错。
 *
 * 全部打本地桩服务，不碰真实服务端。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { runCli } from '../src/cli.mjs';

const ALICE_KEY = 'hb_alice_0123456789abcdef0123456789abcdef';
const BOB_KEY = 'hb_bob_0123456789abcdef0123456789abcdef00';

async function stubServer(t, routes) {
  const calls = [];
  const server = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, headers: req.headers });
      const route = routes[`${req.method} ${req.url.split('?')[0]}`] ?? routes.default;
      const [status, payload] = typeof route === 'function' ? route(req) : (route ?? [404, { code: 'not_found' }]);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { calls, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function tempKeyFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-keyfile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'plugin-key.json');
}

async function run(argv, env) {
  const out = [];
  const err = [];
  const exitCode = await runCli(argv, {
    env: { ...env },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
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

test('key set 会问服务端「这把 key 是谁的」，并把账号名写进文件', async (t) => {
  const { baseUrl, calls } = await stubServer(t, {
    'GET /api/me': [200, { account: 'alice', credits: 10, free_credits: 40 }],
  });
  const file = tempKeyFile(t);

  const { exitCode, json } = await run(['key', 'set', ALICE_KEY], {
    HUABU_PLUGIN_KEY_FILE: file,
    HUABU_BASE_URL: baseUrl,
  });

  assert.equal(exitCode, 0);
  assert.equal(json.account, 'alice');
  assert.equal(json.verified, true);
  assert.equal(json.base_url, baseUrl);
  // 校验请求带的是这把 key 本身（不是账号密码 token）
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, `Bearer ${ALICE_KEY}`);
  // 文件里记下了账号名与服务器地址
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.account, 'alice');
  assert.equal(saved.baseUrl, baseUrl);
});

test('服务端连不上时照样保存，但如实报 verified:false、不编账号名', async (t) => {
  const file = tempKeyFile(t);
  const { exitCode, json, stderr } = await run(['key', 'set', ALICE_KEY], {
    HUABU_PLUGIN_KEY_FILE: file,
    HUABU_BASE_URL: 'http://127.0.0.1:1', // 必然连不上
  });

  assert.equal(exitCode, 0);
  assert.equal(json.verified, false);
  assert.equal(json.account, null);
  assert.match(stderr, /没能验证这把 Key/);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.key, ALICE_KEY);
  assert.equal(saved.account, undefined);
});

test('换账号后 doctor 直接说清「文件里是 A，本次用的是 B」', async (t) => {
  const { baseUrl } = await stubServer(t, {
    'GET /api/health': [200, { status: 'ok', version: '0.3.0' }],
    'GET /api/me': [200, { account: 'bob', credits: 5, free_credits: 40 }],
  });
  const file = tempKeyFile(t);
  // 先像 alice 那样存一次
  fs.writeFileSync(
    file,
    JSON.stringify({ key: ALICE_KEY, account: 'alice', baseUrl, savedAt: new Date().toISOString() }),
    { mode: 0o600 }
  );

  // 再用 bob 的 key（走环境变量，模拟"另一个人在这台机器上"）
  const { exitCode, json } = await run(['doctor'], {
    HUABU_PLUGIN_KEY_FILE: file,
    HUABU_KEY: BOB_KEY,
    HUABU_BASE_URL: baseUrl,
  });

  assert.equal(exitCode, 0);
  assert.equal(json.key.account, 'bob');
  assert.equal(json.key.saved_account, 'alice');
  const joined = json.warnings.join('\n');
  assert.match(joined, /alice/);
  assert.match(joined, /bob/);
});

test('key 是在另一台服务器上生成的 → doctor 提醒 base_url 不一致', async (t) => {
  const { baseUrl } = await stubServer(t, {
    'GET /api/health': [200, { status: 'ok', version: '0.3.0' }],
    'GET /api/me': [200, { account: 'alice', credits: 1, free_credits: 40 }],
  });
  const file = tempKeyFile(t);
  fs.writeFileSync(
    file,
    JSON.stringify({ key: ALICE_KEY, account: 'alice', baseUrl: 'http://example.invalid:8000' }),
    { mode: 0o600 }
  );

  const { json } = await run(['doctor'], { HUABU_PLUGIN_KEY_FILE: file, HUABU_BASE_URL: baseUrl });
  assert.match(json.warnings.join('\n'), /example\.invalid:8000/);
});

test('一切正常时没有 warnings 字段（不制造噪音）', async (t) => {
  const { baseUrl } = await stubServer(t, {
    'GET /api/health': [200, { status: 'ok', version: '0.3.0' }],
    'GET /api/me': [200, { account: 'alice', credits: 1, free_credits: 40 }],
  });
  const file = tempKeyFile(t);
  fs.writeFileSync(
    file,
    JSON.stringify({ key: ALICE_KEY, account: 'alice', baseUrl }),
    { mode: 0o600 }
  );

  const { exitCode, json } = await run(['doctor'], { HUABU_PLUGIN_KEY_FILE: file, HUABU_BASE_URL: baseUrl });
  assert.equal(exitCode, 0);
  assert.equal(json.warnings, undefined);
});
