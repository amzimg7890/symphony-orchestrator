import { constants as fsConstants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { canonicalJson, sha256Digest } from './canonicalJson'
import { SymphonyError } from './errors'
import { runSshCommand, shellEscape } from './ssh'

export const REPOSITORY_CONTRACT_PATH = '.hermes/repository.yaml' as const
export const REPOSITORY_CONTRACT_MAX_BYTES = 64 * 1024

const repositoryContractDirectory = '.hermes'
const remoteReadTimeoutMs = 10_000
const remoteExit = {
  missing: 44,
  symlink: 45,
  outsideWorkspace: 47,
  notRegularFile: 48,
  read: 49,
  tooLarge: 50,
  workspaceUnavailable: 51,
  contractDirectoryInvalid: 52,
} as const

export type RepositoryCapabilityV1 = {
  id: string
  version?: string
  digest?: string
}

export type RepositoryVerifierV1 = {
  id: string
  run: string
}

export type RepositoryContractV1 = {
  api_version: 'hermes/v1'
  context: Array<string>
  capabilities: Array<RepositoryCapabilityV1>
  verifiers: Array<RepositoryVerifierV1>
  policies: Record<string, unknown>
}

export type ResolvedRepositoryContractV1 = {
  source:
    | { kind: 'file'; path: typeof REPOSITORY_CONTRACT_PATH }
    | { kind: 'implicit'; path: null }
  contract: RepositoryContractV1
  digest: string
}

export async function loadRepositoryContract(
  workspacePath: string,
  workerHost: string | null = null,
): Promise<ResolvedRepositoryContractV1> {
  const contents = workerHost
    ? await readRemoteRepositoryContract(workspacePath, workerHost)
    : await readLocalRepositoryContract(workspacePath)

  if (contents === null) {
    return implicitRepositoryContract()
  }

  let parsed: unknown
  try {
    parsed = YAML.parse(contents)
  } catch (error) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} is not valid YAML`, error)
  }

  const contract = normalizeRepositoryContract(parsed)
  return {
    source: { kind: 'file', path: REPOSITORY_CONTRACT_PATH },
    contract,
    digest: sha256Digest(contract),
  }
}

export function parseResolvedRepositoryContractV1(
  value: unknown,
): ResolvedRepositoryContractV1 {
  if (!isRecord(value)) {
    throw invalidContract('Resolved repository contract must be a map/object')
  }

  assertKnownKeys(value, ['source', 'contract', 'digest'], 'resolved contract')

  if (!isRecord(value.source)) {
    throw invalidContract('Resolved repository contract source must be a map/object')
  }
  assertKnownKeys(value.source, ['kind', 'path'], 'resolved contract source')

  const source = value.source.kind === 'file' && value.source.path === REPOSITORY_CONTRACT_PATH
    ? { kind: 'file' as const, path: REPOSITORY_CONTRACT_PATH }
    : value.source.kind === 'implicit' && value.source.path === null
      ? { kind: 'implicit' as const, path: null }
      : null
  if (!source) {
    throw invalidContract(
      `Resolved repository contract source must be either {kind: "file", path: "${REPOSITORY_CONTRACT_PATH}"} or {kind: "implicit", path: null}`,
    )
  }

  const contract = normalizeRepositoryContract(value.contract)
  const digest = requiredString(value.digest, 'resolved contract digest')
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw invalidContract('Resolved repository contract digest must be a lowercase sha256 digest')
  }

  const expectedDigest = sha256Digest(contract)
  if (digest !== expectedDigest) {
    throw invalidContract('Resolved repository contract digest does not match its normalized contract')
  }

  return { source, contract, digest }
}

async function readLocalRepositoryContract(workspacePath: string): Promise<string | null> {
  let realWorkspacePath: string
  try {
    realWorkspacePath = await realpath(workspacePath)
  } catch (error) {
    throw invalidContract(`Unable to inspect repository workspace ${workspacePath}`, error)
  }

  const contractDirectoryPath = path.join(realWorkspacePath, repositoryContractDirectory)
  const contractPath = path.join(realWorkspacePath, REPOSITORY_CONTRACT_PATH)

  const directoryStatus = await localPathStatus(contractDirectoryPath)
  if (directoryStatus === null) {
    return null
  }
  if (directoryStatus.isSymbolicLink()) {
    throw invalidContract(`${repositoryContractDirectory} must not be a symbolic link`)
  }
  if (!directoryStatus.isDirectory()) {
    throw invalidContract(`${repositoryContractDirectory} must be a directory`)
  }

  const contractStatus = await localPathStatus(contractPath)
  if (contractStatus === null) {
    return null
  }
  if (contractStatus.isSymbolicLink()) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} must not be a symbolic link`)
  }
  if (!contractStatus.isFile()) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} must be a regular file`)
  }

  let resolvedContractPath: string
  try {
    resolvedContractPath = await realpath(contractPath)
  } catch (error) {
    throw invalidContract(`Unable to resolve ${REPOSITORY_CONTRACT_PATH}`, error)
  }

  if (!pathIsInside(realWorkspacePath, resolvedContractPath)) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} must resolve inside the repository workspace`)
  }

  let fileHandle: Awaited<ReturnType<typeof open>>
  try {
    const noFollow = fsConstants.O_NOFOLLOW
    fileHandle = await open(
      resolvedContractPath,
      noFollow === undefined ? 'r' : fsConstants.O_RDONLY | noFollow,
    )
  } catch (error) {
    throw invalidContract(`Unable to open ${REPOSITORY_CONTRACT_PATH}`, error)
  }

  try {
    const status = await fileHandle.stat()
    if (!status.isFile()) {
      throw invalidContract(`${REPOSITORY_CONTRACT_PATH} must be a regular file`)
    }
    if (status.size > REPOSITORY_CONTRACT_MAX_BYTES) {
      throw contractTooLarge()
    }

    const contents = await readBoundedFile(fileHandle)
    return decodeUtf8(contents)
  } catch (error) {
    if (error instanceof SymphonyError) {
      throw error
    }
    throw invalidContract(`Unable to read ${REPOSITORY_CONTRACT_PATH}`, error)
  } finally {
    await fileHandle.close()
  }
}

