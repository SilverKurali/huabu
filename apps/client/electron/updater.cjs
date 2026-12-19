'use strict'
// Electron 桌面端块级增量自动更新引擎（CJS，支持依赖注入单测，无需真实网络或 GUI）。
//
// 双更新源：
//   - auto（默认）：跟随当前连接服务器的 GET /api/app-config desktop_update_url（企业 generic 源）；
//     服务器未配置时自动回退 GitHub Releases（SilverKurali/huabu）。
//   - enterprise：显式自定义企业静态服务器 URL（仅允许 https:// 或本机回环 http://）。
//   - github：GitHub Releases（可选私有仓库访问令牌，绝不落日志、绝不回显给渲染层或报错文案）。
//
// 打包加载策略：
//   apps/client/package.json 保留 "!node_modules/**/*" 防止前端依赖膨胀 asar；
//   构建期执行 `node electron/updater.cjs --bundle` 用仓库已有 esbuild 将 electron-updater
//   打包为单文件 out/electron-updater.cjs 随 asar 分发，运行期优先加载该 bundle。
const fsSync = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const { createRequire } = require('node:module')

const { isTrustedMainFrame, DEFAULT_DEV_ORIGINS } = require('./desktop-runtime.cjs')

const DEFAULT_GITHUB_OWNER = 'SilverKurali'
const DEFAULT_GITHUB_REPO = 'huabu'
const DEFAULT_STARTUP_DELAY_MS = 8000
const MAX_URL_LENGTH = 512
const MAX_RELEASE_NOTES_LENGTH = 4000
const CONFIG_FILENAME = 'update-config.json'

const VALID_MODES = new Set(['auto', 'enterprise', 'github'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const GITHUB_SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/
const CONTROL_OR_SPACE_RE = /[\s\u0000-\u001f\u007f]/

const UPDATER_IPC_CHANNELS = Object.freeze({
  state: 'huabu:updater:state',
  getState: 'huabu:updater:get-state',
  check: 'huabu:updater:check',
  download: 'huabu:updater:download',
  install: 'huabu:updater:install',
  setConfig: 'huabu:updater:set-config',
  syncServerFeed: 'huabu:updater:sync-server-feed',
  openManualDownload: 'huabu:updater:open-manual-download',
})

const MAC_CODESIGN_PATTERNS = [
  /code\s*signature/i,
  /codesign/i,
  /secstaticcode/i,
  /signature\s+validation/i,
  /did\s+not\s+pass\s+validation/i,
  /not\s+signed/i,
  /unsigned/i,
  /squirrel/i,
  /shipit/i,
  /read[- ]only\s+volume/i,
  /app\s+translocation/i,
  /ERR_UPDATER_SIGNATURE/i,
]

function defaultConfig() {
  return {
    mode: 'auto',
    enterpriseUrl: '',
    githubOwner: DEFAULT_GITHUB_OWNER,
    githubRepo: DEFAULT_GITHUB_REPO,
    githubToken: '',
  }
}

/**
 * 严格校验更新源 / 手动下载外链 URL：
 * - 允许空串（当 allowEmpty=true 时）；
 * - 拒绝控制字符/空白/超长/内嵌凭证；
 * - 仅允许 https:// 或本机回环 http://（localhost / 127.0.0.1 / [::1]）；
 * - 拒绝 file://、javascript:、data:、远程明文 http:// 等一切不安全协议。
 */
function validateFeedUrl(rawUrl, { allowEmpty = true, stripTrailingSlash = true } = {}) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed) {
    return allowEmpty ? { ok: true, url: '' } : { ok: false, error: '请填写有效的更新服务器地址' }
  }
  if (trimmed.length > MAX_URL_LENGTH) {
    return { ok: false, error: `更新地址不能超过 ${MAX_URL_LENGTH} 个字符` }
  }
  if (CONTROL_OR_SPACE_RE.test(trimmed)) {
    return { ok: false, error: '更新地址不能包含空格或控制字符' }
  }
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: '更新地址格式无效，请输入完整 URL' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: '更新地址不能包含内嵌账号密码' }
  }
  const host = parsed.hostname.toLowerCase()
  const isHttps = parsed.protocol === 'https:'
  const isLoopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host)
  if (!isHttps && !isLoopbackHttp) {
    return {
      ok: false,
      error: '仅允许 https:// 地址或本机回环 http://localhost / http://127.0.0.1 地址',
    }
  }
  const normalized = stripTrailingSlash ? trimmed.replace(/\/+$/, '') : trimmed
  return { ok: true, url: normalized }
}

