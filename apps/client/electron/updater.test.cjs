'use strict'
// Electron 桌面端增量自动更新引擎单元测试（纯 Node + DI，无真实网络/GUI）。
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fsp = require('node:fs/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  CONFIG_FILENAME,
  UPDATER_IPC_CHANNELS,
  validateFeedUrl,
  redactSecrets,
  normalizeReleaseNotes,
  bundleElectronUpdater,
  loadElectronUpdater,
  createUpdaterService,
} = require('./updater.cjs')

class FakeAutoUpdater extends EventEmitter {
  constructor() {
    super()
    this.disableDifferentialDownload = true
    this.autoDownload = true
    this.autoInstallOnAppQuit = false
    this.allowPrerelease = true
    this.logger = null
    this.feedCalls = []
    this.checkCalls = 0
    this.downloadCalls = 0
    this.quitAndInstallCalls = []
    this.onCheck = async () => ({ updateInfo: null })
    this.onDownload = async () => []
    this.onQuitAndInstall = () => {}
  }

  setFeedURL(options) {
    this.feedCalls.push(options)
  }

  async checkForUpdates() {
    this.checkCalls += 1
    return this.onCheck(this)
  }

  async downloadUpdate() {
    this.downloadCalls += 1
    return this.onDownload(this)
  }

  quitAndInstall(isSilent, isForceRunAfter) {
    this.quitAndInstallCalls.push({ isSilent, isForceRunAfter })
    return this.onQuitAndInstall(isSilent, isForceRunAfter)
  }
}

function makeWindow() {
  const sent = []
  return {
    sent,
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel, payload) => sent.push({ channel, payload }),
    },
  }
}

function makeIpcMain() {
  const handlers = new Map()
  return {
    handlers,
    handle: (channel, fn) => handlers.set(channel, fn),
    invoke: (channel, event, ...args) => {
      const fn = handlers.get(channel)
      if (!fn) throw new Error(`missing handler ${channel}`)
      return fn(event, ...args)
    },
  }
}

function trustedEvent(url = 'app://huabu/index.html', parent = null) {
  return { senderFrame: { url, parent } }
}

let tempDir

test.before(async () => {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'huabu-updater-test-'))
})

test.after(async () => {
  await fsp.rm(tempDir, { recursive: true, force: true })
})

async function freshUserData() {
  return fsp.mkdtemp(path.join(tempDir, 'ud-'))
}

test('URL 校验：仅允许 https 与本机回环 http，拒绝 file/javascript/远程明文 http/凭证', () => {
  assert.deepEqual(validateFeedUrl(''), { ok: true, url: '' })
  assert.deepEqual(validateFeedUrl('https://updates.example.com/huabu/'), {
    ok: true,
    url: 'https://updates.example.com/huabu',
  })
  assert.deepEqual(validateFeedUrl('http://localhost:8080/updates/'), {
    ok: true,
    url: 'http://localhost:8080/updates',
  })
  assert.deepEqual(validateFeedUrl('http://127.0.0.1:9000/feed'), {
    ok: true,
    url: 'http://127.0.0.1:9000/feed',
  })
  assert.deepEqual(validateFeedUrl('http://[::1]:9000/feed/'), {
    ok: true,
    url: 'http://[::1]:9000/feed',
  })

  for (const bad of [
    'http://updates.example.com/huabu',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://updates.example.com/a',
    'https://user:pass@updates.example.com/huabu',
    'https://updates.example.com/has space',
    `https://updates.example.com/${'a'.repeat(520)}`,
  ]) {
    const res = validateFeedUrl(bad, { allowEmpty: false })
    assert.equal(res.ok, false, `应当拒绝不安全地址: ${bad}`)
  }
})

