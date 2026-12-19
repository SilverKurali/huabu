import {
  Box3,
  BoxGeometry,
  Group,
  Mesh,
  MeshStandardMaterial,
  Object3D,
  Scene,
  Texture,
  Vector3,
} from 'three'
import { File as NodeFile } from 'node:buffer'
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js'
import { TGALoader } from 'three/examples/jsm/loaders/TGALoader.js'
import { describe, expect, it, vi } from 'vitest'

import { disposeStage } from '../stage'
import {
  importModelFiles,
  restoreImportedModel,
  type ModelImportOptions,
  type ModelLoadContext,
} from '../modelImport'
import type { ModelFormat, ModelStore, StoredModelRecord } from '../modelStore'
import { SUBJECT_HEIGHT } from '../types'
import simpleObj from './fixtures/simple-triangle.obj?raw'

function file(name: string, content = 'model'): File {
  return new NodeFile([content], name, { type: 'text/plain', lastModified: 7 }) as unknown as File
}

function withPath(file: File, path: string): File {
  Object.defineProperty(file, 'webkitRelativePath', { value: path })
  return file
}

function meshObject(): Group {
  const group = new Group()
  group.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()))
  return group
}

function sessionStore(): ModelStore & { records: Map<string, StoredModelRecord> } {
  const records = new Map<string, StoredModelRecord>()
  return {
    records,
    capability: { mode: 'session', persistent: false, reason: 'test session' },
    async save(record) {
      records.set(record.modelId, record)
    },
    async get(modelId) {
      return records.get(modelId)
    },
    close() {},
  }
}

function optionsFor(format: ModelFormat, loader?: (context: ModelLoadContext) => Promise<Object3D>) {
  const options: ModelImportOptions = {
    store: sessionStore(),
    persist: false,
    createId: () => 'model-test',
    createObjectURL: (blob) => `blob:${(blob as File).name ?? 'resource'}`,
    revokeObjectURL: vi.fn(),
    loaders: {
      [format]: loader ?? (async () => meshObject()),
    },
  }
  return options
}

describe('模型格式分派与输入校验', () => {
  it.each([
    ['glb', 'model.glb', 'glTF'],
    ['gltf', 'model.gltf', '{"asset":{"version":"2.0"}}'],
    ['obj', 'model.obj', 'o model'],
    ['fbx', 'model.fbx', 'Kaydara FBX Binary'],
    ['stl', 'model.stl', 'solid model\nendsolid model'],
    ['ply', 'model.ply', 'ply\nformat ascii 1.0'],
    ['dae', 'model.dae', '<COLLADA/>'],
  ] as const)('%s 使用对应 loader 并返回稳定元数据', async (format, name, content) => {
    const loader = vi.fn(async () => meshObject())
    const result = await importModelFiles([file(name, content)], optionsFor(format, loader))

    expect(loader).toHaveBeenCalledTimes(1)
    expect(loader).toHaveBeenCalledWith(expect.objectContaining({
      mainFile: expect.objectContaining({ name }),
    }))
    expect(result).toMatchObject({ modelId: 'model-test', fileName: name, format })
    expect(result.template).toBeInstanceOf(Group)
  })

  it('拒绝空文件集合、空文件、多个主模型和不支持扩展', async () => {
    await expect(importModelFiles([], optionsFor('obj'))).rejects.toThrow('请选择一个主模型')
    await expect(importModelFiles([file('empty.obj', '')], optionsFor('obj'))).rejects.toThrow(
      '模型文件为空：empty.obj',
    )
    await expect(importModelFiles([file('a.obj'), file('b.stl')], optionsFor('obj'))).rejects.toThrow(
      '一次只能导入一个主模型',
    )
    await expect(importModelFiles([file('notes.txt')], optionsFor('obj'))).rejects.toThrow(
      '不支持的模型格式：txt',
    )
    await expect(importModelFiles([file('a.obj'), file('notes.txt')], optionsFor('obj'))).rejects.toThrow(
      '不支持的 sidecar 文件：notes.txt',
    )
  })

  it('GLTF 缺少外部 bin 时在调用 loader 前给出必需 sidecar 错误', async () => {
    const loader = vi.fn(async () => meshObject())
    const gltf = file('scene.gltf', JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'geometry.bin', byteLength: 4 }],
    }))

    await expect(importModelFiles([gltf], optionsFor('gltf', loader))).rejects.toThrow(
      'GLTF 缺少必需 sidecar：geometry.bin',
    )
    expect(loader).not.toHaveBeenCalled()
  })

  it('OBJ 声明的 MTL 或 MTL 贴图缺失时给出真实文件名', async () => {
    const obj = file('model.obj', 'mtllib materials.mtl\no model')
    await expect(importModelFiles([obj], optionsFor('obj'))).rejects.toThrow(
      'OBJ 缺少必需 sidecar：materials.mtl',
    )

    const mtl = file('materials.mtl', 'newmtl skin\nmap_Kd textures/skin.png')
    await expect(importModelFiles([obj, mtl], optionsFor('obj'))).rejects.toThrow(
      'OBJ/MTL 缺少必需 sidecar：textures/skin.png',
    )
  })
})

