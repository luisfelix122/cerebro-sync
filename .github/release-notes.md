Install or update with BRAT: add the beta plugin `luisfelix122/cerebro-sync`.

## New in 0.1.4
- "Connect in browser" now opens GitHub, copies the code and keeps it on screen in a window that closes by itself once you authorize. GitHub login requests now ask for JSON responses.

## New in 0.1.3
- An existing vault can join its repository safely: files identical to GitHub are recognised without re-uploading or downloading them, and files that differ become conflicts that keep both versions instead of silently overwriting GitHub.

## Fixes since 0.1.1
- Sync now works on real vaults: `.obsidian/workspace.json`, other plugins, `.git/` and `.trash/` are skipped instead of aborting the sync.
- Files deleted on both devices no longer block the sync.
- A first sync with nothing to transfer stores its baseline, so it stops asking for confirmation.
- Conflicts on `.pptx`, `.webp`, `.docx` and other non-text files keep both copies intact instead of inserting text markers.

## Notes
- The GitHub branch must have at least one commit.
- Do not run Obsidian Git on the same repository at the same time.
- Assets contain only `main.js` (with the public OAuth client ID) and `manifest.json`; no credentials.
