// 预加载：只暴露白名单桥，全部走 ipcRenderer，不把 Node 能力带进渲染进程。
//
// huabu         现有平台信息（保持兼容）
// huabuStudio   内置工作台的「降级导出回存」通道：
//               - setSession({ active, kind }) 告诉主进程当前是否开着工作台；
//               - onExport(cb) 收到主进程落盘后的导出文件描述；
//               - readExport(path) 只对主进程刚告知过的路径有效（主进程侧白名单）。
// huabuDesktop  桌面端增量自动更新与版本信息通道（仅桌面客户端注入，浏览器无此对象）。
const { contextBridge, ipcRenderer } = require('electron')

function readAppVersion() {
  const prefix = '--huabu-app-version='
  const match = Array.isArray(process.argv)
    ? process.argv.find((arg) => typeof arg === 'string' && arg.startsWith(prefix))
    : null
  return match ? match.slice(prefix.length) : ''
}

contextBridge.exposeInMainWorld('huabu', {
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  },
})

contextBridge.exposeInMainWorld('huabuStudio', {
  platform: process.platform,
  /** 开启/关闭工作台会话。关闭必须显式调用，否则主进程会继续拦截媒体下载。 */
  setSession: (payload) => ipcRenderer.send('studio:session', payload),
  /** 订阅导出完成事件；返回取消订阅函数 */
  onExport: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('studio:export', handler)
    return () => ipcRenderer.removeListener('studio:export', handler)
  },
  onExportFailed: (callback) => {
    const handler = (_event, payload) => callback(payload)
    ipcRenderer.on('studio:export-failed', handler)
    return () => ipcRenderer.removeListener('studio:export-failed', handler)
  },
  /** 读回导出字节；主进程只接受它刚发过的那条路径 */
  readExport: (filePath) => ipcRenderer.invoke('studio:read-export', filePath),
})

contextBridge.exposeInMainWorld('huabuDesktop', {
  version: readAppVersion(),
  platform: process.platform,
  updater: {
    getState: () => ipcRenderer.invoke('huabu:updater:get-state'),
    check: () => ipcRenderer.invoke('huabu:updater:check'),
    download: () => ipcRenderer.invoke('huabu:updater:download'),
    install: () => ipcRenderer.invoke('huabu:updater:install'),
    setConfig: (patch) => ipcRenderer.invoke('huabu:updater:set-config', patch),
    syncServerFeed: (url) => ipcRenderer.invoke('huabu:updater:sync-server-feed', url),
    openManualDownload: (url) => ipcRenderer.invoke('huabu:updater:open-manual-download', url),
    onStateChange: (callback) => {
      if (typeof callback !== 'function') return () => {}
      const handler = (_event, payload) => callback(payload)
      ipcRenderer.on('huabu:updater:state', handler)
      return () => ipcRenderer.removeListener('huabu:updater:state', handler)
    },
  },
})
