// Tests for the shared auto-merge workflows' guards beyond the merge step. Run: node --test tests/*.test.mjs
// Each step's `run:` script runs here with fake gh and sleep; yq and jq are the real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const src = (file) => readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), "utf8");

// The block under `key` (e.g. "run: |" or "if:") of the step named `step`, dedented.
function step(file, name) {
  const ls = src(file).split("\n");
  let at = ls.findIndex((l) => /^(- )?name: /.test(l.trim()) && l.trim().replace(/^- /, "") === `name: ${name}`);
  assert.ok(at >= 0, `${file}: no "${name}" step`);
  while (!ls[at].trim().startsWith("- ")) at--; // the step starts at its "- " line
  const indent = ls[at].search(/\S/);
  const end = ls.findIndex((l, i) => i > at && l.trim() && l.search(/\S/) <= indent);
  const body = ls.slice(at + 1, end === -1 ? undefined : end);
  const run = body.findIndex((l) => /^\s*run: \|$/.test(l));
  const lines = body.slice(run + 1);
  const pad = Math.min(...lines.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  const key = (k) => body.slice(0, run).find((l) => new RegExp(`^\\s*${k}:`).test(l))?.trim();
  return { if: key("if"), shell: key("shell"), script: lines.map((l) => l.slice(pad)).join("\n") };
}

// Runs a step's script under the shell Actions would use: `bash -e` without `shell:`, and
// `bash -eo pipefail` for `shell: bash`. files: { "path": "content" } served by the fake gh's contents API.
// fail: a substring of the gh arguments whose call fails (a rate limit, a 5xx).
// checks: the `gh pr checks` answer, or a list of answers in turn (`seq: true`; the last repeats),
// where "fail" is a failed call. comments, roles ({ login: role }): the issue comments and
// collaborator permission APIs. The clock is fake: `sleep` advances it and each gh call costs
// ghSeconds; `elapsed` is how far it moved.
function run({ script, shell }, { view = {}, reviews = [], checks = [], seq = false, comments = [], roles = {}, files = {}, fail = "", ghSeconds = 0, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hardening-"));
  const log = join(dir, "calls.log");
  const clock = join(dir, "clock");
  const START = 1_700_000_000;
  writeFileSync(clock, `${START}\n`);
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, "repo", dirname(p)), { recursive: true }); writeFileSync(join(dir, "repo", p), c); }
  writeFileSync(join(dir, "list.json"), JSON.stringify(Object.keys(files).map((p) => ({ name: p.split("/").pop(), path: p }))));
  const answers = seq ? checks : [checks];
  answers.forEach((c, i) => writeFileSync(join(dir, `checks.${i}`), c === "fail" ? "fail" : JSON.stringify(c)));
  const tick = (by) => `c=$(cat ${JSON.stringify(clock)}); echo $((c + ${by})) >${JSON.stringify(clock)}`;
  writeFileSync(join(dir, "sleep"), `#!/bin/bash\n${tick("${1%s}")}\n`, { mode: 0o755 });
  writeFileSync(join(dir, "date"), `#!/bin/bash\nif [[ "$*" == "+%s" ]]; then cat ${JSON.stringify(clock)}; else exec /bin/date "$@"; fi\n`, { mode: 0o755 });
  writeFileSync(join(dir, "gh"), `#!/bin/bash
echo "$*" >>${JSON.stringify(log)}
${tick("${FAKE_GH_SECONDS:-0}")}
[[ -n "$FAKE_FAIL" && "$*" == *"$FAKE_FAIL"* ]] && { echo "gh: HTTP 502" >&2; exit 1; }
q=""; prev=""; for a in "$@"; do [[ "$prev" == --jq ]] && q=$a; prev=$a; done
out() { if [[ -n "$q" ]]; then jq -r "$q"; else cat; fi; }
case "$*" in
  "pr view"*) out <<<"$FAKE_VIEW" ;;
  "pr checks"*)
    n=$(cat ${JSON.stringify(join(dir, "n"))} 2>/dev/null || echo 0); echo $((n + 1)) >${JSON.stringify(join(dir, "n"))}
    (( n < ${answers.length} )) || n=${answers.length - 1}; f=${JSON.stringify(join(dir, "checks."))}$n
    [[ $(cat "$f") == fail ]] && { echo "gh: HTTP 502 (try $n)" >&2; exit 1; }
    cat "$f"; echo; jq -e 'any(.[]; .bucket == "pending")' "$f" >/dev/null && exit 8 ;;
  *"/reviews"|*"/reviews "*) out <<<"$FAKE_REVIEWS" ;;
  *"/comments"|*"/comments "*) out <<<"$FAKE_COMMENTS" ;;
  *"/collaborators/"*) a="$*"; u="\${a#*collaborators/}"; jq -c --arg u "\${u%%/*}" '{role_name: (.[$u] // "read")}' <<<"$FAKE_ROLES" | out ;;
  *"contents/.github/workflows?ref="*) cat ${JSON.stringify(join(dir, "list.json"))} ;;
  *"application/vnd.github.raw"*) a="$*"; p="\${a##*contents/}"; cat ${JSON.stringify(join(dir, "repo"))}/"\${p%%\\?ref=*}" ;;
esac
exit 0
`, { mode: 0o755 });
  try {
    const r = spawnSync("bash", ["--noprofile", "--norc", ...(/^shell: bash(\s|$)/.test(shell ?? "") ? ["-eo", "pipefail"] : ["-e"]), "-c", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PR_URL: "https://github.com/o/r/pull/1", PR_NUMBER: "1", HEAD_SHA: "abc123",
        GITHUB_REPOSITORY: "o/r", SELF: "the automerge workflow", FAKE_VIEW: JSON.stringify(view), FAKE_REVIEWS: JSON.stringify(reviews),
        FAKE_COMMENTS: JSON.stringify(comments), FAKE_ROLES: JSON.stringify(roles), FAKE_FAIL: fail, FAKE_GH_SECONDS: String(ghSeconds), ...env },
    });
    let calls = [];
    try { calls = readFileSync(log, "utf8").trim().split("\n"); } catch {}
    return { status: r.status, calls, out: r.stdout + r.stderr, elapsed: Number(readFileSync(clock, "utf8")) - START };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A step's $GITHUB_OUTPUT after a successful run.
