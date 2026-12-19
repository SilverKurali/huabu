'use strict'
// 导出授权账本（按 studio 代次绑定）。
//
// 背景：sender.session 是 Electron 的长期默认 Session，打开/关闭工作台并不会换它，
// 所以「绑 session」单独不足以区分「这一次工作台会话」。这里改为：
//   - 每次 studio:session active=true 生成一个新的代次 token；
//   - 授权与临时文件都记在该 token 下；
//   - 代次切换/结束/窗口销毁时，旧代次的授权立即作废，未消费的临时文件交回调用方删除。
// 只有 token 完全一致才能消费，防止「旧会话的下载在新会话里被读走」。
function createExportGrants({ max = 64 } = {}) {
  const records = new Map() // webContentsId -> { token, grants: Map<path, token>, files: Set<path> }
  let grantCount = 0

  function recordOf(id, create = false) {
    let record = records.get(id)
    if (!record && create) {
      record = { token: null, grants: new Map(), files: new Set() }
      records.set(id, record)
    }
    return record
  }

  function evictOverflow() {
    while (grantCount > max) {
      // 最旧的授权直接丢弃（文件留给调用方按 files 集合回收）
      let oldestId = null
      let oldestPath = null
      for (const [id, record] of records) {
        for (const path of record.grants.keys()) {
          oldestId = id
          oldestPath = path
          break
        }
        if (oldestPath) break
      }
      if (oldestId === null || oldestPath === null) return
      records.get(oldestId).grants.delete(oldestPath)
      grantCount -= 1
    }
  }

  return {
    /** 开启新一代 studio 会话；返回上一代遗留的临时文件（调用方负责删除）。 */
    beginSession({ webContentsId, token } = {}) {
      if (!Number.isInteger(webContentsId) || typeof token !== 'string' || token === '') {
        throw new Error('beginSession 参数不完整')
      }
      const previous = recordOf(webContentsId)
      const files = previous ? [...previous.files] : []
      records.set(webContentsId, { token, grants: new Map(), files: new Set() })
      grantCount = [...records.values()].reduce((a, r) => a + r.grants.size, 0)
      return { previousFiles: files }
    },

    /** 结束会话（关闭工作台）：作废授权并交回所有未消费临时文件。 */
    endSession({ webContentsId } = {}) {
      const record = recordOf(webContentsId)
      if (!record) return { files: [] }
      const files = [...record.files]
      record.token = null
      record.grants.clear()
      record.files.clear()
      grantCount = [...records.values()].reduce((a, r) => a + r.grants.size, 0)
      return { files }
    },

    currentToken(webContentsId) {
      const record = recordOf(webContentsId)
      return record ? record.token : null
    },

    /** 记录「本次会话创建了这个临时文件」，即使还没下载完也要能回收。 */
    track({ webContentsId, token, filePath } = {}) {
      const record = recordOf(webContentsId)
      if (!record || record.token !== token) return false
      if (typeof filePath !== 'string' || filePath === '') return false
      record.files.add(filePath)
      return true
    },

    /** 下载完成后授权一次读取；返回被挤出的旧授权文件，便于调用方删除。 */
    grant({ webContentsId, token, filePath } = {}) {
      const record = recordOf(webContentsId)
      if (!record || record.token !== token) return { ok: false, reason: 'generation-mismatch', evicted: null }
      if (typeof filePath !== 'string' || filePath === '') return { ok: false, reason: 'invalid-request', evicted: null }
      const evicted = record.grants.size >= max ? record.grants.keys().next().value : null
      if (evicted !== null && evicted !== undefined) {
        record.grants.delete(evicted)
        grantCount -= 1
      }
      record.grants.set(filePath, token)
      record.files.add(filePath)
      grantCount += 1
      evictOverflow()
      return { ok: true, evicted: evicted ?? null }
    },

    /** 消费授权：token 必须与当前代次一致，且只能成功一次。 */
    consume({ webContentsId, token, filePath } = {}) {
      if (!Number.isInteger(webContentsId) || typeof token !== 'string' || token === '' || typeof filePath !== 'string' || filePath === '') {
        return { ok: false, reason: 'invalid-request' }
      }
      const record = recordOf(webContentsId)
      if (!record) return { ok: false, reason: 'not-granted' }
      if (record.token !== token) return { ok: false, reason: 'generation-mismatch' }
      if (record.grants.get(filePath) !== token) return { ok: false, reason: 'not-granted' }
      record.grants.delete(filePath)
      grantCount -= 1
      return { ok: true }
    },

    /** 文件已读回（或已删除）：从待回收集合里摘掉。 */
    releaseFile({ webContentsId, filePath } = {}) {
      const record = recordOf(webContentsId)
      if (!record || typeof filePath !== 'string') return false
      return record.files.delete(filePath)
    },

    /** 窗口销毁：作废并交回该 webContents 的全部临时文件。 */
    clearWebContents(webContentsId) {
      const record = recordOf(webContentsId)
      if (!record) return { files: [] }
      const files = [...record.files]
      records.delete(webContentsId)
      grantCount = [...records.values()].reduce((a, r) => a + r.grants.size, 0)
      return { files }
    },

    /** 退出清理：本次进程登记过的全部临时文件。 */
    allFiles() {
      const files = []
      for (const record of records.values()) files.push(...record.files)
      return [...new Set(files)]
    },

    size() {
      return grantCount
    },

    fileCount() {
      let n = 0
      for (const record of records.values()) n += record.files.size
      return n
    },
  }
}

module.exports = { createExportGrants }
