import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  loadRepositoryContract,
  REPOSITORY_CONTRACT_MAX_BYTES,
} from '../src/server/symphony/repositoryContract'

const temporaryDirectories: Array<string> = []
const environmentRestorers: Array<() => void> = []

afterEach(async () => {
  environmentRestorers.splice(0).forEach((restore) => restore())
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('repository contract loading', () => {
  it('loads a normalized contract with a stable digest', async () => {
    const firstWorkspace = await createWorkspace([
      'api_version: hermes/v1',
      'context:',
      '  - ./CONTEXT.md',
      'capabilities:',
      '  - digest: sha256:abc123',
      '    version: 1.0.0',
      '    id: github.repository-change',
      'verifiers:',
      '  - run: npm test',
      '    id: tests',
      'policies:',
      '  zeta: true',
      '  alpha:',
      '    enabled: false',
    ])
    const secondWorkspace = await createWorkspace([
      'policies:',
      '  alpha:',
      '    enabled: false',
      '  zeta: true',
      'verifiers:',
      '  - id: tests',
      '    run: npm test',
      'capabilities:',
      '  - id: github.repository-change',
      '    version: 1.0.0',
      '    digest: sha256:abc123',
      'context: [CONTEXT.md]',
      'api_version: hermes/v1',
    ])

    const first = await loadRepositoryContract(firstWorkspace)
    const second = await loadRepositoryContract(secondWorkspace)

    expect(first).toEqual({
      source: { kind: 'file', path: '.hermes/repository.yaml' },
      contract: {
        api_version: 'hermes/v1',
        context: ['CONTEXT.md'],
        capabilities: [
          {
            id: 'github.repository-change',
            version: '1.0.0',
            digest: 'sha256:abc123',
          },
        ],
        verifiers: [{ id: 'tests', run: 'npm test' }],
        policies: {
          zeta: true,
          alpha: { enabled: false },
        },
      },
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
    expect(second.contract).toEqual(first.contract)
    expect(second.digest).toBe(first.digest)
  })

  it('returns the normalized implicit contract when the file is missing', async () => {
    const workspace = await createEmptyWorkspace()

    await expect(loadRepositoryContract(workspace)).resolves.toEqual({
      source: { kind: 'implicit', path: null },
      contract: {
        api_version: 'hermes/v1',
        context: [],
        capabilities: [],
        verifiers: [],
        policies: {},
      },
      digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
    })
  })

  it.each([
    ['a non-map document', '- api_version\n- hermes/v1', 'must decode to a map/object'],
    ['an unsupported api version', 'api_version: hermes/v2', 'api_version must be exactly "hermes/v1"'],
    [
      'an absolute context path',
      ['api_version: hermes/v1', 'context:', '  - /outside.md'].join('\n'),
      'must be a relative path inside the repository',
    ],
    [
      'a parent-escaping context path',
      ['api_version: hermes/v1', 'context:', '  - docs/../../outside.md'].join('\n'),
      'must not escape the repository',
    ],
  ])('rejects %s', async (_description, contents, message) => {
    const workspace = await createWorkspace(contents.split('\n'))

    await expect(loadRepositoryContract(workspace)).rejects.toMatchObject({
      name: 'SymphonyError',
      code: 'invalid_config',
      message: expect.stringContaining(message),
    })
  })

  it.each([
    [
      'top-level keys',
      ['api_version: hermes/v1', 'future: true'],
      'top level contains unknown key(s): future',
    ],
    [
      'capability keys',
      ['api_version: hermes/v1', 'capabilities:', '  - id: github', '    future: true'],
      'capabilities[0] contains unknown key(s): future',
    ],
    [
      'verifier keys',
      ['api_version: hermes/v1', 'verifiers:', '  - id: tests', '    run: npm test', '    future: true'],
      'verifiers[0] contains unknown key(s): future',
    ],
  ])('fails closed on unknown %s', async (_description, lines, message) => {
    const workspace = await createWorkspace(lines)

    await expect(loadRepositoryContract(workspace)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining(message),
    })
  })

  it.each([
    [
      'non-finite numbers',
      ['api_version: hermes/v1', 'policies:', '  timeout: .inf'],
    ],
    [
      'alias cycles',
      ['api_version: hermes/v1', 'policies: &policy', '  self: *policy'],
    ],
  ])('rejects policies containing %s', async (_description, lines) => {
    const workspace = await createWorkspace(lines)

    await expect(loadRepositoryContract(workspace)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('finite, acyclic JSON-compatible values'),
    })
  })

  it('rejects repository contracts larger than the bounded read limit', async () => {
    const workspace = await createWorkspace([
      'api_version: hermes/v1',
      `# ${'x'.repeat(REPOSITORY_CONTRACT_MAX_BYTES)}`,
    ])

    await expect(loadRepositoryContract(workspace)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining(`${REPOSITORY_CONTRACT_MAX_BYTES}-byte limit`),
    })
  })

  it('rejects a symlinked repository contract directory', async () => {
    const workspace = await createEmptyWorkspace()
    const outsideDirectory = await createEmptyWorkspace()
    await writeFile(path.join(outsideDirectory, 'repository.yaml'), 'api_version: hermes/v1\n', 'utf8')
    await symlink(
      outsideDirectory,
      path.join(workspace, '.hermes'),
      process.platform === 'win32' ? 'junction' : 'dir',
    )

    await expect(loadRepositoryContract(workspace)).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('must not be a symbolic link'),
    })
  })

  it('reads the contract from the worker host and never from the controller path', async () => {
    const controllerWorkspace = await createWorkspace([
      'api_version: hermes/v1',
      'policies:',
      '  source: controller',
    ])
    const capturePath = path.join(controllerWorkspace, 'ssh-command.txt')
    await installFakeRepositorySsh(
      controllerWorkspace,
      capturePath,
      'present',
      ['api_version: hermes/v1', 'policies:', '  source: worker'].join('\n'),
    )

    const result = await loadRepositoryContract(controllerWorkspace, 'worker-a')

    expect(result.contract.policies).toEqual({ source: 'worker' })
    const command = await readFile(capturePath, 'utf8')
    expect(command).toContain('__HERMES_REPOSITORY_CONTRACT_V1__')
    expect(command).toContain(`head -c ${REPOSITORY_CONTRACT_MAX_BYTES + 1}`)
    expect(command).toContain('[ -L')
    expect(command).toContain('| base64')
    const workspaceCheck = command.indexOf('if [ ! -d "$workspace" ]')
    const contractDirectoryMissingCheck = command.indexOf('if [ ! -e "$contract_dir" ]')
    const contractMissingCheck = command.indexOf('if [ ! -e "$contract" ]')
    expect(workspaceCheck).toBeGreaterThanOrEqual(0)
    expect(contractDirectoryMissingCheck).toBeGreaterThan(workspaceCheck)
    expect(contractMissingCheck).toBeGreaterThan(contractDirectoryMissingCheck)
  })

  it('uses the implicit contract only for the remote missing-file exit code', async () => {
    const workspace = await createEmptyWorkspace()
    await installFakeRepositorySsh(workspace, path.join(workspace, 'missing-command.txt'), 'missing')

    await expect(loadRepositoryContract('/remote/workspace', 'worker-a')).resolves.toMatchObject({
      source: { kind: 'implicit', path: null },
    })

    environmentRestorers.splice(0).forEach((restore) => restore())
    await installFakeRepositorySsh(workspace, path.join(workspace, 'error-command.txt'), 'error')
    await expect(loadRepositoryContract('/remote/workspace', 'worker-a')).rejects.toMatchObject({
      code: 'invalid_config',
      message: expect.stringContaining('exit_code=17'),
    })
  })

  it.each([
    [
      'workspace-unavailable',
      'Repository workspace on worker worker-a must be an accessible directory',
    ],
    [
      'contract-directory-invalid',
      '.hermes on worker worker-a must be an accessible directory',
    ],
  ] as const)('maps the remote %s exit to an invalid contract', async (mode, message) => {
    const workspace = await createEmptyWorkspace()
    await installFakeRepositorySsh(workspace, path.join(workspace, `${mode}.txt`), mode)

    await expect(loadRepositoryContract('/remote/workspace', 'worker-a')).rejects.toMatchObject({
      code: 'invalid_config',
      message,
    })
  })
})