function outputs(s, opts = {}) {
  const d = mkdtempSync(join(tmpdir(), "out-")); const out = join(d, "o");
  try {
    const r = run(s, { ...opts, env: { ...opts.env, GITHUB_OUTPUT: out } });
    assert.equal(r.status, 0, r.out);
    try { return readFileSync(out, "utf8").trim(); } catch { return ""; }
  } finally { rmSync(d, { recursive: true, force: true }); }
}

// ---- An earlier head's approval doesn't carry over (Copilot: "a later major-bump head can inherit") ----
for (const file of ["dependabot-security-automerge.yml", "dependabot-automerge.yml"]) {
  test(`${file}: every run withdraws the bot's auto-merge and approval first, whoever pushed`, () => {
    const job = src(file).match(/^ {4}if: (.*)$/m)[1];
    assert.doesNotMatch(job, /github\.actor/, "the job must also run on a person's push, to withdraw");
    const w = step(file, "Withdraw the bot's earlier approval");
    assert.equal(w.if, undefined, "the withdraw step must always run");
    const r = run(w, { view: { autoMergeRequest: { enabledBy: { login: "github-actions" } } },
      reviews: [{ id: 7, user: { login: "github-actions[bot]" }, state: "APPROVED" }, { id: 8, user: { login: "someone" }, state: "APPROVED" }] });
    assert.equal(r.status, 0, r.out);
    assert.ok(r.calls.includes("pr merge --disable-auto https://github.com/o/r/pull/1"), r.calls.join("\n"));
    assert.deepEqual(r.calls.filter((c) => c.includes("dismissals")).map((c) => c.match(/reviews\/(\d+)/)[1]), ["7"]);
  });
  test(`${file}: a failed read fails the withdraw step instead of keeping the approval`, () => {
    const w = step(file, "Withdraw the bot's earlier approval");
    assert.match(w.shell ?? "", /^shell: bash\b/, "Actions' default bash has no pipefail; the harness runs with it");
    for (const fail of ["/reviews", "pr view"]) assert.notEqual(run(w, { fail }).status, 0, fail);
  });
  test(`${file}: a person's auto-merge stays`, () => {
    const r = run(step(file, "Withdraw the bot's earlier approval"), { view: { autoMergeRequest: { enabledBy: { login: "jtomaszewski" } } } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.calls.some((c) => c.includes("--disable-auto")), false);
  });
  test(`${file}: only a run Dependabot triggered approves or merges`, () => {
    const s = src(file);
    if (file === "dependabot-security-automerge.yml") assert.match(step(file, "Only grouped security updates without a major bump").script, /GITHUB_ACTOR" != "dependabot\[bot\]/);
    else {
      assert.equal(step(file, "Which updates merge").if, "if: github.actor == 'dependabot[bot]'");
      for (const n of ["Wait for the other checks to pass", "Approve and merge"]) assert.equal(step(file, n).if, "if: steps.gate.outputs.ok == 'true'");
    }
    assert.ok(s.indexOf("Withdraw the bot's earlier approval") < s.indexOf("- name: Approve and merge"));
  });
}

test("dp3-fix-automerge.yml: a failed read fails the withdraw step instead of keeping the approval", () => {
  const w = step("dp3-fix-automerge.yml", "Withdraw any earlier approval (every push is judged afresh)");
  assert.match(w.shell ?? "", /^shell: bash\b/);
  for (const fail of ["/reviews", "pr view"]) assert.notEqual(run(w, { fail, env: { PUSHED: "false" } }).status, 0, fail);
});

// ---- A build or test job must pass, not just metadata jobs (Copilot: spec-numbers counted) ----
const SELF = { workflow: "the automerge workflow", name: "automerge", bucket: "pending" };
for (const file of ["dependabot-security-automerge.yml", "dp3-fix-automerge.yml", "dependabot-automerge.yml"]) {
  const wait = () => step(file, "Wait for the other checks to pass");
  test(`${file}: metadata jobs alone don't count as the repo's CI`, () => {
    for (const checks of [
      [SELF, { workflow: "Spec Numbers", name: "spec-numbers", bucket: "pass" }, { workflow: "Test", name: "Test API", bucket: "skipping" }],
      [SELF, { workflow: "PR Auto-Label", name: "Auto-label PR", bucket: "pass" }],
      [SELF, { workflow: "CI", name: "changes", bucket: "pass" }, { workflow: "CI", name: "test", bucket: "skipping" }],
      [SELF, { workflow: "release-commits", name: "check", bucket: "pass" }, { workflow: "Delete preview", name: "delete", bucket: "pass" }],
      [SELF, { workflow: "security", name: "security / result", bucket: "pass" }, { workflow: "", name: "Socket Security: Project Report", bucket: "pass" }],
      [SELF, { workflow: "CI", name: "test", bucket: "skipping" }, { workflow: "CI", name: "build", bucket: "skipping" }],
    ]) assert.notEqual(run(wait(), { checks }).status, 0, JSON.stringify(checks));
  });
  test(`${file}: another auto-merge job still waiting is not waited for`, () => {
    const other = { workflow: "dependabot-automerge", name: "automerge / automerge", bucket: "pending" };
    const r = run(wait(), { checks: [SELF, other, { workflow: "CI", name: "test", bucket: "pass" }] });
    assert.equal(r.status, 0, r.out);
  });
  test(`${file}: a passing build or test job counts`, () => {
    for (const name of ["test", "Test summary", "build (24.x)", "e2e", "lint, typecheck, build", "quality", "ephemeral-integration (1)", "postgres-regressions (1/2)", "ci-ok"]) {
      const r = run(wait(), { checks: [SELF, { workflow: "CI", name, bucket: "pass" }, { workflow: "Spec Numbers", name: "spec-numbers", bucket: "pass" }] });
      assert.equal(r.status, 0, `${name}: ${r.out}`);
    }
  });
}

test("dependabot-automerge.yml: a patch/minor Actions bump needs one passing check; any other update a build job", () => {
  const wait = step("dependabot-automerge.yml", "Wait for the other checks to pass");
  const ciSkipped = [SELF, { workflow: "security", name: "security / result", bucket: "pass" }, { workflow: "CI", name: "test", bucket: "skipping" }];
  for (const t of ["patch", "minor"]) assert.equal(run(wait, { checks: ciSkipped, env: { ECOSYSTEM: "github_actions", UPDATE_TYPE: `version-update:semver-${t}` } }).status, 0, t);
  for (const ECOSYSTEM of ["npm_and_yarn", "pip", ""]) assert.notEqual(run(wait, { checks: ciSkipped, env: { ECOSYSTEM, UPDATE_TYPE: "version-update:semver-patch" } }).status, 0, ECOSYSTEM);
  assert.notEqual(run(wait, { checks: [SELF, { workflow: "CI", name: "test", bucket: "skipping" }], env: { ECOSYSTEM: "github_actions", UPDATE_TYPE: "version-update:semver-patch" } }).status, 0);
  const src_ = src("dependabot-automerge.yml");
  for (const k of ["ECOSYSTEM: \\$\\{\\{ steps\\.meta\\.outputs\\.package-ecosystem \\}\\}", "UPDATE_TYPE: \\$\\{\\{ steps\\.meta\\.outputs\\.update-type \\}\\}"])
    assert.match(src_, new RegExp(`Wait for the other checks to pass[\\s\\S]*?${k}[\\s\\S]*?run: \\|`));
});
test("dependabot-automerge.yml: a major (or unknown) Actions bump in library mode needs a build or test job", () => {
  const wait = step("dependabot-automerge.yml", "Wait for the other checks to pass");
  const ciSkipped = [SELF, { workflow: "security", name: "security / result", bucket: "pass" }, { workflow: "CI", name: "test", bucket: "skipping" }];
  for (const UPDATE_TYPE of ["version-update:semver-major", ""]) {
    const r = run(wait, { checks: ciSkipped, env: { ECOSYSTEM: "github_actions", UPDATE_TYPE } });
    assert.notEqual(r.status, 0, `${UPDATE_TYPE}: ${r.out}`);
    assert.match(r.out, /No build or test job of the repo itself passed/);
    const built = run(wait, { checks: [SELF, { workflow: "CI", name: "build", bucket: "pass" }], env: { ECOSYSTEM: "github_actions", UPDATE_TYPE } });
    assert.equal(built.status, 0, `${UPDATE_TYPE}: ${built.out}`);
  }
});

// ---- A bot merge starts the push workflows GitHub skips for it (sentry-traced#27) ----
const WF = {
  ".github/workflows/a-broken.yml": "on:\n  push: [\njobs: {}\n",
  ".github/workflows/lock.yml": "on:\n  push:\n    branches: [main]\n    paths: ['apps/web/**', '**/pnpm-lock.yaml']\n  workflow_dispatch:\njobs: {}\n",
  ".github/workflows/scalar.yml": "on:\n  push:\n    branches: main\n    paths: 'src/**'\n  workflow_dispatch:\njobs: {}\n",
  ".github/workflows/deploy-dev.yml": "on:\n  push:\n    branches: [main]\n  workflow_dispatch:\njobs: {}\n",
  ".github/workflows/release.yml": "on:\n  push:\n    branches:\n      - 'main'\njobs: {}\n",
  ".github/workflows/test.yml": "on:\n  push:\n    branches-ignore:\n      - main\n  workflow_dispatch:\njobs: {}\n",
  ".github/workflows/docs.yml": "on:\n  push:\n    branches: [main]\n    paths: ['docs/**']\n  workflow_dispatch:\njobs: {}\n",
  ".github/workflows/tag.yml": "on:\n  push:\n    tags: ['v*']\n  workflow_dispatch:\njobs: {}\n",
  ".github/workflows/any.yaml": "on: [push, workflow_dispatch]\njobs: {}\n",
  ".github/workflows/rel-branch.yml": "on:\n  push:\n    branches: ['release/**', 'ma*']\n    paths-ignore: ['**/*.md']\n  workflow_dispatch:\njobs: {}\n",
  ".github/workflows/pr.yml": "on: pull_request\njobs: {}\n",
};
const merged = { state: "MERGED", baseRefName: "main", files: [{ path: "pnpm-lock.yaml" }] };
for (const file of ["dependabot-security-automerge.yml", "dp3-fix-automerge.yml", "dependabot-automerge.yml"]) {
  const dispatch = () => step(file, "Start the push workflows the merge skipped");
  test(`${file}: starts what a push to the default branch would have started`, () => {
    const r = run(dispatch(), { view: merged, files: WF });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.calls.filter((c) => c.startsWith("workflow run")).sort(), ["workflow run any.yaml --ref main", "workflow run deploy-dev.yml --ref main", "workflow run lock.yml --ref main", "workflow run rel-branch.yml --ref main"]);
    assert.match(r.out, /release\.yml runs on push to main but has no workflow_dispatch/);
    assert.match(r.out, /Could not read \.github\/workflows\/a-broken\.yml/);
  });
  test(`${file}: paths filters follow the merged files`, () => {
    const r = run(dispatch(), { view: { ...merged, files: [{ path: "docs/a.md" }] }, files: WF });
    const started = r.calls.filter((c) => c.startsWith("workflow run"));
    assert.ok(started.includes("workflow run docs.yml --ref main"), started.join("\n"));
    assert.ok(!started.includes("workflow run rel-branch.yml --ref main"), "only ignored paths changed");
  });
  test(`${file}: **/ matches the repo root, and a one-line filter counts`, () => {
    const started = (path) => run(dispatch(), { view: { ...merged, files: [{ path }] }, files: WF }).calls.filter((c) => c.startsWith("workflow run"));
    assert.ok(!started("README.md").includes("workflow run rel-branch.yml --ref main"), "**/*.md ignores a root README");
    assert.ok(started("src/a.ts").includes("workflow run scalar.yml --ref main"));
    assert.ok(!started("lib/a.ts").includes("workflow run scalar.yml --ref main"));
  });
  test(`${file}: a failed read warns instead of passing as "no push trigger"`, () => {
    const r = run(dispatch(), { view: merged, files: WF, fail: "vnd.github.raw" });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /Could not read \.github\/workflows\/deploy-dev\.yml/);
    const l = run(dispatch(), { view: merged, files: WF, fail: "workflows?ref=" });
    assert.equal(l.status, 0, l.out);
    assert.match(l.out, /Could not list the workflows on main/);
  });
  test(`${file}: starts nothing until the PR has merged`, () => {
    const r = run(dispatch(), { view: { ...merged, state: "OPEN" }, files: WF });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.calls.some((c) => c.startsWith("workflow run")), false);
    assert.match(r.out, /Not merged within 10 minutes/);
  });
  test(`${file}: the job may start workflows`, () => assert.match(src(file), /actions: write/));
}

