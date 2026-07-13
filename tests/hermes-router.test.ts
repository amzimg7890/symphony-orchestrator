import { describe, expect, it } from 'vitest'
import {
  buildIssueBody,
  classifyChecks,
  classifyTask,
  findIssueByMarker,
  formatTaskStatus,
  isAuthorizedResponder,
  isAuthorizedRequester,
  isDoneBoundarySatisfied,
  latestHermesQuestion,
  parseControlMessage,
  parseHermesMarker,
  parseTaskCommand,
  titleFromRequest,
} from '../scripts/hermes-router'

type GithubIssue = Parameters<typeof classifyTask>[0]
type GithubPullRequest = NonNullable<Parameters<typeof classifyChecks>[0]>

const marker = (messageId: string) =>
  `<!-- hermes:{"source":"discord","channel_id":"channel-1","thread_id":"channel-1","message_id":"${messageId}","actor_id":"actor-1"} -->`

function issue(overrides: Partial<GithubIssue> = {}): GithubIssue {
  return {
    number: 7,
    title: 'Hermes task',
    body: marker('message-1'),
    state: 'OPEN',
    stateReason: null,
    url: 'https://github.com/acme/repo/issues/7',
    labels: [],
    comments: [],
    ...overrides,
  }
}

function pullRequest(overrides: Partial<GithubPullRequest> = {}): GithubPullRequest {
  return {
    number: 9,
    url: 'https://github.com/acme/repo/pull/9',
    state: 'OPEN',
    headRefName: 'codex/GH-7-hermes-task',
    statusCheckRollup: [],
    ...overrides,
  }
}

