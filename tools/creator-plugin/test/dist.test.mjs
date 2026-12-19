/**
 * 产物测试：跑的是**提交进仓库的那个 dist 文件**（不是源码），因为用户装的就是它。
 *
 * 覆盖：单文件/minify/无 sourcemap/一行 banner、grep 不到 admin|coverage、
 * 两个入口（--help 与 mcp 往返）在产物上都跑得通、凭据走环境变量能真发出 Bearer 请求。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { CREATOR_OPERATIONS } from '../src/operations.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(HERE, '..');
const DIST = path.join(PLUGIN_DIR, 'dist', 'huabu-plugin.mjs');
const KEY = 'hb_dist_testkey_0123456789';

/** 跑产物（子进程），stdin 可喂内容。 */
function runDist(argv, { env = {}, input } = {}) {
  const res = spawnSync(process.execPath, [DIST, ...argv], {
    encoding: 'utf8',
    input,
    timeout: 30000,
    env: { ...process.env, HUABU_PLUGIN_KEY_FILE: path.join(os.tmpdir(), `huabu-dist-${process.pid}.json`), ...env },
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, error: res.error };
}

/**
 * 异步跑产物（`spawnSync` 会堵住父进程的事件循环，桩服务就没法回包了 —— 端到端用例必须用这个）。
 */
function runDistAsync(argv, { env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DIST, ...argv], {
      env: {
        ...process.env,
        HUABU_PLUGIN_KEY_FILE: path.join(os.tmpdir(), `huabu-dist-${process.pid}.json`),
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.stderr.on('data', (c) => {
      stderr += c;
    });
    if (input) child.stdin.end(input);
    else child.stdin.end();
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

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
      res.writeHead(route[0], { 'content-type': 'application/json' });
      res.end(JSON.stringify(route[1]));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { calls, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('产物存在、是单文件、体积在合理区间（几十 KB，不是把源码整包塞进去）', () => {
  assert.ok(fs.existsSync(DIST), `产物不存在：${DIST}（先跑 node tools/creator-plugin/build.mjs）`);
  const stat = fs.statSync(DIST);
  assert.ok(stat.isFile());
  assert.ok(stat.size > 10 * 1024, `产物太小（${stat.size} B），可能是空壳`);
  assert.ok(stat.size < 200 * 1024, `产物偏大（${(stat.size / 1024).toFixed(1)} KB），检查有没有把不该带的模块打进来`);

  const text = fs.readFileSync(DIST, 'utf8');
  const lines = text.split('\n');
  // shebang（保持可直接执行）→ 一行 banner
  assert.equal(lines[0], '#!/usr/bin/env node', '第一行应是 shebang，产物可直接 ./huabu-plugin.mjs 执行');
  assert.equal(
    lines[1],
    '// 画布创作者插件（huabu creator plugin）—— 构建产物，请勿手改 · Copyright © 2026 画布 huabu',
    '第二行是唯一一行 banner（构建产物 + 版权）'
  );
  assert.ok(!/^\/\/ /m.test(lines[2]), 'banner 只放一行');
});

test('产物里 grep 不到 admin / coverage，也没有 sourcemap 引用', () => {
  const text = fs.readFileSync(DIST, 'utf8');
  assert.equal(/admin/i.test(text), false, `产物里出现 admin：${text.match(/.{0,50}admin.{0,50}/i)?.[0]}`);
  assert.equal(/coverage/i.test(text), false, `产物里出现 coverage：${text.match(/.{0,50}coverage.{0,50}/i)?.[0]}`);
  assert.equal(/sourceMappingURL/.test(text), false, '不许留 sourcemap 引用');
  // 源码里的中文注释不该跟着发行（minify 会删注释）
  assert.equal(text.includes('创作者可见白名单'), false, '源码注释漏进了产物');
  assert.equal(text.includes('裁剪原则'), false, '源码注释漏进了产物');
});

test('入口 1（CLI）：产物 --help 能跑，退出码 0，能力清单 144 条', () => {
  const res = runDist(['--help']);
  assert.equal(res.error, undefined, `spawn 失败：${res.error?.message}`);
  assert.equal(res.status, 0, `--help 退出码 ${res.status}：${res.stderr}`);
  const text = `${res.stdout}${res.stderr}`;
  const listed = text.split('\n').filter((line) => /^ {2}\S/.test(line) && line.includes(' · ')).length;
  assert.equal(listed, CREATOR_OPERATIONS.length, `--help 里应列出 ${CREATOR_OPERATIONS.length} 条能力，实际 ${listed}`);
  assert.match(text, /huabu-plugin mcp/);
  assert.equal(/admin/i.test(text), false);
});

test('入口 2（MCP）：产物 `mcp` 完成 initialize → tools/list 往返，144 个 huabu_* 工具', () => {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'dist-test', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ]
    .map((m) => JSON.stringify(m))
    .join('\n')
    .concat('\n');
  const res = runDist(['mcp'], { input });
  assert.equal(res.status, 0, `mcp 退出码 ${res.status}：${res.stderr}`);
  const replies = res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const init = replies.find((r) => r.id === 1);
  const list = replies.find((r) => r.id === 2);
  assert.equal(init.result.serverInfo.name, 'huabu-plugin');
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(list.result.tools.length, CREATOR_OPERATIONS.length);
  for (const tool of list.result.tools) assert.match(tool.name, /^huabu_/);
  assert.equal(list.result.tools.some((tool) => tool.name.includes('admin')), false);
  // 没给 Key 时应在 stderr 上说清楚（但不影响 initialize/tools/list 这种本地能力）
  assert.match(res.stderr, /没找到创作者 Key/);
});

test('产物端到端：HUABU_KEY 走通 Bearer，doctor 打得通桩服务', async (t) => {
  const stub = await stubServer(t, {
    'GET /api/health': [200, { status: 'ok', version: '1.2.3' }],
    'GET /api/me': [200, { account: 'creator', credits: 7 }],
  });
  const keyFile = path.join(os.tmpdir(), `huabu-dist-e2e-${process.pid}.json`);
  const res = await runDistAsync(['doctor', '--base-url', stub.baseUrl], {
    env: { HUABU_KEY: KEY, HUABU_PLUGIN_KEY_FILE: keyFile },
  });
  assert.equal(res.status, 0, `doctor 退出码 ${res.status}：${res.stderr}`);
  const json = JSON.parse(res.stdout.trim());
  assert.equal(json.ok, true);
  assert.equal(json.server.version, '1.2.3');
  assert.equal(json.key.source, 'env');
  assert.equal(json.key.valid, true);
  assert.equal(json.key_file, keyFile, 'doctor 报的必须是插件自己的 Key 文件（不是运维 token.json）');
  assert.ok(stub.calls.every((call) => call.headers.authorization === `Bearer ${KEY}`), '必须带 Bearer Key');
});

test('产物端到端：后台命令被挡住（退出码 2），不会打到服务端', async (t) => {
  const stub = await stubServer(t, { default: [500, {}] });
  const res = await runDistAsync(['admin', 'dashboard', '--base-url', stub.baseUrl], { env: { HUABU_KEY: KEY } });
  assert.equal(res.status, 2);
  assert.equal(stub.calls.length, 0);
});
