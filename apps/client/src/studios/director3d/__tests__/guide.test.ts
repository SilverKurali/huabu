import { readFileSync } from 'node:fs'
import path from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const STUDIO_HTML = path.resolve(__dirname, '../../../../public/studios/director3d/studio.html')

function readStudioGuide() {
  const html = readFileSync(STUDIO_HTML, 'utf8')
  const parsed = new DOMParser().parseFromString(html, 'text/html')
  return { html, dialog: parsed.querySelector<HTMLDialogElement>('#d3d-guide') }
}

function normalizedText(element: Element | null | undefined) {
  return element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''
}

function createDialog() {
  const dialog = document.createElement('dialog')
  const showModal = vi.fn(() => dialog.setAttribute('open', ''))
  const close = vi.fn(() => dialog.removeAttribute('open'))
  Object.defineProperties(dialog, {
    showModal: { configurable: true, value: showModal },
    close: { configurable: true, value: close },
  })
  document.body.append(dialog)
  return { dialog, showModal, close }
}

describe('3D 导演台教程', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('通过原生 showModal 打开教程', async () => {
    const { createDirectorGuide } = await import('../guide')
    const { dialog, showModal } = createDialog()
    const guide = createDirectorGuide(dialog)

    guide.open()

    expect(showModal).toHaveBeenCalledTimes(1)
    expect(dialog.open).toBe(true)
  })

  it('通过原生 close 关闭教程', async () => {
    const { createDirectorGuide } = await import('../guide')
    const { dialog, close } = createDialog()
    const guide = createDirectorGuide(dialog)
    guide.open()

    guide.close()

    expect(close).toHaveBeenCalledTimes(1)
    expect(dialog.open).toBe(false)
  })

  it('dispose 关闭仍打开的教程', async () => {
    const { createDirectorGuide } = await import('../guide')
    const { dialog, close } = createDialog()
    const guide = createDirectorGuide(dialog)
    guide.open()

    guide.dispose()

    expect(close).toHaveBeenCalledTimes(1)
    expect(dialog.open).toBe(false)
  })

  it('Tab 在首尾之间循环，focus 不滑出 dialog（iframe 边界兜底）', async () => {
    const { createDirectorGuide } = await import('../guide')
    const { dialog } = createDialog()
    const first = document.createElement('button')
    first.textContent = '关闭教程'
    const last = document.createElement('button')
    last.textContent = '末尾'
    dialog.append(first, last)
    createDirectorGuide(dialog).open()

    first.focus()
    const backward = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    dialog.dispatchEvent(backward)
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)

    const forward = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    dialog.dispatchEvent(forward)
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
  })

  it('中间的 Tab 不拦截，交回浏览器原生顺序', async () => {
    const { createDirectorGuide } = await import('../guide')
    const { dialog } = createDialog()
    const first = document.createElement('button')
    const middle = document.createElement('button')
    const last = document.createElement('button')
    dialog.append(first, middle, last)
    createDirectorGuide(dialog).open()

    middle.focus()
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    dialog.dispatchEvent(tab)

    expect(tab.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(middle)
  })
})