// ---- The shared Dependabot auto-merge: low-risk-only by default, everything green for libraries ----
test("dependabot-automerge.yml: low-risk-only merges only patch/minor bumps of Actions and dev-only dependencies", () => {
  const gate = step("dependabot-automerge.yml", "Which updates merge");
  const ok = (env) => { const d = mkdtempSync(join(tmpdir(), "gate-")); const out = join(d, "o");
    try { const r = run(gate, { env: { ...env, GITHUB_OUTPUT: out } }); assert.equal(r.status, 0, r.out); return readFileSync(out, "utf8").trim(); }
    finally { rmSync(d, { recursive: true, force: true }); } };
  const minorAction = { ECOSYSTEM: "github_actions", DEP_TYPE: "direct:production", UPDATE_TYPE: "version-update:semver-minor" };
  const majorDev = { ECOSYSTEM: "npm_and_yarn", DEP_TYPE: "direct:development", UPDATE_TYPE: "version-update:semver-major" };
  const patchRuntime = { ECOSYSTEM: "npm_and_yarn", DEP_TYPE: "direct:production", UPDATE_TYPE: "version-update:semver-patch" };
  assert.equal(ok({ LOW_RISK_ONLY: "true", ...minorAction }), "ok=true");
  assert.equal(ok({ LOW_RISK_ONLY: "true", ...majorDev }), "ok=false");
  assert.equal(ok({ LOW_RISK_ONLY: "true", ...patchRuntime }), "ok=false");
  assert.equal(ok({ LOW_RISK_ONLY: "true", ...minorAction, UPDATE_TYPE: "version-update:semver-patch" }), "ok=true");
  assert.equal(ok({ LOW_RISK_ONLY: "true", ECOSYSTEM: "npm_and_yarn", DEP_TYPE: "direct:development", UPDATE_TYPE: "version-update:semver-minor" }), "ok=true");
  for (const e of [majorDev, patchRuntime]) assert.equal(ok({ LOW_RISK_ONLY: "false", ...e }), "ok=true");
  assert.match(src("dependabot-automerge.yml"), /low-risk-only:\n\s+description: .*\n\s+type: boolean\n\s+default: true/);
});

