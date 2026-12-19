#!/usr/bin/env node
/**
 * 把一次真实派生构建的产物装进工作台，并记录「这份产物从哪来、由什么拼出来」。
 *
 * 为什么不把二进制塞进 git：两套 wasm 合计 60 MiB 左右，而且它们是**构建输入**，不是源码。
 * 仓库里进的是可复现的三件套：
 *   1. 上游 commit / release 的 sha256（apps/client/public/studios/<app>/VENDOR.json）；
 *   2. 我们改了什么（integrations/studios/language/patches/*.patch，带 sha256）；
 *   3. 字体来源与字形覆盖（integrations/studios/language/font-pin.json + build-font.py 的闸门）。
 * 产物本身由 language/build-derived.mjs 在本地重现，并把每个文件的 sha256 写进
 * integrations/studios/language/derived-<app>.json（这份清单**进版本库**，用于校验与追溯）。
 *
 * 用法：
 *   node integrations/studios/language/install-derived.mjs --app film --dist <构建输出的站点目录>
 *   node integrations/studios/language/install-derived.mjs --verify            # 校验已安装的产物
 *   node integrations/studios/language/install-derived.mjs --verify --accept-drift  # 换了工具链重编后重新记账
 *
 * 退出码：0 成功/一致；1 用法错误；2 产物与清单不符；3 派生产物缺失。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
const PUBLIC = path.join(ROOT, 'apps/client/public/studios')
const MANIFEST = path.join(ROOT, 'integrations/studios/manifest.json')

const APPS = {
  photo: {
    dir: 'photocraft',
    manifestKey: 'photocraft',
    manifest: 'derived-photocraft.json',
    patch: 'photocraft-0.17.0-cjk-language.patch',
  },
  film: {
    dir: 'filmcraft',
    manifestKey: 'filmcraft',
    manifest: 'derived-filmcraft.json',
    patch: 'filmcraft-0.14.0-cjk-language.patch',
  },
}

/** 上游发行包里的文件；派生构建会覆盖其中一部分，清单里要能分辨。 */
const SKIP_INSTALL = new Set(['HOSTING.md', 'README.md', '.htaccess', '_headers'])

const sha = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex')

async function* walk(dir, base = dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full, base)
    else yield path.relative(base, full)
  }
}

function parseArgs(argv) {
  const flags = { app: null, dist: null, verify: false, acceptDrift: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--app') flags.app = argv[++i]
    else if (arg === '--dist') flags.dist = path.resolve(process.cwd(), argv[++i] ?? '')
    else if (arg === '--verify') flags.verify = true
    else if (arg === '--accept-drift') flags.acceptDrift = true
    else if (arg === '--help' || arg === '-h') flags.help = true
    else throw new Error(`不认识的参数 ${arg}`)
  }
  return flags
}