function validateGithubSlug(value, fallback, label) {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed) return { ok: true, value: fallback }
  if (!GITHUB_SLUG_RE.test(trimmed) || trimmed === '.' || trimmed === '..') {
    return { ok: false, error: `${label} 仅支持字母、数字、点、横线与下划线` }
  }
  return { ok: true, value: trimmed }
}

function sanitizeConfig(raw) {
  const base = defaultConfig()
  if (!raw || typeof raw !== 'object') return base
  const mode = VALID_MODES.has(raw.mode) ? raw.mode : base.mode
  const urlCheck = validateFeedUrl(raw.enterpriseUrl, { allowEmpty: true })
  const ownerCheck = validateGithubSlug(raw.githubOwner, base.githubOwner, 'GitHub 组织/用户名')
  const repoCheck = validateGithubSlug(raw.githubRepo, base.githubRepo, 'GitHub 仓库名')
  const token = typeof raw.githubToken === 'string' ? raw.githubToken.trim() : ''
  return {
    mode,
    enterpriseUrl: urlCheck.ok ? urlCheck.url : '',
    githubOwner: ownerCheck.ok ? ownerCheck.value : base.githubOwner,
    githubRepo: repoCheck.ok ? repoCheck.value : base.githubRepo,
    githubToken: token,
  }
}

function publicConfigView(cfg) {
  return {
    mode: cfg.mode,
    enterpriseUrl: cfg.enterpriseUrl,
    githubOwner: cfg.githubOwner,
    githubRepo: cfg.githubRepo,
    hasGithubToken: Boolean(cfg.githubToken),
  }
}

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 清理错误文本中的任何 Token / 授权头，避免凭据经日志或 IPC 泄露。 */
function redactSecrets(text, secrets = []) {
  let out = String(text ?? '')
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      out = out.replace(new RegExp(escapeRegExp(secret.trim()), 'g'), '[REDACTED]')
    }
  }
  out = out.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+\b/g, '[REDACTED]')
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, '[REDACTED]')
  out = out.replace(/(authorization\s*[:=]\s*(?:bearer|token|basic)\s+)[^\s,'"]+/gi, '$1[REDACTED]')
  out = out.replace(/(\b(?:bearer|token)\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED]')
  return out
}

function createSanitizedLogger(getSecrets, sink = null) {
  const emit = (level, args) => {
    if (!sink || typeof sink[level] !== 'function') return
    const secrets = typeof getSecrets === 'function' ? getSecrets() : []
    const safeArgs = args.map((item) => {
      if (item instanceof Error) return redactSecrets(item.message || String(item), secrets)
      if (typeof item === 'string') return redactSecrets(item, secrets)
      try {
        return redactSecrets(JSON.stringify(item), secrets)
      } catch {
        return '[unserializable]'
      }
    })
    sink[level](...safeArgs)
  }
  return {
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
    debug: (...args) => emit('debug', args),
  }
}

function isMacCodeSignError(err, platform = process.platform) {
  if (platform !== 'darwin') return false
  const parts = []
  if (err && typeof err === 'object') {
    if (typeof err.code === 'string') parts.push(err.code)
    if (typeof err.message === 'string') parts.push(err.message)
    if (typeof err.stack === 'string') parts.push(err.stack)
  } else if (err != null) {
    parts.push(String(err))
  }
  const haystack = parts.join('\n')
  return MAC_CODESIGN_PATTERNS.some((re) => re.test(haystack))
}

function formatErrorMessage(err, secrets = []) {
  const code = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : ''
  const raw = err && typeof err === 'object' && typeof err.message === 'string'
    ? err.message
    : String(err || '未知更新错误')
  const safe = redactSecrets(raw, secrets).trim()

  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || /\b404\b/.test(safe) || /Cannot find latest/i.test(safe)) {
    return '更新源未找到当前平台的版本清单（latest*.yml），请确认该版本已发布完整桌面端产物。'
  }
  if (code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' || /No published versions/i.test(safe)) {
    return '当前更新源暂无已发布的正式版本。'
  }
  if (/\b(?:401|403)\b/.test(safe) || /unauthorized|forbidden|bad credentials/i.test(safe)) {
    return '更新源鉴权失败（401/403），如使用私有 GitHub 仓库请检查访问令牌。'
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ERR_INTERNET_DISCONNECTED|net::ERR_|fetch failed/i.test(safe)) {
    return '无法连接更新服务器，请检查网络连接或更新源地址配置。'
  }
  return safe.length > 260 ? `${safe.slice(0, 260)}…` : safe || '检查更新失败，请稍后重试。'
}

function stripHtmlToText(input) {
  return String(input)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function normalizeReleaseNotes(rawNotes) {
  if (!rawNotes) return null
  let text = ''
  if (typeof rawNotes === 'string') {
    text = stripHtmlToText(rawNotes)
  } else if (Array.isArray(rawNotes)) {
    const blocks = rawNotes
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return ''
        const ver = typeof entry.version === 'string' ? entry.version.trim() : ''
        const body = typeof entry.note === 'string' ? stripHtmlToText(entry.note) : ''
        if (ver && body) return `v${ver.replace(/^v/i, '')}\n${body}`
        return body || ver
      })
      .filter(Boolean)
    text = blocks.join('\n\n')
  }
  if (!text) return null
  return text.length > MAX_RELEASE_NOTES_LENGTH ? `${text.slice(0, MAX_RELEASE_NOTES_LENGTH)}…` : text
}

