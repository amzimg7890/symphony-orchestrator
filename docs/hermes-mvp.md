# Hermes/Symphony MVP Workflow

> **Implementation status:** This document describes the currently implemented Codex-only baseline. The first agent-neutral transport slice—Repository Contract → immutable Work Package v1 → Codex Adapter—is implemented; the rest of the architecture accepted in `CONTEXT.md` and `docs/adr/` remains a target.

这份文档定义 Hermes + Symphony + GitHub 的最小任务闭环。目标是让用户提交一次任务，
系统持续执行到 `Done`，不建设阶段状态机。

## Goal

```text
user task
  -> Hermes Router
  -> GitHub issue: OPEN + hermes
  -> Symphony
  -> one Codex worker
  -> GitHub PR and native checks/review/merge
  -> GitHub issue: CLOSED
```

## Implemented Agent-Neutral Slice

The current orchestrator now loads the repository-owned `.hermes/repository.yaml`, normalizes and
digests it, and compiles a new immutable `hermes.work-package/v1` for every worker turn. The Codex
Adapter receives that package and projects the full task, target, contract, execution metadata, and
instructions into Codex input. Direct runner callers that only provide the legacy prompt continue to
work during migration. The first resolved contract is pinned across retries and stored in
controller-local state under `logging.root`, so a restarted orchestrator using the same workflow and
state root reuses it. Reconstructing the pin across controllers or failover still belongs to the
future durable Task Record.

This is deliberately one tracer bullet, not the whole target platform. It does **not** yet implement
Task Contract revisions, Capability Pack resolution or signatures, Capability Grants/Gateway,
Worker Reports, Runtime Profiles/conformance, a second Agent Runtime, or a rewritten lifecycle.

## Platform Scope

MVP 只支持 Discord Origin Conversation。Telegram、其他聊天平台和跨平台 bot abstraction
不在范围内；出现真实需求后再增加。

## Roles

- **Hermes Router**：接收用户任务、创建 GitHub issue，并在 Origin Conversation 与 issue 之间同步问题、回答和最终结果。
- **GitHub**：保存唯一业务真相，包括 issue、评论、PR、checks、review、merge 和关闭状态。
- **Symphony**：拉取可执行 issue，创建 workspace，启动并续跑 worker。
- **Codex worker**：在一次任务执行中完成分析、计划、实现、测试、review 修复、PR 和合并。

当前实际 runner 是 Codex；Hermes 不是另一个执行 runtime。

## Durable State

只保留三个业务状态：

| GitHub state | Meaning |
| --- | --- |
| `OPEN` + `hermes` | 可执行；Symphony 应持续推进 |
| `OPEN` without `hermes` | `Paused`；等待人的决定或权限 |
| `CLOSED` with reason `completed` | `Done` |
| `CLOSED` with reason `not planned` | `Canceled` |

Symphony 的 running、retrying、blocked 等状态只用于运行时观测，不是业务状态。

不创建 `hermes:spec`、`hermes:plan`、`hermes:dev`、`hermes:test`、
`hermes:review`、`hermes:owner`、`hermes:blocked` 或 `hermes:done`。

## Failure Policy

技术失败不成为业务状态，也不创建 `failed`、`retrying` 或 `blocked` label：

- 网络、GitHub API/CLI 和进程异常由 Symphony 使用现有退避机制自动重试。
- 实现、测试、checks 和 review 失败由同一 worker 在同一 Task 中继续修复。
- 重试预算耗尽时，worker 或 Symphony 写入失败证据、移除 `hermes` label，并进入
  `Paused`；Authorized Responder 决定恢复、改写 Task 或终止。

运行时 retry counter 和 backoff 不写入 GitHub；GitHub 只保存最终失败证据和是否可执行。

## Task Boundary

一个 Task 严格对应：

- 一个 GitHub issue。
- 一个确定性 workspace branch：`codex/GH-<issue>-task`（不随可编辑的 issue title 改变）。
- 一个 pull request。

MVP 不自动创建子 issue、多个 PR 或任务依赖图。若请求无法在一个可审查 PR 中完成，
worker 将任务设为 `Paused`，说明拆分原因，并请 Authorized Responder 提交多个独立 Task。

## Done Boundary

`Done` 只表示：

1. 关联 PR 已满足仓库 GitHub ruleset。
2. PR 已合并。
3. 关联 issue 已关闭。

代码完成、checks 通过、等待 review 或 PR ready 都不是 `Done`。