test('auto 模式：有服务端 desktop_update_url 走企业 generic 源，留空回退 GitHub Releases', async () => {
  const userDataDir = await freshUserData()
  const fake = new FakeAutoUpdater()
  const win = makeWindow()
  fake.onCheck = async (u) => {
    u.emit('update-not-available', { version: '0.3.0' })
    return { updateInfo: { version: '0.3.0' } }
  }

  const svc = createUpdaterService({
    userDataDir,
    currentVersion: '0.3.0',
    isPackaged: true,
    platform: 'linux',
    autoUpdater: fake,
    getWindows: () => [win],
  })

  assert.equal(svc.getState().sourceKind, 'github')
  assert.equal(svc.getState().sourceLabel, 'GitHub Releases')

  await svc.check()
  assert.deepEqual(fake.feedCalls[0], {
    provider: 'github',
    owner: 'SilverKurali',
    repo: 'huabu',
    releaseType: 'release',
  })
  assert.equal(fake.disableDifferentialDownload, false)
  assert.equal(fake.autoDownload, false)
  assert.equal(fake.autoInstallOnAppQuit, true)

  const syncRes = svc.syncServerFeed('https://corp.example.com/releases/huabu/')
  assert.equal(syncRes.ok, true)
  assert.equal(syncRes.state.sourceKind, 'enterprise')
  assert.equal(syncRes.state.sourceLabel, '企业云服务器')
  assert.equal(syncRes.state.sourceUrl, 'https://corp.example.com/releases/huabu')

  await svc.check()
  assert.deepEqual(fake.feedCalls[1], {
    provider: 'generic',
    url: 'https://corp.example.com/releases/huabu',
  })

  // 清空服务端配置后回退 GitHub Releases
  svc.syncServerFeed('')
  assert.equal(svc.getState().sourceKind, 'github')
  assert.equal(svc.getState().sourceLabel, 'GitHub Releases')
})

test('配置持久化与 Token 脱敏：写入 update-config.json，但绝不暴露到 IPC 状态或报错文案', async () => {
  const userDataDir = await freshUserData()
  const fake = new FakeAutoUpdater()
  const secretToken = 'ghp_SuperSecretTokenValue987654321'
  const logs = []
  const loggerSink = {
    info: (...a) => logs.push(a.join(' ')),
    warn: (...a) => logs.push(a.join(' ')),
    error: (...a) => logs.push(a.join(' ')),
    debug: (...a) => logs.push(a.join(' ')),
  }

  const svc1 = createUpdaterService({
    userDataDir,
    currentVersion: '0.3.0',
    isPackaged: true,
    autoUpdater: fake,
    loggerSink,
  })

  const stateAfterSet = await svc1.setConfig({
    mode: 'github',
    githubOwner: 'MyOrg',
    githubRepo: 'huabu-private',
    githubToken: secretToken,
  })
  assert.equal(stateAfterSet.config.mode, 'github')
  assert.equal(stateAfterSet.config.hasGithubToken, true)
  assert.equal(JSON.stringify(stateAfterSet).includes(secretToken), false)

  // 磁盘已持久化
  const persisted = JSON.parse(await fsp.readFile(path.join(userDataDir, CONFIG_FILENAME), 'utf8'))
  assert.equal(persisted.mode, 'github')
  assert.equal(persisted.githubOwner, 'MyOrg')
  assert.equal(persisted.githubRepo, 'huabu-private')
  assert.equal(persisted.githubToken, secretToken)

  // 重启后重新加载配置，且不传 githubToken 时保留既有令牌
  const fake2 = new FakeAutoUpdater()
  fake2.onCheck = async (u) => {
    u.logger.error(`request failed with Authorization: token ${secretToken}`)
    throw new Error(`GitHub API 500 for token ${secretToken}`)
  }
  const svc2 = createUpdaterService({
    userDataDir,
    currentVersion: '0.3.0',
    isPackaged: true,
    autoUpdater: fake2,
    loggerSink,
  })
  assert.equal(svc2.getState().config.hasGithubToken, true)

  await svc2.setConfig({ mode: 'github' })
  assert.equal(svc2.getState().config.hasGithubToken, true)

  const errState = await svc2.check()
  assert.equal(errState.status, 'error')
  assert.equal(errState.message.includes(secretToken), false, '错误文案不得泄露令牌')
  assert.equal(logs.join('\n').includes(secretToken), false, '日志不得泄露令牌')
  assert.equal(fake2.feedCalls[0].private, true)
  assert.equal(fake2.feedCalls[0].token, secretToken)

  // 显式清空令牌
  const cleared = await svc2.setConfig({ clearGithubToken: true })
  assert.equal(cleared.config.hasGithubToken, false)
  assert.equal(redactSecrets('Authorization: Bearer secret_token_1234567890').includes('secret_token'), false)
})

