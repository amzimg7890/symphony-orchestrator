---
tracker:
  kind: github
  repo: $GITHUB_REPOSITORY
  gh_command: gh
  assignee: $GITHUB_ASSIGNEE
  required_labels:
    - hermes
  active_states:
    - Open
  terminal_states:
    - Closed
polling:
  interval_ms: 30000
workspace:
  root: ./symphony_workspaces
hooks:
  before_run: npm --prefix ../.. run workspace:ensure-github --
  timeout_ms: 600000
agent:
  runner: codex
  max_concurrent_agents: 1
  max_turns: 3
  max_retry_attempts: 3
  max_retry_backoff_ms: 60000
codex:
  command: codex app-server
  approval_policy: never
  turn_timeout_ms: 3600000
  read_timeout_ms: 60000
  stall_timeout_ms: 300000
logging:
  enabled: true
  root: ./log
  file: symphony-github.jsonl
observability:
  dashboard_enabled: true
  refresh_ms: 1000
  render_interval_ms: 16
demo:
  mock_tracker: false
---
# Hermes GitHub Task

You are working on {{ issue.identifier }}: {{ issue.title }}.

GitHub URL: {{ issue.url | default: "not available" }}
Task branch: {{ issue.branch_name }}
State: {{ issue.state }}
Labels: {% for label in issue.labels %}{{ label }}{% unless forloop.last %}, {% endunless %}{% endfor %}

Body:
{{ issue.description | default: "No issue body provided." }}

Use the local `gh` CLI with `--repo "$GITHUB_REPOSITORY"` for every GitHub operation.
Use exactly the task branch shown above. One task owns that one deterministic branch and one pull request.

On every run:

1. Read the issue, comments, repository guidance, current workspace, and `gh pr list --head "{{ issue.branch_name }}" --state all`.
2. Plan internally, implement the smallest complete change, and run the smallest relevant local checks.
3. Commit and push the task branch. Reuse its existing pull request; create one with `Closes #{{ issue.id }}` only when none exists.
4. Fix required check failures and review feedback in this same worker.
5. Enable squash auto-merge with `gh pr merge --auto --squash`. Never use an admin override.
6. Finish only after the pull request is merged and the linked issue is closed as completed. Leave one concise evidence comment with the PR and checks.

If one human decision, permission, or task split is required, write exactly one comment headed
`## Hermes Question`, remove the `hermes` label, and stop. Do not emit stage, status, next, or artifacts handoff fields.

{% if attempt %}
This is attempt {{ attempt }}. Continue the same branch and pull request from the existing workspace state.
{% else %}
This is the first Symphony run for this task.
{% endif %}
