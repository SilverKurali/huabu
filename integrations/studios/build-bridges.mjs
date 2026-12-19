#!/usr/bin/env node
/**
 * 把工作室桥接源码（TypeScript）转译成 iframe 里直接可用的 ES module。
 *
 * 为什么要有这一步：
 * - 桥接代码跑在 apps/client/public/studios/[app]/studio.html 里，那边是静态目录，
 *   没有打包器，不能 import '@/...' 别名，也不能用 .ts。
 * - 但源码必须可被 vitest 直接测试（有判别力的回归），所以真身放在
 *   apps/client/src/studios/**（TS），这里只做 tsc 转译 + 拷贝。
 *
 * 三种 target：
 *   1. 单文件 target —— 一个 .ts 转译成一个固定的 .js（可改名）；
 *   2. 目录型 target —— 整个目录树一起转译，按**相同相对路径**镜像到 public，
 *      只对少数入口文件改名（模块间的相对 import 因此在 src/public 两侧同构）；
 *   3. vendor 拷贝 —— 第三方库（three）从 node_modules 原样拷贝，版本钉死，
 *      不写字号/时间戳/机器路径，保证连跑两次逐字节一致。
 *
 * 用法：
 *   node integrations/studios/build-bridges.mjs            # 生成/更新 public 下的产物
 *   node integrations/studios/build-bridges.mjs --check    # 只校验生成物是否与源码同步（CI/验收用）
 *
 * 退出码：0 成功/一致，1 用法错误，2 生成失败，3 --check 发现漂移
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const CLIENT = path.join(ROOT, 'apps/client')
const TSC = path.join(CLIENT, 'node_modules', 'typescript', 'bin', 'tsc')
const BUILD_DIR = path.join(HERE, '.bridge-build')
const TSCONFIG = path.join(HERE, 'tsconfig.bridges.json')

const TARGETS = [
  {
    source: 'studios/photocraft/photoBridge.js',
    out: path.join(ROOT, 'apps/client/public/studios/photocraft/studio-bridge.js'),
    sourceTs: 'apps/client/src/studios/photocraft/photoBridge.ts',
  },
  {
    // 语言模块：两个桥接 + 各自的 studio.html 共用（默认简体中文、手动偏好合并内核文档）
    source: 'studios/language.js',
    out: path.join(ROOT, 'apps/client/public/studios/language.js'),
    sourceTs: 'apps/client/src/studios/language.ts',
    note: '编辑台界面语言的默认值/手动偏好/内核偏好合并；无网络请求，不碰 DOM 与画布。',
  },
  {
    source: 'studios/filmcraft/filmBridge.js',
    out: path.join(ROOT, 'apps/client/public/studios/filmcraft/studio-bridge.js'),
    sourceTs: 'apps/client/src/studios/filmcraft/filmBridge.ts',
  },
  {
    // 目录型 target：3D 导演台 app 整块（入口 + 若干 ES module，彼此用相对 import 串联）
    dir: 'studios/director3d',
    outDir: path.join(ROOT, 'apps/client/public/studios/director3d'),
    sourceTsDir: 'apps/client/src/studios/director3d',
    // 只有两个入口改名；其余模块保持相对路径，import './shot.js' 两侧都一样
    renames: { 'main.js': 'studio-app.js' },
    note: '3D 导演台：three.js 在页面内本地渲染站位/机位，导出 PNG 字节回传画布。',
  },
]

const VENDOR = {
  // three 从已安装的 npm 包原样拷；版本必须等于 apps/client/package.json 里钉的那一个
  version: '0.184.0',
  from: path.join(CLIENT, 'node_modules', 'three'),
  files: [
    'build/three.module.js',
    'build/three.core.js',
    'examples/jsm/loaders/GLTFLoader.js',
    'examples/jsm/loaders/OBJLoader.js',
    'examples/jsm/loaders/MTLLoader.js',
    'examples/jsm/loaders/FBXLoader.js',
    'examples/jsm/loaders/STLLoader.js',
    'examples/jsm/loaders/PLYLoader.js',
    'examples/jsm/loaders/ColladaLoader.js',
    'examples/jsm/loaders/TGALoader.js',
    'examples/jsm/loaders/collada/ColladaParser.js',
    'examples/jsm/loaders/collada/ColladaComposer.js',
    'examples/jsm/libs/fflate.module.js',
    'examples/jsm/curves/NURBSCurve.js',
    'examples/jsm/curves/NURBSUtils.js',
    'examples/jsm/utils/BufferGeometryUtils.js',
    'examples/jsm/utils/SkeletonUtils.js',
  ],
  outDir: path.join(ROOT, 'apps/client/public/studios/director3d/vendor'),
}

const checkOnly = process.argv.includes('--check')
const banner = (sourceTs, note) =>
  [
    '/* eslint-disable */',
    '/*',
    ' * 本文件是生成物，请勿手改。',
    ` * 源码：${sourceTs}`,
    ' * 生成：node integrations/studios/build-bridges.mjs',
    ' * 说明：' + (note ?? '桥接代码运行在本项目内嵌的上游 WebAssembly 应用页面里，'),
    note
      ? ' *       不发任何网络请求，不携带任何凭证。'
      : ' *       只做受控的素材注入 / 导出字节回传，不发任何网络请求，不携带任何凭证。',
    ' */',
    '',
  ].join('\n')

