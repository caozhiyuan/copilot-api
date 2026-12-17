import eslint from "@eslint/js"
import gitignore from "eslint-config-flat-gitignore"
import prettier from "eslint-plugin-prettier/recommended"
import unusedImports from "eslint-plugin-unused-imports"
import { defineConfig } from "eslint/config"
import globals from "globals"
import tseslint from "typescript-eslint"

export function createEslintConfig(options) {
  const {
    ignores,
    tsconfigRootDir,
    projectService = true,
    singleQuote = false,
    plugins = {},
    extraRules = {},
    prettierPlugins = [],
    disableTypeCheckedFiles = [],
    testFiles = [],
    extraConfigs = [],
  } = options

  return defineConfig(
    { ignores },
    { linterOptions: { reportUnusedDisableDirectives: "off" } },
    gitignore(),
    eslint.configs.recommended,
    ...tseslint.configs.recommendedTypeChecked,
    prettier,
    {
      languageOptions: {
        globals: { ...globals.browser, ...globals.node },
        parserOptions: {
          projectService,
          tsconfigRootDir,
        },
      },
      plugins: {
        "unused-imports": unusedImports,
        ...plugins,
      },
      rules: {
        "@typescript-eslint/no-misused-promises": [
          "error",
          { checksVoidReturn: false },
        ],
        "@typescript-eslint/no-unused-vars": [
          "error",
          {
            argsIgnorePattern: "^_",
            caughtErrorsIgnorePattern: "^_",
            destructuredArrayIgnorePattern: "^_",
            ignoreRestSiblings: true,
            varsIgnorePattern: "^_",
          },
        ],
        "prettier/prettier": [
          "error",
          {
            experimentalOperatorPosition: "start",
            experimentalTernaries: true,
            plugins: prettierPlugins,
            semi: false,
            singleQuote,
          },
        ],
        "unused-imports/no-unused-imports": "error",
        ...extraRules,
      },
    },
    ...(disableTypeCheckedFiles.length > 0 ?
      [
        {
          files: disableTypeCheckedFiles,
          ...tseslint.configs.disableTypeChecked,
        },
      ]
    : []),
    ...(testFiles.length > 0 ?
      [
        {
          files: testFiles,
          rules: {
            "@typescript-eslint/await-thenable": "off",
            "@typescript-eslint/require-await": "off",
          },
        },
      ]
    : []),
    ...extraConfigs,
  )
}
