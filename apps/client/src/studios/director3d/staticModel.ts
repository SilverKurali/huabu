import { Box3, Group, Vector3 } from 'three'

import { restoreImportedModel } from './modelImport.js'
import type { ModelPersistenceCapability } from './modelStore.js'
import { SUBJECT_HEIGHT, type Director3DSceneDoc } from './types.js'

export const SILVER_HAIRED_GIRL_ASSET_PATH = './assets/silver-haired-girl.glb'

export interface StageAssets {
  silverHairedGirl?: Group
  importedModel?: Group
  persistence?: ModelPersistenceCapability
  release?: () => void
}

type GltfSceneLoader = (url: string) => Promise<Group>

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function normalizeSilverHairedGirl(source: Group): Group {
  source.updateMatrixWorld(true)
  const sourceBounds = new Box3().setFromObject(source)
  const sourceSize = sourceBounds.getSize(new Vector3())
  if (
    sourceBounds.isEmpty()
    || ![sourceSize.x, sourceSize.y, sourceSize.z].every(Number.isFinite)
    || sourceSize.y <= 0
  ) {
    throw new Error('银发少女模型没有可用的几何边界')
  }

  const content = new Group()
  content.name = 'silver-haired-girl:content'
  content.rotation.y = -Math.PI / 2
  content.scale.setScalar(SUBJECT_HEIGHT / sourceSize.y)
  content.add(source)

  const root = new Group()
  root.name = 'silver-haired-girl:normalized'
  root.userData.subjectKind = 'silverHairedGirl'
  root.userData.hasSkeleton = false
  root.userData.hasAnimation = false
  root.add(content)
  root.updateMatrixWorld(true)

  const normalizedBounds = new Box3().setFromObject(root)
  const center = normalizedBounds.getCenter(new Vector3())
  root.position.set(-center.x, -normalizedBounds.min.y, -center.z)
  root.updateMatrixWorld(true)
  return root
}

async function loadLocalGltfScene(url: string): Promise<Group> {
  const loaderUrl = new URL('./vendor/loaders/GLTFLoader.js', document.baseURI).href
  const { GLTFLoader } = await import(/* @vite-ignore */ loaderUrl) as typeof import(
    'three/examples/jsm/loaders/GLTFLoader.js'
  )
  const gltf = await new GLTFLoader().loadAsync(url)
  return gltf.scene
}

export function createSilverHairedGirlCache(
  loader: GltfSceneLoader,
  url: string,
): () => Promise<Group> {
  let cached: Promise<Group> | undefined
  return () => {
    if (!cached) {
      let loading: Promise<Group>
      try {
        loading = Promise.resolve(loader(url)).then(normalizeSilverHairedGirl)
      } catch (error) {
        loading = Promise.reject(error)
      }
      cached = loading.catch((error: unknown) => {
        cached = undefined
        throw new Error(`银发少女模型加载失败（${url}）：${describeError(error)}`, { cause: error })
      })
    }
    return cached
  }
}

export const loadSilverHairedGirl = createSilverHairedGirlCache(
  loadLocalGltfScene,
  SILVER_HAIRED_GIRL_ASSET_PATH,
)

export async function loadStageAssets(
  doc: Director3DSceneDoc,
  load: () => Promise<Group> = loadSilverHairedGirl,
  restore: typeof restoreImportedModel = restoreImportedModel,
): Promise<StageAssets> {
  // 一个场景只支持一个静态人物：这里只按第一个去找模板，多出来的会被画成人偶替身
  // （预览和导出都是），而且没有任何提示 —— 宁可明确拒绝
  const staticSubjects = doc.subjects.filter((subject) => subject.kind !== 'mannequin')
  if (staticSubjects.length > 1) {
    throw new Error(`一个场景只支持一个静态人物（收到 ${staticSubjects.length} 个）：多主体对戏还没做`)
  }
  const custom = doc.subjects.find((subject) => subject.kind === 'importedModel')
  if (custom) {
    try {
      const imported = await restore(custom.modelId!)
      return {
        importedModel: imported.template,
        persistence: imported.persistence,
        release: imported.dispose,
      }
    } catch (error) {
      throw new Error(
        `自定义模型恢复失败（${custom.fileName ?? custom.modelId}）：${describeError(error)}`,
        { cause: error },
      )
    }
  }
  if (!doc.subjects.some((subject) => subject.kind === 'silverHairedGirl')) return {}
  return { silverHairedGirl: await load() }
}
