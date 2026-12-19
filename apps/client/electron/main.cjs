// Electron 主进程（薄装配层）。
//
// 具体行为都在可单测的模块里：
//   protocol.cjs         app:// 的判定（URL/路径/Range/MIME/缓存）
//   app-protocol.cjs     协议的 IO 实现（流式读、HEAD、206/416）
//   navigation.cjs       导航/外链策略（生产只认 app://huabu；开发另给显式 origin）
//   export-grants.cjs    按 studio 代次绑定的一次性导出授权
//   desktop-runtime.cjs  会话代次、临时文件回收、下载桥、IPC 来源校验、关闭确认
//   updater.cjs          块级增量自动更新（GitHub Releases + 企业私有源 + 未签名 macOS 降级）
//
// 安全基线保持不变：contextIsolation: true / nodeIntegration: false / sandbox: true，
// 不设置 webSecurity: false，也不放宽任何远程内容策略。
const { app, BrowserWindow, dialog, protocol, session, ipcMain, shell } = require('electron')
const path = require('node:path')

const { APP_SCHEME } = require('./protocol.cjs')
const { createAppProtocolHandler } = require('./app-protocol.cjs')
const { createDesktopRuntime, DEFAULT_DEV_ORIGINS } = require('./desktop-runtime.cjs')
const { createUpdaterService } = require('./updater.cjs')

const isDev = process.env.NODE_ENV === 'development'
const DIST_DIR = path.resolve(__dirname, '..', 'dist')
const ENTRY_URL = `${APP_SCHEME}://huabu/index.html`
const EXPORT_DIR = path.join(app.getPath('temp'), 'huabu-studio-exports')
/** 单个导出文件的字节上限（与客户端 MAX_STUDIO_FILE_BYTES 一致） */
const MAX_EXPORT_BYTES = 512 * 1024 * 1024

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

const runtime = createDesktopRuntime({
  exportDir: EXPORT_DIR,
  maxExportBytes: MAX_EXPORT_BYTES,
  isDev,
  devOrigins: DEFAULT_DEV_ORIGINS,
  openExternal: (url) => shell.openExternal(url),
})

const updater = createUpdaterService({
  userDataDir: app.getPath('userData'),
  currentVersion: app.getVersion(),
  isPackaged: app.isPackaged,
  platform: process.platform,
  isDev,
  devOrigins: DEFAULT_DEV_ORIGINS,
  openExternal: (url) => shell.openExternal(url),
  getWindows: () => BrowserWindow.getAllWindows(),
})

const ASK_CLOSE_ANYWAY = {
  type: 'warning',
  title: '还有未保存的修改',
  message: '关闭窗口会丢失未保存的修改。',
  detail: '选「继续编辑」回到画布并可继续保存；选「仍然关闭」会放弃未保存的修改。',
  buttons: ['继续编辑', '仍然关闭'],
  defaultId: 0,
  cancelId: 0,
  noLink: true,
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#121212',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--huabu-app-version=${app.getVersion()}`],
    },
  })

  win.once('ready-to-show', () => win.show())

  // 关闭确认：Electron 33 的 will-prevent-unload 里，preventDefault() 表示
  // 「忽略 beforeunload 的取消、允许关闭」，所以只有用户选「仍然关闭」才调用它；
  // 选「继续编辑」时什么都不做，窗口保持打开，未保存内容不丢。
  runtime.attachWillPreventUnload(win.webContents, () => {
    const choice = dialog.showMessageBoxSync(win, ASK_CLOSE_ANYWAY)
    return choice === 1
  })

  // 启动失败要让用户看见原因，而不是停在空白窗口
  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return
    const choice = dialog.showMessageBoxSync(win, {
      type: 'error',
      title: '画布启动失败',
      message: `界面资源加载失败（${errorCode}）`,
      detail: `${errorDescription}\n${validatedURL || ENTRY_URL}`,
      buttons: ['重试', '退出'],
      defaultId: 0,
      cancelId: 1,
    })
    if (choice === 0) win.webContents.reload()
    else app.quit()
  })

  win.webContents.on('render-process-gone', (_event, details) => {
    dialog.showErrorBox('画布渲染进程退出', `原因：${details.reason}。请重新打开应用；若反复出现请记录该原因。`)
  })

  if (isDev) {
    win.loadURL('http://localhost:5173')
  } else {
    // dist 用 vite 的 base:'./' 构建，app://huabu/index.html 下的相对路径照常解析；
    // 工作室 iframe（studios/*/studio.html）与页面同源，桥接可以用严格的 origin 校验。
    win.loadURL(ENTRY_URL)
  }
}

app.on('web-contents-created', (_event, contents) => runtime.hardenWebContents(contents))

let cleanupStarted = false
app.on('will-quit', (event) => {
  if (cleanupStarted) return
  cleanupStarted = true
  event.preventDefault()
  updater.dispose()
  runtime
    .cleanupAll()
    .catch(() => {
      // 清理临时导出失败不阻断应用退出
    })
    // 使用 app.quit() 而非 app.exit(0)，确保 electron-updater 的 quit 钩子（退出自动安装）正常触发
    .finally(() => app.quit())
})

app.whenReady().then(async () => {
  protocol.handle(APP_SCHEME, createAppProtocolHandler({ rootDir: DIST_DIR }))
  // 导出目录在 ready 时就建好：will-download 必须是同步回调，不能在那里 await mkdir
  await runtime.prepareExportDir()
  runtime.registerIpc(ipcMain)
  updater.registerIpc(ipcMain)
  runtime.attachDownloadBridge(session.defaultSession)
  createWindow()
  updater.scheduleStartupCheck()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
