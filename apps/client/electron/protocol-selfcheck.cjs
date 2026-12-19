'use strict'
// 纯 Electron 主进程协议自检 CLI。
//
// 关键点：`--asar` 模式下，协议模块**从目标 asar 里 require**，并且先做完整性核验：
//   - asar 内 electron/*.cjs 与仓库逐文件哈希一致（否则就是「包旧主进程 / 测试新源码」）；
//   - asar 内 package.json 的 main / version 与仓库一致；
//   - asar 内不含 *.test.cjs 与 protocol-selfcheck.cjs。
// 每一项检查的 pass 由自身字段计算（hasRoot / wasmMagic / contentRange / cacheControl 等），
// 不是「状态码对了就算过」。
//
// 它不做什么：不创建 BrowserWindow、不加载页面、不开远程调试、不动 sandbox/contextIsolation、
// 不写文件。结论只代表「主进程协议 + asar 文件系统」，不代表 Windows 真机 GUI。
//
// 用法：
//   electron electron/protocol-selfcheck.cjs --asar release/win-unpacked/resources/app.asar
//   electron electron/protocol-selfcheck.cjs --root apps/client/dist   # 目录模式（对照，不做 asar 核验）
// 退出码：0 全通过；1 有失败；2 用法/环境错误。
const path = require('node:path')
const fsp = require('node:fs/promises')

const { app, protocol, net } = require('electron')

const { verifyArtifactIntegrity, evaluateChecks } = require('./selfcheck-rules.cjs')

const REPO_ROOT = path.resolve(__dirname, '..')
const REPO_PACKAGE = require('../package.json')

function parseArgs(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--asar' || a === '--root') {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error(`${a} 需要一个路径`)
      flags[a.slice(2)] = path.resolve(process.cwd(), value)
      i += 1
    } else if (a === '--help' || a === '-h') {
      flags.help = true
    }
  }
  return flags
}

const flags = parseArgs(process.argv.slice(2))
if (flags.help) {
  process.stdout.write('usage: electron electron/protocol-selfcheck.cjs --asar <app.asar> | --root <dist-dir>\n')
  app.exit(0)
}

const asarPath = flags.asar || null
const distRoot = flags.asar
  ? path.join(flags.asar, 'dist')
  : flags.root
    ? flags.root
    : path.resolve(REPO_ROOT, 'release', 'win-unpacked', 'resources', 'app.asar', 'dist')
const mode = asarPath ? 'asar' : 'directory'

function sha256(buf) {
  return require('node:crypto').createHash('sha256').update(buf).digest('hex')
}

async function listFiles(dir, base = dir, out = []) {
  const entries = await fsp.readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) await listFiles(abs, base, out)
    else if (entry.isFile()) out.push(path.relative(base, abs).split(path.sep).join('/'))
  }
  return out
}

/** 对目标 asar 做运行期完整性核验（目录模式跳过）。 */
async function verifyAsar(asar) {
  const runtimeFiles = (await listFiles(path.join(REPO_ROOT, 'electron')))
    .filter((rel) => rel.endsWith('.cjs'))
    .filter((rel) => !/\.test\.cjs$/.test(rel) && rel !== 'protocol-selfcheck.cjs' && rel !== 'selfcheck-rules.cjs')
    .map((rel) => `electron/${rel}`)
    .sort()

  const repoHashes = {}
  for (const rel of runtimeFiles) {
    repoHashes[rel] = sha256(await fsp.readFile(path.join(REPO_ROOT, rel)))
  }
  const asarHashes = {}
  for (const rel of runtimeFiles) {
    try {
      asarHashes[rel] = sha256(await fsp.readFile(path.join(asar, rel)))
    } catch {
      /* 缺失由 verifyArtifactIntegrity 报告 */
    }
  }
  let asarPackage = null
  try {
    asarPackage = JSON.parse(await fsp.readFile(path.join(asar, 'package.json'), 'utf8'))
  } catch {
    asarPackage = null
  }
  const asarFiles = await listFiles(asar)
  return verifyArtifactIntegrity({
    repoPackage: { main: REPO_PACKAGE.main, version: REPO_PACKAGE.version },
    asarPackage,
    repoHashes,
    asarHashes,
    asarFiles,
  })
}

const checks = []
function record(name, pass, actual, detail) {
  checks.push({ name, pass: pass === true, actual, detail })
}

async function runCheck(name, fn) {
  try {
    const { pass, actual, detail } = await fn()
    record(name, pass, actual, detail)
  } catch (error) {
    record(name, false, `error: ${error && error.message ? error.message : error}`, null)
  }
}

const urlBase = 'app://huabu'

