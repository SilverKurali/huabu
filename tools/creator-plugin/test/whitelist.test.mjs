/**
 * 能力面与隔离测试：创作者插件 100% 覆盖全部非后台活跃路由（140/140），
 * 且物理隔离所有后台域 / 验收 / 盘点能力。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CREATOR_CLI,
  CREATOR_OPERATIONS,
  CREATOR_OWN_OPERATIONS,
  CREATOR_SHARED_CLI,
  CREATOR_WHITELIST,
  buildCreatorOperations,
  creatorOperationsWithPrefix,
  findCreatorOperation,
  findCreatorOperationByMcp,
} from '../src/operations.mjs';
import { OPERATIONS as SHARED_OPERATIONS } from '../../huabu-cli/operations.mjs';
import { readServerRoutes, readCliRoutes, routeKey, isAdminRoute } from '../../huabu-cli/coverage.mjs';
import { pruneOperationsSource } from '../build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const SHARED_SOURCE = fs.readFileSync(
  path.resolve(HERE, '..', '..', 'huabu-cli', 'operations.mjs'),
  'utf8'
);

test('能力面完整且唯一：144 条能力覆盖全部 140 条用户/创作者/公开活跃路由', () => {
  assert.equal(CREATOR_OWN_OPERATIONS.length, 2);
  assert.equal(CREATOR_SHARED_CLI.length, 18);
  assert.equal(CREATOR_OPERATIONS.length, 144);
  assert.equal(CREATOR_CLI.length, CREATOR_OPERATIONS.length);
  assert.equal(CREATOR_WHITELIST.length, CREATOR_OPERATIONS.length);

  // 无重复 name / cli / mcp，且每个 MCP 名与 CLI 映射一致
  const names = new Set();
  const clis = new Set();
  const mcps = new Set();
  for (const op of CREATOR_OPERATIONS) {
    assert.ok(!names.has(op.name), `重复 name: ${op.name}`);
    assert.ok(!clis.has(op.cli), `重复 cli: ${op.cli}`);
    assert.ok(!mcps.has(op.mcp), `重复 mcp: ${op.mcp}`);
    assert.equal(op.mcp, `huabu_${op.cli.replace(/[ -]/g, '_')}`);
    names.add(op.name);
    clis.add(op.cli);
    mcps.add(op.mcp);
  }

  // 100% 覆盖服务端全部非后台活跃挂载路由（exact METHOD + PATH）
  const server = readServerRoutes(REPO_ROOT);
  const userMounted = server.routes.filter((r) => r.mounted && !isAdminRoute(r));
  const creatorRoutes = readCliRoutes(CREATOR_OPERATIONS);
  const missing = userMounted.filter((r) => !creatorRoutes.has(routeKey(r.method, r.path)));
  assert.equal(userMounted.length, 140);
  assert.deepEqual(
    missing.map((r) => `${r.method} ${r.path}`),
    [],
    `创作者插件漏覆盖的用户路由：${missing.map((r) => `${r.method} ${r.path}`).join(', ')}`
  );
});

test('每一条清单都写了说明（不能空着进发行物）', () => {
  for (const entry of CREATOR_WHITELIST) {
    assert.ok(entry.reason && entry.reason.length >= 4, `${entry.cli} 缺少说明`);
  }
});

test('后台域 / 验收 / 盘点一条都不在创作者面上', () => {
  for (const op of CREATOR_OPERATIONS) {
    assert.notEqual(op.domain, 'admin', `${op.cli} 属于后台域`);
    assert.ok(!op.cli.startsWith('admin'), `${op.cli} 是后台命令`);
    assert.ok(!op.cli.startsWith('verify'), `${op.cli} 是验收命令`);
    assert.notEqual(op.cli, 'coverage');
    assert.ok(!op.mcp.startsWith('huabu_admin'), `${op.mcp} 是后台工具`);
    if (op.http?.path) {
      assert.ok(!op.http.path.startsWith('/api/admin'), `${op.cli} 指向了后台路由 ${op.http.path}`);
    }
  }
  // 共享表里这些能力确实存在 —— 证明「不在创作者面上」是严格隔离的结果
  const sharedCli = new Set(SHARED_OPERATIONS.map((op) => op.cli));
  for (const banned of ['coverage', 'verify http', 'verify page-data', 'admin users list', 'admin models list']) {
    assert.ok(sharedCli.has(banned), `共享表应该有 ${banned}（否则这条测试失去意义）`);
  }
});

test('所有 charge 类操作与破坏性删除操作都带 danger 闸门', () => {
  const chargeOps = CREATOR_OPERATIONS.filter((op) => op.scope === 'charge');
  assert.ok(chargeOps.length >= 12, `期望至少 12 条 charge 能力，实际 ${chargeOps.length}`);
  for (const op of chargeOps) {
    assert.equal(op.danger, true, `扣费操作 ${op.cli} 必须标 danger:true`);
  }
  const runStart = findCreatorOperation(['run', 'start']);
  assert.equal(runStart.scope, 'charge');
  assert.equal(runStart.danger, true);
  assert.ok(runStart.options.some((o) => o.name === 'dry-run'), 'run start 必须有 --dry-run');

  const canvasDelete = findCreatorOperation(['canvas', 'delete']);
  assert.equal(canvasDelete.danger, true);
});

test('按 CLI / MCP 名都能找到能力，后台/盘点找不到返回 null（不泄漏）', () => {
  assert.equal(findCreatorOperation(['canvas', 'get']).name, 'canvas.get');
  assert.equal(findCreatorOperationByMcp('huabu_run_wait').cli, 'run wait');
  assert.equal(findCreatorOperation(['app', 'config']).http.path, '/api/app-config');
  assert.equal(findCreatorOperation(['admin', 'users', 'list']), null);
  assert.equal(findCreatorOperationByMcp('huabu_admin_users_list'), null);
  assert.equal(findCreatorOperation(['coverage']), null);
});

test('前缀提示只在创作者面内给（不会提示后台命令）', () => {
  const hints = creatorOperationsWithPrefix(['canvas']).map((op) => op.cli);
  assert.ok(hints.includes('canvas list'));
  assert.ok(hints.includes('canvas get'));
  assert.ok(hints.includes('canvas create'));
  assert.ok(hints.includes('canvas delete'));
  assert.deepEqual(creatorOperationsWithPrefix(['admin']), []);
});

test('buildCreatorOperations 拒绝后台/验收能力注入且对缺失核心能力 fail-closed', () => {
  const mk = (name, cli, domain) => ({
    name,
    cli,
    mcp: `huabu_${cli.replace(/[ -]/g, '_')}`,
    domain,
    summary: 'x',
    scope: 'read',
    args: [],
    options: [],
  });
  const fakeCore = [
    ...CREATOR_SHARED_CLI.map((cli) => mk(`fake.${cli.replace(/ /g, '.')}`, cli, 'fake')),
    mk('fake.admin.models.list', 'admin models list', 'admin'),
  ];
  const built = buildCreatorOperations(fakeCore, { creationOps: [], communityOps: [] });
  assert.deepEqual(
    built.map((op) => op.cli),
    ['doctor', 'auth login', ...CREATOR_SHARED_CLI]
  );
  assert.ok(!built.some((op) => op.cli === 'admin models list'));

  // 尝试把后台能力塞进分域数组 → 直接抛错（fail-closed）
  assert.throws(
    () => buildCreatorOperations(fakeCore, { creationOps: [mk('admin.hack', 'admin hack', 'admin')], communityOps: [] }),
    /禁止包含受限能力/
  );
  // 白名单少一条核心能力就 fail-closed
  assert.throws(() => buildCreatorOperations([], { creationOps: [], communityOps: [] }), /不存在/);
});

test('源码裁剪：共享表 38 条核心 → 保留 18 条并物理摘除后台条目与分域汇聚块', () => {
  const whitelistNames = CREATOR_SHARED_CLI.map((cli) => {
    const op = SHARED_OPERATIONS.find((o) => o.cli === cli);
    assert.ok(op, `共享表里没有 ${cli}`);
    return op.name;
  });
  assert.equal(whitelistNames.length, 18);
  const result = pruneOperationsSource(SHARED_SOURCE, whitelistNames);
  assert.deepEqual([...result.kept].sort(), [...whitelistNames].sort());
  assert.equal(result.kept.length, 18);
  assert.equal(result.dropped.length, 20);

  assert.ok(!/name: 'admin\./.test(result.source), '裁剪后仍有 admin 条目');
  assert.ok(!result.source.includes("cli: 'coverage'"), '裁剪后仍有 coverage 条目');
  assert.ok(!result.source.includes('DOMAIN_OPERATIONS'), '裁剪后仍有运维版分域汇聚引用');
  assert.ok(result.source.includes("cli: 'canvas get'"), '裁剪后丢了 canvas get');
  const start = result.source.indexOf('export const OPERATIONS = [');
  const end = result.source.indexOf('\n];', start);
  assert.ok(start > 0 && end > start);
});

test('源码裁剪：白名单里写了共享表没有的能力 → 直接失败（不静默跳过）', () => {
  assert.throws(() => pruneOperationsSource(SHARED_SOURCE, ['nope.does.not.exist']), /找不到/);
});

test('共享表结构变了 → 裁剪失败并说清楚（而不是打出一个残缺产物）', () => {
  assert.throws(
    () => pruneOperationsSource('export const OPERATIONS = [];\n', ['canvas.get']),
    /结束标记|找不到/
  );
});
