import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXIT,
  CliError,
  buildQuery,
  encodePath,
  requestJson,
  uploadFile,
  downloadBinary,
  collectSse,
  makeRouteOp,
  guessMimeType,
} from '../transport.mjs';
import { executeOperation } from '../operations.mjs';
import { schemaFor } from '../mcp.mjs';
import { operationRoutes } from '../coverage.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIR = path.resolve(HERE, '..');

async function withRawServer(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const record = { method: req.method, url: req.url, headers: req.headers, rawBody };
    requests.push(record);
    await handler(record, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await fn({ baseUrl: `http://127.0.0.1:${port}`, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('buildQuery 与 encodePath：过滤空值保留 0/false，支持 kebab/snake 路径参数', () => {
  const qs = buildQuery({ page: 1, offset: 0, active: false, empty: '', skip: null, undef: undefined, tag: ['a', 'b'] });
  assert.equal(qs.toString(), 'page=1&offset=0&active=false&tag=a&tag=b');
  assert.equal(encodePath('/api/items/{item_id}/sub/{sub_id}', { item_id: 'a/b', 'sub-id': 'c d' }), '/api/items/a%2Fb/sub/c%20d');
  assert.throws(() => encodePath('/api/items/{item_id}', {}), /缺少路径参数 item_id/);
});

test('requestJson：成功返回 JSON，失败按状态码映射退出码', async () => {
  await withRawServer(
    (req, res) => {
      if (req.url === '/api/ping') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ pong: true }));
        return;
      }
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'bad_req', message: '参数不对' }));
    },
    async ({ baseUrl }) => {
      const ctx = { baseUrl, token: 'tk', fetch };
      const ok = await requestJson(ctx, { method: 'GET', path: '/api/ping' });
      assert.deepEqual(ok, { pong: true });
      await assert.rejects(
        () => requestJson(ctx, { method: 'POST', path: '/api/fail', body: { a: 1 } }),
        (err) => err instanceof CliError && err.exitCode === EXIT.ASSERT && err.code === 'bad_req'
      );
    }
  );
});

test('uploadFile：发送 multipart/form-data（文件名、内容、附带字段与 Bearer）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-up-'));
  const sample = path.join(tmpDir, 'pic.png');
  fs.writeFileSync(sample, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  try {
    await withRawServer(
      (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            ct: req.headers['content-type'],
            auth: req.headers.authorization,
            body_preview: req.rawBody.toString('latin1'),
          })
        );
      },
      async ({ baseUrl }) => {
        const res = await uploadFile(
          { baseUrl, token: 'hb_test', fetch },
          { path: '/api/upload/image', filePath: sample, fields: { tag: 'hero' } }
        );
        assert.equal(res.ok, true);
        assert.equal(res.auth, 'Bearer hb_test');
        assert.match(res.ct, /^multipart\/form-data; boundary=/);
        assert.ok(res.body_preview.includes('filename="pic.png"'));
        assert.ok(res.body_preview.includes('name="tag"'));
        assert.ok(res.body_preview.includes('hero'));
      }
    );
    await assert.rejects(
      () => uploadFile({ baseUrl: 'http://127.0.0.1:1', fetch }, { path: '/api/upload/image', filePath: path.join(tmpDir, 'missing.png') }),
      /读不到上传文件/
    );
    assert.equal(guessMimeType('a.webp'), 'image/webp');
    assert.equal(guessMimeType('a.unknownext'), 'application/octet-stream');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('downloadBinary：支持 --out 落盘、省略返回 base64 与 POST JSON 导出头', async () => {
  const payload = Buffer.from('PK\x03\x04dummy-zip-bytes');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-dl-'));
  const outFile = path.join(tmpDir, 'nested', 'out.zip');
  try {
    await withRawServer(
      (req, res) => {
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-disposition': 'attachment; filename="export.zip"',
          'x-exported-count': '3',
          'x-skipped-count': '1',
        });
        res.end(payload);
      },
      async ({ baseUrl, requests }) => {
        const ctx = { baseUrl, token: 'tk', fetch };
        const saved = await downloadBinary(ctx, {
          method: 'POST',
          path: '/api/export/zip',
          body: { items: [{ asset_id: 'a1' }] },
          outPath: outFile,
        });
        assert.equal(saved.ok, true);
        assert.equal(saved.saved, true);
        assert.equal(saved.bytes, payload.length);
        assert.equal(saved.exported_count, '3');
        assert.equal(saved.skipped_count, '1');
        assert.deepEqual(fs.readFileSync(outFile), payload);
        assert.equal(requests[0].method, 'POST');
        assert.deepEqual(JSON.parse(requests[0].rawBody.toString('utf8')), { items: [{ asset_id: 'a1' }] });

        const inline = await downloadBinary(ctx, { method: 'GET', path: '/api/assets/a1' });
        assert.equal(inline.saved, false);
        assert.equal(inline.base64, payload.toString('base64'));
        assert.equal(inline.bytes, payload.length);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectSse：分片解析 SSE 事件流与文本拼接，并处理 error 事件与超时', async () => {
  await withRawServer(
    async (req, res) => {
      if (req.url === '/api/stream/ok') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': keepalive\n\n');
        res.write('event: delta\ndata: {"text":"你好"}\n\n');
        await new Promise((r) => setTimeout(r, 15));
        res.write('event: delta\ndata: {"text":"世界"}\n\n');
        res.write('event: done\ndata: {"reply":"你好世界","proposal":null}\n\n');
        res.end();
        return;
      }
      if (req.url === '/api/stream/err') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: error\ndata: {"code":"agent_error","message":"模型超时"}\n\n');
        res.end();
        return;
      }
      // 慢流用于测超时
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: delta\ndata: {"text":"half"}\n\n');
      setTimeout(() => res.end(), 500);
    },
    async ({ baseUrl }) => {
      const ctx = { baseUrl, token: 'tk', fetch };
      const ok = await collectSse(ctx, { method: 'POST', path: '/api/stream/ok', body: { message: 'hi' } });
      assert.equal(ok.ok, true);
      assert.equal(ok.text, '你好世界');
      assert.equal(ok.events.length, 3);
      assert.deepEqual(ok.done, { reply: '你好世界', proposal: null });

      const err = await collectSse(ctx, { method: 'POST', path: '/api/stream/err', body: {} });
      assert.equal(err.ok, false);
      assert.equal(err.error.code, 'agent_error');

      await assert.rejects(
        () => collectSse(ctx, { method: 'POST', path: '/api/stream/slow', body: {}, timeoutMs: 40 }),
        (e) => e instanceof CliError && e.code === 'network_error' && /请求超时/.test(e.message)
      );
    }
  );
});

