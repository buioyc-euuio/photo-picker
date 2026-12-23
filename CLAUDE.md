# Photo Picker — notes for Claude

- **Every change to this project must also update `README.md`** (the user asked for this explicitly):
  - 使用指引 (user guide) — new features, keys, workflows
  - 技術棧 (tech stack / structure / API) — when code structure or APIs change
  - 理念與想法紀錄 — record the user's new ideas and the reasoning behind decisions
  - 更新紀錄 — add a dated changelog entry
- Releases: bump `version` in `package.json`, update 更新紀錄 and the version table, then tag the commit `vX.Y.Z` on GitHub.
- README is written in Traditional Chinese (the user's language).
- Safety rules: never overwrite; verify content before removing an original after a cross-drive move; deletion only ever goes to the system Trash, after a confirmation. Tagging alone must not touch files.
- One codebase runs on Windows and macOS: keep both paths working (`IS_MAC` / `IS_WIN` in `server.js`; `npm test` runs on both in GitHub Actions).
- On the Windows PC, Bash collapses backslashes in heredocs and mangles non-ASCII curl bodies — write test
  scripts with the Write tool and test API calls from Node, against a scratch config
  (`node server.js <other>\config.json`, different port) so the real config/state aren't touched.
