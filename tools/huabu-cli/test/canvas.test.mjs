import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import {
  EXIT,
  OPERATIONS,
  toStateIn,
  readCanvasState,
  mutateCanvas,
  executeOperation,
  KNOWN_NODE_KINDS,
} from '../operations.mjs';

/**
 * 画布假服务端：内存里维护一块画布，支持 GET/PUT，
 * 并可用 bump() 模拟「另一个窗口」改数据（推进 version）。
 */
async function withCanvasServer(fn, initial = {}) {
  const state = {
    canvas_id: 'c1',
    name: '画布 1',
    version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [],
    edges: [],
    groups: [],
    ...initial,
  };
  const calls = [];
  let putCount = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, url: req.url, body });

    if (req.method === 'GET' && req.url === `/api/canvases/${state.canvas_id}`) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }
    if (req.method === 'PUT' && req.url === `/api/canvases/${state.canvas_id}`) {
      putCount += 1;
      if (body.version !== state.version) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'canvas_conflict', message: `当前版本 ${state.version}，你提交的是 ${body.version}` }));
        return;
      }
      state.version += 1;
      state.viewport = body.viewport;
      state.nodes = body.nodes.map((n) => ({ ...n, task_id: null, billing: null }));
      state.edges = body.edges;
      state.groups = body.groups;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(state));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Not Found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const helper = {
    baseUrl: `http://127.0.0.1:${port}`,
    ctx: { baseUrl: `http://127.0.0.1:${port}`, token: 'tk', fetch },
    state,
    calls,
    puts: () => putCount,
    bump(delta = 1) {
      state.version += delta;
    },
  };
  try {
    return await fn(helper);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const nodeAddOp = OPERATIONS.find((op) => op.name === 'node.add');
const nodeDeleteOp = OPERATIONS.find((op) => op.name === 'node.delete');
const nodeConnectOp = OPERATIONS.find((op) => op.name === 'node.connect');
const canvasSaveOp = OPERATIONS.find((op) => op.name === 'canvas.save');

test('toStateIn：只保留 NodeIn/EdgeIn/GroupIn 认识的字段，去掉 NodeOut 的只读字段', () => {
  const state = toStateIn({
    version: 7,
    viewport: { x: 1 },
    nodes: [{ id: 'n1', kind: 'text', x: 2, y: 3, params: { prompt: 'p' }, task_id: 't', billing: { credit_cost: 3 } }],
    edges: [{ id: 'e1', source: 'n1', target: 'n2', extra: 1 }],
    groups: [{ id: 'g1', name: '组', member_ids: ['n1'], extra: 2 }],
  });
  assert.deepEqual(state.nodes[0], {
    id: 'n1',
    kind: 'text',
    title: '',
    x: 2,
    y: 3,
    status: 'idle',
    params: { prompt: 'p' },
    asset_id: null,
  });
  assert.deepEqual(state.edges[0], { id: 'e1', source: 'n1', target: 'n2' });
  assert.deepEqual(state.groups[0], { id: 'g1', name: '组', x: 0, y: 0, w: 0, h: 0, member_ids: ['n1'] });
  assert.equal(state.version, 7);
});

test('readCanvasState：服务端没有 version 字段时报 bad_canvas_payload（不静默）', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ canvas_id: 'c1', nodes: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      () => readCanvasState({ baseUrl: `http://127.0.0.1:${port}`, token: 't', fetch }, 'c1'),
      (err) => err.code === 'bad_canvas_payload'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mutateCanvas：正常路径 = 两次 GET + 一次 PUT，version 前进一格', async () => {
  await withCanvasServer(async ({ ctx, state, puts, calls }) => {
    const result = await mutateCanvas(ctx, 'c1', (s) => {
      s.nodes.push({ id: 'n1', kind: 'text', title: '', x: 0, y: 0, status: 'idle', params: {}, asset_id: null });
      return { changed: true, info: { node_id: 'n1' } };
    });
    assert.equal(result.data.changed, true);
    assert.equal(result.data.version_before, 1);
    assert.equal(result.data.version_after, 2);
    assert.equal(state.version, 2);
    assert.equal(state.nodes.length, 1);
    assert.equal(puts(), 1);
    const gets = calls.filter((c) => c.method === 'GET').length;
    assert.equal(gets, 2, '写前必须再 GET 一次做乐观校验');
  });
});

