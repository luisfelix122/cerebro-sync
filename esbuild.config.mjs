import esbuild from "esbuild";

const production = process.argv[2] === "production";
const githubClientId = process.env.CEREBRO_GITHUB_CLIENT_ID ?? "";

await esbuild.build({
  entryPoints: ["main.ts"],
  bundle: true,
  external: ["obsidian"],
  format: "cjs",
  target: "es2022",
  logLevel: "info",
  sourcemap: production ? false : "inline",
  minify: production,
  define: { __CEREBRO_GITHUB_CLIENT_ID__: JSON.stringify(githubClientId) },
  outfile: "main.js",
});
