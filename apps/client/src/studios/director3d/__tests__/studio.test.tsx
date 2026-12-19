/**
 * 三 studio 的壳：Director3DStudio 只是把 kind/title 钉死交给 StudioHost，
 * 真正的编辑器在 iframe 里（public/studios/director3d/studio.html）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, within } from '@testing-library/react'

import type { StudioHostProps } from '@/studios/types'

import { createEmptyScene, ensureFourShots, setShotMotion } from '../scene'
import { SIDECAR_EXTENSIONS } from '../modelImport'
import { createUI, type Director3DUIHandlers } from '../ui'

const received: StudioHostProps[] = []

vi.mock('@/studios/host/StudioHost', () => ({
  StudioHost: (props: StudioHostProps) => {
    received.push(props)
    return <div data-testid="studio-host" />
  },
}))

const { Director3DStudio } = await import('../Director3DStudio')

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
})

function makeHandlers(): Director3DUIHandlers {
  return {
    onShot: vi.fn(),
    onShotSelect: vi.fn(),
    onAddShot: vi.fn(),
    onPose: vi.fn(),
    onSubjectKind: vi.fn(),
    onModelFiles: vi.fn(),
    onShotPreset: vi.fn(),
    onGuide: vi.fn(),
    onMotion: vi.fn(),
    onKeyLight: vi.fn(),
    onRimLight: vi.fn(),
    onAmbient: vi.fn(),
    onMove: vi.fn(),
    onYaw: vi.fn(),
    onAspect: vi.fn(),
    onExport: vi.fn(),
    onExportAll: vi.fn(),
    onExportMotion: vi.fn(),
    onRefFiles: vi.fn(),
    onUndo: vi.fn(),
    onRedo: vi.fn(),
    onClearScene: vi.fn(),
    onCommit: vi.fn(),
  }
}

function mountUI() {
  const root = document.createElement('div')
  document.body.append(root)
  const handlers = makeHandlers()
  const ui = createUI(root, handlers)
  const advanced = root.querySelector<HTMLDetailsElement>('details.d3d-advanced')
  if (advanced) advanced.open = true
  ui.sync(createEmptyScene(), 'S01-01')
  return { root, handlers, ui }
}

describe('Director3DStudio', () => {
  it('以 kind=director3d、title=3D 导演台 打开 StudioHost，并把回调原样透传', () => {
    received.length = 0
    const onClose = vi.fn()
    render(<Director3DStudio seeds={[]} onClose={onClose} slowBootAfterMs={25000} />)

    expect(received).toHaveLength(1)
    const props = received[0]!
    expect(props.kind).toBe('director3d')
    expect(props.title).toBe('3D 导演台')
    expect(props.onClose).toBe(onClose)
    expect(props.slowBootAfterMs).toBe(25000)
  })
})

describe('director3d 属性标签页', () => {
  it('按机位、人物、灯光、参考分组，并关联 tab 与 tabpanel', () => {
    const { root } = mountUI()
    const view = within(root)
    const tablist = view.getByRole('tablist', { name: '场景属性' })
    const tabs = within(tablist).getAllByRole('tab')

    expect(tabs.map((tab) => tab.textContent)).toEqual(['机位', '人物', '灯光', '参考'])
    for (const tab of tabs) {
      const panelId = tab.getAttribute('aria-controls')
      expect(panelId).toBeTruthy()
      expect(root.querySelector(`#${panelId}`)).toHaveAttribute('aria-labelledby', tab.id)
    }

    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(tabs[0]).toHaveAttribute('tabindex', '0')
    expect(tabs[1]).toHaveAttribute('tabindex', '-1')
    expect(view.getByRole('tabpanel', { name: '机位' })).toBeVisible()
    expect(view.getByRole('slider', { name: '方位角' })).toBeVisible()
    expect(view.queryByRole('slider', { name: '左右位置 X' })).toBeNull()

    fireEvent.click(tabs[1]!)
    expect(tabs[0]).toHaveAttribute('aria-selected', 'false')
    expect(tabs[1]).toHaveAttribute('aria-selected', 'true')
    expect(view.getByRole('tabpanel', { name: '人物' })).toBeVisible()
    expect(view.getByRole('slider', { name: '左右位置 X' })).toBeVisible()
    expect(view.queryByRole('slider', { name: '方位角' })).toBeNull()
  })

  it('方向键循环切换并移动焦点，Home/End 到首末标签', () => {
    const { root } = mountUI()
    const view = within(root)
    const shot = view.getByRole('tab', { name: '机位' })
    const subject = view.getByRole('tab', { name: '人物' })
    const reference = view.getByRole('tab', { name: '参考' })

    shot.focus()
    fireEvent.keyDown(shot, { key: 'ArrowRight' })
    expect(subject).toHaveFocus()
    expect(subject).toHaveAttribute('aria-selected', 'true')
    expect(view.getByRole('tabpanel', { name: '人物' })).toBeVisible()

    fireEvent.keyDown(subject, { key: 'End' })
    expect(reference).toHaveFocus()
    expect(reference).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(reference, { key: 'ArrowRight' })
    expect(shot).toHaveFocus()
    expect(shot).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(shot, { key: 'ArrowLeft' })
    expect(reference).toHaveFocus()
    fireEvent.keyDown(reference, { key: 'Home' })
    expect(shot).toHaveFocus()
    expect(shot).toHaveAttribute('tabindex', '0')
    expect(reference).toHaveAttribute('tabindex', '-1')
  })

  it('range 在初始、sync 和 input 时同步格式化 aria-valuetext', () => {
    const root = document.createElement('div')
    document.body.append(root)
    const handlers = makeHandlers()
    const ui = createUI(root, handlers)
    const advanced = root.querySelector<HTMLDetailsElement>('details.d3d-advanced')
    if (advanced) advanced.open = true
    const distance = within(root).getByRole('slider', { name: '距离' })

    expect(distance).toHaveAttribute('aria-valuetext', '5.0 m')

    const doc = createEmptyScene()
    doc.shots[0]!.distance = 6.5
    ui.sync(doc, 'S01-01')
    expect(distance).toHaveAttribute('aria-valuetext', '6.5 m')

    fireEvent.input(distance, { target: { value: '7.2' } })
    expect(distance).toHaveAttribute('aria-valuetext', '7.2 m')
  })
})

describe('director3d 固定动作区与状态', () => {
  it('导出位于独立固定栏，编辑与危险清空保持原回调', () => {
    const { root, handlers, ui } = mountUI()
    ui.sync(setShotMotion(createEmptyScene(), 'S01-01', 'push-in'), 'S01-01')
    ui.setHistory(true, true)

    const exportBar = root.querySelector<HTMLElement>('.d3d-export-bar')
    const editDock = root.querySelector<HTMLElement>('.d3d-edit-dock')
    expect(exportBar).toBeInstanceOf(HTMLElement)
    expect(editDock).toBeInstanceOf(HTMLElement)

    fireEvent.click(within(exportBar!).getByRole('button', { name: '导出 PNG 回传画布' }))
    fireEvent.click(within(exportBar!).getByRole('button', { name: '全部回传（1 张）' }))
    fireEvent.click(within(exportBar!).getByRole('button', { name: '导出运镜三帧' }))
    fireEvent.click(within(editDock!).getByRole('button', { name: '撤销' }))
    fireEvent.click(within(editDock!).getByRole('button', { name: '重做' }))
    const clear = within(editDock!).getByRole('button', { name: '清空场景' })
    expect(clear).toHaveClass('d3d-danger')
    fireEvent.click(clear)

    expect(handlers.onExport).toHaveBeenCalledTimes(1)
    expect(handlers.onExportAll).toHaveBeenCalledTimes(1)
    expect(handlers.onExportMotion).toHaveBeenCalledTimes(1)
    expect(handlers.onUndo).toHaveBeenCalledTimes(1)
    expect(handlers.onRedo).toHaveBeenCalledTimes(1)
    expect(handlers.onClearScene).toHaveBeenCalledTimes(1)
  })

  it('setBackend 在视区附近更新真实后端文案和级别', () => {
    const { root, ui } = mountUI()

    ui.setBackend?.('WebGL2 GPU', 'ok')
    const backend = within(root).getByRole('status', { name: '渲染后端' })
    expect(backend).toHaveTextContent('WebGL2 GPU')
    expect(backend).toHaveAttribute('data-level', 'ok')
    expect(root.querySelector('details.d3d-advanced')).toContainElement(backend)

    ui.setBackend?.('CPU 软件渲染', 'warn')
    expect(backend).toHaveTextContent('CPU 软件渲染')
    expect(backend).toHaveAttribute('data-level', 'warn')
    ui.setBackend?.('WebGL2 不可用，已回退', 'error')
    expect(backend).toHaveAttribute('data-level', 'error')
    expect(root).not.toHaveTextContent('WebGPU')
  })

  it('保存说明保留完整文本、级别和 title', () => {
    const { root, ui } = mountUI()
    const message = '自动跟随画布保存 · 本机另存一份应急副本 · 这次没存上：存储空间不足'
    ui.setSave(message, 'error')

    const save = root.querySelector<HTMLElement>('.d3d-save')
    expect(save).toHaveTextContent(message)
    expect(save).toHaveAttribute('title', message)
    expect(save).toHaveAttribute('data-level', 'error')
  })

  it('参考标签展示缩略图，移除按钮以文件名区分并回调索引', () => {
    const { root, ui } = mountUI()
    const onRemove = vi.fn()
    ui.setRefs(['构图参考.png'], ['blob:composition'], onRemove)
    fireEvent.click(within(root).getByRole('tab', { name: '参考' }))

    expect(within(root).getByRole('img', { name: '构图参考.png' })).toHaveAttribute(
      'src',
      'blob:composition',
    )
    fireEvent.click(within(root).getByRole('button', { name: '移除 构图参考.png' }))
    expect(onRemove).toHaveBeenCalledWith(0)
  })

  it('删除参考图后聚焦相邻项，清空后聚焦添加输入且不抢初始焦点', () => {
    const { root, ui } = mountUI()
    const view = within(root)
    fireEvent.click(view.getByRole('tab', { name: '参考' }))
    let names = ['第一张.png', '第二张.png', '第三张.png']
    let urls = ['blob:first', 'blob:second', 'blob:third']
    function onRemove(index: number): void {
      names = names.filter((_, itemIndex) => itemIndex !== index)
      urls = urls.filter((_, itemIndex) => itemIndex !== index)
      ui.setRefs(names, urls, onRemove)
    }

    const initialFocus = document.createElement('button')
    document.body.append(initialFocus)
    initialFocus.focus()
    ui.setRefs(names, urls, onRemove)
    expect(initialFocus).toHaveFocus()

    const second = view.getByRole('button', { name: '移除 第二张.png' })
    second.focus()
    fireEvent.click(second)
    const third = view.getByRole('button', { name: '移除 第三张.png' })
    expect(third).toHaveFocus()

    fireEvent.click(third)
    const first = view.getByRole('button', { name: '移除 第一张.png' })
    expect(first).toHaveFocus()

    fireEvent.click(first)
    expect(view.getByLabelText('添加参考图')).toHaveFocus()
  })
})

describe('director3d 静态人物能力边界', () => {
  it('静态 GLB 禁用姿势并说明原因，显式切换人偶后恢复', () => {
    const { root, handlers, ui } = mountUI()
    const view = within(root)
    fireEvent.click(view.getByRole('tab', { name: '人物' }))

    const modelSelect = view.getByRole('combobox', { name: '人物模型' })
    const poseSelect = view.getByRole('combobox', { name: '姿势' })
    expect(modelSelect).toHaveValue('silverHairedGirl')
    expect(poseSelect).toBeDisabled()
    expect(view.getByText(/无骨骼、无动画/)).toBeVisible()

    fireEvent.change(modelSelect, { target: { value: 'mannequin' } })
    expect(handlers.onSubjectKind).toHaveBeenCalledWith('mannequin')
    const mannequinDoc = createEmptyScene()
    mannequinDoc.subjects[0]!.kind = 'mannequin'
    ui.sync(mannequinDoc, 'S01-01')
    expect(poseSelect).toBeEnabled()
  })
})

describe('director3d 镜头生产流程', () => {
  it('镜头列表、上一镜下一镜与高级诊断 details 使用原生语义', () => {
    const { root, handlers, ui } = mountUI()
    ui.sync(ensureFourShots(createEmptyScene()), 'S01-01')
    const view = within(root)
    const navigation = view.getByRole('navigation', { name: '镜头列表' })

    expect(navigation).toHaveTextContent('S01-01')
    expect(navigation).toHaveTextContent('S01-02')
    expect(navigation).not.toHaveTextContent('已回存')
    fireEvent.click(view.getByRole('button', { name: '下一镜' }))
    expect(handlers.onShotSelect).toHaveBeenCalledWith('S01-02')

    const summary = view.getByText('高级 / 诊断', { selector: 'summary' })
    expect(summary.parentElement?.tagName).toBe('DETAILS')
    expect(summary.parentElement?.querySelector('[role="tablist"]')).not.toBeNull()
  })

  it('sync 重建镜头列表后恢复原聚焦镜头', () => {
    const { root, ui } = mountUI()
    const doc = ensureFourShots(createEmptyScene())
    ui.sync(doc, 'S01-01')
    const navigation = within(root).getByRole('navigation', { name: '镜头列表' })
    const original = within(navigation).getByRole('button', { name: /S01-02/ })
    original.focus()

    ui.sync(doc, 'S01-01')

    const restored = within(navigation).getByRole('button', { name: /S01-02/ })
    expect(restored).not.toBe(original)
    expect(restored).toHaveFocus()
  })

  it('多文件导入控件关联可见 label、格式说明和动态错误 live region', () => {
    const { root, handlers, ui } = mountUI()
    const view = within(root)
    const input = view.getByLabelText('导入模型文件') as HTMLInputElement

    expect(input.type).toBe('file')
    expect(input.multiple).toBe(true)
    expect(input.accept).toContain('.glb')
    expect(input.accept).toContain('.mtl')
    expect(input.accept).toContain('.fbx')
    for (const extension of ['.dae', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tga']) {
      expect(input.accept).toContain(extension)
    }
    // accept 与 sidecar 白名单逐项一致：写宽了（如 image/*）会让 svg/avif 被整批拒绝
    expect(input.accept).not.toContain('*')
    for (const entry of input.accept.split(',').map((item) => item.trim().toLowerCase())) {
      expect(entry).toMatch(/^\.[a-z0-9]+$/)
      expect(SIDECAR_EXTENSIONS.has(entry.slice(1)) || ['.glb', '.gltf', '.obj', '.fbx', '.stl', '.ply', '.dae'].includes(entry)).toBe(true)
    }
    for (const extension of SIDECAR_EXTENSIONS) expect(input.accept.toLowerCase()).toContain(`.${extension}`)
    const description = root.querySelector(`#${input.getAttribute('aria-describedby')}`)
    expect(description).toHaveTextContent('GLB/GLTF/OBJ+MTL/FBX/STL/PLY/DAE')

    const model = new File(['o model'], 'model.obj', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [model] } })
    expect(handlers.onModelFiles).toHaveBeenCalledWith([model])

    ui.setModelStatus?.('缺少必需 sidecar：geometry.bin', 'error')
    expect(view.getByRole('alert')).toHaveTextContent('geometry.bin')
  })

  it('创作语言控件复用统一 preset handler', () => {
    const { root, handlers } = mountUI()
    const view = within(root)

    fireEvent.change(view.getByRole('combobox', { name: '景别' }), { target: { value: 'close' } })
    fireEvent.change(view.getByRole('combobox', { name: '视角' }), { target: { value: 'side' } })
    fireEvent.change(view.getByRole('combobox', { name: '俯仰' }), { target: { value: 'high' } })
    fireEvent.change(view.getByRole('combobox', { name: '运镜方式' }), { target: { value: 'orbit' } })

    expect(vi.mocked(handlers.onShotPreset).mock.calls.map((call) => call[0])).toEqual(['close', 'side', 'high', 'orbit'])
  })

  it('显眼的使用教程按钮调用 guide.open', () => {
    const { root, handlers } = mountUI()

    fireEvent.click(within(root).getByRole('button', { name: '使用教程' }))

    expect(handlers.onGuide).toHaveBeenCalledTimes(1)
  })
})
