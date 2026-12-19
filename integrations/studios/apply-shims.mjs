#!/usr/bin/env node
/**
 * 上游静态包的兼容补丁（幂等，可重复执行）。
 *
 * 为什么需要：PhotoCraft 0.17.0 的官方 web zip 把 `snippets/` 放在站点根目录，
 * 但 `app/photocraft-web.js`（wasm-bindgen glue）用相对路径 `./snippets/...` 引用，
 * 解析成 `app/snippets/...` → 404 → 模块图加载失败 → 页面的 `init()` 永远不 resolve，
 * 表现就是「一直 Loading、canvas 停在 300×150、控制台无报错」。
 *
 * 真实浏览器（Electron/Chromium）实测证据：
 *   - 修复前：GET /studios/photocraft/app/snippets/eframe-d31a8450ea12dfc1/inline0.js → 404
 *   - 修复后：同一页面加载出完整 PhotoCraft UI（画布 1280×770、loading 移除）
 *
 * 这里只做「把根目录的 snippets 镜像到 app/snippets」，不改上游任何字节；
 * 上游修好后本步骤会自动变成空操作（镜像已存在且内容一致就不再复制）。
 *
 * 用法：
 *   node integrations/studios/apply-shims.mjs           # 应用补丁
 *   node integrations/studios/apply-shims.mjs --check   # 只检查，缺镜像则退出码 3
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, copyFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const checkOnly = process.argv.includes('--check')

/** 需要把 snippets 镜像到 app/ 的应用（相对 publicRoot 的目录名） */
const MIRROR_SNIPPETS = ['photocraft']

/** 递归列文件（相对路径），只用于几百字节的 snippets 目录 */
function listFiles(dir, prefix = '') {
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listFiles(abs, rel))
    else if (entry.isFile()) out.push(rel)
  }
  return out
}

function mirrorSnippets(appDir) {
  const source = path.join(appDir, 'snippets')
  if (!existsSync(source) || !statSync(source).isDirectory()) {
    return { app: path.basename(appDir), status: 'no-snippets', copied: 0, missing: [] }
  }
  const target = path.join(appDir, 'app', 'snippets')
  const files = listFiles(source)
  const missing = []
  let copied = 0
  for (const rel of files) {
    const from = path.join(source, rel)
    const to = path.join(target, rel)
    if (existsSync(to) && readFileSync(to).equals(readFileSync(from))) continue
    missing.push(rel)
    if (!checkOnly) {
      mkdirSync(path.dirname(to), { recursive: true })
      copyFileSync(from, to)
      copied += 1
    }
  }
  return {
    app: path.basename(appDir),
    status: missing.length === 0 ? 'ok' : checkOnly ? 'missing' : 'patched',
    copied,
    missing,
  }
}

const publicRoot = path.join(ROOT, 'apps/client/public/studios')
let drift = 0
for (const name of MIRROR_SNIPPETS) {
  const appDir = path.join(publicRoot, name)
  if (!existsSync(appDir)) {
    console.warn(`! ${name} 尚未安装，跳过（先跑 fetch-vendor.mjs --install）`)
    continue
  }
  const result = mirrorSnippets(appDir)
  if (result.status === 'ok') {
    console.log(`✔ ${result.app}：snippets 镜像已就绪`)
  } else if (result.status === 'no-snippets') {
    console.log(`- ${result.app}：上游包没有 snippets/，无需镜像`)
  } else if (result.status === 'patched') {
    console.log(`✔ ${result.app}：已镜像 ${result.copied} 个 snippets 文件到 app/snippets/`)
  } else {
    drift += 1
    console.error(
      `✖ ${result.app}：缺少 app/snippets 镜像（${result.missing.join(', ')}）——上游 glue 会 404 卡在 Loading`,
    )
  }
}

if (checkOnly && drift > 0) process.exit(3)
