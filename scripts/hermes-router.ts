import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolveWorkflowConfig } from '../src/server/symphony/config'
import { loadDotEnvFile } from '../src/server/symphony/dotenv'
import {
  hermesGithubWorkflowErrors,
  inspectGithubRepositoryPreflight,
} from '../src/server/symphony/githubPreflight'
import { githubCommandParts } from '../src/server/symphony/githubTracker'
import type { EffectiveConfig } from '../src/server/symphony/types'
import { loadWorkflow } from '../src/server/symphony/workflow'

type Args = {
  workflow: string
  dotenv: string
  hermesDotenv: string
  channels: Array<string>
  statePath: string
  intervalMs: number
  once: boolean
  processExisting: boolean
  dryRun: boolean
}

type DiscordMessage = {
  id: string
  channel_id: string
  guild_id?: string
  content: string
  author?: { id?: string; bot?: boolean; username?: string }
  message_reference?: { message_id?: string; channel_id?: string }
}

type HermesMarker = {
  source: 'discord'
  channel_id: string
  thread_id: string
  message_id: string
  actor_id: string
}

type GithubComment = {
  id?: string
  body?: string
  url?: string
  createdAt?: string
}

type GithubIssue = {
  number: number
  title: string
  body: string
  state: string
  stateReason?: string | null
  url: string
  labels?: Array<{ name?: string | null } | string>
  comments?: Array<GithubComment>
  closedByPullRequestsReferences?: Array<{ number?: number; url?: string }>
}

type GithubPullRequest = {
  number: number
  url: string
  state: string
  headRefName: string
  statusCheckRollup?: Array<{ status?: string | null; conclusion?: string | null }> | null
}

type RouterState = {
  channels: Record<string, { initialized: boolean; last_seen_id: string | null; handled_ids: Array<string> }>
  notifications: Record<string, { question_comment_id?: string; finished_key?: string }>
}

const execFileAsync = promisify(execFile)
const root = process.cwd()

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main(process.argv.slice(2))
}

