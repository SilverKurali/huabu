import { describe, expect, it } from 'vitest'

import type { ModelDto } from '@/api/client'

import {
  GUIDED_TEMPLATES,
  findGuidedTemplate,
  planGuided,
  type GuidedForm,
} from './templateSpecs'

const imageModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'img-1',
  provider: 'p1',
  display_name: '图片模型',
  kind: 'image',
  credit_rate: 120,
  supports_reference: true,
  is_free: false,
  ...patch,
})

const videoModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'vid-1',
  provider: 'p1',
  display_name: '视频模型',
  kind: 'video',
  credit_rate: 60,
  supports_reference: true,
  is_free: false,
  ...patch,
})

const textModel = (patch: Partial<ModelDto> = {}): ModelDto => ({
  id: 'txt-1',
  provider: 'p1',
  display_name: '文本模型',
  kind: 'text',
  credit_rate: 5,
  supports_reference: false,
  is_free: false,
  ...patch,
})

const form = (patch: Partial<GuidedForm> = {}): GuidedForm => ({
  texts: {},
  ...patch,
})

const productForm = (patch: Partial<GuidedForm> = {}): GuidedForm => form({
  texts: { productName: '便携咖啡机', sellingPoint: '30 秒出一杯', style: '' },
  assetId: 'asset-product',
  modelId: 'img-1',
  ...patch,
})

describe('引导模板目录', () => {
  it('只包含新三条，顺序固定，旧基础模板不受影响', () => {
    expect(GUIDED_TEMPLATES.map((t) => t.id)).toEqual([
      'product-photo',
      'image-to-video',
      'copy-to-image',
    ])
    expect(findGuidedTemplate('product-photo')?.name).toBe('商品图')
    expect(findGuidedTemplate('image-to-video')?.name).toBe('参考图生视频')
    expect(findGuidedTemplate('copy-to-image')?.name).toBe('文案配图')
    // 不认识的 id 返回 undefined，不抛异常
    expect(findGuidedTemplate('text-image' as never)).toBeUndefined()
  })

  it('字段元数据带必填、上限与多行标记，供弹窗直接渲染', () => {
    const product = findGuidedTemplate('product-photo')!
    expect(product.fields.map((f) => [f.id, f.required, f.maxLength])).toEqual([
      ['productName', true, 60],
      ['sellingPoint', false, 120],
      ['style', false, 80],
    ])
    const copy = findGuidedTemplate('copy-to-image')!
    expect(copy.fields).toHaveLength(1)
    expect(copy.fields[0]).toMatchObject({ id: 'copy', required: true, maxLength: 600, multiline: true })
    expect(copy.hasPolish).toBe(true)
    expect(findGuidedTemplate('product-photo')!.needsAsset).toBe(true)
    expect(findGuidedTemplate('copy-to-image')!.needsAsset).toBe(false)
  })
})

