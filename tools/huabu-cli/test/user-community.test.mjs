import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { USER_COMMUNITY_OPERATIONS } from '../domains/user-community.mjs';
import { OPERATIONS, EXIT, executeOperation } from '../operations.mjs';
import { main as cliMain } from '../huabu.mjs';
import { handleMessage, schemaFor } from '../mcp.mjs';
import { readCliRoutes, routeKey } from '../coverage.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIR = path.resolve(HERE, '..');

const ALLOWED_NAMESPACES = new Set([
  'auth',
  'account',
  'api-key',
  'billing',
  'recharge',
  'case',
  'case-submission',
  'template',
  'character',
  'voice',
  'explore',
  'course',
  'event',
  'share',
  'announcement',
  'message',
  'forum',
  'feedback',
  'report',
  'app',
  'theme',
  'plugin',
]);

const GLOBAL_OPTIONS = new Set(['base-url', 'token', 'pretty', 'timeout', 'yes', 'help', 'verbose']);

/** user-community 分片应覆盖的全部 72 条服务端路由（精确 METHOD + path）。 */
const EXPECTED_ROUTES = [
  'GET /api/announcements',
  'POST /api/announcements/{announcement_id}/read',
  'GET /api/app-config',
  'GET /api/auth/captcha',
  'POST /api/auth/register',
  'POST /api/auth/send-email-code',
  'GET /api/avatars/{key}',
  'GET /api/billing/plans',
  'GET /api/billing/receipt/{key}',
  'POST /api/billing/recharge',
  'GET /api/billing/recharges',
  'POST /api/billing/upload-receipt',
  'GET /api/cases',
  'POST /api/cases/submissions',
  'GET /api/cases/submissions/mine',
  'DELETE /api/cases/submissions/{submission_id}',
  'GET /api/cases/{case_id}/cover',
  'GET /api/cases/{case_id}/final',
  'GET /api/community/characters',
  'POST /api/community/characters',
  'DELETE /api/community/characters/{asset_id}',
  'GET /api/community/characters/{asset_id}',
  'POST /api/community/characters/{asset_id}/redeem',
  'GET /api/courses',
  'GET /api/courses/{course_id}',
  'GET /api/events',
  'GET /api/events/{event_id}',
  'POST /api/events/{event_id}/enter',
  'GET /api/events/{event_id}/entries',
  'GET /api/explore',
  'POST /api/feedback',
  'GET /api/forum-images/{key}',
  'GET /api/forum/categories',
  'GET /api/forum/favorites',
  'POST /api/forum/images',
  'GET /api/forum/topics',
  'POST /api/forum/topics',
  'GET /api/forum/topics/{topic_id}',
  'POST /api/forum/topics/{topic_id}/favorite',
  'POST /api/forum/topics/{topic_id}/like',
  'POST /api/forum/topics/{topic_id}/posts',
  'GET /api/me/api-key',
  'POST /api/me/api-key',
  'POST /api/me/api-key/rotate',
  'DELETE /api/me/api-key/{key_id}',
  'DELETE /api/me/avatar',
  'POST /api/me/avatar',
  'PUT /api/me/email',
  'POST /api/me/email/code',
  'GET /api/me/messages',
  'POST /api/me/messages/{message_id}/read',
  'POST /api/me/password',
  'PUT /api/me/phone',
  'GET /api/public/theme',
  'POST /api/reports',
  'GET /api/share/{token}',
  'GET /api/share/{token}/assets/{asset_id}',
  'GET /api/share/{token}/comments',
  'POST /api/share/{token}/comments',
  'POST /api/share/{token}/favorite',
  'POST /api/share/{token}/like',
  'GET /api/share/{token}/me',
  'GET /api/templates',
  'POST /api/templates',
  'DELETE /api/templates/{template_id}',
  'GET /api/templates/{template_id}',
  'POST /api/templates/{template_id}/copy',
  'POST /api/templates/{template_id}/like',
  'GET /api/voices/favorites',
  'POST /api/voices/favorites',
  'DELETE /api/voices/favorites/{voice_id}',
  'GET /download/huabu-plugin.mjs',
];

