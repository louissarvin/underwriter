import { defineConfig, loadEnv } from 'vite'
import { devtools } from '@tanstack/devtools-vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import viteReact from '@vitejs/plugin-react'
import viteTsConfigPaths from 'vite-tsconfig-paths'
import tailwindcss from '@tailwindcss/vite'
import { nitro } from 'nitro/vite'

const origin = (url: string) => new URL(url).origin

export default defineConfig(({ command, mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const build = command === 'build'
  if (build) {
    for (const k of ['VITE_API_URL', 'VITE_SITE_URL'])
      if (!env[k]) throw new Error(`${k} is required for production builds`)
  }
  const api = origin(env.VITE_API_URL || 'http://localhost:3700')
  const rpc = origin(env.VITE_SOLANA_RPC_URL || 'https://api.devnet.solana.com')

  // No default-src or script-src: the theme bootstrap and router state are inline and no nonce support is wired
  const csp = [
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    `connect-src 'self' ${api} ${rpc}`,
  ].join('; ')

  return {
    plugins: [
      devtools(),
      viteTsConfigPaths({ projects: ['./tsconfig.json'] }),
      tailwindcss(),
      tanstackStart(),
      nitro({
        routeRules: build
          ? {
              '/**': {
                headers: {
                  'x-content-type-options': 'nosniff',
                  'referrer-policy': 'strict-origin-when-cross-origin',
                  'content-security-policy': csp,
                  'x-frame-options': 'DENY',
                },
              },
            }
          : {},
      }),
      viteReact(),
    ],
  }
})
