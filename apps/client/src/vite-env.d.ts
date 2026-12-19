/// <reference types="vite/client" />

declare const __APP_VERSION__: string

/** 构建期注入：见 apps/client/vite.config.ts 的 define（值由 scripts/build-info.mjs 生成） */
declare const __BUILD_INFO__: {
  version: string
  revision: string | null
  built_at: string | null
  dirty: boolean | null
}
