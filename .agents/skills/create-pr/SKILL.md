---
name: create-pr
description: Open or update a GitHub draft pull request with issue linkage and verification evidence.
---

# Publish a draft PR

Confirm the repository, target branch, and published head. Reuse the branch's
open PR when present. For a new PR, use the target repository's PR template
when available or the [bundled template](references/pull-request.md). Fill it
and publish a draft.

```sh
gh pr create --repo "$repo" --base "$base" --head "$branch" --draft \
  --title "$title" --body-file "$body_file"
```

For a primary issue, prefix the title once with its number (for example,
`#123 Clarify requirements`). When the PR targets the default branch, put
`Closes #123` on its own line for an issue in the target repository.
Use `Closes OWNER/REPO#123` for a linked issue in another repository. For
an approved plan without a linked issue, omit the number and closing line.

When resuming, preserve existing evidence and update changed conclusions with
`gh pr edit --body-file`. Include criterion evidence, tested revisions, and
pending review or CI. If the change has a visual result and the GitHub client
supports attachments, include representative screenshots. Keep credentials,
private data, and host-specific access details out of the body.

Verify the returned PR URL, target, draft status, and published head. For an
issue, check that GitHub lists it in
`gh pr view "$pr" --json closingIssuesReferences`. Report any missing link
after checking the base branch and closing line. Leave merge to the human.