test('makeRouteOp：支持 json/binary/multipart/sse 四种模式并生成合规 Schema 与 HTTP 元数据', async () => {
  const jsonOp = makeRouteOp({
    name: 'demo.items.create',
    cli: 'demo items create',
    method: 'POST',
    path: '/api/demo/{bucket}/items',
    summary: '创建条目',
    scope: 'write',
    danger: true,
    args: [{ name: 'bucket', type: 'string', required: true, desc: '桶名' }],
    options: [
      { name: 'page-size', type: 'int', desc: '分页' },
      { name: 'title', type: 'string', required: true, desc: '标题' },
    ],
    query: ['page-size'],
    body: ['title'],
  });

  assert.equal(jsonOp.mcp, 'huabu_demo_items_create');
  assert.equal(jsonOp.domain, 'demo');
  assert.deepEqual(operationRoutes(jsonOp), [{ method: 'POST', path: '/api/demo/{bucket}/items' }]);
  const schema = schemaFor(jsonOp);
  assert.equal(schema.properties.yes.type, 'boolean');
  assert.deepEqual(schema.required, ['bucket', 'title']);

  const binOp = makeRouteOp({
    name: 'demo.bin',
    cli: 'demo bin',
    method: 'GET',
    path: '/api/demo/file/{id}',
    mode: 'binary',
    args: [{ name: 'id', type: 'string', required: true }],
  });
  assert.ok(binOp.options.some((o) => o.name === 'out'), 'binary 模式自动追加 --out 选项');
  assert.deepEqual(operationRoutes(binOp), [{ method: 'GET', path: '/api/demo/file/{id}' }]);

  await withRawServer(
    (req, res) => {
      if (req.url.startsWith('/api/demo/b1/items')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ url: req.url, body: JSON.parse(req.rawBody.toString('utf8')) }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(Buffer.from('abc'));
    },
    async ({ baseUrl }) => {
      const ctx = { baseUrl, token: 'tk', fetch };
      const r1 = await executeOperation(jsonOp, { bucket: 'b1', 'page-size': 10, title: 'hello' }, ctx);
      assert.equal(r1.exitCode, EXIT.OK);
      assert.equal(r1.data.url, '/api/demo/b1/items?page_size=10');
      assert.deepEqual(r1.data.body, { title: 'hello' });

      const r2 = await executeOperation(binOp, { id: '42' }, ctx);
      assert.equal(r2.exitCode, EXIT.OK);
      assert.equal(r2.data.base64, Buffer.from('abc').toString('base64'));
    }
  );
});

test('隔离红线：transport.mjs 与用户域模块不含任何禁用词', () => {
  const forbidden = new RegExp(
    `${String.fromCharCode(97, 100, 109, 105, 110)}|${String.fromCharCode(99, 111, 118, 101, 114, 97, 103, 101)}`,
    'i'
  );
  for (const rel of ['transport.mjs', 'domains/user-creation.mjs', 'domains/user-community.mjs']) {
    const src = fs.readFileSync(path.join(CLI_DIR, rel), 'utf8');
    const match = forbidden.exec(src);
    assert.equal(match, null, `${rel} 命中了禁用词：${match?.[0]}`);
  }
});
