# Shell and Git lessons

- **Whole-block conflict edits**: resolve rebase conflicts as whole blocks with exact-match structured edits, read the region back in full, and run text gates + typecheck before `git rebase --continue` (`#1404`).
- **Zsh `nomatch` and `status`**: quote globs or discover paths with `rg --files` so zsh `nomatch` never aborts a search (`#1481`); never assign `status=...` in zsh (`#1533`).
- **No `git checkout --` over fixes or `git stash`**: copy a fixed file to a temp path before swapping `git show HEAD:<path>` for a negative control (`#1534`); compare baselines via `git diff` / `git show`, never `git stash` (`#1606`).
- **No force-push on reused branches**: push under a new branch name rather than force-pushing an already-landed branch (`#1656`).
- **Preserve exit codes**: never pipe `git commit` into `tail`/`grep` (`#1656`), never pipe long runs into `head` (`SIGPIPE`, `#1684`), and read piped exits via `PIPESTATUS[0]` under `set -o pipefail` (`#2163`).
- **No `sed -i` on source code**: use exact-match structured edits so regexes never unbalance delimiters (`#1692`).
- **Kill by owned PID only**: record PIDs (`scripts/owned-process.mjs`) and kill only your own PID/process group; never `pkill -f` (`#1635`, `#1656`).