describe('sidecar URL 映射与通用归一化', () => {
  it('相对 MTL 和贴图优先映射到同批嵌套 File 的 Blob URL', async () => {
    const obj = withPath(file('model.obj', 'mtllib materials.mtl\no model'), 'pack/model.obj')
    const mtl = withPath(file('materials.mtl', 'newmtl skin\nmap_Kd textures/skin.png'), 'pack/materials.mtl')
    const texture = withPath(file('skin.png', 'png'), 'pack/textures/skin.png')
    const loader = vi.fn(async ({ manager }: ModelLoadContext) => {
      expect(manager.resolveURL('./materials.mtl')).toBe('blob:materials.mtl')
      expect(manager.resolveURL('textures/skin.png')).toBe('blob:skin.png')
      expect(() => manager.resolveURL('https://cdn.example/model.png')).toThrow(/不允许外部模型资源/)
      return meshObject()
    })

    await importModelFiles([obj, mtl, texture], optionsFor('obj', loader))
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('GLTF 的外部 bin 与图片 URI 也映射到同批 File', async () => {
    const gltf = file('scene.gltf', JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ uri: 'geometry.bin', byteLength: 4 }],
      images: [{ uri: 'textures/skin.png' }],
    }))
    const loader = vi.fn(async ({ manager }: ModelLoadContext) => {
      expect(manager.resolveURL('geometry.bin')).toBe('blob:geometry.bin')
      expect(manager.resolveURL('./textures/skin.png')).toBe('blob:skin.png')
      return meshObject()
    })

    await importModelFiles(
      [gltf, file('geometry.bin', 'data'), file('skin.png', 'png')],
      optionsFor('gltf', loader),
    )
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('按实际 Box3 归一化高度和脚底，但不虚构统一正面', async () => {
    const source = meshObject()
    const origin = new Object3D()
    const front = new Object3D()
    front.position.set(2, 0, 0)
    source.add(origin, front)
    const result = await importModelFiles(
      [file('model.obj', 'o model')],
      optionsFor('obj', async () => source),
    )
    result.template.updateMatrixWorld(true)

    const bounds = new Box3().setFromObject(result.template)
    const center = bounds.getCenter(new Vector3())
    expect(bounds.getSize(new Vector3()).y).toBeCloseTo(SUBJECT_HEIGHT, 8)
    expect(bounds.min.y).toBeCloseTo(0, 8)
    expect(center.x).toBeCloseTo(0, 8)
    expect(center.z).toBeCloseTo(0, 8)
    const originWorld = origin.getWorldPosition(new Vector3())
    const frontWorld = front.getWorldPosition(new Vector3())
    expect(frontWorld.x - originWorld.x).toBeGreaterThan(0)
    expect(frontWorld.z - originWorld.z).toBeCloseTo(0, 8)
  })
})