const fail = (message) => {
  console.error(message)
  process.exit(2)
}

/** 列出目录下所有 .js（递归、排序：输出顺序与文件系统枚举顺序无关）。 */
function listJs(dir) {
  if (!existsSync(dir)) return []
  const found = []
  const stack = ['']
  while (stack.length > 0) {
    const rel = stack.pop()
    for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) stack.push(next)
      else if (entry.name.endsWith('.js')) found.push(next)
    }
  }
  return found.sort()
}

/** 目录型 target：整棵树每个文件一份产物，逐文件加 banner。 */
function expandDirTarget(target) {
  const emittedDir = path.join(BUILD_DIR, target.dir)
  const emitted = listJs(emittedDir)
  if (emitted.length === 0) fail(`tsc 没有产出 ${target.dir} 下的任何 .js`)
  return emitted.map((rel) => {
    const outRel = target.renames?.[rel] ?? rel
    const sourceTs = `${target.sourceTsDir}/${rel.replace(/\.js$/, '.ts')}`
    return {
      out: path.join(target.outDir, outRel),
      text: banner(sourceTs, target.note) + readFileSync(path.join(emittedDir, rel), 'utf8'),
    }
  })
}

/** vendor：原样字节拷贝（不加 banner，保持与 node_modules 逐字节一致）。 */
function expandVendor() {
  const pkgPath = path.join(VENDOR.from, 'package.json')
  if (!existsSync(pkgPath)) fail(`找不到 ${pkgPath}（先在 apps/client 装依赖）`)
  const actual = JSON.parse(readFileSync(pkgPath, 'utf8')).version
  if (actual !== VENDOR.version) {
    fail(`three 版本是 ${actual}，本仓库钉的是 ${VENDOR.version}（不许静默换版本）`)
  }
  return VENDOR.files.map((rel) => {
    const from = path.join(VENDOR.from, rel)
    if (!existsSync(from)) fail(`找不到 ${from}`)
    const outRel = rel.startsWith('examples/jsm/') ? rel.slice('examples/jsm/'.length) : path.basename(rel)
    return { out: path.join(VENDOR.outDir, outRel), text: readFileSync(from, 'utf8') }
  })
}

function build() {
  if (!existsSync(TSC)) {
    console.error(`找不到 tsc：${TSC}（先在 apps/client 装依赖）`)
    process.exit(2)
  }
  rmSync(BUILD_DIR, { recursive: true, force: true })
  mkdirSync(BUILD_DIR, { recursive: true })
  execFileSync(process.execPath, [TSC, '-p', TSCONFIG], { stdio: 'inherit', cwd: ROOT })
  const results = []
  for (const target of TARGETS) {
    if (target.dir) {
      results.push(...expandDirTarget(target))
      continue
    }
    const emitted = path.join(BUILD_DIR, target.source)
    if (!existsSync(emitted)) {
      console.error(`tsc 没有产出 ${target.source}`)
      process.exit(2)
    }
    results.push({ ...target, text: banner(target.sourceTs, target.note) + readFileSync(emitted, 'utf8') })
  }
  results.push(...expandVendor())
  return results
}

const results = build()

if (checkOnly) {
  let drift = 0
  const expected = new Set()
  for (const target of results) {
    expected.add(path.resolve(target.out))
    const current = existsSync(target.out) ? readFileSync(target.out, 'utf8') : ''
    if (current !== target.text) {
      console.error(`✖ 漂移：${path.relative(ROOT, target.out)} 与源码不一致（重新运行 build-bridges.mjs）`)
      drift += 1
    } else {
      console.log(`✔ 同步：${path.relative(ROOT, target.out)}`)
    }
  }
  // 目录型 target 反向查一遍：输出目录里多出来的 .js 也是漂移（源码里已没有对应模块）
  for (const target of TARGETS.filter((item) => item.dir)) {
    for (const rel of listJs(target.outDir)) {
      const abs = path.resolve(target.outDir, rel)
      if (expected.has(abs)) continue
      console.error(`✖ 漂移：${path.relative(ROOT, abs)} 是多余文件（源码里没有对应模块）`)
      drift += 1
    }
  }
  process.exit(drift === 0 ? 0 : 3)
}

for (const target of results) {
  mkdirSync(path.dirname(target.out), { recursive: true })
  writeFileSync(target.out, target.text, 'utf8')
  console.log(`✔ 生成 ${path.relative(ROOT, target.out)}（${Buffer.byteLength(target.text)} 字节）`)
}
console.log('提示：这些 .js 由 apps/client/public/studios/.gitignore 白名单保留，会随仓库提交（vendor/ 不进仓库）。')
