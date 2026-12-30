# Full mode (macOS only so far)

```bash
zsh <this skill's folder>/scripts/scan.sh --full
```

It prints the normal table with up to 15 rows, then the STORAGE ANALYSIS block, then the details. It took 68 s on one busy Mac, and longer with test suites running next to it. On Windows, say that full mode isn't there yet and run the plain scan.

## Rows only full mode has

| Row | back | rec | What the action does |
|---|---|---|---|
| Duplicate git objects in a repo | none | yes | `repack.py <repo>` writes one pack, compares the object list before and after, and puts the old packs back if anything is missing. |
| Homebrew: N old versions | none | yes | `brew-old.sh --apply` checks that nothing runs from an old version, then runs `brew cleanup`. |
| Images and PDFs older than N d in Claude chats | gone | never | `chat-images.py --days N --apply` replaces each one with a short text note. |

They follow the same rules as other rows: over 200 MB, and only what the user approved.

**Git repacks.** `repack.py` skips repos that borrow objects from another repo, partial clones and repos where another git command is writing.

**Homebrew.** `brew cleanup` takes every old version at once, so one that still runs (a database upgraded but not restarted) holds the row. HELD BACK names it.

**Claude chats.** This row exists only when `chat_image_days` is above 0. At 0, the default, no chat is opened, and the analysis gives only the size of the chat folders. The images can't be had back, so:
- Don't turn the setting on yourself, and don't run `chat-images.py --apply` without it. When chats take a lot of space, tell the user the setting exists and what it does.
- The row stays out of rec. The user has to name its ID.
- Every line, all text and the file dates stay, and the chat still resumes. An image the user might want later is gone, so say that before they pick it.
- Skipped: chats of running sessions, files a process has open, files written in the last 30 minutes, and anything in `never-touch.txt`. A `keep` line in `decisions.tsv` for a chat folder turns the row off.
- When claude runs but no session file says which chat is its own, the script changes nothing and exits 3.
- The first run reads every chat once, which took about 30 s for 22 GB. Later runs read only what changed. The log of changed chats is `~/.local/state/storage-reclaim/chat-images.log`.

## The analysis block

- **Trend.** One column per day, from the saved snapshots of the last 45 days. "keeps growing" means it never shrank between columns. "mostly X" names the subfolder behind the growth. It needs `dua` and snapshots from two different days.
- **Claude chats.** With the setting off, how big the chat folders are. With it on, how many GB of images are still too young to go, and when the last clean-up ran.
- **Not visible.** Used space that no walk could read, when it's 1 GB or more. macOS hides Trash, Movies, Pictures and Music. Show the printed `du` command for the user to paste in Terminal.app, which may need Full Disk Access itself. Don't suggest Full Disk Access for the editor or terminal the agents run in: every agent there could then read Mail and Messages.

Add one or two sentences of your own on why the top growers grow. Look inside the folder first, and say so when you can't tell.
