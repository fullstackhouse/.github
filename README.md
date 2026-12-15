# fullstackhouse/.github

Shared GitHub Actions for Full Stack House repos. Public so any repo, public or private and
in any org, can call it. It holds workflow code only: no secrets, nothing client-specific.

Pin every reference to a commit SHA; Dependabot's `github-actions` ecosystem keeps it current.
One exception: every repo calls the three auto-merge workflows below at `@main`, so a fix
reaches every repo on its next run instead of needing a bump PR in each. (A repo whose merges go
through a merge queue keeps `dependabot-automerge.yml` on its old pinned SHA: see the end of that
section.) They get no secrets, but the token the caller grants can approve and merge PRs and
start workflows, so whatever merges here runs with that power in all of those repos at once. So
this repo's `main` dismisses an approval when someone pushes after it and needs the last push
approved by someone else; admins can bypass that, so an admin merge here needs the same care.
A client org that allows only selected actions and reusable workflows lists, for the auto-merge
workflows, each one it calls (`fullstackhouse/.github/.github/workflows/<file>.yml@*`) and the
actions they use: `dependabot/fetch-metadata@*`, and `actions/checkout@*` unless GitHub-created
actions are allowed.

## Security gate: `.github/workflows/security-scan.yml`

Runs on PRs and pushes. It looks only at what the change adds, so old findings never block.

- **gitleaks** scans the new commits for secrets. A hit means rotate the secret, not just
  delete it. False positive: add a `gitleaks:allow` comment on the line.
- **Semgrep CE** (`p/typescript p/nodejs p/secrets`) reports findings new against the base
  commit. False positive: add a `nosemgrep` comment.
- Require one check in the ruleset: **`security / result`**.

```yaml
# .github/workflows/security.yml
name: security
on:
  pull_request:
  push:
    branches: [main]
permissions: {}
concurrency:
  group: security-${{ github.ref }}
  cancel-in-progress: true
jobs:
  security:
    uses: fullstackhouse/.github/.github/workflows/security-scan.yml@<sha> # main
    permissions:
      contents: read
```

## Image scan: `actions/trivy-image`

A step in the job that builds or pushes the image. It fails only on a CRITICAL with a fix
available, and puts the rest in the job summary. Accept a finding in `.trivyignore.yaml`
with `expired_at` and `statement`.

It also uploads the artifact `trivy-<image name>` (`trivy.json`: CRITICAL/HIGH in Trivy's
schema; `meta.json`: `image`, `digest`, `shipped`, `sha`, `ref`; kept 90 days), which the
weekly security sweep reads. Set `shipped: false` on an image that never reaches users (a dev
build); the sweep only chases shipped ones. Two scans in one run need different image names.
On a public repo it also uploads SARIF to code scanning: grant `security-events: write`.

```yaml
- uses: fullstackhouse/.github/actions/trivy-image@<sha> # main
  with:
    image: ghcr.io/fullstackhouse/app:${{ github.sha }}
    # shipped: false   # dev builds only
```

## Scorecard: `.github/workflows/scorecard.yml`

Monthly OpenSSF Scorecard, written to the job summary and the artifact `scorecard`
(`scorecard.json`, 90 days) for the security sweep. Call it from a `schedule` and
`workflow_dispatch` workflow on the default branch (Scorecard refuses other branches), with
`permissions: { contents: read, actions: read, checks: read, issues: read, pull-requests: read }`.
The job runs with exactly what the caller grants; a public repo adds `security-events: write`
and gets the results in code scanning too.

All tools are pinned by checksum or image digest. `trivy-selftest.yml` proves the image scan
fails on `node:18.0.0` and passes on distroless whenever the action changes.

## Auto-merge for Dependabot and DP3 fix PRs

Three workflows approve and merge bot PRs that need no human thought. The rules live in
FSH's DP3 contract (`docs/security/dependabot-autofix.md` in fsh-monorepo); `tests/` runs
each step's real script against a fake `gh`. What all three share:

