import { supabase } from './supabase.js'
import { conflict } from './http-error.js'

/**
 * One client account per company (user 2026-12-01): a company name may not be
 * used by two client accounts that are not archived.
 *
 * Names are compared ignoring letter case and extra spaces, so "ABC Foods",
 * "abc foods" and " ABC  Foods " are the same company. An archived client does
 * not hold its name (a company can be signed up again), but restoring it is
 * refused while another client uses the name.
 *
 * `exceptUserId` is the account being edited, which may keep its own name.
 */
export function normalizeCompanyName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

export async function assertCompanyNameAvailable(
  name: string | null | undefined,
  exceptUserId?: string | null,
): Promise<void> {
  const wanted = name ? normalizeCompanyName(name) : ''
  if (!wanted) return

  let query = supabase
    .from('users')
    .select('user_id, clients(company_name)')
    .eq('role', 'client')
    .neq('status', 'archived')
  if (exceptUserId) query = query.neq('user_id', exceptUserId)

  const { data, error } = await query
  if (error) throw error

  for (const row of (data ?? []) as Array<{ clients: { company_name: string | null }[] | { company_name: string | null } | null }>) {
    const clients = Array.isArray(row.clients) ? row.clients : row.clients ? [row.clients] : []
    if (clients.some((c) => c.company_name && normalizeCompanyName(c.company_name) === wanted)) {
      throw conflict('Another client account already uses this company name.')
    }
  }
}
