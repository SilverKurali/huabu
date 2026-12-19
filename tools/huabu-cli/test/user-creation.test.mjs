import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { USER_CREATION_OPERATIONS } from '../domains/user-creation.mjs';
import { EXIT, OPERATIONS, executeOperation } from '../operations.mjs';
import { main as cliMain } from '../huabu.mjs';
import { handleMessage, schemaFor } from '../mcp.mjs';
import { operationRoutes, readCliRoutes, routeKey } from '../coverage.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIR = path.resolve(HERE, '..');

const ALLOWED_NAMESPACES = new Set([
  'project',
  'canvas',
  'snapshot',
  'recycle',
  'run',
  'operator',
  'prompt',
  'agent',
  'skill',
  'upload',
  'media',
  'library',
  'export',
]);

const CLI_GLOBAL_OPTIONS = new Set(['base-url', 'token', 'pretty', 'timeout', 'yes', 'help', 'verbose']);

/** 本切片（user-creation）必须 1-to-1 覆盖的 52 条权威路由清单。 */
const EXPECTED_SLICE_ROUTES = [
  'POST /api/agent/asset/delete',
  'POST /api/agent/asset/restore',
  'POST /api/agent/chat',
  'POST /api/agent/storyboard',
  'POST /api/assets/text',
  'GET /api/assets/*',
  'GET /api/canvases/*/snapshots',
  'POST /api/canvases/*/snapshots',
  'POST /api/canvases/*/snapshots/*/restore',
  'POST /api/export/projects/*/export',
  'POST /api/export/zip',
  'POST /api/library/batch-delete',
  'POST /api/library/batch-tags',
  'GET /api/library/catalog',
  'GET /api/library/tags',
  'POST /api/library/validate-assets',
  'DELETE /api/library/*',
  'POST /api/library/*/rate',
  'PATCH /api/library/*/rename',
  'PUT /api/library/*/tags',
  'POST /api/media/audio/*/separate',
  'POST /api/media/image/*/edit',
  'POST /api/media/video/*/edit',
  'GET /api/models',
  'POST /api/nodes/*/operate',
  'GET /api/operators',
  'DELETE /api/projects/*',
  'GET /api/projects/*/canvas',
  'GET /api/projects/*/collaborators',
  'POST /api/projects/*/collaborators',
  'DELETE /api/projects/*/collaborators/*',
  'POST /api/projects/*/copy',
  'PUT /api/projects/*/folder',
  'GET /api/projects/*/overview',
  'GET /api/projects/*/pending-nodes',
  'DELETE /api/projects/*/share',
  'POST /api/projects/*/share',
  'POST /api/prompt/analyze-shot',
  'POST /api/prompt/clip-plan',
  'POST /api/prompt/describe-image',
  'POST /api/prompt/expand-script',
  'POST /api/prompt/optimize',
  'GET /api/recycle',
  'POST /api/recycle/canvases/*/restore',
  'POST /api/recycle/projects/*/restore',
  'GET /api/skills',
  'GET /api/skills/*',
  'POST /api/upload/assets/*/clip',
  'POST /api/upload/audio',
  'POST /api/upload/document',
  'POST /api/upload/image',
  'POST /api/upload/video',
];

async function withMockServer(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    let jsonBody = null;
    if (req.headers['content-type']?.includes('application/json') && rawBody.length) {
      try {
        jsonBody = JSON.parse(rawBody.toString('utf8'));
      } catch {
        /* 保留 null 给断言侧检查 */
      }
    }
    const record = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
      jsonBody,
    };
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

async function runCli(argv, extraEnv = {}) {
  let stdout = '';
  let stderr = '';
  const code = await cliMain(argv, {
    env: { ...process.env, HUABU_TOKEN: 'tk_test', ...extraEnv },
    out: (s) => {
      stdout += s;
    },
    err: (s) => {
      stderr += s;
    },
  });
  return { code, stdout, stderr };
}

