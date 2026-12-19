import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildCoverage,
  extractApiPaths,
  normalizePath,
  parseMounted,
  parseRouterFile,
  routeKey,
  readServerRoutes,
} from '../coverage.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../..');

test('normalizePath：参数段统一成 *，查询串丢掉，多余斜杠收拢', () => {
  assert.equal(normalizePath('/api/canvases/{canvas_id}'), '/api/canvases/*');
  assert.equal(normalizePath('/api/canvases/${encodeURIComponent(id)}'), '/api/canvases/*');
  assert.equal(normalizePath('/api/tasks/'), '/api/tasks');
  assert.equal(normalizePath('/api//tasks'), '/api/tasks');
  assert.equal(normalizePath('/api/forum/topics?${qs}'), '/api/forum/topics');
  assert.equal(normalizePath('/api/library/:id'), '/api/library/*');
});

test('extractApiPaths：模板插值成参数段、查询串胶水丢掉、中文与标点截断', () => {
  const src = [
    "const a = request(`/api/canvases/${encodeURIComponent(id)}/snapshots`)",
    "const b = request(`/api/admin/users${qs({ q, page })}`)",
    "const c = request(`/api/library${kind ? `?kind=${kind}` : ''}`)",
    "// 走 /api/admin/agent/chat/stream，按 SSE 读",
    "const d = request('/api/avatars/{key}')",
  ].join('\n');
  assert.deepEqual(extractApiPaths(src), [
    '/api/admin/users',
    '/api/avatars/*',
    '/api/canvases/*/snapshots',
    '/api/library',
  ]);
});

function writeTmpRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'huabu-cov-'));
  const routers = path.join(root, 'apps/server/app/routers');
  fs.mkdirSync(routers, { recursive: true });
  fs.mkdirSync(path.join(root, 'apps/client/src/api'), { recursive: true });
  fs.mkdirSync(path.join(root, 'apps/admin/src'), { recursive: true });

  fs.writeFileSync(
    path.join(routers, 'admin.py'),
    [
      'router = APIRouter(prefix="/api/admin", tags=["admin"])',
      '',
      '@router.get("/models")',
      'def models(): ...',
      '',
      '@router.put("/models/{model_id}")',
      'def put_model(): ...',
      '',
      '@router.post(',
      '    "/models/{model_id}/probe", response_model=dict',
      ')',
      'def probe(): ...',
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(routers, 'canvas.py'),
    [
      'router = APIRouter(prefix="/api", tags=["canvas"])',
      'orphan_router = APIRouter(prefix="/api/fake-orphan-demo", tags=["orphan"])',
      '',
      '@router.get("/canvases/{canvas_id}")',
      'def get_canvas(): ...',
      '',
      '@orphan_router.get("/{token}")',
      'def get_orphan(): ...',
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(routers, 'openapi.py'),
    ['router = APIRouter(prefix="/api/openapi")', '', '@router.get("/keys")', 'def keys(): ...', ''].join('\n')
  );
  fs.writeFileSync(
    path.join(root, 'apps/server/app/main.py'),
    [
      'app.include_router(admin.router)',
      'app.include_router(canvas.router)',
      'app.include_router(canvas.orphan_router)',
      '# app.include_router(openapi.router)',
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(root, 'apps/client/src/api/client.ts'),
    [
      "export const getCanvas = (id: string) => request(`/api/canvases/${id}`)",
      "export const ghost = () => request('/api/does-not-exist')",
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(root, 'apps/admin/src/api.ts'),
    ["export const listModels = () => request('/api/admin/models')", ''].join('\n')
  );
  return root;
}

test('parseRouterFile：多 router 各自 prefix，折行装饰器也能认出来', () => {
  const source = fs.readFileSync(path.join(writeTmpRepo(), 'apps/server/app/routers/admin.py'), 'utf8');
  const routes = parseRouterFile('admin.py', source).map((r) => `${r.method} ${r.path}`);
  assert.deepEqual(routes, ['GET /api/admin/models', 'PUT /api/admin/models/*', 'POST /api/admin/models/*/probe']);
});

test('parseMounted：活着的 include_router 与注释掉的要分开', () => {
  const { mounted, commented } = parseMounted(
    ['app.include_router(a.router)', '# app.include_router(b.router)', 'app.include_router(c.d_router)'].join('\n')
  );
  assert.ok(mounted.has('a.router'));
  assert.ok(mounted.has('c.d_router'));
  assert.ok(commented.has('b.router'));
  assert.equal(mounted.has('b.router'), false);
});

test('buildCoverage：三组差集算得对（含未挂载标记与前端潜在 404）', () => {
  const root = writeTmpRepo();
  const { json } = buildCoverage(root, { stable: true });
  assert.equal(json.summary.server_routes, 6, JSON.stringify(json.summary));
  assert.deepEqual(
    json.tables.frontend_missing_route.map((r) => r.path),
    ['/api/does-not-exist']
  );
  assert.equal(json.ok, false, '有潜在 404 时 ok 必须是 false');
  // /api/fake-orphan-demo/* 前端没人调、CLI 也没包 → 孤儿
  assert.ok(json.tables.orphan_no_consumer.some((r) => r.path === '/api/fake-orphan-demo/*'));
  // openapi 路由声明了但 main.py 注释掉 → 未挂载
  assert.deepEqual(
    json.tables.unmounted_routes.map((r) => r.path),
    ['/api/openapi/keys']
  );
  // CLI 覆盖：能力表里有 /api/canvases/{canvas_id} 与 /api/admin/models，但测试仓里没有对应真实路由也能算
  assert.ok(json.summary.uncovered_by_cli > 0);
});

test('buildCoverage：同一份代码跑两次结果完全一致（能当 diff 底表）', () => {
  const root = writeTmpRepo();
  const a = JSON.stringify(buildCoverage(root, { stable: true }).json);
  const b = JSON.stringify(buildCoverage(root, { stable: true }).json);
  assert.equal(a, b);
  const { json } = buildCoverage(root, { stable: true });
  for (const key of ['uncovered_by_cli', 'orphan_routes', 'frontend_missing_route', 'unmounted_routes']) {
    const rows = json.tables[key];
    const sorted = [...rows].sort((x, y) => ((x.path || '') + (x.method || '')).localeCompare((y.path || '') + (y.method || '')));
    assert.deepEqual(rows.map((r) => r.path), sorted.map((r) => r.path), `${key} 没排序，diff 会抖`);
  }
});

test('buildCoverage：--wide 会扫到 api 目录之外的前端调用点', () => {
  const root = writeTmpRepo();
  const storeDir = path.join(root, 'apps/client/src/store');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.writeFileSync(path.join(storeDir, 'draft.ts'), "fetch('/api/store-only-endpoint')\n");
  const narrow = buildCoverage(root, { stable: true }).json;
  const wide = buildCoverage(root, { wide: true, stable: true }).json;
  assert.equal(narrow.tables.frontend_missing_route.some((r) => r.path === '/api/store-only-endpoint'), false);
  assert.equal(wide.tables.frontend_missing_route.some((r) => r.path === '/api/store-only-endpoint'), true);
});

test('buildCoverage：真实仓库能跑通，且统计自洽（未验证项留给报告）', () => {
  const server = readServerRoutes(REPO_ROOT);
  assert.ok(server.routes.length > 150, `服务端路由只有 ${server.routes.length} 条，解析可能坏了`);
  assert.equal(server.duplicates.length, 0, '真实仓库不该有重复路由声明');
  const { json } = buildCoverage(REPO_ROOT, { stable: true });
  const s = json.summary;
  assert.equal(s.cli_covered_server_routes + s.uncovered_by_cli, s.server_routes);
  assert.equal(s.mounted_covered_exact, s.mounted_routes, `活跃挂载路由未 100% 覆盖：${JSON.stringify(json.tables.uncovered_mounted_routes)}`);
  assert.equal(s.uncovered_mounted_routes, 0);
  assert.equal(s.admin_covered, s.admin_routes, `管理员路由未 100% 覆盖：${JSON.stringify(json.tables.uncovered_admin_routes)}`);
  assert.equal(s.user_covered, s.user_routes, `用户/创作者路由未 100% 覆盖：${JSON.stringify(json.tables.uncovered_user_routes)}`);
  assert.equal(s.frontend_missing_route, 0, '真实仓库里前端调用的路径应该都能在路由表里找到');
  assert.equal(json.ok, true);
  assert.equal(routeKey('get', '/api/x/{id}'), 'GET /api/x/*');
});