test('完整增量更新生命周期：checking -> available -> downloading -> downloaded -> quitAndInstall(false, true)', async () => {
  const userDataDir = await freshUserData()
  const fake = new FakeAutoUpdater()
  const win = makeWindow()

  fake.onCheck = async (u) => {
    u.emit('checking-for-update')
    u.emit('update-available', {
      version: '0.4.0',
      releaseDate: '2026-12-20T08:00:00.000Z',
      releaseNotes: '<p>新增块级增量更新</p><ul><li>更小下载体积</li></ul>',
    })
    return { updateInfo: { version: '0.4.0' } }
  }
  fake.onDownload = async (u) => {
    u.emit('download-progress', {
      percent: 42.5,
      transferred: 4_250_000,
      total: 10_000_000,
      bytesPerSecond: 2_500_000,
    })
    u.emit('update-downloaded', { version: '0.4.0' })
    return ['/tmp/update.AppImage']
  }

  const svc = createUpdaterService({
    userDataDir,
    currentVersion: '0.3.0',
    isPackaged: true,
    platform: 'win32',
    autoUpdater: fake,
    getWindows: () => [win],
  })

  // 未下载完成前不能触发 quitAndInstall
  const earlyInstall = svc.install()
  assert.equal(earlyInstall.ok, false)
  assert.equal(earlyInstall.reason, 'not-downloaded')
  assert.equal(fake.quitAndInstallCalls.length, 0)

  const avail = await svc.check()
  assert.equal(avail.status, 'available')
  assert.equal(avail.version, '0.4.0')
  assert.equal(avail.releaseDate, '2026-12-20T08:00:00.000Z')
  assert.match(avail.releaseNotes, /新增块级增量更新/)
  assert.match(avail.releaseNotes, /更小下载体积/)
  assert.equal(avail.incrementalSupported, true)
  assert.equal(avail.sourceLabel, 'GitHub Releases')
  assert.equal(avail.downloadUrl, 'https://github.com/SilverKurali/huabu/releases/tag/v0.4.0')

  const dl = await svc.download()
  assert.equal(dl.status, 'downloaded')
  assert.equal(dl.version, '0.4.0')
  assert.equal(dl.percent, 100)

  const statuses = win.sent
    .filter((m) => m.channel === UPDATER_IPC_CHANNELS.state)
    .map((m) => m.payload.status)
  assert.ok(statuses.includes('checking'))
  assert.ok(statuses.includes('available'))
  assert.ok(statuses.includes('downloading'))
  assert.ok(statuses.includes('downloaded'))

  const progressMsg = win.sent.find((m) => m.payload.status === 'downloading' && m.payload.percent === 42.5)
  assert.ok(progressMsg)
  assert.equal(progressMsg.payload.bytesPerSecond, 2_500_000)

  const installed = svc.install()
  assert.equal(installed.ok, true)
  assert.deepEqual(fake.quitAndInstallCalls, [{ isSilent: false, isForceRunAfter: true }])
})

