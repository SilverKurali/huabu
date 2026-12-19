'use strict'
// 桌面运行时装配：把「会话代次、导出授权、临时文件回收、导航收口、关闭确认」
// 做成可注入依赖的模块，main.cjs 只负责把 Electron 真对象接进来。
//
// 这样主框架拒绝、代次失效、下载中途会话切换、开发 origin、关闭对话框这些行为
// 都能用普通 Node 单测覆盖（mock ipcMain / webContents / dialog），不必起 GUI。
const fsp = require('node:fs/promises')
const nodePath = require('node:path')
const crypto = require('node:crypto')

const { isTrustedAppFrameUrl, originOf, classifyNavigation, classifyNewWindow } = require('./navigation.cjs')
const { createExportGrants } = require('./export-grants.cjs')

const STUDIO_EXPORT_EXT = /\.(png|jpe?g|webp|avif|gif|mp4|mov|webm|mkv|wav|mp3|zip)$/i
/** 只有开发模式才放行，且必须精确匹配（不带通配） */
const DEFAULT_DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173']

/** 可信来源 = 本应用主框架（不是 studio iframe，也不是外部页面）。 */
function isTrustedMainFrame(frame, { isDev = false, devOrigins = DEFAULT_DEV_ORIGINS } = {}) {
  if (!frame || frame.parent !== null) return false
  if (isTrustedAppFrameUrl(frame.url)) return true
  // electron:dev 时渲染层跑在 vite origin 上：只有精确白名单 origin 的主框架可信；
  // studio iframe 已被上层 parent !== null 挡掉，生产传 isDev=false 时不放行任何 http。
  const origin = originOf(frame.url)
  return Boolean(isDev && origin && Array.isArray(devOrigins) && devOrigins.includes(origin))
}

function safeExportName(filename) {
  return String(filename || '')
    .replace(/[^\w.\-\u4e00-\u9fa5]+/g, '_')
    .slice(-120)
}

