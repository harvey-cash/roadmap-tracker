# Verification for issue delivery

## Local verification

Use Node 24 and the [contributor setup](../README.md#contribute). For a focused
server or GitHub check, run `node --test test.cjs`. For board behavior, install
Chromium through Playwright and run `node --test browser-test.cjs`. Run
`corepack pnpm test` when a change spans both or its impact is uncertain.
For workflow documentation, check local references and exercise the documented
entry point as far as available access permits.

Tie evidence to the tested commit or describe the dirty paths when testing
before commit. Record commands, results, and any unmet criteria. Reuse passing
evidence when the relevant inputs are unchanged and rerun checks affected by
repairs or integration changes.

## Runtime changes

Trace the affected path from browser or HTTP request through GitHub CLI calls,
snapshot reads, or rendering. Identify the owner of slow work, the concurrency
and size limits, and the behavior on cancellation, timeouts, and partial
failure. Where relevant, verify that another board or request can still make
progress and that a failed refresh preserves the last complete snapshot.
Workflow-only changes can record that no runtime path is affected.

## When revisions change

For a PR, record its published head, target name, current target tip, and test
merge. Use the current target tip instead of the base SHA from an old event.

```sh
gh pr view "$pr" --repo "$repo" --json number,headRefOid,baseRefName,mergeable
gh api "repos/$repo/git/ref/heads/$base" --jq '.object.sha'
git ls-remote origin "refs/pull/$number/merge"
```

Set `repo` to the repository slug, `pr` to the PR URL or number, `base` to
the target branch, and `number` to the PR number. Use the PR's base repository
as the remote when it differs from `origin`. A merge ref can lag updates.
Confirm the merge commit's parents match the recorded base tip and head before
using it. Fetch the merge ref if needed and inspect its parents with
`git show -s --format=%P <merge SHA>`. Treat a missing or stale ref as pending
and investigate merge conflicts if it stays unavailable.

If the head changes, review the changed implementation and affected callers.
If only the base moves, keep the implementation review and assess integration
against the new base. Inspect incoming changes for overlap with touched files,
shared behavior, tests, and workflows. Record the impact and any additional
verification owed. The CI run must cover the updated merge in either case.

## Verify the pull request run

[Tests](../.github/workflows/ci.yml) runs the full Node and Chromium suite on PR
opens, reopens, and head updates, including drafts. It also runs on pushes.
Use the automatic PR run for delivery evidence.

```sh
gh pr checks "$pr" --repo "$repo" --watch
gh run list --repo "$repo" --workflow ci.yml --event pull_request --commit "$head"
gh run view "$run_id" --repo "$repo" --json event,headSha,status,conclusion,jobs,url
gh run view "$run_id" --repo "$repo" --log
```

Set `head` to the published topic SHA and `run_id` to the Tests run for this
PR. Confirm the run belongs to this PR through its checks, uses the
`pull_request` event, and finished successfully with the `test` job passing.
The event head SHA identifies the topic commit. Confirm the actual checkout SHA
in the checkout step log (the output of `git log -1 --format=%H`) matches the
live test merge. Record the run link, head, base, and checkout SHA. Recheck
them before readiness.

For failed jobs, use `gh run view "$run_id" --log-failed` and reproduce against
the tested merge when needed. For transient failures or a base advance, an
authorized operator can rerun a matching event when its original checkout
covers the current pair. A rerun retains the original event revision. If no
matching PR event exists for the current merge, synchronize the topic with the
base under the task's Git policy, then recheck review and CI for the new head.
An approval hold, conflict, inconclusive result, or missing run remains a
pending gate. Report the evidence and the remaining action on the draft.
