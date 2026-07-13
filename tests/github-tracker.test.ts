import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveWorkflowConfig } from '../src/server/symphony/config'
import { SymphonyError } from '../src/server/symphony/errors'
import { GithubTracker, githubCommandParts, type GithubCliExecutor } from '../src/server/symphony/githubTracker'
import { parseWorkflow } from '../src/server/symphony/workflow'

describe('GitHub tracker adapter', () => {
  it('splits gh wrapper commands while preserving Windows paths', () => {
    expect(githubCommandParts('gh')).toEqual({ executable: 'gh', args: [] })
    expect(githubCommandParts('node ./tools/fake-gh.mjs')).toEqual({
      executable: 'node',
      args: ['./tools/fake-gh.mjs'],
    })
    expect(githubCommandParts('"C:\\Program Files\\GitHub CLI\\gh.exe"')).toEqual({
      executable: 'C:\\Program Files\\GitHub CLI\\gh.exe',
      args: [],
    })
  })

  it('fetches open GitHub issues through gh with required labels', async () => {
    const config = resolveConfig([])
    const calls: Array<{ command: string; args: Array<string>; cwd?: string }> = []
    const tracker = new GithubTracker(async (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd })
      return {
        stdout: JSON.stringify([
          githubIssue({ number: 2, state: 'OPEN', labels: ['codex', 'backend'] }),
          githubIssue({ number: 3, state: 'CLOSED', labels: ['codex'] }),
        ]),
        stderr: '',
      }
    })

    const issues = await tracker.fetchCandidateIssues(config)

    expect(issues.map((issue) => issue.identifier)).toEqual(['GH-2'])
    expect(issues[0]).toMatchObject({
      id: '2',
      state: 'Open',
      priority: null,
      branch_name: 'codex/GH-2-task',
      labels: ['codex', 'backend'],
      url: 'https://github.com/openai/symphony/issues/2',
      assigned_to_worker: true,
    })
    expect(calls).toEqual([
      {
        command: 'gh',
        cwd: path.dirname(path.resolve('WORKFLOW.md')),
        args: [
          'issue',
          'list',
          '--repo',
          'openai/symphony',
          '--state',
          'open',
          '--limit',
          '1000',
          '--json',
          'number,title,body,state,url,labels,assignees,createdAt,updatedAt',
          '--label',
          'codex',
        ],
      },
    ])
  })

  it('ignores priority labels and keeps the branch stable when the issue title changes', async () => {
    const config = resolveConfig([])
    let fetchCount = 0
    const tracker = new GithubTracker(async () => ({
      stdout: JSON.stringify([
        githubIssue({
          number: 42,
          title: fetchCount++ === 0 ? 'Original title' : 'Completely different title',
          labels: ['codex', 'priority: 1'],
        }),
        githubIssue({ number: 43, title: '修复支付流程', labels: ['codex', 'priority/9'] }),
      ]),
      stderr: '',
    }))

    const firstFetch = await tracker.fetchCandidateIssues(config)
    const secondFetch = await tracker.fetchCandidateIssues(config)

    expect(firstFetch.map((issue) => issue.priority)).toEqual([null, null])
    expect(firstFetch.map((issue) => issue.branch_name)).toEqual(['codex/GH-42-task', 'codex/GH-43-task'])
    expect(secondFetch.map((issue) => issue.branch_name)).toEqual(firstFetch.map((issue) => issue.branch_name))
  })

  it('maps Todo/In Progress and Done aliases onto GitHub open and closed states', async () => {
    const config = resolveConfig([
      '  active_states:',
      '    - Todo',
      '    - In Progress',
      '  terminal_states:',
      '    - Done',
    ])
    const calls: Array<Array<string>> = []
    const tracker = new GithubTracker(async (_command, args) => {
      calls.push(args)
      return {
        stdout: JSON.stringify([
          githubIssue({ number: args.includes('closed') ? 5 : 4, state: args.includes('closed') ? 'CLOSED' : 'OPEN' }),
        ]),
        stderr: '',
      }
    })

    expect((await tracker.fetchCandidateIssues(config)).map((issue) => issue.identifier)).toEqual(['GH-4'])
    expect((await tracker.fetchIssuesByStates(['Done'], config)).map((issue) => issue.identifier)).toEqual(['GH-5'])
    await tracker.updateIssueState('4', 'Done', config)
    await tracker.updateIssueState('5', 'In Progress', config)

    expect(calls[0]).toContain('open')
    expect(calls[1]).toContain('closed')
    expect(calls[2]).toEqual(['issue', 'close', '4', '--repo', 'openai/symphony'])
    expect(calls[3]).toEqual(['issue', 'reopen', '5', '--repo', 'openai/symphony'])
  })

  it('runs Hermes candidates only when the Discord marker actor is authorized', async () => {
    const previousRequesters = process.env.DISCORD_ALLOWED_USERS
    const previousOwners = process.env.DISCORD_OWNER_USERS
    process.env.DISCORD_ALLOWED_USERS = 'actor-1'
    process.env.DISCORD_OWNER_USERS = 'owner-1'
    const config = resolveConfig([])
    config.tracker.required_labels = ['hermes']
    const marker = (overrides: Record<string, unknown> = {}) => `<!-- hermes:${JSON.stringify({
      source: 'discord',
      channel_id: 'channel-1',
      thread_id: 'channel-1',
      message_id: 'message-1',
      actor_id: 'actor-1',
      ...overrides,
    })} -->`
    const tracker = new GithubTracker(async () => ({
      stdout: JSON.stringify([
        githubIssue({ number: 1, body: marker(), labels: ['hermes'] }),
        githubIssue({ number: 2, body: marker({ actor_id: 'owner-1' }), labels: ['hermes'] }),
        githubIssue({ number: 3, body: marker({ actor_id: 'unknown' }), labels: ['hermes'] }),
        githubIssue({ number: 4, body: 'manual issue', labels: ['hermes'] }),
        githubIssue({ number: 5, body: marker({ thread_id: undefined }), labels: ['hermes'] }),
        githubIssue({ number: 6, body: marker({ channel_id: '' }), labels: ['hermes'] }),
        githubIssue({ number: 7, body: marker({ thread_id: '  ' }), labels: ['hermes'] }),
        githubIssue({ number: 8, body: marker({ message_id: '\t' }), labels: ['hermes'] }),
        githubIssue({ number: 9, body: marker({ actor_id: '\n' }), labels: ['hermes'] }),
      ]),
      stderr: '',
    }))

    try {
      expect((await tracker.fetchCandidateIssues(config)).map((issue) => issue.identifier)).toEqual([
        'GH-1',
        'GH-2',
      ])
    } finally {
      if (previousRequesters === undefined) delete process.env.DISCORD_ALLOWED_USERS
      else process.env.DISCORD_ALLOWED_USERS = previousRequesters
      if (previousOwners === undefined) delete process.env.DISCORD_OWNER_USERS
      else process.env.DISCORD_OWNER_USERS = previousOwners
    }
  })

  it('filters assignee=me through gh api user and preserves requested state order', async () => {
    const config = resolveConfig(['  assignee: me'])
    const calls: Array<Array<string>> = []
    const tracker = new GithubTracker(async (_command, args) => {
      calls.push(args)
      if (args[0] === 'api') {
        return { stdout: 'amzimg\n', stderr: '' }
      }
      if (args.includes('7')) {
        return { stdout: JSON.stringify(githubIssue({ number: 7, assignees: ['someone-else'] })), stderr: '' }
      }
      return { stdout: JSON.stringify(githubIssue({ number: 6, assignees: ['amzimg'] })), stderr: '' }
    })

    const issues = await tracker.fetchIssueStatesByIds(['7', '6'], config)

    expect(issues.map((issue) => issue.identifier)).toEqual(['GH-7', 'GH-6'])
    expect(issues.map((issue) => issue.assigned_to_worker)).toEqual([false, true])
    expect(calls[0]).toEqual(['api', 'user', '--jq', '.login'])
    expect(calls[1]).toEqual([
      'issue',
      'view',
      '7',
      '--repo',
      'openai/symphony',
      '--json',
      'number,title,body,state,url,labels,assignees,createdAt,updatedAt',
    ])
  })

  it('filters candidate issues to the configured GitHub assignee', async () => {
    const config = resolveConfig(['  assignee: me'])
    const calls: Array<Array<string>> = []
    const tracker = new GithubTracker(async (_command, args) => {
      calls.push(args)
      if (args[0] === 'api') {
        return { stdout: 'amzimg\n', stderr: '' }
      }
      return {
        stdout: JSON.stringify([
          githubIssue({ number: 8, assignees: ['someone-else'] }),
          githubIssue({ number: 9, assignees: ['amzimg'] }),
        ]),
        stderr: '',
      }
    })

    const issues = await tracker.fetchCandidateIssues(config)

    expect(issues.map((issue) => issue.identifier)).toEqual(['GH-9'])
    expect(calls[0]).toEqual(['api', 'user', '--jq', '.login'])
    expect(calls[1]).toEqual([
      'issue',
      'list',
      '--repo',
      'openai/symphony',
      '--state',
      'open',
      '--limit',
      '1000',
      '--json',
      'number,title,body,state,url,labels,assignees,createdAt,updatedAt',
      '--label',
      'codex',
    ])
  })

  it('creates comments and reports gh failures as typed errors', async () => {
    const config = resolveConfig([])
    const calls: Array<Array<string>> = []
    const failingExecutor: GithubCliExecutor = async (_command, args) => {
      calls.push(args)
      if (args[1] === 'comment') {
        return { stdout: '', stderr: '' }
      }
      const error = new Error('exit 1') as Error & { code: number; stdout: string; stderr: string }
      error.code = 1
      error.stdout = ''
      error.stderr = 'issue not found'
      throw error
    }
    const tracker = new GithubTracker(failingExecutor)

    await expect(tracker.createComment('GH-4', 'Ready for review', config)).resolves.toBeUndefined()
    expect(calls[0]).toEqual([
      'issue',
      'comment',
      '4',
      '--repo',
      'openai/symphony',
      '--body',
      'Ready for review',
    ])

    const error = await tracker.fetchIssueStatesByIds(['4'], config).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SymphonyError)
    expect((error as SymphonyError).code).toBe('github_cli_status')
    expect((error as SymphonyError).message).toContain('issue not found')
  })

  it('persists a Hermes pause idempotently and removes only the Hermes label', async () => {
    const config = resolveConfig([])
    const calls: Array<Array<string>> = []
    const comments: Array<string> = []
    let paused = false
    const tracker = new GithubTracker(async (_command, args) => {
      calls.push(args)
      if (args[1] === 'view') {
        return {
          stdout: JSON.stringify({
            comments: comments.map((body) => ({ body })),
            labels: paused ? ['backend'] : ['hermes', 'backend'],
          }),
          stderr: '',
        }
      }
      if (args[1] === 'comment') {
        comments.push(args.at(-1) ?? '')
      }
      if (args[1] === 'edit') {
        paused = true
      }
      return { stdout: '', stderr: '' }
    })
    const question = '## Hermes Question\n\nLast failure: network unavailable'

    await tracker.pauseIssue('GH-4', question, config)
    await tracker.pauseIssue('4', question, config)

    expect(comments).toEqual([question])
    expect(calls.filter((args) => args[1] === 'comment')).toHaveLength(1)
    expect(calls.filter((args) => args[1] === 'edit')).toEqual([
      ['issue', 'edit', '4', '--repo', 'openai/symphony', '--remove-label', 'hermes'],
    ])
  })
})

function resolveConfig(extraTrackerLines: Array<string>) {
  const workflow = parseWorkflow(
    [
      '---',
      'tracker:',
      '  kind: github',
      '  repo: openai/symphony',
      '  required_labels:',
      '    - codex',
      ...extraTrackerLines,
      '---',
      'Prompt',
    ].join('\n'),
    path.resolve('WORKFLOW.md'),
  )

  const result = resolveWorkflowConfig(workflow, {})
  expect(result.ok).toBe(true)
  if (!result.ok) {
    throw new Error('expected valid config')
  }

  return result.config
}

function githubIssue(overrides: Partial<{
  number: number
  title: string
  body: string
  state: string
  labels: Array<string | { name?: string | null }>
  assignees: Array<string | { login?: string | null }>
}> = {}) {
  const number = overrides.number ?? 1
  return {
    number,
    title: overrides.title ?? `Issue ${number}`,
    body: overrides.body ?? `Body ${number}`,
    state: overrides.state ?? 'OPEN',
    url: `https://github.com/openai/symphony/issues/${number}`,
    labels: overrides.labels ?? [{ name: 'codex' }],
    assignees: overrides.assignees ?? [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
  }
}
