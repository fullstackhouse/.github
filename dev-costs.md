# What developing .github costs

This repo's own CI is free: a public repo on GitHub-hosted runners. What it ships is not: its
reusable workflows and `actions/trivy-image` run in the repo that calls them, on that repo's
runners and bill, so a step or job added here, a bigger runner or a longer wait in an
auto-merge job is paid once per caller run in every repo that calls it.

## Before you add CI work

A change that adds recurring CI cost (a job, a shard, a matrix entry, a wider trigger, a bigger
runner, a move to a paid runner net of the minutes it frees) states its estimated weekly cost in
the PR body, what the estimate rests on, and why it's worth it. Blacksmith list price: $0.002 per
vCPU-minute on Linux x64 (runner minute × vCPUs).

## Changelog

Newest first. The weekly dev-cost review adds rows and measures their effect; a PR adds none.

| Date | Change | Effect |
|---|---|---|
