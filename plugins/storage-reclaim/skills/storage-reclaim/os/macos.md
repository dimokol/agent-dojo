# storage-reclaim on macOS

Needs zsh, `lsof` and python3. `dua` (`brew install dua-cli`, 2.43 or newer) makes the scan faster and adds the what-grew diff.

## Scan

```bash
zsh <this skill's folder>/scripts/scan.sh
```

It writes only its snapshots (`~/.local/state/storage-reclaim/`) and the keep-lists on the first run. `--full` adds the analysis and up to three more kinds of row: see `references/full.md`. Never run `dua flamegraph`: it opens the user's browser and can't write to a file.

## Delete

- Re-check in use: the ACTIONS command for a delete row is `zsh scripts/recheck.sh --rm -- <paths>`. It re-checks open files, cwds, command lines, running apps (`apps.tsv`), dev processes in the repo, never-touch, `.git` and `.env` files and folders that hold a git checkout (real paths too, through symlinks). A process that only runs from the repo's own bin folder doesn't hold it (Homebrew is a git repo, and every `git` runs from it). It deletes only the paths that pass, and prints what each freed (du and df) with free space before and after. Run it as printed.
- R rows: give the user the exact `sudo` command to paste into Terminal.app. The `!` prefix can't answer a password prompt.
- `rm -rf` can stop partway through a tree without write permission. Run `chmod -R u+w` and finish, or report the folder as still there.
- Measure free space with `df` on `/System/Volumes/Data`, not `/`, which is a sealed system snapshot.

## Traps the scan flags

- **Simulator runtimes an Xcode update dropped from the asset catalogue** (`/System/Library/AssetsV2/*/…xml`). Deleting one with `simctl` or Xcode unlists it, but its `.asset` folder stays and System Integrity Protection blocks `sudo rm`. Only Recovery mode frees it. Say so before deleting such a runtime.
- **Browser profiles in `~/Library/Caches`** (Playwright MCP profiles and the like) hold logins. Only `Cache`, `Code Cache`, `GPUCache` and `GrShaderCache` inside a closed profile may go.
- **Cloned `node_modules`** share their blocks on APFS. `du` said 1.08 GB for one and deleting it freed 0.03 GB. The map counts shared blocks once, so trust the table and the `df` figure over `du`.
- **Brave's `code_sign_clone` folders** in `/private/var/folders` look huge and always read as open. The 21 on one Mac held about 30 MB: skip them.
- **pnpm stores** are hardlinked into projects: `pnpm store prune`, never `rm`.
- **`~/.cache`** mixes caches with app data. Judge each subfolder.
- **Installers**: a `.dmg` or `.pkg` can go once the app is in /Applications.
- **Swap** shares the disk and returns when apps close.
- **Privacy**: the map's `.html` and `.stacks` files list every folder name in the home folder. Don't attach them anywhere.
