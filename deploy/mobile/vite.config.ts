import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  base: './',
  // 联调钩子：RV_UPDATE_FEED_URL / RV_UPDATE_APK_URL 仅构建时注入，
  // 默认空串 → updateCheck.ts 回落到 GitHub updater 标签的生产地址。
  define: {
    __RV_UPDATE_FEED_URL__: JSON.stringify(process.env.RV_UPDATE_FEED_URL ?? ''),
    __RV_UPDATE_APK_URL__: JSON.stringify(process.env.RV_UPDATE_APK_URL ?? ''),
  },
  clearScreen: false,
  server: {
    port: 5150,
    strictPort: true,
  },
  preview: {
    port: 5151,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
