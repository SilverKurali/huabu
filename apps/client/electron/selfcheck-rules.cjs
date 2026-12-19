'use strict'
// 自检与产物核验的判定规则（纯函数，无 fs / 无 Electron），便于单测。
//
// 目的：堵住「asm 里是旧主进程，自检却用仓库新源码」这种假通过。
//   - 运行期模块清单必须与仓库一致，且 asar 内哈希必须等于仓库哈希；
//   - asar 内 package.json 的 main / version 必须与仓库一致；
//   - asar 内不得出现测试文件或自检 CLI。
const TEST_FILE = /\.test\.cjs$/
const SELFCHECK_FILE = /(^|\/)(protocol-selfcheck|selfcheck-rules)\.cjs$/

function isPackagedRuntimeFile(relPath) {
  if (typeof relPath !== 'string' || relPath === '') return false
  if (!relPath.startsWith('electron/') || !relPath.endsWith('.cjs')) return false
  const base = relPath.slice('electron/'.length)
  if (TEST_FILE.test(base)) return false
  if (SELFCHECK_FILE.test(relPath)) return false
  return true
}

/**
 * @param {object} input
 * @param {{main?:string,version?:string}} input.repoPackage
 * @param {{main?:string,version?:string}|null} input.asarPackage
 * @param {Record<string,string>} input.repoHashes  仓库运行期文件 → sha256
 * @param {Record<string,string>} input.asarHashes  asar 内同名文件 → sha256
 * @param {string[]} input.asarFiles                asar 内全部相对路径（用于查测试文件）
 */
function verifyArtifactIntegrity({ repoPackage, asarPackage, repoHashes, asarHashes, asarFiles = [] } = {}) {
  const problems = []
  if (!asarPackage) {
    problems.push('asar 内缺少 package.json，无法确认入口与版本')
  } else {
    if (asarPackage.main !== repoPackage.main) {
      problems.push(`asar package.main=${JSON.stringify(asarPackage.main)} 与仓库 ${JSON.stringify(repoPackage.main)} 不一致`)
    }
    if (asarPackage.version !== repoPackage.version) {
      problems.push(`asar package.version=${JSON.stringify(asarPackage.version)} 与仓库 ${JSON.stringify(repoPackage.version)} 不一致`)
    }
  }

  const repoRuntime = Object.keys(repoHashes).filter(isPackagedRuntimeFile).sort()
  if (repoRuntime.length === 0) problems.push('仓库没有任何运行期 electron 模块')
  for (const rel of repoRuntime) {
    const asarHash = asarHashes[rel]
    if (!asarHash) {
      problems.push(`asar 缺少运行期模块 ${rel}`)
      continue
    }
    if (asarHash !== repoHashes[rel]) {
      problems.push(`asar 内 ${rel} 与仓库不一致（旧包/旧主进程）`)
    }
  }

  for (const rel of asarFiles) {
    if (TEST_FILE.test(rel) || SELFCHECK_FILE.test(rel)) {
      problems.push(`asar 不应包含开发用文件 ${rel}`)
    }
  }

  return { ok: problems.length === 0, problems, runtimeFiles: repoRuntime }
}

/** 汇总检查项；pass 必须由每项自己算，不能只看 status。 */
function evaluateChecks(checks = []) {
  const failed = checks.filter((c) => c.pass !== true)
  return {
    ok: checks.length > 0 && failed.length === 0,
    pass: checks.length - failed.length,
    fail: failed.length,
    failedNames: failed.map((c) => c.name),
  }
}

module.exports = { isPackagedRuntimeFile, verifyArtifactIntegrity, evaluateChecks }
