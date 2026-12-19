#!/usr/bin/env node
/**
 * 仓库测试入口（根 package.json 的 `test`）。
 *
 * 之前根上**没有** test 脚本，服务端 pytest 与三个前端套件只能各自手敲；
 * 这个脚本只做编排，不合并、不阉割任何套件：
 *
 *   1. 前端/共享：逐包跑各自的 `test`（pnpm -r test）——保持包内 vitest 配置、
 *      jsdom 环境与用例隔离，套件之间不共享全局状态。
 *   2. 服务端：在 apps/server 里跑 pytest（默认**全量** 20+ 个文件）。
 *
 * 失败传播：任何一步非 0 立即停止并以同样的非 0 退出，不吞错、不跳过后续
 * 判定、不把「部分通过」写成通过。
 *
 * 解释器：优先 apps/server/.venv/bin/python（本机隔离环境），否则用 PYTHON
 * 或 python3；找不到 pytest 时**明确失败**并给出安装提示，绝不静默跳过服务端。
 *
 * 用法：
 *   node scripts/run-tests.mjs                 # 全量：pnpm -r test + 服务端全量 pytest
 *   node scripts/run-tests.mjs --web-only      # 只跑前端/共享
 *   node scripts/run-tests.mjs --server-only   # 只跑服务端
 *   node scripts/run-tests.mjs --server-scope=core   # 服务端核心回归子集（本地快跑用）
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const SERVER_DIR = path.join(ROOT, 'apps/server')

/** 核心回归子集：健康/鉴权/钱包账本/队列/生成/画布校验/结算。
 *  只是本地快跑用的**子集**，默认仍跑全量；不要用它替代全量验收。 */
const SERVER_CORE = [
  'tests/test_health.py',
  'tests/test_startup.py',
  'tests/test_auth.py',
  'tests/test_auth_hardening.py',
  'tests/test_wallet.py',
  'tests/test_ledger.py',
  'tests/test_settlement.py',
  'tests/test_task_queue.py',
  'tests/test_generate.py',
  'tests/test_canvas_graph_validation.py',
]

const KNOWN_FLAGS = new Set(['--web-only', '--server-only'])
const SCOPE_PREFIX = '--server-scope='

const args = process.argv.slice(2)
const unknown = args.filter(
  (arg) => !KNOWN_FLAGS.has(arg) && !arg.startsWith(SCOPE_PREFIX),
)
if (unknown.length > 0) {
  // 未知参数一律非 0：拼错一个 flag 就悄悄跑全量（或什么都不跑）都是假绿。
  console.error(`✖ 未知参数：${unknown.join(' ')}`)
  console.error('  可用参数：--web-only、--server-only、--server-scope=full|core')
  process.exit(2)
}

const webOnly = args.includes('--web-only')
const serverOnly = args.includes('--server-only')
if (webOnly && serverOnly) {
  // 两个都选会**一个套件都不跑**然后打印通过：必须拒绝，不能空跑报绿。
  console.error('✖ --web-only 与 --server-only 互斥：同时给等于零套件空跑，拒绝执行')
  process.exit(2)
}

const scopeArgs = args.filter((arg) => arg.startsWith(SCOPE_PREFIX))
if (scopeArgs.length > 1) {
  console.error(`✖ --server-scope 只能给一次：${scopeArgs.join(' ')}`)
  process.exit(2)
}
const serverScope = scopeArgs.length === 1 ? scopeArgs[0].slice(SCOPE_PREFIX.length) : 'full'
if (!['full', 'core'].includes(serverScope)) {
  console.error(`✖ 未知 --server-scope=${serverScope}（可选 full|core）`)
  process.exit(2)
}
if (webOnly && scopeArgs.length === 1) {
  console.error('✖ --web-only 与 --server-scope 同时给：服务端不跑，范围参数无效，拒绝执行')
  process.exit(2)
}

function run(label, command, commandArgs, cwd) {
  console.log(`\n=== ${label} ===`)
  const result = spawnSync(command, commandArgs, { cwd, stdio: 'inherit', env: process.env })
  if (result.error) {
    console.error(`✖ ${label} 无法启动：${result.error.message}`)
    process.exit(2)
  }
  if (result.signal) {
    console.error(`✖ ${label} 被信号 ${result.signal} 终止`)
    process.exit(1)
  }
  if (result.status !== 0) {
    console.error(`✖ ${label} 失败（退出码 ${result.status}）`)
    process.exit(result.status ?? 1)
  }
  console.log(`✔ ${label} 通过`)
}

function resolvePython() {
  for (const rel of ['.venv/bin/python', 'venv/bin/python']) {
    const abs = path.join(SERVER_DIR, rel)
    if (fs.existsSync(abs)) return abs
  }
  return process.env.PYTHON ?? 'python3'
}

function assertPytest(python) {
  const probe = spawnSync(python, ['-m', 'pytest', '--version'], {
    cwd: SERVER_DIR,
    encoding: 'utf8',
  })
  if (probe.error || probe.status !== 0) {
    console.error(
      `✖ 找不到可用的 pytest（解释器：${python}）。\n` +
        `  本卡不安装新依赖。请在 apps/server 下创建虚拟环境并安装：\n` +
        `    python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt\n` +
        `  或设置 PYTHON=<可用的解释器>。服务端用例不允许被静默跳过。`,
    )
    process.exit(2)
  }
  return (probe.stdout || '').trim().split('\n')[0]
}

function runServer() {
  const python = resolvePython()
  const version = assertPytest(python)
  console.log(`服务端解释器：${python}（${version}）`)
  const targets = serverScope === 'core' ? SERVER_CORE : []
  const label = serverScope === 'core' ? '服务端核心回归（pytest 子集）' : '服务端全量（pytest）'
  run(label, python, ['-m', 'pytest', ...targets], SERVER_DIR)
}

if (!serverOnly) {
  // 必须串行：pnpm -r 默认按 CPU 核数并行，client 的 jsdom worker 与 admin 同时拉起来
  // 会在 32G 机器上把 admin 进程 SIGKILL 掉（2026-12-01 复现两次，表现为
  // 「Failed [ELIFECYCLE] Command failed with signal SIGKILL」），而退出码 1 很容易
  // 被误读成"这次改动把测试搞坏了"。--workspace-concurrency=1 让各包依次跑。
  run('前端/共享套件（pnpm -r test，串行）', 'pnpm', ['-r', '--workspace-concurrency=1', 'test'], ROOT)
}
if (!webOnly) {
  runServer()
}

console.log('\n✔ 测试入口全部通过')