test('未签名 macOS 优雅降级：Squirrel.Mac 签名拒绝时切入 manual-download，安全校验外链', async () => {
  const userDataDir = await freshUserData()
  const fake = new FakeAutoUpdater()
  const opened = []

  fake.onCheck = async (u) => {
    u.emit('update-available', {
      version: '0.4.0',
      path: '画布-0.4.0-darwin-arm64.zip',
      files: [
        { url: '画布-0.4.0-darwin-arm64.zip' },
        { url: '画布-0.4.0-darwin-arm64.dmg' },
      ],
    })
    return { updateInfo: { version: '0.4.0' } }
  }
  fake.onDownload = async (u) => {
    // 复现 MacUpdater 真实时序：先发 update-downloaded，紧接着 Squirrel.Mac 报未签名错误
    u.emit('update-downloaded', { version: '0.4.0' })
    const err = new Error('Could not get code signature for running application')
    u.emit('error', err)
    throw err
  }

  const svc = createUpdaterService({
    userDataDir,
    currentVersion: '0.3.0',
    isPackaged: true,
    platform: 'darwin',
    autoUpdater: fake,
    openExternal: (url) => opened.push(url),
  })
  await svc.setConfig({
    mode: 'enterprise',
    enterpriseUrl: 'https://updates.corp.example.com/huabu',
  })

  await svc.check()
  const state = await svc.download()
  assert.equal(state.status, 'manual-download')
  assert.equal(state.version, '0.4.0')
  assert.equal(state.incrementalSupported, false)
  assert.match(state.reason, /Apple 公证签名/)
  assert.equal(
    state.downloadUrl,
    'https://updates.corp.example.com/huabu/%E7%94%BB%E5%B8%83-0.4.0-darwin-arm64.dmg',
  )

  // 安全打开默认下载链接
  const openRes = await svc.openManualDownload()
  assert.equal(openRes.ok, true)
  assert.deepEqual(opened, [state.downloadUrl])

  // 拒绝不安全外链
  await assert.rejects(() => svc.openManualDownload('file:///Applications/Evil.app'), /仅允许/)
  await assert.rejects(() => svc.openManualDownload('javascript:alert(1)'), /仅允许/)
  await assert.rejects(() => svc.openManualDownload('http://evil.example.com/pkg.dmg'), /仅允许/)
  assert.equal(opened.length, 1)
})

test('安静启动检查：仅打包态启用且失败静默不惊扰用户，开发态不触发', async () => {
  const userDataDir1 = await freshUserData()
  const fakeDev = new FakeAutoUpdater()
  const scheduled = []

  const devSvc = createUpdaterService({
    userDataDir: userDataDir1,
    currentVersion: '0.3.0',
    isPackaged: false,
    autoUpdater: fakeDev,
    setTimer: (fn, ms) => {
      scheduled.push({ fn, ms })
      return { id: 1 }
    },
  })
  assert.equal(devSvc.scheduleStartupCheck(), false)
  assert.equal(scheduled.length, 0)

  const manualDev = await devSvc.check()
  assert.equal(manualDev.status, 'error')
  assert.match(manualDev.message, /开发调试模式/)

  // 打包态安静启动检查：遇到断网静默留在 idle，不弹红错
  const userDataDir2 = await freshUserData()
  const fakeProd = new FakeAutoUpdater()
  fakeProd.onCheck = async () => {
    throw new Error('net::ERR_INTERNET_DISCONNECTED')
  }
  const prodSvc = createUpdaterService({
    userDataDir: userDataDir2,
    currentVersion: '0.3.0',
    isPackaged: true,
    startupCheckDelayMs: 8000,
    autoUpdater: fakeProd,
    setTimer: (fn, ms) => {
      scheduled.push({ fn, ms })
      return { id: 2 }
    },
  })
  assert.equal(prodSvc.scheduleStartupCheck(), true)
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].ms, 8000)

  await scheduled[0].fn()
  // 给微任务落定
  await new Promise((r) => setImmediate(r))
  assert.equal(fakeProd.checkCalls, 1)
  assert.equal(prodSvc.getState().status, 'idle')
  assert.equal(prodSvc.getState().message, null)
})

