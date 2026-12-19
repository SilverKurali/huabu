import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EXIT,
  CliError,
  httpRequest,
  ensureOk,
  buildUrl,
  fillPath,
  classifyStatus,
  readTokenFile,
  writeTokenFile,
  clearTokenFile,
  resolveToken,
  executeOperation,
} from '../operations.mjs';

/** 起一个本地假服务端：记录收到的请求，按脚本回话。绝不依赖真服务端。 */
async function withFakeServer(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: bodyText ? JSON.parse(bodyText) : null,
    };
    requests.push(record);
    const reply = handler(record) || {};
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({ baseUrl: `http://127.0.0.1:${port}`, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('buildUrl：base 末尾斜杠、query 空值跳过、数组展开', () => {
  const url = buildUrl('http://x:1/', '/api/tasks', { limit: 20, status: undefined, tag: ['a', 'b'], empty: '' });
  assert.equal(url.toString(), 'http://x:1/api/tasks?limit=20&tag=a&tag=b');
});

test('fillPath：路径参数做 URL 编码，缺参数报用法错误', () => {
  assert.equal(fillPath('/api/canvases/{id}', { id: 'a b/c' }), '/api/canvases/a%20b%2Fc');
  assert.throws(() => fillPath('/api/canvases/{id}', {}), /缺少路径参数 id/);
});

test('httpRequest：注入 Bearer token、JSON body、只发内容类型头', async () => {
  await withFakeServer(
    () => ({ status: 200, body: { ok: true } }),
    async ({ baseUrl, requests }) => {
      const ctx = { baseUrl, token: 'tk-1', fetch };
      const res = await httpRequest(ctx, { method: 'POST', path: '/api/auth/login', body: { account: 'a' } });
      assert.equal(res.status, 200);
      assert.deepEqual(res.json, { ok: true });
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].headers.authorization, 'Bearer tk-1');
      assert.deepEqual(requests[0].body, { account: 'a' });
      assert.equal(requests[0].headers['content-type'], 'application/json');
    }
  );
});

test('httpRequest：没有 token 就不发 authorization 头', async () => {
  await withFakeServer(
    () => ({ status: 200, body: {} }),
    async ({ baseUrl, requests }) => {
      // 必须指到不存在的 token 文件：否则会读到开发机上真实的 ~/.config/huabu/token.json，
      // 测试结果就跟着「有没有登录过」漂移（曾经真的这么翻过车）
      await httpRequest(
        { baseUrl, fetch, env: { HUABU_TOKEN_FILE: '/nonexistent/huabu-token.json' } },
        { method: 'GET', path: '/api/health' }
      );
      assert.equal(requests[0].headers.authorization, undefined);
    }
  );
});

test('ensureOk：401/403 → 退出码 3，code 取响应体顶层', async () => {
  await withFakeServer(
    () => ({ status: 401, body: { code: 'unauthorized', message: '请先登录' } }),
    async ({ baseUrl }) => {
      const res = await httpRequest({ baseUrl, fetch }, { method: 'GET', path: '/api/me' });
      assert.throws(
        () => ensureOk(res),
        (err) => {
          assert.ok(err instanceof CliError);
          assert.equal(err.exitCode, EXIT.ENV);
          assert.equal(err.code, 'unauthorized');
          assert.equal(err.message, '请先登录');
          return true;
        }
      );
    }
  );
});

test('ensureOk：409 → 冲突退出码 4（乐观锁）', async () => {
  await withFakeServer(
    () => ({ status: 409, body: { code: 'canvas_conflict', message: '画布已被其他窗口修改（当前版本 3，你提交的是 2）' } }),
    async ({ baseUrl }) => {
      const res = await httpRequest({ baseUrl, fetch }, { method: 'PUT', path: '/api/canvases/x', body: {} });
      assert.throws(
        () => ensureOk(res),
        (err) => {
          assert.equal(err.exitCode, EXIT.CONFLICT);
          assert.equal(err.code, 'canvas_conflict');
          return true;
        }
      );
    }
  );
});

test('ensureOk：400 带业务 code → 断言失败退出码 1', async () => {
  await withFakeServer(
    () => ({ status: 400, body: { code: 'empty_input', message: '提示词和引用素材不能都为空' } }),
    async ({ baseUrl }) => {
      const res = await httpRequest({ baseUrl, fetch }, { method: 'POST', path: '/api/nodes/n/generate', body: {} });
      assert.throws(
        () => ensureOk(res),
        (err) => {
          assert.equal(err.exitCode, EXIT.ASSERT);
          assert.equal(err.code, 'empty_input');
          return true;
        }
      );
    }
  );
});

