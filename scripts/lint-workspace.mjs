#!/usr/bin/env node
/**
 * 一方源码规则检查（零新增依赖）。
 *
 * 为什么不是 ESLint / Ruff：本卡禁止新增依赖，仓库里也没有装任何 lint 引擎
 * （package.json 与 requirements-dev.txt 里都没有 eslint / prettier / ruff）。
 * 所以这里只用**仓库里已有的** TypeScript 编译器 API 与 Python 标准库 ast
 * 做真正的语法树规则扫描——不是 `tsc --noEmit` 改名，也不是 echo 占位脚本。
 * 完整 lint 能力（ESLint + Ruff）仍然缺失，已登记 docs/backlog.md，本脚本不冒充。
 *
 * 覆盖（一方源码全量，不是只看 diff）：
 *   apps/client/src、apps/admin/src、apps/client/electron、packages/*\/src、
 *   scripts、integrations/studios            → .ts .tsx .mts .cts .js .jsx .mjs .cjs
 *   apps/server/app、scripts、deploy/customer → .py（Python ast）
 *
 * 排除（第三方/构建产物/素材，规则不适用）：
 *   node_modules、**\/.venv、**\/dist、**\/build、release、__pycache__、.pytest_cache、
 *   apps/client/public/studios/**（上游原样内嵌包）、
 *   apps/client/src/vendor/**（Grok Bot Avatar 引擎，第三方 vendored）、
 *   apps/server/admin_dist/**（构建产物）、docs/**（文档与截图）。
 *
 * 规则（全部基于语法树/词法 token，注释与字符串里的同名字样不会误报）：
 *   R1 debugger-statement       禁止 `debugger` 语句
 *   R2 focused-test             禁止 it.only / describe.only / test.only / fit / fdescribe
 *   R3 skipped-test             禁止 it.skip / describe.skip / test.skip / xit / xdescribe
 *   R4 ts-suppression           禁止裸类型压制注释（@ts- 系列的 ignore / expect-error）
 *   R5 empty-catch              catch 块内既无语句也无注释（吞错）
 *   R6 console-in-app-source    apps/*\/src 与 packages/*\/src（非测试）禁止 console.log/debug
 *   P1 bare-except              禁止裸 `except:`
 *   P2 debug-breakpoint         禁止 breakpoint() / import pdb / pdb.set_trace()
 *
 * 局限（如实声明）：
 *   - 不检查代码风格、命名、导入顺序、圈复杂度；
 *   - 不做类型分析（那是 npm run typecheck 的职责，两者不混用）；
 *   - 不覆盖 .json/.md/.sh 等非源码资产；
 *   - 规则集有限，不能替代 ESLint/Ruff（见 backlog「工具链缺口」）。
 *
 * 自检：每次运行先跑内置**故意违规样例**，证明规则确实会报错（非 0 退出）；
 * 自检不通过时本脚本直接退出码 3，扫描结果不作为通过依据。
 */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

// ---------------------------------------------------------------- TS 引擎

const TS_CANDIDATES = [
  'node_modules/typescript',
  'apps/client/node_modules/typescript',
  'apps/admin/node_modules/typescript',
  'packages/shared/node_modules/typescript',
]

function loadTypeScript() {
  const req = createRequire(path.join(ROOT, 'package.json'))
  for (const candidate of TS_CANDIDATES) {
    const entry = path.join(ROOT, candidate, 'lib', 'typescript.js')
    if (fs.existsSync(entry)) return req(entry)
  }
  throw new Error(
    '找不到 typescript 运行时（已查找：' +
      TS_CANDIDATES.join('、') +
      '）。本卡禁止新增依赖，请先在工作区执行 pnpm install 再跑 lint。',
  )
}

// ---------------------------------------------------------------- 文件发现

const SKIP_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.venv',
  'dist',
  'build',
  'release',
  '__pycache__',
  '.pytest_cache',
  '.ruff_cache',
  '.superpowers',
  'admin_dist',
])

const TS_EXT = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const SCRIPT_KINDS = {
  '.ts': 'TS',
  '.tsx': 'TSX',
  '.mts': 'TS',
  '.cts': 'TS',
  '.js': 'JS',
  '.jsx': 'JSX',
  '.mjs': 'JS',
  '.cjs': 'JS',
}

