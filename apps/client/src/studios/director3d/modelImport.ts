import {
  Bone,
  Box3,
  BufferGeometry,
  Group,
  LoadingManager,
  Mesh,
  MeshStandardMaterial,
  SkinnedMesh,
  Texture,
  Vector3,
  type Loader,
  type Material,
  type Object3D,
} from 'three'

import {
  getDefaultModelStore,
  type ModelFormat,
  type ModelPersistenceCapability,
  type ModelStore,
  type StoredModelRecord,
} from './modelStore.js'
import { SUBJECT_HEIGHT } from './types.js'

/** TGA 贴图需要专用处理器（vendor 里的 TGALoader）；测试可注入，生产从本地 vendor 动态加载。 */
export type TgaLoaderFactory = (manager: LoadingManager) => unknown

export type { ModelFormat, ModelPersistenceCapability } from './modelStore.js'

export interface ModelLoadContext {
  files: readonly File[]
  mainFile: File
  manager: LoadingManager
  fileFor(reference: string): File | undefined
  urlFor(file: File): string
}

export type ModelLoader = (context: ModelLoadContext) => Promise<Object3D>

export interface ModelImportOptions {
  loaders?: Partial<Record<ModelFormat, ModelLoader>>
  store?: ModelStore
  persist?: boolean
  modelId?: string
  createId?: () => string
  createObjectURL?: (blob: Blob) => string
  revokeObjectURL?: (url: string) => void
  /** 注册 TGA 处理器用的 loader 工厂；缺省从本地 vendor 动态加载 TGALoader。 */
  createTgaLoader?: TgaLoaderFactory
}

export interface ImportedModel {
  modelId: string
  fileName: string
  format: ModelFormat
  template: Group
  persistence: ModelPersistenceCapability
  dispose(): void
}

const MODEL_EXTENSIONS: Readonly<Record<string, ModelFormat>> = {
  glb: 'glb',
  gltf: 'gltf',
  obj: 'obj',
  fbx: 'fbx',
  stl: 'stl',
  ply: 'ply',
  dae: 'dae',
}
/**
 * 允许同批上传的 sidecar 扩展名。文件选择框的 `accept` 必须与这里**逐项一致**：
 * `accept` 写宽了（如 `image/*`），用户选了 svg/avif 会让整个导入被拒。
 */
export const SIDECAR_EXTENSIONS: ReadonlySet<string> = new Set([
  'bin', 'mtl', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tga',
])

function extension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

function relativePath(file: File): string {
  return (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
}

function readText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('模型文件读取失败'))
    reader.readAsText(blob)
  })
}

function readArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer()
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as ArrayBuffer)
    reader.onerror = () => reject(reader.error ?? new Error('模型文件读取失败'))
    reader.readAsArrayBuffer(blob)
  })
}

