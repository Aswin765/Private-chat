// Creates two approved test users and a refresh token for each, directly in the test database.
// The browser then signs in through the real /api/auth/refresh flow.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const dbPath = resolve(dirname(fileURLToPath(import.meta.url)), '.tmp', 'privatechat-dev.db')

// EF Core's SQLite formats: upper-case GUID text and "yyyy-MM-dd HH:mm:ss.fffffff" dates.
const guid = () => randomUUID().toUpperCase()
const date = (d) => d.toISOString().replace('T', ' ').replace('Z', '0000')

export function seedUsers(people) {
  const db = new DatabaseSync(dbPath)
  const hasTables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'Users'").get().n > 0
  if (!hasTables) {
    db.close()
    throw new Error('The test API is not using the throw-away SQLite database in tests/e2e/.tmp – refusing to continue.')
  }
  const now = new Date()
  const out = {}
  for (const { key, name, email } of people) {
    const id = guid()
    db.prepare(
      'INSERT INTO Users (Id, Email, GoogleSubject, Name, PictureUrl, PublicKey, PublicKeyUpdatedAt, CreatedAt, LastSeenAt) VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?)',
    ).run(id, email, `e2e-${key}`, name, date(now), date(now))

    const refreshToken = randomBytes(32).toString('base64url')
    const hash = createHash('sha256').update(refreshToken).digest('hex').toUpperCase()
    db.prepare('INSERT INTO RefreshTokens (Id, UserId, TokenHash, FamilyId, ExpiresAt, CreatedAt, RevokedAt) VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
      guid(),
      id,
      hash,
      guid(),
      date(new Date(now.getTime() + 86400_000)),
      date(now),
    )
    out[key] = { id: id.toLowerCase(), name, email, refreshToken }
  }
  db.close()
  return out
}