describe('商品图计划', () => {
  it('单个图片节点：显式模型 + 参考素材，prompt 含商品名/卖点/风格', () => {
    const plan = planGuided('product-photo', productForm(), [imageModel()])
    expect(plan.ok).toBe(true)
    expect(plan.blockers).toEqual([])
    expect(plan.nodes).toHaveLength(1)
    const node = plan.nodes[0]
    expect(node.kind).toBe('image')
    expect(node.title).toBe('场景主图')
    expect(node.modelId).toBe('img-1')
    expect(node.refAssetIds).toEqual(['asset-product'])
    expect(node.prompt).toContain('商品：便携咖啡机')
    expect(node.prompt).toContain('卖点：30 秒出一杯')
    expect(node.prompt).toContain('风格：纯净背景、柔和棚拍光、电商主图')
    expect(node.prompt).toContain('要求：保持商品外形、颜色与包装文字不变，只重构背景与光线；输出 1:1 电商主图。')
    // 单节点，没有连线、没有 asset_id 语义
    expect(plan.links).toEqual([])
    expect(node).not.toHaveProperty('assetId')
  })

  it('空的卖点整行省略，风格回落默认值', () => {
    const plan = planGuided('product-photo', productForm({
      texts: { productName: ' 便携咖啡机 ', sellingPoint: '   ', style: '' },
    }), [imageModel()])
    expect(plan.ok).toBe(true)
    const prompt = plan.nodes[0].prompt
    expect(prompt).toContain('商品：便携咖啡机')
    expect(prompt).not.toContain('卖点：')
    expect(prompt).toContain('风格：纯净背景、柔和棚拍光、电商主图')
  })

  it('自定义风格替换默认值', () => {
    const plan = planGuided('product-photo', productForm({
      texts: { productName: '便携咖啡机', style: ' 户外露营、自然光 ' },
    }), [imageModel()])
    expect(plan.nodes[0].prompt).toContain('风格：户外露营、自然光')
    expect(plan.nodes[0].prompt).not.toContain('柔和棚拍光')
  })

  it('逐节点给出价格，价格取自所选模型', () => {
    const plan = planGuided('product-photo', productForm(), [imageModel()])
    expect(plan.prices).toHaveLength(1)
    expect(plan.prices[0]).toMatchObject({ title: '场景主图', modelId: 'img-1' })
    expect(plan.prices[0].note.label).toBe('120 付费积分/次')
    expect(plan.prices[0].note.tone).toBe('fixed')
  })

  it('免费模型按免费积分显示', () => {
    const plan = planGuided('product-photo', productForm(), [
      imageModel({ is_free: true, free_credit_rate: 2, credit_rate: 0 }),
    ])
    expect(plan.prices[0].note.tone).toBe('free')
    expect(plan.prices[0].note.label).toBe('2 免费积分/次')
  })
})

describe('参考图生视频计划', () => {
  it('单个视频节点：显式模型 + 参考素材，prompt 含运动说明', () => {
    const plan = planGuided('image-to-video', form({
      texts: { motion: '镜头绕主体环绕半圈' },
      assetId: 'asset-ref',
      modelId: 'vid-1',
    }), [videoModel()])
    expect(plan.ok).toBe(true)
    expect(plan.nodes).toHaveLength(1)
    const node = plan.nodes[0]
    expect(node.kind).toBe('video')
    expect(node.title).toBe('生成视频')
    expect(node.modelId).toBe('vid-1')
    expect(node.refAssetIds).toEqual(['asset-ref'])
    expect(node.prompt).toBe('以参考图为第一帧，镜头绕主体环绕半圈；保持主体与构图一致，时长 5 秒，16:9。')
    expect(plan.links).toEqual([])
  })

  it('空的运动说明不塞默认运镜', () => {
    const plan = planGuided('image-to-video', form({
      assetId: 'asset-ref',
      modelId: 'vid-1',
    }), [videoModel()])
    expect(plan.nodes[0].prompt).toBe(
      '以参考图为第一帧；保持主体与构图一致，时长 5 秒，16:9。',
    )
  })

  it('视频模型不支持参考图时拦截', () => {
    const plan = planGuided('image-to-video', form({
      assetId: 'asset-ref',
      modelId: 'vid-1',
    }), [videoModel({ supports_reference: false })])
    expect(plan.ok).toBe(false)
    expect(plan.blockers).toContain('该模型不支持参考图，请更换模型')
    expect(plan.nodes).toEqual([])
  })
})

