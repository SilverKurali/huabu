import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'huabu.mjs');

/** 跑一次 CLI，返回 {code, stdout, stderr, json} */
function run(args, { baseUrl, tokenFile, env = {} } = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      {
        env: {
          ...process.env,
          HUABU_BASE_URL: baseUrl || 'http://127.0.0.1:1',
          HUABU_TOKEN_FILE: tokenFile || '/nonexistent/huabu-token.json',
          NO_COLOR: '1',
          ...env,
        },
      },
      (err, stdout, stderr) => {
        const code = err && typeof err.code === 'number' ? err.code : err ? 1 : 0;
        let json = null;
        try {
          json = JSON.parse(stdout);
        } catch {
          json = null;
        }
        resolve({ code, stdout, stderr, json });
      }
    );
  });
}

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({ baseUrl: `http://127.0.0.1:${port}` });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

test('CLI：没有参数打用法到 stderr、退出码 2', async () => {
  const r = await run([]);
  assert.equal(r.code, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /用法/);
});

test('CLI：未知命令退出码 2，并提示相近命令', async () => {
  const r = await run(['canvas', 'lst']);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /canvas list/);
});

test('CLI：--pretty 才缩进，默认紧凑单行（省 token 是硬要求）', async () => {
  await withServer(
    (req, res) => {
      if (req.url === '/api/health') return json(res, 200, { status: 'ok', version: '0.3.0' });
      if (req.url === '/api/me') return json(res, 200, { account: 'cli-test', role: 'admin' });
      return json(res, 404, {});
    },
    async ({ baseUrl }) => {
      const compact = await run(['doctor'], { baseUrl });
      assert.equal(compact.code, 0);
      assert.equal(compact.stdout.trimEnd().includes('\n'), false, '默认输出必须是一行');
      const pretty = await run(['doctor', '--pretty'], { baseUrl });
      assert.equal(pretty.code, 0);
      assert.ok(pretty.stdout.split('\n').length > 3);
      assert.deepEqual(JSON.parse(pretty.stdout), JSON.parse(compact.stdout));
    }
  );
});

test('CLI：服务端连不上 → 退出码 3，stdout 仍是 JSON', async () => {
  const r = await run(['canvas', 'get', 'abc'], { baseUrl: 'http://127.0.0.1:1' });
  assert.equal(r.code, 3);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.code, 'network_error');
});

test('CLI：断言失败 → 退出码 1（数据不对就是不对）', async () => {
  await withServer(
    (req, res) => json(res, 200, []),
    async ({ baseUrl }) => {
      const r = await run(['verify', 'page-data', 'models'], { baseUrl });
      assert.equal(r.code, 1);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.checks.some((c) => c.pass === false), true);
    }
  );
});

test('CLI：未登录访问需要鉴权的接口 → 退出码 3（不是 1）', async () => {
  await withServer(
    (req, res) => json(res, 401, { code: 'unauthorized', message: '请先登录' }),
    async ({ baseUrl }) => {
      const r = await run(['auth', 'whoami'], { baseUrl });
      assert.equal(r.code, 3);
      assert.equal(r.json.code, 'unauthorized');
    }
  );
});

test('CLI：danger 操作不加 --yes 时一个请求都不发（fake server 零调用）', async () => {
  let hits = 0;
  await withServer(
    (req, res) => {
      hits += 1;
      if (req.url === '/api/admin/models') return json(res, 200, [{ uid: 'uid-a', id: 'seedream-4', provider: 'ark', kind: 'image', enabled: true }]);
      if (req.url === '/api/admin/models/uid-a') return json(res, 200, { uid: 'uid-a', id: 'seedream-4', provider: 'ark', kind: 'image', enabled: false });
      return json(res, 404, {});
    },
    async ({ baseUrl }) => {
      const r = await run(['admin', 'models', 'toggle', 'uid-a', '--flip'], { baseUrl });
      assert.equal(r.code, 2);
      assert.match(r.stderr, /danger/);
      assert.equal(hits, 0, '没有 --yes 时不许碰服务端');
      const ok = await run(['admin', 'models', 'toggle', 'uid-a', '--flip', '--yes'], { baseUrl });
      assert.equal(ok.code, 0);
      assert.equal(ok.json.enabled_after, false);
      assert.ok(hits > 0);
    }
  );
});

test('CLI：token 文件 600 权限，auth token 打 stdout 但 stderr 有警告', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-cli-'));
  const tokenFile = path.join(dir, 'token.json');
  await withServer(
    (req, res) => {
      if (req.url === '/api/auth/login') return json(res, 200, { token: 'tk-abc.def.ghi', user: { account: 'cli-test', role: 'admin', id: 'u1', credits: 1 } });
      if (req.url === '/api/me') return json(res, 200, { account: 'cli-test', role: 'admin' });
      return json(res, 404, {});
    },
    async ({ baseUrl }) => {
      const login = await run(['auth', 'login', 'cli-test', '--password', 'pw'], { baseUrl, tokenFile });
      assert.equal(login.code, 0);
      assert.equal(login.stdout.includes('tk-abc'), false, '登录输出不许回显 token 明文');
      assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
      const tok = await run(['auth', 'token'], { baseUrl, tokenFile });
      assert.equal(tok.code, 0);
      assert.equal(tok.json.token, 'tk-abc.def.ghi');
      assert.match(tok.stderr, /警告/);
      const raw = await run(['auth', 'token', '--raw'], { baseUrl, tokenFile });
      assert.equal(raw.code, 0);
      assert.equal(raw.stdout.trim(), 'tk-abc.def.ghi', '--raw 才是给 shell 用的裸 token');
    }
  );
});

test('CLI：退出码语义表在 --help 里写着（防止后来者改坏）', async () => {
  const r = await run(['--help']);
  assert.equal(r.code, 0);
  assert.match(r.stderr, /0 成功/);
  assert.match(r.stderr, /4 冲突/);
});
