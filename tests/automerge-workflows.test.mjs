// Tests for the merge step of the auto-merge workflow templates. Run: node --test tests/*.test.mjs
// GitHub refuses `gh pr merge --auto` with "Pull request is in unstable status" when the bot's
// approval was the last thing the PR needed (sentry-traced#16, react-native-nested-safe-area#15). The step then
// squash-merges directly, but only when GitHub calls the PR mergeable at the checked head and every
// other check has passed. It runs here with a fake gh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TEMPLATES = ["dependabot-automerge.yml", "dependabot-security-automerge.yml", "dp3-fix-automerge.yml"];

// The `run: |` block of the "Approve and merge" step, dedented.
function mergeScript(file) {
  const ls = readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8").split("\n");
  const step = ls.findIndex((l) => /^\s*- name: Approve and merge$/.test(l));
  assert.ok(step >= 0, `${file}: no "Approve and merge" step`);
  const run = ls.findIndex((l, i) => i > step && /^\s*run: \|$/.test(l));
  const indent = ls[run].search(/\S/);
  const body = [];
  for (const l of ls.slice(run + 1)) {
    if (l.trim() && l.search(/\S/) <= indent) break;
    body.push(l);
  }
  const pad = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return body.map((l) => l.slice(pad)).join("\n");
}

const SELF = "the automerge workflow";
const passing = [{ workflow: SELF, name: "automerge", bucket: "pending" }, { workflow: "CI", name: "test", bucket: "pass" }];

