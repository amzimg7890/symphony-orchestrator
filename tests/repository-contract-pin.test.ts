import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadOrCreateRepositoryContractPin,
  removeRepositoryContractPin,
  repositoryContractPinPath,
} from '../src/server/symphony/repositoryContractPin'
import type { EffectiveConfig, Issue, Workspace } from '../src/server/symphony/types'

const temporaryDirectories: Array<string> = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe('repository contract pins', () => {
  it('creates a durable pin and reuses it after the live contract changes', async () => {
    const fixture = await pinFixture('first')

    const first = await loadOrCreateRepositoryContractPin(fixture)
    await writeRepositoryContract(fixture.workspace.path, 'second')
    const second = await loadOrCreateRepositoryContractPin(fixture)

    expect(first.contract.policies).toEqual({ source: 'first' })
    expect(second).toEqual(first)
    const pinPath = repositoryContractPinPath(fixture.config, fixture.issue)
    const status = await lstat(pinPath)
    expect(status.isFile()).toBe(true)
    if (process.platform !== 'win32') {
      expect(status.mode & 0o777).toBe(0o600)
    }
  })

  it('isolates pins by their canonical task binding', async () => {
    const fixture = await pinFixture('shared')
    const otherIssue = issueFixture({ id: 'issue-2', identifier: 'SYM-2' })

    await loadOrCreateRepositoryContractPin(fixture)
    await loadOrCreateRepositoryContractPin({ ...fixture, issue: otherIssue })

    const firstPath = repositoryContractPinPath(fixture.config, fixture.issue)
    const secondPath = repositoryContractPinPath(fixture.config, otherIssue)
    expect(firstPath).not.toBe(secondPath)
    await expect(lstat(firstPath)).resolves.toMatchObject({})
    await expect(lstat(secondPath)).resolves.toMatchObject({})
  })

  it('fails closed on corrupt JSON instead of reading the live contract', async () => {
    const fixture = await pinFixture('pinned')
    await loadOrCreateRepositoryContractPin(fixture)
    await writeFile(repositoryContractPinPath(fixture.config, fixture.issue), '{broken', 'utf8')
    await writeRepositoryContract(fixture.workspace.path, 'live-fallback')

    await expect(loadOrCreateRepositoryContractPin(fixture)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('valid UTF-8 JSON'),
    })
  })

  it('fails closed when the persisted contract digest is corrupt', async () => {
    const fixture = await pinFixture('pinned')
    await loadOrCreateRepositoryContractPin(fixture)
    const pinPath = repositoryContractPinPath(fixture.config, fixture.issue)
    const value = JSON.parse(await readFile(pinPath, 'utf8')) as {
      repository_contract: { digest: string }
    }
    value.repository_contract.digest = `sha256:${'0'.repeat(64)}`
    await writeFile(pinPath, `${JSON.stringify(value)}\n`, 'utf8')

    await expect(loadOrCreateRepositoryContractPin(fixture)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('digest does not match'),
    })
  })

  it('rejects a symlink in place of a pin file', async () => {
    const fixture = await pinFixture('pinned')
    await loadOrCreateRepositoryContractPin(fixture)
    const pinPath = repositoryContractPinPath(fixture.config, fixture.issue)
    await unlink(pinPath)
    const outsideDirectory = await createTemporaryDirectory()
    await symlink(
      outsideDirectory,
      pinPath,
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    await expect(loadOrCreateRepositoryContractPin(fixture)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('must not be a symbolic link'),
    })
  })

  it('persists pins even when event logging is disabled', async () => {
    const fixture = await pinFixture('disabled', false)

    await expect(loadOrCreateRepositoryContractPin(fixture)).resolves.toMatchObject({
      contract: { policies: { source: 'disabled' } },
    })
    await expect(lstat(repositoryContractPinPath(fixture.config, fixture.issue))).resolves.toMatchObject({})
  })

  it('removes a pin idempotently and allows the next contract to be pinned', async () => {
    const fixture = await pinFixture('first')
    const first = await loadOrCreateRepositoryContractPin(fixture)
    const pinPath = repositoryContractPinPath(fixture.config, fixture.issue)

    await removeRepositoryContractPin(fixture)
    await expect(lstat(pinPath)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(removeRepositoryContractPin(fixture)).resolves.toBeUndefined()

    await writeRepositoryContract(fixture.workspace.path, 'second')
    const second = await loadOrCreateRepositoryContractPin(fixture)
    expect(second.contract.policies).toEqual({ source: 'second' })
    expect(second.digest).not.toBe(first.digest)
  })

  it('rejects a controller pin directory inside the worker-writable workspace', async () => {
    const fixture = await pinFixture('unsafe')
    fixture.config.logging.root = path.join(fixture.workspace.path, 'logs')

    await expect(loadOrCreateRepositoryContractPin(fixture)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('must not be inside the worker-writable repository workspace'),
    })
  })
})