function resolveFeed(config, serverFeedUrl) {
  const cfg = sanitizeConfig(config)
  const serverCheck = validateFeedUrl(serverFeedUrl, { allowEmpty: true })
  const normalizedServerUrl = serverCheck.ok ? serverCheck.url : ''

  const buildGithubFeed = () => {
    const owner = cfg.githubOwner || DEFAULT_GITHUB_OWNER
    const repo = cfg.githubRepo || DEFAULT_GITHUB_REPO
    const feedOptions = {
      provider: 'github',
      owner,
      repo,
      releaseType: 'release',
    }
    if (cfg.githubToken) {
      feedOptions.private = true
      feedOptions.token = cfg.githubToken
    }
    return {
      ok: true,
      kind: 'github',
      sourceLabel: 'GitHub Releases',
      sourceUrl: `https://github.com/${owner}/${repo}/releases`,
      owner,
      repo,
      feedOptions,
    }
  }

  const buildEnterpriseFeed = (url) => ({
    ok: true,
    kind: 'enterprise',
    sourceLabel: '企业云服务器',
    sourceUrl: url,
    feedOptions: {
      provider: 'generic',
      url,
    },
  })

  if (cfg.mode === 'enterprise') {
    if (!cfg.enterpriseUrl) {
      return {
        ok: false,
        kind: 'enterprise',
        sourceLabel: '企业云服务器',
        sourceUrl: '',
        error: '已选择企业自定义服务器模式，但尚未填写有效的更新服务器地址。',
      }
    }
    return buildEnterpriseFeed(cfg.enterpriseUrl)
  }

  if (cfg.mode === 'github') {
    return buildGithubFeed()
  }

  // auto 模式：当前连接服务器配置了 desktop_update_url 时优先使用企业 generic 源，否则回退 GitHub Releases
  if (normalizedServerUrl) {
    return buildEnterpriseFeed(normalizedServerUrl)
  }
  return buildGithubFeed()
}

