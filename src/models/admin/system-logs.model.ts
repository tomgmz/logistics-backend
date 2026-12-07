import { supabase } from '../../lib/supabase.js'
import { GetSystemLogsQuery } from '../../types/system-logs.types.js'
import { readInPages } from '../../lib/read-in-pages.js'
import { searchOrFilters } from '../../lib/paginate.js'
import { readableLogs } from '../../lib/log-text.js'
import { logWindow } from '../../lib/log-retention.js'

/**
 * Reads the system_logs table.
 *
 * This file used to be a copy of audit-logs.model.ts that queried audit_logs,
 * so "system logs" and "audit logs" were two views of one table. It now has
 * storage of its own.
 *
 * Unlike the audit model, this one paginates in the database. System logs are
 * written by machines and grow far faster than audit rows; fetching the whole
 * table to count it stops being viable almost immediately.
 */

// The row's issue status rides along (named FK: the only one between the two).
const LIST_COLUMNS =
  'log_id, log_level, event_type, source, message, metadata, resolved, user_id, timestamp, issue_id, ' +
  'issue:system_log_issues!system_logs_issue_id_fkey ( status, event_count )'

const DEFAULT_LIMIT = 15
const MAX_LIMIT     = 200

// The list and the export share this, so "export what I'm looking at" really
// does export the same filtered, same-ordered rows.
function filteredQuery(
  { issue_id, event_type, log_level, resolved, search, from, to, sort = 'desc', archived = false }: GetSystemLogsQuery,
  options?: { count: 'exact' },
) {
  let q = supabase
    .from('system_logs')
    .select(
      LIST_COLUMNS,
      options,
    )

  // Newer than 3 months on the Logs screens, 3–12 months in the Archive.
  q = logWindow(q, archived)
  if (issue_id)            q = q.eq('issue_id', issue_id)
  if (event_type)          q = q.eq('event_type', event_type)
  if (log_level)           q = q.eq('log_level', log_level)
  if (resolved !== undefined) q = q.eq('resolved', resolved)
  // Whole Manila days (+08:00), both ends included.
  if (from) q = q.gte('timestamp', `${from}T00:00:00+08:00`)
  if (to)   q = q.lte('timestamp', `${to}T23:59:59.999+08:00`)
  // The search box reads "Search source or message": those two, nothing else.
  for (const f of searchOrFilters(search ?? '', ['source', 'message'])) q = q.or(f)

  return q.order('timestamp', { ascending: sort === 'asc' })
}

export async function findAll(query: GetSystemLogsQuery = {}) {
  const page  = Math.max(1, Number(query.page) || 1)
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(query.limit) || DEFAULT_LIMIT))
  const from  = (page - 1) * limit

  const { data, error, count } = await filteredQuery(query, { count: 'exact' })
    .range(from, from + limit - 1)
  if (error) throw error
  return { data: await readableLogs(data ?? [], 'message'), total: count ?? 0, page, limit }
}

export async function findForExport(query: GetSystemLogsQuery, cap: number) {
  const rows = await readInPages(
    // log_id breaks timestamp ties so paging never skips or repeats a row.
    (from, to) => filteredQuery(query).order('log_id').range(from, to),
    cap,
  )
  return readableLogs(rows as Array<Record<string, any>>, 'message')
}

export async function findById(logId: string) {
  const { data, error } = await supabase
    .from('system_logs')
    .select(LIST_COLUMNS)
    .eq('log_id', logId)
    .maybeSingle()

  if (error) throw error
  return data ? (await readableLogs([data], 'message'))[0] : null
}

export async function setResolved(logId: string, resolved: boolean) {
  const { data, error } = await supabase
    .from('system_logs')
    .update({ resolved })
    .eq('log_id', logId)
    .select('log_id, resolved')
    .maybeSingle()

  if (error) throw error
  return data
}

/**
 * Head-only counts: Postgres does the counting and no rows come back. This used
 * to select every row's level and count them in Node, which is exactly what the
 * paginated list above exists to avoid — the scheduler heartbeats alone add
 * ~200 rows a day — and PostgREST's row cap would quietly have made the totals
 * wrong long before it got slow.
 */
async function openIssues() {
  const { count: n, error } = await supabase
    .from('system_log_issues').select('issue_id', { count: 'exact', head: true }).eq('status', 'open')
  if (error) throw error
  return n ?? 0
}

export async function getStats() {
  const count = async (filter?: (q: any) => any) => {
    // The Logs screens' window only; archived rows are not counted.
    let q = logWindow(supabase.from('system_logs').select('log_id', { count: 'exact', head: true }), false)
    if (filter) q = filter(q)
    const { count: n, error } = await q
    if (error) throw error
    return n ?? 0
  }

  const [total, info, warn, error, critical, unresolved] = await Promise.all([
    count(),
    count((q) => q.eq('log_level', 'info')),
    count((q) => q.eq('log_level', 'warn')),
    count((q) => q.eq('log_level', 'error')),
    count((q) => q.eq('log_level', 'critical')),
    openIssues(),
  ])

  return { total, info, warn, error, critical, unresolved }
}
