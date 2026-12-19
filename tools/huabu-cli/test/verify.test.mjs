import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { EXIT, OPERATIONS, PAGE_TARGETS, executeOperation } from '../operations.mjs';

const op = (name) => OPERATIONS.find((o) => o.name === name);

async function withServer(handler, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
    const reply = handler(req, req.url, raw ? JSON.parse(raw) : null) || {};
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const ctx = { baseUrl: `http://127.0.0.1:${port}`, token: 'tk', fetch };
  try {
    return await fn({ ctx, calls });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('verify 家族全是只读、没有危险标记（断言不该能动数据）', () => {
  const verify = OPERATIONS.filter((o) => o.domain === 'verify');
  assert.ok(verify.length >= 2);
  for (const o of verify) {
    assert.equal(o.scope, 'read', o.name);
    assert.equal(o.danger, false, o.name);
  }
});

test('verify http：状态码与 JSON 断言都通过 → exit 0，checks 逐条给出 actual', async () => {
  await withServer(
    () => ({ body: { models: [{ id: 'a' }, { id: 'b' }], ok: true } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(
        op('verify.http'),
        { method: 'get', path: '/api/models', 'expect-status': 200, 'expect-json': ['models.#>0', 'ok'] },
        ctx
      );
      assert.equal(exitCode, EXIT.OK);
      assert.equal(data.ok, true);
      assert.deepEqual(
        data.checks.map((c) => [c.expr, c.actual, c.pass]),
        [
          ['status==200', 200, true],
          ['models.#>0', 2, true],
          ['ok', true, true],
        ]
      );
    }
  );
});

test('verify http：断言失败 exit 1，且失败项 pass=false（不静默吞掉）', async () => {
  await withServer(
    () => ({ body: { models: [] } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(
        op('verify.http'),
        { method: 'GET', path: '/api/models', 'expect-json': ['models.#>0'] },
        ctx
      );
      assert.equal(exitCode, EXIT.ASSERT);
      assert.equal(data.ok, false);
      assert.equal(data.checks[0].pass, false);
      assert.equal(data.checks[0].actual, 0);
    }
  );
});

test('verify http：状态码不符合期望 → exit 1，即使响应体没问题', async () => {
  await withServer(
    () => ({ status: 500, body: { ok: true } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(
        op('verify.http'),
        { method: 'GET', path: '/api/models', 'expect-status': 200 },
        ctx
      );
      assert.equal(exitCode, EXIT.ASSERT);
      assert.equal(data.status, 500);
      assert.equal(data.checks[0].pass, false);
    }
  );
});

test('verify http：--expect-status 给多次是「命中任意一个」', async () => {
  await withServer(
    () => ({ status: 204, body: {} }),
    async ({ ctx }) => {
      const { exitCode } = await executeOperation(
        op('verify.http'),
        { method: 'DELETE', path: '/api/canvases/x', 'expect-status': [200, 204] },
        ctx
      );
      assert.equal(exitCode, EXIT.OK);
    }
  );
});

test('verify http：非 /api 路径或非法 method 直接用法错误（不许拿它当通用 curl）', async () => {
  await withServer(
    () => ({ body: {} }),
    async ({ ctx, calls }) => {
      await assert.rejects(() => executeOperation(op('verify.http'), { method: 'GET', path: 'http://evil/x' }, ctx), (err) => err.exitCode === EXIT.USAGE);
      await assert.rejects(() => executeOperation(op('verify.http'), { method: 'TRACE', path: '/api/models' }, ctx), (err) => err.exitCode === EXIT.USAGE);
      assert.equal(calls.length, 0);
    }
  );
});

test('verify http：POST 带 --body 会真的把 JSON 发出去', async () => {
  await withServer(
    () => ({ body: { credits: 5 } }),
    async ({ ctx, calls }) => {
      const { exitCode } = await executeOperation(
        op('verify.http'),
        { method: 'POST', path: '/api/admin/users/u1/credits', body: { amount: 5 } },
        ctx
      );
      assert.equal(exitCode, EXIT.OK);
      assert.deepEqual(calls[0].body, { amount: 5 });
    }
  );
});

test('verify page-data models：正常数据全通过，并给出按供应商分组的事实', async () => {
  await withServer(
    () => ({
      body: [
        { id: 'seedream-4', provider: 'ark', provider_name: '火山', kind: 'image' },
        { id: 'tts-1', provider: 'ark', provider_name: '火山', kind: 'audio' },
        { id: 'gpt', provider: 'oai', provider_name: 'OpenAI', kind: 'text' },
      ],
    }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('verify.page-data'), { page: 'models' }, ctx);
      assert.equal(exitCode, EXIT.OK);
      assert.equal(data.ok, true);
      assert.equal(data.facts.total, 3);
      assert.deepEqual(data.facts.groups, [
        { provider: 'OpenAI', kinds: ['text'] },
        { provider: '火山', kinds: ['audio', 'image'] },
      ]);
    }
  );
});

test('verify page-data models：模型缺供应商 → 断言失败 exit 1（分组非空这条能抓到脏数据）', async () => {
  await withServer(
    () => ({ body: [{ id: 'a', kind: 'image' }] }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('verify.page-data'), { page: 'models' }, ctx);
      assert.equal(exitCode, EXIT.ASSERT);
      const bad = data.checks.find((c) => c.expr === 'models.missing_provider==0');
      assert.equal(bad.pass, false);
      assert.equal(bad.actual, 1);
    }
  );
});

test('verify page-data tasks：全失败 → fail_rate 断言失败；空列表也不炸', async () => {
  await withServer(
    (req) =>
      req.url.startsWith('/api/tasks')
        ? { body: { items: [{ status: 'failed' }, { status: 'failed' }], next_cursor: null } }
        : { body: {} },
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('verify.page-data'), { page: 'tasks' }, ctx);
      assert.equal(exitCode, EXIT.ASSERT);
      const rate = data.checks.find((c) => c.expr === 'tasks.fail_rate<1');
      assert.equal(rate.actual, 1);
      assert.equal(rate.pass, false);
    }
  );
  await withServer(
    () => ({ body: { items: [], next_cursor: null } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('verify.page-data'), { page: 'tasks' }, ctx);
      assert.equal(exitCode, EXIT.OK);
      assert.equal(data.facts.total, 0);
    }
  );
});

test('verify page-data canvas：不给 --canvas 用法错误；给了就断言品类与悬空连线', async () => {
  await withServer(
    () => ({
      body: {
        version: 3,
        nodes: [
          { id: 'n1', kind: 'text' },
          { id: 'n2', kind: 'nosuchkind' },
        ],
        edges: [{ id: 'e1', source: 'n1', target: 'n2' }, { id: 'e2', source: 'n1', target: 'ghost' }],
        groups: [],
      },
    }),
    async ({ ctx }) => {
      await assert.rejects(() => executeOperation(op('verify.page-data'), { page: 'canvas' }, ctx), (err) => err.exitCode === EXIT.USAGE);
      const { data, exitCode } = await executeOperation(op('verify.page-data'), { page: 'canvas', canvas: 'c1' }, ctx);
      assert.equal(exitCode, EXIT.ASSERT);
      assert.equal(data.checks.find((c) => c.expr === 'nodes.unknown_kind==0').actual, 1);
      assert.equal(data.checks.find((c) => c.expr === 'edges.dangling==0').actual, 1);
    }
  );
});

test('verify page-data：未知页面名给用法错误并列出可选项', async () => {
  await withServer(
    () => ({ body: {} }),
    async ({ ctx }) => {
      await assert.rejects(() => executeOperation(op('verify.page-data'), { page: 'nope' }, ctx), (err) => {
        assert.equal(err.exitCode, EXIT.USAGE);
        assert.match(err.message, /models/);
        return true;
      });
    }
  );
});

test('verify page-data：接口 404 时只留一条 status 断言失败，不假装页面正常', async () => {
  await withServer(
    () => ({ status: 404, body: { detail: 'Not Found' } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('verify.page-data'), { page: 'admin-users' }, ctx);
      assert.equal(exitCode, EXIT.ASSERT);
      assert.equal(data.checks.length, 1);
      assert.equal(data.checks[0].expr, 'status<400');
      assert.equal(data.checks[0].pass, false);
    }
  );
});

test('PAGE_TARGETS 每个页面都指向真实只读接口，且都能给出至少一条断言', () => {
  const allowedPrefixes = ['/api/'];
  for (const [name, target] of Object.entries(PAGE_TARGETS)) {
    assert.ok(target.summary, `${name} 缺 summary`);
    const req = name === 'canvas' ? target.request({ canvas: 'c1' }) : target.request({});
    assert.ok(req, `${name} 的 request() 返回空`);
    assert.equal((req.method || 'GET'), 'GET', `${name} 的页面断言不该用写方法`);
    assert.ok(allowedPrefixes.some((p) => req.path.startsWith(p)), `${name} 路径不在 /api 下：${req.path}`);
    const checks = target.checks({ nodes: [], edges: [], items: [], rules: [], models: [] });
    assert.ok(checks.length > 0, `${name} 没有任何断言`);
    for (const c of checks) {
      assert.equal(typeof c.expr, 'string');
      assert.equal(typeof c.pass, 'boolean');
    }
  }
});