test('user-creation 精确包含 52 条能力且已全部挂入 OPERATIONS', () => {
  assert.equal(USER_CREATION_OPERATIONS.length, 52);
  const allNames = new Set(OPERATIONS.map((o) => o.name));
  for (const op of USER_CREATION_OPERATIONS) {
    assert.ok(allNames.has(op.name), `能力 ${op.name} 未注册进 OPERATIONS`);
  }
});

test('user-creation 与全量 OPERATIONS 零重名（name / cli / mcp），且命名与域严格合规', () => {
  const seenName = new Set();
  const seenCli = new Set();
  const seenMcp = new Set();

  for (const op of OPERATIONS) {
    assert.equal(seenName.has(op.name), false, `重复 name：${op.name}`);
    seenName.add(op.name);
    assert.equal(seenCli.has(op.cli), false, `重复 cli：${op.cli}`);
    seenCli.add(op.cli);
    if (op.mcp) {
      assert.equal(seenMcp.has(op.mcp), false, `重复 mcp：${op.mcp}`);
      seenMcp.add(op.mcp);
    }
  }

  for (const op of USER_CREATION_OPERATIONS) {
    assert.ok(ALLOWED_NAMESPACES.has(op.domain), `越界 domain：${op.name} -> ${op.domain}`);
    const firstWord = op.cli.split(/\s+/)[0];
    assert.ok(ALLOWED_NAMESPACES.has(firstWord), `越界 cli 前缀：${op.cli}`);
    assert.ok(op.cli.split(/\s+/).length <= 4, `cli 词数超过 4：${op.cli}`);
    assert.equal(op.mcp, `huabu_${op.cli.replace(/[ -]/g, '_')}`, `mcp 名未遵循规则：${op.name}`);
    assert.ok(typeof op.summary === 'string' && op.summary.length >= 6, `缺少中文描述：${op.name}`);

    // 确认不会与 CLI 全局选项冲突，且能合法生成 MCP Schema
    for (const opt of op.options || []) {
      assert.equal(CLI_GLOBAL_OPTIONS.has(opt.name), false, `${op.name} 选项 --${opt.name} 与全局选项冲突`);
    }
    const schema = schemaFor(op);
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
  }
});

test('user-creation 与 52 条切片路由严格 1-to-1 对应，且被 coverage 统计识别', () => {
  const actualKeys = USER_CREATION_OPERATIONS.map((op) => {
    const routes = operationRoutes(op);
    assert.equal(routes.length, 1, `${op.name} 应恰好声明 1 条 HTTP 路由`);
    return routeKey(routes[0].method, routes[0].path);
  });

  // 本切片内部无重复路由
  assert.equal(new Set(actualKeys).size, 52, 'user-creation 内部存在重复路由');

  const sortedActual = [...actualKeys].sort();
  const sortedExpected = [...EXPECTED_SLICE_ROUTES].sort();
  assert.deepEqual(sortedActual, sortedExpected);

  // 如果磁盘上有 /tmp/huabu-mcp-slices.json，额外对照一次实时切片清单
  const slicePath = '/tmp/huabu-mcp-slices.json';
  if (fs.existsSync(slicePath)) {
    const dump = JSON.parse(fs.readFileSync(slicePath, 'utf8'));
    const fromDump = dump.slices['user-creation'].routes.map((r) => routeKey(r.method, r.path)).sort();
    assert.deepEqual(sortedActual, fromDump);
  }

  // 验证 coverage.mjs 的 readCliRoutes() 已完整识别 52 条路由
  const cliRouteMap = readCliRoutes(OPERATIONS);
  for (const key of EXPECTED_SLICE_ROUTES) {
    assert.ok(cliRouteMap.has(key), `coverage 未识别路由：${key}`);
  }
});

