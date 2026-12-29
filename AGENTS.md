# Development Rules

## This repository

`janbam/pi-classic` is a hard fork of [`earendil-works/pi`](https://github.com/earendil-works/pi), taken at v1.12.0 on 28 December 2026. It holds Classic Pi, the terminal coding agent. Pi Roam is a different product in another repository.

- There is no upstream remote and there are no merges from upstream. Don't add one.
- Pick a single fix or feature by hand when it is worth having. Name its source, the upstream commit or PR, in the commit message.
- Nothing goes back: never open an issue, PR or comment in `earendil-works/pi` from work here, and check the target repository of every `gh` command.
- There are no releases and no npm publishing. The packages keep their `@earendil-works/*` names, because extensions import them.
- `JANBAM_DOCS/FORK_MODS.md` records how this fork differed from upstream up to the split, and why. Read it before you change a behaviour it describes, and keep that behaviour unless asked.
- Jan's `pi` command runs `~/src/pi-classic/packages/coding-agent/dist`. Leave that checkout on `main` with a working build, and do larger work in a worktree without a colon in its path.
- The bundled model list is generated at build time. At run time Pi also takes newer lists from pi.dev. pi.dev picks them by the version Pi reports: once upstream's lists need a newer client than 1.12.0, this one keeps getting the last list that still fits, and new models then come only from a build.

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- Before recommending a fix design, check how sibling implementations (other adapters, providers, commands) handle the same concern, and follow that pattern. If you deviate, say why.
- No `any` unless absolutely necessary.
- Never tell the members of a typed union apart with `in` (`"report" in entry`): make it a tagged union (a `kind` field) and switch on the tag. `in` is only for values of unknown type at a trust boundary (wire input, files, Node errors), for feature detection, and for stored or frozen wire formats that a version bump would have to change (say so in a comment).
- No runtime checks of values whose types TypeScript already guarantees (no `typeof`/`instanceof`/`Array.isArray`/shape guards on typed parameters, typed callback results or typed declarations). Validate only at decided trust boundaries (wire input, schema-checked arguments and params).
- Never compare values by serializing them (`JSON.stringify`, canonical JSON, a joined text key): it allocates on every comparison, also when nothing changed. Compare by identity where the value is shared, else field by field (a set of names: same size and each name in the other). Where a text key is unavoidable (a `Map` key), build it once and keep it.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly; the helpers account for source checkouts, npm installations, and standalone binaries.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `TUI_KEYBINDINGS` (`packages/tui`) or `APP_KEYBINDINGS` (`packages/coding-agent`) so they stay configurable.
- Never modify `packages/ai/src/models.generated.ts` directly; update the catalog definitions in `packages/ai/catalog/` instead (see its README), then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes. The generated model data in `packages/ai/src/providers/data/` is gitignored: never stage it, and don't look for it in git history.

## Reviews

- When reviewers (subagents or other sessions) report while others are still reviewing, do not summarize or relay their findings piecemeal. Wait until every report is in, then give one report that covers all of them.

## Commands

- After code changes (not docs), and before every commit: `npm run check` at the repository root (full output, no tail). Its checks run side by side: Biome over the files changed against `origin/main` (`npm run check:all` lints every file, as CI does), TypeScript incremental (its build info in `node_modules/.cache/check`), the repository's own checks. Warm it takes a few seconds; the first run in a fresh worktree about 6 s. The pre-commit hook runs it too. Fix all errors, warnings, and infos before committing. Does not run tests.
- Shared test workers (coding-agent): its test files share worker processes (`isolate: false`), so a module is loaded once per worker, not once per file. A test file leaves nothing behind for the files after it: use `vi.stubEnv`, `vi.stubGlobal` and `vi.spyOn` (undone after each test), never assign `process.env` directly; don't count calls on a module object other files also use (`vi.spyOn(lockfile, "lock")` then `toHaveBeenCalledTimes`): filter the calls by your own arguments. `vitest.shared-setup.ts` puts back the environment, working directory and real timers after each file.
- Isolated test files: a file runs in a fresh module graph (the package's `*-isolated` project) when it calls `vi.mock`/`vi.doMock` (found automatically, `vitest.base.ts` `isolatedTestFiles`) or needs module state no other file touched (a module-level cache, counter or registry seeded on first use): mark it with a line `// vitest: isolated (<why>)` after its head comment. Prefer making the test independent of module state; mark it only when that isn't possible. A test that passes alone but fails in the full run is almost always a leak from an earlier file in the same worker, or a dependency on fresh module state.
- Run `npm run build` after finishing a code change, before the final `npm run check`: a stale `dist/` makes the runnable `pi` disagree with the source, and tests that import built packages need it. Never use it to type check or lint: that is `npm run check`.
- Never run `npm test` unless requested by the user.
- Never wait with `sleep N` (`Start-Sleep`) for a command to finish: start it in the background, keep its pid and a log, and wait on the effect, always under a timeout, then read the log. A fixed sleep either wastes the time or wakes too early.
  - POSIX shells: `nohup … > log 2>&1 & pid=$!`; its end `timeout 900 tail --pid=$pid -f /dev/null`; a line in its log `timeout 900 grep -q -m1 '<pattern>' <(tail -F log)`.
  - PowerShell: `$p = Start-Process <exe> -ArgumentList … -RedirectStandardOutput log.txt -RedirectStandardError err.txt -NoNewWindow -PassThru`; its end `Wait-Process -Id $p.Id -Timeout 900`; a line in its log `Start-Job { Get-Content <full path>\log.txt -Wait | Select-String '<pattern>' | Select-Object -First 1 } | Wait-Job -Timeout 900`.
- `./test.sh` needs `rg` (ripgrep) and `fd` on `PATH`. Its isolated home has no tools and coding-agent tests run offline. If Pi already installed both, run `PATH="$PATH:$HOME/.pi/agent/bin" ./test.sh`.
- Never run the full vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. For all non-e2e tests, run `./test.sh` from the repo root. It runs `packages/*` only. Otherwise run specific tests from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- Never stream the full `./test.sh` output into the conversation. Capture it in a unique `/tmp` log, preserve the suite's exit status, and print only compact failure and summary lines: `test_log=$(mktemp /tmp/pi-test.XXXXXX.log); ./test.sh >"$test_log" 2>&1; test_status=$?; rg -n 'FAIL|Failed Tests|Test Files|Tests|npm error' "$test_log"; printf 'Full log: %s\n' "$test_log"; exit "$test_status"`. Do not add context lines to this initial filter because dot-reporter lines can be enormous. Inspect only the relevant failure ranges in the retained log when more detail is needed instead of rerunning the suite.
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- For a regression test of a GitHub issue, add a comment with the issue number next to the test. Bare numbers in older tests are upstream's; write ours as `janbam/pi-classic#15`.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- Never commit unless the user asks.

## Dependency and Install Security

- Treat npm dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless the user asks.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/install-lock/` needs regen, run `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry in that script; never add one silently.
- Git hooks live in `.husky/` (tracked). In the main checkout, `npm install` (`prepare`) and `npm run build` set `core.hooksPath` to `.husky` if unset (`scripts/git-hooks.mjs`). Linked worktrees share this setting and never change it during setup. To enable the hooks for one commit without changing shared config, use `git -c core.hooksPath=.husky commit`.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Don't bypass unless the user wants the lockfile change committed.

## Git

Multiple pi sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

Committing:

- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/ai/src/models.generated.ts` and `image-models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,docs,test,chore}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.

Branches and merging:

- `main` is the default branch and all work targets it. Create a short-lived branch, push it, and open a PR with `gh pr create -R janbam/pi-classic --base main`.
- Merge with `gh pr merge --merge`, then `git checkout main && git pull --ff-only origin main` and delete the branch.
- The pre-commit hook runs `npm run check`, whose Biome step formats changed files in place, also unstaged ones. A "Fixed N file(s)" line or a vanished unstaged diff after a commit is this, not lost work.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Issues and PRs

When reviewing PRs:

- Do not run `gh pr checkout`, `git switch`, or otherwise move the worktree to the PR branch unless the user explicitly asks.
- Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs to inspect PR metadata, commits, and patches without changing branches.
- If you need PR file contents, fetch/read them into temporary files or use `git show <ref>:<path>` without switching branches.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Testing pi Interactive Mode with tmux

For testing pi's interactive mode, load and follow [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md).

## Changelog

Location: `packages/*/CHANGELOG.md` (one per package).

Sections under `## [Unreleased]`: `### Breaking Changes` (API changes requiring migration), `### Added`, `### Changed`, `### Fixed`, `### Removed`.

Rules:

- All new entries go under `## [Unreleased]`. Read the full section first and append to existing subsections; never duplicate them.
- Released version sections (e.g. `## [0.12.2]`) are immutable; never modify them.
- Do not create changelog entries when the work targets a branch other than `main`

Attribution:

- From our issues: `Fixed foo bar ([#123](https://github.com/janbam/pi-classic/issues/123))`
- Picked from upstream: `Fixed foo bar (from [earendil-works/pi#456](https://github.com/earendil-works/pi/pull/456))`

## User Override

If the user's instructions conflict with the rules here, ask for confirmation that they want to override them. Only then execute their instructions.
