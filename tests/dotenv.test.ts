import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadDotEnvFile } from '../src/server/symphony/dotenv'

const cleanup: Array<string> = []
const original = process.env.HERMES_DOTENV_TEST

afterEach(async () => {
  if (original === undefined) {
    delete process.env.HERMES_DOTENV_TEST
  } else {
    process.env.HERMES_DOTENV_TEST = original
  }
  await Promise.all(cleanup.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('dotenv loading', () => {
  it('lets the dedicated Hermes env override a repository default', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'symphony-dotenv-'))
    cleanup.push(dir)
    const base = path.join(dir, 'base.env')
    const hermes = path.join(dir, 'hermes.env')
    await writeFile(base, 'HERMES_DOTENV_TEST=base\n', 'utf8')
    await writeFile(hermes, 'HERMES_DOTENV_TEST="hermes"\n', 'utf8')
    delete process.env.HERMES_DOTENV_TEST

    await loadDotEnvFile(base)
    await loadDotEnvFile(hermes, { override: true })

    expect(process.env.HERMES_DOTENV_TEST).toBe('hermes')
  })
})
