import { describe, expect, it, vi } from 'vitest'

import {
  STUDIO_EXPORT_SAVED_EVENT,
  emitStudioExportSaved,
  onStudioExportSaved,
  type StudioExportSavedDetail,
} from '@/studios/sync'

describe('sync 事件总线', () => {
  it('emitStudioExportSaved 派发带 detail 的 CustomEvent', () => {
    const listener = vi.fn()
    window.addEventListener(STUDIO_EXPORT_SAVED_EVENT, listener)
    const detail: StudioExportSavedDetail = {
      assetId: 'a1',
      nodeId: 'n1',
      format: 'png',
      studio: 'photo',
    }
    emitStudioExportSaved(detail)
    expect(listener).toHaveBeenCalledTimes(1)
    const event = listener.mock.calls[0][0] as CustomEvent<StudioExportSavedDetail>
    expect(event.detail).toEqual(detail)
    window.removeEventListener(STUDIO_EXPORT_SAVED_EVENT, listener)
  })

  it('onStudioExportSaved 订阅并返回取消函数', () => {
    const handler = vi.fn()
    const unsubscribe = onStudioExportSaved(handler)
    emitStudioExportSaved({ assetId: 'a', nodeId: 'n', format: 'mp4', studio: 'film' })
    expect(handler).toHaveBeenCalledTimes(1)
    unsubscribe()
    emitStudioExportSaved({ assetId: 'b', nodeId: 'm', format: 'mp4', studio: 'film' })
    expect(handler).toHaveBeenCalledTimes(1)
  })

  it('事件不带合法 detail 时不回调', () => {
    const handler = vi.fn()
    const unsubscribe = onStudioExportSaved(handler)
    window.dispatchEvent(new Event(STUDIO_EXPORT_SAVED_EVENT))
    expect(handler).not.toHaveBeenCalled()
    unsubscribe()
  })
})