async function toolchainVersion(cmd) {
  const result = spawnSync(cmd, ['--version'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : null
}

async function install(app, distDir) {
  const spec = APPS[app]
  const target = path.join(PUBLIC, spec.dir)
  const files = {}
  let installed = 0
  for await (const rel of walk(distDir)) {
    const source = path.join(distDir, rel)
    if (SKIP_INSTALL.has(rel)) continue
    const stat = await fs.stat(source)
    files[rel] = { bytes: stat.size, sha256: await sha(source) }
    const destination = path.join(target, rel)
    await fs.mkdir(path.dirname(destination), { recursive: true })
    await fs.copyFile(source, destination)
    installed += 1
  }

  if (app === 'photo') {
    // PhotoCraft 的启动模块文件名带构建内容哈希。这里生成一个稳定的入口，
    // studio.html（进版本库）就不必每次重编都改一次文件名。
    const boot = Object.keys(files).find((rel) => /^photocraft-web-boot-[0-9a-f]+\.js$/.test(rel))
    if (!boot) throw new Error('构建产物里找不到 photocraft-web-boot-<hash>.js')
    const wasm = boot.replace(/\.js$/, '_bg.wasm')
    if (!files[wasm]) throw new Error(`构建产物里找不到 ${wasm}`)
    const entry = [
      '// 由 install-derived.mjs 生成：把带哈希的启动模块包成稳定入口。不要手改。',
      `export * from './${boot}'`,
      `export { default } from './${boot}'`,
      `export const WASM_URL = './${wasm}'`,
      '',
    ].join('\n')
    await fs.writeFile(path.join(target, 'studio-entry.js'), entry, 'utf8')
    files['studio-entry.js'] = {
      bytes: Buffer.byteLength(entry),
      sha256: createHash('sha256').update(entry).digest('hex'),
    }
    console.log(`  studio-entry.js → ${boot}`)
  }

  // 上游 VENDOR.json 由 fetch-vendor --install 生成；干净 checkout 上可能还没有。
  // 这时回落到共享 manifest（同样的 pin），安装照样能记账，只是少一层上游逐文件校验。
  const full = JSON.parse(await fs.readFile(MANIFEST, 'utf8'))
  const entry = full.apps.find((candidate) => candidate.key === spec.manifestKey)
  if (!entry) throw new Error(`manifest.json 里找不到 ${spec.manifestKey}`)
  let upstreamManifest
  try {
    upstreamManifest = JSON.parse(await fs.readFile(path.join(target, 'VENDOR.json'), 'utf8'))
  } catch {
    console.log(`  ! 还没有 VENDOR.json（上游包未安装）：先按 manifest.json 记账；随后请跑 fetch-vendor --install`)
    upstreamManifest = { product: entry.product }
  }
  const record = {
    $comment:
      '由 install-derived.mjs 写出的派生构建账本：上游 pin + 我们的源码补丁 + 字体 + 本次产物哈希。进版本库，用于校验与追溯。',
    schema: 1,
    app,
    product: upstreamManifest.product,
    upstream: {
      repo: entry.repo,
      tag: entry.tag,
      commit: entry.commit,
      releaseSha256: entry.zipSha256,
      vendorInstalledAtBuild: upstreamManifest.product === entry.product,
    },
    patch: {
      file: `integrations/studios/language/patches/${spec.patch}`,
      sha256: await sha(path.join(HERE, 'patches', spec.patch)),
    },
    font: {
      pin: 'integrations/studios/language/font-pin.json',
      sha256: JSON.parse(await fs.readFile(path.join(HERE, 'font-pin.json'), 'utf8')).subset.sha256,
    },
    toolchain: {
      rustc: await toolchainVersion('rustc'),
      cargo: await toolchainVersion('cargo'),
      wasmBindgen: await toolchainVersion('wasm-bindgen'),
    },
    whatChanged: {
      photo: [
        '优先整份字体可分离加载：字体作为站点静态文件 fonts/ 提供，wasm 只多出把它接进 egui UI 字族的补丁',
        '内核语言请求键 photocraft.language.request（编辑器每帧用自身 prefs.set 应用并持久化）',
      ],
      film: [
        '内嵌简体中文字面（Web 版没有可分离加载字体的通道），并为 wasm 构建放行 craft-fonts 的 Hans 字面',
        '偏好持久化：localStorage 读写 filmcraft.preferences（原本 Web 版没有落盘）',
      ],
    }[app],
    files,
  }
  await fs.writeFile(path.join(HERE, spec.manifest), JSON.stringify(record, null, 2) + '\n', 'utf8')
  console.log(`✔ 已安装 ${installed} 个文件到 ${path.relative(ROOT, target)}，账本：${path.relative(ROOT, path.join(HERE, spec.manifest))}`)
}

async function verify(app, acceptDrift) {
  const spec = APPS[app]
  const recordPath = path.join(HERE, spec.manifest)
  let record
  try {
    record = JSON.parse(await fs.readFile(recordPath, 'utf8'))
  } catch {
    console.error(`✘ 缺少派生构建账本 ${path.relative(ROOT, recordPath)}：先跑 language/build-derived.mjs`)
    return 3
  }
  const target = path.join(PUBLIC, spec.dir)
  const problems = []
  for (const [rel, expected] of Object.entries(record.files)) {
    const file = path.join(target, rel)
    let actual
    try {
      actual = await sha(file)
    } catch {
      problems.push(`${rel}: 缺失`)
      continue
    }
    if (actual !== expected.sha256) problems.push(`${rel}: ${actual.slice(0, 12)} ≠ ${expected.sha256.slice(0, 12)}`)
  }
  const patchSha = await sha(path.join(HERE, 'patches', spec.patch))
  if (patchSha !== record.patch.sha256) problems.push(`${spec.patch}: 补丁与账本不符`)
  if (problems.length === 0) {
    console.log(`✔ ${spec.dir}: 派生产物与账本一致（${Object.keys(record.files).length} 个文件，字体 ${record.font.sha256.slice(0, 12)}…）`)
    return 0
  }
  if (acceptDrift) {
    console.log(`! ${spec.dir}: 产物与账本不一致，按 --accept-drift 重新记账（工具链变更后应显式这样做）`)
    await install(app, target)
    return 0
  }
  for (const problem of problems) console.error(`  ✘ ${problem}`)
  console.error(`✘ ${spec.dir}: 派生产物与账本不一致。用当前工具链重编后加 --accept-drift 重记账。`)
  return 2
}

const flags = parseArgs(process.argv.slice(2))
if (flags.help || (!flags.app && !flags.verify)) {
  console.log('用法：install-derived.mjs --app <photo|film> --dist <站点目录> | --verify [--accept-drift]')
  process.exit(flags.help ? 0 : 1)
}
if (!APPS[flags.app] && !flags.verify) throw new Error(`--app 只能是 ${Object.keys(APPS).join(' / ')}`)

let status = 0
for (const app of flags.app ? [flags.app] : Object.keys(APPS)) {
  status = flags.verify ? await verify(app, flags.acceptDrift) : (await install(app, flags.dist), 0)
  if (status !== 0) break
}
process.exit(status)