worker 使用 GitHub 原生 checks、review、merge queue 和自动合并能力，不复制这些状态为
Hermes label：

```bash
gh pr merge --auto --squash
```

MVP 目标仓库的 GitHub ruleset：

- 必须保留 required checks。
- 不要求人工 PR approval。
- 允许 Hermes bot 在 checks 通过后 auto-merge。

Hermes 不绕过 ruleset、不使用 admin override，也不把聊天回复伪装成 GitHub approval。

## Repository Preflight

Router/Symphony 启动自动执行前，通过 `gh` 验证：

- `gh auth status` 成功，且目标 repo 与默认 branch 可读。
- Hermes bot 对目标 repo 有创建 branch、push、创建 PR 和 auto-merge 所需权限。
- 默认 branch 配置了至少一个 required check。
- auto-merge 已启用，且 ruleset 不要求人工 PR approval。
- 唯一执行 label `hermes` 已存在。

任一检查失败都是配置错误：不创建 Task、不启动 worker，也不降级为无保护 merge 或
admin override。

## Worker Isolation

Codex turn 使用 `workspaceWrite`，不使用 `dangerFullAccess`：

- runner 只把当前 Task checkout 的源码树及其自己的 `.git` 元数据路径设为 writable roots。
- 显式允许当前 checkout 的 `.git`，以便确定性地创建 branch 和 commit；不允许 parent、
  global 或其他 Task workspace root。
- 允许 `gh`、Git 和构建依赖所需的网络访问。
- 禁止写宿主机其他目录。
- GitHub 凭据复用宿主机现有 `gh auth`，不复制进 workspace 或 issue/comment。

workflow 使用：

```yaml
codex:
  approval_policy: never
```

省略 `codex.turn_sandbox_policy` 会使用安全默认值：runner 为当前 Task 动态生成
`workspaceWrite` 策略，仅允许写当前 checkout 的源码树和它自己的 `.git` 元数据路径。
Task 文本不能扩大 sandbox、writable roots 或凭据范围。

Windows 主机上的 live Hermes Worker 必须在 WSL2 distro 内运行，并在该 distro 内安装
Linux 版 Node.js/npm、Codex 和 `gh`、完成登录。Symphony clone 和 Task workspaces 放在
WSL Linux 文件系统（例如 `~/`）中，不放在 `/mnt/c`。原生 Windows Worker 不受支持：
实测它在执行任何命令前就因 `CreateProcessAsUserW` error 1312 失败。
上面的 `.git` writable root 只解决进程启动后的 branch/commit 写入，不解决进程启动问题。
推荐 Router 也在同一 distro 内运行，以便两者共享 WSL 的 `~/.hermes/.env`；若 Router
保留为原生 Windows 进程，则必须另备 Windows 侧 env，这不是推荐部署方式。

MVP 不建设 per-repo token 或 credential manager。Repository Binding 由 Router、preflight
和每个显式 `gh --repo` 参数执行；接受宿主机 `gh auth` 凭据本身可能拥有更广 repo 权限
这一限制。

## Cancel Boundary

Authorized Responder 可以在 Origin Conversation 中精确回复 `cancel task` 或 `取消任务`
来取消 Task。Router 不用 LLM 推断取消意图；匹配后记录来源、移除执行 label，并使用
GitHub 原生 close reason：

```bash
gh issue edit <number> --remove-label hermes
gh issue close <number> --reason "not planned"
```

`Canceled` 不是 `Done`，也不需要 `hermes:canceled` label。

若 Task 已有未合并 PR，取消时：

1. 关闭 PR，但不合并。
2. 清理本地 workspace。
3. 保留远程 branch，避免不可逆地删除未合并代码。
4. Finished 通知附上 issue、PR 和保留 branch 的链接。

不使用会删除远程 branch 的取消命令。

## Single Worker Contract

`spec`、`plan`、`dev`、`test` 和 `review` 是同一 worker 内部的 execution steps，
不是持久状态、独立 workflow 或 worker handoff。

worker 每次运行：

1. 读取 issue、最新 comments、仓库规则和现有 workspace。
2. 在内部澄清需求并形成最小计划。
3. 实现改动并运行最小相关检查。
4. commit、push；按 head branch 查询 PR，存在则更新，不存在才创建带
   `Closes #<issue>` 的 PR。
5. 处理 checks 和 review feedback。
6. 请求 GitHub 自动合并。
7. 写一条最终 evidence comment，并验证 issue 已关闭。

