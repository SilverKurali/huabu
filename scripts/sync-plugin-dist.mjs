#!/usr/bin/env node
/**
 * 把创作者插件产物同步到服务端可下载目录。
 *
 * **为什么要有这一步**：插件的唯一来源是服务端（`GET /download/huabu-plugin.mjs`），
 * 桌面端不再把插件塞进安装包 —— 否则同一个用户机器上会出现两份插件（打包的一份、
 * 下载的一份），版本一漂就是"我明明更新了但 Agent 还在用旧的"。
 *
 * 产物入库（`apps/server/plugin_dist/`）沿用 `apps/server/admin_dist/` 的先例：
 * 客户装完服务端就有东西可下，不需要在本机跑构建。
 *
 * 用法：`node scripts/sync-plugin-dist.mjs`（改了 `tools/creator-plugin/src/**` 之后必跑）
 */

import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'tools/creator-plugin/dist/huabu-plugin.mjs')
const targetDir = join(root, 'apps/server/plugin_dist')
const target = join(targetDir, 'huabu-plugin.mjs')
const versionFile = join(targetDir, 'VERSION.json')

let bytes
try {
  bytes = readFileSync(source)
} catch {
  console.error(`✖ 找不到插件产物：${source}\n  先跑 \`node tools/creator-plugin/build.mjs\`。`)
  process.exit(1)
}

const sha256 = createHash('sha256').update(bytes).digest('hex')

// 版本号从产物的 banner 之后取：里面有一行 `const PLUGIN_VERSION = "0.1.0"`（minify 后仍是字面量）。
// 取不到就留 null，不编一个假的版本号出来。
const text = bytes.toString('utf8')
const match = text.match(/version:"(\d+\.\d+\.\d+)"/) ?? text.match(/"(\d+\.\d+\.\d+)"/)
const version = match ? match[1] : null

mkdirSync(targetDir, { recursive: true })
copyFileSync(source, target)
writeFileSync(
  versionFile,
  JSON.stringify(
    {
      version,
      sha256,
      bytes: bytes.length,
      synced_at: new Date().toISOString(),
      source: 'tools/creator-plugin/dist/huabu-plugin.mjs',
    },
    null,
    2
  ) + '\n'
)

console.log(`✔ 已同步 ${bytes.length} 字节 → apps/server/plugin_dist/huabu-plugin.mjs`)
console.log(`  sha256 ${sha256}`)
console.log(`  version ${version ?? '(未识别)'}`)
console.log(`  产物时间 ${statSync(source).mtime.toISOString()}`)