async function readRemoteRepositoryContract(
  workspacePath: string,
  workerHost: string,
): Promise<string | null> {
  let result
  try {
    result = await runSshCommand(
      workerHost,
      remoteRepositoryContractReadCommand(workspacePath),
      remoteReadTimeoutMs,
    )
  } catch (error) {
    throw invalidContract(
      `Unable to read ${REPOSITORY_CONTRACT_PATH} from worker ${workerHost}`,
      error,
    )
  }

  if (result.exit_code === remoteExit.missing && !result.timed_out) {
    return null
  }
  if (result.timed_out) {
    throw invalidContract(
      `Timed out reading ${REPOSITORY_CONTRACT_PATH} from worker ${workerHost}`,
    )
  }
  if (result.exit_code !== 0) {
    throw remoteContractError(workerHost, result.exit_code, result.stderr)
  }

  let contents: Buffer
  try {
    contents = decodeBase64(result.stdout)
  } catch (error) {
    throw invalidContract(
      `Worker ${workerHost} returned invalid repository contract data`,
      error,
    )
  }

  if (contents.byteLength > REPOSITORY_CONTRACT_MAX_BYTES) {
    throw contractTooLarge()
  }

  return decodeUtf8(contents)
}

function remoteRepositoryContractReadCommand(workspacePath: string): string {
  const workspace = shellEscape(workspacePath)
  return [
    ': "__HERMES_REPOSITORY_CONTRACT_V1__"',
    'set -o pipefail',
    `workspace=${workspace}`,
    `contract_dir="$workspace/${repositoryContractDirectory}"`,
    'contract="$contract_dir/repository.yaml"',
    `if [ ! -d "$workspace" ] || [ ! -x "$workspace" ]; then exit ${remoteExit.workspaceUnavailable}; fi`,
    `workspace_real=$(cd -- "$workspace" && pwd -P) || exit ${remoteExit.workspaceUnavailable}`,
    `if [ -L "$contract_dir" ]; then exit ${remoteExit.symlink}; fi`,
    `if [ ! -e "$contract_dir" ]; then exit ${remoteExit.missing}; fi`,
    `if [ ! -d "$contract_dir" ] || [ ! -x "$contract_dir" ]; then exit ${remoteExit.contractDirectoryInvalid}; fi`,
    `contract_dir_real=$(cd -- "$contract_dir" && pwd -P) || exit ${remoteExit.contractDirectoryInvalid}`,
    `case "$contract_dir_real/" in "$workspace_real/"*) ;; *) exit ${remoteExit.outsideWorkspace} ;; esac`,
    `if [ -L "$contract" ]; then exit ${remoteExit.symlink}; fi`,
    `if [ ! -e "$contract" ]; then exit ${remoteExit.missing}; fi`,
    `if [ ! -f "$contract" ]; then exit ${remoteExit.notRegularFile}; fi`,
    `size=$(wc -c < "$contract") || exit ${remoteExit.read}`,
    `case "$size" in ''|*[!0-9]*) exit ${remoteExit.read} ;; esac`,
    `if [ "$size" -gt ${REPOSITORY_CONTRACT_MAX_BYTES} ]; then exit ${remoteExit.tooLarge}; fi`,
    `head -c ${REPOSITORY_CONTRACT_MAX_BYTES + 1} -- "$contract" | base64 || exit ${remoteExit.read}`,
  ].join('\n')
}

