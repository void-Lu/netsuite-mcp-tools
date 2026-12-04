import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error"
    }
  },
  {
    files: ["src/config/environment-store.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["node:fs", "node:fs/promises", "fs", "fs/promises"],
          message: "Use the shared filesystem helpers in src/util/files.ts."
        }]
      }]
    }
  },
  {
    ignores: ["out/**", "node_modules/**", "coverage/**"]
  }
);
