---
name: create-pr
description: Open or update a Roadmap Tracker draft pull request with issue linkage and verification evidence.
---

# Publish a draft PR

Confirm the repository, target branch, and published head. Reuse the branch's
open PR when present. For a new PR, fill the
[PR template](../../../.github/pull_request_template.md) and publish a draft.

```sh
gh pr create --repo "$repo" --base "$base" --head "$branch" --draft \
  --title "$title" --body-file "$body_file"
```

For a primary issue, prefix the title once with its number (for example,
`#123 Clarify dependency states`). For an issue in this repository targeting
the default branch, put `Closes #123` on its own line with the actual number.
Use `Closes OWNER/REPO#123` for a linked issue in another repository. For
an approved plan without a linked issue, omit the number and closing line.

When resuming, preserve existing evidence and update changed conclusions with
`gh pr edit --body-file`. Include criterion evidence, tested revisions, and
pending review or CI. For visible changes, include representative screenshots
if the available GitHub client can attach them. Keep credentials, private data
and host-specific access details out of the body.

Verify the returned PR URL, target, draft status, and published head. For an
issue, check that GitHub lists it in
`gh pr view "$pr" --json closingIssuesReferences`. Report any missing link
after checking the base branch and closing line. Leave merge to the human.