test('隔离红线：domains/user-creation.mjs 源码绝不含任何禁用词（大小写不敏感）', () => {
  const src = fs.readFileSync(path.join(CLI_DIR, 'domains', 'user-creation.mjs'), 'utf8');
  const forbidden = new RegExp(
    `${String.fromCharCode(97, 100, 109, 105, 110)}|${String.fromCharCode(99, 111, 118, 101, 114, 97, 103, 101)}`,
    'i'
  );
  const hit = forbidden.exec(src);
  assert.equal(hit, null, `domains/user-creation.mjs 命中禁用词：${hit?.[0]}`);
});

test('安全策略：所有 charge 能力均为 danger + --dry-run，所有破坏性写操作均为 danger', () => {
  const chargeOps = USER_CREATION_OPERATIONS.filter((o) => o.scope === 'charge');
  assert.ok(chargeOps.length >= 11, `预期至少 11 条 charge 能力，实际 ${chargeOps.length}`);
  for (const op of chargeOps) {
    assert.equal(op.danger, true, `charge 能力 ${op.name} 必须 danger: true`);
    assert.ok(
      op.options.some((o) => o.name === 'dry-run'),
      `charge 能力 ${op.name} 必须支持 --dry-run`
    );
  }

  const mustDanger = [
    'project.delete',
    'project.collaborator-remove',
    'project.share-close',
    'snapshot.restore',
    'agent.asset-delete',
    'library.delete',
    'library.batch-delete',
    'operator.run',
    'prompt.optimize',
    'prompt.expand-script',
    'prompt.describe-image',
    'prompt.clip-plan',
    'prompt.analyze-shot',
    'agent.chat',
    'agent.storyboard',
    'media.image-edit',
    'media.video-edit',
    'media.audio-separate',
  ];
  for (const name of mustDanger) {
    const op = USER_CREATION_OPERATIONS.find((o) => o.name === name);
    assert.ok(op, `找不到 ${name}`);
    assert.equal(op.danger, true, `${name} 必须标记 danger: true`);
  }
});

