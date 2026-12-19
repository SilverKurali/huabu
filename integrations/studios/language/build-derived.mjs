#!/usr/bin/env node
/**
 * 从**固定上游源码 + 我们的补丁 + 固定字体**重建两套编辑台的 Web 产物（中文界面）。
 *
 *   node integrations/studios/language/build-derived.mjs --app photo|film|both [选项]
 *
 * 选项：
 *   --work <目录>          构建根（默认 integrations/studios/.language-build）
 *   --skip-font            复用已有的 craft-fonts 目录（字体已由 build-font.py 生成）
 *   --allow-source-drift   上游 tar.gz 的 sha256 与 sources.json 不同时继续（换了 codeload 打包渠道）
 *   --skip-install         只构建，不写入 apps/client/public/studios
 *
 * 前置（缺什么就报什么，不猜）：
 *   - rustc/cargo + `rustup target add wasm32-unknown-unknown`
 *   - PhotoCraft：trunk（cargo install trunk --locked）
 *   - FilmCraft：wasm-bindgen CLI，版本必须是 xtask 里写死的那一个（0.2.129）
 *   - python3 + fonttools（python3 -m venv .venv && .venv/bin/pip install "fonttools[woff]"），
 *     可用 PYTHON 环境变量指向 venv 里的解释器
 *
 * 产物：apps/client/public/studios/<app>/（不进版本库）+ integrations/studios/language/derived-<app>.json（进版本库）
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..', '..')
// 下载缓存跟着 --work 走（默认 work 在仓库内且已 gitignore），干净 checkout 不会留半截源码。
const cacheDir = () => path.join(work, '.cache')

const flags = {
  app: 'both',
  work: null,
  skipFont: false,
  allowSourceDrift: false,
  allowToolchainDrift: false,
  skipInstall: false,
  stagesOnly: false,
}
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (arg === '--app') flags.app = argv[++i]
  else if (arg === '--work') flags.work = path.resolve(process.cwd(), argv[++i] ?? '')
  else if (arg === '--skip-font') flags.skipFont = true
  else if (arg === '--allow-source-drift') flags.allowSourceDrift = true
  else if (arg === '--allow-toolchain-drift') flags.allowToolchainDrift = true
  else if (arg === '--skip-install') flags.skipInstall = true
  else if (arg === '--stages-only') flags.stagesOnly = true
  else if (arg === '--help' || arg === '-h') {
    console.log(
      '用法：build-derived.mjs --app photo|film|both [--work DIR] [--skip-font] [--allow-source-drift] [--allow-toolchain-drift] [--skip-install] [--stages-only]',
    )
    process.exit(0)
  } else throw new Error(`不认识的参数 ${arg}`)
}

const work = flags.work ?? path.join(HERE, '.language-build')
const python = process.env.PYTHON ?? 'python3'
/**
 * 子进程环境：从当前环境派生一份，但不带 `NO_COLOR`。
 *
 * 实测踩过：`NO_COLOR=1` 会被 trunk 0.21 当成 `--no-color 1`，它只接受 true/false，
 * 于是 `trunk build --release` 直接 arg-parser 报错退出。这里只清理子进程的环境变量，
 * 不改用户全局设置，也不影响其它构建步骤。
 */
const cleanEnv = (extra = {}) => {
  const env = { ...process.env, ...extra }
  delete env.NO_COLOR
  return env
}

