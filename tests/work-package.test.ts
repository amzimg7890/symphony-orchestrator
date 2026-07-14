import { describe, expect, it } from 'vitest'
import type { ResolvedRepositoryContractV1 } from '../src/server/symphony/repositoryContract'
import type { Issue, Workspace } from '../src/server/symphony/types'
import {
  createWorkPackageV1,
  runtimeInstructions,
  WORK_PACKAGE_PROTOCOL_V1,
} from '../src/server/symphony/workPackage'

describe('Work Package v1', () => {
  it('builds an immutable agent-neutral package and projects its complete context', () => {
    const workPackage = createWorkPackageV1(inputFixture())

    expect(workPackage).toMatchObject({
      protocol_version: WORK_PACKAGE_PROTOCOL_V1,
      task: {
        id: 'issue-42',
        identifier: 'GH-42',
        title: 'Add CSV export',
        labels: ['automation', 'hermes'],
      },
      target: {
        repository: 'owner/repo',
        workspace_key: 'GH-42',
        branch_name: 'codex/GH-42-task',
      },
      repository_contract: {
        source: { kind: 'file', path: '.hermes/repository.yaml' },
        digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      },
      execution: {
        attempt: null,
        turn_number: 1,
        continuation: false,
      },
      instructions: 'Implement the exact requested change.',
    })
    expect(workPackage.digest).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(Object.isFrozen(workPackage)).toBe(true)
    expect(Object.isFrozen(workPackage.repository_contract.value.policies)).toBe(true)

    const projected = runtimeInstructions({ prompt: 'legacy prompt', work_package: workPackage })
    const projectedPackage = JSON.parse(
      projected.split('BEGIN_HERMES_WORK_PACKAGE_V1_JSON\n')[1].split(
        '\nEND_HERMES_WORK_PACKAGE_V1_JSON',
      )[0],
    )

    expect(projected).toContain('The `instructions` field is the work to perform')
    expect(projected).toContain('Run every `repository_contract.value.verifiers[].run` command')
    expect(projectedPackage).toEqual(workPackage)
    expect(projectedPackage.task).toMatchObject({
      id: 'issue-42',
      identifier: 'GH-42',
      title: 'Add CSV export',
    })
    expect(projectedPackage.repository_contract.value).toMatchObject({
      context: ['CONTEXT.md'],
      capabilities: [{ id: 'github.repository-change', version: '1.0.0' }],
      verifiers: [{ id: 'tests', run: 'npm test' }],
      policies: { protected_paths: ['migrations/'] },
    })
    expect(projectedPackage.instructions).toBe('Implement the exact requested change.')
    expect(projectedPackage.digest).toBe(workPackage.digest)
    expect(runtimeInstructions({ prompt: 'ignored', work_package: workPackage })).toBe(projected)
    expect(runtimeInstructions({ prompt: 'legacy prompt' })).toBe('legacy prompt')
  })

  it('uses canonical JSON for a stable digest and changes it when pinned input changes', () => {
    const first = createWorkPackageV1(inputFixture())
    const sameMeaning = createWorkPackageV1(
      inputFixture({
        issue: {
          ...issueFixture(),
          labels: ['hermes', 'automation'],
        },
        repository_contract: repositoryContractFixture({
          nested: { alpha: 1, beta: 2 },
          protected_paths: ['migrations/'],
        }),
      }),
    )
    const changed = createWorkPackageV1(
      inputFixture({ instructions: 'Implement a different requested change.' }),
    )

    expect(first.digest).toBe(sameMeaning.digest)
    expect(first.digest).toBe('sha256:db0a4491ae567896761674211dfbbb75c7bfe55b038be67a0d5880580eaeb9a6')
    expect(changed.digest).not.toBe(first.digest)
  })

  it('sorts labels by Unicode code units rather than the host locale', () => {
    const workPackage = createWorkPackageV1(
      inputFixture({
        issue: {
          ...issueFixture(),
          labels: ['ä', 'a', 'Z'],
        },
      }),
    )

    expect(workPackage.task.labels).toEqual(['Z', 'a', 'ä'])
  })
})

function inputFixture(overrides: Partial<Parameters<typeof createWorkPackageV1>[0]> = {}) {
  return {
    issue: issueFixture(),
    workspace: workspaceFixture(),
    repository: 'owner/repo',
    repository_contract: repositoryContractFixture(),
    attempt: null,
    turn_number: 1,
    continuation: false,
    instructions: 'Implement the exact requested change.',
    ...overrides,
  }
}

function issueFixture(): Issue {
  return {
    id: 'issue-42',
    identifier: 'GH-42',
    title: 'Add CSV export',
    description: 'Export the filtered orders as CSV.',
    priority: null,
    state: 'Open',
    branch_name: 'codex/GH-42-task',
    url: 'https://github.com/owner/repo/issues/42',
    assignee_id: 'worker',
    assigned_to_worker: true,
    labels: ['automation', 'hermes'],
    blocked_by: [],
    created_at: '2026-07-14T00:00:00.000Z',
    updated_at: '2026-07-14T00:00:00.000Z',
  }
}

function workspaceFixture(): Workspace {
  return {
    path: 'C:/workspaces/GH-42',
    workspace_key: 'GH-42',
    created_now: false,
  }
}

function repositoryContractFixture(
  policies: Record<string, unknown> = {
    protected_paths: ['migrations/'],
    nested: { beta: 2, alpha: 1 },
  },
): ResolvedRepositoryContractV1 {
  return {
    source: { kind: 'file', path: '.hermes/repository.yaml' },
    digest: `sha256:${'a'.repeat(64)}`,
    contract: {
      api_version: 'hermes/v1',
      context: ['CONTEXT.md'],
      capabilities: [{ id: 'github.repository-change', version: '1.0.0' }],
      verifiers: [{ id: 'tests', run: 'npm test' }],
      policies,
    },
  }
}
