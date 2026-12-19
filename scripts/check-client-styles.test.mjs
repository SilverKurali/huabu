import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const originalLog = console.log
const originalError = console.error
const originalExitCode = process.exitCode
console.log = () => {}
console.error = () => {}
const { auditClientStyles } = await import('./check-client-styles.mjs')
console.log = originalLog
console.error = originalError
process.exitCode = originalExitCode

const contract = fs.readFileSync(path.resolve('design/contract/tokens.css'), 'utf8')

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'client-style-audit-'))
  fs.mkdirSync(path.join(root, 'design/contract'), { recursive: true })
  fs.writeFileSync(path.join(root, 'design/contract/tokens.css'), contract)
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(root, name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, text)
  }
  return root
}

function audit(files) {
  assert.equal(typeof auditClientStyles, 'function', '检查器必须暴露可变异测试的 auditClientStyles API')
  const root = fixture(files)
  try {
    return auditClientStyles({ root })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function rules(result) {
  return new Set(result.findings.map((finding) => finding.rule))
}

const cleanCss = `
.x {
  color: var(--brand, #04caf6);
  z-index: var(--z-overlay, 90);
  border-radius: var(--radius-control, 10px);
  font-size: var(--fs-body, 14px);
  padding: var(--space-5, 20px);
  transition: color var(--motion-instant, 100ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
}
@media (prefers-reduced-motion: no-preference) {
  .x {
    transition: transform var(--motion-fast, 150ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1));
    animation: pulse calc(var(--motion-enter, 250ms) * 4) linear infinite;
  }
}
`

test('干净样例包含 index.css 与合法回退，不产生假阳性', () => {
  const result = audit({ 'apps/client/src/index.css': cleanCss })
  assert.equal(typeof auditClientStyles, 'function')
  assert.deepEqual(result.findings, [])
})

test('变异：任意源码声明不能让非 contract 变量自注册为合法', () => {
  const result = audit({
    'apps/client/src/index.css': ':root { --local-brand: #04caf6; } .x { color: var(--local-brand, #04caf6); }',
  })
  assert.ok(rules(result).has('ghost-var'))
})

test('变异：index.css 的数字层级与无回退变量必须命中', () => {
  const result = audit({
    'apps/client/src/index.css': '.x { z-index: 2000; color: var(--brand); }',
  })
  assert.equal(typeof auditClientStyles, 'function')
  assert.ok(rules(result).has('z-literal'))
  assert.ok(rules(result).has('missing-fallback'))
})

test('变异：递归扫描嵌套 ghost 及其缺失回退', () => {
  const result = audit({
    'apps/client/src/index.css': ':root { --local: #04caf6; } .x { color: var(--local, var(--ghost)); }',
  })
  assert.equal(typeof auditClientStyles, 'function')
  assert.ok(rules(result).has('ghost-var'))
  assert.ok(rules(result).has('missing-fallback'))
})

test('变异：inline z、radius、字阶和 ghost 全量命中', () => {
  const result = audit({
    'apps/client/src/Example.tsx': "const style = { zIndex: 3000, borderRadius: 8, fontSize: 15, color: 'var(--bg-float)' }",
  })
  assert.equal(typeof auditClientStyles, 'function')
  for (const rule of ['z-literal', 'radius', 'font-scale', 'ghost-var', 'missing-fallback']) {
    assert.ok(rules(result).has(rule), `缺少 ${rule}`)
  }
})

test('变异：admin/src 的未注册导航槽与第二品牌色必须命中', () => {
  const result = audit({
    'apps/admin/src/index.css': '.x { background: var(--nav-selected-bg, #6366f1); }',
  })
  assert.equal(result.scanned, 1)
  assert.ok(rules(result).has('ghost-var'))
  assert.ok(rules(result).has('second-brand'))
})

test('admin AntD 运行时变量与测试反例不产生假阳性', () => {
  const result = audit({
    'apps/admin/src/pages/Forum.tsx': "const style = { color: 'var(--ant-color-border)' }",
    'apps/admin/src/__tests__/theme.test.ts': "const legacy = '#6366f1'",
  })
  assert.deepEqual(result.findings, [])
})

test('变异：left/width 过渡和未 opt-in 的空间运动必须命中', () => {
  const result = audit({
    'apps/client/src/index.css': `
      .a { transition: left var(--motion-fast, 150ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)); }
      .b { transition: width var(--motion-fast, 150ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)); }
      .c { transition: transform var(--motion-fast, 150ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)); }
    `,
  })
  assert.equal(typeof auditClientStyles, 'function')
  assert.ok(rules(result).has('forbidden-spatial-transition'))
  assert.ok(rules(result).has('reduced-motion'))
})

test('变异：ErrorDrawer 不得豁免，缺回退/radius/motion 全部命中', () => {
  const result = audit({
    'apps/client/src/task/ErrorDrawer.tsx': "const style = { background: 'var(--float-bg)', borderRadius: 999, transition: 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1)' }",
  })
  assert.ok(rules(result).has('missing-fallback'))
  assert.ok(rules(result).has('radius'))
  assert.ok(rules(result).has('motion-token'))
  assert.ok(rules(result).has('reduced-motion'))
})

test('变异：hover/连接态 transform 与 box-shadow 必须受 reduced-motion 约束', () => {
  const result = audit({
    'apps/client/src/index.css': `
      .handle:hover { scale: 1.3; box-shadow: 0 0 0 3px #04caf699; }
      .handle.connectingto.valid { transform: translateX(2px); }
      .handle.connectingfrom { box-shadow: 0 0 0 3px #04caf699; }
    `,
  })
  assert.ok(rules(result).has('reduced-motion'))
})

test('变异：calc 保留非 4pt 偏移必须命中', () => {
  const result = audit({
    'apps/client/src/index.css': '.x { padding: calc(var(--space-4, 16px) - 2px); }',
  })
  assert.ok(rules(result).has('non-grid-space'))
})

test('变异：box-shadow 持续过渡必须命中', () => {
  const result = audit({
    'apps/client/src/index.css': '.x { transition: box-shadow var(--motion-fast, 150ms) var(--ease-standard, cubic-bezier(0.2, 0, 0, 1)); }',
  })
  assert.ok(rules(result).has('forbidden-shadow-transition'))
})

test('变异：私有曲线与 inline 循环动画必须命中', () => {
  const result = audit({
    'apps/client/src/Example.tsx': "const style = { animation: 'huabu-spin 0.9s linear infinite', transition: 'transform 220ms cubic-bezier(0.4, 0, 0.2, 1)' }",
  })
  assert.equal(typeof auditClientStyles, 'function')
  assert.ok(rules(result).has('motion-token'))
  assert.ok(rules(result).has('reduced-motion'))
})
