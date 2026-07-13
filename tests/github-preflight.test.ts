import { describe, expect, it } from 'vitest'
import {
  collectHumanReviewRequirements,
  inspectGithubRepositoryPreflight,
  type GithubBranchProtection,
  type GithubRule,
} from '../src/server/symphony/githubPreflight'
import type { GithubCliExecutor } from '../src/server/symphony/githubTracker'

describe('GitHub repository preflight', () => {
  it('recognizes every rule that requires a human review', () => {
    const rules: Array<GithubRule> = [
      {
        type: 'pull_request',
        parameters: {
          required_approving_review_count: 1,
          require_code_owner_review: true,
          require_last_push_approval: true,
        },
      },
      {
        type: 'required_reviewers',
        parameters: { required_reviewers: [{ minimum_approvals: 2 }] },
      },
    ]
    const protection: GithubBranchProtection = {
      required_pull_request_reviews: { require_code_owner_reviews: true },
    }

    expect(collectHumanReviewRequirements(rules, protection)).toEqual([
      'require_code_owner_review',
      'require_last_push_approval',
      'required_approving_review_count',
      'required_reviewers',
    ])
  })

  it('treats 404 branch-rule responses as no required checks', async () => {
    const executor: GithubCliExecutor = async (_command, args) => {
      const operation = args.join(' ')
      if (operation === 'auth status') {
        return { stdout: '', stderr: '' }
      }
      if (operation === 'api repos/owner/repo') {
        return {
          stdout: JSON.stringify({
            default_branch: 'main',
            allow_auto_merge: true,
            allow_squash_merge: true,
            permissions: { push: true },
          }),
          stderr: '',
        }
      }
      if (operation === 'api repos/owner/repo/labels/hermes') {
        return { stdout: JSON.stringify({ name: 'hermes' }), stderr: '' }
      }
      if (
        operation === 'api repos/owner/repo/rules/branches/main' ||
        operation === 'api repos/owner/repo/branches/main/protection'
      ) {
        throw Object.assign(new Error('GitHub CLI failed'), { stderr: 'gh: Not Found (HTTP 404)' })
      }
      throw new Error(`unexpected GitHub CLI operation: ${operation}`)
    }

    const result = await inspectGithubRepositoryPreflight({ repository: 'owner/repo', executor })

    expect(result.errors).toContainEqual({
      code: 'required_checks_missing',
      message: 'default branch must require at least one status check',
    })
    expect(result.errors.some((error) => error.code === 'branch_rules_unreadable')).toBe(false)
  })
})
