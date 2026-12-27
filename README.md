# Roadmap Tracker

Roadmap Tracker turns GitHub sub-issues and native **Blocked by** links into an
interactive dependency board. Each registered parent issue has its own board.
Cards show prerequisites, related pull requests, checks, and approval holds.

## Run locally

Install Node.js 24 and GitHub CLI. Sign in with `gh auth login` as the account
that will run the server. Start it with one or more parent issue URLs.

```sh
TRACKER_ROADMAPS='https://github.com/OWNER/REPO/issues/123' node server.cjs
```

Open [localhost:4285](http://localhost:4285). The first URL is the default. The
navigation lets you switch between configured boards. Register up to 12
roadmaps by separating their URLs with whitespace in `TRACKER_ROADMAPS`.

Add work as native GitHub sub-issues of a roadmap parent. Use **Blocked by** to
define order. The optional `in-progress` and `human-review-required` labels
mark work in progress and outstanding human approval. The tracker reads GitHub
and leaves issue changes to GitHub.

Pages refresh roughly once a minute. The server coalesces duplicate refreshes
and allows two concurrent GitHub reads. Each read has a 40-second deadline and
a limit of 200 children, 2,000 dependency edges and 50 GitHub calls. It retains
the last complete snapshot when GitHub is unavailable.

## Run on a server

Run `node server.cjs` under a service account and expose its loopback listener
through a private proxy such as Tailscale Serve. Set `TRACKER_HOST` to the
proxy's exact Host value, including the port if applicable. Configure the
proxy's audience to match the audience for every registered roadmap. Anyone
with access to the tracker can see the issue metadata its server account
retrieves, including related issues from other repositories.

- `TRACKER_PORT` defaults to `4285`.
- `TRACKER_CACHE` defaults to `roadmap-cache/` in this checkout. Point it to a
  persistent, service-owned directory.
- `TRACKER_GH` overrides the path to `gh`.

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

## Contribute

Use Node 24 and Corepack. Run the tests before submitting changes.

```sh
corepack pnpm install --frozen-lockfile
corepack pnpm exec playwright install chromium
corepack pnpm test
```

The tests use fixtures for GitHub responses and Chromium for the interactive
board. The application has no npm runtime dependencies.

### Issue-to-PR workflow in Codex

Start a Codex session from the Roadmap Tracker checkout or task worktree.
Use a Codex client with subagents enabled, Git, and an authenticated GitHub
CLI. The task needs GitHub read access and an authorized identity for issue
labels, branch pushes, and draft PR updates. Use the project's configured
publisher for write commands when the default identity is read-only. Supply
credentials through the local environment or credential manager.

In the prompt, explicitly invoke `$orchestrate` and give the approved issue URL.

```text
$orchestrate Deliver the approved issue https://github.com/harvey-cash/roadmap-tracker/issues/123 through a verified PR for human merge.
```

Replace `123` with the actual issue number. Supply an existing task branch and
worktree if you have one. Pass the same prompt in single quotes to
`codex exec` to preserve `$orchestrate`. Use a session with permission to
delegate, write to the task worktree, and reach GitHub.

Codex discovers the [orchestrate skill](.agents/skills/orchestrate/SKILL.md)
and its three companion skills from `.agents/skills`. The workflow delegates
implementation and independent review, opens a draft PR, and verifies the
[Tests workflow](docs/verification.md#verify-the-pull-request-run). It marks the
PR ready once the gates pass and leaves merge to the human.

[MIT license](LICENSE)