test('Mock HTTP：JSON CRUD（project / snapshot / library / skill / recycle / upload.clip）', async () => {
  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          method: req.method,
          url: req.url,
          body: req.jsonBody,
          auth: req.headers.authorization,
        })
      );
    },
    async ({ baseUrl }) => {
      const ctx = { baseUrl, token: 'tk_user', fetch };
      const byName = (name) => USER_CREATION_OPERATIONS.find((o) => o.name === name);

      // POST /api/projects/{project_id}/collaborators
      const r1 = await executeOperation(byName('project.collaborator-add'), { project_id: 'p-1', account: 'alice' }, ctx);
      assert.equal(r1.exitCode, EXIT.OK);
      assert.equal(r1.data.method, 'POST');
      assert.equal(r1.data.url, '/api/projects/p-1/collaborators');
      assert.deepEqual(r1.data.body, { account: 'alice' });
      assert.equal(r1.data.auth, 'Bearer tk_user');

      // PUT /api/projects/{project_id}/folder（通过 CLI 走默认空串与显式值）
      const cliFolder = await runCli(['project', 'folder', 'p-1', '--folder', '短剧A', '--base-url', baseUrl]);
      assert.equal(cliFolder.code, EXIT.OK);
      const folderJson = JSON.parse(cliFolder.stdout);
      assert.equal(folderJson.method, 'PUT');
      assert.equal(folderJson.url, '/api/projects/p-1/folder');
      assert.deepEqual(folderJson.body, { folder: '短剧A' });

      // GET /api/library/catalog?kind=image&q=hero&tag=角色&page=2&page_size=12
      const cliCat = await runCli([
        'library',
        'catalog',
        '--kind',
        'image',
        '--q',
        'hero',
        '--tag',
        '角色',
        '--page',
        '2',
        '--page-size',
        '12',
        '--base-url',
        baseUrl,
      ]);
      assert.equal(cliCat.code, EXIT.OK);
      const catJson = JSON.parse(cliCat.stdout);
      assert.equal(catJson.method, 'GET');
      assert.equal(catJson.url, '/api/library/catalog?kind=image&q=hero&tag=%E8%A7%92%E8%89%B2&page=2&page_size=12');

      // PATCH /api/library/{asset_id}/rename
      const cliRename = await runCli(['library', 'rename', 'a-9', '--filename', '镜头01.png', '--base-url', baseUrl]);
      assert.equal(cliRename.code, EXIT.OK);
      const renameJson = JSON.parse(cliRename.stdout);
      assert.equal(renameJson.method, 'PATCH');
      assert.equal(renameJson.url, '/api/library/a-9/rename');
      assert.deepEqual(renameJson.body, { filename: '镜头01.png' });

      // PUT /api/library/{asset_id}/tags（省略 --tags 默认传空数组清空标签）
      const cliTags = await runCli(['library', 'set-tags', 'a-9', '--base-url', baseUrl]);
      assert.equal(cliTags.code, EXIT.OK);
      assert.deepEqual(JSON.parse(cliTags.stdout).body, { tags: [] });

      // POST /api/library/batch-tags（csv 转数组）
      const cliBatchTags = await runCli([
        'library',
        'batch-tags',
        '--asset-ids',
        'a1,a2',
        '--tags',
        '分镜,女主',
        '--base-url',
        baseUrl,
      ]);
      assert.equal(cliBatchTags.code, EXIT.OK);
      assert.deepEqual(JSON.parse(cliBatchTags.stdout).body, {
        asset_ids: ['a1', 'a2'],
        tags: ['分镜', '女主'],
      });

      // POST /api/canvases/{canvas_id}/snapshots（省略 --name 默认传 ""）
      const cliSnap = await runCli(['snapshot', 'save', 'c-1', '--base-url', baseUrl]);
      assert.equal(cliSnap.code, EXIT.OK);
      assert.equal(JSON.parse(cliSnap.stdout).url, '/api/canvases/c-1/snapshots');
      assert.deepEqual(JSON.parse(cliSnap.stdout).body, { name: '' });

      // GET /api/skills + GET /api/skills/{skill_id}
      const cliSkills = await runCli([
        'skill',
        'list',
        '--q',
        '分镜',
        '--source',
        'toonflow',
        '--page-size',
        '10',
        '--base-url',
        baseUrl,
      ]);
      assert.equal(cliSkills.code, EXIT.OK);
      assert.equal(
        JSON.parse(cliSkills.stdout).url,
        '/api/skills?q=%E5%88%86%E9%95%9C&source=toonflow&page_size=10'
      );

      // POST /api/upload/assets/{asset_id}/clip
      const cliClip = await runCli([
        'upload',
        'clip',
        'v-1',
        '--start',
        '1.5',
        '--end',
        '4.2',
        '--base-url',
        baseUrl,
      ]);
      assert.equal(cliClip.code, EXIT.OK);
      const clipJson = JSON.parse(cliClip.stdout);
      assert.equal(clipJson.url, '/api/upload/assets/v-1/clip');
      assert.deepEqual(clipJson.body, { start: 1.5, end: 4.2 });

      // POST /api/recycle/projects/{project_id}/restore
      const cliRestore = await runCli(['recycle', 'restore-project', 'p-del', '--base-url', baseUrl]);
      assert.equal(cliRestore.code, EXIT.OK);
      assert.equal(JSON.parse(cliRestore.stdout).url, '/api/recycle/projects/p-del/restore');
    }
  );
});

