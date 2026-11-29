# Cerebro Sync

An Obsidian plugin that incrementally synchronizes a vault with a GitHub repository using only Obsidian APIs. It works on desktop and Android without Git or Node runtime APIs in the shipped plugin.

## Build and validate

```powershell
npm ci
npm run build
npm run typecheck
npm run lint
npm test -- --run
```

`validate:test-vault` is intentionally not part of automated CI. It installs the built plugin into the disposable ignored path `.tmp/cerebro-sync-test-vault`; it never opens, modifies, or reads a real vault.

## CI quality gates

GitHub Actions runs the stable `quality-gates` check for every pull request and every push to `main`. The check uses a clean lockfile install and runs build, typecheck, lint, and non-watch tests without secrets, live GitHub integration tests, vault access, releases, or deployments.

CI changes are delivered first through an approved issue and a separate `ci/*` pull request with one `type:chore` label. Keep the repository private until its hosted `quality-gates` run succeeds and the check is required by repository rules. PR #2 remains untouched until this CI work is merged and its existing receipt is validated against the updated base.

## GitHub setup

Set `CEREBRO_GITHUB_CLIENT_ID` **at build time** to enable GitHub device flow:

```powershell
$env:CEREBRO_GITHUB_CLIENT_ID = "your-public-client-id"
npm run build
```

Only the public client ID is embedded. Do not put a client secret, PAT, or any credential in source, build arguments, logs, or release artifacts. If this variable is absent, the settings UI clearly marks device flow unavailable and the masked manual personal-access-token fallback continues to work.

The plugin stores credentials only in its own `.obsidian/plugins/cerebro-sync/data.json`, which is unconditionally excluded from syncing. Signing out deletes the token while retaining sync metadata. GitHub integration tests are opt-in: set `CEREBRO_GITHUB_TEST=1` together with explicit test credentials; they skip by default.

## What gets synced

- Every note and attachment in the vault, plus `.obsidian/app.json`, `appearance.json`, `core-plugins.json`, `hotkeys.json` and `.obsidian/snippets/*.css`.
- Never synced (silently skipped on both sides): other `.obsidian` files such as `workspace.json` and `plugins/`, this plugin's own data, `.cerebro-sync/`, `.git/` and `.trash/`.
- The target repository must already have at least one commit on the selected branch (create it on GitHub with "Add a README file"). An empty repository has no branch to sync against.

## Release setup

1. Create/configure the GitHub OAuth application outside this repository and copy only its public client ID into the release build environment.
2. Build and run all validation commands above.
3. Confirm the disposable test-vault script, not a real vault, was used.
4. Publish the generated `main.js`, `manifest.json`, and release notes; never publish `data.json` or credentials.