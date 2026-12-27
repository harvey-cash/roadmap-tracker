---
name: implement-autonomously
description: Implement an approved Roadmap Tracker issue in its task worktree, publish after acceptance, and verify review repairs.
---

# Implement

1. Read the issue or plan and inspect the nearby code, tests, and repository
   guidance. Confirm the supplied base, branch, and worktree before editing.
   For runtime changes, follow the [runtime verification guidance](../../../docs/verification.md#runtime-changes).
2. Implement the acceptance criteria and run the
   [focused checks](../../../docs/verification.md#local-verification).
   Report the diff, criterion-by-criterion evidence, commands, tested
   revision and dirty paths, and remaining gaps. Wait for the Orchestrator
   to accept the work and authorize publication.
3. Stage only the task paths and inspect the staged diff. Commit with hooks
   enabled and push the task branch with the authorized Git identity. Fix
   hook failures and recheck any hook changes. Confirm the remote SHA.
4. For review follow-ups, validate each finding on the current head. Batch
   verified repairs into one push per round and report each disposition,
   focused check, and updated SHA.