describe('Hermes router helpers', () => {
  it('parses only exact control messages', () => {
    expect(parseControlMessage('!hermes 修首页提示')).toEqual({ kind: 'task', request: '修首页提示' })
    expect(parseControlMessage('  !HERMES  修首页提示  ')).toEqual({ kind: 'task', request: '修首页提示' })
    expect(parseControlMessage('status')).toEqual({ kind: 'status' })
    expect(parseControlMessage(' 状态 ')).toEqual({ kind: 'status' })
    expect(parseControlMessage('cancel task')).toEqual({ kind: 'cancel' })
    expect(parseControlMessage(' 取消任务 ')).toEqual({ kind: 'cancel' })

    for (const content of [
      '!hermes',
      '/hermes 修首页提示',
      '<@123456> 修首页提示',
      'Status',
      'status now',
      'cancel',
      'cancel task now',
      '取消',
      'hello',
    ]) {
      expect(parseControlMessage(content), content).toBeNull()
    }
  })

  it('parses task commands', () => {
    expect(parseTaskCommand('!hermes 修首页提示')?.request).toBe('修首页提示')
    expect(parseTaskCommand('/hermes 修首页提示')).toBeNull()
    expect(parseTaskCommand('<@123456> 修首页提示')).toBeNull()
    expect(parseTaskCommand('hello')).toBeNull()
  })

  it('accepts only a complete, valid Discord marker', () => {
    expect(parseHermesMarker(marker('message-1'))).toEqual({
      source: 'discord',
      channel_id: 'channel-1',
      thread_id: 'channel-1',
      message_id: 'message-1',
      actor_id: 'actor-1',
    })

    for (const body of [
      undefined,
      null,
      '',
      '<!-- hermes:not-json -->',
      '<!-- hermes:{"source":"slack","channel_id":"c","thread_id":"t","message_id":"m","actor_id":"a"} -->',
      '<!-- hermes:{"source":"discord","channel_id":"","thread_id":"t","message_id":"m","actor_id":"a"} -->',
      '<!-- hermes:{"source":"discord","channel_id":" ","thread_id":"t","message_id":"m","actor_id":"a"} -->',
      '<!-- hermes:{"source":"discord","channel_id":"c","thread_id":"","message_id":"m","actor_id":"a"} -->',
      '<!-- hermes:{"source":"discord","channel_id":"c","thread_id":"t","message_id":" ","actor_id":"a"} -->',
      '<!-- hermes:{"source":"discord","channel_id":"c","thread_id":"t","message_id":"m","actor_id":"\t"} -->',
      '<!-- hermes:{"source":"discord","channel_id":"c","thread_id":"t","message_id":"m"} -->',
    ]) {
      expect(parseHermesMarker(body), String(body)).toBeNull()
    }
  })

  it('reuses a marker match whether the issue is open or closed', () => {
    const open = issue({ number: 1, body: marker('open-message') })
    const closed = issue({
      number: 2,
      body: marker('closed-message'),
      state: 'CLOSED',
      stateReason: 'COMPLETED',
    })
    const issues = [open, closed]

    expect(findIssueByMarker(issues, 'discord', 'open-message')).toBe(open)
    expect(findIssueByMarker(issues, 'discord', 'closed-message')).toBe(closed)
    expect(findIssueByMarker(issues, 'discord', 'missing')).toBeNull()
  })

  it('allows only the task actor or a configured owner to respond', () => {
    const task = issue()

    expect(isAuthorizedResponder(task, 'actor-1', new Set())).toBe(true)
    expect(isAuthorizedResponder(task, 'owner-1', new Set(['owner-1']))).toBe(true)
    expect(isAuthorizedResponder(task, 'other-requester', new Set(['owner-1']))).toBe(false)
  })

  it('allows configured requesters and owners to create tasks', () => {
    expect(isAuthorizedRequester('requester-1', new Set(['requester-1']), new Set())).toBe(true)
    expect(isAuthorizedRequester('owner-1', new Set(), new Set(['owner-1']))).toBe(true)
    expect(isAuthorizedRequester('other', new Set(['requester-1']), new Set(['owner-1']))).toBe(false)
  })

  it.each([
    ['OPEN with hermes label', issue({ labels: [{ name: 'hermes' }] }), 'Open'],
    ['OPEN with case-insensitive label', issue({ labels: ['HERMES'] }), 'Open'],
    ['OPEN without hermes label', issue(), 'Paused'],
    ['CLOSED completed', issue({ state: 'CLOSED', stateReason: 'COMPLETED' }), 'Done'],
    ['CLOSED without a reason', issue({ state: 'CLOSED', stateReason: null }), 'Done'],
    ['CLOSED not planned', issue({ state: 'CLOSED', stateReason: 'NOT_PLANNED' }), 'Canceled'],
    ['CLOSED normalized not planned', issue({ state: 'CLOSED', stateReason: 'not planned' }), 'Canceled'],
  ] as const)('classifies task state: %s', (_name, value, expected) => {
    expect(classifyTask(value)).toBe(expected)
  })

  it('requires a merged task pull request before Done', () => {
    const closed = issue({ state: 'CLOSED', stateReason: 'COMPLETED' })

    expect(isDoneBoundarySatisfied(closed, null)).toBe(false)
    expect(isDoneBoundarySatisfied(closed, pullRequest({ state: 'OPEN' }))).toBe(false)
    expect(isDoneBoundarySatisfied(closed, pullRequest({ state: 'MERGED' }))).toBe(true)
  })

  it('recognizes only an exact Hermes Question heading on a paused issue', () => {
    const exact = { id: 'question-1', body: '## Hermes Question\n\nWhich target?' }
    const latestExact = { id: 'question-2', body: '## Hermes Question\n\nWhich branch?' }
    const comments = [
      exact,
      { id: 'near-1', body: '### Hermes Question\n\nWrong heading.' },
      { id: 'near-2', body: '## Hermes Questions\n\nWrong title.' },
      { id: 'near-3', body: 'Prefix ## Hermes Question\n\nNot a heading line.' },
      latestExact,
    ]

    expect(latestHermesQuestion(issue({ comments }))).toBe(latestExact)
    expect(latestHermesQuestion(issue({ comments: comments.slice(1, 4) }))).toBeNull()
    expect(latestHermesQuestion(issue({ labels: [{ name: 'hermes' }], comments }))).toBeNull()
    expect(latestHermesQuestion(issue({ state: 'CLOSED', comments }))).toBeNull()
  })

  it.each([
    ['no PR yet', null, 'pending'],
    ['no checks reported yet', pullRequest(), 'pending'],
    [
      'queued check',
      pullRequest({ statusCheckRollup: [{ status: 'QUEUED', conclusion: null }] }),
      'pending',
    ],
    [
      'completed without conclusion',
      pullRequest({ statusCheckRollup: [{ status: 'COMPLETED', conclusion: null }] }),
      'pending',
    ],
    [
      'successful checks',
      pullRequest({
        statusCheckRollup: [
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
          { status: 'COMPLETED', conclusion: 'NEUTRAL' },
        ],
      }),
      'passed',
    ],
    [
      'failed check',
      pullRequest({
        statusCheckRollup: [
          { status: 'IN_PROGRESS', conclusion: null },
          { status: 'COMPLETED', conclusion: 'FAILURE' },
        ],
      }),
      'failed',
    ],
    [
      'cancelled check',
      pullRequest({ statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'CANCELLED' }] }),
      'failed',
    ],
  ] as const)('classifies required checks: %s', (_name, value, expected) => {
    expect(classifyChecks(value)).toBe(expected)
  })

  it('formats only durable task facts without internal phases', () => {
    const value = formatTaskStatus(
      issue({
        comments: [{ id: 'question-1', body: '## Hermes Question\n\nWhich target should be used?' }],
      }),
      pullRequest({ statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: null }] }),
      true,
    )

    expect(value.split('\n')).toEqual([
      'Task：Paused',
      'Worker active：yes',
      'PR：open',
      'Required checks：pending',
      'Issue：https://github.com/acme/repo/issues/7',
      'PR URL：https://github.com/acme/repo/pull/9',
      'Question：Which target should be used?',
    ])
    expect(value).not.toMatch(/\b(?:spec|plan|dev|test|review|phase)\b|阶段/i)
  })

  it('derives a short issue title', () => {
    expect(titleFromRequest('# 修首页提示\n更多内容')).toBe('修首页提示')
  })

  it('builds an issue body with Discord source marker', () => {
    const body = buildIssueBody('修首页提示', {
      id: '333333',
      channel_id: '222222',
      guild_id: '111111',
      content: '!hermes 修首页提示',
      author: { id: '444444' },
    })

    expect(body).toContain('<!-- hermes:{"source":"discord","channel_id":"222222","thread_id":"222222","message_id":"333333","actor_id":"444444"} -->')
    expect(body).toContain('https://discord.com/channels/111111/222222/333333')
    expect(body).toContain('修首页提示')
    expect(body).not.toContain('Hermes Handoff')
  })
})
