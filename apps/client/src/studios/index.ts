/**
 * 内置创作工作台（图像编辑台 / 视频剪辑台）对外入口。
 *
 * 外层接入只需要三样东西：
 *   1. 一个 `StudioSeed`：带 auth 取好的 Blob + 名称 + MIME（不要传 URL/token）；
 *   2. 一个 `onExported` 回调：把产物当作 **新素材** 落库（新 asset，绝不覆盖原件）；
 *   3. 打开/关闭状态。
 *
 * 详见 /tmp/huabu-studios-integration-notes.md 的接线说明。
 */
export { PhotoStudio, type PhotoStudioProps } from '@/studios/photocraft/PhotoStudio'
export { FilmStudio, type FilmStudioProps } from '@/studios/filmcraft/FilmStudio'
export { Director3DStudio, type Director3DStudioProps } from '@/studios/director3d/Director3DStudio'
export { StudioHost } from '@/studios/host/StudioHost'
export {
  StudioLauncher,
  type StudioAssetSource,
  type StudioLauncherProps,
} from '@/studios/host/StudioLauncher'

export {
  STUDIO_CHANNEL,
  STUDIO_EVENTS,
  STUDIO_METHODS,
  STUDIO_PROTOCOL_VERSION,
  originAllowed,
  parseStudioMessage,
  resolveOriginPolicy,
  type OriginPolicy,
  type StudioEventMessage,
  type StudioMessage,
  type StudioRequestMessage,
  type StudioResponseMessage,
} from '@/studios/bridge/protocol'

export { StudioRpc, StudioRpcError, type StudioRpcOptions } from '@/studios/bridge/rpc'

export {
  MAX_STUDIO_FILE_BYTES,
  ObjectUrlRegistry,
  StudioMediaError,
  assertBatchSize,
  blobToArrayBuffer,
  formatBytes,
  formatOf,
  isStudioMimeAllowed,
  mediaKindOf,
  mimeAllowedForStudio,
  mimeForFormat,
  normalizeMime,
  sanitizeFileName,
  toStudioFile,
} from '@/studios/media/files'

export {
  STUDIO_RESOURCES,
  installedSizeLabel,
  studioResource,
  type StudioResourcePin,
} from '@/studios/resources/registry'

export {
  missingResourceMessage,
  probeStudioResource,
  studioBaseUrl,
  studioEntryUrl,
  type StudioResourceState,
} from '@/studios/resources/availability'

export type {
  StudioCapability,
  StudioExportArtifact,
  StudioFile,
  StudioHello,
  StudioHostProps,
  StudioImportResult,
  StudioKind,
  StudioNotice,
  StudioPersistOutcome,
  StudioSeed,
} from '@/studios/types'
