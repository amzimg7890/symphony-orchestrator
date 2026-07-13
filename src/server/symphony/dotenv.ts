import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'

export async function loadDotEnvFile(
  dotEnvPath: string,
  options: { override?: boolean } = {},
): Promise<void> {
  if (!existsSync(dotEnvPath)) {
    return
  }

  const content = await readFile(dotEnvPath, 'utf8')
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!match) {
      continue
    }
    const [, key, rawValue] = match
    if (options.override || process.env[key] === undefined) {
      process.env[key] = unquoteDotEnvValue(rawValue)
    }
  }
}

function unquoteDotEnvValue(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}