任务仍为 `OPEN + hermes` 时，Symphony 可以续跑同一 workspace。worker 不输出可供 Router
解析的 `stage`、`status` 或 `next` handoff。

重试和进程重启必须复用同一 branch 和 PR，不得为同一 Task 创建带序号的替代 branch
或重复 PR。

## Entry

唯一的任务创建命令是 Discord 普通文本消息：

```text
!hermes <task, acceptance, constraints>
```

MVP 不注册 Discord slash command；`/hermes` 需要 Interaction handler，与本方案的消息轮询
架构不兼容。

Router 先按 platform user ID 验证 Authorized Requester。只有配置的 Hermes
user/owner/admin 可以创建 Task；未授权用户只收到拒绝提示，不创建 GitHub issue。

鉴权通过后，Router 创建一个 `OPEN + hermes` issue，写入原会话 marker，并回复 issue
URL。频道可见性不等于 Task 创建权限。

每个 Origin Conversation 通过配置绑定到一个允许的 GitHub repo。Router 在创建 Task 前
解析 Repository Binding；没有绑定或绑定不唯一时拒绝创建。Task 文本不能指定或覆盖
目标 repo，Router 和 worker 的 `gh` 调用始终显式传入绑定的 `--repo`。

多 repo 通过多个配置绑定支持，不通过 prompt 进行运行时 repo 选择。

Symphony 对 `hermes` candidate 还会校验 issue body 中存在 Discord marker，且 marker 的
`actor_id` 属于当前 Authorized Requester/Owner 配置；仅手工添加 label 的普通 issue 不会
执行。MVP 将拥有目标 repo issue/label 写权限的维护者视为可信运维人员，不额外为 marker
建设签名密钥体系；若 repo 写入者不再属于同一信任域，再增加 marker 签名。

## Router Control Protocol

Router 使用确定性规则，不调用 LLM 判断控制意图：

| Input | Action |
| --- | --- |
| `!hermes <task>` | 创建 Task |
| Origin Conversation 精确回复 `status` 或 `状态` | 用 `gh` 查询当前状态 |
| Origin Conversation 精确回复 `cancel task` 或 `取消任务` | 取消 Task |
| Task Paused 时 Authorized Responder 的下一条普通回复 | 写入 answer 并恢复 Task |
| 其他消息 | 忽略 |

鉴权、Repository Binding 和精确命令匹配必须在任何 GitHub 写操作之前完成。

除新建 Task 外，`status`、取消和回答都必须使用 Discord 的 Reply，目标为该 Task 的原始
`!hermes` 消息或包含其 issue URL 的 Hermes 通知。Router 不把未引用的消息绑定到“最新
Task”，从而避免同一频道存在多个 Task 时误操作。

不提供 `intake`、`spec`、`plan`、`dev`、`test`、`review`、`approve` 或 `resume`
子命令。用户在 Origin Conversation 中用普通回复询问状态或回答暂停问题；Authorized
Responder 的回答自动恢复任务。

## GitHub Marker

Discord 创建的 issue 在 body 里保存反向引用；MVP 不建 job database：

```md
<!-- hermes:{"source":"discord","channel_id":"C123","thread_id":"T456","message_id":"M789","actor_id":"U123"} -->
```

`source + message_id` 是任务创建的幂等键。Router 调用 `gh issue create` 前先搜索 open
和 closed issues：

- 已存在相同 marker：复用原 issue，并向 Origin Conversation 返回原 URL。
- 不存在：创建新 issue。

Router 的本地 message cursor 只负责减少 GitHub 查询，不承担去重正确性，也不代表任务
业务状态。

## Pause

只有缺少人的决定或权限、Task 必须拆分，或重试预算耗尽时才暂停：

```md
## Hermes Question

<one concrete question or exhausted-retry evidence>
```

worker 用 `gh issue comment` 写入上述 comment，然后移除 `hermes` label。
Router 只识别 `## Hermes Question` 标题，不解析 `stage`、`status`、`next` 或
`artifacts`。同一个 Task 同时最多存在一个未回答的 Hermes Question。

Router 发现问题 comment 后：

1. 通过 issue body marker 找到 Origin Conversation。
2. 把问题同步到该会话；用户不需要切换到 GitHub。
3. 只接受 Authorized Responder 的下一条回复。
4. 把回复写入同一 GitHub issue。
5. 重新添加唯一执行 label：

```bash
gh issue comment <number> --body "<authorized answer and source link>"
gh issue edit <number> --add-label hermes
```

