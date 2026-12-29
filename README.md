# Roadmap Tracker

Roadmap Tracker turns GitHub sub-issues and native **Blocked by** links into an
interactive dependency board. Each registered parent issue has its own board.
Cards show prerequisites, related pull requests, checks, and approval holds.

## Run locally

Install Node.js 24, Corepack, and GitHub CLI. Sign in with `gh auth login` as
the account that will run the server. Install runtime dependencies from the
checkout and start the tracker with one or more parent issue URLs.

```sh
corepack pnpm install --prod --frozen-lockfile
TRACKER_ROADMAPS='https://github.com/OWNER/REPO/issues/123' node server.cjs
```

Open [localhost:4285](http://localhost:4285). The first URL is the default. Set
up to 12 initial boards by separating their URLs with whitespace in
`TRACKER_ROADMAPS`. To add a board while the tracker is running, select
**＋ Add roadmap** and paste a GitHub issue URL or browse a repository's issues.
The tracker opens the board and
saves the registration in `roadmaps.json` under `TRACKER_CACHE`.

## Work with roadmaps

The first visit opens the registered boards. Drag tabs to reorder them. On
desktop, use **×** to close a tab or right-click it to rename, move or close it.
Shift+F10 or the Menu key opens the same menu on a focused tab. Use **☰ Manage
tabs** to find boards and reopen closed tabs. On touch devices and narrow
screens this dialog also offers move, rename and close controls.

The browser remembers your open boards, order, names and active tab locally.
Closing the last tab leaves an empty workspace. A direct board link reopens
its tab. These actions leave shared registrations and GitHub titles alone.

With focus in the strip, use Left, Right, Home or End to move focus and Enter
or Space to switch. Shift+Left and Shift+Right move a tab. F2 renames it and
Delete closes it. If storage is unavailable, keep the window open to retain
your changes.

Completed waves start collapsed. Expand the completed history to browse past
waves. Hover, focus or select a card to trace connections across rows.
Select a card with a click, Enter or Space. The sheet leaves the board
scrollable and previews the first three lines of the issue description.
Expand it to read the full description, follow HTTP and HTTPS links and
inspect releases, checks and linked PRs. Use Page Down and Page Up with
focus in the sheet to scroll it. Press Escape to return to the card.

Select **Needs you**, **Ready** or **Active** to show only matching issues.
Select the same count again to clear the filter. Following a dependency to
a hidden card clears the filter and reveals the card. Each issue counts once.
Approval requests become actionable when their prerequisites clear. A non-draft PR
with passing checks needs review even if another linked PR is pending.
Merge permission and eligibility are checked separately. An ellipsis on a
tab means the count is unavailable and a question mark marks saved data.

Authorized Codex operators also see requests for input, failed runs,
completed runs without a linked PR and failing checks on a completed run's PR.
A spinner beside a tab title means Codex is starting or running on at least
one issue, even if a filter hides it. The indicator stays still with reduced motion.
Open the issue sheet for the next action. Pending checks stay active. A draft
or unknown checks alone do not request review. A newer launch replaces the
previous run for that issue, and closing the issue clears its alerts.

Open **Settings** to set the tracker-wide maximum issues per wave or override
it for the current roadmap. The default is 5 and either value can be set to a
whole number from 1 to 10. Clear the roadmap override to inherit the shared
default. Settings are saved in `settings.json` under `TRACKER_CACHE` and
shared by everyone who can reach the tracker.

The tracker saves wave placement for each board under `TRACKER_CACHE`. When
every issue in a wave closes, its existing cards stay together and new issues
go into the earliest incomplete wave with room after their prerequisites.
The wave limit applies to open waves. Reopening an issue makes its wave
available again. Dependency changes take precedence when the old placement
would violate prerequisite order.

Add work as native GitHub sub-issues of a roadmap parent. Use **Blocked by** to
define order. The optional `in-progress` and `human-review-required` labels
mark work in progress and outstanding human approval. The tracker reads GitHub
and leaves issue changes to GitHub.

On refresh, open cards in the **In progress** state appear in the first
incomplete wave, even if that puts it over the planned limit. A warning icon
beside **Blocked by** flags active blockers. This display leaves the dependency
schedule intact. Cards return to their scheduled position when they leave
**In progress**.

Pages refresh roughly once a minute. Reload the page or select **Refresh**
beside the sync status to check the selected roadmap immediately. If the read
fails, select **Refresh** to try again. The server coalesces duplicate refreshes
and allows two concurrent GitHub reads. Each read has a 40-second deadline and
a limit of 200 children, 2,000 dependency edges and 50 GitHub calls. It retains
the last complete snapshot when GitHub is unavailable.

Snapshots store visible child issue descriptions in `body`. These have a
separate 16 MiB budget per board. The sheet flags descriptions missing from
older snapshots or too large for the remaining space. Open the issue on GitHub
to read them.

Snapshot data includes `releaseAttributions`, keyed by issue ID. Each entry
lists its linked pull requests by repository and number. The state is
`unmerged`, `unreleased`, `unknown`, or `released`. A released entry includes
the release repository, exact tag, publication time, and URL. The tracker
uses the first published SemVer release whose tag contains the merge commit
reported by GitHub. If an earlier candidate cannot be checked, the state
stays unknown. Release reads have their own seven-second and 20-call limits
within the board refresh budget. The tracker caches release catalogs and
commit comparisons in memory. An offline snapshot also preserves verified
releases across temporary lookup failures and restarts while GitHub still
shows the same visible, linked merge. Older snapshots and snapshots where
release data would exceed the size limit omit this field.

Within a wave, release dividers group verified shipped changes by version.
Open issues and issues with pending or unverified changes keep their main
card under **Remaining work**. A shipped change can appear as a PR link in
another group, while dependency lines always connect the main issue cards.

## Run on a server

Install the runtime dependencies as above, run `node server.cjs` under a
service account, and expose its loopback listener through a private proxy such
as Tailscale Serve. Set `TRACKER_HOST` to the
proxy's exact Host value, including the port if applicable. Configure the
proxy's audience to match the audiences for the configured boards and their
links. Everyone who can reach the tracker can add and view shared boards.

Pasted issues can come from public repositories. For private or internal
repositories, configure the repository in `TRACKER_ALLOWED_REPOSITORIES` or
include a board from it in `TRACKER_ROADMAPS`. The server GitHub account must
also be able to read the issue. Boards added through the tracker show linked
items only from public repositories or repositories authorized by these
settings.

- `TRACKER_PORT` defaults to `4285`.
- `TRACKER_CACHE` defaults to `roadmap-cache/` in this checkout. Point it to a
  persistent, service-owned directory.
- `TRACKER_ALLOWED_REPOSITORIES` is a whitespace-separated list of
  `OWNER/REPO` names whose issue data may be shared with the tracker audience.
- `TRACKER_GH` overrides the path to `gh`.
- The footer shows the first seven hex digits of the running commit.
  The server captures the revision at startup from `TRACKER_BUILD_SHA`
  (7–40 hex digits), a Git archive, or the checkout's HEAD, in that order.
  Missing or invalid build metadata displays **Unknown build**.

For archive deployments, resolve the desired commit once and stage it with
`git archive --output=source.tar "$revision"`. Pass a commit ID so Git embeds
its SHA in the server through `export-subst`. Each extracted version carries
its own revision, including when you roll back. For other packaging tools,
set `TRACKER_BUILD_SHA` from the exact staged commit when starting that version.

On a Linux host with systemd, use the [example user service](deploy/roadmap-tracker.service).

1. Put the checkout in `$HOME/.local/share/roadmap-tracker` or set the unit's
   `WorkingDirectory` to your checkout. Set `ExecStart` to your Node 24 path.
2. Create `$HOME/.config/roadmap-tracker/service.env` with
   `TRACKER_ROADMAPS="https://github.com/OWNER/REPO/issues/123"` and any
   deployment settings from the list above.
3. Copy the unit to `$HOME/.config/systemd/user/`, then run
   `systemctl --user daemon-reload` and
   `systemctl --user enable --now roadmap-tracker.service`.
   For startup before login, enable lingering for the service account with
   `loginctl enable-linger` if your host allows it.

### Optional GitHub operator sign-in

The tracker can verify a signed-in GitHub operator's authorization for a
repository. Merges require the separate opt-in described below. Board reads
continue to use the existing GitHub CLI identity.

1. Register a [GitHub App](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app)
   with the callback `https://TRACKER-HOST/github-auth/callback`. Enable
   expiring user access tokens. Give it repository **Contents: Read and write**
   and install it on only the selected repositories. The authorization check
   uses the default Metadata read permission. To enable the merge endpoint,
   also grant read access to **Issues**, **Pull requests**, **Checks**, and
   **Commit statuses** so it can verify the latest issue, PR, and check data.
2. Set these variables in the tracker's server environment. Match the host
   and any non-default port in `TRACKER_HOST` to the HTTPS origin.

   ```sh
   TRACKER_GITHUB_AUTH_ORIGIN=https://TRACKER-HOST
   TRACKER_GITHUB_AUTH_CLIENT_ID=APP_CLIENT_ID
   TRACKER_GITHUB_AUTH_CLIENT_SECRET=APP_CLIENT_SECRET
   TRACKER_GITHUB_AUTH_OPERATORS='{"OWNER/REPO":[12345678]}'
   ```

   The policy maps each repository to the numeric GitHub IDs of its authorized
   operators. Look up an operator with `gh api users/LOGIN --jq .id`. Keep the
   client secret in the server's private environment file.
3. On an enabled board, select **Sign in with GitHub** in the toolbar or
   **Settings**. The tracker restores the selected board and issue on return.
   Check access or sign out in **Settings**. The tracker checks that
   the user is allowlisted, the app installation can write contents, and the
   user has push permission in that repository. A GitHub account with access
   to the board can still have read-only authorization. GitHub branch rules
   apply to every merge.

Sessions last up to 48 hours from sign-in, including across tracker restarts.
The tracker renews expiring GitHub App tokens on demand. Without a refresh
token, the session ends when the access token expires. Sign-out, revocation
or changing the app credentials or origin requires signing in again.

Keep the tracker cache private and persistent. It contains an owner-only
encrypted session file (`github-sessions.enc`) keyed from the app secret.
Leave the four variables unset to keep operator sign-in disabled.

### Optional server endpoint for merging pull requests

With GitHub operator sign-in configured, set `TRACKER_GITHUB_MERGE_ENABLED=1`
to enable the merge endpoint. It uses the signed-in user's GitHub App
session and applies repository rules through GitHub's regular single-PR
merge API. It supports direct merges into the repository's default branch.

On a board with merging enabled, sign in with GitHub and open the issue
details. Each linked pull request that passes the live readiness check has its
own **Merge PR** action. Review the linked pull request, repository, target
branch and head SHA before choosing **Confirm merge**. The server rechecks
readiness and the browser requests a fresh board snapshot.

In **Settings → Pull requests**, choose **Merge commit** (the shared default
on new and existing installations), **Squash and merge** or **Rebase and
merge**. If the repository disallows the saved method, confirmation stays
disabled until you save a supported method and reopen the dialog.

**Clean up after merge** starts unchecked on new installations. Change the
shared default in **Settings → Pull requests** or change the checkbox for
one merge. Only a newly confirmed dashboard merge with `cleanup: true`
starts cleanup. A cancelled, rejected, uncertain or already merged PR leaves
cleanup untouched.

Select the merge notification or **Merges** in the toolbar to see the
merge and each cleanup action separately. Results stay available until
you reload the page.

- The tracker checks the source repository, default branch and protection
  status, then asks GitHub to delete the branch only if it still points to
  the merged head. A fork requires separate merge authorization there.
- Local cleanup requires an authorized Tailscale operator and an unambiguous
  launcher record for this issue and same-repository PR. The tracker checks
  the registered worktree and chat activity. Cleanup discards uncommitted
  files and warns in the result for edits or untracked files. Ignored files
  such as installed dependencies are removed quietly. Commits outside the
  merged head's history prevent removal. The local branch stays in place.
- The tracker archives the matching Codex chat, preserving the conversation.

Use **Retry cleanup** in the result to retry unfinished actions without
merging again. Keep the page open. The server retains up to 100 retry
records in memory for up to one hour. Restarting the tracker clears them.
The same authorized GitHub user can submit the returned `cleanupId` as
`{"cleanupId":"…"}` to `POST /pull-request-merges/cleanup`.

A same-origin `POST /pull-request-merges` request uses `application/json` and
the operator's session cookie. Send the registered roadmap issue URL, the
selected native sub-issue URL, the exact closing PR URL, and the expected
PR head SHA from the board snapshot. Optionally include the expected target
branch as `base` and the expected `mergeMethod`:

```json
{
  "roadmap": "https://github.com/OWNER/REPO/issues/1",
  "issue": "https://github.com/OWNER/REPO/issues/12",
  "pullRequest": "https://github.com/OWNER/REPO/pull/34",
  "head": "0123456789abcdef0123456789abcdef01234567",
  "base": "main",
  "mergeMethod": "squash"
}
```

The server uses the shared merge method (`merge`, `squash`, or `rebase`).
If supplied, `mergeMethod` must match that setting. The server rejects a
mismatch or a disabled method before attempting a merge. GitHub applies
additional branch restrictions to the selected method. A rejection or
uncertain response does not trigger a new write with a different method.

The tracker verifies the link, readiness, and default target branch immediately
before sending the merge request. GitHub atomically enforces the expected head
SHA and applies its current rules during the merge. Its API offers no target
branch precondition. [GitHub merge API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)

A successful response includes `status` (`merged` or
`already_merged`), `pullRequest`, `head`, and `mergeCommit`. A concurrent
request for the same PR receives `merge_in_progress` and can retry after
refreshing. Failures contain a stable `code` and a short `error`. Issue closure
follows GitHub's normal closing-reference behavior.

## Contribute

Use Node 24 and Corepack. Run the tests before submitting changes.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm exec playwright install chromium
corepack pnpm test
```

The tests use fixtures for GitHub and Codex App Server responses and Chromium
for the interactive board.

## Use the Roadmap Tracker skills

Install the [Roadmap Tracker skills plugin](.agents/plugin.json) with the
Codex CLI, using the path to your Roadmap Tracker checkout:

```sh
codex plugin marketplace add /path/to/roadmap-tracker
codex plugin add roadmap-tracker-skills@roadmap-tracker
```

### Manage a roadmap

Start a new Codex session in the target project. To help agents discover
[manage-roadmap](.agents/skills/manage-roadmap/SKILL.md), copy this example
into the project's `AGENTS.md` and replace the parent URL and conventions
with the project's own.

```md
This project uses Roadmap Tracker. Use $roadmap-tracker-skills:manage-roadmap
for roadmap work under https://github.com/OWNER/REPO/issues/123.
Plan one PR per native sub-issue with testable acceptance criteria.
Use native Blocked by links for prerequisites. Get user authorization
before changing GitHub issues. Leave merge and release to the user.
```

For a standalone manual install, copy the `manage-roadmap` directory into
the project's `.agents/skills/` and use `$manage-roadmap` in the example.

### Deliver an approved issue

In the target checkout or task worktree, invoke the installed skill with
an approved issue URL:

```text
$roadmap-tracker-skills:orchestrate Deliver the approved issue https://github.com/OWNER/REPO/issues/123 through a verified PR for human merge.
```

The same skill files live in [`.agents/skills/`](.agents/skills) for direct
checkout discovery. To install the delivery skills manually for another compatible
client, copy the four directories `orchestrate`, `implement-autonomously`,
`create-pr`, and `review` together into the client's skill directory, including
their reference files. In a Codex checkout with those directories under
`.agents/skills/`, invoke the project skill directly:

```text
$orchestrate Deliver the approved issue https://github.com/OWNER/REPO/issues/123 through a verified PR for human merge.
```

The workflow needs subagent support, Git, GitHub CLI, and an authorized GitHub
identity for issue labels, branch pushes, and PR updates. Include the existing
task worktree and branch if provided. When passing the prompt to `codex exec`,
use single quotes to preserve the `$` skill mention.

The [orchestrate skill](.agents/skills/orchestrate/SKILL.md) uses the target
project's guidance and checks. It delegates implementation, independent
review, and verification, opens or updates a draft PR, and leaves merge to
the human.

## Plan with Codex

Select **Codex** next to **Refresh** on a configured board. Choose **Manage
roadmap** or **Build a plan**, send an idea, and answer questions or request
revisions. Enter sends a message and Shift+Enter adds a line. Escape collapses
the panel. Each authorized Tailscale operator has a separate conversation per
repository and parent issue. The tracker keeps the thread identifier, recent
messages and any pending proposal in owner-only files under the cache's
`planning` directory. The App Server stores the persistent thread.

Configure the launcher and private App Server as described below. The planner
uses read-only, network-disabled turns with structured replies. It provides
board titles, issue references and dependencies as context. If the selected
skill is missing, the panel identifies the built-in guide it uses instead.

Review each proposed title, description and blocker before selecting
**Approve & publish to GitHub**. This separate action requires the existing
GitHub operator sign-in and **Issues: Read and write** on the repository's
GitHub App installation. Grant and approve the updated installation permissions
if necessary. This workflow creates up to eight new issues per plan in the
parent repository, attaches them as native sub-issues and links dependencies
to earlier proposals or existing children in that repository.

If a write fails, inspect the issue links and retry publication to reconcile
completed steps. A hidden marker on each new issue lets the tracker recover
a missing creation response. If it cannot confirm the outcome, check GitHub
before setting aside the plan. Setting aside preserves any issues already
created. Reconnecting checks an interrupted turn without resending it.

## Start an Orchestrate run from the server

The Codex launcher is disabled by default. To enable it on Linux, configure
HTTPS [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve)
with a private Unix socket and allowlist the exact Tailscale login names that
may start and stop Codex and read its run status. Board viewers without an allowlisted
user identity, including tagged devices, can read the tracker without seeing
its Codex controls. GitHub OAuth remains the authorization for GitHub merges.

Set `TRACKER_CODEX_REPOSITORIES` to a JSON object with each trusted GitHub
repository, local checkout, and target branch:

```json
{"owner/repo":{"checkout":"/path/to/repo","base":"main"}}
```

The checkout's fetch and push `origin` must both identify that GitHub
repository, and the target branch must contain
`.agents/skills/orchestrate/SKILL.md`. Configure Codex and GitHub CLI for the
service account before enabling the launcher. Use a GitHub identity that can
publish task branches and PRs, and keep the target branch protected from that
identity. The configured account and project must allow the tools Orchestrate
needs.

### Connect the host Codex App Server

Run the supported [Codex App Server](https://learn.chatgpt.com/docs/app-server)
under the same OS account and Codex home used by the Desktop project. Configure
`TRACKER_CODEX_APP_SERVER_SOCKET` with the absolute path to its private local
Unix control socket. The socket and its resolved parent directory must be
private to that account. Keep this socket distinct from the Tailscale Serve
ingress and keep App Server off the network. The launcher works whether Desktop
is connected or closed. When migrating from the headless launcher, remove the
retired `TRACKER_CODEX` executable setting and set the App Server socket before
using **Start with Codex**. Board and merge access remain available if the App
Server is missing.

Starting a run requests full filesystem and network access under the
App Server's OS account with Codex command approval prompts disabled. The
tracker checks the permissions the server grants before submitting the turn.

### Set up Tailscale Serve

For a systemd installation, first record the existing Serve endpoint and
target, if any, with `tailscale serve status`. Create a service drop-in with
a dedicated runtime directory:

```ini
[Service]
RuntimeDirectory=roadmap-tracker-serve
RuntimeDirectoryMode=0700
```

Set the following in the tracker service environment. Use the exact Serve
hostname (including a non-default port) and a space-separated list of exact
Tailscale login names. Use an absolute socket path in the tracker-owned
runtime directory. For a user unit, that directory is under
`/run/user/<uid>/`. For a system unit it is under `/run/`.

```sh
TRACKER_HOST=tracker.example.ts.net:9447
TRACKER_CODEX_TAILSCALE_SOCKET=/run/user/1000/roadmap-tracker-serve/https.sock
TRACKER_CODEX_TAILSCALE_USERS='operator@example.com'
```

When upgrading an installation that used bearer authorization, keep the
repository and checkout configuration. Remove the retired
`TRACKER_CODEX_TOKEN` from the service environment and from any scripts,
secret stores, or operator instructions that supplied it. Without the new
socket and login settings, upgrading leaves the launcher disabled and the
board available.

Reload and restart the tracker unit (`systemctl --user daemon-reload` and
`systemctl --user restart roadmap-tracker` for a user unit) and switch the
HTTPS Serve endpoint to that socket:

```sh
sudo tailscale serve --bg --https=9447 unix:/run/user/1000/roadmap-tracker-serve/https.sock
```

Use a current, supported Tailscale release, at least version 1.104.4 for Unix
socket Serve backends. Tailscale restricted Unix socket proxy configuration
to root in 1.98.9 and added per-connection backend validation in 1.104.4.
See [TS-2026-005](https://tailscale.com/security-bulletins#ts-2026-005) and
[TS-2026-016](https://tailscale.com/security-bulletins#ts-2026-016).

The root-run Tailscale daemon connects to the socket in the private runtime directory.
Use Serve for this endpoint so it stays on the tailnet. The tracker trusts
Serve's identity and forwarded host only on this socket. Its usual localhost
TCP listener continues serving board and health requests, and rejects Codex
launch authorization. The tracker leaves an occupied socket path
intact and reports a failed bind. Keep the runtime directory dedicated to
this service so systemd can clean it up when the service stops or restarts.

After setup, inspect the board from an allowlisted user device and confirm
that open issues show the orange **Full access** shield. From a
non-allowlisted device, verify the board loads and the launch controls stay
hidden. Check the usual localhost health URL and GitHub sign-in independently.
If you need to restore board-only access, restore the previous localhost Serve
target, remove both Tailscale launcher settings, and restart the tracker.

### Start and stop Codex

Open a visible, open issue from a configured repository. The orange shield
beside **Start with Codex** indicates **Full access**. Click the button or
press Enter or Space on it to start immediately. A second start for an active
issue returns its existing run. The panel automatically checks the first
turn's status, including after a reload or a lost launch response. Find the
named chat in Desktop to review the conversation and check any resulting PR.

Choose **Stop** in the issue panel to interrupt the tracked turn. In the
**Stop Codex?** dialog, choose **Cancel** or press Escape to keep it running.
Confirm **Stop** to request an interruption. The tracker checks operator access,
the issue, run and chat, and the latest turn before sending `turn/interrupt`.
If the turn already finished, the panel refreshes without stopping a follow-up
turn. Check the reported outcome before retrying a failed request. Stopping
keeps the chat, worktree and changes so far.

The tracker keeps a private bounded run history in its cache, including the
worktree, thread, and first-turn identifiers. If the service cannot confirm
whether a turn started, it checks App Server history with backoff and keeps
the issue reserved without replaying the turn. Inspect the named chat in
Desktop if confirmation stays unavailable. Keep the cache with the tracker
across restarts. Worktrees under `TRACKER_CACHE/codex-worktrees/` and their
branches are retained for inspection and cleanup after work ends.

### How Codex outcomes reach the board

The existing launcher configuration enables summaries. The browser asks for
them with `X-Tracker-Runs: 1` on the normal snapshot reads, including the
rotating background read for inactive tabs. Only the authorized Serve path
returns them. An unchanged snapshot version still returns updated summaries.
The tracker selects the latest run for each open issue from its 32-record
journal. Summary metadata contains the issue URL, run ID, start and last
transition times, lifecycle, outcome, freshness, input support when known
and any confirmed PR path and head. Chat content, credentials, branch names
and checkout paths stay out of these summaries. The browser retains evidence
only in memory for up to two minutes. Failed refreshes, offline snapshots
and legacy records without transition times cannot confirm run outcomes.

During an in-progress first turn, the launcher checks App Server metadata
with `thread/read` and `includeTurns: false` on its existing reconciliation
cycle (normally five seconds). The v2 schema in Codex CLI 0.177.4 exposes
`waitingOnUserInput` in an active thread's `status.activeFlags`. Only this
flag requests a reply. Approval waits, silence and chat text do not. Resume
or completion clears the request. If metadata or flags are unavailable,
check Desktop directly. Use an App Server that reports the flag to enable
detection. The tracker does not answer questions or follow subsequent turns.

GitHub reconciliation uses the normal roughly minute-long refresh cycle
and the existing one-foreground, one-background request limits. There are
no extra GitHub probes per run. Allow **90 seconds after completion** for
closing links to appear. Only a successful read begun after that grace
period can confirm no matching PR. A later link clears that alert. A match
requires a PR linked to the issue, the run's unique branch, the configured
base at launch, and the same head and target repository. An unlinked PR
is invisible to this check. Closed matches count as having produced a PR.
Multiple open matches, incomplete link data or an inconsistent revision
leave the result unconfirmed. Checks follow the current PR head only when
the returned commit matches it. Green reviewable PRs still need human
review and merge regardless of which run produced them.

### Set the Codex model and reasoning effort

An authorized Tailscale operator can open **Settings → Codex launcher** to
set installation-wide defaults for future dashboard launches. The model list
comes from the same Codex App Server and account used for launches. If the
list is unavailable or a saved model is missing, retry loading the list.
The tracker keeps the saved model until you change or reset it.

Select **Inherit from Codex** for either setting to omit that override.
**Reset Codex defaults** clears both installation defaults. Select an effort
supported by the chosen model. Settings are saved on the tracker and leave the
service account's Codex configuration and existing runs intact.

To override either setting, open an issue and choose **Issue settings**.
Each field shows its inherited value. Choose **Inherit** for one field and
**Save overrides** to keep only the other, or use **Clear overrides** to
reset both. These settings follow the GitHub issue across roadmaps.

Review **Issue settings** before starting a run. Each issue override takes
priority over its installation default.

The tracker applies a configured model when creating the thread and starting
its first turn. It applies a configured reasoning effort when starting that
turn. Codex resolves omitted settings using its own configuration.

[MIT license](LICENSE)
