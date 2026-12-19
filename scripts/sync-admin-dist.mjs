#!/usr/bin/env node
/**
 * 把本轮 admin 构建同步到服务端回退包 `apps/server/admin_dist/`。
 *
 * 为什么需要它：`apps/server/admin_dist` 是 git 跟踪的历史构建，服务端在没有
 * `HUABU_ADMIN_DIST` 覆盖时会托管它。改了后台却不重建、不同步，用户看到的就是旧页面
 * ——这是本项目里最容易"以为改好了"的一类故障（AGENTS.md 第 7 节第 6 条）。
 *
 * 用法：
 *   pnpm --filter @huabu/admin build && node scripts/sync-admin-dist.mjs
 *   node scripts/sync-admin-dist.mjs --check   # 只比对，不写（门禁用）
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'apps', 'admin', 'dist')
const DST = path.join(ROOT, 'apps', 'server', 'admin_dist')
const checkOnly = process.argv.includes('--check')

function fail(message) {
  process.stderr.write(`✖ ${message}\n`)
  process.exit(1)
}

function collect(dir) {
  /** @type {string[]} */
  const out = []
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(path.relative(dir, full).split(path.sep).join('/'))
    }
  }
  if (fs.existsSync(dir)) walk(dir)
  return out.sort()
}

if (!fs.existsSync(path.join(SRC, 'index.html'))) {
  fail(`找不到 ${path.relative(ROOT, SRC)}/index.html —— 先跑 pnpm --filter @huabu/admin build`)
}

const srcFiles = collect(SRC)
const dstFiles = collect(DST)

if (checkOnly) {
  const missing = srcFiles.filter((file) => !dstFiles.includes(file))
  const extra = dstFiles.filter((file) => !srcFiles.includes(file))
  if (missing.length || extra.length) {
    process.stderr.write('✖ 回退包与本次构建不一致：\n')
    if (missing.length) process.stderr.write(`  缺：${missing.join(', ')}\n`)
    if (extra.length) process.stderr.write(`  多（旧构建残留）：${extra.join(', ')}\n`)
    process.stderr.write('  修法：node scripts/sync-admin-dist.mjs（会把 dist 全量同步过去）\n')
    process.exit(1)
  }
  process.stdout.write(
    `✔ 回退包文件清单与本次构建一致（${srcFiles.length} 个文件）\n`,
  )
  process.exit(0)
}

// 全量替换：先清空，避免旧构建的 assets 残留被继续托管
fs.rmSync(DST, { recursive: true, force: true })
for (const file of srcFiles) {
  const to = path.join(DST, file)
  fs.mkdirSync(path.dirname(to), { recursive: true })
  fs.copyFileSync(path.join(SRC, file), to)
}

const info = JSON.parse(fs.readFileSync(path.join(DST, 'build-info.json'), 'utf8'))
process.stdout.write(
  `✔ 已同步 ${srcFiles.length} 个文件 → ${path.relative(ROOT, DST)}` +
    `（revision ${String(info.revision ?? 'null').slice(0, 7)} / built_at ${info.built_at ?? 'null'}）\n`,
)