test("dependabot-automerge.yml: low-risk-only treats an update type fetch-metadata couldn't tell as not low-risk", () => {
  const gate = step("dependabot-automerge.yml", "Which updates merge");
  for (const UPDATE_TYPE of ["", "version-update:semver-unknown"]) {
    for (const e of [{ ECOSYSTEM: "github_actions", DEP_TYPE: "direct:production" }, { ECOSYSTEM: "npm_and_yarn", DEP_TYPE: "direct:development" }]) {
      assert.equal(outputs(gate, { env: { LOW_RISK_ONLY: "true", ...e, UPDATE_TYPE } }), "ok=false", `${UPDATE_TYPE || "empty"} ${e.ECOSYSTEM}`);
      assert.equal(outputs(gate, { env: { LOW_RISK_ONLY: "false", ...e, UPDATE_TYPE } }), "ok=true", "libraries still merge it once CI is green");
    }
  }
});

// ---- The waits end in time, and a gh blip doesn't end them ----
const pendingForever = [SELF, { workflow: "CI", name: "test", bucket: "pending" }];
const green = [SELF, { workflow: "CI", name: "test", bucket: "pass" }];
for (const file of ["dependabot-automerge.yml", "dependabot-security-automerge.yml", "dp3-fix-automerge.yml"]) {
  const wait = () => step(file, "Wait for the other checks to pass");
  const env = { ECOSYSTEM: "npm_and_yarn", UPDATE_TYPE: "version-update:semver-patch" };
  test(`${file}: the wait for CI and for the merge end with room to approve, merge and dispatch before timeout-minutes`, () => {
    const timeout = Number(src(file).match(/^ {2}automerge:\n(?: {4}.*\n)*? {4}timeout-minutes: (\d+)/m)[1]);
    // Slow gh calls (3 s each) must not stretch the waits past the deadline.
    const w = run(wait(), { checks: pendingForever, ghSeconds: 3, env });
    assert.notEqual(w.status, 0, w.out);
    assert.match(w.out, /::error::No CI checks finished within \d+ minutes/);
    const d = run(step(file, "Start the push workflows the merge skipped"), { view: { ...merged, state: "OPEN" }, ghSeconds: 3 });
    assert.equal(d.status, 0, d.out);
    assert.match(d.out, /Not merged within 10 minutes/);
    // 3 minutes stay for the job's setup, the withdraw and gate steps, approving and merging, and
    // reading the base branch's workflows after the merge.
    assert.ok(w.elapsed + d.elapsed <= (timeout - 3) * 60, `wait ${w.elapsed}s + merge wait ${d.elapsed}s in a ${timeout}-minute job`);
    assert.ok(w.elapsed >= (timeout - 20) * 60, `the wait for CI uses the room it has: ${w.elapsed}s of ${timeout} minutes`);
  });
  test(`${file}: gh pr checks is retried through 3 failures in a row, then the step fails with gh's message`, () => {
    const ok = run(wait(), { checks: ["fail", "fail", "fail", green], seq: true, env });
    assert.equal(ok.status, 0, ok.out);
    const reset = run(wait(), { checks: ["fail", "fail", "fail", pendingForever, "fail", "fail", "fail", green], seq: true, env });
    assert.equal(reset.status, 0, `a successful read resets the count: ${reset.out}`);
    const r = run(wait(), { checks: ["fail", "fail", "fail", "fail", green], seq: true, env });
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /::error::gh pr checks failed 4 times in a row \(1\): gh: HTTP 502 \(try 3\)/);
    assert.equal(r.calls.filter((c) => c.startsWith("pr checks")).length, 4);
  });
}