function remoteContractError(workerHost: string, exitCode: number | null, stderr: string): SymphonyError {
  switch (exitCode) {
    case remoteExit.symlink:
      return invalidContract(`${REPOSITORY_CONTRACT_PATH} on worker ${workerHost} must not use symbolic links`)
    case remoteExit.outsideWorkspace:
      return invalidContract(`${REPOSITORY_CONTRACT_PATH} on worker ${workerHost} resolves outside the repository workspace`)
    case remoteExit.notRegularFile:
      return invalidContract(`${REPOSITORY_CONTRACT_PATH} on worker ${workerHost} must be a regular file`)
    case remoteExit.tooLarge:
      return contractTooLarge()
    case remoteExit.workspaceUnavailable:
      return invalidContract(
        `Repository workspace on worker ${workerHost} must be an accessible directory`,
      )
    case remoteExit.contractDirectoryInvalid:
      return invalidContract(
        `${repositoryContractDirectory} on worker ${workerHost} must be an accessible directory`,
      )
    default: {
      const detail = stderr.trim().replace(/\s+/g, ' ').slice(0, 512)
      return invalidContract(
        `Unable to read ${REPOSITORY_CONTRACT_PATH} from worker ${workerHost} (exit_code=${exitCode ?? 'null'}${detail ? `, stderr=${detail}` : ''})`,
      )
    }
  }
}

async function localPathStatus(filePath: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(filePath)
  } catch (error) {
    if (isMissingFileError(error)) {
      return null
    }
    throw invalidContract(`Unable to inspect ${REPOSITORY_CONTRACT_PATH}`, error)
  }
}

async function readBoundedFile(fileHandle: Awaited<ReturnType<typeof open>>): Promise<Buffer> {
  const buffer = Buffer.alloc(REPOSITORY_CONTRACT_MAX_BYTES + 1)
  let offset = 0

  while (offset < buffer.byteLength) {
    const { bytesRead } = await fileHandle.read(buffer, offset, buffer.byteLength - offset, offset)
    if (bytesRead === 0) {
      break
    }
    offset += bytesRead
  }

  if (offset > REPOSITORY_CONTRACT_MAX_BYTES) {
    throw contractTooLarge()
  }

  return buffer.subarray(0, offset)
}

function decodeUtf8(contents: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(contents)
  } catch (error) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} must be valid UTF-8`, error)
  }
}

function decodeBase64(value: string): Buffer {
  const encoded = value.replace(/\s+/g, '')
  if (encoded.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new TypeError('Invalid base64 payload')
  }

  const decoded = Buffer.from(encoded, 'base64')
  if (decoded.toString('base64') !== encoded) {
    throw new TypeError('Non-canonical base64 payload')
  }

  return decoded
}

function pathIsInside(workspacePath: string, candidatePath: string): boolean {
  const relativePath = path.relative(workspacePath, candidatePath)
  return relativePath !== '' && !relativePath.startsWith(`..${path.sep}`) && relativePath !== '..' && !path.isAbsolute(relativePath)
}

function contractTooLarge(): SymphonyError {
  return invalidContract(
    `${REPOSITORY_CONTRACT_PATH} exceeds the ${REPOSITORY_CONTRACT_MAX_BYTES}-byte limit`,
  )
}

function implicitRepositoryContract(): ResolvedRepositoryContractV1 {
  const contract = emptyRepositoryContract()
  return {
    source: { kind: 'implicit', path: null },
    contract,
    digest: sha256Digest(contract),
  }
}

function emptyRepositoryContract(): RepositoryContractV1 {
  return {
    api_version: 'hermes/v1',
    context: [],
    capabilities: [],
    verifiers: [],
    policies: {},
  }
}

function normalizeRepositoryContract(value: unknown): RepositoryContractV1 {
  if (!isRecord(value)) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} must decode to a map/object`)
  }

  if (value.api_version !== 'hermes/v1') {
    throw invalidContract(
      `${REPOSITORY_CONTRACT_PATH} api_version must be exactly "hermes/v1"`,
    )
  }

  assertKnownKeys(value, ['api_version', 'context', 'capabilities', 'verifiers', 'policies'], 'top level')

  return {
    api_version: 'hermes/v1',
    context: normalizeContext(value.context),
    capabilities: normalizeCapabilities(value.capabilities),
    verifiers: normalizeVerifiers(value.verifiers),
    policies: normalizePolicies(value.policies),
  }
}

