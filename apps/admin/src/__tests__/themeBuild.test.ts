import { execSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(process.cwd(), '../..')

describe('后台构建与回退包', () => {
  it('Dockerfile 在 admin build 前复制 design/contract', () => {
    const dockerfile = fs.readFileSync('../server/Dockerfile', 'utf8')
    const copyContract = dockerfile.indexOf('COPY design/contract ./design/contract')
    const buildAdmin = dockerfile.indexOf('RUN pnpm --filter @huabu/admin build')
    expect(copyContract).toBeGreaterThanOrEqual(0)
    expect(copyContract).toBeLessThan(buildAdmin)
  })

  it('admin_dist 与正常 admin build 的入口和资源引用一致', () => {
    expect(fs.existsSync('dist/index.html')).toBe(true)
    if (!fs.existsSync('dist/index.html')) return

    const distIndex = fs.readFileSync('dist/index.html', 'utf8')
    const fallbackIndex = fs.readFileSync('../server/admin_dist/index.html', 'utf8')

    const refsOf = (html: string) =>
      [...html.matchAll(/(?:src|href)="\/admin\/(assets\/[^"]+)"/g)].map((match) => match[1])

    // 两边各自自洽：index.html 引用的资源必须真实存在
    const distRefs = refsOf(distIndex)
    expect(distRefs.length).toBeGreaterThan(0)
    for (const reference of distRefs) {
      expect(fs.existsSync(`dist/${reference}`), reference).toBe(true)
    }
    const fallbackRefs = refsOf(fallbackIndex)
    expect(fallbackRefs.length).toBeGreaterThan(0)
    for (const reference of fallbackRefs) {
      expect(fs.existsSync(`../server/admin_dist/${reference}`), reference).toBe(true)
    }

    // 不能要求两个 index.html 字节相等：vite 把 __BUILD_INFO__（含 git revision 与
    // built_at）内联进 JS，任何一次提交后重建，资源哈希都必然变化。
    // 也不能要求两边 revision 相等：那等于"每提交一次就得重建回退包"，没人做得到，
    // 最后一定演变成有人改断言而不是同步。
    //
    // 真正该守的不变量只有一条：**回退包不是旧后台的产物**——
    // 它是 HEAD 的祖先，且自那次构建以来 apps/admin 的源码没再变过。
    // 没有 .git 的构建上下文（客户包 / 镜像）两边 revision 都是 null，此时只校验自洽性。
    type BuildInfo = { revision?: string | null }
    const fallbackInfo = JSON.parse(
      fs.readFileSync('../server/admin_dist/build-info.json', 'utf8'),
    ) as BuildInfo

    if (fallbackInfo.revision) {
      const git = (args: string) =>
        execSync(`git ${args}`, { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

      // ① 那次构建必须是 HEAD 的祖先（不是别的分支、不是未来提交）
      try {
        git(`merge-base --is-ancestor ${fallbackInfo.revision} HEAD`)
      } catch {
        throw new Error(
          `回退包的构建提交 ${fallbackInfo.revision.slice(0, 7)} 不是 HEAD 的祖先，无法判断新旧`,
        )
      }

      // ② 自那次构建以来，后台源码不能有任何改动（改了就必须重建 + 同步）
      // 只算"会影响打包产物"的改动：测试文件改了不需要重建回退包，
      // 否则这条断言会被自己改动（改这个文件本身）判红，等于自指。
      const drift = git(
        `log --oneline ${fallbackInfo.revision}..HEAD -- apps/admin/src apps/admin/index.html ` +
          `apps/admin/vite.config.ts apps/admin/package.json ` +
          `':(exclude)apps/admin/src/__tests__/**' ':(exclude)**/*.test.ts' ':(exclude)**/*.test.tsx'`,
      )
      expect(
        drift,
        `回退包落后于后台源码，请跑：pnpm --filter @huabu/admin build && node scripts/sync-admin-dist.mjs\n${drift}`,
      ).toBe('')
    }
  })

  it('回退包不包含旧靛蓝', () => {
    const assets = fs.readdirSync('../server/admin_dist/assets', { withFileTypes: true })
    const legacy = /#6366f1|#818cf8|rgba\(\s*99\s*,\s*102\s*,\s*241/i
    for (const asset of assets) {
      if (!asset.isFile() || !/\.(?:css|js)$/.test(asset.name)) continue
      const text = fs.readFileSync(`../server/admin_dist/assets/${asset.name}`, 'utf8')
      expect(legacy.test(text), asset.name).toBe(false)
    }
  })
})