// auto: stderr of `gh pr merge --auto` ("" = it worked); view: `gh pr view --json` answer;
// checks: `gh pr checks --json` answer; moved: the head `gh pr view` reports once the bot has
// approved (a push landed meanwhile); reviews: the PR's reviews. Returns the gh calls made and the exit code.
function run(file, { auto = "", view = { mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", headRefOid: "abc123" }, checks = passing, moved = "", reviews = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "automerge-"));
  const log = join(dir, "calls.log");
  writeFileSync(join(dir, "gh"), `#!/bin/bash
echo "$*" >>${JSON.stringify(log)}
case "$1 $2" in
  "pr merge") if [[ " $* " == *" --auto "* && -n "$FAKE_AUTO" ]]; then echo "$FAKE_AUTO" >&2; exit 1; fi ;;
  "pr review") touch ${JSON.stringify(join(dir, "approved"))} ;;
  "pr view") view=$FAKE_VIEW; [[ -n "$FAKE_MOVED" && -f ${JSON.stringify(join(dir, "approved"))} ]] && view=$(jq -c --arg h "$FAKE_MOVED" '.headRefOid = $h' <<<"$view")
    if [[ " $* " == *" --jq "* ]]; then jq -r "\${@: -1}" <<<"$view"; else echo "$view"; fi ;;
  "pr checks") echo "$FAKE_CHECKS"; jq -e 'any(.[]; .bucket == "pending")' <<<"$FAKE_CHECKS" >/dev/null && exit 8 ;;
  "api --paginate") [[ "$*" == *"/reviews --jq "* ]] && jq -r "\${@: -1}" <<<"$FAKE_REVIEWS" ;;
esac
exit 0
`, { mode: 0o755 });
  try {
    const r = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", mergeScript(file)], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PR_URL: "https://github.com/o/r/pull/1", PR_NUMBER: "1", HEAD_SHA: "abc123",
        GITHUB_REPOSITORY: "o/r", SELF, FAKE_AUTO: auto, FAKE_VIEW: JSON.stringify(view), FAKE_CHECKS: JSON.stringify(checks),
        FAKE_MOVED: moved, FAKE_REVIEWS: JSON.stringify(reviews) },
    });
    let calls = [];
    try { calls = readFileSync(log, "utf8").trim().split("\n"); } catch {}
    return { status: r.status, calls, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const directMerge = (calls) => calls.filter((c) => c.startsWith("pr merge") && !c.includes("--auto"));
const UNSTABLE = "GraphQL: Pull request Pull request is in unstable status (enablePullRequestAutoMerge)";

for (const file of TEMPLATES) {
  test(`${file}: approves, then auto-merge does the rest`, () => {
    const r = run(file);
    assert.equal(r.status, 0, r.out);
    const acts = r.calls.filter((c) => !c.startsWith("pr view"));
    assert.match(acts[0], /^pr review --approve/);
    assert.match(acts[1], /^pr merge --auto --squash --match-head-commit abc123 /);
    assert.deepEqual(directMerge(r.calls), []);
  });
  test(`${file}: a run never approves a head it didn't check (a re-run after a push)`, () => {
    const r = run(file, { view: { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "def456" } });
    assert.notEqual(r.status, 0, r.out);
    assert.equal(r.calls.some((c) => c.startsWith("pr review") || c.startsWith("pr merge")), false, r.calls.join("\n"));
  });
  test(`${file}: a push landing while it approves takes the approval back and merges nothing`, () => {
    const reviews = [{ id: 7, user: { login: "github-actions[bot]" }, state: "APPROVED" }, { id: 8, user: { login: "someone" }, state: "APPROVED" },
      { id: 9, user: { login: "github-actions[bot]" }, state: "DISMISSED" }];
    const r = run(file, { moved: "def456", reviews });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /moved to def456 while this run approved abc123/);
    assert.ok(r.calls.some((c) => c.startsWith("pr review --approve")), r.calls.join("\n"));
    assert.deepEqual(r.calls.filter((c) => c.includes("dismissals")).map((c) => c.match(/reviews\/(\d+)/)[1]), ["7"]);
    assert.equal(r.calls.some((c) => c.startsWith("pr merge")), false, r.calls.join("\n"));
  });
  test(`${file}: "unstable status" with GitHub's go and every check green merges directly`, () => {
    for (const status of ["UNSTABLE", "CLEAN"]) {
      const r = run(file, { auto: UNSTABLE.replace("unstable", status.toLowerCase()), view: { mergeable: "MERGEABLE", mergeStateStatus: status, headRefOid: "abc123" } });
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(directMerge(r.calls), ["pr merge --squash --match-head-commit abc123 https://github.com/o/r/pull/1"]);
    }
  });
  test(`${file}: the fallback never merges past a failing, pending or missing check`, () => {
    for (const checks of [
      [...passing, { workflow: "CI", name: "lint", bucket: "fail" }],
      [...passing, { workflow: "CI", name: "e2e", bucket: "pending" }],
      [...passing, { workflow: "CI", name: "e2e", bucket: "cancel" }],
      [passing[0]], // only this job
      [passing[0], { workflow: "CI", name: "test", bucket: "skipping" }],
    ]) {
      const r = run(file, { auto: UNSTABLE, checks });
      assert.notEqual(r.status, 0, r.out);
      assert.deepEqual(directMerge(r.calls), [], JSON.stringify(checks));
    }
  });
  test(`${file}: the fallback never merges what GitHub doesn't call mergeable at the checked head`, () => {
    for (const view of [
      { mergeable: "CONFLICTING", mergeStateStatus: "DIRTY", headRefOid: "abc123" },
      { mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED", headRefOid: "abc123" }, // a required check or review missing
      { mergeable: "UNKNOWN", mergeStateStatus: "UNKNOWN", headRefOid: "abc123" },
      { mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", headRefOid: "def456" }, // pushed since
    ]) {
      const r = run(file, { auto: UNSTABLE, view });
      assert.notEqual(r.status, 0, r.out);
      assert.deepEqual(directMerge(r.calls), [], JSON.stringify(view));
    }
  });
  test(`${file}: any other auto-merge error fails without merging`, () => {
    const r = run(file, { auto: "GraphQL: Head branch was modified. Review and try the merge again." });
    assert.notEqual(r.status, 0, r.out);
    assert.deepEqual(directMerge(r.calls), []);
    assert.equal(r.calls.some((c) => c.startsWith("pr view") && !c.includes("--jq .headRefOid")), false, "no mergeability read after an unknown error");
  });
}
