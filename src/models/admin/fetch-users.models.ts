import { supabase } from '../../lib/supabase.js'
import { searchOrFilters } from '../../lib/paginate.js'
import {
  GetUsersQuery,
  GetUsersResult,
  UserListItem,
  UserListItemRaw,
  UserStatsResult,
} from '../../types/fetch-user.types.js'

const ROLE_MAP: Record<string, string> = {
  'clients':           'client',
  'drivers':           'driver',
  'general-managers':  'general_manager',
  'fleet-admins':      'fleet_manager',
  'operations-admins': 'operations_manager',
  'it-admins':         'it_admin',
}

export async function findAllUsers(query: GetUsersQuery): Promise<GetUsersResult> {
  const roleFilters = query.role
    ? query.role.split(',').map((r) => ROLE_MAP[r.trim()] ?? r.trim())
    : null

  let q = supabase
    .from('users')
    .select(
      `
      user_id,
      first_name,
      last_name,
      middle_name,
      suffix,
      email,
      phone,
      role,
      status,
      investigation_locked_at,
      investigation_reason,
      created_at,
      updated_at,
      last_login_at,
      clients (
        client_id,
        company_name,
        billing_address,
        landline,
        contract_valid_until
      ),
      drivers (
        driver_id,
        license_number,
        license_expiry,
        status,
        is_external,
        vendor_name,
        vendor_contact,
        license_image_url
      )
    `
    )
    .order('last_name', { ascending: true })

  // Company Administrators are left out of an unfiltered list, but a caller that
  // names the role (Administrator Management's "All Administrators") gets them.
  if (roleFilters?.length === 1) q = q.eq('role', roleFilters[0])
  else if (roleFilters?.length)  q = q.in('role', roleFilters)
  else                           q = q.neq('role', 'admin')
  // A comma list ("active,deactivated") comes from User Management's status filter.
  const statusFilters = query.status?.split(',').map((s) => s.trim()).filter(Boolean)
  if (statusFilters?.length === 1) q = q.eq('status', statusFilters[0])
  else if (statusFilters?.length)  q = q.in('status', statusFilters)
  else                             q = q.neq('status', 'archived')

  // Name, email or phone; every word of the search must be in one of them.
  for (const f of searchOrFilters(query.search ?? '', ['first_name', 'middle_name', 'last_name', 'email', 'phone'])) q = q.or(f)

  if (query.excludeId) q = q.neq('user_id', query.excludeId)

  const { data, error } = await q
  if (error) throw error

  // clients.user_id and drivers.user_id are unique, so PostgREST embeds them as
  // one object, not an array; accept either shape.
  const one = <T,>(v: T | T[] | null | undefined): T | null => (Array.isArray(v) ? v[0] ?? null : v ?? null)
  const normalized: UserListItem[] = ((data ?? []) as UserListItemRaw[]).map((u) => ({
    ...u,
    clients: one(u.clients),
    drivers: one(u.drivers),
  }))

  return {
    data:       normalized,
    total:      normalized.length,
    page:       1,
    limit:      normalized.length,
    totalPages: 1,
  }
}

export async function countUsersByStatus(roles?: string[], excludeId?: string): Promise<UserStatsResult> {
  let q = supabase
    .from('users')
    .select('status')

  // Same rule as findAllUsers: admins count only when the caller names the role.
  if (roles?.length)  q = q.in('role', roles)
  else                q = q.neq('role', 'admin')
  if (excludeId)      q = q.neq('user_id', excludeId)

  const { data, error } = await q
  if (error) throw error

  return {
    total:    data.length,
    active:   data.filter((u) => u.status === 'active').length,
    inactive:    data.filter((u) => u.status === 'inactive').length,
    deactivated: data.filter((u) => u.status === 'deactivated').length,
    locked:      data.filter((u) => u.status === 'permanently_locked').length,
    archived:    data.filter((u) => u.status === 'archived').length,
  }
}