test('mutateCanvas：两次 GET 之间被别人改过 → 409/退出码 4 且一个 PUT 都不发', async () => {
  await withCanvasServer(async ({ ctx, puts, bump }) => {
    await assert.rejects(
      () =>
        mutateCanvas(ctx, 'c1', (s) => {
          // 第一个 GET 之后、确认 GET 之前，另一个窗口写了一次
          bump();
          s.nodes.push({ id: 'n1', kind: 'text' });
          return { changed: true, info: {} };
        }),
      (err) => {
        assert.equal(err.exitCode, EXIT.CONFLICT);
        assert.equal(err.code, 'conflict');
        assert.match(err.message, /冲突/);
        return true;
      }
    );
    assert.equal(puts(), 0, '冲突时绝不能写');
  });
});

test('mutateCanvas：changed=false 时只读不写（幂等动作不留版本垃圾）', async () => {
  await withCanvasServer(async ({ ctx, puts }) => {
    const result = await mutateCanvas(ctx, 'c1', () => ({ changed: false, info: { skipped: 'duplicate_edge' } }));
    assert.equal(result.data.changed, false);
    assert.equal(result.data.version, 1);
    assert.equal(puts(), 0);
  });
});

test('node.add：未知品类在本地就被挡（不往库里塞脏 kind）', async () => {
  await withCanvasServer(async ({ ctx, puts }) => {
    await assert.rejects(
      () => executeOperation(nodeAddOp, { canvas_id: 'c1', kind: 'nosuchkind' }, ctx),
      (err) => {
        assert.equal(err.exitCode, EXIT.USAGE);
        assert.match(err.message, /未知节点品类/);
        return true;
      }
    );
    assert.equal(puts(), 0);
  });
});

test('node.add：写进 params.prompt / model_id，并回吐新节点 id', async () => {
  await withCanvasServer(async ({ ctx, state }) => {
    const { data } = await executeOperation(
      nodeAddOp,
      { canvas_id: 'c1', kind: 'image', title: '镜头', x: 5, y: 6, prompt: '霓虹', 'model-id': 'm-1' },
      ctx
    );
    assert.equal(data.changed, true);
    const node = state.nodes[0];
    assert.equal(node.kind, 'image');
    assert.equal(node.title, '镜头');
    assert.equal(node.x, 5);
    assert.deepEqual(node.params, { prompt: '霓虹', model_id: 'm-1' });
    assert.equal(data.node_id, node.id);
  });
});

test('node.add：指定 id 撞车时报用法错误', async () => {
  await withCanvasServer(
    async ({ ctx }) => {
      await assert.rejects(
        () => executeOperation(nodeAddOp, { canvas_id: 'c1', kind: 'text', id: 'dup' }, ctx),
        /节点 id 已存在/
      );
    },
    { nodes: [{ id: 'dup', kind: 'text', title: '', x: 0, y: 0, status: 'idle', params: {}, asset_id: null }] }
  );
});

test('node.connect：校验两端存在、拒绝自环，重复边幂等不写', async () => {
  const seed = {
    nodes: [
      { id: 'a', kind: 'text', title: '', x: 0, y: 0, status: 'idle', params: {}, asset_id: null },
      { id: 'b', kind: 'image', title: '', x: 0, y: 0, status: 'idle', params: {}, asset_id: null },
    ],
  };
  await withCanvasServer(async ({ ctx, state, puts }) => {
    const { data } = await executeOperation(nodeConnectOp, { canvas_id: 'c1', from: 'a', to: 'b' }, ctx);
    assert.equal(data.changed, true);
    assert.equal(state.edges.length, 1);
    const again = await executeOperation(nodeConnectOp, { canvas_id: 'c1', from: 'a', to: 'b' }, ctx);
    assert.equal(again.data.changed, false);
    assert.equal(again.data.skipped, 'duplicate_edge');
    assert.equal(puts(), 1);
    await assert.rejects(
      () => executeOperation(nodeConnectOp, { canvas_id: 'c1', from: 'a', to: 'a' }, ctx),
      /不能把节点连到自己/
    );
    await assert.rejects(
      () => executeOperation(nodeConnectOp, { canvas_id: 'c1', from: 'a', to: 'zzz' }, ctx),
      /下游节点不存在/
    );
  }, seed);
});

