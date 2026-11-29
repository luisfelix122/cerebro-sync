Install or update with BRAT: add the beta plugin `luisfelix122/cerebro-sync`.

## Fixes in 0.1.2
- Sync now works on real vaults: `.obsidian/workspace.json`, other plugins, `.git/` and `.trash/` are skipped instead of aborting the sync.
- Files deleted on both devices no longer block the sync.
- A first sync with nothing to transfer stores its baseline, so it stops asking for confirmation.
- Conflicts on `.pptx`, `.webp`, `.docx` and other non-text files keep both copies intact instead of inserting text markers.

## Notes
- The GitHub branch must have at least one commit.
- Do not run Obsidian Git on the same repository at the same time.
- Assets contain only `main.js` (with the public OAuth client ID) and `manifest.json`; no credentials.
