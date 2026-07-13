# Hermes Discord Setup

This is the local setup for one Discord task entry, one GitHub queue, and one Symphony worker.
The workflow contract lives in `docs/hermes-mvp.md`.

## Processes

```text
Discord text command
  -> Hermes Router
  -> GitHub issue: OPEN + hermes
  -> Symphony / WORKFLOW.github.md
  -> Codex worker
  -> pull request / required checks / auto-merge
  -> GitHub issue: CLOSED
```

Run one Router and one Symphony process. Do not create stage profiles, stage labels, or stage workers.

## Prerequisites

- Node.js dependencies installed with `npm install`.
- Codex CLI/app-server installed.
- Existing host `gh auth` login with access to the target repository.
- A private Discord channel and bot with permission to read history and send messages.
- The Discord Message Content intent enabled.

## Windows Runtime

On Windows, run the live Router and Worker inside the same WSL2 distro. Install the Linux builds
of Node.js/npm, Codex, and `gh` there, and complete both `codex` and `gh` login inside that distro.
Clone Symphony and keep its task workspaces on the WSL Linux filesystem (for example under `~/`),
not under `/mnt/c`.

The native Windows Worker is unsupported: a live run observed `CreateProcessAsUserW` error 1312
before the worker could execute any command. The explicit `.git` writable scope described below
allows Git operations only after a process starts; it does not repair that Windows launch failure.
Keeping both processes in one WSL distro also lets them share `~/.hermes/.env`. If the Router is
kept native on Windows, it needs a separate Windows-side Hermes env file; that split layout is not
recommended.

## Environment

Put the dedicated binding and Discord secret in `~/.hermes/.env`; do not commit it:

```dotenv
GITHUB_REPOSITORY=owner/repo
GITHUB_ASSIGNEE=<github_login>
DISCORD_BOT_TOKEN=...
DISCORD_ROUTER_CHANNELS=<channel_id>
DISCORD_ALLOWED_USERS=<requester_user_id>
DISCORD_OWNER_USERS=<owner_or_admin_id>
```

Router and the Hermes worker load the repository `.env` first, then let `~/.hermes/.env` override it.
When both run in the recommended WSL layout, they read the same WSL home file. This keeps an existing
non-Hermes repository configuration intact. Each configured channel binds to one repository; Task
text cannot override `GITHUB_REPOSITORY`.

## GitHub

Create the only Hermes execution label:

```bash
gh label create hermes \
  --repo "$GITHUB_REPOSITORY" \
  --color 0E8A16 \
  --description "Hermes executable task" \
  --force
```

The default branch must have required checks, no mandatory human approval, and auto-merge enabled.
Hermes never uses an admin merge override.

Check the local GitHub workflow:

```bash
gh auth status
npm run workflow:check-github -- --workflow ./WORKFLOW.github.md
```

## Run

Terminal 1:

```bash
npm run hermes:router -- \
  --workflow ./WORKFLOW.github.md \
  --channel "$DISCORD_ROUTER_CHANNELS"
```

Terminal 2:

```bash
npm run hermes:worker -- ./WORKFLOW.github.md --port 3001
```

`WORKFLOW.github.md` uses one worker per repository. Its omitted
`codex.turn_sandbox_policy` selects the safe per-workspace `workspaceWrite` default. The only
writable scopes are the current task checkout's source tree and that checkout's own `.git` metadata
path. The explicit `.git` scope enables deterministic branch and commit operations; no parent,
global, or other workspace root is writable.

## Smoke Test

The current polling Router reads channel messages, so use the text command:

```text
!hermes Add the exact text "Hermes MVP smoke" to README.

Acceptance:
- README contains the exact text.
- Open one pull request.
- Required checks pass.
- The pull request is squash-merged.
- The linked issue is closed.
```

Expected result:

1. Router replies with one GitHub issue URL.
2. The issue is `OPEN + hermes`.
3. Symphony creates one workspace and starts one Codex worker.
4. The worker reuses one deterministic branch and pull request across retries.
5. GitHub merges the pull request after required checks pass and closes the issue.
6. Router replies `Finished: Done` in the same Discord conversation.

To query or control a Task, reply to its original `!hermes` message or a Hermes notification:

```text
status
cancel task
```

When the Task is Paused, an authorized reply to the Paused notification is recorded as the answer
and restores the `hermes` label. Unreferenced controls are rejected instead of targeting the latest
Task in the channel.

## Troubleshooting

```bash
gh issue list --repo "$GITHUB_REPOSITORY" --state open --label hermes
gh pr list --repo "$GITHUB_REPOSITORY" --state all
npm run status:dashboard -- --url http://127.0.0.1:3001
```

If a task is Paused, its issue remains open without the `hermes` label and contains one
`## Hermes Question` comment.

## Not In This Setup

- Telegram or other chat platforms.
- Hermes stage profiles or multiple Symphony stage processes.
- Stage labels, handoff parsers, or a job database.
- GitHub webhooks.
- The removed fallback issue-creation helper.
