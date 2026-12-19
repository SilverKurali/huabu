import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { EXIT, OPERATIONS, executeOperation } from '../operations.mjs';

const op = (name) => OPERATIONS.find((o) => o.name === name);

/** run 家族假服务端：可编排每个节点的 generate 结果、任务状态序列。 */
async function withRunServer(handlers, fn) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    calls.push({ method: req.method, url: req.url, body: raw ? JSON.parse(raw) : null });
    const reply = handlers(req, raw ? JSON.parse(raw) : null, calls) || {};
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const ctx = { baseUrl: `http://127.0.0.1:${port}`, token: 'tk', fetch };
  try {
    return await fn({ ctx, calls, baseUrl: `http://127.0.0.1:${port}` });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const canvasState = (nodes) => ({
  canvas_id: 'c1',
  name: '画布 1',
  version: 4,
  viewport: {},
  nodes,
  edges: [],
  groups: [],
});

const node = (id, kind, params) => ({
  id,
  kind,
  title: '',
  x: 0,
  y: 0,
  status: 'idle',
  params,
  asset_id: null,
  task_id: null,
  billing: null,
});

test('run.start / run.cancel 在能力表里是 danger + charge/write（策略层要能拦）', () => {
  assert.equal(op('run.start').danger, true);
  assert.equal(op('run.start').scope, 'charge');
  assert.equal(op('run.cancel').danger, true);
  assert.equal(op('run.status').danger, false);
  assert.equal(op('run.wait').danger, false);
  assert.equal(op('run.status').scope, 'read');
});

test('run.start：不给 --nodes / --all 直接拒绝（不做隐式全画布扣费）', async () => {
  await withRunServer(
    () => ({ status: 200, body: canvasState([node('n1', 'image', { model_id: 'm1', prompt: 'x' })]) }),
    async ({ ctx, calls }) => {
      await assert.rejects(() => executeOperation(op('run.start'), { canvas_id: 'c1' }, ctx), (err) => {
        assert.equal(err.exitCode, EXIT.USAGE);
        assert.match(err.message, /必须显式给 --nodes/);
        return true;
      });
      assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
    }
  );
});

test('run.start --dry-run：只 GET 画布，一个生成请求都不发', async () => {
  await withRunServer(
    () => ({ status: 200, body: canvasState([node('n1', 'image', { model_id: 'm1', prompt: '霓虹', ratio: '16:9' })]) }),
    async ({ ctx, calls }) => {
      const { data, exitCode } = await executeOperation(
        op('run.start'),
        { canvas_id: 'c1', nodes: ['n1'], 'dry-run': true },
        ctx
      );
      assert.equal(exitCode, EXIT.OK);
      assert.equal(data.dry_run, true);
      assert.equal(data.planned.length, 1);
      assert.equal(data.planned[0].path, '/api/nodes/n1/generate');
      assert.equal(data.planned[0].body.model_id, 'm1');
      assert.equal(data.planned[0].body.prompt, '霓虹');
      assert.equal(calls.filter((c) => c.method === 'POST').length, 0, 'dry-run 不许发 POST');
    }
  );
});

test('run.start --dry-run：节点缺 model_id / 空提示词时列出 problems 且退出码 1', async () => {
  await withRunServer(
    () => ({
      status: 200,
      body: canvasState([node('n1', 'image', { prompt: 'x' }), node('n2', 'text', { model_id: 'm2', prompt: '' })]),
    }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(
        op('run.start'),
        { canvas_id: 'c1', nodes: ['n1', 'n2'], 'dry-run': true },
        ctx
      );
      assert.equal(exitCode, EXIT.ASSERT);
      assert.deepEqual(
        data.problems.map((p) => p.error),
        ['missing_model_id', 'empty_input']
      );
      assert.equal(data.planned.length, 0);
    }
  );
});

test('run.start：非 dry-run 且参数不全 → 用法错误，一个请求都不发（不许跑一半扣一半）', async () => {
  await withRunServer(
    () => ({ status: 200, body: canvasState([node('n1', 'image', { prompt: 'x' })]) }),
    async ({ ctx, calls }) => {
      await assert.rejects(
        () => executeOperation(op('run.start'), { canvas_id: 'c1', nodes: ['n1'], 'model-id': undefined }, ctx),
        (err) => err.exitCode === EXIT.USAGE
      );
      assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
    }
  );
});

test('run.start：逐节点提交，成功的回 task_id，失败的把服务端 code 带回来，退出码 1', async () => {
  await withRunServer(
    (req) => {
      if (req.url === '/api/nodes/n1/generate') {
        return { status: 200, body: { task_id: 't1', wallet: 'free', credit_cost: 5, credits_left: 100, free_credits_left: 35 } };
      }
      if (req.url === '/api/nodes/n2/generate') {
        return { status: 400, body: { code: 'empty_input', message: '提示词和引用素材不能都为空' } };
      }
      if (req.url === '/api/canvases/c1') {
        return {
          status: 200,
          body: canvasState([
            node('n1', 'image', { model_id: 'm1', prompt: 'a' }),
            node('n2', 'image', { model_id: 'm1', prompt: 'b' }),
          ]),
        };
      }
      return { status: 404, body: { detail: 'Not Found' } };
    },
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('run.start'), { canvas_id: 'c1', nodes: ['n1', 'n2'] }, ctx);
      assert.equal(exitCode, EXIT.ASSERT);
      assert.equal(data.submitted, 1);
      assert.equal(data.failed, 1);
      assert.equal(data.nodes[0].task_id, 't1');
      assert.equal(data.nodes[1].error, 'empty_input');
    }
  );
});

