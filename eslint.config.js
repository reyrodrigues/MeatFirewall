import hooks from "eslint-plugin-react-hooks"
import { defineConfig, globalIgnores } from "eslint/config"
import tseslint from "typescript-eslint"

/** Looks for mistakes only. How the code looks is Prettier's to decide. */
export default defineConfig(
  globalIgnores([
    "**/dist/",
    "**/target/",
    "**/node_modules/",
    "**/.astro/",
    "**/.cloudflare/",
    ".worktrees/",
    ".claude/",
    ".wrangler/",
    "fixtures/",
    "dist-release/",
    "**/test-results/",
    "**/playwright-report/",
  ]),
  {
    files: ["**/*.{ts,tsx}"],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      // Parsed JSON and test doubles are full of these. What comes from outside is checked with zod where it enters.
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      // Async to fit an interface, and functions taken out of objects that do not use `this`.
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/unbound-method": "off",
      // Some of them pick the type of a generic call, and its automatic fix can break that.
      "@typescript-eslint/no-unnecessary-type-assertion": "off",
      // `String(x ?? "")` of something unknown is how outside data is read here.
      "@typescript-eslint/no-base-to-string": "off",
      "@typescript-eslint/prefer-promise-reject-errors": ["error", { allowThrowingAny: true, allowThrowingUnknown: true }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true },
      ],
      "@typescript-eslint/no-unused-expressions": ["error", { allowShortCircuit: true, allowTernary: true }],
    },
  },
  {
    files: ["**/*.test.{ts,tsx}", "**/test/**", "**/e2e/**"],
    // Tests hand over odd things on purpose.
    rules: {
      "@typescript-eslint/no-misused-promises": "off",
      "@typescript-eslint/no-redundant-type-constituents": "off",
      "@typescript-eslint/only-throw-error": "off",
      "@typescript-eslint/prefer-promise-reject-errors": "off",
    },
  },
  {
    files: ["apps/desktop/src/**/*.{ts,tsx}"],
    plugins: { "react-hooks": hooks },
    // The plugin's other rules are for the React Compiler, which this app does not use.
    rules: { "react-hooks/rules-of-hooks": "error", "react-hooks/exhaustive-deps": "error" },
  },
)
