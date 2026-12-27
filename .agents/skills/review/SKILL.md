---
name: review
description: Independently inspect a GitHub pull request and report required fixes and optional suggestions against the live revisions.
---

# Review a draft PR

## Establish scope

Read the approved requirements, applicable repository guidance, and PR
metadata. Record the round, target and [live revisions](../orchestrate/references/verification.md#when-revisions-change).
Inspect the merge-base-to-head diff and relevant files at the published head.
Exclude local edits and verify the objects match the recorded revisions before
inspection. For follow-ups, include earlier findings and changed paths.

## Inspect independently

Use static inspection. Read relevant files, contracts, dependencies, and
checks. Keep the review worktree untouched and leave execution to
implementation and CI.

- Check the acceptance criteria, edge cases, compatibility, and regressions.
- Assess correctness, maintainability, and the quality of the verification.
- Where relevant, check trust boundaries, data integrity, failure recovery,
  concurrent use, resource limits, usability, and accessibility.

Trace findings from trigger to consequence. Identify observations that need
additional evidence.

## Reconcile feedback

After independent inspection, read existing GitHub reviews, inline comments,
and discussion, including resolved or outdated context relevant to the scope.
Check the reviewed SHA where GitHub provides it. Evaluate any automation
results or earlier findings against the current revision. Consolidate duplicate
findings and link their sources. Require fixes for confirmed correctness
defects and resolve material acceptance questions. Record optional improvements
and explain disputed dispositions with evidence.

## Report

Recheck revisions before reporting. For a base-only advance, assess integration
with the updated base using the [revision guidance](../orchestrate/references/verification.md#when-revisions-change).
For a changed head, identify the superseded review and what needs reinspection.

Return a concise report for the Orchestrator to record on the PR. Include
revisions, verdict, coverage, limitations, and any external feedback.
Give each finding a stable ID, file and line, impact, required or optional
disposition, and a focused verification step. Identify any uninspected scope
as partial. Keep the Reviewer available to confirm repairs on the published
head.
