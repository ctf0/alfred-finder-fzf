const { defineConfig } = require("eslint/config");
const raycastConfig = require("@raycast/eslint-config");

module.exports = defineConfig([
  // Generated or kit-managed files; this config file itself uses require() on purpose (Raycast's CJS template).
  // ESLint does not read .gitignore, so Swift build output (incl. Raycast macro bindings) is listed here.
  {
    ignores: [
      "raycast-env.d.ts",
      "eslint.config.js",
      ".raycast-build/**",
      ".raycast-kit/**",
      "**/.build/**",
      "**/.raycast-swift-build/**",
      "**/.swiftpm/**",
      "**/compiled_raycast_swift/**",
    ],
  },
  ...raycastConfig,
]);