async function createEmptyWorkspace(): Promise<string> {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'symphony-repository-contract-'))
  temporaryDirectories.push(workspace)
  return workspace
}

async function createWorkspace(lines: Array<string>): Promise<string> {
  const workspace = await createEmptyWorkspace()
  await mkdir(path.join(workspace, '.hermes'), { recursive: true })
  await writeFile(path.join(workspace, '.hermes', 'repository.yaml'), `${lines.join('\n')}\n`, 'utf8')
  return workspace
}

async function installFakeRepositorySsh(
  directory: string,
  capturePath: string,
  mode:
    | 'present'
    | 'missing'
    | 'error'
    | 'workspace-unavailable'
    | 'contract-directory-invalid',
  contents = '',
): Promise<void> {
  const previousSshBin = process.env.SYMPHONY_SSH_BIN
  const previousSshBinArgs = process.env.SYMPHONY_SSH_BIN_ARGS
  const previousCapture = process.env.SYMPHONY_FAKE_REPOSITORY_CAPTURE
  const previousMode = process.env.SYMPHONY_FAKE_REPOSITORY_MODE
  const previousContents = process.env.SYMPHONY_FAKE_REPOSITORY_CONTENTS
  const scriptPath = path.join(directory, `fake-repository-ssh-${mode}.mjs`)

  await writeFile(
    scriptPath,
    [
      "import fs from 'node:fs'",
      'const command = process.argv.at(-1) ?? ""',
      'fs.writeFileSync(process.env.SYMPHONY_FAKE_REPOSITORY_CAPTURE, command, "utf8")',
      'const mode = process.env.SYMPHONY_FAKE_REPOSITORY_MODE',
      'if (mode === "missing") process.exit(44)',
      'if (mode === "workspace-unavailable") process.exit(51)',
      'if (mode === "contract-directory-invalid") process.exit(52)',
      'if (mode === "error") { console.error("remote read failed"); process.exit(17) }',
      'process.stdout.write(Buffer.from(process.env.SYMPHONY_FAKE_REPOSITORY_CONTENTS ?? "", "utf8").toString("base64"))',
    ].join('\n'),
    'utf8',
  )

  process.env.SYMPHONY_SSH_BIN = process.execPath
  process.env.SYMPHONY_SSH_BIN_ARGS = JSON.stringify([scriptPath])
  process.env.SYMPHONY_FAKE_REPOSITORY_CAPTURE = capturePath
  process.env.SYMPHONY_FAKE_REPOSITORY_MODE = mode
  process.env.SYMPHONY_FAKE_REPOSITORY_CONTENTS = contents

  environmentRestorers.push(() => {
    restoreEnv('SYMPHONY_SSH_BIN', previousSshBin)
    restoreEnv('SYMPHONY_SSH_BIN_ARGS', previousSshBinArgs)
    restoreEnv('SYMPHONY_FAKE_REPOSITORY_CAPTURE', previousCapture)
    restoreEnv('SYMPHONY_FAKE_REPOSITORY_MODE', previousMode)
    restoreEnv('SYMPHONY_FAKE_REPOSITORY_CONTENTS', previousContents)
  })
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}
