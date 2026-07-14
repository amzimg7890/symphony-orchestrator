import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { link, lstat, mkdir, open, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'
import { canonicalJson, sha256Digest } from './canonicalJson'
import { SymphonyError } from './errors'
import {
  loadRepositoryContract,
  parseResolvedRepositoryContractV1,
  type ResolvedRepositoryContractV1,
} from './repositoryContract'
import type { EffectiveConfig, Issue, Workspace } from './types'

const PIN_SCHEMA_VERSION = 'hermes.repository-contract-pin/v1' as const
const PIN_STATE_DIRECTORY = '.hermes-state'
const PIN_DIRECTORY = 'repository-contract-pins'
export const REPOSITORY_CONTRACT_PIN_MAX_BYTES = 256 * 1024

type RepositoryContractPinBindingV1 = {
  workflow_path: string
  tracker: {
    kind: EffectiveConfig['tracker']['kind']
    repository: string | null
    project_slug: string
  }
  issue: {
    id: string
    identifier: string
  }
}

type RepositoryContractPinV1 = {
  schema_version: typeof PIN_SCHEMA_VERSION
  binding: RepositoryContractPinBindingV1
  repository_contract: ResolvedRepositoryContractV1
}

type LoadOrCreateRepositoryContractPinInput = {
  config: EffectiveConfig
  issue: Issue
  workspace: Workspace
  worker_host?: string | null
}

type RemoveRepositoryContractPinInput = {
  config: EffectiveConfig
  issue: Issue
}

export function repositoryContractPinPath(config: EffectiveConfig, issue: Issue): string {
  const digest = sha256Digest(repositoryContractPinBinding(config, issue)).slice('sha256:'.length)
  return path.join(repositoryContractPinDirectory(config), `${digest}.json`)
}

export async function loadOrCreateRepositoryContractPin(
  input: LoadOrCreateRepositoryContractPinInput,
): Promise<ResolvedRepositoryContractV1> {
  try {
    const binding = repositoryContractPinBinding(input.config, input.issue)
    const pinPath = repositoryContractPinPath(input.config, input.issue)
    const safety = await preparePinDirectory(
      input.config,
      input.workspace,
      input.worker_host ?? null,
    )
    const existing = await readRepositoryContractPin(pinPath, binding, safety)
    if (existing) {
      return existing
    }

    const repositoryContract = await loadRepositoryContract(
      input.workspace.path,
      input.worker_host ?? null,
    )
    const pin: RepositoryContractPinV1 = {
      schema_version: PIN_SCHEMA_VERSION,
      binding,
      repository_contract: repositoryContract,
    }
    const serialized = `${canonicalJson(pin)}\n`
    if (Buffer.byteLength(serialized, 'utf8') > REPOSITORY_CONTRACT_PIN_MAX_BYTES) {
      throw invalidPin(`serialized value exceeds the ${REPOSITORY_CONTRACT_PIN_MAX_BYTES}-byte limit`)
    }

    await publishRepositoryContractPin(pinPath, serialized)
    const winner = await readRepositoryContractPin(pinPath, binding, safety)
    if (!winner) {
      throw invalidPin('atomic publication completed without a readable winner')
    }
    return winner
  } catch (error) {
    if (error instanceof SymphonyError) {
      throw error
    }
    throw invalidPin('could not be loaded or created', error)
  }
}

export async function removeRepositoryContractPin(
  input: RemoveRepositoryContractPinInput,
): Promise<void> {
  try {
    if (!await pinDirectoriesExist(input.config)) {
      return
    }

    const pinPath = repositoryContractPinPath(input.config, input.issue)
    const status = await pathStatus(pinPath)
    if (!status) {
      return
    }
    if (status.isSymbolicLink()) {
      throw invalidPin('must not be removed through a symbolic link')
    }
    if (!status.isFile()) {
      throw invalidPin('must be a regular file before removal')
    }

    try {
      await unlink(pinPath)
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error
      }
    }
  } catch (error) {
    if (error instanceof SymphonyError) {
      throw error
    }
    throw invalidPin('could not be removed', error)
  }
}

function repositoryContractPinBinding(
  config: EffectiveConfig,
  issue: Issue,
): RepositoryContractPinBindingV1 {
  return {
    workflow_path: path.resolve(config.workflow_path),
    tracker: {
      kind: config.tracker.kind,
      repository: config.tracker.repository,
      project_slug: config.tracker.project_slug,
    },
    issue: {
      id: issue.id,
      identifier: issue.identifier,
    },
  }
}

function repositoryContractPinDirectory(config: EffectiveConfig): string {
  return path.join(path.resolve(config.logging.root), PIN_STATE_DIRECTORY, PIN_DIRECTORY)
}

