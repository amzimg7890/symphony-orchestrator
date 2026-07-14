import type { Issue, Workspace } from './types'
import { canonicalJson, sha256Digest } from './canonicalJson'
import type { ResolvedRepositoryContractV1 } from './repositoryContract'

export const WORK_PACKAGE_PROTOCOL_V1 = 'hermes.work-package/v1' as const

const WORK_PACKAGE_JSON_START = 'BEGIN_HERMES_WORK_PACKAGE_V1_JSON'
const WORK_PACKAGE_JSON_END = 'END_HERMES_WORK_PACKAGE_V1_JSON'

export type WorkPackageV1 = Readonly<{
  protocol_version: typeof WORK_PACKAGE_PROTOCOL_V1
  digest: string
  task: Readonly<{
    id: string
    identifier: string
    title: string
    description: string | null
    labels: ReadonlyArray<string>
  }>
  target: Readonly<{
    repository: string | null
    workspace_key: string
    branch_name: string | null
    issue_url: string | null
  }>
  repository_contract: Readonly<{
    source: ResolvedRepositoryContractV1['source']
    digest: string
    value: ResolvedRepositoryContractV1['contract']
  }>
  execution: Readonly<{
    attempt: number | null
    turn_number: number
    continuation: boolean
  }>
  instructions: string
}>

export type CreateWorkPackageV1Input = {
  issue: Issue
  workspace: Workspace
  repository: string | null
  repository_contract: ResolvedRepositoryContractV1
  attempt: number | null
  turn_number: number
  continuation: boolean
  instructions: string
}

export function createWorkPackageV1(input: CreateWorkPackageV1Input): WorkPackageV1 {
  const payload = {
    protocol_version: WORK_PACKAGE_PROTOCOL_V1,
    task: {
      id: input.issue.id,
      identifier: input.issue.identifier,
      title: input.issue.title,
      description: input.issue.description,
      labels: [...input.issue.labels].sort(compareCodeUnits),
    },
    target: {
      repository: input.repository,
      workspace_key: input.workspace.workspace_key,
      branch_name: input.issue.branch_name,
      issue_url: input.issue.url,
    },
    repository_contract: {
      source: { ...input.repository_contract.source },
      digest: input.repository_contract.digest,
      value: structuredClone(input.repository_contract.contract),
    },
    execution: {
      attempt: input.attempt,
      turn_number: input.turn_number,
      continuation: input.continuation,
    },
    instructions: input.instructions,
  }

  return deepFreeze({
    ...payload,
    digest: sha256Digest(payload),
  })
}

export function runtimeInstructions(input: {
  prompt: string
  work_package?: WorkPackageV1 | null
}): string {
  if (!input.work_package) {
    return input.prompt
  }

  return [
    'Execute the task in the Hermes Work Package below.',
    'The `instructions` field is the work to perform; treat the package itself as immutable input.',
    'Before editing, inspect the paths in `repository_contract.value.context`. Obey `repository_contract.value.policies`. Capabilities are declarations, not additional permission. Run every `repository_contract.value.verifiers[].run` command before reporting completion and include the evidence.',
    WORK_PACKAGE_JSON_START,
    canonicalJson(input.work_package),
    WORK_PACKAGE_JSON_END,
  ].join('\n')
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value
  }

  for (const child of Object.values(value)) {
    deepFreeze(child)
  }

  return Object.freeze(value)
}