function shouldSkipDir(absDir) {
  const rel = path.relative(ROOT, absDir).split(path.sep).join('/')
  if (rel.split('/').some((part) => SKIP_DIR_NAMES.has(part))) return true
  if (rel === 'docs') return true
  if (rel === 'apps/client/public/studios') return true
  if (rel.startsWith('apps/client/src/vendor')) return true
  return false
}

function walk(absDir, out = []) {
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    const abs = path.join(absDir, entry.name)
    if (entry.isDirectory()) {
      if (!shouldSkipDir(abs)) walk(abs, out)
    } else if (!entry.isSymbolicLink()) {
      out.push(abs)
    }
  }
  return out
}

function collect(roots, extensions) {
  const out = []
  for (const rel of roots) {
    const abs = path.join(ROOT, rel)
    if (!fs.existsSync(abs)) continue
    for (const file of walk(abs)) {
      if (extensions.has(path.extname(file))) out.push(file)
    }
  }
  return out.sort()
}

const TS_ROOTS = [
  'apps/client/src',
  'apps/admin/src',
  'apps/client/electron',
  'packages',
  'scripts',
  'integrations/studios',
]
const PY_ROOTS = ['apps/server/app', 'scripts', 'deploy/customer']

// ---------------------------------------------------------------- TS 规则

function isTestPath(rel) {
  return (
    /(^|\/)__tests__(\/|$)/.test(rel) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(rel) || /(^|\/)test\//.test(rel)
  )
}

/** 块级 token 是否含注释（避免把写了「有意忽略」注释的空 catch 判成吞错）。 */
function blockHasComment(ts, text, block) {
  const raw = text.slice(block.getStart(), block.getEnd())
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, raw)
  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      return true
    }
    token = scanner.scan()
  }
  return false
}

function lintTs(ts, text, rel, kindName) {
  const scriptKind = ts.ScriptKind[kindName] ?? ts.ScriptKind.TS
  const sourceFile = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind)
  const findings = []
  const inAppSource =
    (/^apps\/(client|admin)\/src\//.test(rel) || /^packages\/[^/]+\/src\//.test(rel)) && !isTestPath(rel)

  const report = (node, rule, message) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    findings.push({ line: line + 1, col: character + 1, rule, message })
  }

  const testObjects = new Set(['it', 'test', 'describe', 'bench', 'context'])
  const focusedIds = new Set(['fit', 'fdescribe', 'fbench'])
  const skippedIds = new Set(['xit', 'xdescribe', 'xtest', 'xbench'])
  const consoleMethods = new Set(['log', 'debug'])

  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.DebuggerStatement) {
      report(node, 'debugger-statement', '禁止提交 debugger 语句')
    }

    if (ts.isCatchClause(node) && ts.isBlock(node.block)) {
      if (node.block.statements.length === 0 && !blockHasComment(ts, text, node.block)) {
        report(node, 'empty-catch', 'catch 块为空（吞错）：至少要记录，或用注释说明为什么忽略')
      }
    }

    if (ts.isCallExpression(node)) {
      const callee = node.expression
      if (ts.isPropertyAccessExpression(callee)) {
        const obj = callee.expression
        const prop = callee.name.text
        if (ts.isIdentifier(obj) && testObjects.has(obj.text) && prop === 'only') {
          report(node, 'focused-test', `禁止 ${obj.text}.only：焦点测试会吞掉其余用例`)
        }
        if (ts.isIdentifier(obj) && testObjects.has(obj.text) && prop === 'skip') {
          report(node, 'skipped-test', `禁止 ${obj.text}.skip：跳过用例等于少验`)
        }
        if (ts.isIdentifier(obj) && obj.text === 'console' && consoleMethods.has(prop) && inAppSource) {
          report(node, 'console-in-app-source', `应用源码禁止 console.${prop}：用统一日志或移除`)
        }
      } else if (ts.isIdentifier(callee)) {
        if (focusedIds.has(callee.text)) {
          report(node, 'focused-test', `禁止 ${callee.text}：焦点测试会吞掉其余用例`)
        }
        if (skippedIds.has(callee.text)) {
          report(node, 'skipped-test', `禁止 ${callee.text}：跳过用例等于少验`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  // R4：用词法扫描器读注释 token，字符串字面量里的同名字样不会误报
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text)
  let token = scanner.scan()
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      if (/@ts-(ignore|expect-error)/.test(scanner.getTokenText())) {
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(scanner.getTokenPos())
        findings.push({
          line: line + 1,
          col: character + 1,
          rule: 'ts-suppression',
          message: '禁止裸类型压制注释（@ts- 系列）：修类型或写明原因',
        })
      }
    }
    token = scanner.scan()
  }

  return findings
}

