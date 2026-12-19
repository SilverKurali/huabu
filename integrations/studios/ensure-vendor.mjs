#!/usr/bin/env node
/**
 * 构建前的资源闸门：保证「clone 下来直接构建」不会静默产出空壳。
 *
 * 做三件事（都可重复执行）：
 *   1. 校验已安装的上游静态包与 pins 一致；不一致/缺失就自动取包并校验 sha256；
 *   2. 应用上游兼容补丁（PhotoCraft 的 snippets 镜像，见 apply-shims.mjs）；
 *   3. 校验桥接生成物与 TS 源码同步。
 *
 * 退出码：0 就绪；2 取包/校验失败（此时**不应**继续打包）；3 桥接漂移。
 * 设计取向：宁可在构建期失败，也不要打出「工作台点开是白板」的安装包。
 */
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const FETCH = path.join(HERE, 'fetch-vendor.mjs')
const SHIMS = path.join(HERE, 'apply-shims.mjs')
const BRIDGES = path.join(HERE, 'build-bridges.mjs')

function run(script, args = [], label) {
  const result = spawnSync(process.execPath, [script, ...args], { stdio: 'inherit', cwd: ROOT })
  if (result.status !== 0) {
    console.error(`✖ ${label} 失败（退出码 ${result.status}）`)
    return result.status ?? 1
  }
  return 0
}

let status = run(FETCH, ['--verify'], '校验上游静态包')
if (status !== 0) {
  console.log('→ 校验不通过，尝试重新安装（下载官方 zip 并核对 sha256）')
  status = run(FETCH, ['--install'], '安装上游静态包')
  if (status !== 0) {
    console.error(
      '✖ 工作台资源不可用：打包会得到「点开缺资源」的空壳，已中止。\n' +
        '  网络受限时先用 fetch-vendor.mjs --install --from <zipDir> 从本地 zip 安装。',
    )
    process.exit(2)
  }
}

status = run(SHIMS, [], '应用上游兼容补丁')
if (status !== 0) process.exit(2)

status = run(BRIDGES, [], '生成工作台桥接')
if (status !== 0) process.exit(2)

status = run(BRIDGES, ['--check'], '校验桥接与源码同步')
if (status !== 0) process.exit(3)

status = run(SHIMS, ['--check'], '校验 snippets 镜像')
if (status !== 0) process.exit(3)

// 中文界面由派生构建提供（见 integrations/studios/language/）。缺产物时明确失败，
// 不产出一个「菜单是英文」的安装包。
const languageVerify = spawnSync(
  process.execPath,
  [path.join(HERE, 'language', 'install-derived.mjs'), '--verify'],
  { stdio: 'inherit', cwd: ROOT },
)
if (languageVerify.status !== 0) {
  console.error(
    '✖ 编辑台中文界面资源未就绪（派生构建缺失或与账本不符）。重建：\n' +
      '    node integrations/studios/language/build-derived.mjs --app both\n' +
      '  只重建某一件：--app photo / --app film；字体已生成可加 --skip-font。',
  )
  process.exit(2)
}

console.log('✔ 工作台资源就绪：上游包校验通过、兼容补丁已应用、桥接与源码同步')