async function preparePinDirectory(
  config: EffectiveConfig,
  workspace: Workspace,
  workerHost: string | null,
): Promise<{ pin_directory: string; workspace: string } | null> {
  const loggingRoot = path.resolve(config.logging.root)
  const stateDirectory = path.join(loggingRoot, PIN_STATE_DIRECTORY)
  const pinDirectory = path.join(stateDirectory, PIN_DIRECTORY)

  if (!workerHost) {
    const workspacePath = await realpath(workspace.path)
    const prospectivePinDirectory = await canonicalizeProspectivePath(pinDirectory)
    assertOutsideWorkspace(prospectivePinDirectory, workspacePath)
  }

  await mkdir(loggingRoot, { recursive: true, mode: 0o700 })
  await assertSecureDirectory(loggingRoot)
  await mkdir(stateDirectory, { mode: 0o700 }).catch(ignoreExistingDirectory)
  await assertSecureDirectory(stateDirectory)
  await mkdir(pinDirectory, { mode: 0o700 }).catch(ignoreExistingDirectory)
  await assertSecureDirectory(pinDirectory)

  if (workerHost) {
    return null
  }

  const [canonicalPinDirectory, canonicalWorkspace] = await Promise.all([
    realpath(pinDirectory),
    realpath(workspace.path),
  ])
  assertOutsideWorkspace(canonicalPinDirectory, canonicalWorkspace)
  return { pin_directory: canonicalPinDirectory, workspace: canonicalWorkspace }
}

async function readRepositoryContractPin(
  pinPath: string,
  expectedBinding: RepositoryContractPinBindingV1,
  safety: { pin_directory: string; workspace: string } | null,
): Promise<ResolvedRepositoryContractV1 | null> {
  const initialStatus = await pathStatus(pinPath)
  if (!initialStatus) {
    return null
  }
  if (initialStatus.isSymbolicLink()) {
    throw invalidPin('must not be a symbolic link')
  }
  if (!initialStatus.isFile()) {
    throw invalidPin('must be a regular file')
  }

  const noFollow = fsConstants.O_NOFOLLOW ?? 0
  const fileHandle = await open(pinPath, fsConstants.O_RDONLY | noFollow)
  try {
    const status = await fileHandle.stat()
    if (!status.isFile()) {
      throw invalidPin('must remain a regular file while open')
    }
    if (status.dev !== initialStatus.dev || status.ino !== initialStatus.ino) {
      throw invalidPin('changed while being opened')
    }
    if (process.platform !== 'win32' && (status.mode & 0o777) !== 0o600) {
      throw invalidPin('must have mode 0600')
    }
    if (status.size > REPOSITORY_CONTRACT_PIN_MAX_BYTES) {
      throw invalidPin(`exceeds the ${REPOSITORY_CONTRACT_PIN_MAX_BYTES}-byte limit`)
    }

    if (safety) {
      const canonicalPinPath = await realpath(pinPath)
      assertOutsideWorkspace(canonicalPinPath, safety.workspace)
      if (!pathIsInside(safety.pin_directory, canonicalPinPath)) {
        throw invalidPin('must resolve inside the controller pin directory')
      }
    }

    const contents = await readBoundedPin(fileHandle)
    return parseRepositoryContractPin(contents, expectedBinding)
  } finally {
    await fileHandle.close()
  }
}

function parseRepositoryContractPin(
  contents: Buffer,
  expectedBinding: RepositoryContractPinBindingV1,
): ResolvedRepositoryContractV1 {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(contents))
  } catch (error) {
    throw invalidPin('must contain valid UTF-8 JSON', error)
  }

  if (!isRecord(value)) {
    throw invalidPin('must decode to a map/object')
  }
  assertKnownKeys(value, ['schema_version', 'binding', 'repository_contract'])
  if (value.schema_version !== PIN_SCHEMA_VERSION) {
    throw invalidPin(`schema_version must be exactly "${PIN_SCHEMA_VERSION}"`)
  }
  if (!isRecord(value.binding)) {
    throw invalidPin('binding must be a map/object')
  }
  try {
    if (canonicalJson(value.binding) !== canonicalJson(expectedBinding)) {
      throw invalidPin('binding does not match the requested task')
    }
  } catch (error) {
    if (error instanceof SymphonyError) {
      throw error
    }
    throw invalidPin('binding must contain only JSON-compatible values', error)
  }

  try {
    return parseResolvedRepositoryContractV1(value.repository_contract)
  } catch (error) {
    throw invalidPin(
      `contains an invalid repository contract${error instanceof Error ? `: ${error.message}` : ''}`,
      error,
    )
  }
}