async function main() {
  // 1) 先决定模块来源：asar 模式必须用目标 asar 内的模块
  let moduleBase = REPO_ROOT
  let integrity = { ok: true, problems: [], note: '目录模式：未做 asar 完整性核验' }
  if (asarPath) {
    integrity = await verifyAsar(asarPath)
    record(
      'asar 运行期完整性',
      integrity.ok,
      integrity.ok ? `与仓库一致（${integrity.runtimeFiles.length} 个模块）` : `${integrity.problems.length} 个问题`,
      { problems: integrity.problems },
    )
    if (!integrity.ok) {
      // 旧包/旧主进程：不再继续用 asar 模块自证通过，直接失败退出
      const result = {
        ok: false,
        meta: { mode, root: distRoot, asar: asarPath, electron: process.versions.electron },
        summary: evaluateChecks(checks),
        checks,
      }
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      app.exit(1)
      return
    }
    moduleBase = asarPath
  }

  const { APP_SCHEME } = require(path.join(moduleBase, 'electron', 'protocol.cjs'))
  const { createAppProtocolHandler } = require(path.join(moduleBase, 'electron', 'app-protocol.cjs'))
  const handler = createAppProtocolHandler({ rootDir: distRoot })
  protocol.handle(APP_SCHEME, handler)

  const indexUrl = `${urlBase}/index.html`
  const wasmRel = 'studios/filmcraft/filmcraft_web_bg.wasm'
  const smallWasmRel = 'studios/photocraft/photocraft-web-boot-732dcd0bf6648b6f_bg.wasm'
  const fontRel = 'studios/photocraft/fonts/noto-sans-sc/NotoSansSC-Work5-Regular.ttf'

  const statOf = async (rel) => fsp.stat(path.join(distRoot, rel))
  const sizeOf = async (rel) => {
    try {
      return (await statOf(rel)).size
    } catch {
      return -1
    }
  }
  const wasmSize = await sizeOf(wasmRel)
  const smallWasmSize = await sizeOf(smallWasmRel)
  const fontSize = await sizeOf(fontRel)

  await runCheck('fs.realpath(index.html)', async () => {
    try {
      const real = await fsp.realpath(path.join(distRoot, 'index.html'))
      return { pass: true, actual: 'ok', detail: { real } }
    } catch (error) {
      return { pass: false, actual: `error: ${error.code || ''} ${error.message}`.trim(), detail: null }
    }
  })

  await runCheck('fs.stat(filmcraft wasm)', async () => {
    try {
      const st = await statOf(wasmRel)
      return { pass: st.isFile() && st.size > 0, actual: `${st.size}B`, detail: { isFile: st.isFile(), size: st.size } }
    } catch (error) {
      return { pass: false, actual: `error: ${error.code || ''} ${error.message}`.trim(), detail: null }
    }
  })

  await runCheck('GET /index.html', async () => {
    const res = await net.fetch(indexUrl)
    const body = await res.text()
    const type = res.headers.get('content-type')
    const hasRoot = body.includes('id="root"')
    const acceptRanges = res.headers.get('accept-ranges')
    const pass = res.status === 200 && type === 'text/html; charset=utf-8' && hasRoot && acceptRanges === 'bytes'
    return {
      pass,
      actual: `${res.status} ${type} hasRoot=${hasRoot} acceptRanges=${acceptRanges}`,
      detail: { bytes: Buffer.byteLength(body), cacheControl: res.headers.get('cache-control') },
    }
  })

  await runCheck('HEAD /index.html', async () => {
    const getBody = await (await net.fetch(indexUrl)).text()
    const headRes = await net.fetch(indexUrl, { method: 'HEAD' })
    const headBody = await headRes.text()
    const sameLength = Number(headRes.headers.get('content-length')) === Buffer.byteLength(getBody)
    const pass = headRes.status === 200 && headBody === '' && sameLength
    return {
      pass,
      actual: pass ? '200 无正文且等长' : `status=${headRes.status} empty=${headBody === ''} lenMatch=${sameLength}`,
      detail: { contentLength: headRes.headers.get('content-length') },
    }
  })

  await runCheck('GET dist/assets/*.js', async () => {
    const assets = await fsp.readdir(path.join(distRoot, 'assets'))
    const js = assets.find((f) => f.endsWith('.js'))
    if (!js) return { pass: false, actual: 'dist/assets 下没有 js', detail: null }
    const res = await net.fetch(`${urlBase}/assets/${js}`)
    const type = res.headers.get('content-type')
    const cacheControl = res.headers.get('cache-control') || ''
    const pass = res.status === 200 && type === 'text/javascript; charset=utf-8' && cacheControl.includes('immutable')
    return { pass, actual: `${res.status} ${type} cache=${cacheControl}`, detail: { file: js } }
  })

  await runCheck('HEAD filmcraft wasm', async () => {
    const res = await net.fetch(`${urlBase}/${wasmRel}`, { method: 'HEAD' })
    const type = res.headers.get('content-type')
    const contentLength = Number(res.headers.get('content-length'))
    const pass = res.status === 200 && type === 'application/wasm' && contentLength === wasmSize && wasmSize > 0
    return { pass, actual: `${res.status} ${type} len=${contentLength}/${wasmSize}`, detail: { cacheControl: res.headers.get('cache-control') } }
  })

  await runCheck('GET wasm Range 0-255', async () => {
    const res = await net.fetch(`${urlBase}/${wasmRel}`, { headers: { range: 'bytes=0-255' } })
    const buf = Buffer.from(await res.arrayBuffer())
    const magic = buf.slice(0, 4).toString('hex') === '0061736d'
    const contentRange = res.headers.get('content-range')
    const pass = res.status === 206 && buf.length === 256 && magic && contentRange === `bytes 0-255/${wasmSize}`
    return { pass, actual: `${res.status} ${buf.length}B magic=${magic} ${contentRange}`, detail: { magicHex: buf.slice(0, 4).toString('hex') } }
  })

  await runCheck('GET wasm Range 越界', async () => {
    const res = await net.fetch(`${urlBase}/${wasmRel}`, { headers: { range: `bytes=${wasmSize + 1024}-` } })
    const contentRange = res.headers.get('content-range')
    const pass = res.status === 416 && contentRange === `bytes */${wasmSize}`
    return { pass, actual: `${res.status} ${contentRange}`, detail: null }
  })

  await runCheck('GET 小型 wasm 全量', async () => {
    const res = await net.fetch(`${urlBase}/${smallWasmRel}`)
    const buf = await res.arrayBuffer()
    const type = res.headers.get('content-type')
    const pass = res.status === 200 && type === 'application/wasm' && buf.byteLength === smallWasmSize && smallWasmSize > 0
    return { pass, actual: `${res.status} ${type} ${buf.byteLength}/${smallWasmSize}`, detail: null }
  })

  await runCheck('HEAD 中文字体 ttf', async () => {
    const res = await net.fetch(`${urlBase}/${fontRel}`, { method: 'HEAD' })
    const type = res.headers.get('content-type')
    const contentLength = Number(res.headers.get('content-length'))
    const pass = res.status === 200 && type === 'font/ttf' && contentLength === fontSize && fontSize > 0
    return { pass, actual: `${res.status} ${type} len=${contentLength}/${fontSize}`, detail: null }
  })

  await runCheck('GET studio.html(zh-CN)', async () => {
    const res = await net.fetch(`${urlBase}/studios/filmcraft/studio.html`)
    const body = await res.text()
    const type = res.headers.get('content-type')
    const lang = /<html lang="zh-CN"/.test(body)
    const cacheControl = res.headers.get('cache-control')
    const pass = res.status === 200 && type === 'text/html; charset=utf-8' && lang && cacheControl === 'no-cache'
    return { pass, actual: `${res.status} ${type} lang=${lang} cache=${cacheControl}`, detail: null }
  })

  await runCheck('GET parts.txt 不缓存', async () => {
    const res = await net.fetch(`${urlBase}/studios/photocraft/app/parts.txt`)
    const type = res.headers.get('content-type')
    const cacheControl = res.headers.get('cache-control')
    const pass = res.status === 200 && type === 'text/plain; charset=utf-8' && cacheControl === 'no-cache'
    return { pass, actual: `${res.status} ${type} cache=${cacheControl}`, detail: null }
  })

  await runCheck('GET 缺文件', async () => {
    const res = await net.fetch(`${urlBase}/definitely-missing.js`)
    return { pass: res.status === 404, actual: String(res.status), detail: null }
  })

  await runCheck('GET 编码穿越 %2e%2e（Chromium 归一后）', async () => {
    const res = await net.fetch(`${urlBase}/%2e%2e/%2e%2e/etc/passwd`)
    const body = await res.text()
    const leaked = body.includes('root:')
    const pass = (res.status === 403 || res.status === 404) && !leaked
    return { pass, actual: `${res.status} leaked=${leaked}`, detail: null }
  })

  await runCheck('handler 直调：%2e%2e 路径（URL 规范归一）', async () => {
    const res = await handler(new Request(`${urlBase}/%2e%2e/%2e%2e/etc/passwd`))
    const body = await res.text()
    const leaked = body.includes('root:')
    const pass = (res.status === 403 || res.status === 404) && !leaked
    return { pass, actual: `${res.status} leaked=${leaked}`, detail: null }
  })

  await runCheck('GET 错误 host', async () => {
    const res = await net.fetch(`${APP_SCHEME || 'app'}://evil/index.html`)
    return { pass: res.status === 403, actual: String(res.status), detail: null }
  })

  const summary = evaluateChecks(checks)
  const result = {
    ok: summary.ok,
    meta: {
      mode,
      root: distRoot,
      asar: asarPath,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      repoVersion: REPO_PACKAGE.version,
    },
    summary,
    checks,
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  app.exit(summary.ok ? 0 : 1)
}

app.whenReady().then(main).catch((error) => {
  process.stderr.write(`selfcheck 启动失败：${error && error.stack ? error.stack : error}\n`)
  app.exit(2)
})
