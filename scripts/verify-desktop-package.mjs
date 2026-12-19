#!/usr/bin/env node
// 桌面交付物校验（打包会话自有脚本，纯 Node，无 Electron、无网络）。
//
// 子命令：
//   ledger  --dist <dir> [--out <json>]          资源账本：dist 逐文件 + electron 运行期模块 + package.json
//   asar    --asar <app.asar> --ledger <json>    asar 逐条比对（dist / 运行期模块 / package.main+version / 无测试文件）
//   win     --exe <file> [...] [--json-out <f>]  PE 头、NSIS 结构、7z 载荷、sha256
//
// 设计取向：
//   - dist 与 electron 运行期文件都按 sha256 逐文件比对，不靠「体积差不多」；
//   - asar 里出现旧 main.cjs 会被判失败（这正是「包旧主进程」）；
//   - asar 里出现 *.test.cjs / protocol-selfcheck.cjs 判失败；
//   - studios 的 wasm / 字体 / 分片 / language.js 缺失即失败。
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')

const REQUIRED_STUDIO_FILES = [
  'studios/filmcraft/filmcraft_web_bg.wasm',
  'studios/filmcraft/filmcraft_web.js',
  'studios/filmcraft/studio.html',
  'studios/photocraft/studio.html',
  'studios/photocraft/photocraft-web-boot-732dcd0bf6648b6f_bg.wasm',
  'studios/photocraft/fonts/noto-sans-sc/NotoSansSC-Work5-Regular.ttf',
  'studios/photocraft/app/parts.txt',
  'studios/language.js',
]

const NODE_MODULE_ALLOWLIST = ['node_modules/@huabu/shared']

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function gitCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

function argValue(argv, name) {
  const i = argv.indexOf(name)
  if (i === -1) return undefined
  const v = argv[i + 1]
  return v && !v.startsWith('--') ? v : undefined
}

function argValues(argv, name) {
  const out = []
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === name && argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[i + 1])
  }
  return out
}

// electron-builder 默认剔除 .gitignore 一类文件，账本不把它们当交付内容
const PACKAGER_EXCLUDED_BASENAMES = new Set(['.gitignore'])

async function walk(dir, base = dir, out = [], skipped = []) {
  const entries = await fsp.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) await walk(abs, base, out, skipped)
    else if (entry.isFile()) {
      const rel = path.relative(base, abs).split(path.sep).join('/')
      if (PACKAGER_EXCLUDED_BASENAMES.has(entry.name)) skipped.push(rel)
      else out.push(rel)
    }
  }
  return { files: out, skipped }
}

function isPackagedRuntimeFile(relPath) {
  if (!relPath.startsWith('electron/') || !relPath.endsWith('.cjs')) return false
  const base = relPath.slice('electron/'.length)
  if (/\.test\.cjs$/.test(base)) return false
  if (/^protocol-selfcheck\.cjs$/.test(base)) return false
  if (/^selfcheck-rules\.cjs$/.test(base)) return false
  return true
}

async function hashTree(dir, files) {
  const out = []
  for (const rel of files) {
    const buf = await fsp.readFile(path.join(dir, rel))
    out.push({ path: rel, bytes: buf.length, sha256: sha256(buf) })
  }
  return out
}