async function pinFixture(
  source: string,
  loggingEnabled = true,
): Promise<{
  config: EffectiveConfig
  issue: Issue
  workspace: Workspace
  worker_host: null
}> {
  const root = await createTemporaryDirectory()
  const workspacePath = path.join(root, 'workspaces', 'SYM-1')
  await mkdir(workspacePath, { recursive: true })
  await writeRepositoryContract(workspacePath, source)

  return {
    config: configFixture(root, loggingEnabled),
    issue: issueFixture(),
    workspace: {
      path: workspacePath,
      workspace_key: 'SYM-1',
      created_now: true,
    },
    worker_host: null,
  }
}

async function writeRepositoryContract(workspacePath: string, source: string): Promise<void> {
  await mkdir(path.join(workspacePath, '.hermes'), { recursive: true })
  await writeFile(
    path.join(workspacePath, '.hermes', 'repository.yaml'),
    ['api_version: hermes/v1', 'policies:', `  source: ${source}`, ''].join('\n'),
    'utf8',
  )
}

async function createTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'symphony-repository-contract-pin-'))
  temporaryDirectories.push(directory)
  return directory
}

function issueFixture(overrides: Partial<Issue> = {}): Issue {
  return {
    id: 'issue-1',
    identifier: 'SYM-1',
    title: 'Pin repository contract',
    description: null,
    priority: null,
    state: 'Todo',
    branch_name: null,
    url: null,
    assignee_id: null,
    assigned_to_worker: true,
    labels: [],
    blocked_by: [],
    created_at: null,
    updated_at: null,
    ...overrides,
  }
}

function configFixture(root: string, loggingEnabled: boolean): EffectiveConfig {
  return {
    workflow_path: path.join(root, 'WORKFLOW.md'),
    workflow_directory: root,
    tracker: {
      kind: 'github',
      endpoint: '',
      api_key: '',
      project_slug: '',
      repository: 'owner/repository',
      gh_command: 'gh',
      assignee: null,
      required_labels: [],
      active_states: ['Open'],
      terminal_states: ['Closed'],
      memory_issues: [],
    },
    polling: { interval_ms: 30_000 },
    workspace: { root: path.join(root, 'workspaces') },
    worker: { ssh_hosts: [], max_concurrent_agents_per_host: null },
    hooks: {
      after_create: null,
      before_run: null,
      after_run: null,
      before_remove: null,
      timeout_ms: 1_000,
    },
    agent: {
      runner: 'simulated',
      max_concurrent_agents: 1,
      max_turns: 1,
      max_retry_attempts: 1,
      max_retry_backoff_ms: 1_000,
      max_concurrent_agents_by_state: {},
    },
    codex: {
      command: 'codex app-server',
      model: null,
      approval_policy: null,
      approvals_reviewer: null,
      thread_sandbox: null,
      turn_sandbox_policy: null,
      turn_timeout_ms: 1_000,
      read_timeout_ms: 1_000,
      stall_timeout_ms: 0,
    },
    server: { port: null, host: '127.0.0.1' },
    logging: {
      enabled: loggingEnabled,
      root: path.join(root, 'controller-logs'),
      file: 'symphony.jsonl',
    },
    observability: {
      dashboard_enabled: false,
      refresh_ms: 1_000,
      render_interval_ms: 16,
    },
    demo: { mock_tracker: true },
  }
}