function normalizePath(value: string): string {
  const withoutQuery = value.split(/[?#]/, 1)[0]!
  let decoded = withoutQuery
  try {
    decoded = decodeURIComponent(withoutQuery)
  } catch {
    // Keep the literal path when a model contains malformed percent escapes.
  }
  const parts: string[] = []
  for (const part of decoded.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop()
    else parts.push(part)
  }
  return parts.join('/')
}

function externalUrl(reference: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(reference) && !reference.startsWith('blob:') && !reference.startsWith('data:')
}

function aliases(file: File): string[] {
  return [...new Set([normalizePath(relativePath(file)), normalizePath(file.name)])]
}

function createResourceResolver(files: readonly File[], mainFile: File) {
  const fileFor = (reference: string): File | undefined => {
    const wanted = normalizePath(reference)
    if (!wanted) return undefined
    const exact = files.filter((file) => aliases(file).includes(wanted))
    if (exact.length === 1) return exact[0]

    for (const alias of aliases(mainFile)) {
      const directory = alias.includes('/') ? alias.slice(0, alias.lastIndexOf('/') + 1) : ''
      const candidate = normalizePath(`${directory}${wanted}`)
      const related = files.filter((file) => aliases(file).includes(candidate))
      if (related.length === 1) return related[0]
    }

    const suffix = files.filter((file) => aliases(file).some((alias) => alias.endsWith(`/${wanted}`)))
    if (suffix.length === 1) return suffix[0]
    const basename = wanted.split('/').at(-1)
    const sameName = files.filter((file) => aliases(file).some((alias) => alias.split('/').at(-1) === basename))
    return sameName.length === 1 ? sameName[0] : undefined
  }
  return fileFor
}

function mtlReferences(text: string): string[] {
  return [...text.matchAll(/^\s*mtllib\s+(.+?)\s*$/gim)].map((match) => match[1]!.trim())
}

/**
 * MTL 里引用了哪些贴图。口径必须与 `MTLLoader.getTextureParams` 一致：
 * 先剥掉 `-bm / -mm / -s / -o` 这些选项开关，**剩下的整段**（空格还原）才是文件名。
 * 只取最后一个空格分词会把 `my texture.png` 读成 `texture.png`，把能加载的模型误拒。
 */
function mtlTextureReferences(text: string): string[] {
  const references: string[] = []
  for (const match of text.matchAll(/^\s*(?:map_[a-z0-9_]+|bump|norm|disp)\s+(.+?)\s*$/gim)) {
    const items = match[1]!.split(/\s+/)
    for (const [flag, arity] of [['-bm', 2], ['-mm', 3], ['-s', 4], ['-o', 4]] as const) {
      const at = items.indexOf(flag)
      if (at >= 0) items.splice(at, arity)
    }
    const name = items.join(' ').trim()
    if (name) references.push(name)
  }
  return references
}

function requiredSidecar(label: string, reference: string, fileFor: (reference: string) => File | undefined): File {
  if (externalUrl(reference)) throw new Error(`${label} 不允许外部模型资源 URL：${reference}`)
  const file = fileFor(reference)
  if (!file) throw new Error(`${label} 缺少必需 sidecar：${reference}`)
  return file
}

async function validateReferences(
  format: ModelFormat,
  mainFile: File,
  fileFor: (reference: string) => File | undefined,
): Promise<void> {
  if (format === 'gltf') {
    let json: { buffers?: { uri?: string }[]; images?: { uri?: string }[] }
    try {
      json = JSON.parse(await readText(mainFile))
    } catch (error) {
      throw new Error(`GLTF 主文件不是有效 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
    for (const declaration of [...(json.buffers ?? []), ...(json.images ?? [])]) {
      if (declaration.uri && !declaration.uri.startsWith('data:')) requiredSidecar('GLTF', declaration.uri, fileFor)
    }
  }
  if (format !== 'obj') return

  const references = mtlReferences(await readText(mainFile))
  if (references.length > 1) throw new Error(`OBJ 暂不支持多个 mtllib：${references.join('、')}`)
  for (const reference of references) {
    const mtl = requiredSidecar('OBJ', reference, fileFor)
    for (const texture of mtlTextureReferences(await readText(mtl))) requiredSidecar('OBJ/MTL', texture, fileFor)
  }
}

async function importVendor(path: string): Promise<unknown> {
  const url = new URL(`./vendor/${path}`, document.baseURI).href
  return import(/* @vite-ignore */ url)
}

async function loadGltf(context: ModelLoadContext): Promise<Object3D> {
  const { GLTFLoader } = await importVendor('loaders/GLTFLoader.js') as typeof import(
    'three/examples/jsm/loaders/GLTFLoader.js'
  )
  const loader = new GLTFLoader(context.manager)
  const data = context.mainFile.name.toLowerCase().endsWith('.glb')
    ? await readArrayBuffer(context.mainFile)
    : await readText(context.mainFile)
  const gltf = await loader.parseAsync(data, '')
  return gltf.scene
}

async function loadObj(context: ModelLoadContext): Promise<Object3D> {
  const { OBJLoader } = await importVendor('loaders/OBJLoader.js') as typeof import(
    'three/examples/jsm/loaders/OBJLoader.js'
  )
  const loader = new OBJLoader(context.manager)
  const references = mtlReferences(await readText(context.mainFile))
  if (references.length === 1) {
    const mtlFile = requiredSidecar('OBJ', references[0]!, context.fileFor)
    const { MTLLoader } = await importVendor('loaders/MTLLoader.js') as typeof import(
      'three/examples/jsm/loaders/MTLLoader.js'
    )
    const materials = new MTLLoader(context.manager).parse(await readText(mtlFile), '')
    materials.setManager(context.manager)
    materials.preload()
    loader.setMaterials(materials)
  }
  return loader.parse(await readText(context.mainFile))
}

async function loadFbx(context: ModelLoadContext): Promise<Object3D> {
  const { FBXLoader } = await importVendor('loaders/FBXLoader.js') as typeof import(
    'three/examples/jsm/loaders/FBXLoader.js'
  )
  return new FBXLoader(context.manager).parse(await readArrayBuffer(context.mainFile), '')
}

function geometryGroup(geometry: BufferGeometry): Group {
  const group = new Group()
  group.add(new Mesh(geometry, new MeshStandardMaterial({ vertexColors: geometry.hasAttribute('color') })))
  return group
}

async function loadStl(context: ModelLoadContext): Promise<Object3D> {
  const { STLLoader } = await importVendor('loaders/STLLoader.js') as typeof import(
    'three/examples/jsm/loaders/STLLoader.js'
  )
  return geometryGroup(new STLLoader(context.manager).parse(await readArrayBuffer(context.mainFile)))
}

async function loadPly(context: ModelLoadContext): Promise<Object3D> {
  const { PLYLoader } = await importVendor('loaders/PLYLoader.js') as typeof import(
    'three/examples/jsm/loaders/PLYLoader.js'
  )
  return geometryGroup(new PLYLoader(context.manager).parse(await readArrayBuffer(context.mainFile)))
}

async function loadDae(context: ModelLoadContext): Promise<Object3D> {
  const { ColladaLoader } = await importVendor('loaders/ColladaLoader.js') as typeof import(
    'three/examples/jsm/loaders/ColladaLoader.js'
  )
  const result = new ColladaLoader(context.manager).parse(await readText(context.mainFile), '')
  if (!result) throw new Error(`DAE 没有可导入的场景：${context.mainFile.name}`)
  return result.scene
}

const DEFAULT_LOADERS: Record<ModelFormat, ModelLoader> = {
  glb: loadGltf,
  gltf: loadGltf,
  obj: loadObj,
  fbx: loadFbx,
  stl: loadStl,
  ply: loadPly,
  dae: loadDae,
}

export function normalizeImportedModel(source: Object3D): Group {
  source.updateMatrixWorld(true)
  const sourceBounds = new Box3().setFromObject(source)
  const sourceSize = sourceBounds.getSize(new Vector3())
  if (
    sourceBounds.isEmpty()
    || ![sourceSize.x, sourceSize.y, sourceSize.z].every(Number.isFinite)
    || sourceSize.y <= 0
  ) {
    throw new Error('导入模型没有可用的几何边界')
  }

  const content = new Group()
  content.scale.setScalar(SUBJECT_HEIGHT / sourceSize.y)
  content.add(source)
  const root = new Group()
  root.add(content)
  root.updateMatrixWorld(true)
  const bounds = new Box3().setFromObject(root)
  const center = bounds.getCenter(new Vector3())
  root.position.set(-center.x, -bounds.min.y, -center.z)
  root.updateMatrixWorld(true)

  let hasSkeleton = false
  root.traverse((node) => {
    if (node instanceof Bone || node instanceof SkinnedMesh) hasSkeleton = true
    node.userData.director3dSharedLibrary = true
  })
  root.userData.hasSkeleton = hasSkeleton
  root.userData.hasAnimation = false
  return root
}

/**
 * loader 自己为贴图创建的 blob URL：FBXLoader 对内嵌贴图直接调 `URL.createObjectURL`，
 * 不经过我们的 URL 修饰器，所以 `objectUrls` 里没有它们 —— 不回收就是每导一张泄漏一批。
 */
function embeddedBlobSources(root: Object3D): string[] {
  const sources = new Set<string>()
  const seen = new Set<Texture>()
  root.traverse((node) => {
    const drawable = node as Mesh
    if (!drawable.material) return
    for (const material of Array.isArray(drawable.material) ? drawable.material : [drawable.material]) {
      for (const value of Object.values(material)) {
        if (!(value instanceof Texture) || seen.has(value)) continue
        seen.add(value)
        const src = (value.image as { src?: unknown } | undefined)?.src
        if (typeof src === 'string' && src.startsWith('blob:')) sources.add(src)
      }
    }
  })
  return [...sources]
}

/**
 * 释放一个导入模板：先撤销 URL 修饰器创建的 blob URL，再撤销 loader 自己为内嵌贴图
 * 创建的 blob URL，最后释放 GPU 资源（顺序不能反：释放后就读不到贴图的来源了）。
 */
function releaseImportedModel(
  template: Object3D,
  ownUrls: Iterable<string>,
  revokeObjectURL: (url: string) => void,
): void {
  const own = new Set(ownUrls)
  for (const url of own) revokeObjectURL(url)
  for (const url of embeddedBlobSources(template)) {
    if (!own.has(url)) revokeObjectURL(url)
  }
  disposeTemplate(template)
}

function disposeTemplate(root: Object3D): void {
  const geometries = new Set<BufferGeometry>()
  const materials = new Set<Material>()
  const textures = new Set<Texture>()
  root.traverse((node) => {
    const drawable = node as Mesh
    if (drawable.geometry instanceof BufferGeometry) geometries.add(drawable.geometry)
    if (!drawable.material) return
    for (const material of Array.isArray(drawable.material) ? drawable.material : [drawable.material]) {
      materials.add(material)
      for (const value of Object.values(material)) if (value instanceof Texture) textures.add(value)
    }
  })
  for (const texture of textures) texture.dispose()
  for (const material of materials) material.dispose()
  for (const geometry of geometries) geometry.dispose()
}

let nextModelId = 0

function defaultModelId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `session-model-${Date.now()}-${++nextModelId}`
}

function storedFiles(files: readonly File[]): StoredModelRecord['files'] {
  return files.map((file) => ({
    name: file.name,
    type: file.type,
    lastModified: file.lastModified,
    relativePath: relativePath(file),
    blob: file,
  }))
}

function restoreFiles(record: StoredModelRecord): File[] {
  return record.files.map((stored) => {
    const file = new File([stored.blob], stored.name, { type: stored.type, lastModified: stored.lastModified })
    if (stored.relativePath) Object.defineProperty(file, 'webkitRelativePath', { value: stored.relativePath })
    return file
  })
}

export async function importModelFiles(
  files: File[],
  options: ModelImportOptions = {},
): Promise<ImportedModel> {
  if (files.length === 0) throw new Error('请选择一个主模型文件及可选 sidecar')
  for (const file of files) if (file.size === 0) throw new Error(`模型文件为空：${file.name}`)

  const mains = files.filter((file) => MODEL_EXTENSIONS[extension(file.name)])
  if (mains.length === 0) {
    const unsupported = files.find((file) => !SIDECAR_EXTENSIONS.has(extension(file.name)))
    if (unsupported) throw new Error(`不支持的模型格式：${extension(unsupported.name) || '无扩展名'}`)
    throw new Error('请选择一个主模型文件及可选 sidecar')
  }
  if (mains.length !== 1) throw new Error(`一次只能导入一个主模型，收到：${mains.map((file) => file.name).join('、')}`)
  const mainFile = mains[0]!
  const format = MODEL_EXTENSIONS[extension(mainFile.name)]!
  for (const file of files) {
    if (file !== mainFile && !SIDECAR_EXTENSIONS.has(extension(file.name))) {
      throw new Error(`不支持的 sidecar 文件：${file.name}`)
    }
  }

  const fileFor = createResourceResolver(files, mainFile)
  await validateReferences(format, mainFile, fileFor)
  const objectUrls = new Map<File, string>()
  const createObjectURL = options.createObjectURL ?? ((blob: Blob) => URL.createObjectURL(blob))
  const revokeObjectURL = options.revokeObjectURL ?? ((url: string) => URL.revokeObjectURL(url))
  const urlFor = (file: File): string => {
    let url = objectUrls.get(file)
    if (!url) {
      url = createObjectURL(file)
      objectUrls.set(file, url)
    }
    return url
  }
  const manager = new LoadingManager()
  manager.setURLModifier((url) => {
    if (url.startsWith('blob:') || url.startsWith('data:')) return url
    if (externalUrl(url)) throw new Error(`模型不允许外部模型资源 URL：${url}`)
    const file = fileFor(url)
    if (!file) throw new Error(`模型引用了未包含在上传文件中的资源：${url}`)
    return urlFor(file)
  })
  if (files.some((file) => extension(file.name) === 'tga')) {
    // OBJ / FBX / GLTF 的 TGA 贴图默认没有解码器（会被静默跳过）；DAE 自带，不受影响
    const factory = options.createTgaLoader ?? (async (owner: LoadingManager) => {
      const { TGALoader } = await importVendor('loaders/TGALoader.js') as typeof import(
        'three/examples/jsm/loaders/TGALoader.js'
      )
      return new TGALoader(owner)
    })
    manager.addHandler(/\.tga$/i, await factory(manager) as Loader)
  }

  /**
   * 等 sidecar 真正加载完。MTL / FBX / DAE 的贴图走 `<img>` 异步解码：loader 一返回就
   * 交付模板的话，紧随其后的导出会在贴图解码前渲染，PNG 没有贴图而预览里有。
   * LoadingManager 的在飞计数是私有的，这里自己给 `itemStart / itemEnd` 记一笔：
   * 有过在飞资源之后计数回到 0，才算全部到位。
   */
  let pendingItems = 0
  const originalStart = manager.itemStart.bind(manager)
  const originalEnd = manager.itemEnd.bind(manager)
  let sidecarFailure: Error | null = null
  const sidecarsSettled = new Promise<void>((resolve) => {
    manager.itemStart = (url: string) => {
      pendingItems += 1
      originalStart(url)
    }
    manager.itemEnd = (url: string) => {
      pendingItems = Math.max(0, pendingItems - 1)
      originalEnd(url)
      if (pendingItems === 0) resolve()
    }
    // 不在这里 reject：失败可能发生在 await 之前（计数已回到 0），那样 await 会被跳过。
    // 记下原因，等 loader 返回后统一抛出。
    manager.onError = (url: string) => {
      sidecarFailure = new Error(`模型资源加载失败：${url}`)
    }
  })

  const store = options.store ?? await getDefaultModelStore()
  const modelId = options.modelId ?? options.createId?.() ?? defaultModelId()
  let owned: Object3D | undefined
  try {
    const loader = options.loaders?.[format] ?? DEFAULT_LOADERS[format]
    owned = await loader({ files, mainFile, manager, fileFor, urlFor })
    if (pendingItems > 0) await sidecarsSettled
    if (sidecarFailure) throw sidecarFailure
    const template = normalizeImportedModel(owned)
    owned = template
    template.name = `imported-model:${modelId}`
    if (options.persist !== false) {
      await store.save({ modelId, fileName: mainFile.name, format, files: storedFiles(files) })
    }
    let disposed = false
    return {
      modelId,
      fileName: mainFile.name,
      format,
      template,
      persistence: { ...store.capability },
      dispose() {
        if (disposed) return
        disposed = true
        releaseImportedModel(template, objectUrls.values(), revokeObjectURL)
      },
    }
  } catch (error) {
    for (const url of objectUrls.values()) revokeObjectURL(url)
    if (owned) {
      for (const url of embeddedBlobSources(owned)) revokeObjectURL(url)
      disposeTemplate(owned)
    }
    throw error
  }
}

export async function restoreImportedModel(
  modelId: string,
  options: ModelImportOptions = {},
): Promise<ImportedModel> {
  const store = options.store ?? await getDefaultModelStore()
  const record = await store.get(modelId)
  if (!record) throw new Error(`找不到已保存的模型 ${modelId}`)
  return importModelFiles(restoreFiles(record), { ...options, store, modelId, persist: false })
}