async function cmdLedger(argv) {
  const clientDir = path.resolve(REPO_ROOT, 'apps/client')
  const dist = path.resolve(REPO_ROOT, argValue(argv, '--dist') || 'apps/client/dist')
  const out = argValue(argv, '--out')

  const walked = await walk(dist)
  const files = walked.files.sort()
  const entries = await hashTree(dist, files)

  const electronWalk = await walk(path.join(clientDir, 'electron'))
  const runtimeFiles = electronWalk.files
    .map((rel) => `electron/${rel}`)
    .filter(isPackagedRuntimeFile)
    .sort()
  const updaterBundleRel = 'out/electron-updater.cjs'
  if (fs.existsSync(path.join(clientDir, updaterBundleRel))) {
    runtimeFiles.push(updaterBundleRel)
    runtimeFiles.sort()
  }
  const runtimeEntries = await hashTree(clientDir, runtimeFiles)

  const pkgBuf = await fsp.readFile(path.join(clientDir, 'package.json'))
  const pkg = JSON.parse(pkgBuf.toString('utf8'))

  const missing = REQUIRED_STUDIO_FILES.filter((r) => !entries.some((e) => e.path === r))
  const ledger = {
    schema: 2,
    kind: 'huabu-desktop-resource-ledger',
    generatedAt: new Date().toISOString(),
    commit: gitCommit(),
    dist,
    fileCount: entries.length,
    totalBytes: entries.reduce((a, e) => a + e.bytes, 0),
    missingRequired: missing,
    skippedByPackager: walked.skipped.sort(),
    files: entries,
    runtime: {
      main: pkg.main,
      version: pkg.version,
      packageJsonSha256: sha256(pkgBuf),
      files: runtimeEntries,
    },
  }
  if (out) {
    const target = path.resolve(REPO_ROOT, out)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, `${JSON.stringify(ledger, null, 2)}\n`)
  }
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: missing.length === 0,
        fileCount: ledger.fileCount,
        totalBytes: ledger.totalBytes,
        runtimeFiles: runtimeEntries.length,
        version: ledger.runtime.version,
        main: ledger.runtime.main,
        missingRequired: missing,
        out: out || null,
      },
      null,
      2,
    )}\n`,
  )
  return missing.length === 0 ? 0 : 1
}

/** 解析 asar：返回 {dataStart, entries: Map<relPath, {size, offset}>} */
async function readAsarIndex(asarPath) {
  const fh = await fsp.open(asarPath, 'r')
  try {
    const head = Buffer.alloc(16)
    await fh.read(head, 0, 16, 0)
    // asar 头布局（实测 Electron 33）：[u32=4][u32 payloadSize][u32 headerSize][u32 jsonLen][json...]
    const payloadSize = head.readUInt32LE(4)
    const jsonLen = head.readUInt32LE(12)
    if (jsonLen <= 0 || jsonLen > 64 * 1024 * 1024 || payloadSize < jsonLen) {
      throw new Error(`asar header 异常（payload=${payloadSize}, jsonLen=${jsonLen}）`)
    }
    const jsonBuf = Buffer.alloc(jsonLen)
    await fh.read(jsonBuf, 0, jsonLen, 16)
    const tree = JSON.parse(jsonBuf.toString('utf8'))
    const dataStart = Math.ceil((8 + payloadSize) / 4) * 4
    const entries = new Map()
    const walkTree = (node, prefix) => {
      for (const [name, value] of Object.entries(node.files || {})) {
        const rel = prefix ? `${prefix}/${name}` : name
        if (value.files) walkTree(value, rel)
        else entries.set(rel, { size: Number(value.size) || 0, offset: Number(value.offset) || 0 })
      }
    }
    walkTree(tree, '')
    return { entries, dataStart }
  } finally {
    await fh.close()
  }
}

async function readAsarFile(asarPath, index, relPath) {
  const entry = index.entries.get(relPath)
  if (!entry) return null
  const fh = await fsp.open(asarPath, 'r')
  try {
    const buf = Buffer.alloc(entry.size)
    if (entry.size > 0) await fh.read(buf, 0, entry.size, index.dataStart + entry.offset)
    return buf
  } finally {
    await fh.close()
  }
}

async function cmdAsar(argv) {
  const asarPath = path.resolve(REPO_ROOT, argValue(argv, '--asar') || '')
  const ledgerPath = path.resolve(REPO_ROOT, argValue(argv, '--ledger') || '')
  const json = argValue(argv, '--json-out')
  const asArray = argv.includes('--json')

  const ledger = JSON.parse(await fsp.readFile(ledgerPath, 'utf8'))
  const index = await readAsarIndex(asarPath)
  const problems = []
  let checked = 0

  // 1) dist 逐文件哈希
  for (const file of ledger.files) {
    const asarRel = `dist/${file.path}`
    const buf = await readAsarFile(asarPath, index, asarRel)
    if (!buf) {
      problems.push(`asar 缺少 ${asarRel}`)
      continue
    }
    const digest = sha256(buf)
    if (digest !== file.sha256 || buf.length !== file.bytes) {
      problems.push(`asar 内容不一致 ${asarRel}（asar ${buf.length}B/${digest.slice(0, 12)} vs 账本 ${file.bytes}B/${file.sha256.slice(0, 12)}）`)
    }
    checked += 1
  }

  // 2) electron 运行期模块逐文件哈希（旧 main.cjs 会在这里被抓出来）
  for (const file of ledger.runtime.files) {
    const buf = await readAsarFile(asarPath, index, file.path)
    if (!buf) {
      problems.push(`asar 缺少运行期模块 ${file.path}`)
      continue
    }
    const digest = sha256(buf)
    if (digest !== file.sha256 || buf.length !== file.bytes) {
      problems.push(`asar 内运行期模块与仓库不一致 ${file.path}（旧包/旧主进程）`)
    }
    checked += 1
  }

  // 3) package.json 的 main / version
  const pkgBuf = await readAsarFile(asarPath, index, 'package.json')
  if (!pkgBuf) {
    problems.push('asar 缺少 package.json')
  } else {
    let asarPkg = null
    try {
      asarPkg = JSON.parse(pkgBuf.toString('utf8'))
    } catch {
      problems.push('asar 内 package.json 解析失败')
    }
    if (asarPkg) {
      if (asarPkg.main !== ledger.runtime.main) {
        problems.push(`asar package.main=${JSON.stringify(asarPkg.main)} 与账本 ${JSON.stringify(ledger.runtime.main)} 不一致`)
      }
      if (asarPkg.version !== ledger.runtime.version) {
        problems.push(`asar package.version=${JSON.stringify(asarPkg.version)} 与账本 ${JSON.stringify(ledger.runtime.version)} 不一致`)
      }
    }
  }

  // 4) 开发用文件不得进包
  const devArtifacts = [...index.entries.keys()].filter(
    (k) => /\.test\.cjs$/.test(k) || /(^|\/)(protocol-selfcheck|selfcheck-rules)\.cjs$/.test(k),
  )
  for (const rel of devArtifacts) problems.push(`asar 不应包含开发用文件 ${rel}`)

  // 5) studios 必需资源
  for (const required of REQUIRED_STUDIO_FILES) {
    if (!index.entries.has(`dist/${required}`)) problems.push(`asar 缺少必需派生资源 dist/${required}`)
  }
  const studioEntries = [...index.entries.keys()].filter((k) => k.startsWith('dist/studios/'))
  if (studioEntries.length === 0) problems.push('asar 内 dist/studios 为空（空壳包）')

  // 6) node_modules 白名单
  const nodeModuleEntries = [...index.entries.entries()].filter(([k]) => k.startsWith('node_modules/'))
  const nodeModulePackages = [
    ...new Set(
      nodeModuleEntries.map(([k]) => {
        const parts = k.split('/')
        return parts.slice(0, parts[1] && parts[1].startsWith('@') ? 3 : 2).join('/')
      }),
    ),
  ]
  for (const pkg of nodeModulePackages) {
    if (!NODE_MODULE_ALLOWLIST.includes(pkg)) problems.push(`asar 含非预期 node_modules：${pkg}`)
  }

  const result = {
    ok: problems.length === 0,
    asar: asarPath,
    asarBytes: fs.statSync(asarPath).size,
    ledgerCommit: ledger.commit,
    ledgerVersion: ledger.runtime.version,
    checkedFiles: checked,
    studioEntries: studioEntries.length,
    nodeModulePackages,
    problems,
  }
  if (json) {
    const target = path.resolve(REPO_ROOT, json)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, `${JSON.stringify(result, null, 2)}\n`)
  }
  if (asArray) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  else
    process.stdout.write(
      `${result.ok ? '✔' : '✖'} asar 校验：dist+运行期共 ${checked} 个文件，studios ${studioEntries.length} 条，问题 ${problems.length}\n${problems
        .map((p) => `  - ${p}`)
        .join('\n')}\n`,
    )
  return result.ok ? 0 : 1
}

function inspectPE(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return { isPE: false, reason: '缺少 MZ' }
  const peOffset = buf.readUInt32LE(0x3c)
  if (peOffset + 0x40 > buf.length || buf.readUInt32LE(peOffset) !== 0x00004550) {
    return { isPE: false, reason: '缺少 PE\\0\\0' }
  }
  const machine = buf.readUInt16LE(peOffset + 4)
  const optSize = buf.readUInt16LE(peOffset + 20)
  const optStart = peOffset + 24
  const magic = optStart + 2 <= buf.length ? buf.readUInt16LE(optStart) : 0
  const subsystem = optStart + 68 + 2 <= buf.length ? buf.readUInt16LE(optStart + 68) : 0
  return {
    isPE: true,
    machine: `0x${machine.toString(16)}`,
    machineName: machine === 0x8664 ? 'x64' : machine === 0x14c ? 'x86' : `0x${machine.toString(16)}`,
    pe32Plus: magic === 0x20b,
    optionalHeaderSize: optSize,
    subsystem,
    subsystemName: subsystem === 2 ? 'GUI' : subsystem === 3 ? 'CUI' : String(subsystem),
  }
}

function inspectNSIS(buf) {
  const text = buf.toString('latin1')
  const markerIndex = buf.lastIndexOf(Buffer.from([0xef, 0xbe, 0xad, 0xde]))
  return {
    nsis: text.includes('Nullsoft') || text.includes('NSIS'),
    firstHeaderMarker: markerIndex > 0,
    markerOffset: markerIndex,
  }
}

/** 用系统 7z 列一次 NSIS 内容，确认 app-64.7z 载荷确实在（压缩后无法靠明文判断）。 */
function listWith7z(exePath) {
  try {
    const out = execFileSync('7z', ['l', exePath], { encoding: 'latin1', maxBuffer: 8 * 1024 * 1024 })
    return {
      available: true,
      hasApp64Archive: out.includes('app-64.7z'),
      unicodeSubtype: /NSIS-3 Unicode/.test(out),
    }
  } catch (error) {
    return { available: false, error: String(error && error.message ? error.message : error) }
  }
}

async function cmdWin(argv) {
  const exes = argValues(argv, '--exe')
  const json = argValue(argv, '--json-out')
  if (exes.length === 0) {
    process.stderr.write('win 需要至少一个 --exe <file>\n')
    return 2
  }
  const results = []
  const problems = []
  for (const rel of exes) {
    const abs = path.resolve(REPO_ROOT, rel)
    const buf = await fsp.readFile(abs)
    const pe = inspectPE(buf)
    const nsis = inspectNSIS(buf)
    const listing = listWith7z(abs)
    const digest = sha256(buf)
    const artifact = {
      path: path.relative(REPO_ROOT, abs).split(path.sep).join('/'),
      bytes: buf.length,
      sha256: digest,
      pe,
      nsis,
      listing,
    }
    if (!pe.isPE) problems.push(`${artifact.path} 不是 PE`)
    if (!['x86', 'x64'].includes(pe.machineName)) problems.push(`${artifact.path} stub 机器类型异常（${pe.machineName}）`)
    if (pe.subsystemName !== 'GUI') problems.push(`${artifact.path} 子系统不是 GUI（${pe.subsystemName}）`)
    if (!nsis.nsis) problems.push(`${artifact.path} 未检出 NSIS 结构`)
    if (!nsis.firstHeaderMarker) problems.push(`${artifact.path} 未检出 NSIS 首段头标记`)
    if (!listing.available) problems.push(`${artifact.path} 无法用 7z 列内容，载荷未验证`)
    else if (!listing.hasApp64Archive) problems.push(`${artifact.path} 7z 列表中缺少 app-64.7z 载荷`)
    results.push(artifact)
  }
  const result = { ok: problems.length === 0, commit: gitCommit(), artifacts: results, problems }
  if (json) {
    const target = path.resolve(REPO_ROOT, json)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, `${JSON.stringify(result, null, 2)}\n`)
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  return result.ok ? 0 : 1
}

const [, , sub, ...argv] = process.argv
let code = 2
try {
  if (sub === 'ledger') code = await cmdLedger(argv)
  else if (sub === 'asar') code = await cmdAsar(argv)
  else if (sub === 'win') code = await cmdWin(argv)
  else {
    process.stderr.write('usage: verify-desktop-package.mjs <ledger|asar|win> [options]\n')
    code = 2
  }
} catch (error) {
  process.stderr.write(`校验脚本失败：${error && error.stack ? error.stack : error}\n`)
  code = 2
}
process.exit(code)
