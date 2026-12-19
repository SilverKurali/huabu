import { render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { StudioExportArtifact, StudioHostProps, StudioSeed } from '@/studios/types'

/**
 * StudioLauncher 是接线方唯一要碰的组件：它把「画布素材 id」翻成「工作台会话」。
 * 这里断言它不会把 URL/token 传给工作台，只传页面内 Blob，且原 asset id 只作为派生关系。
 */
const photoProps: StudioHostProps[] = []
const filmProps: StudioHostProps[] = []

vi.mock('@/studios/photocraft/PhotoStudio', () => ({
  PhotoStudio: (props: StudioHostProps) => {
    photoProps.push(props)
    return <div data-testid="photo-studio" />
  },
}))
vi.mock('@/studios/filmcraft/FilmStudio', () => ({
  FilmStudio: (props: StudioHostProps) => {
    filmProps.push(props)
    return <div data-testid="film-studio" />
  },
}))

const { StudioLauncher } = await import('@/studios/host/StudioLauncher')

function lastSeeds(props: StudioHostProps[]): StudioSeed[] {
  return props[props.length - 1]!.seeds ?? []
}

describe('StudioLauncher', () => {
  it('取回 Blob 后把种子送进图像台，原 asset id 只作为来源标记', async () => {
    photoProps.length = 0
    const blob = new Blob(['pixels'], { type: 'image/png' })
    render(
      <StudioLauncher
        kind="photo"
        asset={{ assetId: 'asset-1', name: '海报.png', mime: 'image/png' }}
        loadAssetBlob={async () => blob}
        onExported={async (_a: StudioExportArtifact) => ({ ok: true })}
        onClose={() => {}}
      />,
    )
    await waitFor(() => expect(screen.getByTestId('photo-studio')).toBeInTheDocument())
    const seeds = lastSeeds(photoProps)
    expect(seeds).toHaveLength(1)
    expect(seeds[0]!.file.blob).toBe(blob)
    expect(seeds[0]!.file.name).toBe('海报.png')
    expect(seeds[0]!.sourceAssetId).toBe('asset-1')
    // 不把任何 URL 带进 iframe：种子只有 blob/name/type
    expect(Object.keys(seeds[0]!.file).sort()).toEqual(['blob', 'name', 'type'])
  })

  it('视频台用 kind=film，并把额外素材一起带上', async () => {
    filmProps.length = 0
    const extra: StudioSeed = {
      file: { blob: new Blob(['2'], { type: 'video/mp4' }), name: 'b.mp4', type: 'video/mp4' },
      sourceAssetId: 'asset-extra',
    }
    render(
      <StudioLauncher
        kind="film"
        asset={{ assetId: 'asset-2' }}
        extraSeeds={[extra]}
        loadAssetBlob={async () => ({ blob: new Blob(['1'], { type: 'video/mp4' }), mime: 'video/mp4' })}
        onExported={async (_a: StudioExportArtifact) => ({ ok: true })}
        onClose={() => {}}
      />,
    )
    await waitFor(() => expect(screen.getByTestId('film-studio')).toBeInTheDocument())
    const seeds = lastSeeds(filmProps)
    expect(seeds).toHaveLength(2)
    expect(seeds[1]!.sourceAssetId).toBe('asset-extra')
  })

  it('取素材失败时明确报错并可返回画布，不渲染工作台', async () => {
    let closed = 0
    render(
      <StudioLauncher
        kind="photo"
        asset={{ assetId: 'asset-3' }}
        loadAssetBlob={async () => {
          throw new Error('403')
        }}
        onExported={async (_a: StudioExportArtifact) => ({ ok: true })}
        onClose={() => {
          closed += 1
        }}
      />,
    )
    await waitFor(() => expect(screen.getByRole('alert')).toBeInTheDocument())
    expect(screen.getByText(/素材加载失败：403/)).toBeInTheDocument()
    screen.getByText('返回画布').click()
    expect(closed).toBe(1)
  })
})
