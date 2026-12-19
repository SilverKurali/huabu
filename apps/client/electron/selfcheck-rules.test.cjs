'use strict'
// 自检规则单测：堵住「asar 里是旧主进程，自检却用仓库新源码」的假通过。
const test = require('node:test')
const assert = require('node:assert/strict')

const { isPackagedRuntimeFile, verifyArtifactIntegrity, evaluateChecks } = require('./selfcheck-rules.cjs')

const REPO_PACKAGE = { main: 'electron/main.cjs', version: '0.2.0' }

test('运行期文件清单：排除测试与自检 CLI', () => {
  assert.equal(isPackagedRuntimeFile('electron/main.cjs'), true)
  assert.equal(isPackagedRuntimeFile('electron/protocol.cjs'), true)
  assert.equal(isPackagedRuntimeFile('electron/main.test.cjs'), false)
  assert.equal(isPackagedRuntimeFile('electron/protocol-selfcheck.cjs'), false)
  assert.equal(isPackagedRuntimeFile('electron/selfcheck-rules.cjs'), false)
  assert.equal(isPackagedRuntimeFile('dist/index.html'), false)
  assert.equal(isPackagedRuntimeFile('electron/preload.txt'), false)
})

test('完整一致时通过', () => {
  const result = verifyArtifactIntegrity({
    repoPackage: REPO_PACKAGE,
    asarPackage: { main: 'electron/main.cjs', version: '0.2.0' },
    repoHashes: { 'electron/main.cjs': 'a', 'electron/protocol.cjs': 'b' },
    asarHashes: { 'electron/main.cjs': 'a', 'electron/protocol.cjs': 'b' },
    asarFiles: ['electron/main.cjs', 'electron/protocol.cjs', 'dist/index.html'],
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.problems, [])
  assert.deepEqual(result.runtimeFiles, ['electron/main.cjs', 'electron/protocol.cjs'])
})

test('版本或入口不一致时失败（包旧/配置漂移）', () => {
  const result = verifyArtifactIntegrity({
    repoPackage: REPO_PACKAGE,
    asarPackage: { main: 'electron/main.cjs', version: '0.1.0' },
    repoHashes: { 'electron/main.cjs': 'a' },
    asarHashes: { 'electron/main.cjs': 'a' },
    asarFiles: ['electron/main.cjs'],
  })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.includes('package.version')))
})

test('缺少 package.json 或 main 不一致都失败', () => {
  const noPackage = verifyArtifactIntegrity({
    repoPackage: REPO_PACKAGE,
    asarPackage: null,
    repoHashes: { 'electron/main.cjs': 'a' },
    asarHashes: { 'electron/main.cjs': 'a' },
    asarFiles: [],
  })
  assert.equal(noPackage.ok, false)
  assert.ok(noPackage.problems.some((p) => p.includes('缺少 package.json')))

  const wrongMain = verifyArtifactIntegrity({
    repoPackage: REPO_PACKAGE,
    asarPackage: { main: 'electron/old-main.cjs', version: '0.2.0' },
    repoHashes: { 'electron/main.cjs': 'a' },
    asarHashes: { 'electron/main.cjs': 'a' },
    asarFiles: [],
  })
  assert.equal(wrongMain.ok, false)
  assert.ok(wrongMain.problems.some((p) => p.includes('package.main')))
})

test('主进程哈希不一致时失败（这正是「包旧代码」）', () => {
  const result = verifyArtifactIntegrity({
    repoPackage: REPO_PACKAGE,
    asarPackage: { main: 'electron/main.cjs', version: '0.2.0' },
    repoHashes: { 'electron/main.cjs': 'new-hash' },
    asarHashes: { 'electron/main.cjs': 'old-hash' },
    asarFiles: ['electron/main.cjs'],
  })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.includes('旧包/旧主进程')))
})

test('asar 缺少运行期模块时失败', () => {
  const result = verifyArtifactIntegrity({
    repoPackage: REPO_PACKAGE,
    asarPackage: { main: 'electron/main.cjs', version: '0.2.0' },
    repoHashes: { 'electron/main.cjs': 'a', 'electron/navigation.cjs': 'c' },
    asarHashes: { 'electron/main.cjs': 'a' },
    asarFiles: ['electron/main.cjs'],
  })
  assert.equal(result.ok, false)
  assert.ok(result.problems.some((p) => p.includes('缺少运行期模块 electron/navigation.cjs')))
})

test('asar 内混入测试或自检 CLI 时失败', () => {
  const result = verifyArtifactIntegrity({
    repoPackage: REPO_PACKAGE,
    asarPackage: { main: 'electron/main.cjs', version: '0.2.0' },
    repoHashes: { 'electron/main.cjs': 'a' },
    asarHashes: { 'electron/main.cjs': 'a' },
    asarFiles: [
      'electron/main.cjs',
      'electron/main.test.cjs',
      'electron/protocol-selfcheck.cjs',
      'electron/selfcheck-rules.cjs',
    ],
  })
  assert.equal(result.ok, false)
  assert.equal(result.problems.filter((p) => p.includes('开发用文件')).length, 3)
})

test('检查项汇总：任一项 pass 不是 true 即不通过', () => {
  const allPass = evaluateChecks([
    { name: 'a', pass: true },
    { name: 'b', pass: true },
  ])
  assert.equal(allPass.ok, true)
  assert.equal(allPass.pass, 2)

  const oneFail = evaluateChecks([
    { name: 'a', pass: true },
    { name: 'b', pass: false },
    { name: 'c' },
  ])
  assert.equal(oneFail.ok, false)
  assert.equal(oneFail.fail, 2)
  assert.deepEqual(oneFail.failedNames, ['b', 'c'])

  assert.equal(evaluateChecks([]).ok, false, '空检查集不能算通过')
})