test('run.start --all：按 --max-nodes 截断', async () => {
  await withRunServer(
    () => ({
      status: 200,
      body: canvasState([
        node('n1', 'image', { model_id: 'm', prompt: 'p' }),
        node('n2', 'image', { model_id: 'm', prompt: 'p' }),
        node('n3', 'image', { model_id: 'm', prompt: 'p' }),
      ]),
    }),
    async ({ ctx }) => {
      const { data } = await executeOperation(
        op('run.start'),
        { canvas_id: 'c1', all: true, 'max-nodes': 2, 'dry-run': true },
        ctx
      );
      assert.deepEqual(data.planned.map((p) => p.node_id), ['n1', 'n2']);
    }
  );
});

test('run.status：把 TaskOut 折成紧凑字段', async () => {
  await withRunServer(
    () => ({ status: 200, body: { id: 't1', status: 'running', credit_cost: 0, wallet: 'paid' } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('run.status'), { task_id: 't1' }, ctx);
      assert.equal(exitCode, EXIT.OK);
      assert.equal(data.status, 'running');
      assert.equal(data.task_id, 't1');
      assert.equal(data.wallet, 'paid');
    }
  );
});

test('run.wait：任务成功 → ok=true 退出码 0', async () => {
  let hits = 0;
  await withRunServer(
    () => {
      hits += 1;
      return { status: 200, body: hits < 2 ? { id: 't1', status: 'pending' } : { id: 't1', status: 'succeeded', asset_id: 'a1', credit_cost: 7 } };
    },
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('run.wait'), { task_id: 't1', timeout: 5, interval: 0.2 }, ctx);
      assert.equal(exitCode, EXIT.OK);
      assert.equal(data.ok, true);
      assert.equal(data.status, 'succeeded');
      assert.equal(data.asset_id, 'a1');
      assert.equal(data.polls, 2);
    }
  );
});

test('run.wait：任务失败 → ok=false 退出码 1，带回 error_code', async () => {
  await withRunServer(
    () => ({ status: 200, body: { id: 't1', status: 'failed', error_code: 'upstream_error', error_message: '上游超时' } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('run.wait'), { task_id: 't1', timeout: 5, interval: 0.2 }, ctx);
      assert.equal(exitCode, EXIT.ASSERT);
      assert.equal(data.ok, false);
      assert.equal(data.error_code, 'upstream_error');
    }
  );
});

test('run.wait：超时 → code=timeout 退出码 1，不假装成功', async () => {
  await withRunServer(
    () => ({ status: 200, body: { id: 't1', status: 'running' } }),
    async ({ ctx }) => {
      const { data, exitCode } = await executeOperation(op('run.wait'), { task_id: 't1', timeout: 1, interval: 0.2 }, ctx);
      assert.equal(exitCode, EXIT.ASSERT);
      assert.equal(data.code, 'timeout');
      assert.equal(data.status, 'running');
    }
  );
});

test('run.cancel：已终态 409 → 退出码 4（冲突语义，脚本能分辨）', async () => {
  await withRunServer(
    () => ({ status: 409, body: { code: 'task_not_cancellable', message: '任务已结束，无法取消' } }),
    async ({ ctx }) => {
      await assert.rejects(() => executeOperation(op('run.cancel'), { task_id: 't1' }, ctx), (err) => {
        assert.equal(err.exitCode, EXIT.CONFLICT);
        assert.equal(err.code, 'task_not_cancellable');
        return true;
      });
    }
  );
});
