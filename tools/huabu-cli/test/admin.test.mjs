import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { EXIT, OPERATIONS, executeOperation } from '../operations.mjs';

const op = (name) => OPERATIONS.find((o) => o.name === name);

async function withAdminServer(handlers, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsed = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, url: req.url, body: parsed });
    const reply = handlers(req, parsed, calls) || {};
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const ctx = { baseUrl: `http://127.0.0.1:${port}`, token: 'admin-tk', fetch };
  try {
    return await fn({ ctx, calls });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const MODELS = [
  { uid: 'uid-a', id: 'seedream-4', provider: 'ark', provider_name: '火山', kind: 'image', enabled: true, is_free: false, credit_rate: 12, free_credit_rate: 1, cost_input: 0, voices: [] },
  { uid: 'uid-b', id: 'seedream-4', provider: 'minimax', provider_name: 'MiniMax', kind: 'image', enabled: false, is_free: true, credit_rate: 10, free_credit_rate: 2, cost_input: 0, voices: [] },
  { uid: 'uid-c', id: 'tts-1', provider: 'ark', provider_name: '火山', kind: 'audio', enabled: true, is_free: false, credit_rate: 3, free_credit_rate: 1, cost_input: 0, voices: [{ id: 'v1', label: '男主' }] },
];

test('admin 家族的危险面全部标了 danger，读操作一个都没标（策略层靠这个拦）', () => {
  const admin = OPERATIONS.filter((o) => o.domain === 'admin');
  assert.ok(admin.length >= 83, `期望至少 83 条管理员能力，实际 ${admin.length}`);
  const danger = new Set(admin.filter((o) => o.danger).map((o) => o.name));
  for (const coreDanger of ['admin.free-quota.set', 'admin.models.toggle', 'admin.users.adjust-credits']) {
    assert.ok(danger.has(coreDanger), `核心危险操作 ${coreDanger} 必须标 danger:true`);
  }
  for (const o of admin) {
    if (o.danger) {
      assert.notEqual(o.scope, 'read', `${o.name} 危险操作不该标成只读`);
    } else {
      assert.equal(o.scope, 'read', `${o.name} 非危险操作应为 read`);
    }
  }
});

test('admin models list：默认裁剪成紧凑字段，支持 --kind / --enabled 过滤', async () => {
  await withAdminServer(
    (req) => (req.url.startsWith('/api/admin/models') ? { body: MODELS } : { status: 404, body: {} }),
    async ({ ctx }) => {
      const all = await executeOperation(op('admin.models.list'), {}, ctx);
      assert.equal(all.data.count, 3);
      assert.deepEqual(Object.keys(all.data.models[0]).sort(), [
        'credit_rate', 'enabled', 'free_credit_rate', 'id', 'is_free', 'kind', 'provider', 'provider_name', 'uid',
      ]);
      const images = await executeOperation(op('admin.models.list'), { kind: 'image' }, ctx);
      assert.equal(images.data.count, 2);
      const off = await executeOperation(op('admin.models.list'), { enabled: false }, ctx);
      assert.deepEqual(off.data.models.map((m) => m.uid), ['uid-b']);
    }
  );
});

test('admin models toggle：模型 id 撞车时要求 --provider，不瞎选一个改', async () => {
  await withAdminServer(
    () => ({ body: MODELS }),
    async ({ ctx }) => {
      await assert.rejects(() => executeOperation(op('admin.models.toggle'), { model: 'seedream-4', enabled: false }, ctx), (err) => {
        assert.equal(err.exitCode, EXIT.USAGE);
        assert.match(err.message, /不止一个/);
        assert.match(err.message, /--provider/);
        return true;
      });
    }
  );
});

test('admin models toggle：按 uid 直接 PUT，只发 enabled 一个字段', async () => {
  await withAdminServer(
    (req, body, calls) => {
      if (req.url === '/api/admin/models') return { body: MODELS };
      if (req.url === '/api/admin/models/uid-a') return { body: { ...MODELS[0], enabled: false } };
      return { status: 404, body: {} };
    },
    async ({ ctx, calls }) => {
      const { data, exitCode } = await executeOperation(op('admin.models.toggle'), { model: 'uid-a', enabled: false }, ctx);
      assert.equal(exitCode, EXIT.OK);
      assert.equal(data.enabled_before, true);
      assert.equal(data.enabled_after, false);
      const puts = calls.filter((c) => c.method === 'PUT');
      assert.equal(puts.length, 1);
      assert.deepEqual(puts[0].body, { enabled: false });
    }
  );
});

test('admin models toggle --flip：先读现值再取反（seedream-4 在 ark 那一条）', async () => {
  await withAdminServer(
    (req) => {
      if (req.url === '/api/admin/models') return { body: MODELS };
      if (req.url === '/api/admin/models/uid-b') return { body: { ...MODELS[1], enabled: true } };
      return { status: 404, body: {} };
    },
    async ({ ctx }) => {
      const { data } = await executeOperation(
        op('admin.models.toggle'),
        { model: 'seedream-4', provider: 'minimax', flip: true },
        ctx
      );
      assert.equal(data.uid, 'uid-b');
      assert.equal(data.enabled_before, false);
      assert.equal(data.enabled_after, true);
    }
  );
});

test('admin models toggle：既没 --enabled 也没 --flip → 用法错误', async () => {
  await withAdminServer(
    () => ({ body: MODELS }),
    async ({ ctx }) => {
      await assert.rejects(() => executeOperation(op('admin.models.toggle'), { model: 'uid-a' }, ctx), (err) => err.exitCode === EXIT.USAGE);
    }
  );
});

test('admin users list：查询参数都拼到 URL 上，输出裁剪成紧凑行', async () => {
  await withAdminServer(
    () => ({ body: { total: 1, items: [{ id: 'u1', account: 'demo', role: 'user', status: 'active', credits: 5, free_credits: 40, task_count: 3, created_at: '2026-11-01', password_hash: 'x' }] } }),
    async ({ ctx, calls }) => {
      const { data } = await executeOperation(op('admin.users.list'), { q: 'demo', page: 2, size: 5 }, ctx);
      assert.equal(calls[0].url, '/api/admin/users?q=demo&page=2&size=5');
      assert.equal(data.total, 1);
      assert.equal(data.users[0].account, 'demo');
      assert.equal(data.users[0].password_hash, undefined, '不许把 password_hash 透出来');
    }
  );
});

test('admin users adjust-credits：账号名能解析成 user id，reason 必填', async () => {
  await withAdminServer(
    (req) => {
      if (req.url.startsWith('/api/admin/users?q=cli-test')) return { body: { total: 1, items: [{ id: 'uid-u', account: 'cli-test', role: 'admin' }] } };
      if (req.url === '/api/admin/users/uid-u/credits') return { body: { credits: 1010, ledger_id: 'led-1', amount: 10 } };
      return { status: 404, body: {} };
    },
    async ({ ctx, calls }) => {
      const { data } = await executeOperation(
        op('admin.users.adjust-credits'),
        { user: 'cli-test', amount: 10, reason: '验收补发' },
        ctx
      );
      assert.equal(data.user_id, 'uid-u');
      assert.equal(data.credits_after, 1010);
      const post = calls.find((c) => c.method === 'POST');
      assert.deepEqual(post.body, { amount: 10, reason: '验收补发' });
    }
  );
});

test('admin users adjust-credits：账号不存在 → 用法错误，不发 POST', async () => {
  await withAdminServer(
    () => ({ body: { total: 0, items: [] } }),
    async ({ ctx, calls }) => {
      await assert.rejects(
        () => executeOperation(op('admin.users.adjust-credits'), { user: 'nobody', amount: 1, reason: 'x' }, ctx),
        (err) => err.exitCode === EXIT.USAGE
      );
      assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
    }
  );
});

test('admin users adjust-credits：余额不足 400 → 退出码 1 且带回业务 code', async () => {
  await withAdminServer(
    (req) => {
      if (req.url.startsWith('/api/admin/users?q=')) return { body: { total: 1, items: [{ id: 'uid-u', account: 'u' }] } };
      return { status: 400, body: { code: 'insufficient_credits', message: '余额不足，当前 3' } };
    },
    async ({ ctx }) => {
      await assert.rejects(
        () => executeOperation(op('admin.users.adjust-credits'), { user: 'u', amount: -50, reason: '扣回' }, ctx),
        (err) => {
          assert.equal(err.exitCode, EXIT.ASSERT);
          assert.equal(err.code, 'insufficient_credits');
          return true;
        }
      );
    }
  );
});

test('admin providers list：输出不含任何 key 明文', async () => {
  await withAdminServer(
    () => ({ body: [{ id: 'p1', name: '火山', kind: 'volcengine', enabled: true, keys: ['sk-secret'], secret: 'zzz' }] }),
    async ({ ctx }) => {
      const { data } = await executeOperation(op('admin.providers.list'), {}, ctx);
      assert.equal(data.count, 1);
      assert.equal(data.providers[0].key_count, 1);
      assert.equal(JSON.stringify(data).includes('sk-secret'), false);
    }
  );
});

test('admin.free-quota.set：PUT 前先 GET 旧值，只发给出的字段', async () => {
  await withAdminServer(
    (req, body) => {
      if (req.url === '/api/admin/free-quota/policy') {
        return { body: req.method === 'PUT' ? { enabled: true, daily_grant: 50, grant_hour: 7 } : { enabled: true, daily_grant: 40, grant_hour: 7 } };
      }
      return { status: 404, body: {} };
    },
    async ({ ctx, calls }) => {
      const { data } = await executeOperation(op('admin.free-quota.set'), { 'daily-grant': 50 }, ctx);
      assert.equal(data.before.daily_grant, 40);
      assert.equal(data.after.daily_grant, 50);
      const put = calls.find((c) => c.method === 'PUT');
      assert.deepEqual(put.body, { daily_grant: 50 });
      assert.equal(calls[0].method, 'GET', '必须先 GET 旧值再改');
    }
  );
});

test('admin.free-quota.set：一个字段都不给 → 用法错误（避免空 PUT）', async () => {
  await withAdminServer(
    () => ({ body: {} }),
    async ({ ctx, calls }) => {
      await assert.rejects(() => executeOperation(op('admin.free-quota.set'), {}, ctx), (err) => err.exitCode === EXIT.USAGE);
      assert.equal(calls.length, 0);
    }
  );
});

test('admin ledger health：带 --rule 走 /health/{rule} 子路径', async () => {
  await withAdminServer(
    (req) => ({ body: { rule: 'balance', ok: true, checked: 12 } }),
    async ({ ctx, calls }) => {
      const { data } = await executeOperation(op('admin.ledger-health'), { rule: 'balance' }, ctx);
      assert.equal(calls[0].url, '/api/admin/ledger/health/balance');
      assert.equal(data.report.ok, true);
    }
  );
});

test('admin 读命令的路径全部是真实路由（能力表里不许有编造的路径）', () => {
  const expected = {
    'admin.users.list': '/api/admin/users',
    'admin.dashboard': '/api/admin/dashboard/summary',
    'admin.overview': '/api/admin/overview',
    'admin.usage': '/api/admin/usage',
    'admin.tasks': '/api/admin/console/tasks',
    'admin.ledger': '/api/admin/console/ledger',
    'admin.free-quota.get': '/api/admin/free-quota/policy',
  };
  for (const [name, path] of Object.entries(expected)) {
    assert.equal(op(name).http.path, path, name);
  }
});
