import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(".tmp", "cerebro-sync-test-vault");
const plugin = resolve(root, ".obsidian", "plugins", "cerebro-sync");
await rm(root, { recursive: true, force: true });
await mkdir(plugin, { recursive: true });
await cp("main.js", resolve(plugin, "main.js"));
await cp("manifest.json", resolve(plugin, "manifest.json"));
await writeFile(resolve(plugin, "data.json"), JSON.stringify({ metadata: { version: 1, repo: { owner: "", name: "", branch: "" }, device: { id: "", label: "" }, base: { commit: "", tree: "" }, paths: {}, conflicts: [] } }, null, 2));
console.log(`Validated disposable test vault at ${root}`);
