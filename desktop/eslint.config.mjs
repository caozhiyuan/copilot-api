import reactHooks from 'eslint-plugin-react-hooks'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createEslintConfig } from '../eslint.base.mjs'

const configDir = dirname(fileURLToPath(import.meta.url))

export default createEslintConfig({
  ignores: [
    'node_modules/**',
    'out/**',
    'release/**',
    'dist/**',
    '*.tsbuildinfo',
    'electron.vite.config.*.mjs',
  ],
  tsconfigRootDir: configDir,
  projectService: {
    allowDefaultProject: ['eslint.config.mjs', 'scripts/ensure-electron.mjs'],
  },
  singleQuote: true,
  plugins: {
    'react-hooks': reactHooks,
  },
  extraRules: {
    'react-hooks/rules-of-hooks': 'error',
    'react-hooks/exhaustive-deps': 'error',
  },
  disableTypeCheckedFiles: [
    'eslint.config.mjs',
    'scripts/ensure-electron.mjs',
    'desktop/eslint.config.mjs',
    'desktop/scripts/ensure-electron.mjs',
  ],
  testFiles: ['tests/**/*', 'desktop/tests/**/*'],
})
