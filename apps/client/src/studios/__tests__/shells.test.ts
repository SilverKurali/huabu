/**
 * 外壳结构回归：两套 studio.html 必须在加载 wasm **之前**把语言写进内核偏好，
 * 否则「内核菜单中文」只剩宿主按钮在动。
 *
 * 这些断言只读仓库里的静态文件（studio.html / language.js 都进版本库），
 * 不依赖派生构建产物是否已安装。
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const STUDIOS = path.resolve(__dirname, '../../../public/studios')

function shell(studio: 'photocraft' | 'filmcraft'): string {
  return readFileSync(path.join(STUDIOS, studio, 'studio.html'), 'utf8')
}

describe.each([
  ['photo', 'photocraft', "from './studio-entry.js'"],
  ['film', 'filmcraft', 'await import("./filmcraft_web.js")'],
] as const)('%s 编辑台外壳', (kind, dir, launchMarker) => {
  it('在加载 wasm 之前用语言模块预置内核语言', () => {
    const html = shell(dir)
    const seedIndex = html.indexOf("seedStudioLanguage('")
    const launchIndex = html.indexOf(launchMarker)
    expect(seedIndex).toBeGreaterThan(0)
    expect(launchIndex).toBeGreaterThan(0)
    expect(html).toContain(`seedStudioLanguage('${kind}')`)
    expect(html).toContain("from '../language.js'")
    // 预置脚本必须排在真正启动 wasm 的模块之前（模块脚本按文档顺序执行）
    expect(seedIndex).toBeLessThan(launchIndex)
  })

  it('声明页面语言为简体中文（壳与内核语言一致，不是只改这一行）', () => {
    expect(shell(dir)).toContain('<html lang="zh-CN">')
  })
})

describe('图像编辑台外壳', () => {
  it('通过稳定入口加载带哈希的启动模块（重编不改外壳）', () => {
    const html = shell('photocraft')
    expect(html).toContain("from './studio-entry.js'")
    expect(html).toContain('WASM_URL')
    expect(html).not.toMatch(/photocraft-web-boot-[0-9a-f]{16}\.js/)
  })
})
