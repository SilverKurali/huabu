'use strict'
// 桌面运行时接线测试：mock ipcMain / webContents / download item / dialog 回调。
// 覆盖：可信主框架校验、studio 代次切换、下载完成时会话已变、临时文件回收、
// 开发 iframe origin、外链策略、关闭确认对话框的默认（不丢工作）。
const test = require('node:test')
const assert = require('node:assert/strict')
const fsp = require('node:fs/promises')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createDesktopRuntime, isInsideDir, safeExportName } = require('./desktop-runtime.cjs')

let exportDir
let seq = 0
function nextUuid() {
  seq += 1
  return `uuid-${seq}`
}

function makeRuntime(overrides = {}) {
  const opened = []
  const runtime = createDesktopRuntime({
    exportDir,
    uuid: nextUuid,
    openExternal: (url) => opened.push(url),
    fs: fsp,
    ...overrides,
  })
  return { runtime, opened }
}

function frame({ url = 'app://huabu/index.html', parent = null } = {}) {
  return { url, parent }
}

function event(id, senderFrame) {
  return { sender: { id }, senderFrame }
}

function makeContents(id) {
  const handlers = new Map()
  const sent = []
  return {
    id,
    handlers,
    sent,
    on: (name, cb) => handlers.set(name, cb),
    setWindowOpenHandler: (cb) => handlers.set('window-open', cb),
    send: (channel, payload) => sent.push({ channel, payload }),
    isDestroyed: () => false,
  }
}

function makeItem({ filename = 'export.png', bytes = 1024 } = {}) {
  const item = {
    filename,
    bytes,
    savedPath: null,
    doneCallbacks: [],
    getFilename: () => item.filename,
    setSavePath: (p) => {
      item.savedPath = p
    },
    getReceivedBytes: () => item.bytes,
    once: (name, cb) => {
      if (name === 'done') item.doneCallbacks.push(cb)
    },
  }
  return item
}

function makeDownloadSession() {
  const handlers = new Map()
  return {
    handlers,
    on: (name, cb) => handlers.set(name, cb),
    emit: (name, ...args) => handlers.get(name)(...args),
  }
}

test.before(async () => {
  exportDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'huabu-runtime-'))
})

test.after(async () => {
  await fsp.rm(exportDir, { recursive: true, force: true })
})

test.beforeEach(async () => {
  await fsp.rm(exportDir, { recursive: true, force: true })
  await fsp.mkdir(exportDir, { recursive: true })
})

test('IPC 接线：studio:session / studio:read-export 都注册到 ipcMain', async () => {
  const { runtime } = makeRuntime()
  const registered = { on: new Map(), handle: new Map() }
  runtime.registerIpc({
    on: (ch, cb) => registered.on.set(ch, cb),
    handle: (ch, cb) => registered.handle.set(ch, cb),
  })
  assert.ok(registered.on.has('studio:session'))
  assert.ok(registered.handle.has('studio:read-export'))
})

test('不可信来源不能激活工作台会话（iframe / 外部页面）', async () => {
  const { runtime } = makeRuntime()
  const contents = makeContents(1)

  // iframe：有 parent
  await runtime.onStudioSession(event(1, frame({ parent: {} })), { active: true, kind: 'photo' })
  assert.equal(runtime.sessions.size, 0)
  assert.equal(runtime.grants.currentToken(1), null)

  // 外部页面：https 来源
  await runtime.onStudioSession(event(1, frame({ url: 'https://evil.example/index.html' })), { active: true })
  assert.equal(runtime.sessions.size, 0)
  assert.equal(contents.sent.length, 0)
})

test('可信主框架激活后拿到代次 token，关闭后作废并回收文件', async () => {
  const { runtime } = makeRuntime()
  const first = await runtime.onStudioSession(event(1, frame()), { active: true, kind: 'film' })
  assert.equal(first.active, true)
  assert.equal(runtime.grants.currentToken(1), first.token)

  const file = path.join(exportDir, 'pending.png')
  await fsp.writeFile(file, 'x')
  runtime.grants.track({ webContentsId: 1, token: first.token, filePath: file })

  await runtime.onStudioSession(event(1, frame()), { active: false })
  assert.equal(runtime.grants.currentToken(1), null)
  assert.equal(fs.existsSync(file), false, '关闭工作台应删掉本次未消费的临时文件')
})

test('读取导出：主框架 + 当前代次才允许，读回后文件即删', async () => {
  const { runtime } = makeRuntime()
  const { token } = await runtime.onStudioSession(event(1, frame()), { active: true })
  const file = path.join(exportDir, 'read-me.png')
  const payload = Buffer.from('PNGDATA')
  await fsp.writeFile(file, payload)
  runtime.grants.grant({ webContentsId: 1, token, filePath: file })

  const data = await runtime.onReadExport(event(1, frame()), file)
  assert.deepEqual(Buffer.from(data), payload)
  assert.equal(fs.existsSync(file), false)
  await assert.rejects(() => runtime.onReadExport(event(1, frame()), file), /未授权|不属于/)
})