describe('文案配图计划', () => {
  it('默认单图片节点：prompt 直接是文案 + 画面要求，不要求参考图能力', () => {
    const plan = planGuided('copy-to-image', form({
      texts: { copy: '秋天的第一杯热可可' },
      modelId: 'img-1',
    }), [imageModel({ supports_reference: false })])
    expect(plan.ok).toBe(true)
    expect(plan.nodes).toHaveLength(1)
    const node = plan.nodes[0]
    expect(node.kind).toBe('image')
    expect(node.title).toBe('配图')
    expect(node.prompt).toBe(
      '秋天的第一杯热可可\n\n画面要求：按上面的文案画一张配图，主体清晰、构图留白、适合中文社媒封面。',
    )
    expect(node.refAssetIds).toBeUndefined()
    expect(plan.links).toEqual([])
    expect(plan.prices).toHaveLength(1)
  })

  it('开启润色：文本节点在前、图片节点在后，image.prompt 为空并有 0→1 连线', () => {
    const plan = planGuided('copy-to-image', form({
      texts: { copy: '秋天的第一杯热可可' },
      modelId: 'img-1',
      polish: { enabled: true, modelId: 'txt-1' },
    }), [imageModel({ supports_reference: false }), textModel()])
    expect(plan.ok).toBe(true)
    expect(plan.nodes.map((n) => n.kind)).toEqual(['text', 'image'])
    expect(plan.nodes[0].title).toBe('改写画面描述')
    expect(plan.nodes[0].modelId).toBe('txt-1')
    expect(plan.nodes[0].prompt).toBe(
      '把下面的文案改写成一句中文画面描述，只输出描述本身，不要解释：\n秋天的第一杯热可可',
    )
    expect(plan.nodes[1].title).toBe('配图')
    expect(plan.nodes[1].prompt).toBe('')
    expect(plan.nodes[1].modelId).toBe('img-1')
    expect(plan.links).toEqual([[0, 1]])
    // 两个生成节点，各自一条价格，不做合计
    expect(plan.prices.map((p) => p.title)).toEqual(['改写画面描述', '配图'])
    expect(plan.prices[0].note.label).toBe('预扣 5 付费积分')
  })

  it('润色关闭时忽略残留的 polish.modelId，仍是一条单节点计划', () => {
    const plan = planGuided('copy-to-image', form({
      texts: { copy: '秋天的第一杯热可可' },
      modelId: 'img-1',
      polish: { enabled: false, modelId: 'txt-1' },
    }), [imageModel({ supports_reference: false }), textModel()])
    expect(plan.ok).toBe(true)
    expect(plan.nodes).toHaveLength(1)
    expect(plan.prices).toHaveLength(1)
    expect(plan.links).toEqual([])
  })

  it('开启润色但没选文本模型时拦截', () => {
    const plan = planGuided('copy-to-image', form({
      texts: { copy: '秋天的第一杯热可可' },
      modelId: 'img-1',
      polish: { enabled: true },
    }), [imageModel({ supports_reference: false }), textModel()])
    expect(plan.ok).toBe(false)
    expect(plan.blockers).toContain('请选择用于改写文案的文本模型')
    expect(plan.nodes).toEqual([])
  })
})

describe('字段校验', () => {
  it('必填文案为空或全空白时拦截，并在 blocker 里点名', () => {
    const plan = planGuided('product-photo', productForm({ texts: { productName: '   ' } }), [imageModel()])
    expect(plan.ok).toBe(false)
    expect(plan.blockers).toContain('请填写商品名')
    expect(plan.nodes).toEqual([])

    const copy = planGuided('copy-to-image', form({ texts: { copy: '\n\t ' }, modelId: 'img-1' }), [imageModel()])
    expect(copy.blockers).toContain('请填写文案')
  })

  it('超长按 trim 后的长度判定，边界值放行', () => {
    const ok = planGuided('product-photo', productForm({
      texts: { productName: 'a'.repeat(60) + '   ' },
    }), [imageModel()])
    expect(ok.ok).toBe(true)

    const tooLong = planGuided('product-photo', productForm({
      texts: { productName: 'a'.repeat(61) },
    }), [imageModel()])
    expect(tooLong.ok).toBe(false)
    expect(tooLong.blockers).toContain('商品名不能超过 60 字')

    const copyTooLong = planGuided('copy-to-image', form({
      texts: { copy: 'b'.repeat(601) },
      modelId: 'img-1',
    }), [imageModel()])
    expect(copyTooLong.blockers).toContain('文案不能超过 600 字')
  })

  it('缺少必选素材时拦截', () => {
    const product = planGuided('product-photo', productForm({ assetId: undefined }), [imageModel()])
    expect(product.blockers).toContain('请选择商品原图')

    const video = planGuided('image-to-video', form({ modelId: 'vid-1' }), [videoModel()])
    expect(video.blockers).toContain('请选择参考图')
  })
})

