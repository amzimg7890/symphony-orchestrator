import os from 'node:os'
import path from 'node:path'
import { loadDotEnvFile } from '../src/server/symphony/dotenv'

await loadDotEnvFile(path.resolve(process.cwd(), '.env'))
await loadDotEnvFile(path.join(os.homedir(), '.hermes', '.env'), { override: true })
await import('../src/cli')
