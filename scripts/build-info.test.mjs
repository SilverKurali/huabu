import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  buildInfoPlugin,
  collectBuildInfo,
  collectServerBuildMeta,
  serializeBuildInfo,
  serializeServerBuildMeta,
} from './build-info.mjs'

const REPO_ROOT = path.resolve(import.meta.dirname, '..')
const CLI = path.join(REPO_ROOT, 'scripts', 'build-info.mjs')
const ADMIN_PKG = path.join(REPO_ROOT, 'apps', 'admin', 'package.json')

const FIXED_NOW = () => new Date('2026-10-31T09:30:00Z')

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

const realExec = (args, { cwd }) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'build-info@example.invalid')
  git(dir, 'config', 'user.name', 'build-info test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  fs.writeFileSync(path.join(dir, 'seed.txt'), 'seed\n')
  git(dir, 'add', 'seed.txt')
  git(dir, 'commit', '-qm', 'seed')
  return git(dir, 'rev-parse', 'HEAD')
}

async function tempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

function runCli(args) {
  const out = execFileSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return out
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

// ---------------------------------------------------------------- 组件身份来源

test('client/admin 身份：version 由调用方传入，revision 来自真实仓库，对象冻结', () => {
  const info = collectBuildInfo({ root: REPO_ROOT, version: '9.9.9' })
  assert.equal(info.version, '9.9.9')
  assert.match(info.revision, /^[0-9a-f]{40}$/)
  assert.equal(info.revision, git(REPO_ROOT, 'rev-parse', 'HEAD'))
  assert.equal(typeof info.dirty, 'boolean')
  assert.match(info.built_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)
  assert.equal(Object.isFrozen(info), true)
  assert.deepEqual(Object.keys(info), ['version', 'revision', 'built_at', 'dirty'])
})

test('server 元数据刻意不含 version：服务端版本只能来自代码常量', () => {
  const meta = collectServerBuildMeta({ root: REPO_ROOT })
  assert.deepEqual(Object.keys(meta), ['revision', 'built_at', 'dirty'])
  assert.match(meta.revision, /^[0-9a-f]{40}$/)
  assert.equal(Object.isFrozen(meta), true)
})

test('序列化结果不含绝对路径、主机名与其它环境噪声', () => {
  const info = collectBuildInfo({ root: REPO_ROOT, version: '1.2.3' })
  const text = serializeBuildInfo(info)
  assert.ok(!text.includes(REPO_ROOT), '不能写入仓库绝对路径')
  assert.ok(!text.includes(os.hostname()), '不能写入主机名')
  assert.ok(!text.includes(process.env.HOME ?? '\u0000'), '不能写入家目录')
  assert.deepEqual(JSON.parse(text), info)
})

// ---------------------------------------------------------------- 环境覆盖语义

test('显式 revision 但未给 dirty：dirty 必须是未知，不能拿去读当前仓库', () => {
  const info = collectBuildInfo({
    root: REPO_ROOT,
    version: '1.0.0',
    env: { HUABU_REVISION: 'ABCDEF1234567' },
    now: FIXED_NOW,
  })
  assert.equal(info.revision, 'abcdef1234567')
  assert.equal(info.dirty, null)
  assert.equal(info.built_at, '2026-10-31T09:30:00Z')
})

test('dirty 的三种合法写法与空值', () => {
  const base = { root: REPO_ROOT, version: '1.0.0', now: FIXED_NOW }
  const cases = [
    ['1', true],
    ['true', true],
    ['TRUE', true],
    ['0', false],
    ['false', false],
    ['False', false],
    ['', null],
  ]
  for (const [raw, expected] of cases) {
    const info = collectBuildInfo({ ...base, env: { HUABU_REVISION: 'abcdef1', HUABU_DIRTY: raw } })
    assert.equal(info.dirty, expected, `HUABU_DIRTY=${JSON.stringify(raw)}`)
  }
})

test('非法 revision / 日期 / dirty 必须在构建期报错，而不是静默降级', () => {
  const base = { root: REPO_ROOT, version: '1.0.0', now: FIXED_NOW }
  assert.throws(() => collectBuildInfo({ ...base, env: { HUABU_REVISION: 'not-a-sha' } }), /HUABU_REVISION/)
  assert.throws(
    () => collectBuildInfo({ ...base, env: { HUABU_REVISION: 'abcdef1', HUABU_BUILT_AT: '31/10/2026' } }),
    /HUABU_BUILT_AT/,
  )
  assert.throws(
    () => collectBuildInfo({ ...base, env: { HUABU_REVISION: 'abcdef1', HUABU_DIRTY: 'maybe' } }),
    /HUABU_DIRTY/,
  )
  assert.throws(
    () => collectBuildInfo({ ...base, env: { HUABU_REVISION: 'abcdef1', SOURCE_DATE_EPOCH: '12.5' } }),
    /SOURCE_DATE_EPOCH/,
  )
})

test('构建时间只接受日历上真实存在的 YYYY-MM-DDTHH:mm:ssZ', () => {
  const base = { root: REPO_ROOT, version: '1.0.0', env: { HUABU_REVISION: 'abcdef1' } }
  const accepts = ['2026-10-31T09:30:00Z', '2028-02-29T23:59:59Z', '1970-01-01T00:00:00Z']
  for (const value of accepts) {
    const info = collectBuildInfo({ ...base, env: { ...base.env, HUABU_BUILT_AT: value } })
    assert.equal(info.built_at, value, value)
  }

  // Date.parse 会把下面这些「猜」成合法时间（2026-02-30 → 3 月 2 日、123 → 0122 年），
  // 所以必须自己回读校验；任何一条被放过，产物里就会躺着一个假构建时间。
  const rejects = [
    '2026-02-30T00:00:00Z', // 不存在的日期
    '2027-02-29T00:00:00Z', // 非闰年的 2 月 29 日
    '123', // 会被猜成 0122 年
    '2026-10-31', // 只有日期
    '2026-10-31T09:30:00', // 缺时区
    '2026-10-31T09:30:00+08:00', // 非 UTC：契约只收 Z
    '2026-10-31T24:00:00Z', // 24 时
    '2026-13-01T00:00:00Z', // 13 月
    '2026-10-31T09:30:60Z', // 60 秒
    '2026-10-31T09:30:00.500Z', // 亚秒精度不在契约内
  ]
  for (const value of rejects) {
    assert.throws(
      () => collectBuildInfo({ ...base, env: { ...base.env, HUABU_BUILT_AT: value } }),
      /HUABU_BUILT_AT/,
      value,
    )
  }
})

test('SOURCE_DATE_EPOCH 越界或非整数明确报错', () => {
  const base = { root: REPO_ROOT, version: '1.0.0', env: { HUABU_REVISION: 'abcdef1' } }
  for (const epoch of ['12.5', '-1', '253402300800', '99999999999999']) {
    assert.throws(
      () => collectBuildInfo({ ...base, env: { ...base.env, SOURCE_DATE_EPOCH: epoch } }),
      /SOURCE_DATE_EPOCH/,
      epoch,
    )
  }
  const edge = collectBuildInfo({ ...base, env: { ...base.env, SOURCE_DATE_EPOCH: '253402300799' } })
  assert.equal(edge.built_at, '9999-12-31T23:59:59Z')
})

test('SOURCE_DATE_EPOCH 可用于可复现构建', () => {
  const info = collectBuildInfo({
    root: REPO_ROOT,
    version: '1.0.0',
    env: { HUABU_REVISION: 'abcdef1', SOURCE_DATE_EPOCH: '1767225605' },
  })
  assert.equal(info.built_at, '2026-01-01T00:00:05Z')
})

// ---------------------------------------------------------------- 无 git 语义

test('无 .git：不报错、不假报 revision，dirty 也是未知', async () => {
  const dir = await tempDir('huabu-bi-nogit-')
  const info = collectBuildInfo({ root: dir, version: '1.0.0', env: {}, now: FIXED_NOW })
  assert.equal(info.revision, null)
  assert.equal(info.dirty, null)
  assert.equal(info.version, '1.0.0')
  const meta = collectServerBuildMeta({ root: dir, env: {}, now: FIXED_NOW })
  assert.deepEqual(meta, { revision: null, built_at: '2026-10-31T09:30:00Z', dirty: null })
})

test('无 .git 时不得读取上级目录里的另一个仓库身份', async () => {
  const parent = await tempDir('huabu-bi-parent-')
  const parentRevision = initRepo(parent)
  const child = path.join(parent, 'nested', 'project')
  fs.mkdirSync(child, { recursive: true })

  const leaked = collectBuildInfo({ root: child, version: '1.0.0', env: {}, now: FIXED_NOW })
  assert.equal(leaked.revision, null, '子目录不是仓库，不能冒用上级仓库的 commit')
  assert.equal(leaked.dirty, null)

  const own = collectBuildInfo({ root: parent, version: '1.0.0', env: {}, now: FIXED_NOW })
  assert.equal(own.revision, parentRevision)
})

test('git status 失败时 dirty 为未知，绝不能误报 clean', async () => {
  const repo = await tempDir('huabu-bi-statusfail-')
  const revision = initRepo(repo)
  const exec = (args, opts) => {
    if (args[0] === 'status') throw new Error('git status unavailable')
    return realExec(args, opts)
  }
  const info = collectBuildInfo({ root: repo, version: '1.0.0', env: {}, now: FIXED_NOW, exec })
  assert.equal(info.revision, revision)
  assert.equal(info.dirty, null)
})

// ---------------------------------------------------------------- 持久产物冻结

test('持久化 artifact：HEAD 变化后旧文件身份不变，新构建才更新', async () => {
  const repo = await tempDir('huabu-bi-artifact-')
  const first = initRepo(repo)
  const artifact = path.join(repo, 'build-info.server.json')
  runCli(['--component', 'server', '--root', repo, '--out', artifact])

  const before = JSON.parse(fs.readFileSync(artifact, 'utf8'))
  assert.equal(before.revision, first)

  fs.writeFileSync(path.join(repo, 'second.txt'), 'second\n')
  git(repo, 'add', 'second.txt')
  git(repo, 'commit', '-qm', 'second')
  const second = git(repo, 'rev-parse', 'HEAD')
  assert.notEqual(second, first)

  const after = JSON.parse(fs.readFileSync(artifact, 'utf8'))
  assert.deepEqual(after, before, '已有 artifact 不能因为 HEAD 前进而改写')

  const fresh = collectServerBuildMeta({ root: repo, env: {}, now: FIXED_NOW })
  assert.equal(fresh.revision, second)
})

// ---------------------------------------------------------------- 真实小构建

test('真实 vite 构建：dist/build-info.json 与 bundle 常量一致，HEAD 前进不影响旧产物', async () => {
  const requireFromAdmin = createRequire(ADMIN_PKG)
  const viteEntry = requireFromAdmin.resolve('vite')
  const { build } = await import(pathToFileURL(viteEntry).href)

  const repo = await tempDir('huabu-bi-vite-')
  const first = initRepo(repo)
  fs.writeFileSync(
    path.join(repo, 'index.html'),
    '<!doctype html><html><body><div id="app"></div><script type="module" src="./main.js"></script></body></html>',
  )
  fs.writeFileSync(
    path.join(repo, 'main.js'),
    'window.__BUILD_INFO__ = __BUILD_INFO__\n',
  )

  const info = collectBuildInfo({ root: repo, version: '3.4.5', env: {}, now: FIXED_NOW })
  assert.equal(info.revision, first)

  await build({
    root: repo,
    configFile: false,
    logLevel: 'silent',
    define: { __BUILD_INFO__: serializeBuildInfo(info) },
    plugins: [buildInfoPlugin(info)],
    build: { outDir: 'dist', emptyOutDir: true, minify: false },
  })

  const distDir = path.join(repo, 'dist')
  const jsonPath = path.join(distDir, 'build-info.json')
  assert.ok(fs.existsSync(jsonPath), 'dist 必须产出 build-info.json')
  const fromDist = JSON.parse(fs.readFileSync(jsonPath, 'utf8'))
  assert.deepEqual(fromDist, info, 'dist/build-info.json 必须与构建身份完全相同')

  const bundleFile = fs
    .readdirSync(path.join(distDir, 'assets'))
    .find((name) => name.endsWith('.js'))
  const bundle = fs.readFileSync(path.join(distDir, 'assets', bundleFile), 'utf8')
  assert.ok(bundle.includes(info.revision), 'bundle 内的常量必须含同一 revision')
  assert.ok(bundle.includes(info.built_at), 'bundle 内的常量必须含同一 built_at')

  const before = { json: sha256(jsonPath), bundle: sha256(path.join(distDir, 'assets', bundleFile)) }

  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'advance')
  const second = git(repo, 'rev-parse', 'HEAD')
  assert.notEqual(second, first)

  assert.equal(sha256(jsonPath), before.json, 'HEAD 前进后不重建，dist 身份必须不变')
  assert.equal(sha256(path.join(distDir, 'assets', bundleFile)), before.bundle)
  assert.equal(JSON.parse(fs.readFileSync(jsonPath, 'utf8')).revision, first)
  assert.equal(collectBuildInfo({ root: repo, version: '3.4.5', env: {}, now: FIXED_NOW }).revision, second)
})