async function withMockServer(handler, fn) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const textBody = rawBody.toString('utf8');
    let jsonBody = null;
    if (textBody && req.headers['content-type']?.includes('application/json')) {
      try {
        jsonBody = JSON.parse(textBody);
      } catch {
        /* 测试里允许非 JSON 正文 */
      }
    }
    const record = { method: req.method, url: req.url, headers: req.headers, rawBody, textBody, jsonBody };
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

async function runCli(argv, { env = {} } = {}) {
  let stdout = '';
  let stderr = '';
  const code = await cliMain(argv, {
    out: (chunk) => {
      stdout += chunk;
    },
    err: (chunk) => {
      stderr += chunk;
    },
    env: {
      PATH: process.env.PATH || '',
      HUABU_TOKEN_FILE: path.join(os.tmpdir(), `huabu-nonexistent-${process.pid}-${Math.random()}.json`),
      ...env,
    },
  });
  let json = null;
  try {
    json = stdout.trim() ? JSON.parse(stdout.trim()) : null;
  } catch {
    /* 部分场景 stdout 可能为空或裸文本 */
  }
  return { code, stdout, stderr, json };
}

test('user-community 能力表：精确 72 条、零重复、严格命名前缀、1-to-1 覆盖分片路由', () => {
  assert.equal(USER_COMMUNITY_OPERATIONS.length, 72);
  assert.equal(EXPECTED_ROUTES.length, 72);

  // 1-to-1 精确路由覆盖（含 METHOD + 原始 path 模板）
  const actualRoutes = USER_COMMUNITY_OPERATIONS.map((op) => `${op.http.method} ${op.http.path}`).sort();
  const expectedSorted = [...EXPECTED_ROUTES].sort();
  assert.deepEqual(actualRoutes, expectedSorted);

  // 如果存在 /tmp/huabu-mcp-slices.json，额外核对与其 user-community 分片完全一致
  if (fs.existsSync('/tmp/huabu-mcp-slices.json')) {
    const slices = JSON.parse(fs.readFileSync('/tmp/huabu-mcp-slices.json', 'utf8'));
    const sliceRoutes = slices.slices['user-community'].routes.map((r) => `${r.method} ${r.path}`).sort();
    assert.deepEqual(actualRoutes, sliceRoutes);
  }

  // coverage.mjs 的 readCliRoutes(OPERATIONS) 必须覆盖全部 72 条
  const cliRoutes = readCliRoutes(OPERATIONS);
  for (const op of USER_COMMUNITY_OPERATIONS) {
    const key = routeKey(op.http.method, op.http.path);
    assert.ok(cliRoutes.has(key), `readCliRoutes 漏掉了 ${key}`);
    assert.ok(cliRoutes.get(key).includes(op.name), `readCliRoutes(${key}) 未登记 ${op.name}`);
  }

  // 零重复 name / cli / mcp（对比整张 OPERATIONS）
  const names = new Set();
  const clis = new Set();
  const mcps = new Set();
  for (const op of OPERATIONS) {
    assert.ok(!names.has(op.name), `重复的 name：${op.name}`);
    names.add(op.name);
    assert.ok(!clis.has(op.cli), `重复的 cli：${op.cli}`);
    clis.add(op.cli);
    if (op.mcp) {
      assert.ok(!mcps.has(op.mcp), `重复的 mcp：${op.mcp}`);
      mcps.add(op.mcp);
    }
  }

  // 每条 user-community 能力的命名空间、MCP 名、选项名、Schema 与安全元数据校验
  for (const op of USER_COMMUNITY_OPERATIONS) {
    assert.ok(ALLOWED_NAMESPACES.has(op.domain), `越界 domain：${op.domain} (${op.name})`);
    const cliHead = op.cli.split(' ')[0];
    assert.ok(ALLOWED_NAMESPACES.has(cliHead), `越界 cli 命名空间：${op.cli}`);
    const nameHead = op.name.split('.')[0];
    assert.ok(ALLOWED_NAMESPACES.has(nameHead), `越界 name 命名空间：${op.name}`);
    assert.equal(op.mcp, `huabu_${op.cli.replace(/[ -]/g, '_')}`, `mcp 名不符合规则：${op.mcp}`);
    assert.ok(op.summary && op.summary.length >= 4, `缺少清晰中文摘要：${op.name}`);

    for (const opt of op.options || []) {
      assert.ok(!GLOBAL_OPTIONS.has(opt.name), `选项 --${opt.name} 与全局选项冲突 (${op.name})`);
    }
    if (op.http.method === 'GET') {
      assert.equal(op.scope, 'read', `GET 能力应为 scope=read：${op.name}`);
      assert.equal(op.danger, false, `GET 能力不应为 danger：${op.name}`);
    }
    if (op.http.method === 'DELETE') {
      assert.equal(op.danger, true, `DELETE 能力应标记 danger=true：${op.name}`);
    }
    const schema = schemaFor(op);
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
  }

  // 扣费 / 充值类能力必须标注 scope=charge 且 danger=true
  for (const chargeName of ['character.redeem', 'recharge.submit']) {
    const op = USER_COMMUNITY_OPERATIONS.find((o) => o.name === chargeName);
    assert.ok(op, `缺少 ${chargeName}`);
    assert.equal(op.scope, 'charge');
    assert.equal(op.danger, true);
  }

  // 全部 7 条二进制下载路由必须提供 --out
  for (const binName of [
    'plugin.download',
    'account.avatar-get',
    'billing.receipt-get',
    'case.cover',
    'case.final',
    'forum.image-get',
    'share.asset-get',
  ]) {
    const op = USER_COMMUNITY_OPERATIONS.find((o) => o.name === binName);
    assert.ok(op, `缺少二进制能力 ${binName}`);
    assert.ok(op.options.some((o) => o.name === 'out'), `${binName} 缺少 --out 选项`);
  }
});

