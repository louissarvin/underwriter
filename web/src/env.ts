import { createEnv } from '@t3-oss/env-core'
import { z } from 'zod'

const prod = import.meta.env.PROD

export const env = createEnv({
  clientPrefix: 'VITE_',
  client: {
    // Production builds must name the API and the public site origin
    VITE_API_URL: prod ? z.url() : z.url().default('http://localhost:3700'),
    VITE_SITE_URL: prod ? z.url() : z.url().default('http://localhost:3201'),
    VITE_SOLANA_RPC_URL: z.url().default('https://api.devnet.solana.com'),
  },
  runtimeEnv: import.meta.env,
  emptyStringAsUndefined: true,
})