test('ensureOk：无 code 的 404 → route_missing + 退出码 3（服务端没这个接口）', async () => {
  await withFakeServer(
    () => ({ status: 404, body: { detail: 'Not Found' } }),
    async ({ baseUrl }) => {
      const res = await httpRequest({ baseUrl, fetch }, { method: 'POST', path: '/api/tasks/t/cancel' });
      assert.throws(
        () => ensureOk(res),
        (err) => {
          assert.equal(err.exitCode, EXIT.ENV);
          assert.equal(err.code, 'route_missing');
          assert.match(err.message, /服务端没有这个接口/);
          return true;
        }
      );
    }
  );
});

test('ensureOk：5xx → 退出码 3', async () => {
  await withFakeServer(
    () => ({ status: 503, body: 'upstream down' }),
    async ({ baseUrl }) => {
      const res = await httpRequest({ baseUrl, fetch }, { method: 'GET', path: '/api/health' });
      assert.throws(() => ensureOk(res), (err) => err.exitCode === EXIT.ENV);
    }
  );
});

test('classifyStatus：覆盖完整映射', () => {
  assert.equal(classifyStatus(401, { code: 'x' }), EXIT.ENV);
  assert.equal(classifyStatus(403, { code: 'x' }), EXIT.ENV);
  assert.equal(classifyStatus(404, null), EXIT.ENV);
  assert.equal(classifyStatus(404, { code: 'not_found' }), EXIT.ASSERT);
  assert.equal(classifyStatus(409, { code: 'canvas_conflict' }), EXIT.CONFLICT);
  assert.equal(classifyStatus(422, { code: 'x' }), EXIT.ASSERT);
  assert.equal(classifyStatus(500, null), EXIT.ENV);
});

test('httpRequest：连不上 → network_error 退出码 3（不抛原始异常）', async () => {
  const ctx = { baseUrl: 'http://127.0.0.1:1', fetch };
  await assert.rejects(
    () => httpRequest(ctx, { method: 'GET', path: '/api/health' }),
    (err) => {
      assert.equal(err.exitCode, EXIT.ENV);
      assert.equal(err.code, 'network_error');
      return true;
    }
  );
});

test('httpRequest：超时 → network_error 且文案说明超时', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    }, 300);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      () => httpRequest({ baseUrl: `http://127.0.0.1:${port}`, fetch }, { method: 'GET', path: '/slow', timeoutMs: 50 }),
      (err) => {
        assert.equal(err.code, 'network_error');
        assert.match(err.message, /请求超时/);
        return true;
      }
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('token 文件：写入 600、读出、清除；权限不对也能读但要能报来源', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-token-'));
  const env = { HUABU_TOKEN_FILE: path.join(dir, 'token.json') };
  assert.equal(readTokenFile(env), null);
  writeTokenFile({ token: 'abc', account: 'a', baseUrl: 'http://x' }, env);
  const mode = fs.statSync(env.HUABU_TOKEN_FILE).mode & 0o777;
  assert.equal(mode, 0o600, 'token 文件必须是 600');
  const saved = readTokenFile(env);
  assert.equal(saved.token, 'abc');
  assert.equal(resolveToken({ env }).source, 'file');
  assert.equal(clearTokenFile(env), true);
  assert.equal(readTokenFile(env), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('resolveToken：显式 > 环境变量 > 文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-token-'));
  const env = { HUABU_TOKEN_FILE: path.join(dir, 'token.json'), HUABU_TOKEN: 'from-env' };
  writeTokenFile({ token: 'from-file' }, env);
  assert.equal(resolveToken({ env }).token, 'from-env');
  assert.equal(resolveToken({ env, token: 'explicit' }).token, 'explicit');
  assert.equal(resolveToken({ env: { HUABU_TOKEN_FILE: env.HUABU_TOKEN_FILE } }).token, 'from-file');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('executeOperation：http 条目按表里声明的 method/path/query 发请求', async () => {
  await withFakeServer(
    () => ({ status: 200, body: { items: [] } }),
    async ({ baseUrl, requests }) => {
      const op = {
        cli: 'run list',
        http: { method: 'GET', path: '/api/tasks' },
        query: (p) => ({ limit: p.limit, status: p.status }),
      };
      const ctx = { baseUrl, token: 'tk', fetch };
      const { data, exitCode } = await executeOperation(op, { limit: 5, status: 'failed' }, ctx);
      assert.equal(exitCode, EXIT.OK);
      assert.deepEqual(data, { items: [] });
      assert.equal(requests[0].url, '/api/tasks?limit=5&status=failed');
    }
  );
});