test('隔离红线：domains/user-community.mjs 源码零命中 admin 与 coverage（大小写不敏感）', () => {
  const src = fs.readFileSync(path.join(CLI_DIR, 'domains', 'user-community.mjs'), 'utf8');
  assert.equal(/admin/i.exec(src), null, 'domains/user-community.mjs 绝不能包含 admin 子串');
  assert.equal(/coverage/i.exec(src), null, 'domains/user-community.mjs 绝不能包含 coverage 子串');
});

test('公开只读接口：无需登录 token 即可正常访问（app / theme / captcha / courses / events / share）', async () => {
  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, auth: req.headers.authorization || null }));
    },
    async ({ baseUrl, requests }) => {
      const checks = [
        ['app', 'config'],
        ['theme', 'get'],
        ['auth', 'captcha'],
        ['course', 'list', '--category', 'tutorial'],
        ['course', 'get', 'c-1'],
        ['event', 'list'],
        ['event', 'get', 'e-1'],
        ['event', 'entries', 'e-1'],
        ['share', 'get', 'tok_abc'],
        ['share', 'comments', 'tok_abc'],
      ];
      for (const argv of checks) {
        const res = await runCli(['--base-url', baseUrl, ...argv]);
        assert.equal(res.code, EXIT.OK, `${argv.join(' ')} 失败：${res.stderr}`);
        assert.equal(res.json.ok, true);
        assert.equal(res.json.auth, null, `${argv.join(' ')} 未登录时不该带 Authorization`);
      }
      assert.equal(requests.length, checks.length);
      assert.equal(requests[3].url, '/api/courses?category=tutorial');
      assert.equal(requests[8].url, '/api/share/tok_abc');
      assert.equal(requests[9].url, '/api/share/tok_abc/comments');
    }
  );
});

