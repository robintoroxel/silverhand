# Silver Hand

See [README.md](README.md) for what the app does, its setup and its layout.

## One worktree and one app server per session

Several sessions may work on this repo at once. Each session that changes code or runs the app uses its own git worktree and its own app server.

**Start: create a worktree.** Never edit, switch branches or stash in the main checkout: it may hold someone's uncommitted work. From the main checkout:

```bash
git fetch origin
git worktree add .claude/worktrees/<branch> -b <branch> origin/main
cd .claude/worktrees/<branch>
uv sync --all-packages                        # its own .venv: the main one runs the main checkout's code
(cd frontend && npm install && npm run build)
```

**Data: use a copy.** `data/` is gitignored, so a new worktree has none. Copy only the datasets you need from the main checkout (all of them are about 3 GB), or generate them with `uv run silverhand-synth --dataset <name>`:

```bash
mkdir -p data && cp -r <main checkout>/data/atelier data/
```

Do not symlink `data/` or point `SILVERHAND_DATA` at another checkout: the server writes `control.sqlite` and `cache/` there.

**Server: run your own, on a free port.** Port 8000 is the default and may belong to the user or another session. Check with `ss -ltn`, then run this from the worktree as a background task:

```bash
PORT=<free port> uv run silverhand-api        # serves this worktree's frontend/dist
```

- Use only your own server to check your changes, and never stop or reuse one you did not start.
- After a frontend change, run `npm run build` again and reload the page.
- `npm run dev` proxies `/api` to port 8000 (`frontend/vite.config.ts`), which is probably not your server. If you need it, point the proxy at your port, pass `-- --port <free port>`, and do not commit the proxy change.

**End: shut the server down once the PR is open.** Stop your app server, and the Vite server if you started one, by its task or process id, not with `pkill` by name. Check with `ss -ltn` that the port is free. If you need the app again for review fixes, start it again and stop it when they are pushed.

## A version and a release for every PR

**In the PR: bump the version.** A new feature or a removal raises the minor version (0.7.1 → 0.8.0). A fix, a refinement or a docs change raises the patch (0.7.1 → 0.7.2). Change it everywhere it appears, and check with `grep -rn --exclude-dir=node_modules '<old version>' .` that none is left:

- the four `pyproject.toml` files (root, `backend`, `synth`, `lib/silverhand`), then `uv lock`
- `frontend/package.json` and `frontend/package-lock.json` (`npm install` updates the lock)
- `version=` in `backend/src/silverhand_backend/main.py` and `VERSION` in `frontend/src/App.tsx`
- the first line of `README.md`: the new number, plus a sentence on what this version changes if it is a minor one
- a new section at the top of `CHANGELOG.md`: `## <version> · <date>`, a one-line summary, then one `- <PR title> (#<number>)` per PR (add the number once the PR is open). The app shows this file when the version in its header is clicked

Put the version in the PR title or the body. If `main` gets a version of its own while your PR is open, rebase and take the next number up.

**After the merge: tag and release it.** Tag the merge commit, push the tag by its full ref (a branch named like a version would otherwise clash), and create a release that lists the PR:

```bash
git fetch origin
git tag -a v<version> <merge commit> -m "Silver Hand <version>: <summary>"
git push origin refs/tags/v<version>:refs/tags/v<version>
gh release create v<version> --verify-tag --title "Silver Hand <version>" --notes "<summary>

- <PR title> (#<number>)"   # the same text as its CHANGELOG.md section
```

If you are not around when it merges, the next session to open a PR tags and releases any merged PR that has no tag yet. Do not name branches like versions (`v0.2.1`).
