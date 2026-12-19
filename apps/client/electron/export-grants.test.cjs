'use strict'
// 导出授权账本：按 studio 代次（token）绑定，一次消费，代次切换即失效。
const test = require('node:test')
const assert = require('node:assert/strict')

const { createExportGrants } = require('./export-grants.cjs')

const A = 'token-a'
const B = 'token-b'

test('同一代次内授权可用一次', () => {
  const grants = createExportGrants()
  grants.beginSession({ webContentsId: 1, token: A })
  assert.deepEqual(grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/e1.png' }), {
    ok: true,
    evicted: null,
  })
  assert.deepEqual(grants.consume({ webContentsId: 1, token: A, filePath: '/tmp/e1.png' }), { ok: true })
  assert.deepEqual(
    grants.consume({ webContentsId: 1, token: A, filePath: '/tmp/e1.png' }),
    { ok: false, reason: 'not-granted' },
  )
  assert.equal(grants.size(), 0)
})

test('换一代（重新打开工作台）后旧授权失效', () => {
  const grants = createExportGrants()
  grants.beginSession({ webContentsId: 1, token: A })
  grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/e2.png' })
  grants.beginSession({ webContentsId: 1, token: B })
  // 旧 token 明确是代次不符，而不是「没这个文件」
  assert.deepEqual(grants.consume({ webContentsId: 1, token: A, filePath: '/tmp/e2.png' }), {
    ok: false,
    reason: 'generation-mismatch',
  })
  // 新 token 也拿不到上一代的授权
  assert.deepEqual(grants.consume({ webContentsId: 1, token: B, filePath: '/tmp/e2.png' }), {
    ok: false,
    reason: 'not-granted',
  })
})

test('结束会话交回未消费临时文件，并作废授权', () => {
  const grants = createExportGrants()
  grants.beginSession({ webContentsId: 1, token: A })
  grants.track({ webContentsId: 1, token: A, filePath: '/tmp/pending.png' })
  grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/e3.png' })
  const { files } = grants.endSession({ webContentsId: 1 })
  assert.deepEqual(files.sort(), ['/tmp/e3.png', '/tmp/pending.png'])
  assert.equal(grants.size(), 0)
  assert.equal(grants.consume({ webContentsId: 1, token: A, filePath: '/tmp/e3.png' }).reason, 'generation-mismatch')
})

test('重复 beginSession 交回上一代文件，不留给新会话', () => {
  const grants = createExportGrants()
  grants.beginSession({ webContentsId: 1, token: A })
  grants.track({ webContentsId: 1, token: A, filePath: '/tmp/old.png' })
  const { previousFiles } = grants.beginSession({ webContentsId: 1, token: B })
  assert.deepEqual(previousFiles, ['/tmp/old.png'])
  assert.equal(grants.fileCount(), 0)
})

test('别的 webContents 拿不到，且不会消耗原授权', () => {
  const grants = createExportGrants()
  grants.beginSession({ webContentsId: 1, token: A })
  grants.beginSession({ webContentsId: 2, token: A })
  grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/e4.png' })
  assert.deepEqual(grants.consume({ webContentsId: 2, token: A, filePath: '/tmp/e4.png' }), {
    ok: false,
    reason: 'not-granted',
  })
  assert.deepEqual(grants.consume({ webContentsId: 1, token: A, filePath: '/tmp/e4.png' }), { ok: true })
})

test('销毁窗口交回该窗口全部文件并清空代次', () => {
  const grants = createExportGrants()
  grants.beginSession({ webContentsId: 7, token: A })
  grants.track({ webContentsId: 7, token: A, filePath: '/tmp/a.png' })
  grants.track({ webContentsId: 7, token: A, filePath: '/tmp/b.mp4' })
  const { files } = grants.clearWebContents(7)
  assert.deepEqual(files.sort(), ['/tmp/a.png', '/tmp/b.mp4'])
  assert.equal(grants.currentToken(7), null)
  assert.deepEqual(grants.allFiles(), [])
})

test('容量上限挤出最旧授权并交回其路径', () => {
  const grants = createExportGrants({ max: 2 })
  grants.beginSession({ webContentsId: 1, token: A })
  assert.deepEqual(grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/1.png' }).evicted, null)
  grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/2.png' })
  const third = grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/3.png' })
  assert.equal(third.ok, true)
  assert.equal(third.evicted, '/tmp/1.png')
  assert.equal(grants.size(), 2)
  assert.equal(grants.consume({ webContentsId: 1, token: A, filePath: '/tmp/1.png' }).reason, 'not-granted')
})

test('参数不全时返回 invalid-request', () => {
  const grants = createExportGrants()
  grants.beginSession({ webContentsId: 1, token: A })
  grants.grant({ webContentsId: 1, token: A, filePath: '/tmp/e5.png' })
  assert.equal(grants.consume({ webContentsId: 1, token: A, filePath: '' }).reason, 'invalid-request')
  assert.equal(grants.consume({ webContentsId: 1, token: A }).reason, 'invalid-request')
  assert.equal(grants.consume({ token: A, filePath: '/tmp/e5.png' }).reason, 'invalid-request')
})
