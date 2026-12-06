/**
 * Deletes everything in the Support module (tickets, replies, chat
 * conversations, messages, read markers). Ticket numbers carry on (never reused: email replies match tickets by number).
 * Saves a JSON snapshot to backups/ first. User request 2026-12-06.
 *
 *   node scripts/purge-support.mjs        # dry run: counts only
 *   node scripts/purge-support.mjs --yes  # snapshot + delete
 *
 * WRITES TO WHATEVER DATABASE_URL POINTS AT, WHICH IS PRODUCTION.
 */
import 'dotenv/config'
import fs from 'node:fs'
import pg from 'pg'

const TABLES = ['support_conversation_reads', 'support_messages', 'support_conversations', 'support_ticket_replies', 'support_tickets']
const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
await db.connect()
const snapshot = {}
for (const t of TABLES) snapshot[t] = (await db.query(`select * from ${t}`)).rows
for (const t of TABLES) console.log(`${t.padEnd(28)} ${snapshot[t].length}`)
if (!process.argv.includes('--yes')) { console.log('\nDry run: nothing deleted.'); await db.end(); process.exit(0) }

fs.mkdirSync('backups', { recursive: true })
const file = `backups/purge-support-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
fs.writeFileSync(file, JSON.stringify(snapshot, null, 2))
console.log(`\nSnapshot: ${file}`)
try {
  await db.query('BEGIN')
  for (const t of TABLES) console.log(`deleted ${t}: ${(await db.query(`delete from ${t}`)).rowCount}`)
  await db.query('COMMIT')
  console.log('Done.')
} catch (err) {
  await db.query('ROLLBACK'); console.error('Failed, rolled back:', err.message); process.exitCode = 1
} finally { await db.end() }
