/**
 * How long logs are kept (user 2026-12-07; PCI DSS 10.5.1: 12 months, the
 * latest 3 immediately available).
 *
 *   audit_logs, system_logs   0–3 months: Logs screens · 3–12 months: Archive · then deleted
 *   system_logs at level info deleted at 3 months (heartbeats, never archived)
 *   login_history             deleted at 3 months
 *
 * The archive is a time window over the same table (see the migration
 * 20261207020000_log_retention.sql), so the screens and the purge must use the
 * same cut-offs: both come from here.
 */
export const LOG_LIVE_MONTHS = 3
export const LOG_KEEP_MONTHS = 12

/** `months` calendar months before `now` (31 May − 3 months rolls to 3 March). */
function monthsBefore(months: number, now: Date): Date {
  const d = new Date(now)
  d.setUTCMonth(d.getUTCMonth() - months)
  return d
}

/** Rows older than this have left the Logs screens for the Archive. */
export function logLiveCutoff(now: Date = new Date()): string {
  return monthsBefore(LOG_LIVE_MONTHS, now).toISOString()
}

/** Rows older than this are deleted. */
export function logKeepCutoff(now: Date = new Date()): string {
  return monthsBefore(LOG_KEEP_MONTHS, now).toISOString()
}

interface TimeFilterable<Q> {
  gte(column: string, value: string): Q
  lt(column: string, value: string): Q
}

/**
 * Narrows a log read to the Logs screens' window (`archived` false) or the
 * Archive's (true). The archive also stops at the keep cut-off, so a row due
 * for deletion is not shown in the hours before the daily purge reaches it.
 */
export function logWindow<Q extends TimeFilterable<Q>>(q: Q, archived: boolean, column = 'timestamp'): Q {
  const live = logLiveCutoff()
  return archived
    ? q.lt(column, live).gte(column, logKeepCutoff())
    : q.gte(column, live)
}