const run = (cmd, args, options = {}) => {
  const result = spawnSync(cmd, args, { stdio: 'inherit', ...options })
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(' ')} 失败（退出码 ${result.status}）`)
  return result
}
const sha = async (file) => createHash('sha256').update(await fs.readFile(file)).digest('hex')
const exists = async (file) => {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}

async function requireTool(cmd, args, hint) {
  const probe = spawnSync(cmd, args, { encoding: 'utf8' })
  if (probe.status !== 0) throw new Error(`缺少 ${cmd}：${hint}`)
  return probe.stdout.trim()
}

async function checkToolchain() {
  const sources = JSON.parse(await fs.readFile(path.join(HERE, 'sources.json'), 'utf8'))
  const want = sources.toolchain ?? {}
  const problems = []
  const check = async (label, cmd, args, expected) => {
    if (!expected) return null
    const probe = spawnSync(cmd, args, { encoding: 'utf8' })
    if (probe.status !== 0) return `${label}: 未找到（${cmd}）`
    const got = probe.stdout.trim()
    if (got !== expected) problems.push(`${label}: ${got} ≠ ${expected}`)
    return got
  }
  await check('rustc', 'rustc', ['--version'], want.rustc)
  await check('cargo', 'cargo', ['--version'], want.cargo)
  await check('trunk', 'trunk', ['--version'], want.trunk)
  await check('wasm-bindgen', 'wasm-bindgen', ['--version'], want['wasm-bindgen'])
  const py = spawnSync(python, ['-c', 'import fontTools; print(fontTools.version)'], { encoding: 'utf8' })
  const wantFonttools = (want.fonttools ?? '').replace(/^fonttools\[woff\]==/, '')
  if (py.status !== 0) problems.push(`fonttools: ${python} 里没有 fontTools（pip install "fonttools[woff]==${wantFonttools}"）`)
  else if (wantFonttools && py.stdout.trim() !== wantFonttools) {
    problems.push(`fonttools: ${py.stdout.trim()} ≠ ${wantFonttools}（子集 sha256 会被固定，换版本必须显式 --allow-toolchain-drift）`)
  }
  if (problems.length && !flags.allowToolchainDrift) {
    throw new Error(
      `工具链与 sources.json 记录不一致：\n  ${problems.join('\n  ')}\n` +
        '  按上面 setup 命令装回记录版本，或确认后加 --allow-toolchain-drift（产物哈希会变，需要 --accept-drift 重记账）。',
    )
  }
  for (const problem of problems) console.log(`! 工具链漂移：${problem}`)
}

async function ensureSources() {
  const sources = JSON.parse(await fs.readFile(path.join(HERE, 'sources.json'), 'utf8'))
  const CACHE = cacheDir()
  await fs.mkdir(CACHE, { recursive: true })
  for (const [app, spec] of Object.entries(sources.apps)) {
    const tarball = path.join(CACHE, `${app}-${spec.commit}.tar.gz`)
    if (!(await exists(tarball))) {
      console.log(`→ 下载 ${spec.repo}@${spec.commit.slice(0, 8)} 源码`)
      run('curl', ['-sSL', '--fail', '-o', tarball, spec.tarballUrl])
    }
    const digest = await sha(tarball)
    if (digest !== spec.tarballSha256) {
      const message = `${app}: 源码包 sha256 ${digest} 与 sources.json 的 ${spec.tarballSha256} 不同`
      if (!flags.allowSourceDrift) throw new Error(`${message}（确认来源后加 --allow-source-drift）`)
      console.log(`! ${message}（按 --allow-source-drift 继续）`)
    }
    const extracted = path.join(work, app)
    const patchFile = path.join(ROOT, spec.patch)
    const patchSha = await sha(patchFile)
    const marker = path.join(extracted, '.work5-patch-sha')
    // 复用的前提是「同一份源码 + 同一个补丁」：补丁变了必须重新解包，否则会把新补丁再打到
    // 已经打过补丁的树上（dry-run 一定失败，而且本机能跑、干净 checkout 跑不了）。
    const reusable = (await exists(marker)) && (await fs.readFile(marker, 'utf8')).trim() === patchSha
    if (!reusable) {
      await fs.rm(extracted, { recursive: true, force: true })
      await fs.mkdir(extracted, { recursive: true })
      run('tar', ['xzf', tarball, '-C', extracted, '--strip-components=1'])
      const dry = spawnSync('patch', ['-p1', '--forward', '--dry-run', '-i', patchFile], { cwd: extracted, stdio: 'inherit' })
      if (dry.status !== 0) throw new Error(`${app}: 补丁无法干净应用（${spec.patch}）；工作目录 ${extracted} 会被丢弃重来`)
      run('patch', ['-p1', '--forward', '-i', patchFile], { cwd: extracted })
      await fs.writeFile(marker, patchSha, 'utf8')
    } else {
      console.log(`  ${app}: 源码与补丁未变，复用 ${path.relative(ROOT, extracted)}`)
    }
    spec.extracted = extracted
  }
  return sources
}

async function ensureFonts(sources) {
  const craft = path.join(work, 'craft-fonts')
  const manifest = path.join(craft, 'fonts/manifest.txt')
  if (flags.skipFont && (await exists(manifest))) return craft
  const pin = JSON.parse(await fs.readFile(path.join(HERE, 'font-pin.json'), 'utf8'))
  const CACHE = cacheDir()
  await fs.mkdir(CACHE, { recursive: true })
  const source = path.join(CACHE, 'NotoSansSC-VF.ttf')
  if (!(await exists(source))) {
    console.log('→ 下载 Noto Sans SC 变量字体')
    run('curl', ['-sSL', '--fail', '-o', source, pin.source.url])
  }
  const digest = await sha(source)
  if (digest !== pin.source.sha256) throw new Error(`字体源 sha256 ${digest} 与 font-pin.json 的 ${pin.source.sha256} 不同`)

  const out = path.join(craft, 'fonts/noto-sans-sc/NotoSansSC-Work5-Regular.ttf')
  await fs.mkdir(path.dirname(out), { recursive: true })
  run(python, [
    path.join(HERE, 'build-font.py'),
    '--source',
    source,
    '--photo-catalog',
    path.join(sources.apps.photo.extracted, 'crates/ui-egui/src/i18n/zh-hans.tsv'),
    '--film-catalog',
    path.join(sources.apps.film.extracted, 'crates/ui-egui/src/i18n/zh-cn.tsv'),
    '--out',
    out,
    '--report',
    path.join(craft, 'fonts/noto-sans-sc/coverage.json'),
  ])
  const subsetSha = await sha(out)
  if (subsetSha !== pin.subset.sha256) {
    throw new Error(
      `字体子集 sha256 ${subsetSha} 与 font-pin.json 的 ${pin.subset.sha256} 不同：字体或 fonttools 版本变了，确认后更新 pin`,
    )
  }
  await fs.copyFile(path.join(HERE, 'fonts/OFL-NotoSansSC.txt'), path.join(craft, 'fonts/noto-sans-sc/OFL.txt'))
  await fs.writeFile(
    manifest,
    [
      '# Work5 派生构建输入，craft-fonts manifest 格式：',
      '# family | style | file | scripts | licence | licence file | sha256 | source',
      `Noto Sans SC | Regular | fonts/noto-sans-sc/NotoSansSC-Work5-Regular.ttf | Hans | OFL-1.1 | fonts/noto-sans-sc/OFL.txt | ${subsetSha} | Noto Sans SC 400（子集，见 font-pin.json）`,
      '',
    ].join('\n'),
    'utf8',
  )
  return craft
}

async function buildPhoto(craft) {
  const root = path.join(work, 'photo')
  await requireTool('trunk', ['--version'], 'cargo install trunk --locked')
  console.log('→ PhotoCraft：trunk build（字体作为站点静态文件一起打包，不改 wasm 体积闸门）')
  if (process.env.NO_COLOR) {
    console.log('  ! 检测到 NO_COLOR：只对 trunk 子进程移除它（trunk 会把它解析成 --no-color 1 而报错）')
  }
  run('bash', ['packaging/web/package.sh'], {
    cwd: root,
    env: cleanEnv({
      PHOTOCRAFT_BUILD_SHA: 'b8c3f3aa8e2918032cadc0e042664414a03be333',
      PHOTOCRAFT_WEB_FONTS_DIR: craft,
    }),
  })
  // package.sh 只把 zip 写进 dist/release；站点本身在 zip 里（含 fonts/），这里解出来给安装步骤。
  const version = '0.17.0'
  const zip = path.join(root, 'dist/release', `photocraft-web-${version}.zip`)
  const site = path.join(work, 'photo-site')
  await fs.rm(site, { recursive: true, force: true })
  await fs.mkdir(site, { recursive: true })
  run('unzip', ['-q', zip, '-d', site])
  return path.join(site, `photocraft-web-${version}`)
}

async function buildFilm(craft) {
  const root = path.join(work, 'film')
  const version = await requireTool('wasm-bindgen', ['--version'], 'cargo install wasm-bindgen-cli --version 0.2.129 --locked')
  if (!version.includes('0.2.129')) throw new Error(`wasm-bindgen CLI 是 ${version}，FilmCraft 需要 0.2.129`)
  console.log('→ FilmCraft：cargo xtask web（内嵌 Hans 字面）')
  run('cargo', ['xtask', 'web'], { cwd: root, env: cleanEnv({ CRAFT_FONTS_DIR: craft }) })
  return path.join(root, 'target/web/dist')
}

async function main() {
  await requireTool('cargo', ['--version'], '安装 Rust 工具链')
  const targets = spawnSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' }).stdout ?? ''
  if (!targets.includes('wasm32-unknown-unknown')) {
    throw new Error('缺少 wasm32-unknown-unknown 目标：rustup target add wasm32-unknown-unknown')
  }
  await fs.mkdir(work, { recursive: true })
  await checkToolchain()
  // 派生安装要读上游 VENDOR.json：先确认上游包在（干净 checkout 上它还没安装）。
  const vendorVerify = spawnSync(process.execPath, [path.join(ROOT, 'integrations/studios/fetch-vendor.mjs'), '--verify'], {
    stdio: 'inherit',
    cwd: ROOT,
  })
  if (vendorVerify.status !== 0) {
    console.log('→ 上游发行包未就绪，先安装（沿用 fetch-vendor 的下载与 sha256 校验）')
    run(process.execPath, [path.join(ROOT, 'integrations/studios/fetch-vendor.mjs'), '--install'], { cwd: ROOT })
  }
  const sources = await ensureSources()
  const craft = await ensureFonts(sources)
  if (flags.stagesOnly) {
    // 只验证「下载 + sha256 + 打补丁 + 字体生成（含 cmap 闸门）」这条输入链，不编译 wasm。
    console.log(`✔ 输入链验证完成：源码 ${path.relative(ROOT, work)}，craft-fonts ${path.relative(ROOT, craft)}`)
    return
  }
  const apps = flags.app === 'both' ? ['photo', 'film'] : [flags.app]
  for (const app of apps) {
    if (app !== 'photo' && app !== 'film') throw new Error(`--app 只能是 photo / film / both`)
    const site = app === 'photo' ? await buildPhoto(craft) : await buildFilm(craft)
    console.log(`✔ ${app} 站点：${site}`)
    if (!flags.skipInstall) {
      run(process.execPath, [path.join(HERE, 'install-derived.mjs'), '--app', app, '--dist', site])
    }
  }
  console.log('完成。校验：node integrations/studios/fetch-vendor.mjs --verify')
}

main().catch((error) => {
  console.error(`✘ ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
})
