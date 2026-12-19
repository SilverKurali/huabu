import { useEffect, useRef, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FormDialog, ShareLayerContext } from './FormDialog'

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

function TextHarness({
  onSubmit,
  validate,
}: {
  onSubmit: (value: string) => void | Promise<void>
  validate?: (value: string) => string | null
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开重命名</button>
      <button type="button">背景操作</button>
      {open && (
        <FormDialog
          mode="text"
          title="重命名素材"
          description="只修改显示名，原文件不变"
          label="素材名"
          initialValue="旧封面.png"
          confirmLabel="保存"
          busyLabel="保存中…"
          errorFallback="重命名失败"
          validate={validate}
          onSubmit={onSubmit}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function ShareHarness() {
  const shareRef = useRef<HTMLDialogElement>(null)
  const [shareEl, setShareEl] = useState<HTMLDialogElement | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    shareRef.current?.showModal()
  }, [])
  return (
    <dialog
      ref={(el) => {
        shareRef.current = el
        setShareEl((current) => (current === el ? current : el))
      }}
      data-dialog-inert-exempt="true"
      aria-label="公开分享"
    >
      <ShareLayerContext.Provider value={shareEl}>
        <button type="button" onClick={() => setOpen(true)}>打开举报</button>
        {open && (
          <FormDialog
            mode="text"
            title="举报项目"
            label="举报原因"
            onSubmit={() => {}}
            onClose={() => setOpen(false)}
          />
        )}
      </ShareLayerContext.Provider>
    </dialog>
  )
}

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('FormDialog', () => {
  it('text：关联标题/说明/label，portal 隔离背景，重渲染保留草稿并归还焦点', () => {
    const onSubmit = vi.fn()
    const view = render(<TextHarness onSubmit={onSubmit} validate={(value) => value.trim() ? null : '素材名不能为空'} />)
    const trigger = screen.getByRole('button', { name: '打开重命名' })
    const background = screen.getByRole('button', { name: '背景操作' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog', { name: '重命名素材' })
    const input = screen.getByRole('textbox', { name: '素材名' })
    expect(dialog).toHaveAccessibleDescription('只修改显示名，原文件不变')
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(background.closest('[inert]')).not.toBeNull()
    expect(dialog.closest('[inert]')).toBeNull()
    expect(input).toHaveFocus()
    expect(input).toHaveValue('旧封面.png')

    fireEvent.change(input, { target: { value: '未保存的新名字' } })
    view.rerender(<TextHarness onSubmit={onSubmit} validate={(value) => value.trim() ? null : '素材名不能为空'} />)
    expect(input).toHaveValue('未保存的新名字')
    expect(input).toHaveFocus()

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '重命名素材' })).toBeNull()
    expect(trigger).toHaveFocus()
    expect(background.closest('[inert]')).toBeNull()
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('text：校验错误通过关联的 live region 播报，不丢草稿也不提交', () => {
    const onSubmit = vi.fn()
    render(<TextHarness onSubmit={onSubmit} validate={(value) => value.trim() ? null : '素材名不能为空'} />)
    fireEvent.click(screen.getByRole('button', { name: '打开重命名' }))
    const input = screen.getByRole('textbox', { name: '素材名' })
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    const error = screen.getByRole('alert')
    expect(error).toHaveTextContent('素材名不能为空')
    expect(error).toHaveAttribute('aria-live', 'assertive')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input.getAttribute('aria-describedby')).toContain(error.id)
    expect(input).toHaveValue('   ')
    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('text：异步 busy 防重复与 Esc，失败保留真实错误和草稿', async () => {
    const pending = deferred<void>()
    const onSubmit = vi.fn(() => pending.promise)
    render(<TextHarness onSubmit={onSubmit} />)
    const trigger = screen.getByRole('button', { name: '打开重命名' })
    trigger.focus()
    fireEvent.click(trigger)
    const input = screen.getByRole('textbox', { name: '素材名' })
    fireEvent.change(input, { target: { value: '失败也不能丢' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    const dialog = screen.getByRole('dialog', { name: '重命名素材' })
    expect(dialog).toHaveAttribute('aria-busy', 'true')
    expect(input).toBeDisabled()
    expect(screen.getByRole('button', { name: '保存中…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '取消' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '保存中…' }))
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(onSubmit).toHaveBeenCalledWith('失败也不能丢')
    expect(dialog).toBeInTheDocument()

    await act(async () => {
      pending.reject(new Error('服务端：名称已被占用'))
      await Promise.resolve()
    })
    expect(screen.getByRole('alert')).toHaveTextContent('服务端：名称已被占用')
    expect(input).toHaveValue('失败也不能丢')
    expect(dialog).toHaveAttribute('aria-busy', 'false')

    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog', { name: '重命名素材' })).toBeNull()
    expect(trigger).toHaveFocus()
  })

  it('失败后焦点收回面板（busy 失焦也能继续 Esc/Tab），空原文退回兜底文案', async () => {
    const onSubmit = vi.fn(async () => { throw new Error('') })
    render(<TextHarness onSubmit={onSubmit} />)
    const trigger = screen.getByRole('button', { name: '打开重命名' })
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await act(async () => { await Promise.resolve() })

    expect(screen.getByRole('alert')).toHaveTextContent('重命名失败')
    expect(screen.getByRole('dialog', { name: '重命名素材' })).toHaveFocus()

    // 焦点在面板上时 Esc 仍能关闭，不会因为提交键 disabled 而失效
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '重命名素材' })).toBeNull()
  })

  it('rating：提供五个原生星级单选，校验后提交数字', async () => {
    const onSubmit = vi.fn()
    const onClose = vi.fn()
    render(
      <FormDialog
        mode="rating"
        title="评价产物"
        label="产物评分"
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )
    expect(screen.getByRole('group', { name: '产物评分' })).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(5)
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(screen.getByRole('alert')).toHaveTextContent('分数需要是 1–5 的整数')
    expect(onSubmit).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('radio', { name: '4 星' }))
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith(4))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('confirm：取消不提交，确认成功后关闭', async () => {
    const onSubmit = vi.fn()
    const onClose = vi.fn()
    render(
      <FormDialog
        mode="confirm"
        title="确认删除"
        description="此操作不可撤销"
        confirmLabel="删除"
        onSubmit={onSubmit}
        onClose={onClose}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onSubmit).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '删除' }))
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1))
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('alert：只有确认动作', async () => {
    const onClose = vi.fn()
    render(<FormDialog mode="alert" title="操作结果" description="已经完成" onClose={onClose} />)
    expect(screen.getByRole('alertdialog', { name: '操作结果' })).toHaveAccessibleDescription('已经完成')
    expect(screen.queryByRole('button', { name: '取消' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1))
  })

  it('alert：异步动作失败时也通过 live region 显示真实错误', async () => {
    render(
      <FormDialog
        mode="alert"
        title="操作结果"
        onSubmit={() => Promise.reject(new Error('操作失败的真实原因'))}
        onClose={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '知道了' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('操作失败的真实原因')
  })

  it('原生分享层内打开时 portal 留在分享层，字段可聚焦且 Esc 只关闭表单', () => {
    render(<ShareHarness />)
    const share = screen.getByRole('dialog', { name: '公开分享', hidden: true })
    const trigger = screen.getByRole('button', { name: '打开举报' })
    trigger.focus()
    fireEvent.click(trigger)

    const dialog = screen.getByRole('dialog', { name: '举报项目' })
    const input = screen.getByRole('textbox', { name: '举报原因' })
    expect(share.contains(dialog)).toBe(true)
    expect(input).toHaveFocus()
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.queryByRole('dialog', { name: '举报项目' })).toBeNull()
    expect(share).toBeInTheDocument()
    expect((share as HTMLDialogElement).open).toBe(true)
    expect(trigger).toHaveFocus()
  })
})