function encodeRelativeAssetPath(assetPath) {
  return String(assetPath)
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

function resolveManualDownloadUrl(feed, updateInfo, platform = process.platform) {
  if (!feed || !feed.sourceUrl) return null

  if (feed.kind === 'github') {
    const owner = feed.owner || DEFAULT_GITHUB_OWNER
    const repo = feed.repo || DEFAULT_GITHUB_REPO
    const rawTag = updateInfo && typeof updateInfo.tag === 'string' && updateInfo.tag.trim()
      ? updateInfo.tag.trim()
      : updateInfo && typeof updateInfo.version === 'string' && updateInfo.version.trim()
        ? `v${updateInfo.version.trim().replace(/^v/i, '')}`
        : ''
    const candidate = rawTag
      ? `https://github.com/${owner}/${repo}/releases/tag/${encodeURIComponent(rawTag)}`
      : `https://github.com/${owner}/${repo}/releases/latest`
    const check = validateFeedUrl(candidate, { allowEmpty: false, stripTrailingSlash: false })
    return check.ok ? check.url : null
  }

  // 企业 generic 源：优先挑适合当前平台直接手动安装的包（macOS 优先 .dmg）
  const baseWithSlash = `${feed.sourceUrl.replace(/\/+$/, '')}/`
  const files = updateInfo && Array.isArray(updateInfo.files) ? updateInfo.files : []
  let chosen = null
  if (platform === 'darwin') {
    const dmg = files.find((item) => item && typeof item.url === 'string' && /\.dmg$/i.test(item.url))
    if (dmg) chosen = dmg.url
  }
  if (!chosen && updateInfo && typeof updateInfo.path === 'string' && updateInfo.path.trim()) {
    chosen = updateInfo.path.trim()
  }
  if (!chosen && files.length > 0 && files[0] && typeof files[0].url === 'string') {
    chosen = files[0].url.trim()
  }

  let candidate = feed.sourceUrl
  if (chosen) {
    try {
      const target = /^https?:\/\//i.test(chosen)
        ? chosen
        : new URL(encodeRelativeAssetPath(chosen.replace(/^\/+/, '')), baseWithSlash).toString()
      candidate = target
    } catch {
      candidate = feed.sourceUrl
    }
  }
  const check = validateFeedUrl(candidate, { allowEmpty: false, stripTrailingSlash: false })
  return check.ok ? check.url : null
}

function isIncrementalSupported({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32' && env && env.PORTABLE_EXECUTABLE_DIR) {
    return false
  }
  return true
}

/** 运行期优先加载打包期由 esbuild 产出的单文件 bundle，开发环境回退 node_modules。 */
function loadElectronUpdater() {
  const bundledPath = path.resolve(__dirname, '..', 'out', 'electron-updater.cjs')
  try {
    return require(bundledPath)
  } catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err
  }
  return require('electron-updater')
}

// 构建期打包 electron-updater 为单文件 CJS（apps/client/out/electron-updater.cjs），
// 让 asar 在继续排除 node_modules 的前提下零缺失模块加载增量更新能力。
function bundleElectronUpdater({
  clientDir = path.resolve(__dirname, '..'),
  outFile = path.resolve(__dirname, '..', 'out', 'electron-updater.cjs'),
} = {}) {
  const clientPkg = path.join(clientDir, 'package.json')
  const clientReq = createRequire(clientPkg)
  const entry = clientReq.resolve('electron-updater')
  let esbuild
  try {
    const vitePkg = clientReq.resolve('vite/package.json')
    esbuild = createRequire(vitePkg)('esbuild')
  } catch {
    esbuild = clientReq('esbuild')
  }
  fsSync.mkdirSync(path.dirname(outFile), { recursive: true })
  esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron'],
    outfile: outFile,
  })
  const bytes = fsSync.statSync(outFile).size
  return { outFile, bytes }
}

