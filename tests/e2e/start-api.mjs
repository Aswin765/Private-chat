// Starts the API for end-to-end tests on a fresh SQLite database in tests/e2e/.tmp.
// Test users are seeded by the tests themselves (see seed.mjs) – no Google sign-in needed.
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const tmp = resolve(here, '.tmp')
rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })

// Build, then run the compiled API from .tmp so its SQLite file is created there
// (`dotnet run` would switch to the project folder instead).
const project = resolve(here, '../../PrivateChat.API')
const build = spawnSync('dotnet', ['build', project, '-nologo', '-v', 'q'], { stdio: 'inherit' })
if (build.status !== 0) process.exit(build.status ?? 1)

const api = spawn('dotnet', [resolve(project, 'bin/Debug/net10.0/PrivateChat.API.dll')], {
  cwd: tmp,
  stdio: 'inherit',
  env: {
    ...process.env,
    ASPNETCORE_ENVIRONMENT: 'Development',
    ASPNETCORE_URLS: 'http://localhost:5099',
    // SAFETY: Development mode also loads your user-secrets, which may contain the real (Neon)
    // DATABASE_URL. Environment variables override them; a blank value makes the API use the
    // throw-away SQLite file in .tmp instead. Never point tests at a real database.
    DATABASE_URL: ' ',
    ConnectionStrings__Default: ' ',
    Jwt__Key: 'e2e-test-key-0123456789-abcdefghijklmnopqrstuvwxyz',
    Auth__GoogleClientId: 'e2e-not-used.apps.googleusercontent.com',
    Auth__AllowedEmails: 'alice@e2e.test,bob@e2e.test,carol@e2e.test,dave@e2e.test',
    Cors__AllowedOrigins: 'http://localhost:5173',
    // All test browsers share one IP; the default 20 sign-ins a minute trips mid-run ("Too Many Requests").
    RateLimit__AuthPerMinute: '1000',
  },
})
const stop = () => api.kill()
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
api.on('exit', (code) => process.exit(code ?? 0))