GitHub comment 保存 durable question 和 answer；Router 不为暂停建立额外数据库或状态机。

Authorized Responder 仅包括：

- issue marker 中记录的任务发起人 platform user ID。
- 配置的 Hermes owner/admin platform user ID。

其他频道成员的回复不写入 GitHub，也不恢复任务。GitHub ruleset 独立控制 checks、review
和 merge 权限；Hermes 不通过聊天身份绕过仓库权限。

## Origin Conversation Updates

Router 只主动发送三类 Task update：

- **Created**：Task 已创建，附 GitHub issue 链接。
- **Paused**：附一个具体问题，或重试预算耗尽的失败证据。
- **Finished**：结果为 `Done` 时附 PR、checks 和 merge 结果；结果为 `Canceled` 时附取消人和 issue 链接。

中间 execution steps、自动重试、测试失败和 review 修复不主动刷屏。用户可在 Origin
Conversation 中随时询问状态；Router 此时通过 `gh` 读取 issue、PR 和 checks 的当前状态，
不读取独立 Hermes 状态。

`status` / `状态` 返回实时事实快照：

- **Task**：`Open`、`Paused`、`Done` 或 `Canceled`。
- **Worker active**：`yes` 或 `no`，来自 Symphony 当前运行时。
- **PR**：`none`、`open` 或 `merged`。
- **Required checks**：`pending`、`passed` 或 `failed`。
- **Hermes Question**：仅在存在未回答问题时显示。

status response 不生成或推断 `spec`、`plan`、`dev`、`test`、`review` 等阶段名。

## Router Polling

MVP Router 是一个轮询进程，同时：

1. 读取 Origin Conversation 的新任务、回答、取消和状态询问。
2. 通过 `gh` 读取 Repository Binding 中 issue、comments、PR、checks 和 close reason。
3. 发送 Created、Paused 或 Finished update。

轮询间隔是配置项，默认接受数秒级同步延迟。GitHub 保存业务真相；Router 本地 cursor
只避免重复读取和重复通知。

通知采用 at-least-once 语义：Discord 发送成功后，Router 才把 Paused/Finished receipt
写入本地 cursor。正常运行时 receipt 抑制重复通知；发送失败会重试；本地 state 丢失后
允许重复通知，但不得丢失通知或重复 GitHub 写操作。Created 的正确性由 issue marker
保证，answer 的正确性由 Discord message ID marker 保证。

MVP 每次轮询最多读取最近 1000 个 GitHub issues/PRs。Discord API 每页最多 100 条，
Router 会向旧消息分页直到上一 cursor，避免突发消息造成缺口。GitHub 超过 1000 个
Task 后再引入分页 cursor，不提前建设数据库或 webhook。

MVP 不建设 GitHub webhook endpoint、签名校验服务、事件总线或任务数据库，也不依赖
Symphony runtime event 才能判断 Task 状态。

## Workflow

MVP 只运行一份 GitHub workflow。它等价于现有 `WORKFLOW.github.md`，但 required label
统一为 `hermes`，prompt 使用本页的 Single Worker Contract。

每个 repo 同时最多执行一个 Task。`Paused` Task 已移除 `hermes` label，不进入候选队列，
因此不占执行槽。只有实际队列延迟证明单并发不足时，才提高并发。

候选 Task 严格按 GitHub issue `createdAt` 从旧到新执行。MVP 不增加 priority label、
插队命令或额外调度规则。

```yaml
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
agent:
  runner: codex
  max_concurrent_agents: 1
codex:
  approval_policy: never
```

这里有意省略 `codex.turn_sandbox_policy`，使用仅允许写当前 Task checkout 源码树及其
自己的 `.git` 元数据路径的 `workspaceWrite` 默认策略；不要写成无效的字符串标量
`workspace-write`。

不运行阶段专属 Symphony 进程，不实现 handoff parser 或 label transition engine。

## Smoke Test

任务：

```text
Add the exact text "Hermes MVP smoke" to README, open a PR, and finish the task.
```

通过条件：

- Router 创建一个 `OPEN + hermes` issue。
- 单个 worker 完成改动、检查和 PR。
- PR 满足 GitHub ruleset 后合并。
- `Closes #<issue>` 关闭 issue。
- 原会话收到最终结果。

## Add Later

只在实际需要出现后再增加：

- 跨 repo 审计或指标所需的 job database。
- 更细的 repo、channel、user 权限。
- GitHub label 无法表达的人工队列视图。
