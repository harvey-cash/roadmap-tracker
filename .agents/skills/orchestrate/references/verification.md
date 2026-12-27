# Verification for issue delivery

## Local verification

Use the target repository's guidance to find its prerequisites, checks, and
acceptance procedures. Start with the narrowest check that demonstrates each
criterion against the change. Expand coverage when shared dependencies change
or the impact is uncertain. Where the repository lacks a check, use a
reproducible inspection or exercise suited to the change and state what it
covers. For changes to running systems, verify the relevant behavior under
normal and failure conditions identified by the change.

Tie evidence to the tested commit or describe the dirty paths when testing
before commit. Record commands or procedures, results, and any unmet criteria.
Reuse passing evidence when relevant inputs are unchanged. Rerun checks
affected by repairs or integration changes.

## When revisions change

For a PR, record its published head, target branch, and current target tip.
Record the test merge when checks use one. Get the target tip from the base
repository, since an earlier event can refer to a different revision.

```sh
gh pr view "$pr" --repo "$repo" --json number,headRefOid,baseRefName,mergeable
gh api "repos/$repo/git/ref/heads/$base" --jq '.object.sha'
git ls-remote "$base_remote" "refs/pull/$number/merge"
```

Here `repo` is the target repository slug, `pr` is the PR URL or number,
`base` is the target branch, `base_remote` is the Git remote name or URL for
the target repository, and `number` is the PR number. A GitHub test merge can
lag updates. When using it, confirm that its parents match the recorded base
tip and head. Fetch the merge ref if needed and inspect its parents with
`git show -s --format=%P <merge SHA>`. Treat an expected but missing or stale
merge ref as pending and investigate conflicts if it stays unavailable.

If the head changes, review the changed work and affected dependencies.
If only the base moves, keep the implementation review and assess
integration with the new base. Inspect incoming changes for overlap
with changed files, shared behavior, and checks. Record the impact and any
additional verification owed. Recheck CI coverage for the new revisions.

## Verify the pull request checks

Identify the checks required by the target repository, the task, and any
applicable branch rules. Use the project's CI instructions and any checks
reported on the PR. If the project has no CI, record that and the applicable
local or manual evidence. If required checks run at a later stage, document
that stage and the outstanding gate.

```sh
gh pr checks "$pr" --repo "$repo"
gh pr checks "$pr" --repo "$repo" --watch
```

Use each check's details to confirm it passed and which revision it tested.
For GitHub Actions, inspect the associated run and logs when needed.

```sh
gh run view "$run_id" --repo "$repo" --json event,headSha,status,conclusion,jobs,url
gh run view "$run_id" --repo "$repo" --log
```

Match the checkout revision to the live head or test merge, as appropriate
for the configured check. A run's event head can differ from the checked-out
commit. If integration coverage is required, verify the checked-out merge
against both live revisions. Record the relevant check links, revisions,
outcomes, and any gaps. Recheck them before marking ready.

Diagnose failures using the check output and reproduce against the tested
revision when useful. A rerun must cover the required revisions. When the
original event is stale, follow the project's policy for obtaining fresh
checks and revalidate the review. Report pending approvals, unexpected
missing checks, and inconclusive results on the draft.