test('Mock HTTP：multipart 上传（image / audio / video / document）通过 --file 发送', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-uc-up-'));
  const files = {
    image: path.join(tmpDir, 'frame.png'),
    audio: path.join(tmpDir, 'voice.wav'),
    video: path.join(tmpDir, 'clip.mp4'),
    document: path.join(tmpDir, 'script.md'),
  };
  fs.writeFileSync(files.image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
  fs.writeFileSync(files.audio, Buffer.from('RIFF....WAVEfmt '));
  fs.writeFileSync(files.video, Buffer.from('\x00\x00\x00\x18ftypisom'));
  fs.writeFileSync(files.document, '第一场：夜景，雨中霓虹。', 'utf8');

  try {
    await withMockServer(
      (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            url: req.url,
            ct: req.headers['content-type'],
            auth: req.headers.authorization,
            preview: req.rawBody.toString('utf8'),
          })
        );
      },
      async ({ baseUrl }) => {
        for (const [kind, filePath] of Object.entries(files)) {
          const res = await runCli(['upload', kind, '--file', filePath, '--base-url', baseUrl]);
          assert.equal(res.code, EXIT.OK, `upload ${kind} 失败：${res.stderr}`);
          const data = JSON.parse(res.stdout);
          assert.equal(data.url, `/api/upload/${kind}`);
          assert.equal(data.auth, 'Bearer tk_test');
          assert.match(data.ct, /^multipart\/form-data; boundary=/);
          assert.ok(data.preview.includes(`filename="${path.basename(filePath)}"`), `缺少文件名：${kind}`);
          assert.ok(data.preview.includes('name="file"'), `缺少 file 字段：${kind}`);
        }
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Mock HTTP：binary 下载（library download / export project / export zip）支持 --out 落盘与 base64 回传', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
  const zipBytes = Buffer.from('PK\x03\x04huabu-export-zip');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-uc-dl-'));
  const assetOut = path.join(tmpDir, 'out', 'sample.png');
  const zipOut = path.join(tmpDir, 'out', 'bundle.zip');

  try {
    await withMockServer(
      (req, res) => {
        if (req.url === '/api/assets/asset-1' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'image/png', etag: '"e1"' });
          res.end(pngBytes);
          return;
        }
        if (req.url === '/api/export/zip' && req.method === 'POST') {
          res.writeHead(200, {
            'content-type': 'application/zip',
            'content-disposition': 'attachment; filename="export.zip"',
            'x-exported-count': String(req.jsonBody?.items?.length ?? 0),
            'x-skipped-count': '0',
          });
          res.end(zipBytes);
          return;
        }
        if (req.url === '/api/export/projects/proj-9/export' && req.method === 'POST') {
          res.writeHead(200, {
            'content-type': 'application/zip',
            'x-exported-count': '4',
          });
          res.end(zipBytes);
          return;
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', message: 'not found' }));
      },
      async ({ baseUrl, requests }) => {
        // 1. library download --out 落盘
        const r1 = await runCli(['library', 'download', 'asset-1', '--out', assetOut, '--base-url', baseUrl]);
        assert.equal(r1.code, EXIT.OK, r1.stderr);
        const j1 = JSON.parse(r1.stdout);
        assert.equal(j1.saved, true);
        assert.equal(j1.bytes, pngBytes.length);
        assert.equal(j1.content_type, 'image/png');
        assert.equal(j1.etag, '"e1"');
        assert.deepEqual(fs.readFileSync(assetOut), pngBytes);

        // 2. export zip --items '[...]' --out 落盘
        const itemsArg = JSON.stringify([{ asset_id: 'a1', name: '镜头1' }, { asset_id: 'a2' }]);
        const r2 = await runCli(['export', 'zip', '--items', itemsArg, '--out', zipOut, '--base-url', baseUrl]);
        assert.equal(r2.code, EXIT.OK, r2.stderr);
        const j2 = JSON.parse(r2.stdout);
        assert.equal(j2.saved, true);
        assert.equal(j2.exported_count, '2');
        assert.deepEqual(fs.readFileSync(zipOut), zipBytes);
        assert.deepEqual(requests[1].jsonBody, {
          items: [{ asset_id: 'a1', name: '镜头1' }, { asset_id: 'a2' }],
        });

        // 3. export project 不传 --out 返回 base64
        const r3 = await runCli(['export', 'project', 'proj-9', '--base-url', baseUrl]);
        assert.equal(r3.code, EXIT.OK, r3.stderr);
        const j3 = JSON.parse(r3.stdout);
        assert.equal(j3.saved, false);
        assert.equal(j3.base64, zipBytes.toString('base64'));
        assert.equal(j3.exported_count, '4');
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('安全闸门：danger 操作未传 --yes（CLI）或 yes:true（MCP）一律拒绝且零请求；charge 支持 --dry-run', async () => {
  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body: req.jsonBody }));
    },
    async ({ baseUrl, requests }) => {
      // 1. CLI 未带 --yes 拒绝执行破坏性写操作
      const refusedDel = await runCli(['library', 'delete', 'a-1', '--base-url', baseUrl]);
      assert.equal(refusedDel.code, EXIT.USAGE);
      assert.match(refusedDel.stderr, /danger/);
      assert.equal(requests.length, 0, '未确认时绝不能发出 HTTP 请求');

      // 2. CLI 未带 --yes 拒绝执行 charge 算子
      const refusedOp = await runCli([
        'operator',
        'run',
        'n-1',
        '--operation',
        'upscale',
        '--source-node-id',
        'n-0',
        '--base-url',
        baseUrl,
      ]);
      assert.equal(refusedOp.code, EXIT.USAGE);
      assert.match(refusedOp.stderr, /--yes/);
      assert.equal(requests.length, 0);

      // 3. CLI 带 --yes 与 --dry-run 预演 charge 请求（依然零网络请求）
      const dryRes = await runCli([
        'operator',
        'run',
        'n-1',
        '--operation',
        'upscale',
        '--source-node-id',
        'n-0',
        '--dry-run',
        '--yes',
        '--base-url',
        baseUrl,
      ]);
      assert.equal(dryRes.code, EXIT.OK, dryRes.stderr);
      const dryJson = JSON.parse(dryRes.stdout);
      assert.equal(dryJson.dry_run, true);
      assert.equal(dryJson.method, 'POST');
      assert.equal(dryJson.path, '/api/nodes/n-1/operate');
      assert.deepEqual(dryJson.body, { operation: 'upscale', source_node_id: 'n-0' });
      assert.equal(requests.length, 0, 'dry-run 绝不能发出 HTTP 请求');

      // 4. CLI 带 --yes 真实执行 charge 能力（prompt optimize）
      const livePrompt = await runCli([
        'prompt',
        'optimize',
        '--prompt',
        '雨夜霓虹',
        '--model-id',
        'm-text',
        '--yes',
        '--base-url',
        baseUrl,
      ]);
      assert.equal(livePrompt.code, EXIT.OK, livePrompt.stderr);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].url, '/api/prompt/optimize');
      assert.deepEqual(requests[0].jsonBody, { prompt: '雨夜霓虹', model_id: 'm-text' });

      // 5. MCP 未带 yes:true 拒绝执行 danger 工具
      const mcpCtx = { baseUrl, token: 'tk_mcp', fetch, env: process.env, out: () => {}, err: () => {} };
      const mcpRefused = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'huabu_project_delete', arguments: { project_id: 'p-1' } },
        },
        mcpCtx
      );
      assert.equal(mcpRefused.result.isError, true);
      assert.equal(mcpRefused.result.structuredContent.code, 'danger_requires_confirmation');
      assert.equal(requests.length, 1, 'MCP 拒绝后不发请求');

      // 6. MCP 带 yes:true 正常执行 danger 工具（media image edit）
      const mcpAllowed = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'huabu_media_image_edit',
            arguments: { asset_id: 'img-1', operation: 'upscale', scale: 2, yes: true },
          },
        },
        mcpCtx
      );
      assert.equal(mcpAllowed.result.isError, false);
      assert.equal(requests.length, 2);
      assert.equal(requests[1].url, '/api/media/image/img-1/edit');
      assert.deepEqual(requests[1].jsonBody, { operation: 'upscale', scale: 2 });
    }
  );
});