function isInsideDir(dir, candidate) {
  const resolvedDir = nodePath.resolve(dir)
  const resolvedCandidate = nodePath.resolve(candidate)
  const rel = nodePath.relative(resolvedDir, resolvedCandidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${nodePath.sep}`) && !nodePath.isAbsolute(rel))
}

function createDesktopRuntime({
  exportDir,
  maxExportBytes = 512 * 1024 * 1024,
  isDev = false,
  devOrigins = DEFAULT_DEV_ORIGINS,
  fs = fsp,
  uuid = () => crypto.randomUUID(),
  grants = createExportGrants(),
  openExternal = () => {},
  askCloseAnyway = () => false,
} = {}) {
  if (!exportDir) throw new Error('createDesktopRuntime 需要 exportDir')
  /** webContents.id -> { kind, token }：token 是「这一次工作台会话」的代次 */
  const sessions = new Map()

  async function removeFiles(files) {
    for (const file of files || []) {
      await fs.rm(file, { force: true }).catch(() => {})
    }
  }

  const framePolicy = { isDev, devOrigins }

  /** 应用启动/会话开始时预建导出目录，避免下载回调里做异步工作。 */
  async function prepareExportDir() {
    await fs.mkdir(exportDir, { recursive: true }).catch(() => {})
  }

  async function onStudioSession(event, payload) {
    // 只认可信主框架：iframe（studio 自己）或外部页面不能改会话状态
    if (!isTrustedMainFrame(event.senderFrame, framePolicy)) return { ignored: true }
    const id = event.sender.id
    if (payload && payload.active === true) {
      const token = uuid()
      const { previousFiles } = grants.beginSession({ webContentsId: id, token })
      sessions.set(id, { kind: String(payload.kind || 'studio'), token })
      await removeFiles(previousFiles)
      void prepareExportDir()
      return { active: true, token }
    }
    sessions.delete(id)
    const { files } = grants.endSession({ webContentsId: id })
    await removeFiles(files)
    return { active: false }
  }

  async function onReadExport(event, filePath) {
    if (!isTrustedMainFrame(event.senderFrame, framePolicy)) throw new Error('未授权的调用来源')
    const id = event.sender.id
    const current = sessions.get(id)
    const verdict = grants.consume({
      webContentsId: id,
      token: current ? current.token : '',
      filePath: typeof filePath === 'string' ? filePath : '',
    })
    if (!verdict.ok) {
      if (verdict.reason === 'generation-mismatch') throw new Error('导出文件不属于当前工作台会话')
      throw new Error('未授权的导出文件路径')
    }

    const realDir = await fs.realpath(exportDir).catch(() => nodePath.resolve(exportDir))
    const realFile = await fs.realpath(filePath).catch(() => null)
    if (!realFile || !isInsideDir(realDir, realFile)) throw new Error('导出文件路径越界')
    const stat = await fs.stat(realFile)
    if (!stat.isFile()) throw new Error('不是普通文件')
    if (stat.size > maxExportBytes) throw new Error(`导出文件超过 ${Math.floor(maxExportBytes / (1024 * 1024))}MB 上限`)
    const data = await fs.readFile(realFile)
    // 读回即删：临时文件只服务一次回存，不在磁盘上长期堆积
    await fs.rm(realFile, { force: true }).catch(() => {})
    grants.releaseFile({ webContentsId: id, filePath: realFile })
    grants.releaseFile({ webContentsId: id, filePath })
    return data
  }

  function attachDownloadBridge(session) {
    // 必须是同步监听器：Electron 只在 will-download 回调内接受 setSavePath，
    // 一旦 await（哪怕只是 mkdir）就会退出该同步上下文，退化成原生另存对话框，
    // 或者漏掉「下载瞬间就 done」的事件。目录在 app ready / 会话开始时预建，
    // 且 Electron 自身会为 setSavePath 递归创建父目录。
    session.on('will-download', (event, item, webContents) => {
      try {
        if (!webContents) return
        const studioSession = sessions.get(webContents.id)
        if (!studioSession) return
        const filename = item.getFilename()
        if (!STUDIO_EXPORT_EXT.test(filename)) return

        // 随机 UUID 命名：同一毫秒多个导出也不会互相覆盖
        const target = nodePath.join(exportDir, `${uuid()}-${safeExportName(filename)}`)
        grants.track({ webContentsId: webContents.id, token: studioSession.token, filePath: target })
        item.setSavePath(target)
        item.once('done', (_e, state) => {
          void finishDownload({
            item,
            webContents,
            state,
            target,
            token: studioSession.token,
            filename,
          })
        })
      } catch {
        // 同步回调里抛出会打断下载；失败信息由 done/后续路径兜底
      }
    })
  }

  async function finishDownload({ item, webContents, state, target, token, filename }) {
    const currentSession = sessions.get(webContents.id)
    const sameGeneration = Boolean(currentSession) && currentSession.token === token && !webContents.isDestroyed()

    if (state !== 'completed') {
      await fs.rm(target, { force: true }).catch(() => {})
      grants.releaseFile({ webContentsId: webContents.id, filePath: target })
      if (sameGeneration) webContents.send('studio:export-failed', { message: `下载未完成：${state}` })
      return { granted: false, reason: 'cancelled' }
    }
    if (item.getReceivedBytes() > maxExportBytes) {
      await fs.rm(target, { force: true }).catch(() => {})
      grants.releaseFile({ webContentsId: webContents.id, filePath: target })
      if (sameGeneration) webContents.send('studio:export-failed', { message: '导出文件超过上限' })
      return { granted: false, reason: 'too-large' }
    }
    if (!sameGeneration) {
      // 会话已结束/换代，或窗口已销毁：旧导出不能授予新会话
      await fs.rm(target, { force: true }).catch(() => {})
      grants.releaseFile({ webContentsId: webContents.id, filePath: target })
      return { granted: false, reason: 'stale-generation' }
    }

    const result = grants.grant({ webContentsId: webContents.id, token, filePath: target })
    if (!result.ok) {
      await fs.rm(target, { force: true }).catch(() => {})
      grants.releaseFile({ webContentsId: webContents.id, filePath: target })
      return { granted: false, reason: result.reason }
    }
    if (result.evicted) await fs.rm(result.evicted, { force: true }).catch(() => {})
    if (!webContents.isDestroyed()) {
      webContents.send('studio:export', { path: target, filename, bytes: item.getReceivedBytes() })
    }
    return { granted: true }
  }

  function registerIpc(ipcMain) {
    ipcMain.on('studio:session', (event, payload) => {
      void onStudioSession(event, payload)
    })
    ipcMain.handle('studio:read-export', (event, filePath) => onReadExport(event, filePath))
  }

  function hardenWebContents(contents) {
    const navOptions = { devOrigins: isDev ? devOrigins : [] }

    contents.setWindowOpenHandler(({ url }) => {
      if (classifyNewWindow(url) === 'external') openExternal(url)
      return { action: 'deny' }
    })

    contents.on('will-navigate', (event, url) => {
      if (classifyNavigation(url, navOptions) === 'allow') return
      event.preventDefault()
      if (classifyNewWindow(url) === 'external') openExternal(url)
    })

    contents.on('will-frame-navigate', (event) => {
      if (classifyNavigation(event.url, navOptions) === 'allow') return
      event.preventDefault()
    })

    contents.on('will-attach-webview', (event) => event.preventDefault())

    contents.on('destroyed', () => {
      void destroyWebContents(contents.id)
    })
  }

  async function destroyWebContents(id) {
    sessions.delete(id)
    const { files } = grants.clearWebContents(id)
    await removeFiles(files)
  }

  function attachWillPreventUnload(webContents, ask = askCloseAnyway) {
    // Electron 文档语义：在 will-prevent-unload 里 preventDefault() = 忽略 beforeunload 的取消、允许关闭。
    // 所以「仍然关闭」才调用 preventDefault；「继续编辑」什么都不做，窗口保持打开。
    webContents.on('will-prevent-unload', (event) => {
      if (ask() === true) event.preventDefault()
    })
  }

  async function cleanupAll() {
    const files = grants.allFiles()
    await removeFiles(files)
    return files.length
  }

  return {
    sessions,
    grants,
    prepareExportDir,
    onStudioSession,
    onReadExport,
    finishDownload,
    registerIpc,
    attachDownloadBridge,
    hardenWebContents,
    destroyWebContents,
    attachWillPreventUnload,
    cleanupAll,
  }
}

module.exports = {
  DEFAULT_DEV_ORIGINS,
  STUDIO_EXPORT_EXT,
  isTrustedMainFrame,
  isInsideDir,
  safeExportName,
  createDesktopRuntime,
}