// ---- The security gate's rules, executed ----
test("dependabot-security-automerge.yml: only Dependabot's security-updates group without a major or unknown bump", () => {
  const gate = step("dependabot-security-automerge.yml", "Only grouped security updates without a major bump");
  assert.equal(gate.if, undefined, "the gate decides itself, also for a person's push");
  const base = { GITHUB_ACTOR: "dependabot[bot]", GROUP: "security-updates", UPDATE_TYPE: "version-update:semver-minor", DEPS: "lodash" };
  assert.equal(outputs(gate, { env: base }), "ok=true");
  assert.equal(outputs(gate, { env: { ...base, UPDATE_TYPE: "version-update:semver-patch" } }), "ok=true");
  for (const [why, e] of [
    ["major", { UPDATE_TYPE: "version-update:semver-major" }],
    ["empty update type", { UPDATE_TYPE: "" }],
    ["another group", { GROUP: "npm-minor" }],
    ["no group", { GROUP: "" }],
    ["a person pushed", { GITHUB_ACTOR: "someone" }],
  ]) assert.equal(outputs(gate, { env: { ...base, ...e } }), "ok=false", why);
});

// ---- The DP3 withdraw job and the agents' verification, executed ----
test("dp3-fix-automerge.yml: withdraw dismisses only this bot's approvals and turns off only its auto-merge", () => {
  const w = step("dp3-fix-automerge.yml", "Withdraw any earlier approval (every push is judged afresh)");
  const reviews = [
    { id: 7, user: { login: "github-actions[bot]" }, state: "APPROVED" },
    { id: 8, user: { login: "someone" }, state: "APPROVED" },
    { id: 9, user: { login: "github-actions[bot]" }, state: "COMMENTED" },
    { id: 10, user: { login: "github-actions[bot]" }, state: "APPROVED" },
  ];
  const bot = run(w, { view: { autoMergeRequest: { enabledBy: { login: "github-actions" } } }, reviews, env: { PUSHED: "false" } });
  assert.equal(bot.status, 0, bot.out);
  assert.ok(bot.calls.includes("pr merge --disable-auto https://github.com/o/r/pull/1"), bot.calls.join("\n"));
  assert.deepEqual(bot.calls.filter((c) => c.includes("dismissals")).map((c) => c.match(/reviews\/(\d+)/)[1]), ["7", "10"]);
  for (const view of [{ autoMergeRequest: { enabledBy: { login: "jtomaszewski" } } }, { autoMergeRequest: null }]) {
    const r = run(w, { view, env: { PUSHED: "false" } });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.calls.some((c) => c.includes("--disable-auto")), false, JSON.stringify(view));
  }
});
test("dp3-fix-automerge.yml: a push removes dp3-agent-verified; other events keep it", () => {
  const w = step("dp3-fix-automerge.yml", "Withdraw any earlier approval (every push is judged afresh)");
  assert.match(src("dp3-fix-automerge.yml"), /PUSHED: \$\{\{ github\.event\.action == 'synchronize' && contains\(github\.event\.pull_request\.labels\.\*\.name, 'dp3-agent-verified'\) \}\}/);
  const pushed = run(w, { env: { PUSHED: "true" } });
  assert.equal(pushed.status, 0, pushed.out);
  assert.ok(pushed.calls.includes("pr edit https://github.com/o/r/pull/1 --remove-label dp3-agent-verified"), pushed.calls.join("\n"));
  assert.equal(run(w, { env: { PUSHED: "false" } }).calls.some((c) => c.includes("--remove-label")), false);
});
test("dp3-fix-automerge.yml: only an admin's or maintainer's unedited impact review of this head verifies it", () => {
  const v = step("dp3-fix-automerge.yml", "Agent verification of this exact commit");
  assert.equal(v.if, "if: contains(github.event.pull_request.labels.*.name, 'dp3-agent-verified') && github.event.action != 'synchronize'");
  const review = (user, { sha = "abc123", edited = false, heading = "## DP3 impact review" } = {}) => ({
    user: { login: user }, created_at: "2026-12-01T10:00:00Z", updated_at: edited ? "2026-12-01T11:00:00Z" : "2026-12-01T10:00:00Z",
    body: `${heading}\n\nhead: ${sha}\nNo runtime change.` });
  const roles = { lead: "admin", keeper: "maintain", dev: "write" };
  const flag = (comments) => outputs(v, { comments, roles });
  assert.equal(flag([review("lead")]), "flag=--agent-verified");
  assert.equal(flag([review("keeper")]), "flag=--agent-verified");
  assert.equal(flag([review("dev"), review("keeper")]), "flag=--agent-verified");
  for (const [why, comments] of [
    ["a writer's review", [review("dev")]],
    ["an edited review", [review("lead", { edited: true })]],
    ["another head's review", [review("lead", { sha: "def456" })]],
    ["not an impact review", [review("lead", { heading: "Looks fine" })]],
    ["no comments", []],
  ]) assert.equal(flag(comments), "", why);
});