describe('模型源文件恢复与资源释放', () => {
  it('按 modelId 恢复同批源文件、文件名和格式', async () => {
    const loader = vi.fn(async () => meshObject())
    const options = optionsFor('obj', loader)
    options.persist = true
    const first = await importModelFiles([file('saved.obj', 'o saved')], options)
    const restored = await restoreImportedModel(first.modelId, options)

    expect(restored).toMatchObject({
      modelId: 'model-test',
      fileName: 'saved.obj',
      format: 'obj',
      persistence: { mode: 'session', persistent: false },
    })
    expect(loader).toHaveBeenCalledTimes(2)
    await expect(restoreImportedModel('missing', options)).rejects.toThrow('找不到已保存的模型 missing')
  })

  it('stage 不释放共享模板，owner dispose 才撤销 URL 和 GPU 资源且幂等', async () => {
    const texture = new Texture()
    const material = new MeshStandardMaterial({ map: texture })
    const geometry = new BoxGeometry(1, 1, 1)
    const group = new Group()
    group.add(new Mesh(geometry, material))
    const revokeObjectURL = vi.fn()
    const options = optionsFor('obj', async ({ manager }) => {
      expect(manager.resolveURL('texture.png')).toBe('blob:resource')
      return group
    })
    options.createObjectURL = () => 'blob:resource'
    options.revokeObjectURL = revokeObjectURL
    const textureFile = file('texture.png', 'png')
    const result = await importModelFiles([file('model.obj', 'o model'), textureFile], options)
    const geometryDispose = vi.spyOn(geometry, 'dispose')
    const materialDispose = vi.spyOn(material, 'dispose')
    const textureDispose = vi.spyOn(texture, 'dispose')

    const scene = new Scene()
    scene.add(result.template.clone(true))
    disposeStage(scene)
    expect(geometryDispose).not.toHaveBeenCalled()
    expect(materialDispose).not.toHaveBeenCalled()

    result.dispose()
    result.dispose()
    expect(revokeObjectURL).toHaveBeenCalledTimes(1)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:resource')
    expect(geometryDispose).toHaveBeenCalledTimes(1)
    expect(materialDispose).toHaveBeenCalledTimes(1)
    expect(textureDispose).toHaveBeenCalledTimes(1)
  })

  it('简单 OBJ fixture 可由真实 OBJLoader 解析并进入导入归一化', async () => {
    const result = await importModelFiles(
      [file('simple-triangle.obj', simpleObj)],
      optionsFor('obj', async ({ mainFile }) => new OBJLoader().parse(await mainFile.text())),
    )

    expect(result.fileName).toBe('simple-triangle.obj')
    expect(result.template.getObjectByName('SimpleTriangle')).toBeDefined()
    expect(new Box3().setFromObject(result.template).isEmpty()).toBe(false)
  })
})