test('登录态账号、API Key、计费、市场与论坛 CRUD 请求体与查询串精确映射', async () => {
  await withMockServer(
    (req, res) => {
      if (req.method === 'DELETE' && req.url.startsWith('/api/me/api-key/')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          method: req.method,
          url: req.url,
          auth: req.headers.authorization || null,
          body: req.jsonBody,
        })
      );
    },
    async ({ baseUrl, requests }) => {
      const base = ['--base-url', baseUrl, '--token', 'jwt_user_1'];

      // 1. 手机号绑定与 --clear 解绑
      const p1 = await runCli([...base, 'account', 'phone-update', '--phone', '13800138000', '--yes']);
      assert.equal(p1.code, EXIT.OK, p1.stderr);
      assert.deepEqual(p1.json.body, { phone: '13800138000' });
      assert.equal(p1.json.auth, 'Bearer jwt_user_1');

      const p2 = await runCli([...base, 'account', 'phone-update', '--clear', '--yes']);
      assert.equal(p2.code, EXIT.OK, p2.stderr);
      assert.deepEqual(p2.json.body, { phone: null });

      // 2. API Key 列表 / 签发 / 轮转 / 吊销(204)
      const k1 = await runCli([...base, 'api-key', 'list']);
      assert.equal(k1.code, EXIT.OK, k1.stderr);
      assert.equal(k1.json.url, '/api/me/api-key');

      const k2 = await runCli([...base, 'api-key', 'rotate', '--name', 'cli', '--yes']);
      assert.equal(k2.code, EXIT.OK, k2.stderr);
      assert.equal(k2.json.url, '/api/me/api-key/rotate');
      assert.deepEqual(k2.json.body, { name: 'cli' });

      const k3 = await runCli([...base, 'api-key', 'revoke', 'key-uuid-1', '--yes']);
      assert.equal(k3.code, EXIT.OK, k3.stderr);
      assert.deepEqual(k3.json, { ok: true });

      // 3. 充值工单提交（charge + danger）
      const rc = await runCli([
        ...base,
        'recharge',
        'submit',
        '--amount-cny',
        '50',
        '--credits',
        '5000',
        '--screenshot-key',
        'abc.png',
        '--note',
        '标准包',
        '--yes',
      ]);
      assert.equal(rc.code, EXIT.OK, rc.stderr);
      assert.equal(rc.json.url, '/api/billing/recharge');
      assert.deepEqual(rc.json.body, {
        amount_cny: 50,
        credits: 5000,
        screenshot_key: 'abc.png',
        note: '标准包',
      });

      // 4. 案例筛选 + 案例投稿（tags CSV → 数组）
      const cl = await runCli([...base, 'case', 'list', '--q', '漫剧', '--tag', '古风', '--page', '2', '--page-size', '12']);
      assert.equal(cl.code, EXIT.OK, cl.stderr);
      assert.equal(cl.json.url, '/api/cases?q=%E6%BC%AB%E5%89%A7&tag=%E5%8F%A4%E9%A3%8E&page=2&page_size=12');

      const cs = await runCli([
        ...base,
        'case-submission',
        'publish',
        '--project-id',
        'p1',
        '--canvas-id',
        'c1',
        '--title',
        '三镜分镜工作流',
        '--tags',
        '古风,短剧',
        '--yes',
      ]);
      assert.equal(cs.code, EXIT.OK, cs.stderr);
      assert.deepEqual(cs.json.body, {
        project_id: 'p1',
        canvas_id: 'c1',
        title: '三镜分镜工作流',
        tags: ['古风', '短剧'],
      });

      // 5. 社区角色卡发布（ref-asset-ids CSV → 数组）与兑换（charge）
      const ch = await runCli([
        ...base,
        'character',
        'publish',
        '--name',
        '阿青',
        '--ref-asset-ids',
        'a1,a2',
        '--price',
        '20',
        '--currency',
        'paid',
        '--total-quantity',
        '10',
        '--yes',
      ]);
      assert.equal(ch.code, EXIT.OK, ch.stderr);
      assert.deepEqual(ch.json.body, {
        name: '阿青',
        ref_asset_ids: ['a1', 'a2'],
        price: 20,
        currency: 'paid',
        total_quantity: 10,
      });

      const rd = await runCli([...base, 'character', 'redeem', 'char-uuid-1', '--yes']);
      assert.equal(rd.code, EXIT.OK, rd.stderr);
      assert.equal(rd.json.url, '/api/community/characters/char-uuid-1/redeem');

      // 6. 论坛列表查询 + 发帖 + 回复 + 公告/私信已读 + 音色收藏 + 反馈/举报
      const ft = await runCli([...base, 'forum', 'topics', '--category-id', 'cat-1', '--page', '1', '--page-size', '10']);
      assert.equal(ft.code, EXIT.OK, ft.stderr);
      assert.equal(ft.json.url, '/api/forum/topics?category_id=cat-1&page=1&page_size=10');

      const fp = await runCli([
        ...base,
        'forum',
        'topic-create',
        '--category-id',
        'cat-1',
        '--title',
        '分享分镜技巧',
        '--content',
        '正文内容',
        '--yes',
      ]);
      assert.equal(fp.code, EXIT.OK, fp.stderr);
      assert.deepEqual(fp.json.body, { category_id: 'cat-1', title: '分享分镜技巧', content: '正文内容' });

      const fr = await runCli([...base, 'forum', 'post-create', 'topic-1', '--content', '很实用', '--yes']);
      assert.equal(fr.code, EXIT.OK, fr.stderr);
      assert.equal(fr.json.url, '/api/forum/topics/topic-1/posts');
      assert.deepEqual(fr.json.body, { content: '很实用' });

      const vf = await runCli([...base, 'voice', 'favorite', 'v_001', '--voice-label', '沉稳旁白']);
      assert.equal(vf.code, EXIT.OK, vf.stderr);
      assert.deepEqual(vf.json.body, { voice_id: 'v_001', voice_label: '沉稳旁白' });

      const fb = await runCli([...base, 'feedback', 'submit', '--content', '希望支持快捷键', '--yes']);
      assert.equal(fb.code, EXIT.OK, fb.stderr);
      assert.deepEqual(fb.json.body, { content: '希望支持快捷键' });

      const rp = await runCli([...base, 'report', 'submit', '--target-id', 'proj-9', '--reason', '违规', '--yes']);
      assert.equal(rp.code, EXIT.OK, rp.stderr);
      assert.deepEqual(rp.json.body, { target_id: 'proj-9', reason: '违规' });

      assert.equal(requests.length, 16);
    }
  );
});

