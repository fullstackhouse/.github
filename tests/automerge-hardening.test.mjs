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
function run({ script, shell }, { view = {}, reviews = [], checks = [], files = {}, fail = "", env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hardening-"));
  const log = join(dir, "calls.log");
  for (const [p, c] of Object.entries(files)) { mkdirSync(join(dir, "repo", dirname(p)), { recursive: true }); writeFileSync(join(dir, "repo", p), c); }
  writeFileSync(join(dir, "list.json"), JSON.stringify(Object.keys(files).map((p) => ({ name: p.split("/").pop(), path: p }))));
  writeFileSync(join(dir, "sleep"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(dir, "gh"), `#!/bin/bash
echo "$*" >>${JSON.stringify(log)}
[[ -n "$FAKE_FAIL" && "$*" == *"$FAKE_FAIL"* ]] && { echo "gh: HTTP 502" >&2; exit 1; }
case "$*" in
  "pr view"*) echo "$FAKE_VIEW" ;;
  "pr checks"*) echo "$FAKE_CHECKS"; jq -e 'any(.[]; .bucket == "pending")' <<<"$FAKE_CHECKS" >/dev/null && exit 8 ;;
  *"/reviews") echo "$FAKE_REVIEWS" ;;
  *"contents/.github/workflows?ref="*) cat ${JSON.stringify(join(dir, "list.json"))} ;;
  *"application/vnd.github.raw"*) a="$*"; p="\${a##*contents/}"; cat ${JSON.stringify(join(dir, "repo"))}/"\${p%%\\?ref=*}" ;;
esac
exit 0
`, { mode: 0o755 });
  try {
    const r = spawnSync("bash", ["--noprofile", "--norc", ...(/^shell: bash(\s|$)/.test(shell ?? "") ? ["-eo", "pipefail"] : ["-e"]), "-c", script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PR_URL: "https://github.com/o/r/pull/1", PR_NUMBER: "1", HEAD_SHA: "abc123",
        GITHUB_REPOSITORY: "o/r", SELF: "the automerge workflow", FAKE_VIEW: JSON.stringify(view), FAKE_REVIEWS: JSON.stringify(reviews), FAKE_CHECKS: JSON.stringify(checks), FAKE_FAIL: fail, ...env },
    });
    let calls = [];
    try { calls = readFileSync(log, "utf8").trim().split("\n"); } catch {}
    return { status: r.status, calls, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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

test("dependabot-automerge.yml: an Actions bump needs one passing check; any other update a build job", () => {
  const wait = step("dependabot-automerge.yml", "Wait for the other checks to pass");
  const ciSkipped = [SELF, { workflow: "security", name: "security / result", bucket: "pass" }, { workflow: "CI", name: "test", bucket: "skipping" }];
  assert.equal(run(wait, { checks: ciSkipped, env: { ECOSYSTEM: "github_actions" } }).status, 0);
  for (const ECOSYSTEM of ["npm_and_yarn", "pip", ""]) assert.notEqual(run(wait, { checks: ciSkipped, env: { ECOSYSTEM } }).status, 0, ECOSYSTEM);
  assert.notEqual(run(wait, { checks: [SELF, { workflow: "CI", name: "test", bucket: "skipping" }], env: { ECOSYSTEM: "github_actions" } }).status, 0);
  assert.match(src("dependabot-automerge.yml"), /Wait for the other checks to pass[\s\S]*?ECOSYSTEM: \$\{\{ steps\.meta\.outputs\.package-ecosystem \}\}[\s\S]*?run: \|/);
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
  for (const e of [majorDev, patchRuntime]) assert.equal(ok({ LOW_RISK_ONLY: "false", ...e }), "ok=true");
  assert.match(src("dependabot-automerge.yml"), /low-risk-only:\n\s+description: .*\n\s+type: boolean\n\s+default: true/);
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