// ---------------------------------------------------------------- CLI 契约

test('CLI --component client 读取该组件 package.json 的版本', async () => {
  const repo = await tempDir('huabu-bi-cli-client-')
  initRepo(repo)
  fs.mkdirSync(path.join(repo, 'apps', 'client'), { recursive: true })
  fs.writeFileSync(
    path.join(repo, 'apps', 'client', 'package.json'),
    JSON.stringify({ name: '@huabu/client', version: '7.8.9' }),
  )
  git(repo, 'add', '-A')
  git(repo, 'commit', '-qm', 'client pkg')
  const payload = JSON.parse(runCli(['--component', 'client', '--root', repo]))
  assert.equal(payload.version, '7.8.9')
  assert.equal(payload.revision, git(repo, 'rev-parse', 'HEAD'))
})

test('CLI 遇到非法环境变量时以非零退出码失败', async () => {
  assert.throws(
    () =>
      execFileSync(process.execPath, [CLI, '--component', 'server', '--root', REPO_ROOT], {
        encoding: 'utf8',
        env: { ...process.env, HUABU_REVISION: 'nope' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    (error) => error.status === 1 && /HUABU_REVISION/.test(String(error.stderr)),
  )
})

test('serialize 的输出顺序固定，避免产物抖动', () => {
  const info = collectBuildInfo({ root: REPO_ROOT, version: '1.0.0', env: {}, now: FIXED_NOW })
  assert.equal(
    serializeBuildInfo(info),
    JSON.stringify({
      version: '1.0.0',
      revision: info.revision,
      built_at: '2026-10-31T09:30:00Z',
      dirty: info.dirty,
    }),
  )
  const meta = collectServerBuildMeta({ root: REPO_ROOT, env: {}, now: FIXED_NOW })
  assert.equal(
    serializeServerBuildMeta(meta),
    JSON.stringify({ revision: meta.revision, built_at: '2026-10-31T09:30:00Z', dirty: meta.dirty }),
  )
})