// ---- Shared-workflow plumbing ----
test("dp3-fix-automerge.yml: the gate script comes from the same commit as the workflow", () => {
  assert.match(src("dp3-fix-automerge.yml"), /repository: fullstackhouse\/\.github\n\s+ref: \$\{\{ job\.workflow_sha \|\| 'main' \}\}/);
});
for (const file of ["dependabot-automerge.yml", "dependabot-security-automerge.yml", "dp3-fix-automerge.yml"]) {
  test(`${file}: is reusable, and no script interpolates an expression (values go through env)`, () => {
    assert.match(src(file), /^on:\n  workflow_call:/m);
    const runs = src(file).split("\n").filter((l, i, ls) => /^\s*run: \|/.test(l) || false);
    assert.ok(runs.length > 0);
    // every line inside a `run: |` block
    const ls = src(file).split("\n"); let inRun = -1; const bad = [];
    ls.forEach((l, i) => {
      if (inRun >= 0 && l.trim() && l.search(/\S/) <= inRun) inRun = -1;
      if (inRun >= 0 && l.includes("${{")) bad.push(`${i + 1}: ${l.trim()}`);
      const m = l.match(/^(\s*)run: \|/); if (m) inRun = m[1].length;
    });
    assert.deepEqual(bad, []);
  });
}
