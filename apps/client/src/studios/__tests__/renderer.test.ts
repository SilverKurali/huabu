import { beforeEach, describe, expect, it } from 'vitest'

import {
  DIRECTOR_RENDERER_LABEL,
  RENDERER_LABEL,
  readRendererPreference,
  rendererLabel,
  withFilmEmptyProject,
  withRendererFlag,
  writeRendererPreference,
} from '@/studios/host/renderer'

beforeEach(() => {
  localStorage.clear()
})

describe('渲染后端 URL', () => {
  it('auto 不改 URL', () => {
    expect(withRendererFlag('http://localhost:5173/studios/photocraft/studio.html', 'auto')).toBe(
      'http://localhost:5173/studios/photocraft/studio.html',
    )
  })

  it('webgl / cpu 以空值参数附加，且互斥', () => {
    const base = 'http://localhost:5173/studios/filmcraft/studio.html?empty'
    const webgl = withRendererFlag(base, 'webgl')
    expect(webgl).toContain('empty')
    expect(webgl).toContain('webgl=')
    expect(webgl).not.toContain('cpu=')

    const cpu = withRendererFlag(webgl, 'cpu')
    expect(cpu).toContain('cpu=')
    expect(cpu).not.toContain('webgl=')
  })

  it('切回 auto 时不带任何后端参数', () => {
    const withCpu = withRendererFlag('http://x/studio.html', 'cpu')
    expect(withCpu).toContain('cpu=')
    const back = withRendererFlag('http://x/studio.html', 'auto')
    expect(back).toBe('http://x/studio.html')
  })
})

describe('视频台入口参数', () => {
  it('只带 empty 跳过 demo，不丢弃自动保存（无 norecover/fresh）', () => {
    const url = withFilmEmptyProject('http://localhost:5173/studios/filmcraft/studio.html')
    expect(url).toContain('empty')
    expect(url).not.toContain('norecover')
    expect(url).not.toContain('fresh')
  })

  it('保留原有查询参数（如渲染后端 webgl）', () => {
    const url = withFilmEmptyProject('http://localhost:5173/studios/filmcraft/studio.html?webgl')
    expect(url).toContain('empty')
    expect(url).toContain('webgl')
    expect(url).not.toContain('norecover')
    expect(url).not.toContain('fresh')
  })
})

describe('渲染后端偏好', () => {
  it('默认 auto，写入后可读回，按 kind 分开存', () => {
    expect(readRendererPreference('photo')).toBe('auto')
    writeRendererPreference('photo', 'cpu')
    expect(readRendererPreference('photo')).toBe('cpu')
    expect(readRendererPreference('film')).toBe('auto')
  })

  it('存储里是脏数据时退回 auto', () => {
    localStorage.setItem('huabu.studio.photo.renderer', 'vulkan')
    expect(readRendererPreference('photo')).toBe('auto')
  })

  it('Photo/Film 保留上游标签，director 使用真实 WebGL2 / CPU 软件标签', () => {
    expect(RENDERER_LABEL.auto).toContain('WebGPU')
    expect(RENDERER_LABEL.webgl).toContain('WebGL2')
    expect(RENDERER_LABEL.cpu).toContain('CPU')
    expect(rendererLabel('photo', 'auto')).toBe(RENDERER_LABEL.auto)
    expect(rendererLabel('film', 'auto')).toBe(RENDERER_LABEL.auto)
    expect(rendererLabel('director3d', 'auto')).toBe(DIRECTOR_RENDERER_LABEL.auto)
    expect(DIRECTOR_RENDERER_LABEL.auto).toContain('WebGL2')
    expect(DIRECTOR_RENDERER_LABEL.auto).toContain('CPU')
    expect(DIRECTOR_RENDERER_LABEL.webgl).toContain('GPU')
    expect(DIRECTOR_RENDERER_LABEL.cpu).toContain('Canvas2D')
    expect(Object.values(DIRECTOR_RENDERER_LABEL).join(' ')).not.toContain('WebGPU')
  })
})