function createUpdaterService({
  userDataDir,
  currentVersion = '0.0.0',
  isPackaged = false,
  platform = process.platform,
  env = process.env,
  isDev = false,
  devOrigins = DEFAULT_DEV_ORIGINS,
  startupCheckDelayMs = DEFAULT_STARTUP_DELAY_MS,
  autoUpdater: injectedAutoUpdater = null,
  loadUpdaterModule = loadElectronUpdater,
  openExternal = () => {},
  getWindows = () => [],
  fs = fsp,
  loggerSink = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (!userDataDir) throw new Error('createUpdaterService 需要 userDataDir')

  const configPath = path.join(userDataDir, CONFIG_FILENAME)
  const framePolicy = { isDev, devOrigins }

  let config = loadConfigSync(configPath)
  let serverFeedUrl = ''
  let activeAutoUpdater = null
  let autoUpdaterBound = false
  let lastUpdateInfo = null
  let startupTimer = null
  let quietCheckActive = false
  let checkInFlight = null
  let downloadInFlight = null
  let disposed = false

  const initialFeed = resolveFeed(config, serverFeedUrl)
  const baseIncremental = isIncrementalSupported({ platform, env })

  let state = {
    status: 'idle',
    currentVersion: String(currentVersion),
    platform,
    isPackaged: Boolean(isPackaged),
    incrementalSupported: baseIncremental,
    sourceKind: initialFeed.kind,
    sourceLabel: initialFeed.sourceLabel,
    sourceUrl: initialFeed.sourceUrl,
    serverFeedUrl,
    config: publicConfigView(config),
    version: null,
    releaseDate: null,
    releaseNotes: null,
    downloadUrl: null,
    percent: null,
    transferred: null,
    total: null,
    bytesPerSecond: null,
    reason: null,
    message: null,
    checkedAt: null,
  }

  function loadConfigSync(filePath) {
    try {
      const raw = fsSync.readFileSync(filePath, 'utf8')
      return sanitizeConfig(JSON.parse(raw))
    } catch {
      // 首次启动无配置文件或文件损坏时回退默认配置
      return defaultConfig()
    }
  }

  async function persistConfig(nextConfig) {
    await fs.mkdir(userDataDir, { recursive: true })
    const payload = `${JSON.stringify(nextConfig, null, 2)}\n`
    await fs.writeFile(configPath, payload, { encoding: 'utf8', mode: 0o600 })
  }

  function activeSecrets() {
    return config.githubToken ? [config.githubToken] : []
  }

  function snapshot() {
    return {
      ...state,
      config: { ...state.config },
    }
  }

  function broadcast() {
    const payload = snapshot()
    const windows = typeof getWindows === 'function' ? getWindows() : []
    for (const win of windows || []) {
      try {
        if (!win || !win.webContents) continue
        if (typeof win.isDestroyed === 'function' && win.isDestroyed()) continue
        if (typeof win.webContents.isDestroyed === 'function' && win.webContents.isDestroyed()) continue
        win.webContents.send(UPDATER_IPC_CHANNELS.state, payload)
      } catch {
        // 窗口在广播间隙销毁时静默跳过，避免影响主流程
      }
    }
    return payload
  }

  function setState(patch) {
    const feed = resolveFeed(config, serverFeedUrl)
    state = {
      ...state,
      ...patch,
      sourceKind: feed.kind,
      sourceLabel: feed.sourceLabel,
      sourceUrl: feed.sourceUrl,
      serverFeedUrl,
      config: publicConfigView(config),
    }
    return broadcast()
  }

  function enterMacManualDownload(info = lastUpdateInfo) {
    const feed = resolveFeed(config, serverFeedUrl)
    const downloadUrl = resolveManualDownloadUrl(feed, info, platform) || state.downloadUrl
    const version = (info && typeof info.version === 'string' && info.version) || state.version
    return setState({
      status: 'manual-download',
      version: version || null,
      downloadUrl: downloadUrl || null,
      incrementalSupported: false,
      percent: null,
      transferred: null,
      total: null,
      bytesPerSecond: null,
      reason:
        '当前 macOS 版本未进行 Apple 公证签名，系统不支持原地自动替换，请前往下载新版安装包并手动覆盖安装。',
      message: null,
    })
  }

  function ensureAutoUpdater() {
    if (activeAutoUpdater) return activeAutoUpdater
    const instance = injectedAutoUpdater || loadUpdaterModule().autoUpdater
    if (!instance) {
      throw new Error('electron-updater 实例初始化失败')
    }
    // 开启块级增量差分下载；由用户在界面确认后再下载；下载后退出默认安装且重启回画布
    instance.disableDifferentialDownload = false
    instance.autoDownload = false
    instance.autoInstallOnAppQuit = true
    instance.autoRunAppAfterInstall = true
    instance.allowPrerelease = false
    instance.logger = createSanitizedLogger(activeSecrets, loggerSink)

    if (!autoUpdaterBound && typeof instance.on === 'function') {
      autoUpdaterBound = true

      instance.on('checking-for-update', () => {
        if (quietCheckActive) return
        setState({
          status: 'checking',
          message: null,
          reason: null,
        })
      })

      instance.on('update-available', (info) => {
        lastUpdateInfo = info || null
        const feed = resolveFeed(config, serverFeedUrl)
        const version = info && typeof info.version === 'string' ? info.version : null
        const releaseDate = info && typeof info.releaseDate === 'string' ? info.releaseDate : null
        const releaseNotes = normalizeReleaseNotes(info && info.releaseNotes)
        const downloadUrl = resolveManualDownloadUrl(feed, info, platform)
        const checkedAt = new Date().toISOString()

        // Windows 便携版不支持 NSIS 增量替换，直接引导手动下载新版
        if (!baseIncremental) {
          setState({
            status: 'manual-download',
            version,
            releaseDate,
            releaseNotes,
            downloadUrl,
            incrementalSupported: false,
            checkedAt,
            reason: '当前为便携免安装版本，不支持原地增量更新，请下载新版覆盖使用。',
            message: null,
          })
          return
        }

        setState({
          status: 'available',
          version,
          releaseDate,
          releaseNotes,
          downloadUrl,
          incrementalSupported: true,
          percent: null,
          transferred: null,
          total: null,
          bytesPerSecond: null,
          checkedAt,
          reason: null,
          message: null,
        })
      })

      instance.on('update-not-available', () => {
        lastUpdateInfo = null
        const checkedAt = new Date().toISOString()
        if (quietCheckActive) {
          state = { ...state, checkedAt }
          return
        }
        setState({
          status: 'not-available',
          version: null,
          releaseDate: null,
          releaseNotes: null,
          downloadUrl: null,
          percent: null,
          transferred: null,
          total: null,
          bytesPerSecond: null,
          checkedAt,
          reason: null,
          message: null,
        })
      })

      instance.on('download-progress', (progress) => {
        const percent = progress && Number.isFinite(progress.percent)
          ? Math.max(0, Math.min(100, Number(progress.percent)))
          : 0
        const transferred = progress && Number.isFinite(progress.transferred) ? Number(progress.transferred) : 0
        const total = progress && Number.isFinite(progress.total) ? Number(progress.total) : 0
        const bytesPerSecond = progress && Number.isFinite(progress.bytesPerSecond) ? Number(progress.bytesPerSecond) : 0
        setState({
          status: 'downloading',
          percent,
          transferred,
          total,
          bytesPerSecond,
          message: null,
          reason: null,
        })
      })

      instance.on('update-downloaded', (info) => {
        if (info && typeof info === 'object') {
          lastUpdateInfo = { ...(lastUpdateInfo || {}), ...info }
        }
        const version = (info && typeof info.version === 'string' && info.version) || state.version
        setState({
          status: 'downloaded',
          version,
          percent: 100,
          bytesPerSecond: null,
          message: null,
          reason: null,
        })
      })

      instance.on('error', (err) => {
        if (isMacCodeSignError(err, platform)) {
          enterMacManualDownload(lastUpdateInfo)
          return
        }
        if (quietCheckActive) {
          return
        }
        setState({
          status: 'error',
          message: formatErrorMessage(err, activeSecrets()),
          bytesPerSecond: null,
        })
      })
    }

    activeAutoUpdater = instance
    return instance
  }

  function applyFeedToUpdater(updater) {
    const feed = resolveFeed(config, serverFeedUrl)
    if (!feed.ok) {
      throw new Error(feed.error)
    }
    updater.disableDifferentialDownload = false
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = true
    updater.setFeedURL(feed.feedOptions)
    return feed
  }

  async function check({ quiet = false } = {}) {
    if (disposed) return snapshot()
    if (checkInFlight) return checkInFlight
    if (state.status === 'downloading') return snapshot()

    if (!isPackaged) {
      if (quiet) return snapshot()
      return setState({
        status: 'error',
        message: '当前为开发调试模式（未打包），仅正式打包的桌面端可执行增量更新检查。',
      })
    }

    const feed = resolveFeed(config, serverFeedUrl)
    if (!feed.ok) {
      if (quiet) return snapshot()
      return setState({
        status: 'error',
        message: feed.error,
      })
    }

    quietCheckActive = Boolean(quiet)
    if (!quiet) {
      setState({
        status: 'checking',
        message: null,
        reason: null,
      })
    }

    const run = (async () => {
      try {
        const updater = ensureAutoUpdater()
        applyFeedToUpdater(updater)
        const result = await updater.checkForUpdates()
        // 部分环境中 checkForUpdates 返回 null 且未触发事件时，避免状态永久卡在 checking
        if (result == null && state.status === 'checking' && !quietCheckActive) {
          setState({
            status: 'not-available',
            checkedAt: new Date().toISOString(),
            message: null,
          })
        }
      } catch (err) {
        if (isMacCodeSignError(err, platform)) {
          enterMacManualDownload(lastUpdateInfo)
        } else if (!quietCheckActive) {
          setState({
            status: 'error',
            message: formatErrorMessage(err, activeSecrets()),
          })
        }
      } finally {
        quietCheckActive = false
        checkInFlight = null
      }
      return snapshot()
    })()

    checkInFlight = run
    return run
  }

  async function download() {
    if (disposed) return snapshot()
    if (downloadInFlight) return downloadInFlight
    if (state.status === 'downloaded' || state.status === 'manual-download') {
      return snapshot()
    }
    if (state.status !== 'available' && !lastUpdateInfo) {
      return setState({
        status: 'error',
        message: '请先检查更新，确认有可用新版本后再开始下载。',
      })
    }

    setState({
      status: 'downloading',
      percent: 0,
      transferred: 0,
      total: 0,
      bytesPerSecond: 0,
      message: null,
      reason: null,
    })

    const run = (async () => {
      try {
        const updater = ensureAutoUpdater()
        await updater.downloadUpdate()
      } catch (err) {
        if (isMacCodeSignError(err, platform)) {
          enterMacManualDownload(lastUpdateInfo)
        } else {
          setState({
            status: 'error',
            message: formatErrorMessage(err, activeSecrets()),
            bytesPerSecond: null,
          })
        }
      } finally {
        downloadInFlight = null
      }
      return snapshot()
    })()

    downloadInFlight = run
    return run
  }

  function install() {
    if (state.status !== 'downloaded') {
      return { ok: false, reason: 'not-downloaded', state: snapshot() }
    }
    try {
      const updater = ensureAutoUpdater()
      // isSilent=false（保留常规进度与错误感知），isForceRunAfter=true（更新完成后立刻重启回画布）
      updater.quitAndInstall(false, true)
      return { ok: true, state: snapshot() }
    } catch (err) {
      if (isMacCodeSignError(err, platform)) {
        return { ok: false, reason: 'manual-download', state: enterMacManualDownload(lastUpdateInfo) }
      }
      return {
        ok: false,
        reason: 'error',
        state: setState({
          status: 'error',
          message: formatErrorMessage(err, activeSecrets()),
        }),
      }
    }
  }

  async function setConfig(patch = {}) {
    if (!patch || typeof patch !== 'object') {
      throw new Error('更新配置参数无效')
    }
    const next = { ...config }

    if (patch.mode !== undefined) {
      if (!VALID_MODES.has(patch.mode)) {
        throw new Error('更新源模式仅支持 auto / enterprise / github')
      }
      next.mode = patch.mode
    }

    if (patch.enterpriseUrl !== undefined) {
      const checkUrl = validateFeedUrl(patch.enterpriseUrl, { allowEmpty: true })
      if (!checkUrl.ok) throw new Error(checkUrl.error)
      next.enterpriseUrl = checkUrl.url
    }

    if (next.mode === 'enterprise' && !next.enterpriseUrl) {
      throw new Error('选择企业自定义服务器时，请填写有效的更新地址')
    }

    if (patch.githubOwner !== undefined) {
      const ownerCheck = validateGithubSlug(patch.githubOwner, DEFAULT_GITHUB_OWNER, 'GitHub 组织/用户名')
      if (!ownerCheck.ok) throw new Error(ownerCheck.error)
      next.githubOwner = ownerCheck.value
    }

    if (patch.githubRepo !== undefined) {
      const repoCheck = validateGithubSlug(patch.githubRepo, DEFAULT_GITHUB_REPO, 'GitHub 仓库名')
      if (!repoCheck.ok) throw new Error(repoCheck.error)
      next.githubRepo = repoCheck.value
    }

    if (patch.clearGithubToken === true) {
      next.githubToken = ''
    } else if (typeof patch.githubToken === 'string') {
      next.githubToken = patch.githubToken.trim()
    }

    config = next
    await persistConfig(config)

    // 切换更新源后清理上一次源的错误/过时状态（正在下载或已下载时保持进度不打断）
    const resetPatch = state.status === 'downloading' || state.status === 'downloaded'
      ? {}
      : {
          status: 'idle',
          version: null,
          releaseDate: null,
          releaseNotes: null,
          downloadUrl: null,
          reason: null,
          message: null,
          incrementalSupported: baseIncremental,
        }
    return setState(resetPatch)
  }

  function syncServerFeed(rawUrl) {
    const checkUrl = validateFeedUrl(rawUrl, { allowEmpty: true })
    if (!checkUrl.ok) {
      return { ok: false, error: checkUrl.error, state: snapshot() }
    }
    const changed = serverFeedUrl !== checkUrl.url
    serverFeedUrl = checkUrl.url
    if (changed) {
      return { ok: true, state: setState({}) }
    }
    return { ok: true, state: snapshot() }
  }

  async function openManualDownload(requestedUrl) {
    const candidate = typeof requestedUrl === 'string' && requestedUrl.trim()
      ? requestedUrl.trim()
      : state.downloadUrl
    const checkUrl = validateFeedUrl(candidate, { allowEmpty: false, stripTrailingSlash: false })
    if (!checkUrl.ok) {
      throw new Error(checkUrl.error || '手动下载地址无效或不受信任')
    }
    await openExternal(checkUrl.url)
    return { ok: true, url: checkUrl.url }
  }

  function scheduleStartupCheck() {
    if (!isPackaged || disposed || startupTimer) return false
    startupTimer = setTimer(() => {
      startupTimer = null
      if (!disposed) {
        void check({ quiet: true })
      }
    }, startupCheckDelayMs)
    if (startupTimer && typeof startupTimer.unref === 'function') {
      startupTimer.unref()
    }
    return true
  }

  function dispose() {
    disposed = true
    if (startupTimer) {
      clearTimer(startupTimer)
      startupTimer = null
    }
  }

  function assertTrusted(event) {
    if (!isTrustedMainFrame(event && event.senderFrame, framePolicy)) {
      throw new Error('未授权的更新器调用来源')
    }
  }

  function registerIpc(ipcMain) {
    ipcMain.handle(UPDATER_IPC_CHANNELS.getState, (event) => {
      assertTrusted(event)
      return snapshot()
    })
    ipcMain.handle(UPDATER_IPC_CHANNELS.check, (event) => {
      assertTrusted(event)
      return check({ quiet: false })
    })
    ipcMain.handle(UPDATER_IPC_CHANNELS.download, (event) => {
      assertTrusted(event)
      return download()
    })
    ipcMain.handle(UPDATER_IPC_CHANNELS.install, (event) => {
      assertTrusted(event)
      return install()
    })
    ipcMain.handle(UPDATER_IPC_CHANNELS.setConfig, (event, patch) => {
      assertTrusted(event)
      return setConfig(patch)
    })
    ipcMain.handle(UPDATER_IPC_CHANNELS.syncServerFeed, (event, url) => {
      assertTrusted(event)
      return syncServerFeed(url)
    })
    ipcMain.handle(UPDATER_IPC_CHANNELS.openManualDownload, (event, url) => {
      assertTrusted(event)
      return openManualDownload(url)
    })
  }

  return {
    getState: snapshot,
    check,
    download,
    install,
    setConfig,
    syncServerFeed,
    openManualDownload,
    scheduleStartupCheck,
    registerIpc,
    dispose,
  }
}

if (require.main === module && process.argv.includes('--bundle')) {
  const { outFile, bytes } = bundleElectronUpdater()
  process.stdout.write(`Bundled electron-updater -> ${outFile} (${(bytes / 1024).toFixed(1)} KB)\n`)
}

module.exports = {
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REPO,
  DEFAULT_STARTUP_DELAY_MS,
  CONFIG_FILENAME,
  UPDATER_IPC_CHANNELS,
  validateFeedUrl,
  validateGithubSlug,
  sanitizeConfig,
  redactSecrets,
  isMacCodeSignError,
  normalizeReleaseNotes,
  resolveFeed,
  resolveManualDownloadUrl,
  isIncrementalSupported,
  loadElectronUpdater,
  bundleElectronUpdater,
  createUpdaterService,
}
