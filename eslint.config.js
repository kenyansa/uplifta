// @ts-check
import js from "@eslint/js";
import { defineConfig } from "eslint/config";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "**/build/**",
      "**/coverage/**",
      "**/.turbo/**",
      "**/.terraform/**",
      "**/playwright-report/**",
    ],
  },
  js.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: { ...globals.node },
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/switch-exhaustiveness-check": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      eqeqeq: ["error", "always"],
      "no-console": "error",
    },
  },
  {
    // Money is never a float (CLAUDE.md §5.1). Floating-point parsing of
    // amounts is banned outright; packages/money owns all amount arithmetic.
    files: ["**/*.ts", "**/*.tsx"],
    rules: {
      "no-restricted-globals": [
        "error",
        { name: "parseFloat", message: "Money is never a float. Use packages/money." },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Number",
          property: "parseFloat",
          message: "Money is never a float. Use packages/money.",
        },
      ],
    },
  },
  {
    // Brand colours only (CLAUDE.md §11.2): no hex, rgb() and the like in markup.
    files: ["**/*.tsx"],
    extends: [reactHooks.configs.flat.recommended],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...["Literal[value=PATTERN]", "TemplateElement[value.raw=PATTERN]"].map((selector) => ({
          selector: selector.replace(
            "PATTERN",
            "/(^|[^\\w&\\/])#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})\\b|\\b(rgba?|hsla?|oklch)\\(/i",
          ),
          message: "Use a brand colour class or COLORS from @uplifta/ui, not an ad-hoc colour.",
        })),
      ],
    },
  },
  prettier,
);