// ---------------------------------------------------------------- Python 规则

const PY_CHECKER = String.raw`
import ast, json, sys

violations = []

def check(path, src):
    try:
        tree = ast.parse(src, filename=path)
    except SyntaxError as exc:
        violations.append({"file": path, "line": exc.lineno or 0, "col": exc.offset or 0,
                           "rule": "python-syntax", "message": "语法错误：" + str(exc.msg)})
        return
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler) and node.type is None:
            violations.append({"file": path, "line": node.lineno, "col": node.col_offset + 1,
                               "rule": "bare-except",
                               "message": "禁止裸 except:（会连 KeyboardInterrupt 一起吞掉）"})
        if isinstance(node, ast.Call):
            func = node.func
            if isinstance(func, ast.Name) and func.id == "breakpoint":
                violations.append({"file": path, "line": node.lineno, "col": node.col_offset + 1,
                                   "rule": "debug-breakpoint", "message": "禁止提交 breakpoint()"})
            if isinstance(func, ast.Attribute) and func.attr == "set_trace" \
                    and isinstance(func.value, ast.Name) and func.value.id == "pdb":
                violations.append({"file": path, "line": node.lineno, "col": node.col_offset + 1,
                                   "rule": "debug-breakpoint", "message": "禁止提交 pdb.set_trace()"})
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name in ("pdb", "ipdb", "pudb"):
                    violations.append({"file": path, "line": node.lineno, "col": node.col_offset + 1,
                                       "rule": "debug-breakpoint",
                                       "message": "禁止在生产源码 import " + alias.name})

for item in json.load(sys.stdin)["files"]:
    with open(item, encoding="utf-8") as fh:
        check(item, fh.read())

print(json.dumps(violations))
`

function pythonInterpreter() {
  for (const rel of ['.venv/bin/python', 'venv/bin/python']) {
    const abs = path.join(ROOT, 'apps/server', rel)
    if (fs.existsSync(abs)) return abs
  }
  return process.env.PYTHON ?? 'python3'
}