function normalizeContext(value: unknown): Array<string> {
  const entries = optionalArray(value, 'context')

  return entries.map((entry, index) => {
    const contextPath = requiredString(entry, `context[${index}]`)
    const portablePath = contextPath.replaceAll('\\', '/')

    if (path.posix.isAbsolute(portablePath) || path.win32.isAbsolute(contextPath)) {
      throw invalidContract(
        `${REPOSITORY_CONTRACT_PATH} context[${index}] must be a relative path inside the repository`,
      )
    }

    const normalizedPath = path.posix.normalize(portablePath)
    if (normalizedPath === '..' || normalizedPath.startsWith('../')) {
      throw invalidContract(
        `${REPOSITORY_CONTRACT_PATH} context[${index}] must not escape the repository`,
      )
    }

    return normalizedPath
  })
}

function normalizeCapabilities(value: unknown): Array<RepositoryCapabilityV1> {
  return optionalArray(value, 'capabilities').map((entry, index) => {
    if (!isRecord(entry)) {
      throw invalidContract(`${REPOSITORY_CONTRACT_PATH} capabilities[${index}] must be a map/object`)
    }

    assertKnownKeys(entry, ['id', 'version', 'digest'], `capabilities[${index}]`)

    return {
      id: requiredString(entry.id, `capabilities[${index}].id`),
      ...optionalStringProperty(entry, 'version', `capabilities[${index}].version`),
      ...optionalStringProperty(entry, 'digest', `capabilities[${index}].digest`),
    }
  })
}

function normalizeVerifiers(value: unknown): Array<RepositoryVerifierV1> {
  return optionalArray(value, 'verifiers').map((entry, index) => {
    if (!isRecord(entry)) {
      throw invalidContract(`${REPOSITORY_CONTRACT_PATH} verifiers[${index}] must be a map/object`)
    }

    assertKnownKeys(entry, ['id', 'run'], `verifiers[${index}]`)

    return {
      id: requiredString(entry.id, `verifiers[${index}].id`),
      run: requiredString(entry.run, `verifiers[${index}].run`),
    }
  })
}

function normalizePolicies(value: unknown): Record<string, unknown> {
  if (value === undefined) {
    return {}
  }

  if (!isRecord(value)) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} policies must be a map/object`)
  }

  try {
    canonicalJson(value)
  } catch (error) {
    throw invalidContract(
      `${REPOSITORY_CONTRACT_PATH} policies must contain only finite, acyclic JSON-compatible values`,
      error,
    )
  }

  return value
}

function assertKnownKeys(
  value: Record<string, unknown>,
  allowedKeys: Array<string>,
  location: string,
): void {
  const allowed = new Set(allowedKeys)
  const unknownKeys = Object.keys(value).filter((key) => !allowed.has(key))
  if (unknownKeys.length > 0) {
    throw invalidContract(
      `${REPOSITORY_CONTRACT_PATH} ${location} contains unknown key(s): ${unknownKeys.sort().join(', ')}`,
    )
  }
}

function optionalArray(value: unknown, field: string): Array<unknown> {
  if (value === undefined) {
    return []
  }

  if (!Array.isArray(value)) {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} ${field} must be an array`)
  }

  return value
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalidContract(`${REPOSITORY_CONTRACT_PATH} ${field} must be a non-empty string`)
  }

  return value.trim()
}

function optionalStringProperty(
  value: Record<string, unknown>,
  property: string,
  field: string,
): Record<string, string> {
  if (value[property] === undefined) {
    return {}
  }

  return { [property]: requiredString(value[property], field) }
}

function invalidContract(message: string, cause?: unknown): SymphonyError {
  return new SymphonyError('invalid_config', message, cause === undefined ? undefined : { cause })
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