describe('模型选择契约', () => {
  it('未显式选模型时拦截，不自动落第一个可用模型', () => {
    const plan = planGuided('product-photo', productForm({ modelId: undefined }), [imageModel()])
    expect(plan.ok).toBe(false)
    expect(plan.blockers).toContain('请选择生成模型')
    expect(plan.nodes).toEqual([])
    expect(plan.prices).toEqual([])
  })

  it('所选模型不在新鲜目录里时拦截，不静默替换', () => {
    const plan = planGuided('product-photo', productForm({ modelId: 'gone' }), [imageModel()])
    expect(plan.ok).toBe(false)
    expect(plan.blockers).toContain('所选生成模型已下架或被停用，请重新选择')
    expect(plan.nodes).toEqual([])
  })

  it('类型不符时拦截', () => {
    const plan = planGuided('product-photo', productForm({ modelId: 'txt-1' }), [imageModel(), textModel()])
    expect(plan.ok).toBe(false)
    expect(plan.blockers).toContain('所选模型类型不匹配')
  })

  it('图片模型不支持参考图时拦截', () => {
    const plan = planGuided('product-photo', productForm(), [imageModel({ supports_reference: false })])
    expect(plan.ok).toBe(false)
    expect(plan.blockers).toContain('该模型不支持参考图，请更换模型')
  })

  it('润色用的文本模型同样要存在且类型正确', () => {
    const missing = planGuided('copy-to-image', form({
      texts: { copy: '文案' },
      modelId: 'img-1',
      polish: { enabled: true, modelId: 'nope' },
    }), [imageModel()])
    expect(missing.blockers).toContain('所选文本模型已下架或被停用，请重新选择')

    const wrongKind = planGuided('copy-to-image', form({
      texts: { copy: '文案' },
      modelId: 'img-1',
      polish: { enabled: true, modelId: 'img-1' },
    }), [imageModel()])
    expect(wrongKind.blockers).toContain('所选模型类型不匹配')
  })

  it('同 id 两个供应商只绑定所选 uid，未按 id 猜第一个', () => {
    const models = [
      imageModel({ id: 'same-model', uid: 'uid-a', provider: 'pa', credit_rate: 10 }),
      imageModel({ id: 'same-model', uid: 'uid-b', provider: 'pb', credit_rate: 99 }),
    ]
    const bound = planGuided('product-photo', productForm({ modelId: 'uid-b' }), models)
    expect(bound.ok).toBe(true)
    expect(bound.nodes[0].modelId).toBe('uid-b')
    expect(bound.prices[0].note.label).toBe('99 付费积分/次')

    // 直接传裸 id 时不匹配任何上架记录：宁可拦截也不猜
    const ambiguous = planGuided('product-photo', productForm({ modelId: 'same-model' }), models)
    expect(ambiguous.ok).toBe(false)
    expect(ambiguous.blockers).toContain('所选生成模型已下架或被停用，请重新选择')
  })

  it('没有 uid 的上架记录用 id 绑定', () => {
    const plan = planGuided('image-to-video', form({
      assetId: 'asset-ref',
      modelId: 'vid-1',
    }), [videoModel({ uid: undefined })])
    expect(plan.ok).toBe(true)
    expect(plan.nodes[0].modelId).toBe('vid-1')
  })
})
