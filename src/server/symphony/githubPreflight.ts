import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { githubCommandParts, type GithubCliExecutor, type GithubCliResult } from './githubTracker'
import type { EffectiveConfig } from './types'

export type GithubPreflightError = { code: string; message: string }

export type GithubPreflightOptions = {
  repository?: string | null
  ghCommand?: string
  cwd?: string
  executor?: GithubCliExecutor
}

export type GithubPreflightResult = {
  auth_ok: boolean
  repository: string | null
  default_branch: string | null
  write_permission: boolean
  auto_merge_enabled: boolean
  squash_merge_enabled: boolean
  required_checks: Array<string>
  required_approvals: number
  human_review_requirements: Array<string>
  hermes_label_exists: boolean
  errors: Array<GithubPreflightError>
}

type GithubRepository = {
  default_branch?: string
  allow_auto_merge?: boolean
  allow_squash_merge?: boolean
  permissions?: { push?: boolean }
}

export type GithubRule = {
  type?: string
  parameters?: GithubReviewParameters & {
    required_status_checks?: Array<{ context?: string }>
  }
}

export type GithubBranchProtection = {
  required_status_checks?: {
    contexts?: Array<string>
    checks?: Array<{ context?: string }>
  } | null
  required_pull_request_reviews?: GithubReviewParameters | null
}

type GithubReviewParameters = {
  required_approving_review_count?: number
  require_code_owner_review?: boolean
  require_code_owner_reviews?: boolean
  require_last_push_approval?: boolean
  minimum_approvals?: number
  required_reviewers?: Array<{ minimum_approvals?: number }>
}

type OptionalApiResult<T> =
  | { status: 'ok'; value: T }
  | { status: 'missing' }
  | { status: 'unreadable' }

const execFileAsync = promisify(execFile)

export function hermesGithubWorkflowErrors(config: EffectiveConfig): Array<GithubPreflightError> {
  const errors: Array<GithubPreflightError> = []
  if (config.tracker.kind !== 'github') {
    errors.push({ code: 'not_github_tracker', message: 'workflow tracker.kind must be github for GitHub checks' })
  }
  if (config.demo.mock_tracker) {
    errors.push({ code: 'mock_tracker_enabled', message: 'workflow demo.mock_tracker must be false for GitHub checks' })
  }
  if (config.agent.runner !== 'codex') {
    errors.push({ code: 'codex_runner_disabled', message: 'workflow agent.runner must be codex for GitHub checks' })
  }
  if (config.tracker.kind === 'github' && config.agent.max_concurrent_agents !== 1) {
    errors.push({
      code: 'invalid_agent_concurrency',
      message: 'workflow agent.max_concurrent_agents must be 1 for the single-worker Hermes queue',
    })
  }
  if (
    config.tracker.kind === 'github' &&
    (config.tracker.required_labels.length !== 1 || config.tracker.required_labels[0] !== 'hermes')
  ) {
    errors.push({
      code: 'invalid_execution_label',
      message: 'workflow tracker.required_labels must contain only the hermes label',
    })
  }
  return errors
}

