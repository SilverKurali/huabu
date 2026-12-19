import { ReactFlowProvider } from '@xyflow/react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { openStudio } from '@/studios/session'
import { useCanvasStore } from '@/store/canvas'

import { SidePanel } from './SidePanel'

vi.mock('./AgentPanel', () => ({ AgentPanel: () => <div>对话内容</div> }))
vi.mock('@/studios/session', () => ({ openStudio: vi.fn() }))

beforeEach(() => {
  vi.mocked(openStudio).mockReset()
  useCanvasStore.setState({
    nodes: [
      { id: 'n1', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: '文案节点', status: 'idle' } },
    ],
    edges: [],
    groups: [{ id: 'g1', name: '第一组', x: 0, y: 0, w: 400, h: 300, memberIds: ['n1'] }],
  })
})
afterEach(() => { cleanup(); vi.useRealTimers() })
function collapse() {
  render(<ReactFlowProvider><SidePanel /></ReactFlowProvider>)
  fireEvent.click(screen.getByTitle('收起侧栏'))
  return screen.getByTitle('展开侧栏')
}
it('右侧边缘短暂停留才显示展开入口，离开则取消', () => {
  vi.useFakeTimers()
  const button = collapse()
  const edge = button.parentElement!
  fireEvent.mouseEnter(edge)
  expect(button).toHaveStyle({ opacity: '0' })
  act(() => vi.advanceTimersByTime(200))
  expect(button).toHaveStyle({ opacity: '1' })
  fireEvent.mouseLeave(edge)
  fireEvent.mouseEnter(edge)
  fireEvent.mouseLeave(edge)
  act(() => vi.advanceTimersByTime(200))
  expect(button).toHaveStyle({ opacity: '0' })
})
it('键盘聚焦展开入口时立即显示并可打开侧栏', () => {
  const button = collapse()
  fireEvent.focus(button)
  expect(button).toHaveStyle({ opacity: '1' })
  fireEvent.click(button)
  expect(screen.queryByTitle('展开侧栏')).not.toBeInTheDocument()
  expect(screen.getByTitle('收起侧栏')).toBeInTheDocument()
})

it('收起后保留面板最终变换状态与 inert，不依赖宽度过渡结束事件', () => {
  const { container } = render(<ReactFlowProvider><SidePanel /></ReactFlowProvider>)
  const panel = container.querySelector('aside')!
  expect(panel).toHaveClass('sp-shell')
  expect(panel).toHaveAttribute('data-collapsed', 'false')

  fireEvent.click(screen.getByTitle('收起侧栏'))

  expect(panel).toHaveAttribute('data-collapsed', 'true')
  expect(panel).toHaveAttribute('inert', '')
  expect(panel.getAttribute('style') ?? '').not.toContain('width 240ms')
})

function mountPanel() {
  render(<ReactFlowProvider><SidePanel /></ReactFlowProvider>)
}

function outline() {
  mountPanel()
  fireEvent.click(screen.getByRole('button', { name: '大纲' }))
}

it('两个真实入口带当前选中语义；切换到大纲会卸载助手（保持原挂载合同）', () => {
  mountPanel()
  const agentTab = screen.getByRole('button', { name: '对话' })
  const outlineTab = screen.getByRole('button', { name: '大纲' })
  expect(agentTab).toHaveAttribute('aria-pressed', 'true')
  expect(outlineTab).toHaveAttribute('aria-pressed', 'false')
  expect(screen.getByText('对话内容')).toBeInTheDocument()

  fireEvent.click(outlineTab)
  expect(outlineTab).toHaveAttribute('aria-pressed', 'true')
  expect(agentTab).toHaveAttribute('aria-pressed', 'false')
  expect(screen.queryByText('对话内容')).toBeNull()
})

it('图像/视频编辑台入口仍然可达', () => {
  mountPanel()
  fireEvent.click(screen.getByTestId('sidepanel-open-photo'))
  expect(openStudio).toHaveBeenCalledWith('photo')
  fireEvent.click(screen.getByTestId('sidepanel-open-film'))
  expect(openStudio).toHaveBeenCalledWith('film')
})

it('大纲沿用真实分组与数量', () => {
  outline()
  expect(screen.getByText('分组（1）')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /^第一组/ })).toBeInTheDocument()
  expect(screen.getByText('文案节点')).toBeInTheDocument()
  expect(screen.getByText('未分组（0）')).toBeInTheDocument()
})

