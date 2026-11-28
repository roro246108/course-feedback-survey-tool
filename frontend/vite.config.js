import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Dev-server proxy for /api. Used when VITE_API_URL is empty (same origin):
//   local Express:  VITE_DEV_PROXY_TARGET=http://localhost:5000 (default)
//   Floci:          VITE_DEV_PROXY_TARGET=http://<api-id>.execute-api.localhost.floci.io:4566
// changeOrigin rewrites Host (API Gateway routes by host); the browser's
// Origin header is forwarded unchanged for the backend CSRF check.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')

  return {
    plugins: [react(), tailwindcss()],

    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: env.VITE_DEV_PROXY_TARGET || 'http://localhost:5000',
          changeOrigin: true,
        },
      },
    },

    build: {
      outDir: 'dist',
      sourcemap: false,
    },
  }
})
