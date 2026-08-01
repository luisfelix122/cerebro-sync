import js from "@eslint/js";
import parser from "@typescript-eslint/parser";
import plugin from "@typescript-eslint/eslint-plugin";

const browserGlobals = { crypto: "readonly", BufferSource: "readonly", TextEncoder: "readonly", TextDecoder: "readonly", AbortSignal: "readonly", AbortController: "readonly", HTMLElement: "readonly", HTMLInputElement: "readonly", window: "readonly", setTimeout: "readonly", clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", btoa: "readonly", atob: "readonly", console: "readonly", process: "readonly" };
export default [
  { ignores: ["main.js", "node_modules", ".atl", ".tmp"] },
  { files: ["**/*.mjs"], languageOptions: { globals: { ...browserGlobals, process: "readonly" } } },
  js.configs.recommended,
  { files: ["**/*.ts"], languageOptions: { parser, globals: browserGlobals }, plugins: { "@typescript-eslint": plugin }, rules: { ...plugin.configs.recommended.rules } },
];