function runPythonChecker(files) {
  const python = pythonInterpreter()
  const result = spawnSync(python, ['-c', PY_CHECKER], {
    input: JSON.stringify({ files }),
    encoding: 'utf8',
    cwd: ROOT,
  })
  if (result.error) throw new Error(`无法启动 Python 解释器（${python}）：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(
      `Python 规则检查器异常退出（${python}，status=${result.status}）：\n${result.stderr || result.stdout}`,
    )
  }
  return JSON.parse(result.stdout.trim() || '[]')
}

// ---------------------------------------------------------------- 自检

function selfTest(ts) {
  const tsCases = [
    {
      name: 'debugger',
      rel: 'apps/client/src/__selftest__.ts',
      code: 'export function a() {\n  debugger\n}\n',
      rule: 'debugger-statement',
    },
    {
      name: 'focused-test',
      rel: 'apps/client/src/__selftest__.test.ts',
      code: "it.only('x', () => {\n  expect(1).toBe(1)\n})\n",
      rule: 'focused-test',
    },
    {
      name: 'skipped-test',
      rel: 'apps/client/src/__selftest__.test.ts',
      code: "describe.skip('x', () => {\n  it('y', () => {})\n})\n",
      rule: 'skipped-test',
    },
    {
      name: 'ts-suppression',
      rel: 'apps/client/src/__selftest__.ts',
      code: '// @ts-ignore 自检样例\nexport const x: number = 1\n',
      rule: 'ts-suppression',
    },
    {
      name: 'empty-catch',
      rel: 'apps/client/src/__selftest__.ts',
      code: 'try {\n  throw new Error("x")\n} catch {}\n',
      rule: 'empty-catch',
    },
    {
      name: 'console-in-app-source',
      rel: 'apps/client/src/__selftest__.ts',
      code: 'export function a() {\n  console.log("x")\n}\n',
      rule: 'console-in-app-source',
    },
    {
      name: '字符串字面量不误报',
      rel: 'apps/client/src/__selftest__.ts',
      code: 'export const s = "debugger it.only( @ts-ignore"\nexport const t = `console.log`\n',
      rule: null,
    },
    {
      name: '注释说明的空 catch 不误报',
      rel: 'apps/client/src/__selftest__.ts',
      code: 'try {\n  throw new Error("x")\n} catch {\n  /* 有意忽略：自检样例 */\n}\n',
      rule: null,
    },
  ]

  const failures = []
  for (const item of tsCases) {
    const findings = lintTs(ts, item.code, item.rel, 'TS')
    if (item.rule === null) {
      if (findings.length !== 0) {
        failures.push(`${item.name}: 期望 0 条，实际 ${findings.length} 条（${findings.map((f) => f.rule).join(',')}）`)
      }
    } else if (!findings.some((f) => f.rule === item.rule)) {
      failures.push(`${item.name}: 期望命中 ${item.rule}，实际 ${findings.length} 条`)
    }
  }

  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'huabu-lint-'))
  try {
    const bad = path.join(tmp, 'bad.py')
    fs.writeFileSync(bad, 'def f():\n    try:\n        pass\n    except:\n        breakpoint()\n')
    const badFindings = runPythonChecker([bad])
    for (const rule of ['bare-except', 'debug-breakpoint']) {
      if (!badFindings.some((f) => f.rule === rule)) failures.push(`python ${rule}: 未命中违规样例`)
    }
    const good = path.join(tmp, 'good.py')
    fs.writeFileSync(good, 'def f():\n    try:\n        pass\n    except ValueError:\n        pass\n')
    const goodFindings = runPythonChecker([good])
    if (goodFindings.length !== 0) failures.push(`python clean: 期望 0 条，实际 ${goodFindings.length} 条`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }

  if (failures.length > 0) {
    console.error('✖ lint 自检失败（规则本身不可信，本次结果作废）：')
    for (const failure of failures) console.error(`  - ${failure}`)
    process.exit(3)
  }
  console.log(`✔ lint 自检通过：${tsCases.length} 条 TS 样例 + Python 违规/干净样例各 1`)
}

// ---------------------------------------------------------------- 主流程

function main() {
  const ts = loadTypeScript()
  selfTest(ts)

  const tsFiles = collect(TS_ROOTS, TS_EXT)
  const pyFiles = collect(PY_ROOTS, new Set(['.py']))

  const findings = []
  for (const abs of tsFiles) {
    const rel = path.relative(ROOT, abs).split(path.sep).join('/')
    const kindName = SCRIPT_KINDS[path.extname(abs)]
    if (!kindName) continue
    for (const finding of lintTs(ts, fs.readFileSync(abs, 'utf8'), rel, kindName)) {
      findings.push({ file: rel, ...finding })
    }
  }
  for (const finding of runPythonChecker(pyFiles)) {
    findings.push({
      file: path.relative(ROOT, finding.file).split(path.sep).join('/'),
      line: finding.line,
      col: finding.col,
      rule: finding.rule,
      message: finding.message,
    })
  }

  findings.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))

  console.log(
    `扫描：TS/JS ${tsFiles.length} 个文件（R1-R6），Python ${pyFiles.length} 个文件（P1-P2）`,
  )
  if (findings.length === 0) {
    console.log('✔ 未发现违规')
    return
  }
  for (const finding of findings) {
    console.error(`${finding.file}:${finding.line}:${finding.col}  ${finding.rule}  ${finding.message}`)
  }
  console.error(`✖ 共 ${findings.length} 处违规`)
  process.exitCode = 1
}

main()
