/**
 * Sends a client's data export again, from today's data, with a new 30-day
 * link (the old link stops working). For when the client calls because the
 * link expired or the email went missing, or for a client whose sign-in
 * closed before automatic exports existed (the scheduler only catches up 7 days).
 *
 *   npx tsx scripts/send-client-data-export.ts <client email>
 *
 * Runs against the database in .env (PRODUCTION locally): it emails the real
 * client. The address must belong to a client with a contract end date on file.
 */
import 'dotenv/config'
import { findClientForExport, sendClientDataExport } from '../src/services/admin/client-data-export.service.js'
import { pool } from '../src/lib/database.js'

const email = process.argv[2]?.trim()
if (!email) {
  console.error('Usage: npx tsx scripts/send-client-data-export.ts <client email>')
  process.exit(1)
}

try {
  const client = await findClientForExport(email)
  if (!client) {
    console.error(`No client with a contract end date has the email ${email}.`)
    process.exitCode = 1
  } else {
    const result = await sendClientDataExport(client, { force: true })
    console.log(result === 'sent'
      ? `Sent the data export of ${client.company_name ?? email} to ${client.email}.`
      : 'Not sent: another server is building it right now. Try again in a few minutes.')
  }
} catch (err) {
  console.error('Failed:', err instanceof Error ? err.message : err)
  process.exitCode = 1
} finally {
  await pool.end()
}
