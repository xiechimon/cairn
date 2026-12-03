# Updating imported skills from their source — prior art, 2026-12-03

Question: a skill imported from GitHub or a local folder drifts from its source. How do comparable tools record what was installed, detect that the source moved, detect local edits, and update without destroying those edits?

Labels: `实测` = the source file was read first-hand by the researcher on 2026-12-03; `推断` = follows from `实测`. The owner approved the resulting design in chat on 2026-12-03.

## Comparison

| | Version recorded at install | "Update available" | "Modified locally" | Update trigger | Modified skill on update |
|---|---|---|---|---|---|
| OpenBot ([skills-and-plugins.md](https://github.com/nightly-labs/openbot/blob/main/docs/architecture/skills-and-plugins.md), [skill-marketplace-service.ts](https://github.com/nightly-labs/openbot/blob/main/src/main/skill-marketplace-service.ts), [marketplace-skill-state.ts](https://github.com/nightly-labs/openbot/blob/main/packages/ui/src/features/marketplace/marketplace-skill-state.ts), [MarketplaceSkillPage.tsx](https://github.com/nightly-labs/openbot/blob/main/packages/ui/src/features/marketplace/MarketplaceSkillPage.tsx)) | GitHub source pinned to a commit SHA; per-file hashes in a lock file `实测` | Upstream commit differs from the pinned one `实测` | Installed file hashes differ from the lock `实测` | Manual, from the skill page `实测` | Refused unless the caller passes `replaceModified` `实测` |
| Vercel skills CLI ([src/lock/local.ts](https://github.com/vercel-labs/skills/blob/main/src/lock/local.ts)) | `source`, `commit`, `computedHash` per skill in a local lock `实测` | `skills check` compares against the source `实测` | `skills check` reports "has local changes" from the hash `实测` | Manual CLI command `实测` | Reported; the user decides `实测` |
| Claude Code plugins | Not recorded by the researcher | Not recorded | Not recorded | Automatic only for official marketplaces, manual otherwise `实测` | Not recorded |

## What Cairn adopts

- **Record the installed version** in the existing source record (`skill-sources.json`, `apps/server/src/services/skill-source-store.ts`): the resolved upstream commit for GitHub imports (the `tree/<ref>` or default branch is resolved to a SHA and every file is fetched at that SHA, as OpenBot pins), a source content hash, and the installed content hash. The content hash follows Vercel's single `computedHash` rather than OpenBot's per-file list: one SHA-256 over `path NUL git-blob-sha1 LF` for every file, sorted by path. Using the git blob SHA lets a check compare against GitHub's tree listing without downloading a single file.
- **Update available** when the source's content hash differs from the one installed. For GitHub this costs one request when the branch has not moved (resolve the commit) and two when it has (plus the tree listing). A commit elsewhere in the repository that leaves this skill's folder untouched only advances the recorded commit; it does not raise a badge, which matters for repositories holding many skills.
- **Modified** when the installed folder's hash differs from the installed hash, whoever changed it (an edit in Cairn, background skill learning, or a hand edit on disk).
- **Manual update only**, like all three references for third-party sources. Updating a modified skill is refused by the server unless `replaceModified: true` is sent (OpenBot's rule); the UI asks for that confirmation. No merge and no fork copy.
- **Checks** run when the skills list opens (skipped for a skill checked in the last 10 minutes) and once a day in the background. They use the connected GitHub account's token when there is one; a 403/429 stops the remaining GitHub checks for that pass, and any failure leaves the badge off rather than showing an error.
- **Older imports** recorded before these fields existed are never marked modified: the first check takes the files on disk as the installed baseline.
