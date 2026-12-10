//  @ts-check

import { tanstackConfig } from '@tanstack/eslint-config'

export default [{ ignores: ['src/lib/api/schema.d.ts', 'src/routeTree.gen.ts', '.output/**', 'design-src/**', 'eslint.config.js', 'prettier.config.js'] }, ...tanstackConfig]
