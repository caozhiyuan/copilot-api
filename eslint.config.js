import { dirname } from "node:path"
import { fileURLToPath } from "node:url"

import { createEslintConfig } from "./eslint.base.mjs"

const configDir = dirname(fileURLToPath(import.meta.url))

export default createEslintConfig({
  ignores: ["plugin/**", "desktop/**"],
  tsconfigRootDir: configDir,
  prettierPlugins: ["prettier-plugin-packagejson"],
  disableTypeCheckedFiles: [".agents/skills/**/*.mjs", "eslint.base.mjs"],
  testFiles: ["packages/remote/tests/**/*.test.ts"],
  extraConfigs: [
    {
      files: ["packages/core/tests/**/*.ts"],
      languageOptions: {
        parserOptions: {
          project: "./packages/core/tsconfig.test.json",
          projectService: false,
        },
      },
    },
  ],
})