describe('sidecar 资源就绪与资源回收（审查 C1 / I5 / M2 / M3）', () => {
  it('贴图这类异步资源没加载完时导入不 resolve；全部到位后才交付模板', async () => {
    let finishTexture!: () => void
    const loader = vi.fn(async ({ manager, fileFor, urlFor }: ModelLoadContext) => {
      // MTLLoader.preload() 的做法：登记一张贴图后立刻返回，图片稍后才解码
      manager.itemStart('blob:skin.png')
      finishTexture = () => manager.itemEnd('blob:skin.png')
      urlFor(fileFor('skin.png')!)
      return meshObject()
    })
    let settled = false
    const pending = importModelFiles(
      [file('model.obj'), file('skin.png')],
      optionsFor('obj', loader),
    ).then((result) => {
      settled = true
      return result
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    // 旧实现在这里已经 resolve 了：导出会在贴图解码前渲染
    expect(settled).toBe(false)

    finishTexture()
    await expect(pending).resolves.toMatchObject({ fileName: 'model.obj' })
  })

  it('贴图加载失败时整个导入失败并释放资源，不交付一个没有贴图的模板', async () => {
    const revokeObjectURL = vi.fn()
    const options = optionsFor('obj', async ({ manager, fileFor, urlFor }: ModelLoadContext) => {
      manager.itemStart('blob:skin.png')
      urlFor(fileFor('skin.png')!)
      queueMicrotask(() => {
        manager.itemError('blob:skin.png')
        manager.itemEnd('blob:skin.png')
      })
      return meshObject()
    })
    options.revokeObjectURL = revokeObjectURL

    await expect(importModelFiles([file('model.obj'), file('skin.png')], options)).rejects.toThrow(
      '模型资源加载失败：blob:skin.png',
    )
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:skin.png')
  })

  it('MTL 里带空格的贴图文件名按 MTLLoader 的口径解析：选项开关之后的整段都是文件名', async () => {
    const obj = file('model.obj', 'mtllib materials.mtl\no model')
    // 选项开关固定跟 3 个数值（x y z），这正是 MTLLoader 的切分口径
    const mtl = file('materials.mtl', [
      'newmtl skin',
      'map_Kd -s 1 1 1 my texture.png',
      'bump -o 0 0 0 normal map.png',
      'disp height map.png',
    ].join('\n'))
    const loader = vi.fn(async () => meshObject())

    // 三个贴图都在：不应误拒（旧实现只取最后一个空格分词，把「my texture.png」读成「texture.png」）
    await expect(importModelFiles(
      [obj, mtl, file('my texture.png'), file('normal map.png'), file('height map.png')],
      optionsFor('obj', loader),
    )).resolves.toBeDefined()
    expect(loader).toHaveBeenCalledTimes(1)

    // 真缺时报的是完整文件名
    await expect(importModelFiles(
      [obj, mtl, file('normal map.png'), file('height map.png')],
      optionsFor('obj', loader),
    )).rejects.toThrow('my texture.png')
  })

  it('loader 自己为内嵌贴图创建的 blob URL 也在 dispose 时释放（FBX 内嵌贴图不经过 URL 修饰器）', async () => {
    const revokeObjectURL = vi.fn()
    const embedded = (src: string) => new Texture({ src } as unknown as HTMLImageElement)
    const material = new MeshStandardMaterial({
      map: embedded('blob:embedded-color'),
      normalMap: embedded('blob:embedded-normal'),
    })
    const group = new Group()
    group.add(new Mesh(new BoxGeometry(1, 1, 1), material))
    const options = optionsFor('fbx', async ({ manager, fileFor, urlFor }: ModelLoadContext) => {
      urlFor(fileFor('sidecar.png')!)
      return group
    })
    options.revokeObjectURL = revokeObjectURL

    const result = await importModelFiles([file('model.fbx', 'Kaydara FBX Binary'), file('sidecar.png')], options)
    expect(revokeObjectURL).not.toHaveBeenCalled()
    result.dispose()

    expect(revokeObjectURL).toHaveBeenCalledWith('blob:embedded-color')
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:embedded-normal')
    // 修饰器自己创建的那一个只释放一次
    expect(revokeObjectURL.mock.calls.filter(([url]) => url === 'blob:sidecar.png')).toHaveLength(1)
  })

  it('.tga 贴图有专用处理器：没有它 OBJ/FBX/GLTF 的 TGA 贴图会被静默跳过', async () => {
    const loader = vi.fn(async ({ manager }: ModelLoadContext) => {
      expect(manager.getHandler('textures/skin.tga')).not.toBeNull()
      expect(manager.getHandler('textures/skin.tga')).toBeInstanceOf(TGALoader)
      expect(manager.getHandler('textures/skin.png')).toBeNull()
      return meshObject()
    })

    const options = optionsFor('obj', loader)
    // 生产环境从本地 vendor 动态加载 TGALoader；测试里直接给，不去请求 vendor 文件
    options.createTgaLoader = (manager) => new TGALoader(manager)
    await importModelFiles([file('model.obj'), file('skin.tga')], options)
    expect(loader).toHaveBeenCalledTimes(1)
  })
})
