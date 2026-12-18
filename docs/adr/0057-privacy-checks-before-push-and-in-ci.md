# 0057. Check commit messages and new commits for private details, before push and in CI

- **Status:** Accepted; extends [0038](0038-local-deployment-target.md)
- **Date:** 2026-12-16
- **Deciders:** project lead (make the repository public); core team (the checks)
- **Slice:** public release

## Context

The repository is going public. `check:private` ([0038](0038-local-deployment-target.md)) keeps
account ids, SSO names, deployed hosts and home paths out of the files, but only where someone
runs `npm run verify` or has installed the hooks, and never looks at commit messages. A history
audit before the release found no credentials and no real deployment identifiers, but it did
find internal planning material and the names of people, a partner and internal tools in the
docs, which the files now leave out. Nothing on GitHub checked pushes or pull requests, and a
history rewrite after the fact does not remove old commits from GitHub (they stay reachable by
hash, from pull requests and in forks), so the check has to happen before the push.

## Decision

- **Private terms.** `check:private` also fails on a private term of the project, matched as a
  whole word in any case: internal tool names and the names of people and partners from the
  planning. The script keeps them as SHA-256 hashes of the lowercase word, so it names none of
  them; `.gitignore` is exempt (it ignores a local tool's working directory by name). Clones add
  their own strings to the `"private"` list of `cdl.local.json`; placeholders such as
  `<PRIVATE_STRING>` left from `cdl.local.example.json` are ignored.
- **Commit messages.** `check:private --range <revisions>` checks those commits' messages with
  the same rules after the files; `--pushed` takes `@{push}..HEAD` (else `@{upstream}`, else
  `origin/main`), and the lefthook pre-push hook runs it before `verify`.
- **CI.** `.github/workflows/privacy.yml` runs on every push and pull request with read-only
  `contents` permission and no secrets: `check:private --range` over the event's new commits (a
  pull request's commits, a push's new commits, or the whole history on main's first push), then
  gitleaks (pinned version, checksum verified) over the same range with `.gitleaks.toml`: the
  default rules, allowing AWS's example account ids and CloudFront domain and the recorded
  MediaConvert jobs' `ClientRequestToken` UUIDs.
- Enable GitHub secret scanning and push protection when the repository goes public.

## Alternatives considered

- **Listing the private terms in plain text** (in the script or `cdl.local.example.json`) —
  would publish the very names the check keeps out.
- **The gitleaks GitHub Action** — needs a license key for organization repositories; the
  release binary does the same scan.
- **Scanning the whole history on every push** — the history was audited once; new commits are
  what can add something.

## Consequences

- A commit message with a private detail fails the push hook and CI; reword it before pushing
  (after a push it can only be removed by rewriting history).
- Adding a term means adding its hash (`printf %s word | shasum -a 256`); the hashes of short
  common names are easy to guess, so they hide the list from casual reading, not from a
  determined reader.
- `check:private` still finds a clone's own values only where its `cdl.local.json` is present;
  CI runs the generic patterns and the project's terms.