test('读取导出：iframe（非主框架）被拒绝且不消耗授权', async () => {
  const { runtime } = makeRuntime()
  const { token } = await runtime.onStudioSession(event(1, frame()), { active: true })
  const file = path.join(exportDir, 'keep.png')
  await fsp.writeFile(file, 'x')
  runtime.grants.grant({ webContentsId: 1, token, filePath: file })

  await assert.rejects(() => runtime.onReadExport(event(1, frame({ parent: {} })), file), /未授权的调用来源/)
  assert.equal(runtime.grants.size(), 1, '授权不应被 iframe 提前吃掉')
  const data = await runtime.onReadExport(event(1, frame()), file)
  assert.equal(Buffer.from(data).toString(), 'x')
})

test('换一代工作台后，旧代次的导出读不回来', async () => {
  const { runtime } = makeRuntime()
  const first = await runtime.onStudioSession(event(1, frame()), { active: true })
  const file = path.join(exportDir, 'gen-a.png')
  await fsp.writeFile(file, 'a')
  runtime.grants.grant({ webContentsId: 1, token: first.token, filePath: file })

  const second = await runtime.onStudioSession(event(1, frame()), { active: true })
  assert.notEqual(second.token, first.token)
  assert.equal(fs.existsSync(file), false, '新一代开始时应清掉上一代遗留文件')
  // 上一代文件已在换代时删除，因此这里是「未授权」，两种拒绝都说明旧导出拿不到
  await assert.rejects(() => runtime.onReadExport(event(1, frame()), file), /未授权|不属于当前工作台会话/)
})

test('will-download 同步完成：emit 返回前已 setSavePath + 注册 done + track', async () => {
  const { runtime } = makeRuntime()
  const first = await runtime.onStudioSession(event(1, frame()), { active: true })
  const item = makeItem({ bytes: 128 })
  const contents = makeContents(1)
  const session = makeDownloadSession()
  runtime.attachDownloadBridge(session)

  // 关键：不 await、不起微任务，emit 返回的那一刻状态必须已经就位
  session.emit('will-download', {}, item, contents)

  assert.ok(item.savedPath, 'will-download 内必须同步 setSavePath，否则会弹原生另存')
  assert.equal(item.doneCallbacks.length, 1, 'done 必须在同步回调里注册，避免漏掉极快完成')
  assert.equal(contents.sent.length, 0)
  assert.ok(/uuid-\d+-export\.png$/.test(item.savedPath), item.savedPath)
  assert.equal(runtime.grants.fileCount(), 1, '临时文件应在同步阶段就登记，便于取消时回收')

  // 清理：模拟 done，避免残留登记
  await fsp.writeFile(item.savedPath, 'x')
  await runtime.finishDownload({
    item,
    webContents: contents,
    state: 'completed',
    target: item.savedPath,
    token: first.token,
    filename: item.filename,
  })
})

test('will-download 同步监听器不返回 Promise（防止 async 退化成异步注册）', async () => {
  const { runtime } = makeRuntime()
  await runtime.onStudioSession(event(1, frame()), { active: true })
  const item = makeItem()
  const contents = makeContents(1)
  const session = makeDownloadSession()
  runtime.attachDownloadBridge(session)

  const returned = session.emit('will-download', {}, item, contents)
  assert.equal(returned, undefined, '监听器必须同步返回，不能是 async 函数')
  assert.ok(item.savedPath && item.doneCallbacks.length === 1)
})

test('非 studio 会话 / 非媒体扩展名不接管下载', async () => {
  const { runtime } = makeRuntime()
  const session = makeDownloadSession()
  runtime.attachDownloadBridge(session)

  const idleItem = makeItem({ filename: 'x.png' })
  session.emit('will-download', {}, idleItem, makeContents(1))
  assert.equal(idleItem.savedPath, null, '没有 studio 会话时不得接管')

  await runtime.onStudioSession(event(1, frame()), { active: true })
  const txtItem = makeItem({ filename: 'notes.txt' })
  session.emit('will-download', {}, txtItem, makeContents(1))
  assert.equal(txtItem.savedPath, null, '非导出扩展名不得接管')
  assert.equal(runtime.grants.fileCount(), 0)
})