test('二进制下载（--out 落盘与省略返回 base64）与 multipart 文件上传', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-uc-bin-'));
  const uploadImg = path.join(tmpDir, 'avatar.png');
  fs.writeFileSync(uploadImg, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const pluginBytes = Buffer.from('// huabu-plugin mock bundle\nexport const v = 1;\n');
  const outPlugin = path.join(tmpDir, 'downloads', 'huabu-plugin.mjs');

  try {
    await withMockServer(
      (req, res) => {
        if (req.url === '/download/huabu-plugin.mjs') {
          res.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'x-plugin-version': '0.2.0',
            'x-plugin-sha256': 'deadbeef',
          });
          res.end(pluginBytes);
          return;
        }
        if (req.url === '/api/cases/local%3A123/cover') {
          res.writeHead(200, { 'content-type': 'image/png' });
          res.end(Buffer.from('PNGDATA'));
          return;
        }
        if (req.url === '/api/me/avatar' || req.url === '/api/billing/upload-receipt' || req.url === '/api/forum/images') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              url: req.url,
              ct: req.headers['content-type'],
              has_filename: req.rawBody.toString('latin1').includes('filename="avatar.png"'),
            })
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async ({ baseUrl }) => {
        // 公开插件下载到 --out（无需 token）
        const dl = await runCli(['--base-url', baseUrl, 'plugin', 'download', '--out', outPlugin]);
        assert.equal(dl.code, EXIT.OK, dl.stderr);
        assert.equal(dl.json.saved, true);
        assert.equal(dl.json.bytes, pluginBytes.length);
        assert.equal(dl.json.plugin_version, '0.2.0');
        assert.equal(dl.json.plugin_sha256, 'deadbeef');
        assert.deepEqual(fs.readFileSync(outPlugin), pluginBytes);

        // 案例封面不传 --out 返回 base64（且 path 参数正确 URL 编码）
        const cover = await runCli(['--base-url', baseUrl, '--token', 'tk', 'case', 'cover', 'local:123']);
        assert.equal(cover.code, EXIT.OK, cover.stderr);
        assert.equal(cover.json.saved, false);
        assert.equal(cover.json.base64, Buffer.from('PNGDATA').toString('base64'));

        // 三条 multipart 上传接口
        for (const cmd of [
          ['account', 'avatar-upload', uploadImg],
          ['billing', 'receipt-upload', uploadImg],
          ['forum', 'image-upload', uploadImg],
        ]) {
          const up = await runCli(['--base-url', baseUrl, '--token', 'tk', ...cmd]);
          assert.equal(up.code, EXIT.OK, `${cmd.join(' ')} 失败：${up.stderr}`);
          assert.match(up.json.ct, /^multipart\/form-data; boundary=/);
          assert.equal(up.json.has_filename, true);
        }
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('危险闸门：danger=true 操作缺 --yes（CLI）或缺 yes:true（MCP）时拒绝执行且零发包', async () => {
  await withMockServer(
    (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, url: req.url }));
    },
    async ({ baseUrl, requests }) => {
      // CLI 拒绝（不发任何 HTTP 请求）
      const deniedCliCases = [
        ['account', 'password-change', '--old-password', 'old123', '--new-password', 'new12345'],
        ['api-key', 'revoke', 'k-1'],
        ['recharge', 'submit', '--amount-cny', '10', '--credits', '1000'],
        ['character', 'redeem', 'char-1'],
        ['template', 'delete', 'tpl-1'],
        ['case-submission', 'withdraw', 'sub-1'],
        ['forum', 'topic-create', '--category-id', 'c1', '--title', 't', '--content', 'c'],
        ['report', 'submit', '--target-id', 'p1'],
      ];
      for (const argv of deniedCliCases) {
        const res = await runCli(['--base-url', baseUrl, '--token', 'tk', ...argv]);
        assert.equal(res.code, EXIT.USAGE, `${argv.join(' ')} 缺少 --yes 应退出码 2`);
        assert.match(res.stderr, /danger|--yes/);
      }
      assert.equal(requests.length, 0, '被 CLI 拒绝的 danger 操作绝不该发任何 HTTP 请求');

      // MCP 拒绝（不发任何 HTTP 请求），传 yes: true 后放行
      const ctx = {
        baseUrl,
        token: 'tk',
        env: {},
        fetch,
        out: () => {},
        err: () => {},
        readStdin: async () => '',
      };
      const deniedMcp = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'huabu_character_redeem', arguments: { asset_id: 'char-99' } },
        },
        ctx
      );
      assert.equal(deniedMcp.result.isError, true);
      assert.equal(deniedMcp.result.structuredContent.code, 'danger_requires_confirmation');
      assert.equal(requests.length, 0, '被 MCP 拒绝的 danger 操作绝不该发任何 HTTP 请求');

      const allowedMcp = await handleMessage(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'huabu_character_redeem', arguments: { asset_id: 'char-99', yes: true } },
        },
        ctx
      );
      assert.equal(allowedMcp.result.isError, false);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].url, '/api/community/characters/char-99/redeem');

      // 直接 executeOperation 也能正确执行
      const shareOp = USER_COMMUNITY_OPERATIONS.find((o) => o.name === 'share.me');
      const direct = await executeOperation(shareOp, { token: 'share_xyz' }, ctx);
      assert.equal(direct.exitCode, EXIT.OK);
      assert.equal(direct.data.url, '/api/share/share_xyz/me');
    }
  );
});