test('IPC 接线与帧隔离：只接受可信主框架，拒绝 iframe 与外部来源', async () => {
  const userDataDir = await freshUserData()
  const fake = new FakeAutoUpdater()
  const ipc = makeIpcMain()

  const svc = createUpdaterService({
    userDataDir,
    currentVersion: '0.3.0',
    isPackaged: true,
    autoUpdater: fake,
  })
  svc.registerIpc(ipc)

  for (const ch of [
    UPDATER_IPC_CHANNELS.getState,
    UPDATER_IPC_CHANNELS.check,
    UPDATER_IPC_CHANNELS.download,
    UPDATER_IPC_CHANNELS.install,
    UPDATER_IPC_CHANNELS.setConfig,
    UPDATER_IPC_CHANNELS.syncServerFeed,
    UPDATER_IPC_CHANNELS.openManualDownload,
  ]) {
    assert.ok(ipc.handlers.has(ch), `缺少 IPC 通道 ${ch}`)
  }

  // 主框架可读取状态与同步服务端源
  const st = ipc.invoke(UPDATER_IPC_CHANNELS.getState, trustedEvent())
  assert.equal(st.currentVersion, '0.3.0')

  // iframe（parent !== null）和外部 https 来源一律拒绝
  assert.throws(
    () => ipc.invoke(UPDATER_IPC_CHANNELS.getState, trustedEvent('app://huabu/studios/photocraft/studio.html', {})),
    /未授权/,
  )
  assert.throws(
    () => ipc.invoke(UPDATER_IPC_CHANNELS.setConfig, trustedEvent('https://evil.example/', null), { mode: 'github' }),
    /未授权/,
  )
})

test('releaseNotes 数组与 HTML 规范化', () => {
  const fromArray = normalizeReleaseNotes([
    { version: '0.4.0', note: '<p>修复画布缩放</p><li>增量更新</li>' },
  ])
  assert.match(fromArray, /v0\.4\.0/)
  assert.match(fromArray, /修复画布缩放/)
  assert.match(fromArray, /• 增量更新/)
  assert.equal(normalizeReleaseNotes(''), null)
})

test('Windows 便携版检测：检测到 PORTABLE_EXECUTABLE_DIR 时提示手动下载而非强制原地覆盖', async () => {
  const userDataDir = await freshUserData()
  const fake = new FakeAutoUpdater()
  fake.onCheck = async (u) => {
    u.emit('update-available', { version: '0.4.0' })
    return { updateInfo: { version: '0.4.0' } }
  }
  const svc = createUpdaterService({
    userDataDir,
    currentVersion: '0.3.0',
    isPackaged: true,
    platform: 'win32',
    env: { PORTABLE_EXECUTABLE_DIR: 'C:\\Portable\\Huabu' },
    autoUpdater: fake,
  })
  assert.equal(svc.getState().incrementalSupported, false)
  const st = await svc.check()
  assert.equal(st.status, 'manual-download')
  assert.equal(st.version, '0.4.0')
  assert.match(st.reason, /便携/)
  assert.equal(st.downloadUrl, 'https://github.com/SilverKurali/huabu/releases/tag/v0.4.0')
})

test('esbuild 单文件打包产物可被纯 Node 无缺失模块直接加载', () => {
  const { outFile, bytes } = bundleElectronUpdater()
  assert.ok(fs.existsSync(outFile), '应生成 out/electron-updater.cjs')
  assert.ok(bytes > 50_000 && bytes < 2_000_000, `bundle 体积应在合理区间，实际 ${bytes}B`)
  const loaded = loadElectronUpdater()
  assert.equal(typeof loaded.AppUpdater, 'function')
  assert.equal(typeof loaded.NsisUpdater, 'function')
  assert.equal(typeof loaded.MacUpdater, 'function')
  assert.equal(typeof loaded.AppImageUpdater, 'function')
  assert.ok('autoUpdater' in loaded)
})