test('下载进行中会话已换代：完成后不给新会话授权，文件删除', async () => {
  const { runtime } = makeRuntime()
  const first = await runtime.onStudioSession(event(1, frame()), { active: true })
  const item = makeItem({ bytes: 2048 })
  const contents = makeContents(1)

  const session = makeDownloadSession()
  runtime.attachDownloadBridge(session)
  session.emit('will-download', {}, item, contents)

  assert.ok(item.savedPath, '下载应设置保存路径')
  assert.ok(/uuid-\d+-export\.png$/.test(item.savedPath), item.savedPath)
  assert.equal(runtime.grants.fileCount(), 1)

  await fsp.writeFile(item.savedPath, 'bytes')
  // 会话换代
  await runtime.onStudioSession(event(1, frame()), { active: true })

  const result = await runtime.finishDownload({
    item,
    webContents: contents,
    state: 'completed',
    target: item.savedPath,
    token: first.token,
    filename: item.filename,
  })
  assert.deepEqual(result, { granted: false, reason: 'stale-generation' })
  assert.equal(fs.existsSync(item.savedPath), false)
  assert.equal(contents.sent.length, 0, '不应给新会话发导出事件')
})

test('下载完成但窗口已销毁：不授权、删文件', async () => {
  const { runtime } = makeRuntime()
  const { token } = await runtime.onStudioSession(event(1, frame()), { active: true })
  const item = makeItem()
  const contents = makeContents(1)
  contents.isDestroyed = () => true
  const target = path.join(exportDir, 'destroyed.png')
  await fsp.writeFile(target, 'x')

  const result = await runtime.finishDownload({ item, webContents: contents, state: 'completed', target, token, filename: 'a.png' })
  assert.deepEqual(result, { granted: false, reason: 'stale-generation' })
  assert.equal(fs.existsSync(target), false)
})

test('下载取消 / 超限：删文件并回失败消息', async () => {
  const { runtime } = makeRuntime({ maxExportBytes: 10 })
  const { token } = await runtime.onStudioSession(event(1, frame()), { active: true })
  const contents = makeContents(1)

  const cancelled = path.join(exportDir, 'cancelled.png')
  await fsp.writeFile(cancelled, 'x')
  await runtime.finishDownload({ item: makeItem(), webContents: contents, state: 'cancelled', target: cancelled, token, filename: 'c.png' })
  assert.equal(fs.existsSync(cancelled), false)

  const tooBig = path.join(exportDir, 'big.png')
  await fsp.writeFile(tooBig, 'x')
  await runtime.finishDownload({ item: makeItem({ bytes: 999 }), webContents: contents, state: 'completed', target: tooBig, token, filename: 'b.png' })
  assert.equal(fs.existsSync(tooBig), false)

  assert.deepEqual(
    contents.sent.map((s) => s.channel),
    ['studio:export-failed', 'studio:export-failed'],
  )
})

test('下载成功：发事件、可读回、一次性', async () => {
  const { runtime } = makeRuntime()
  const { token } = await runtime.onStudioSession(event(1, frame()), { active: true })
  const contents = makeContents(1)
  const target = path.join(exportDir, 'ok.png')
  await fsp.writeFile(target, 'hello')

  const result = await runtime.finishDownload({ item: makeItem({ bytes: 5 }), webContents: contents, state: 'completed', target, token, filename: 'ok.png' })
  assert.deepEqual(result, { granted: true })
  assert.equal(contents.sent[0].channel, 'studio:export')
  const data = await runtime.onReadExport(event(1, frame()), target)
  assert.equal(Buffer.from(data).toString(), 'hello')
  assert.equal(fs.existsSync(target), false)
})

test('窗口销毁：清会话并回收该窗口全部临时文件', async () => {
  const { runtime } = makeRuntime()
  const { token } = await runtime.onStudioSession(event(1, frame()), { active: true })
  const file = path.join(exportDir, 'onclose.png')
  await fsp.writeFile(file, 'x')
  runtime.grants.track({ webContentsId: 1, token, filePath: file })

  await runtime.destroyWebContents(1)
  assert.equal(runtime.sessions.size, 0)
  assert.equal(fs.existsSync(file), false)
})

test('导航收口：生产只放行 app://，开发额外放行 vite origin，其余阻止', async () => {
  const production = makeRuntime({ isDev: false }).runtime
  const dev = makeRuntime({ isDev: true, devOrigins: ['http://localhost:5173'] }).runtime

  function drive(runtime, url) {
    const contents = makeContents(9)
    let prevented = false
    runtime.hardenWebContents(contents)
    contents.handlers.get('will-navigate')({ preventDefault: () => (prevented = true) }, url)
    return prevented
  }

  assert.equal(drive(production, 'app://huabu/index.html'), false)
  assert.equal(drive(production, 'http://localhost:5173/'), true)
  assert.equal(drive(dev, 'http://localhost:5173/studios/photocraft/studio.html'), false)
  assert.equal(drive(dev, 'http://192.168.1.10/'), true)

  // 子框架同样按同一策略
  const contents = makeContents(9)
  let framePrevented = false
  dev.hardenWebContents(contents)
  contents.handlers.get('will-frame-navigate')({
    url: 'http://localhost:5173/studios/filmcraft/studio.html',
    preventDefault: () => (framePrevented = true),
  })
  assert.equal(framePrevented, false)
})