describe('教程静态结构与内容', () => {
  it('使用具名原生 dialog、可见关闭按钮、四步有序列表和 details', () => {
    const { html, dialog } = readStudioGuide()

    expect(dialog).not.toBeNull()
    expect(dialog?.getAttribute('aria-labelledby')).toBe('d3d-guide-title')
    expect(dialog?.hasAttribute('role')).toBe(false)
    expect(dialog?.hasAttribute('aria-modal')).toBe(false)
    expect(normalizedText(dialog?.querySelector('h1#d3d-guide-title'))).toBe('3D 导演台教程')
    const closeButton = dialog?.querySelector<HTMLButtonElement>('form[method="dialog"] button')
    expect(normalizedText(closeButton)).toContain('关闭')
    expect(closeButton?.hasAttribute('autofocus')).toBe(true)
    expect(closeButton?.hasAttribute('tabindex')).toBe(false)
    expect(dialog?.querySelectorAll('ol > li')).toHaveLength(4)
    const details = dialog?.querySelector('details')
    expect(details?.firstElementChild?.tagName).toBe('SUMMARY')
    expect(normalizedText(details?.querySelector('summary'))).toContain('格式')
    expect(normalizedText(details?.querySelector('summary'))).toContain('限制')
    expect(html).toContain('.d3d-guide:modal')
    expect(html).toContain('.d3d-guide::backdrop')
    expect(html).toContain(':where(button, input, select, summary):focus-visible')
  })

  it('第一步说明选分镜与镜头意图', () => {
    const { dialog } = readStudioGuide()
    const text = normalizedText(dialog?.querySelectorAll('ol > li')[0])

    expect(text).toContain('选分镜')
    expect(text).toContain('镜头意图')
  })

  it('第二步说明全部模型格式、多选 sidecar 与静态模型边界', () => {
    const { dialog } = readStudioGuide()
    const text = normalizedText(dialog?.querySelectorAll('ol > li')[1])

    expect(text).toContain('GLB/GLTF/OBJ+MTL/FBX/STL/PLY/DAE')
    expect(text).toContain('多选')
    expect(text).toContain('主模型')
    expect(text).toContain('sidecar')
    expect(text).toContain('静态模型')
    expect(text).toContain('不冒充骨骼摆姿')
  })

  it('第三步说明景别、视角与运镜三帧', () => {
    const { dialog } = readStudioGuide()
    const text = normalizedText(dialog?.querySelectorAll('ol > li')[2])

    expect(text).toContain('景别')
    expect(text).toContain('视角')
    expect(text).toContain('运镜')
    expect(text).toContain('三帧')
  })

  it('第四步说明宿主回存后的独立素材节点与非生成扣费边界', () => {
    const { dialog } = readStudioGuide()
    const text = normalizedText(dialog?.querySelectorAll('ol > li')[3])

    expect(text).toContain('页内导出')
    expect(text).toContain('宿主回存')
    expect(text).toContain('独立画布素材/节点')
    expect(text).toContain('不会自动生成')
    expect(text).toContain('不会扣费')
  })

  it('details 说明浏览器缓存、PNG 持久回存、CPU 限制与原创授权', () => {
    const { dialog } = readStudioGuide()
    const text = normalizedText(dialog?.querySelector('details'))

    expect(text).toContain('自定义源模型')
    expect(text).toContain('当前浏览器')
    expect(text).toContain('导出 PNG')
    expect(text).toContain('持久回存')
    expect(text).toContain('CPU')
    expect(text).toContain('无阴影')
    expect(text).toContain('无纹理贴图')
    expect(text).toContain('默认银发少女')
    expect(text).toContain('用户原创')
    expect(text).toContain('非 CC0')
  })
})

describe('导演台桌面滚动结构', () => {
  function cssBlock(html: string, selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const match = html.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
    return match?.[1]?.replace(/\s+/g, ' ').trim() ?? ''
  }

  it('整个右侧 panel 接管滚动，内部 panels 不再是唯一局部滚动区', () => {
    const { html } = readStudioGuide()
    const panel = cssBlock(html, '.d3d-panel')
    const panels = cssBlock(html, '.d3d-panels')

    expect(panel).toContain('overflow-y: auto')
    expect(panel).toContain('scrollbar-gutter: stable')
    expect(panel).toContain('overscroll-behavior: contain')
    expect(panel).not.toContain('overflow: hidden')
    expect(panels).toContain('flex: 0 0 auto')
    expect(panels).toContain('overflow: visible')
    expect(panels).not.toContain('overflow-y: auto')
  })

  it('窄屏仍保留单列与自然展开的高级编辑区', () => {
    const { html } = readStudioGuide()
    const mobile = html.match(/@media \(max-width: 640px\)([\s\S]*?)@media \(prefers-reduced-motion/)?.[1] ?? ''

    expect(mobile).toContain('grid-template-columns: minmax(0, 1fr)')
    expect(mobile).toContain('.d3d-panels { overflow: visible; }')
  })
})
