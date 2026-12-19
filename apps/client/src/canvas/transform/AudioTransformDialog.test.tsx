import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { CanvasNode } from '@/store/canvas'

import AudioTransformDialog from './AudioTransformDialog'

const source: CanvasNode = {
  id: 'audio-1',
  type: 'audio',
  position: { x: 0, y: 0 },
  data: { kind: 'audio', title: '音频', status: 'succeeded', assetId: 'asset-1' },
}

describe('音频裁剪/变速弹窗承载', () => {
  it('从打开起挂在 body 上，不留在 transform 与裁切宿主中', () => {
    const host = document.createElement('div')
    host.style.transform = 'scale(0.5)'
    host.style.overflow = 'hidden'
    document.body.appendChild(host)
    const view = render(
      <AudioTransformDialog source={source} onClose={() => {}} />,
      { container: host },
    )

    try {
      const dialog = screen.getByRole('dialog', { name: '音频裁剪/变速' })
      expect(host.contains(dialog)).toBe(false)
      expect(dialog.parentElement).toBe(document.body)
    } finally {
      view.unmount()
      host.remove()
    }
  })
})
