/**
 * Saves the support ticket tables (and the notifications that point at
 * tickets) to backups/ as JSON, before migration
 * 20261207030000_drop_support_tickets.sql drops them (tickets removed
 * 2026-12-07, user). Read-only.
 *
 *   node scripts/backup-support-tickets.mjs              # DATABASE_URL (.env = PRODUCTION)
 *   node scripts/backup-support-tickets.mjs .env.e2e     # the TEST database
 */
import dotenv from 'dotenv'
import fs from 'node:fs'
import pg from 'pg'

const envFile = process.argv[2]
dotenv.config(envFile ? { path: envFile } : undefined)

const QUERIES = {
  support_tickets:        `select * from public.support_tickets`,
  support_ticket_replies: `select * from public.support_ticket_replies`,
  conversation_ticket_links: `select conversation_id, conversation_number, ticket_id from public.support_conversations where ticket_id is not null`,
  ticket_notifications:   `select * from public.notifications where type like 'support.ticket\_%'`,
}

const db = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } })
await db.connect()
const snapshot = {}
for (const [name, sql] of Object.entries(QUERIES)) {
  try {
    snapshot[name] = (await db.query(sql)).rows
  } catch (e) {
    // Already dropped on this database.
    snapshot[name] = { skipped: e.message }
  }
  console.log(`${name.padEnd(26)} ${Array.isArray(snapshot[name]) ? snapshot[name].length : snapshot[name].skipped}`)
}
await db.end()

fs.mkdirSync('backups', { recursive: true })
const file = `backups/support-tickets-${envFile ? 'test-' : ''}${new Date().toISOString().replace(/[:.]/g, '-')}.json`
fs.writeFileSync(file, JSON.stringify(snapshot, null, 2))
console.log(`Saved ${file}`)
