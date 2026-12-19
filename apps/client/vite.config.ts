import path from 'node:path'

import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

import pkg from './package.json' with { type: 'json' }
import {
  buildInfoPlugin,
  collectBuildInfo,
  serializeBuildInfo,
} from '../../scripts/build-info.mjs'

// 构建期算一次，值被编译进 bundle：之后仓库 HEAD 再变，旧包身份也不跟着变。
// 无 .git 时 revision/dirty 是 null，不会伪造。
const buildInfo = collectBuildInfo({
  root: path.resolve(__dirname, '../..'),
  version: pkg.version,
})

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(buildInfo.version),
    // 与产物里的 build-info.json 用同一个序列化函数，保证逐字节一致
    __BUILD_INFO__: serializeBuildInfo(buildInfo),
  },
  base: './',
  plugins: [react(), buildInfoPlugin(buildInfo)],
  resolve: {
    alias: { '@': path.resolve(__dirname, 'src') },
  },
  server: { port: 5173, strictPort: true },
  test: {
    include: ['src/**/*.test.{ts,tsx}'],
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
  },
})