async function publishRepositoryContractPin(pinPath: string, serialized: string): Promise<void> {
  const temporaryPath = path.join(
    path.dirname(pinPath),
    `.${path.basename(pinPath)}.${process.pid}.${randomUUID()}.tmp`,
  )
  let fileHandle: Awaited<ReturnType<typeof open>> | null = null

  try {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0
    fileHandle = await open(
      temporaryPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
      0o600,
    )
    await fileHandle.writeFile(serialized, 'utf8')
    await fileHandle.chmod(0o600)
    await fileHandle.sync()
    await fileHandle.close()
    fileHandle = null

    try {
      await link(temporaryPath, pinPath)
      await syncDirectory(path.dirname(pinPath))
    } catch (error) {
      if (!isAlreadyExistsError(error)) {
        throw error
      }
    }
  } finally {
    await fileHandle?.close().catch(() => undefined)
    await unlink(temporaryPath).catch((error) => {
      if (!isMissingPathError(error)) {
        throw error
      }
    })
  }
}

async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') {
    return
  }

  const directoryHandle = await open(directory, 'r')
  try {
    await directoryHandle.sync()
  } catch (error) {
    if (!isUnsupportedDirectorySyncError(error)) {
      throw error
    }
  } finally {
    await directoryHandle.close()
  }
}

async function readBoundedPin(fileHandle: Awaited<ReturnType<typeof open>>): Promise<Buffer> {
  const buffer = Buffer.alloc(REPOSITORY_CONTRACT_PIN_MAX_BYTES + 1)
  let offset = 0
  while (offset < buffer.byteLength) {
    const { bytesRead } = await fileHandle.read(buffer, offset, buffer.byteLength - offset, offset)
    if (bytesRead === 0) {
      break
    }
    offset += bytesRead
  }
  if (offset > REPOSITORY_CONTRACT_PIN_MAX_BYTES) {
    throw invalidPin(`exceeds the ${REPOSITORY_CONTRACT_PIN_MAX_BYTES}-byte limit`)
  }
  return buffer.subarray(0, offset)
}

async function pinDirectoriesExist(config: EffectiveConfig): Promise<boolean> {
  for (const directory of [
    path.resolve(config.logging.root),
    path.join(path.resolve(config.logging.root), PIN_STATE_DIRECTORY),
    repositoryContractPinDirectory(config),
  ]) {
    const status = await pathStatus(directory)
    if (!status) {
      return false
    }
    if (status.isSymbolicLink()) {
      throw invalidPin(`directory ${directory} must not be a symbolic link`)
    }
    if (!status.isDirectory()) {
      throw invalidPin(`directory ${directory} must be a directory`)
    }
  }
  return true
}

async function assertSecureDirectory(directory: string): Promise<void> {
  const status = await lstat(directory)
  if (status.isSymbolicLink()) {
    throw invalidPin(`directory ${directory} must not be a symbolic link`)
  }
  if (!status.isDirectory()) {
    throw invalidPin(`directory ${directory} must be a directory`)
  }
}

async function canonicalizeProspectivePath(inputPath: string): Promise<string> {
  let candidate = path.resolve(inputPath)
  const missingSegments: Array<string> = []
  while (true) {
    try {
      return path.join(await realpath(candidate), ...missingSegments.reverse())
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error
      }
      const parent = path.dirname(candidate)
      if (parent === candidate) {
        throw error
      }
      missingSegments.push(path.basename(candidate))
      candidate = parent
    }
  }
}

function assertOutsideWorkspace(candidatePath: string, workspacePath: string): void {
  if (pathsEqual(candidatePath, workspacePath) || pathIsInside(workspacePath, candidatePath)) {
    throw invalidPin('directory must not be inside the worker-writable repository workspace')
  }
}

function pathsEqual(first: string, second: string): boolean {
  return path.relative(first, second) === ''
}

function pathIsInside(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
}

async function pathStatus(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(filePath)
  } catch (error) {
    if (isMissingPathError(error)) {
      return null
    }
    throw error
  }
}

function ignoreExistingDirectory(error: unknown): void {
  if (!isAlreadyExistsError(error)) {
    throw error
  }
}

function assertKnownKeys(value: Record<string, unknown>, allowedKeys: Array<string>): void {
  const allowed = new Set(allowedKeys)
  const unknown = Object.keys(value).filter((key) => !allowed.has(key)).sort()
  if (unknown.length > 0) {
    throw invalidPin(`contains unknown key(s): ${unknown.join(', ')}`)
  }
}

function invalidPin(message: string, cause?: unknown): SymphonyError {
  return new SymphonyError(
    'invalid_config',
    `Repository contract pin ${message}`,
    cause === undefined ? undefined : { cause },
  )
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'EEXIST'
}

function isUnsupportedDirectorySyncError(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP'].includes(String(error.code))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