test('electron:dev：仅精确 dev origin 的主框架可激活工作台与读导出', async () => {
  const DEV_ORIGIN = 'http://localhost:5173'
  const devFrame = frame({ url: `${DEV_ORIGIN}/` })
  const dev = makeRuntime({ isDev: true, devOrigins: [DEV_ORIGIN] }).runtime

  const activated = await dev.onStudioSession(event(1, devFrame), { active: true })
  assert.equal(activated.active, true, '开发模式下主框架应能激活工作台')
  assert.ok(dev.grants.currentToken(1))

  const file = path.join(exportDir, 'dev-export.png')
  await fsp.writeFile(file, 'devbytes')
  dev.grants.grant({ webContentsId: 1, token: activated.token, filePath: file })
  const data = await dev.onReadExport(event(1, devFrame), file)
  assert.equal(Buffer.from(data).toString(), 'devbytes')

  // iframe（有 parent）即便来自 dev origin 也不能激活/读取
  const iframeFrame = frame({ url: `${DEV_ORIGIN}/studios/photocraft/studio.html`, parent: {} })
  const rejected = await dev.onStudioSession(event(2, iframeFrame), { active: true })
  assert.deepEqual(rejected, { ignored: true })
  assert.equal(dev.grants.currentToken(2), null)

  // 开发模式下其它 http 来源仍然拒绝
  const other = await dev.onStudioSession(event(3, frame({ url: 'http://192.168.1.10/' })), { active: true })
  assert.deepEqual(other, { ignored: true })
})

test('生产模式：dev origin 的主框架同样被拒（不放宽）', async () => {
  const prod = makeRuntime({ isDev: false, devOrigins: ['http://localhost:5173'] }).runtime
  const result = await prod.onStudioSession(event(1, frame({ url: 'http://localhost:5173/' })), { active: true })
  assert.deepEqual(result, { ignored: true })
  assert.equal(prod.grants.currentToken(1), null)
  await assert.rejects(
    () => prod.onReadExport(event(1, frame({ url: 'http://localhost:5173/' })), '/tmp/x.png'),
    /未授权的调用来源/,
  )
})

test('外链：http(s) 交系统浏览器，file/javascript 拒绝且不打开', async () => {
  const { runtime, opened } = makeRuntime()
  const contents = makeContents(3)
  runtime.hardenWebContents(contents)
  const openHandler = contents.handlers.get('window-open')

  assert.deepEqual(openHandler({ url: 'https://example.com/a' }), { action: 'deny' })
  assert.deepEqual(opened, ['https://example.com/a'])
  openHandler({ url: 'file:///etc/passwd' })
  openHandler({ url: 'javascript:alert(1)' })
  assert.deepEqual(opened, ['https://example.com/a'])
})

test('关闭确认：默认选择保留窗口，选「仍然关闭」才 preventDefault', async () => {
  const { runtime } = makeRuntime()
  const contents = makeContents(4)
  let shouldClose = false
  runtime.attachWillPreventUnload(contents, () => shouldClose)

  let prevented = false
  const unloadEvent = { preventDefault: () => (prevented = true) }

  contents.handlers.get('will-prevent-unload')(unloadEvent)
  assert.equal(prevented, false, '默认必须保持打开，不能丢未保存工作')

  shouldClose = true
  contents.handlers.get('will-prevent-unload')(unloadEvent)
  assert.equal(prevented, true, '用户选仍然关闭时才允许卸载')
})

test('退出清理只回收本次登记的文件，不碰目录里其它文件', async () => {
  const { runtime } = makeRuntime()
  const { token } = await runtime.onStudioSession(event(1, frame()), { active: true })
  const mine = path.join(exportDir, 'mine.png')
  const stranger = path.join(exportDir, 'someone-else.png')
  await fsp.writeFile(mine, 'x')
  await fsp.writeFile(stranger, 'x')
  runtime.grants.track({ webContentsId: 1, token, filePath: mine })

  const removed = await runtime.cleanupAll()
  assert.equal(removed, 1)
  assert.equal(fs.existsSync(mine), false)
  assert.equal(fs.existsSync(stranger), true, '不得扫描/删除本次之外的文件')

  await fsp.rm(stranger, { force: true })
})

test('辅助函数：导出名净化与目录包含判断', () => {
  assert.equal(safeExportName('../../etc/passwd'), '.._.._etc_passwd')
  assert.equal(safeExportName('图 1.png'), '图_1.png')
  assert.equal(isInsideDir('/tmp/a', '/tmp/a/b.png'), true)
  assert.equal(isInsideDir('/tmp/a', '/tmp/ab/b.png'), false)
})