export async function inspectGithubRepositoryPreflight(
  options: GithubPreflightOptions,
): Promise<GithubPreflightResult> {
  const runGh = createGithubRunner(options)
  await runGh(['auth', 'status'])
  const repository = options.repository ?? await inferRepository(runGh).catch(() => null)
  if (!repository) {
    return emptyResult([
      { code: 'repository_unresolved', message: 'target GitHub repository could not be resolved' },
    ])
  }

  const metadata = await readRequiredJson<GithubRepository>(runGh, `repos/${repository}`)
  const defaultBranch = typeof metadata.default_branch === 'string' && metadata.default_branch.trim()
    ? metadata.default_branch.trim()
    : null
  const rules = defaultBranch
    ? await readOptionalJson<Array<GithubRule>>(
        runGh,
        `repos/${repository}/rules/branches/${encodeURIComponent(defaultBranch)}`,
      )
    : { status: 'missing' as const }
  const protection = defaultBranch
    ? await readOptionalJson<GithubBranchProtection>(
        runGh,
        `repos/${repository}/branches/${encodeURIComponent(defaultBranch)}/protection`,
      )
    : { status: 'missing' as const }
  const label = await readOptionalJson<unknown>(runGh, `repos/${repository}/labels/hermes`)
  const ruleValues = rules.status === 'ok' ? rules.value : null
  const protectionValue = protection.status === 'ok' ? protection.value : null
  const requiredChecks = collectRequiredChecks(ruleValues, protectionValue)
  const requiredApprovals = collectRequiredApprovals(ruleValues, protectionValue)
  const humanReviewRequirements = collectHumanReviewRequirements(ruleValues, protectionValue)
  const writePermission = metadata.permissions?.push === true
  const autoMergeEnabled = metadata.allow_auto_merge === true
  const squashMergeEnabled = metadata.allow_squash_merge === true
  const errors: Array<GithubPreflightError> = []

  if (!defaultBranch) {
    errors.push({ code: 'default_branch_missing', message: 'target repository must have a readable default branch' })
  }
  if (!writePermission) {
    errors.push({ code: 'write_permission_missing', message: 'authenticated gh account needs repository write permission' })
  }
  if (!autoMergeEnabled) {
    errors.push({ code: 'auto_merge_disabled', message: 'repository auto-merge must be enabled' })
  }
  if (!squashMergeEnabled) {
    errors.push({ code: 'squash_merge_disabled', message: 'repository squash merging must be enabled' })
  }
  if (rules.status === 'unreadable' || protection.status === 'unreadable') {
    errors.push({ code: 'branch_rules_unreadable', message: 'default branch rules or protection could not be read' })
  } else if (requiredChecks.length === 0) {
    errors.push({ code: 'required_checks_missing', message: 'default branch must require at least one status check' })
  }
  if (humanReviewRequirements.length > 0) {
    errors.push({
      code: 'human_approval_required',
      message: 'default branch rules must not require human pull request approvals',
    })
  }
  if (label.status !== 'ok') {
    errors.push({
      code: label.status === 'missing' ? 'hermes_label_missing' : 'hermes_label_unreadable',
      message: label.status === 'missing'
        ? 'repository must contain the hermes label'
        : 'repository hermes label could not be read',
    })
  }

  return {
    auth_ok: true,
    repository,
    default_branch: defaultBranch,
    write_permission: writePermission,
    auto_merge_enabled: autoMergeEnabled,
    squash_merge_enabled: squashMergeEnabled,
    required_checks: requiredChecks,
    required_approvals: requiredApprovals,
    human_review_requirements: humanReviewRequirements,
    hermes_label_exists: label.status === 'ok',
    errors,
  }
}

export function collectHumanReviewRequirements(
  rules: Array<GithubRule> | null,
  protection: GithubBranchProtection | null,
): Array<string> {
  const requirements = new Set<string>()
  for (const parameters of reviewParameters(rules, protection)) {
    if ((parameters.required_approving_review_count ?? 0) > 0) {
      requirements.add('required_approving_review_count')
    }
    if (parameters.require_code_owner_review === true || parameters.require_code_owner_reviews === true) {
      requirements.add('require_code_owner_review')
    }
    if (parameters.require_last_push_approval === true) {
      requirements.add('require_last_push_approval')
    }
    if (
      (parameters.minimum_approvals ?? 0) > 0 ||
      (parameters.required_reviewers ?? []).some((reviewer) => (reviewer.minimum_approvals ?? 0) > 0)
    ) {
      requirements.add('required_reviewers')
    }
  }
  return [...requirements].sort()
}

