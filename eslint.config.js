/**
 * @module eslint.config
 *
 * Settings of `npm run lint`. The command reports, it is not a gate yet: the counts by rule are kept
 * in `docs/BACKLOG.md`. Code is checked in the environment it runs in — the browser for the client
 * and the scripts of the SCORM package, Node for the server and the tools.
 */
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";
import globals from "globals";

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // Built files, documents and the design system (it has a repository and checks of its own).
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "coverage/**",
      "docs/**",
      "out/**",
      "uploads/**",
      "vendor/**",
      "server/scorm/assets/vendor/**",
      "*.config.js",
      "*.config.ts",
    ],
  },
  {
    files: ["client/src/**/*.{ts,tsx}"],
    plugins: {
      "react-hooks": reactHooks,
    },
    languageOptions: {
      parserOptions: {
        ecmaFeatures: {
          jsx: true,
        },
      },
      globals: {
        ...globals.browser,
      },
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
    },
  },
  {
    files: ["server/**/*.ts", "shared/**/*.ts", "scripts/**/*.{js,mjs,cjs,ts}", "tools/**/*.{js,mjs}"],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    // Page scripts, and tools that hand code to a page.
    files: ["server/scorm/**/*.js", "scripts/**/*.{js,mjs}", "tools/**/*.{js,mjs}"],
    languageOptions: {
      globals: {
        ...globals.browser,
      },
    },
  },
  {
    // The runtime of the package is glued into one file, so its parts see each other's names.
    files: ["server/scorm/**/*.js"],
    rules: { "no-undef": "off" },
  },
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "@typescript-eslint/no-explicit-any": "warn",
    },
  },
);
