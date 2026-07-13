import os from 'node:os'
import path from 'node:path'
import { loadDotEnvFile } from '../src/server/symphony/dotenv'
import { toErrorPayload } from '../src/server/symphony/errors'
import {
  hermesGithubWorkflowErrors,
  inspectGithubRepositoryPreflight,
} from '../src/server/symphony/githubPreflight'
import { GithubTracker } from '../src/server/symphony/githubTracker'
import { loadWorkflow } from '../src/server/symphony/workflow'
import { resolveWorkflowConfig } from '../src/server/symphony/config'

const root = process.cwd()
const args = parseArgs(process.argv.slice(2))
await loadDotEnvFile(args.envFile)
await loadDotEnvFile(path.join(os.homedir(), '.hermes', '.env'), { override: true })

const workflowPath = path.resolve(root, args.workflow)
const workflow = await loadWorkflow(workflowPath)
const resolved = resolveWorkflowConfig(workflow, process.env)

if (!resolved.ok) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        workflow_path: workflowPath,
        errors: resolved.errors,
      },
      null,
      2,
    ),
  )
  process.exit(1)
}

const config = resolved.config
const githubErrors = hermesGithubWorkflowErrors(config)
if (githubErrors.length > 0) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        workflow_path: workflowPath,
        errors: githubErrors,
      },
      null,
      2,
    ),
  )
  process.exit(1)
}

try {
  const ghStatus = await inspectGithubRepositoryPreflight({
    repository: config.tracker.repository,
    ghCommand: config.tracker.gh_command,
    cwd: config.workflow_directory,
  })
  if (ghStatus.errors.length > 0) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          workflow_path: workflowPath,
          errors: ghStatus.errors,
        },
        null,
        2,
      ),
    )
    process.exit(1)
  }
  const tracker = new GithubTracker()
  const activeIssues = await tracker.fetchCandidateIssues(config)
  const terminalIssues = await tracker.fetchIssuesByStates(config.tracker.terminal_states, config)
  const candidateIssues = activeIssues
  const repository = config.tracker.repository ?? ghStatus.repository

  console.log(
    JSON.stringify(
      {
        ok: true,
        read_only: true,
        workflow_path: workflowPath,
        gh: ghStatus,
        tracker: {
          kind: config.tracker.kind,
          repository,
          repository_source: config.tracker.repository ? 'workflow' : 'gh',
          gh_command: config.tracker.gh_command,
          required_labels: config.tracker.required_labels,
          active_states: config.tracker.active_states,
          terminal_states: config.tracker.terminal_states,
          assignee: config.tracker.assignee,
        },
        runner: config.agent.runner,
        mock_tracker: config.demo.mock_tracker,
        github: {
          active_issue_count: activeIssues.length,
          eligible_candidate_count: candidateIssues.length,
          terminal_issue_count: terminalIssues.length,
          candidate_issue_identifiers: candidateIssues.slice(0, 10).map((issue) => issue.identifier),
        },
        ready_for_existing_issue_run: candidateIssues.length > 0,
        next:
          candidateIssues.length > 0
            ? `npm run cli -- ${quoteForDisplay(path.relative(root, workflowPath) || workflowPath)} --port 3001`
            : 'Create or label a GitHub issue with the required labels, keep it open, and rerun this check.',
      },
      null,
      2,
    ),
  )
} catch (error) {
  console.error(
    JSON.stringify(
      {
        ok: false,
        workflow_path: workflowPath,
        errors: [toErrorPayload(error)],
      },
      null,
      2,
    ),
  )
  process.exit(1)
}

function parseArgs(values: Array<string>): { workflow: string; envFile: string } {
  let workflow = 'WORKFLOW.github.md'
  let envFile = path.join(root, '.env')
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index]
    if (value === '--workflow') {
      workflow = requireValue(values, index, '--workflow')
      index += 1
      continue
    }
    if (value.startsWith('--workflow=')) {
      workflow = value.slice('--workflow='.length)
      continue
    }
    if (value === '--dotenv') {
      envFile = path.resolve(root, requireValue(values, index, '--dotenv'))
      index += 1
      continue
    }
    if (value.startsWith('--dotenv=')) {
      envFile = path.resolve(root, value.slice('--dotenv='.length))
      continue
    }
    throw new Error(`Unknown option: ${value}`)
  }
  return { workflow, envFile }
}

function requireValue(values: Array<string>, index: number, flag: string): string {
  const value = values[index + 1]
  if (!value) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

function quoteForDisplay(value: string): string {
  return value.includes(' ') ? `"${value.replaceAll('"', '\\"')}"` : value
}