export function collectRequiredChecks(
  rules: Array<GithubRule> | null,
  protection: GithubBranchProtection | null,
): Array<string> {
  const checks = new Set<string>()
  for (const rule of rules ?? []) {
    if (rule.type !== 'required_status_checks') {
      continue
    }
    for (const check of rule.parameters?.required_status_checks ?? []) {
      if (typeof check.context === 'string' && check.context.trim()) {
        checks.add(check.context.trim())
      }
    }
  }
  for (const context of protection?.required_status_checks?.contexts ?? []) {
    if (context.trim()) {
      checks.add(context.trim())
    }
  }
  for (const check of protection?.required_status_checks?.checks ?? []) {
    if (typeof check.context === 'string' && check.context.trim()) {
      checks.add(check.context.trim())
    }
  }
  return [...checks].sort()
}

function collectRequiredApprovals(
  rules: Array<GithubRule> | null,
  protection: GithubBranchProtection | null,
): number {
  return Math.max(
    0,
    ...reviewParameters(rules, protection).flatMap((parameters) => [
      parameters.required_approving_review_count ?? 0,
      parameters.minimum_approvals ?? 0,
      ...(parameters.required_reviewers ?? []).map((reviewer) => reviewer.minimum_approvals ?? 0),
    ]),
  )
}

function reviewParameters(
  rules: Array<GithubRule> | null,
  protection: GithubBranchProtection | null,
): Array<GithubReviewParameters> {
  return [
    ...(rules ?? [])
      .filter((rule) => rule.type === 'pull_request' || rule.type === 'required_reviewers')
      .map((rule) => rule.parameters ?? {}),
    ...(protection?.required_pull_request_reviews ? [protection.required_pull_request_reviews] : []),
  ]
}

function emptyResult(errors: Array<GithubPreflightError>): GithubPreflightResult {
  return {
    auth_ok: true,
    repository: null,
    default_branch: null,
    write_permission: false,
    auto_merge_enabled: false,
    squash_merge_enabled: false,
    required_checks: [],
    required_approvals: 0,
    human_review_requirements: [],
    hermes_label_exists: false,
    errors,
  }
}

function createGithubRunner(options: GithubPreflightOptions): (args: Array<string>) => Promise<GithubCliResult> {
  const command = githubCommandParts(options.ghCommand ?? 'gh')
  const executor = options.executor ?? defaultGithubCliExecutor
  return async (args) => await executor(command.executable, [...command.args, ...args], { cwd: options.cwd })
}

async function inferRepository(runGh: (args: Array<string>) => Promise<GithubCliResult>): Promise<string | null> {
  const result = await runGh(['repo', 'view', '--json', 'nameWithOwner'])
  const parsed = JSON.parse(result.stdout) as { nameWithOwner?: string }
  return typeof parsed.nameWithOwner === 'string' && parsed.nameWithOwner.trim()
    ? parsed.nameWithOwner.trim()
    : null
}

async function readRequiredJson<T>(
  runGh: (args: Array<string>) => Promise<GithubCliResult>,
  endpoint: string,
): Promise<T> {
  const result = await runGh(['api', endpoint])
  return JSON.parse(result.stdout) as T
}

async function readOptionalJson<T>(
  runGh: (args: Array<string>) => Promise<GithubCliResult>,
  endpoint: string,
): Promise<OptionalApiResult<T>> {
  try {
    return { status: 'ok', value: await readRequiredJson<T>(runGh, endpoint) }
  } catch (error) {
    return { status: isNotFound(error) ? 'missing' : 'unreadable' }
  }
}

function isNotFound(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }
  const record = error as { status?: number; stdout?: unknown; stderr?: unknown; message?: unknown }
  if (record.status === 404) {
    return true
  }
  const text = `${String(record.stdout ?? '')}\n${String(record.stderr ?? '')}\n${String(record.message ?? '')}`
  return /(?:HTTP\s+404|"status"\s*:\s*"?404"?)/i.test(text)
}

async function defaultGithubCliExecutor(
  command: string,
  args: Array<string>,
  options: { cwd?: string },
): Promise<GithubCliResult> {
  const result = await execFileAsync(command, args, {
    cwd: options.cwd,
    windowsHide: true,
    maxBuffer: 5 * 1024 * 1024,
  })
  return { stdout: String(result.stdout), stderr: String(result.stderr) }
}