test('node.delete：连带删掉挂它的边', async () => {
  await withCanvasServer(
    async ({ ctx, state }) => {
      const { data } = await executeOperation(nodeDeleteOp, { canvas_id: 'c1', node_id: 'a' }, ctx);
      assert.equal(data.removed_edges, 1);
      assert.equal(state.nodes.length, 1);
      assert.equal(state.edges.length, 0);
    },
    {
      nodes: [
        { id: 'a', kind: 'text', title: '', x: 0, y: 0, status: 'idle', params: {}, asset_id: null },
        { id: 'b', kind: 'image', title: '', x: 0, y: 0, status: 'idle', params: {}, asset_id: null },
      ],
      edges: [{ id: 'e1', source: 'a', target: 'b' }],
    }
  );
});

test('canvas.save：本地版本落后 → 退出码 4，且不 PUT', async () => {
  await withCanvasServer(async ({ ctx, puts, bump }) => {
    const doc = { version: 1, viewport: {}, nodes: [], edges: [], groups: [] };
    bump(); // 服务端已经到 2
    await assert.rejects(
      () => executeOperation(canvasSaveOp, { canvas_id: 'c1' }, { ...ctx, readStdin: async () => JSON.stringify(doc) }),
      (err) => {
        assert.equal(err.exitCode, EXIT.CONFLICT);
        assert.match(err.message, /本地文档基于 version=1/);
        return true;
      }
    );
    assert.equal(puts(), 0);
  });
});

test('canvas.save：版本一致 → 写回成功并回吐前后版本号', async () => {
  await withCanvasServer(async ({ ctx, puts }) => {
    const doc = {
      version: 1,
      viewport: { x: 9, y: 9, zoom: 2 },
      nodes: [{ id: 'n1', kind: 'text', title: '', x: 0, y: 0, status: 'idle', params: { prompt: 'x' }, asset_id: null }],
      edges: [],
      groups: [],
    };
    const { data } = await executeOperation(
      canvasSaveOp,
      { canvas_id: 'c1' },
      { ...ctx, readStdin: async () => JSON.stringify(doc) }
    );
    assert.equal(data.version_before, 1);
    assert.equal(data.version_after, 2);
    assert.equal(data.nodes, 1);
    assert.equal(puts(), 1);
  });
});

test('canvas.save：输入没有 version 直接拒绝（乐观锁必须知道基准版本）', async () => {
  await withCanvasServer(async ({ ctx, puts }) => {
    await assert.rejects(
      () => executeOperation(canvasSaveOp, { canvas_id: 'c1' }, { ...ctx, readStdin: async () => JSON.stringify({ nodes: [] }) }),
      /缺少数字型 version/
    );
    assert.equal(puts(), 0);
  });
});

test('canvas.save：非法 JSON 报用法错误而不是崩溃', async () => {
  await withCanvasServer(async ({ ctx }) => {
    await assert.rejects(
      () => executeOperation(canvasSaveOp, { canvas_id: 'c1' }, { ...ctx, readStdin: async () => '{not json' }),
      /不是合法 JSON/
    );
  });
});

test('KNOWN_NODE_KINDS：与服务端通道表对齐（9 个品类）', () => {
  assert.deepEqual(KNOWN_NODE_KINDS.slice().sort(), [
    'audio',
    'character',
    'director',
    'edit',
    'image',
    'script',
    'text',
    'transcribe',
    'video',
  ]);
});