it('节点可按标题或 ID 搜索，点击后只定位并选中目标', () => {
  useCanvasStore.setState({
    nodes: [
      ...useCanvasStore.getState().nodes,
      { id: 'node-poster', type: 'image', position: { x: 600, y: 200 }, data: { kind: 'image', title: '海报 Output', status: 'idle' } },
    ],
  })
  outline()

  const search = screen.getByRole('textbox', { name: '搜索节点' })
  fireEvent.change(search, { target: { value: '  output  ' } })
  expect(screen.getByText('搜索结果（1）')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /海报 Output/ }))

  const selected = useCanvasStore.getState().nodes.filter((node) => node.selected)
  expect(selected.map((node) => node.id)).toEqual(['node-poster'])

  fireEvent.change(search, { target: { value: 'node-poster' } })
  expect(screen.getByRole('button', { name: /海报 Output/ })).toBeInTheDocument()
  fireEvent.change(search, { target: { value: '不存在' } })
  expect(screen.getByText('没有匹配的节点，试试标题中的其它关键词或节点 ID。')).toBeInTheDocument()
  fireEvent.keyDown(search, { key: 'Escape' })
  expect(screen.getByText('分组（1）')).toBeInTheDocument()
})

it('重命名按 Esc 取消：不写回分组名', () => {
  const rename = vi.spyOn(useCanvasStore.getState(), 'renameGroup')
  outline()

  fireEvent.click(screen.getByRole('button', { name: '重命名分组 第一组' }))
  const input = document.querySelector('.sp-rename') as HTMLInputElement
  expect(input).not.toBeNull()
  fireEvent.change(input, { target: { value: '改坏的名字' } })
  fireEvent.keyDown(input, { key: 'Escape' })

  expect(document.querySelector('.sp-rename')).toBeNull()
  expect(rename).not.toHaveBeenCalled()
  expect(screen.getByText('第一组')).toBeInTheDocument()
})

it('删除分组仍调用原动作（浏览器里不实际点）', () => {
  const remove = vi.spyOn(useCanvasStore.getState(), 'removeGroup')
  outline()

  fireEvent.click(screen.getByRole('button', { name: '删除分组 第一组' }))
  expect(remove).toHaveBeenCalledWith('g1')
})

it('大纲节点行带类型图标，点整行定位到该节点', () => {
  useCanvasStore.setState({
    nodes: [
      { id: 'n1', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: '文案节点', status: 'idle' } },
      { id: 'n2', type: 'image', position: { x: 900, y: 600 }, data: { kind: 'image', title: '海报节点', status: 'succeeded' } },
    ],
    groups: [],
  })
  outline()

  const row = screen.getByRole('button', { name: /文案节点/ })
  // 类型图标（装饰）+ 读屏用的类型名都在行里
  expect(row.querySelector('.sp-node-icon svg')).not.toBeNull()
  expect(row.querySelector('.sp-node-kind')).toHaveTextContent('文本')
  expect(row).toHaveAttribute('title', '定位到 文案节点（文本）')

  fireEvent.click(row)
  const selected = useCanvasStore.getState().nodes.filter((node) => node.selected)
  expect(selected.map((node) => node.id)).toEqual(['n1'])
})

it('状态徽标只说真实状态：待生成不显，生成中/已生成/生成失败按状态出现', () => {
  useCanvasStore.setState({
    nodes: [
      { id: 'idle', type: 'text', position: { x: 0, y: 0 }, data: { kind: 'text', title: '待生成节点', status: 'idle' } },
      { id: 'run', type: 'image', position: { x: 400, y: 0 }, data: { kind: 'image', title: '生成中节点', status: 'running' } },
      { id: 'ok', type: 'video', position: { x: 800, y: 0 }, data: { kind: 'video', title: '已完成节点', status: 'succeeded' } },
      { id: 'bad', type: 'audio', position: { x: 1200, y: 0 }, data: { kind: 'audio', title: '失败节点', status: 'failed' } },
    ],
    groups: [],
  })
  outline()

  const idle = screen.getByRole('button', { name: /待生成节点/ })
  expect(idle.querySelector('.sp-badge')).toBeNull()

  const running = screen.getByRole('button', { name: /生成中节点/ })
  expect(running.querySelector('.sp-badge')).toHaveTextContent('生成中')
  expect(running.querySelector('.sp-badge')).toHaveAttribute('data-tone', 'running')

  expect(screen.getByRole('button', { name: /已完成节点/ })).toHaveTextContent('已生成')
  const bad = screen.getByRole('button', { name: /失败节点/ })
  expect(bad.querySelector('.sp-badge')).toHaveTextContent('生成失败')
  expect(bad.querySelector('.sp-badge')).toHaveAttribute('data-tone', 'failed')
})

it('分组里的成员行同样可点定位，页签与建组入口都还在', () => {
  outline()
  const member = screen.getByRole('button', { name: /文案节点/ })
  expect(member).toHaveClass('sp-node')
  expect(member.querySelector('.sp-node-icon')).not.toBeNull()
  fireEvent.click(member)
  expect(useCanvasStore.getState().nodes.filter((n) => n.selected).map((n) => n.id)).toEqual(['n1'])
  // 对话 / 大纲两个页签都还在（不删能力）；已有分组时给的是分组自身操作
  expect(screen.getByRole('button', { name: '对话' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '大纲' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '重命名分组 第一组' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '删除分组 第一组' })).toBeInTheDocument()
})