async function main(rawArgs: Array<string>): Promise<void> {
  const args = parseArgs(rawArgs)
  await loadDotEnvFile(args.dotenv)
  await loadDotEnvFile(args.hermesDotenv, { override: true })

  const token = process.env.DISCORD_BOT_TOKEN?.trim()
  if (!token) {
    throw new Error('DISCORD_BOT_TOKEN is required')
  }

  const channels = args.channels.length > 0 ? args.channels : channelsFromEnv()
  if (channels.length === 0) {
    throw new Error('No Discord task channel configured. Pass --channel or set DISCORD_ROUTER_CHANNELS.')
  }

  const workflowPath = path.resolve(root, args.workflow)
  const workflow = await loadWorkflow(workflowPath)
  const resolved = resolveWorkflowConfig(workflow, process.env)
  if (!resolved.ok) {
    throw new Error(resolved.errors.map((error) => error.message).join('; '))
  }
  const config = resolved.config
  const workflowErrors = hermesGithubWorkflowErrors(config)
  if (workflowErrors.length > 0) {
    throw new Error(`Hermes workflow preflight failed: ${workflowErrors.map((error) => error.message).join('; ')}`)
  }
  const repository = config.tracker.repository ?? await inferRepository(config)
  const githubPreflight = await inspectGithubRepositoryPreflight({
    repository,
    ghCommand: config.tracker.gh_command,
    cwd: config.workflow_directory,
  })
  if (githubPreflight.errors.length > 0) {
    throw new Error(
      `GitHub repository preflight failed: ${githubPreflight.errors.map((error) => error.code).join(', ')}`,
    )
  }
  const authorizedUsers = new Set(splitList(process.env.DISCORD_ALLOWED_USERS ?? ''))
  if (authorizedUsers.size === 0) {
    throw new Error('DISCORD_ALLOWED_USERS is required')
  }
  const ownerUsers = new Set(splitList(process.env.DISCORD_OWNER_USERS ?? ''))
  const statusUrl = process.env.SYMPHONY_STATUS_URL?.trim() || 'http://127.0.0.1:3001'

  const state = await readState(args.statePath)
  const tick = async () => {
    const issues = await fetchHermesIssues(config, repository)
    const pullRequests = await fetchTaskPullRequests(config, repository)
    if (!args.dryRun) {
      await processGithubUpdates({
        token,
        channels: new Set(channels),
        issues,
        pullRequests,
        state,
        statePath: args.statePath,
        config,
        repository,
      })
    }
    for (const channelId of channels) {
      const previousChannelState = state.channels[channelId]
        ? structuredClone(state.channels[channelId])
        : undefined
      try {
        await processChannel({
          token,
          channelId,
          state,
          statePath: args.statePath,
          config,
          repository,
          authorizedUsers,
          ownerUsers,
          issues,
          pullRequests,
          statusUrl,
          processExisting: args.processExisting,
          dryRun: args.dryRun,
        })
      } catch (error) {
        if (previousChannelState) {
          state.channels[channelId] = previousChannelState
        } else {
          delete state.channels[channelId]
        }
        console.error(`Hermes router channel ${channelId} failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  if (args.once) {
    await tick()
    return
  }

  console.log(`Hermes router polling ${channels.join(', ')} every ${args.intervalMs}ms`)
  for (;;) {
    try {
      await tick()
    } catch (error) {
      console.error(`Hermes router tick failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    await delay(args.intervalMs)
  }
}

async function processChannel(input: {
  token: string
  channelId: string
  state: RouterState
  statePath: string
  config: EffectiveConfig
  repository: string
  authorizedUsers: Set<string>
  ownerUsers: Set<string>
  issues: Array<GithubIssue>
  pullRequests: Array<GithubPullRequest>
  statusUrl: string
  processExisting: boolean
  dryRun: boolean
}): Promise<void> {
  const existingChannelState = input.state.channels[input.channelId]
  const channelState = existingChannelState
    ? { ...existingChannelState, initialized: existingChannelState.initialized ?? true }
    : { initialized: false, last_seen_id: null, handled_ids: [] }
  input.state.channels[input.channelId] = channelState

  const messages = await fetchMessages(input.token, input.channelId, channelState.last_seen_id)
  if (!channelState.initialized && !input.processExisting) {
    const latest = latestMessageId(messages)
    channelState.initialized = true
    if (latest) {
      channelState.last_seen_id = latest
    }
    await writeState(input.statePath, input.state)
    return
  }

  for (const message of messages.sort((a, b) => compareSnowflake(a.id, b.id))) {
    channelState.last_seen_id = maxSnowflake(channelState.last_seen_id, message.id)
    if (message.author?.bot || channelState.handled_ids.includes(message.id)) {
      continue
    }

    const control = parseControlMessage(message.content)
    if (control?.kind === 'task') {
      channelState.handled_ids = rememberHandled(channelState.handled_ids, message.id)
      if (!message.author?.id || !isAuthorizedRequester(message.author.id, input.authorizedUsers, input.ownerUsers)) {
        if (!input.dryRun) {
          await sendDiscordMessage(input.token, message.channel_id, '你没有创建 Hermes Task 的权限。', message)
        }
        continue
      }

      const issueBody = buildIssueBody(control.request, message)
      if (input.dryRun) {
        console.log(JSON.stringify({ dry_run: true, channel_id: message.channel_id, message_id: message.id, issue_body: issueBody }, null, 2))
        continue
      }

      const issueUrl = await findOrCreateIssue(
        input.config,
        input.repository,
        input.issues,
        message,
        titleFromRequest(control.request),
        issueBody,
      )
      await sendDiscordMessage(
        input.token,
        message.channel_id,
        `已创建 GitHub issue：${issueUrl}\n已进入执行队列。`,
        message,
      )
      console.log(`accepted ${issueUrl} from discord message ${message.id}`)
      continue
    }

    if (!message.message_reference?.message_id) {
      if (control?.kind === 'status' || control?.kind === 'cancel') {
        channelState.handled_ids = rememberHandled(channelState.handled_ids, message.id)
        if (!input.dryRun) {
          await sendDiscordMessage(input.token, message.channel_id, '请回复该 Task 的原始 `!hermes` 消息或 Hermes 通知。', message)
        }
      }
      continue
    }

    const issue = await resolveReferencedIssue({
      token: input.token,
      repository: input.repository,
      issues: input.issues,
      message,
    })
    if (!issue) {
      if (control?.kind === 'status' || control?.kind === 'cancel') {
        channelState.handled_ids = rememberHandled(channelState.handled_ids, message.id)
        if (!input.dryRun) {
          await sendDiscordMessage(input.token, message.channel_id, '这条回复没有对应到 Hermes Task。', message)
        }
      }
      continue
    }

    channelState.handled_ids = rememberHandled(channelState.handled_ids, message.id)
    if (!message.author?.id || !isAuthorizedResponder(issue, message.author.id, input.ownerUsers)) {
      if (!input.dryRun) {
        await sendDiscordMessage(input.token, message.channel_id, '你没有操作该 Hermes Task 的权限。', message)
      }
      continue
    }

    if (input.dryRun) {
      console.log(JSON.stringify({ dry_run: true, control: control?.kind ?? 'answer', issue: issue.number, message_id: message.id }, null, 2))
      continue
    }

    const pullRequest = findPullRequest(issue, input.pullRequests)
    if (control?.kind === 'status') {
      const workerActive = await isWorkerActive(input.statusUrl, issue.number)
      await sendDiscordMessage(
        input.token,
        message.channel_id,
        formatTaskStatus(issue, pullRequest, workerActive),
        message,
      )
      continue
    }

    if (control?.kind === 'cancel') {
      if (issue.state.toUpperCase() !== 'OPEN') {
        await sendDiscordMessage(
          input.token,
          message.channel_id,
          `Task 已结束：${classifyTask(issue)}\n${issue.url}`,
          message,
        )
        continue
      }
      await cancelTask(input.config, input.repository, issue, pullRequest, message)
      await sendDiscordMessage(
        input.token,
        message.channel_id,
        `Finished：Canceled\nCanceled by：${message.author?.id}\n${issue.url}${pullRequest ? `\nPR：${pullRequest.url}\nRemote branch：${pullRequest.headRefName}（保留）` : ''}`,
        message,
      )
      const notification = notificationState(input.state, issue.number)
      notification.finished_key = 'CANCELED'
      continue
    }

    const question = latestHermesQuestion(issue)
    if (!question) {
      continue
    }

    await resumeTask(input.config, input.repository, issue, message)
    issue.labels = [...(issue.labels ?? []), { name: 'hermes' }]
    await sendDiscordMessage(input.token, message.channel_id, `已记录回答并恢复执行：${issue.url}`, message)
  }

  await writeState(input.statePath, input.state)
}

export function parseTaskCommand(content: string): { request: string } | null {
  const match = content.match(/^\s*!hermes\s+([\s\S]*)$/i)
  const request = match?.[1]?.trim()
  return request ? { request } : null
}

export type HermesControl =
  | { kind: 'task'; request: string }
  | { kind: 'status' }
  | { kind: 'cancel' }

export function parseControlMessage(content: string): HermesControl | null {
  const trimmed = content.trim()
  if (trimmed === 'status' || trimmed === '状态') {
    return { kind: 'status' }
  }
  if (trimmed === 'cancel task' || trimmed === '取消任务') {
    return { kind: 'cancel' }
  }
  const task = parseTaskCommand(content)
  return task ? { kind: 'task', request: task.request } : null
}

export function parseHermesMarker(body: string | null | undefined): HermesMarker | null {
  const raw = body?.match(/<!--\s*hermes:(\{[\s\S]*?\})\s*-->/)?.[1]
  if (!raw) {
    return null
  }
  try {
    const marker = JSON.parse(raw) as Partial<HermesMarker>
    if (
      marker.source !== 'discord'
      || !isNonEmptyString(marker.channel_id)
      || !isNonEmptyString(marker.thread_id)
      || !isNonEmptyString(marker.message_id)
      || !isNonEmptyString(marker.actor_id)
    ) {
      return null
    }
    return marker as HermesMarker
  } catch {
    return null
  }
}

export function findIssueByMarker(
  issues: Array<GithubIssue>,
  source: HermesMarker['source'],
  messageId: string,
): GithubIssue | null {
  return issues.find((issue) => {
    const marker = parseHermesMarker(issue.body)
    return marker?.source === source && marker.message_id === messageId
  }) ?? null
}

export function hasLabel(issue: GithubIssue, labelName: string): boolean {
  const expected = labelName.toLowerCase()
  return (issue.labels ?? []).some((label) => {
    const name = typeof label === 'string' ? label : label.name
    return name?.toLowerCase() === expected
  })
}

export function latestHermesQuestion(issue: GithubIssue): GithubComment | null {
  if (issue.state.toUpperCase() !== 'OPEN' || hasLabel(issue, 'hermes')) {
    return null
  }
  return [...(issue.comments ?? [])]
    .reverse()
    .find((comment) => /^## Hermes Question\s*$/m.test(comment.body ?? '')) ?? null
}

export type HermesTaskState = 'Open' | 'Paused' | 'Done' | 'Canceled'

export function classifyTask(issue: GithubIssue): HermesTaskState {
  if (issue.state.toUpperCase() === 'OPEN') {
    return hasLabel(issue, 'hermes') ? 'Open' : 'Paused'
  }
  return normalizeStateReason(issue.stateReason) === 'NOT_PLANNED' ? 'Canceled' : 'Done'
}

export function isDoneBoundarySatisfied(
  issue: GithubIssue,
  pullRequest: GithubPullRequest | null,
): boolean {
  return classifyTask(issue) === 'Done' && pullRequest?.state.toUpperCase() === 'MERGED'
}

export type CheckState = 'pending' | 'passed' | 'failed'

export function classifyChecks(pullRequest: GithubPullRequest | null): CheckState {
  const checks = pullRequest?.statusCheckRollup ?? []
  if (!pullRequest || checks.length === 0) {
    return 'pending'
  }
  if (checks.some((check) => isFailedConclusion(check.conclusion))) {
    return 'failed'
  }
  if (checks.some((check) => check.status?.toUpperCase() !== 'COMPLETED' || !check.conclusion)) {
    return 'pending'
  }
  return 'passed'
}

export function formatTaskStatus(
  issue: GithubIssue,
  pullRequest: GithubPullRequest | null,
  workerActive: boolean,
): string {
  const question = latestHermesQuestion(issue)
  const lines = [
    `Task：${classifyTask(issue)}`,
    `Worker active：${workerActive ? 'yes' : 'no'}`,
    `PR：${formatPullRequestState(pullRequest)}`,
    `Required checks：${classifyChecks(pullRequest)}`,
    `Issue：${issue.url}`,
  ]
  if (pullRequest) {
    lines.push(`PR URL：${pullRequest.url}`)
  }
  if (question?.body) {
    lines.push(`Question：${questionText(question.body)}`)
  }
  return lines.join('\n')
}

export function titleFromRequest(request: string): string {
  const line = request.split(/\r?\n/).map((item) => item.trim()).find(Boolean) ?? 'Hermes task'
  return line.replace(/^#+\s*/, '').replaceAll('`', '').slice(0, 80)
}

export function buildIssueBody(request: string, message: DiscordMessage): string {
  const actorId = message.author?.id?.trim()
  if (!actorId) {
    throw new Error('Discord message author id is required')
  }
  const url = message.guild_id
    ? `https://discord.com/channels/${message.guild_id}/${message.channel_id}/${message.id}`
    : `discord:${message.channel_id}/${message.id}`
  const body = [
    '## Raw Request',
    '',
    request.trim(),
    '',
    '## Source',
    '',
    `- Discord message: ${url}`,
    '',
    '## Completion',
    '',
    'Use one branch and one pull request. Done means the pull request is merged and this issue is closed.',
  ].join('\n')
  const marker = {
    source: 'discord',
    channel_id: message.channel_id,
    thread_id: message.channel_id,
    message_id: message.id,
    actor_id: actorId,
  }
  return `<!-- hermes:${JSON.stringify(marker)} -->\n\n${body.trim()}\n`
}

async function createIssue(
  config: EffectiveConfig,
  repository: string,
  title: string,
  body: string,
): Promise<string> {
  const result = await runGh(config, [
    'issue',
    'create',
    '--repo',
    repository,
    '--title',
    title,
    '--body',
    body,
    ...config.tracker.required_labels.flatMap((label) => ['--label', label]),
    ...(config.tracker.assignee
      ? ['--assignee', config.tracker.assignee.toLowerCase() === 'me' ? '@me' : config.tracker.assignee]
      : []),
  ])
  return result.stdout.trim()
}

async function findOrCreateIssue(
  config: EffectiveConfig,
  repository: string,
  issues: Array<GithubIssue>,
  message: DiscordMessage,
  title: string,
  body: string,
): Promise<string> {
  const existing = findIssueByMarker(issues, 'discord', message.id)
  return existing?.url ?? await createIssue(config, repository, title, body)
}

async function fetchHermesIssues(
  config: EffectiveConfig,
  repository: string,
): Promise<Array<GithubIssue>> {
  const result = await runGh(config, [
    'issue',
    'list',
    '--repo',
    repository,
    '--state',
    'all',
    '--limit',
    '1000',
    '--json',
    'number,title,body,state,stateReason,url,labels,comments,closedByPullRequestsReferences',
  ])
  const issues = JSON.parse(result.stdout) as Array<GithubIssue>
  return issues.filter((issue) => parseHermesMarker(issue.body) !== null)
}

async function fetchTaskPullRequests(
  config: EffectiveConfig,
  repository: string,
): Promise<Array<GithubPullRequest>> {
  const result = await runGh(config, [
    'pr',
    'list',
    '--repo',
    repository,
    '--state',
    'all',
    '--limit',
    '1000',
    '--json',
    'number,url,state,headRefName,statusCheckRollup',
  ])
  const pullRequests = JSON.parse(result.stdout) as Array<GithubPullRequest>
  return pullRequests.filter((pullRequest) => /^codex\/GH-\d+-/.test(pullRequest.headRefName))
}

async function resolveReferencedIssue(input: {
  token: string
  repository: string
  issues: Array<GithubIssue>
  message: DiscordMessage
}): Promise<GithubIssue | null> {
  const referencedId = input.message.message_reference?.message_id
  if (!referencedId) {
    return null
  }

  const byOriginalMessage = findIssueByMarker(input.issues, 'discord', referencedId)
  if (byOriginalMessage) {
    const marker = parseHermesMarker(byOriginalMessage.body)
    return marker?.channel_id === input.message.channel_id ? byOriginalMessage : null
  }

  const referenced = await fetchDiscordMessage(input.token, input.message.channel_id, referencedId)
  if (!referenced) {
    return null
  }
  const issueNumber = issueNumberFromNotification(referenced.content, input.repository)
  if (!issueNumber) {
    return null
  }
  const issue = input.issues.find((candidate) => candidate.number === issueNumber) ?? null
  const marker = issue ? parseHermesMarker(issue.body) : null
  return marker?.channel_id === input.message.channel_id ? issue : null
}

async function cancelTask(
  config: EffectiveConfig,
  repository: string,
  issue: GithubIssue,
  pullRequest: GithubPullRequest | null,
  message: DiscordMessage,
): Promise<void> {
  if (issue.state.toUpperCase() !== 'OPEN') {
    return
  }
  if (pullRequest?.state.toUpperCase() === 'OPEN') {
    await runGh(config, ['pr', 'close', '--repo', repository, String(pullRequest.number)])
  }
  if (hasLabel(issue, 'hermes')) {
    await runGh(config, ['issue', 'edit', '--repo', repository, String(issue.number), '--remove-label', 'hermes'])
  }
  await runGh(config, [
    'issue',
    'close',
    '--repo',
    repository,
    String(issue.number),
    '--reason',
    'not planned',
    '--comment',
    `Canceled by authorized Discord message ${discordMessageUrl(message)}. Remote branch preserved.`,
  ])
}

async function resumeTask(
  config: EffectiveConfig,
  repository: string,
  issue: GithubIssue,
  message: DiscordMessage,
): Promise<void> {
  const answerMarker = `<!-- hermes-answer:discord:${message.id} -->`
  const alreadyRecorded = (issue.comments ?? []).some((comment) => comment.body?.includes(answerMarker))
  if (!alreadyRecorded) {
    await runGh(config, [
      'issue',
      'comment',
      '--repo',
      repository,
      String(issue.number),
      '--body',
      `${answerMarker}\n\n## Hermes Answer\n\n${message.content.trim()}\n\nSource: ${discordMessageUrl(message)}`,
    ])
  }
  if (!hasLabel(issue, 'hermes')) {
    await runGh(config, ['issue', 'edit', '--repo', repository, String(issue.number), '--add-label', 'hermes'])
  }
}

async function processGithubUpdates(input: {
  token: string
  channels: Set<string>
  issues: Array<GithubIssue>
  pullRequests: Array<GithubPullRequest>
  state: RouterState
  statePath: string
  config: EffectiveConfig
  repository: string
}): Promise<void> {
  for (const issue of input.issues) {
    try {
    const marker = parseHermesMarker(issue.body)
    if (!marker || !input.channels.has(marker.channel_id)) {
      continue
    }
    const notification = notificationState(input.state, issue.number)
    const replyTo: DiscordMessage = {
      id: marker.message_id,
      channel_id: marker.channel_id,
      content: '',
      author: { id: marker.actor_id },
    }

    const question = latestHermesQuestion(issue)
    if (question) {
      const questionKey = question.id ?? question.url ?? question.createdAt ?? question.body ?? 'question'
      if (notification.question_comment_id !== questionKey) {
        await sendDiscordMessage(
          input.token,
          marker.channel_id,
          `Paused：需要你的回答\n${questionText(question.body ?? '')}\n${issue.url}`,
          replyTo,
        )
        notification.question_comment_id = questionKey
        await writeState(input.statePath, input.state)
      }
    }

    if (issue.state.toUpperCase() === 'CLOSED') {
      const taskState = classifyTask(issue)
      const pullRequest = findPullRequest(issue, input.pullRequests)
      if (taskState === 'Done' && !isDoneBoundarySatisfied(issue, pullRequest)) {
        await reopenIncompleteTask(input.config, input.repository, issue)
        issue.state = 'OPEN'
        issue.stateReason = null
        issue.labels = [...(issue.labels ?? []), { name: 'hermes' }]
        console.warn(`reopened ${issue.url}: Done requires a merged task pull request`)
        continue
      }
      const finishedKey = taskState.toUpperCase()
      if (notification.finished_key !== finishedKey) {
        await sendDiscordMessage(
          input.token,
          marker.channel_id,
          taskState === 'Done'
            ? `Finished：Done${pullRequest ? `\nPR：${pullRequest.url}\nMerge：${formatPullRequestState(pullRequest)}\nRequired checks：${classifyChecks(pullRequest)}` : ''}\n${issue.url}`
            : `Finished：Canceled${pullRequest ? `\nPR：${pullRequest.url}\nRemote branch：${pullRequest.headRefName}（保留）` : ''}\n${issue.url}`,
          replyTo,
        )
        notification.finished_key = finishedKey
        await writeState(input.statePath, input.state)
      }
    }
    } catch (error) {
      console.error(`Hermes GitHub update failed for issue ${issue.number}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

async function reopenIncompleteTask(
  config: EffectiveConfig,
  repository: string,
  issue: GithubIssue,
): Promise<void> {
  if (!hasLabel(issue, 'hermes')) {
    await runGh(config, ['issue', 'edit', '--repo', repository, String(issue.number), '--add-label', 'hermes'])
  }
  await runGh(config, [
    'issue',
    'reopen',
    String(issue.number),
    '--repo',
    repository,
    '--comment',
    'Hermes reopened this task because Done requires its task pull request to be merged.',
  ])
}

function findPullRequest(issue: GithubIssue, pullRequests: Array<GithubPullRequest>): GithubPullRequest | null {
  const closedNumbers = new Set(
    (issue.closedByPullRequestsReferences ?? [])
      .map((pullRequest) => pullRequest.number)
      .filter((number): number is number => typeof number === 'number'),
  )
  return pullRequests.find((pullRequest) => closedNumbers.has(pullRequest.number))
    ?? pullRequests.find((pullRequest) => pullRequest.headRefName.startsWith(`codex/GH-${issue.number}-`))
    ?? null
}

async function isWorkerActive(statusUrl: string, issueNumber: number): Promise<boolean> {
  try {
    const response = await fetch(`${statusUrl.replace(/\/$/, '')}/api/v1/GH-${issueNumber}`)
    if (!response.ok) {
      return false
    }
    const payload = await response.json() as { status?: string }
    return payload.status === 'running' || payload.status === 'retrying'
  } catch {
    return false
  }
}

async function fetchMessages(
  token: string,
  channelId: string,
  after: string | null,
): Promise<Array<DiscordMessage>> {
  const newest = await fetchMessagePage(token, channelId, after ? { after } : {})
  if (!after || newest.length < 100) {
    return newest
  }

  const messages = [...newest]
  let before = oldestMessageId(newest)
  while (before) {
    const page = await fetchMessagePage(token, channelId, { before })
    const unseen = page.filter((message) => BigInt(message.id) > BigInt(after))
    messages.push(...unseen)
    if (page.length < 100 || unseen.length < page.length) {
      break
    }
    before = oldestMessageId(page)
  }
  return dedupeDiscordMessages(messages)
}

async function fetchMessagePage(
  token: string,
  channelId: string,
  cursor: { after?: string; before?: string },
): Promise<Array<DiscordMessage>> {
  const url = new URL(`https://discord.com/api/v10/channels/${channelId}/messages`)
  url.searchParams.set('limit', '100')
  if (cursor.after) {
    url.searchParams.set('after', cursor.after)
  }
  if (cursor.before) {
    url.searchParams.set('before', cursor.before)
  }
  return await discordJson<Array<DiscordMessage>>(token, url, undefined)
}

async function fetchDiscordMessage(
  token: string,
  channelId: string,
  messageId: string,
): Promise<DiscordMessage | null> {
  try {
    return await discordJson<DiscordMessage>(
      token,
      new URL(`https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`),
      undefined,
    )
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Discord API 404:')) {
      return null
    }
    throw error
  }
}

async function sendDiscordMessage(
  token: string,
  channelId: string,
  content: string,
  replyTo: DiscordMessage,
): Promise<DiscordMessage> {
  return await discordJson<DiscordMessage>(token, new URL(`https://discord.com/api/v10/channels/${channelId}/messages`), {
    content,
    message_reference: {
      message_id: replyTo.id,
      channel_id: replyTo.channel_id,
      fail_if_not_exists: false,
      ...(replyTo.guild_id ? { guild_id: replyTo.guild_id } : {}),
    },
    allowed_mentions: { parse: [] },
  })
}

async function discordJson<T>(token: string, url: URL, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bot ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`Discord API ${response.status}: ${text.slice(0, 500)}`)
  }
  return text ? JSON.parse(text) as T : undefined as T
}

async function inferRepository(config: EffectiveConfig): Promise<string> {
  const result = await runGh(config, ['repo', 'view', '--json', 'nameWithOwner'])
  const parsed = JSON.parse(result.stdout) as { nameWithOwner?: string }
  if (typeof parsed.nameWithOwner === 'string' && parsed.nameWithOwner.trim()) {
    return parsed.nameWithOwner.trim()
  }
  throw new Error('Unable to infer GitHub repository from gh repo view')
}

async function runGh(
  config: EffectiveConfig,
  commandArgs: Array<string>,
): Promise<{ stdout: string; stderr: string }> {
  const command = githubCommandParts(config.tracker.gh_command)
  const result = await execFileAsync(command.executable, [...command.args, ...commandArgs], {
    cwd: config.workflow_directory,
    windowsHide: true,
    maxBuffer: 5 * 1024 * 1024,
  })
  return {
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  }
}

function parseArgs(values: Array<string>): Args {
  let workflow = 'WORKFLOW.github.md'
  let dotenv = path.join(root, '.env')
  let hermesDotenv = path.join(os.homedir(), '.hermes', '.env')
  const channels: Array<string> = []
  let statePath = path.join(root, '.tmp', 'hermes-router-state.json')
  let intervalMs = 5000
  let once = false
  let processExisting = false
  let dryRun = false

  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    if (value === '--workflow') {
      workflow = requireValue(values, index, value)
      index += 1
      continue
    }
    if (value === '--dotenv') {
      dotenv = path.resolve(root, requireValue(values, index, value))
      index += 1
      continue
    }
    if (value === '--hermes-dotenv') {
      hermesDotenv = expandHome(requireValue(values, index, value))
      index += 1
      continue
    }
    if (value === '--channel') {
      channels.push(requireValue(values, index, value))
      index += 1
      continue
    }
    if (value === '--channels') {
      channels.push(...splitList(requireValue(values, index, value)))
      index += 1
      continue
    }
    if (value === '--state') {
      statePath = path.resolve(root, requireValue(values, index, value))
      index += 1
      continue
    }
    if (value === '--interval-ms') {
      intervalMs = positiveInt(requireValue(values, index, value), value)
      index += 1
      continue
    }
    if (value === '--once') {
      once = true
      continue
    }
    if (value === '--process-existing') {
      processExisting = true
      continue
    }
    if (value === '--dry-run') {
      dryRun = true
      continue
    }
    throw new Error(`Unknown option: ${value}`)
  }

  return { workflow, dotenv, hermesDotenv, channels, statePath, intervalMs, once, processExisting, dryRun }
}

function channelsFromEnv(): Array<string> {
  return splitList(
    process.env.DISCORD_ROUTER_CHANNELS
      ?? process.env.DISCORD_INTAKE_CHANNEL_ID
      ?? process.env.DISCORD_ALLOWED_CHANNELS
      ?? '',
  )
}

async function readState(statePath: string): Promise<RouterState> {
  if (!existsSync(statePath)) {
    return { channels: {}, notifications: {} }
  }
  const parsed = JSON.parse(await readFile(statePath, 'utf8')) as Partial<RouterState>
  return {
    channels: parsed.channels ?? {},
    notifications: parsed.notifications ?? {},
  }
}

async function writeState(statePath: string, state: RouterState): Promise<void> {
  await mkdir(path.dirname(statePath), { recursive: true })
  await writeFile(statePath, JSON.stringify(state, null, 2), 'utf8')
}

function splitList(value: string): Array<string> {
  return value.split(',').map((item) => item.trim()).filter(Boolean)
}

function rememberHandled(handledIds: Array<string>, messageId: string): Array<string> {
  return [...handledIds, messageId].slice(-100)
}

function notificationState(
  state: RouterState,
  issueNumber: number,
): { question_comment_id?: string; finished_key?: string } {
  return state.notifications[String(issueNumber)] ??= {}
}

export function isAuthorizedResponder(issue: GithubIssue, userId: string, ownerUsers: Set<string>): boolean {
  return parseHermesMarker(issue.body)?.actor_id === userId || ownerUsers.has(userId)
}

export function isAuthorizedRequester(
  userId: string,
  requesterUsers: Set<string>,
  ownerUsers: Set<string>,
): boolean {
  return requesterUsers.has(userId) || ownerUsers.has(userId)
}

function issueNumberFromNotification(content: string, repository: string): number | null {
  const matches = content.matchAll(/https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/issues\/(\d+)/gi)
  for (const match of matches) {
    if (match[1]?.toLowerCase() === repository.toLowerCase()) {
      return Number(match[2])
    }
  }
  return null
}

function discordMessageUrl(message: DiscordMessage): string {
  return message.guild_id
    ? `https://discord.com/channels/${message.guild_id}/${message.channel_id}/${message.id}`
    : `discord:${message.channel_id}/${message.id}`
}

function normalizeStateReason(value: string | null | undefined): string {
  return (value ?? '').replaceAll('-', '_').replaceAll(' ', '_').toUpperCase()
}

function isFailedConclusion(value: string | null | undefined): boolean {
  return ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(
    value?.toUpperCase() ?? '',
  )
}

function formatPullRequestState(pullRequest: GithubPullRequest | null): string {
  if (!pullRequest) {
    return 'none'
  }
  const state = pullRequest.state.toUpperCase()
  if (state === 'MERGED') {
    return 'merged'
  }
  if (state === 'OPEN') {
    return 'open'
  }
  return 'closed'
}

function questionText(body: string): string {
  const withoutHeading = body.replace(/^## Hermes Question\s*$/m, '').trim()
  return withoutHeading.replace(/\s+/g, ' ').slice(0, 500) || '请查看 GitHub issue 中的问题。'
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function requireValue(values: Array<string>, index: number, flag: string): string {
  const value = values[index + 1]
  if (!value) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

function positiveInt(value: string, flag: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${flag} must be a positive integer`)
  }
  return parsed
}

function expandHome(value: string): string {
  if (value === '~') {
    return os.homedir()
  }
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2))
  }
  return path.resolve(root, value)
}

function latestMessageId(messages: Array<DiscordMessage>): string | null {
  return messages.reduce<string | null>((latest, message) => maxSnowflake(latest, message.id), null)
}

function oldestMessageId(messages: Array<DiscordMessage>): string | null {
  return messages.reduce<string | null>((oldest, message) => {
    if (!oldest || BigInt(message.id) < BigInt(oldest)) {
      return message.id
    }
    return oldest
  }, null)
}

function dedupeDiscordMessages(messages: Array<DiscordMessage>): Array<DiscordMessage> {
  return [...new Map(messages.map((message) => [message.id, message])).values()]
}

function maxSnowflake(left: string | null, right: string): string {
  if (!left) {
    return right
  }
  return BigInt(right) > BigInt(left) ? right : left
}

function compareSnowflake(left: string, right: string): number {
  const delta = BigInt(left) - BigInt(right)
  return delta < 0n ? -1 : delta > 0n ? 1 : 0
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
