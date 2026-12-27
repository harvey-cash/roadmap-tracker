---
name: orchestrate
description: Deliver an approved GitHub issue or plan through delegated implementation, independent review, and a verified pull request for human merge.
---

# Orchestrate an issue or approved plan

Own delivery through a reviewed, green PR. The human owns merge and release.
Record the worktree, branch, agent handoffs, and verification evidence so a
resumed session can continue from the last completed step.

## Prepare

1. Read the approved issue or plan and repository guidance. Confirm the base
   branch. For an issue, check its development links, comments, open PRs,
   branches, and current ownership for active work. Resume matching work where
   appropriate. Surface competing ownership before starting a second effort.
2. Reuse the supplied isolated task worktree and branch. Otherwise, fetch the
   current base and create a dedicated branch in an isolated worktree. Keep the
   implementation in that worktree.
3. Add the existing `in-progress` label when implementation begins and verify
   it. Remove the label once the linked PR opens or the work stops. Report any
   unavailable label or write permission without losing other progress.

## Delegate implementation and publish

1. Give an Implementer subagent [implement-autonomously](../implement-autonomously/SKILL.md),
   the requirements, base, branch, and worktree. Retain its agent ID. Ask it to
   stop before commit and push.
2. Check the diff and focused evidence against each acceptance criterion. Send
   specific gaps back to the same agent. Once accepted, authorize it to commit
   and push the accepted changes. Confirm the published SHA.
3. Use [create-pr](../create-pr/SKILL.md) to open or update the draft PR and
   confirm the closing link for a linked issue. Record the published head and
   verification evidence in the PR.

## Review and repair

1. Record the live head and base and start a fresh Reviewer subagent with
   [review](../review/SKILL.md), the PR URL, and the requirements. Keep the
   Implementer's conclusions and earlier findings out of the initial review.
2. Retain the review report. Send required findings to the Implementer in one
   batch. Inspect the dispositions, focused repair evidence, and pushed SHA.
   Ask the Reviewer to verify the repairs against the updated PR. Use up to
   three review rounds per delivery, including across resumes. After a
   third-round repair, have the Reviewer verify those repairs and affected
   paths. Leave remaining required findings on the draft for handoff.
3. Reconcile relevant feedback and revision changes using the
   [revision guidance](references/verification.md#when-revisions-change).
   Leave the PR in draft if independent review coverage is incomplete.

## Verify and hand off

1. Delegate [PR verification](references/verification.md#verify-the-pull-request-checks)
   to a CI subagent. Give it the PR, live revisions, and required checks. Reuse
   matching runs and record which checks apply. Diagnose failures and send
   required repairs through review again.
2. Immediately before marking ready, re-read feedback, live revisions, and
   the check results. Confirm that review and applicable checks cover the live
   revisions and all required findings are resolved. Keep the PR in draft while
   a readiness gate is blocked. Report approval requests or missing access.
3. Recheck for new feedback or revision changes at handoff. Put the review
   report, repair evidence, and check results on the PR. Return the PR URL,
   branch, worktree, reviewed head and base, and any outstanding gates. The merge
   owner checks for later feedback and moving refs before merging.
