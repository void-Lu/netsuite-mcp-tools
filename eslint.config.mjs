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
    files: ["src/config/**/*.ts", "src/services/**/*.ts", "src/ui/**/*.ts"],
    ignores: ["src/services/redacted-logger.ts", "src/test/**"],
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
    files: ["src/ui/**/*.ts"],
    rules: {
      "no-restricted-syntax": ["error",
        { selector: "AwaitExpression > CallExpression[callee.property.name='showInformationMessage'][arguments.length=1]", message: "Do not await a notification without action buttons." },
        { selector: "AwaitExpression > CallExpression[callee.property.name='showWarningMessage'][arguments.length=1]", message: "Do not await a notification without action buttons." },
        { selector: "CallExpression[callee.object.property.name='label'][callee.property.name='startsWith']", message: "Branch on the QuickPick item's typed action, not its label." },
        { selector: "BinaryExpression[operator=/^(===|!==)$/][left.property.name='label'][right.type='Literal']", message: "Branch on the QuickPick item's typed action, not its label." },
        { selector: "BinaryExpression[operator=/^(===|!==)$/][right.property.name='label'][left.type='Literal']", message: "Branch on the QuickPick item's typed action, not its label." },
        { selector: "BinaryExpression[operator=/^(===|!==)$/][right.type='Literal'] > ChainExpression > MemberExpression[property.name='label']", message: "Branch on the QuickPick item's typed action, not its label." },
        { selector: "BinaryExpression[operator=/^(===|!==)$/][left.type='Literal'] > ChainExpression > MemberExpression[property.name='label']", message: "Branch on the QuickPick item's typed action, not its label." }
      ]
    }
  },
  {
    files: ["src/services/**/*.ts"],
    ignores: ["src/services/redacted-logger.ts", "src/test/**"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "Property[key.name='profileId'] > CallExpression[callee.property.name='slice']",
        message: "Use redactIdentifier for profileId log fields."
      }]
    }
  },
  {
    ignores: ["out/**", "node_modules/**", "coverage/**"]
  }
);
