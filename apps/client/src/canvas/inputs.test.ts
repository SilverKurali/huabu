import { beforeEach, expect, it } from 'vitest'
import type { CanvasNode } from '@/store/canvas'
import { collectInputs, collectInputsFromData } from './inputs'
import { resetNodeFailures, setNodeFailure } from './nodeFailure'

const at = (id: string, data: CanvasNode['data']): CanvasNode => ({ id, position: { x: 0, y: 0 }, data })

beforeEach(() => {
  resetNodeFailures()
})

it('转写手动换音频时只使用选中的音频，不再叠加上游', () => {
  const nodes: CanvasNode[] = [
    { id: 'audio', position: { x: 0, y: 0 }, data: { kind: 'audio', title: 'A', status: 'failed', assetId: 'audio-A' } },
    { id: 'transcribe', position: { x: 0, y: 0 }, data: { kind: 'transcribe', title: '转写', status: 'idle', refAssetIds: ['audio-B'] } },
  ]
  const inputs = collectInputs('transcribe', nodes, [{ id: 'e', source: 'audio', target: 'transcribe' }])
  expect(inputs.referenceIds).toEqual(['audio-B'])
  expect(inputs.errors).toEqual([])
})

it('转写没有手动选音频时仍然使用上游音频', () => {
  const nodes = [
    at('audio', { kind: 'audio', title: 'A', status: 'succeeded', assetId: 'audio-A' }),
    at('transcribe', { kind: 'transcribe', title: '转写', status: 'idle' }),
  ]
  const inputs = collectInputs('transcribe', nodes, [{ id: 'e', source: 'audio', target: 'transcribe' }])
  expect(inputs.referenceIds).toEqual(['audio-A'])
  expect(inputs.errors).toEqual([])
})

it('下游只使用当前选中的历史版本，最近失败但有产物仍可继续', () => {
  const nodes = [
    at('image', {
      kind: 'image', title: '上游图', status: 'failed', assetId: 'asset-v1',
      resultVersions: [{ assetId: 'asset-v1' }, { assetId: 'asset-v2' }],
    }),
    at('video', { kind: 'video', title: '目标', status: 'idle' }),
  ]
  const inputs = collectInputs('video', nodes, [{ id: 'e', source: 'image', target: 'video' }])
  expect(inputs.referenceIds).toEqual(['asset-v1'])
  expect(inputs.errors).toEqual([])
  expect(inputs.connections[0].assetId).toBe('asset-v1')
})

it('queued/running 即使保留历史产物也仍等待上游完成', () => {
  for (const status of ['queued', 'running'] as const) {
    const nodes = [
      at('image', {
        kind: 'image', title: '上游图', status, assetId: 'asset-v1',
        resultVersions: [{ assetId: 'asset-v1' }],
      }),
      at('video', { kind: 'video', title: '目标', status: 'idle' }),
    ]
    const inputs = collectInputs('video', nodes, [{ id: 'e', source: 'image', target: 'video' }])
    expect(inputs.referenceIds).toEqual([])
    expect(inputs.errors).toEqual(['上游图：等待上游生成完成'])
  }
})

it('服务端只接受一份音频：即使旧数据里存了多份也只提交第一份', () => {
  const nodes = [at('transcribe', { kind: 'transcribe', title: '转写', status: 'idle', refAssetIds: ['audio-B', 'audio-C'] })]
  expect(collectInputs('transcribe', nodes, []).referenceIds).toEqual(['audio-B'])
})

it('图片节点的手动参考图仍与上游图片合并去重', () => {
  const nodes = [
    at('image', { kind: 'image', title: '上游图', status: 'succeeded', assetId: 'img-upstream' }),
    at('image2', { kind: 'image', title: '目标', status: 'idle', refAssetIds: ['img-manual', 'img-upstream'] }),
  ]
  const inputs = collectInputs('image2', nodes, [{ id: 'e', source: 'image', target: 'image2' }])
  expect(inputs.referenceIds).toEqual(['img-upstream', 'img-manual'])
  expect(inputs.errors).toEqual([])
})

it('窄输入 helper 保留手动引用合并去重与失败历史产物语义', () => {
  const sourceData: CanvasNode['data'] = {
    kind: 'image', title: '上游图', status: 'failed', assetId: 'img-upstream',
  }
  const targetData: CanvasNode['data'] = {
    kind: 'image', title: '目标', status: 'idle', refAssetIds: ['img-manual', 'img-upstream'],
  }
  const edges = [{ id: 'e', source: 'image', target: 'image2' }]
  expect(collectInputsFromData('image2', targetData, [sourceData], edges)).toEqual(
    collectInputs('image2', [at('image', sourceData), at('image2', targetData)], edges),
  )
})

/**
 * 上游失败的建议按原因分类：最常见的失败是"排队满了，等几分钟再点一次"，
 * 这时候让用户去"先重新生成"是把人往错误的方向推。
 */
it('上游失败但没有已知原因时，给中性建议', () => {
  const nodes = [
    at('image', { kind: 'image', title: 'A', status: 'failed' }),
    at('video', { kind: 'video', title: 'B', status: 'idle' }),
  ]
  const inputs = collectInputs('video', nodes, [{ id: 'e', source: 'image', target: 'video' }])
  // `collectInputs` 的 error 带源节点标题前缀（用户要能在节点堆里认出是哪一条）
  expect(inputs.errors).toEqual(['A：上游失败，可以再试一次；反复失败请找管理员'])
})

it('上游失败原因是"排队已满"时，建议等一会再试而不是改配置', () => {
  setNodeFailure('image', { code: 'video_queue_full' })
  const nodes = [
    at('image', { kind: 'image', title: 'A', status: 'failed' }),
    at('video', { kind: 'video', title: 'B', status: 'idle' }),
  ]
  const inputs = collectInputs('video', nodes, [{ id: 'e', source: 'image', target: 'video' }])
  expect(inputs.errors).toEqual(['A：上游失败，等一会再点一次即可'])
})

it('上游失败原因是"密钥失效"时，建议先改配置而不是重试', () => {
  setNodeFailure('image', { message: 'invalid api key' })
  const nodes = [
    at('image', { kind: 'image', title: 'A', status: 'failed' }),
    at('video', { kind: 'video', title: 'B', status: 'idle' }),
  ]
  const inputs = collectInputs('video', nodes, [{ id: 'e', source: 'image', target: 'video' }])
  expect(inputs.errors).toEqual(['A：上游失败，先改配置或换模型'])
})