- Every run first withdraws the approval and auto-merge this bot gave an earlier head, so a
  later push (a recreate that adds a major, a person's commit) is judged afresh.
- The repo ruleset needs one approval but no status checks, so the job waits for every other
  check itself. Jobs named `*automerge*` (another of these workflows) aren't waited for. The
  wait ends by a deadline that leaves room inside `timeout-minutes` to approve, merge and start
  the push workflows; a failed `gh pr checks` read is retried, and the 4th in a row fails the job.
- It approves only the head it checked, then queues auto-merge, or merges directly when
  GitHub refuses auto-merge but calls the PR mergeable with every other check green. If a push
  lands while it approves, it dismisses its approval and stops; the new head's run decides.
- A `GITHUB_TOKEN` merge starts no `push` workflows, so after merging it starts the base
  branch's push workflows that would have run (branch and path filters applied) and allow
  `workflow_dispatch`, and warns about the ones that don't.

Repo settings: "Allow auto-merge", and "Allow GitHub Actions to create and approve pull
requests". The caller sets the trigger, the concurrency group and the token's permissions.

### `dependabot-security-automerge.yml`: Dependabot's grouped security updates

Merges the `security-updates` group when no package moves a major version and at least one
of the repo's own build or test jobs passed (judged by name: test, build, e2e, lint,
typecheck, quality, integration, regression, ci-ok).

```yaml
# .github/workflows/dependabot-security-automerge.yml
name: Dependabot security auto-merge
on: pull_request
permissions: {}
concurrency:
  group: dependabot-security-automerge-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  automerge:
    uses: fullstackhouse/.github/.github/workflows/dependabot-security-automerge.yml@main
    permissions: { contents: write, pull-requests: write, checks: read, statuses: read, actions: write }
```

### `dp3-fix-automerge.yml`: the DP3 fix agent's PRs

Merges a `fix(deps): patch Dependabot security alerts` PR when `.github/scripts/dp3-fix-gate.mjs`
(checked out from the same commit as the workflow) finds only lockfile and plain-range override
changes with no major move, and the repo's CI is green. Nothing from the PR is checked out.

```yaml
# .github/workflows/dp3-fix-automerge.yml
name: DP3 fix PR auto-merge
on:
  pull_request_target: # runs the default branch's copy, so a PR can't change its own rules
    types: [opened, synchronize, reopened, edited, labeled]
permissions: {}
concurrency:
  group: dp3-fix-automerge-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  dp3:
    uses: fullstackhouse/.github/.github/workflows/dp3-fix-automerge.yml@main
    permissions: { contents: write, pull-requests: write, checks: read, statuses: read, actions: write }
```

### `dependabot-automerge.yml`: Dependabot's other PRs

By default only a patch or minor bump of a GitHub Action or a dev-only dependency; majors,
updates whose type Dependabot didn't report, and runtime dependencies wait for a human, and the
weekly DP3 run lists bot PRs older than 7 days. A library with its own test suite passes
`low-risk-only: false` to merge any update. A patch or minor Actions bump merges once every other
check has finished, none failed and at least one passed (CI that filters by path may run nothing
for it). Any other update, a major Actions bump included, also needs one of the repo's own build
or test jobs (by name, as for security updates) to have passed, so CI that skipped Dependabot, or
runs outside GitHub Actions, leaves the PR for a human.

```yaml
# .github/workflows/dependabot-automerge.yml
name: dependabot-automerge
on: pull_request
permissions: {}
concurrency:
  group: dependabot-automerge-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  automerge:
    uses: fullstackhouse/.github/.github/workflows/dependabot-automerge.yml@main
    # with: { low-risk-only: false }   # libraries
    permissions: { contents: write, pull-requests: write, checks: read, statuses: read, actions: write }
```

A caller written before these permissions existed grants only `contents` and `pull-requests`;
GitHub then refuses to start the job, so update the `permissions` line with the `uses:` line.
This version approves only after every other check is green, so the approval is the last thing
the PR needs and it merges directly. A repo whose merges must go through a merge queue (a
Mergify `merge-queue` label, say) stays on its pinned SHA, whose early approval left auto-merge
for its own job to hand to the queue. A repo with no CI now leaves every Dependabot PR for a
human after about 40 minutes instead of merging it.
