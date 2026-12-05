import { supabase } from '../../lib/supabase.js'
import { activateUserWithUnban, banArchivedAuthUser, deactivateUserWithBan } from './user-auth-status.service.js'
import * as FleetAdminModel from '../../models/admin/fleet_admin.models.js'
import { BaseCreateDTO } from '../../types/user.types.js'
import { logEvent } from '../../lib/log-event.js'
import { generateSecurePassword, sendWelcomeEmail } from '../../lib/mailer.js'
import { deleteAuthUserSafely } from '../../lib/auth-helpers.js'
import { assertPhoneAvailable } from '../../lib/phone-unique.js'
import { errorMessage } from '../../lib/error-message.js'

interface UpdateFleetAdminDTO {
  first_name?: string
  last_name?: string
  middle_name?: string | null
  suffix?: string | null
  email?: string
  phone?: string | null
}

export async function getAllFleetAdmins() {
  return FleetAdminModel.findAll()
}

export async function getFleetAdminById(userId: string) {
  const fleetAdmin = await FleetAdminModel.findById(userId)
  if (!fleetAdmin) throw new Error('Fleet Manager not found')
  return fleetAdmin
}

export async function createFleetAdmin(dto: BaseCreateDTO, actorId?: string | null) {
  await assertPhoneAvailable(dto.phone)

  const password = generateSecurePassword()
  // Already +639XXXXXXXXX (mobileField). Prefixing +63 again stored 6363… in Auth.
  const e164Phone = dto.phone || undefined

  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email:         dto.email,
    password,
    email_confirm: true,
    phone:         e164Phone ?? undefined,
    user_metadata: { role: 'fleet_manager' },
  })
  if (authError) throw new Error(`Auth Error: ${authError.message}`)

  const userId = authData.user.id

  try {
    const result = await FleetAdminModel.create(userId, { ...dto, created_by: actorId ?? dto.created_by ?? null })

    sendWelcomeEmail({
      to:        dto.email,
      firstName: dto.first_name ?? null,
      role:      'fleet_manager',
      password,
    }).catch((err: unknown) => {
      const msg = errorMessage(err)
      console.error('RAW DB ERROR:', JSON.stringify(err, null, 2))
      console.error(`WELCOME_EMAIL_FAILED for fleet_manager ${userId}:`, msg)
    })

    logEvent({
      user_id:     actorId,
      log_type:    'user_management',
      action:      'fleet_admin_created',
      description: `Fleet Manager ${dto.email} created (user: ${userId})`,
  
    })

    return result
  } catch (err: unknown) {
    const msg = errorMessage(err)
    console.error('RAW DB ERROR:', JSON.stringify(err, null, 2))
    console.error('Fleet Manager creation failed, rolling back auth user...', msg)
    const ok = await deleteAuthUserSafely(userId)
    if (!ok) console.error('ROLLBACK FAILED. Orphan auth user ID:', userId)
    throw new Error(`Fleet Manager creation failed: ${msg}`)
  }
}

export async function updateFleetAdmin(userId: string, dto: UpdateFleetAdminDTO, actorId?: string | null) {
  await assertPhoneAvailable(dto.phone, userId)

  if (dto.email) {
    const { error: authError } = await supabase.auth.admin.updateUserById(userId, { email: dto.email })
    if (authError) throw new Error(`Auth update failed: ${authError.message}`)
  }

  const result = await FleetAdminModel.update(userId, dto)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'fleet_admin_updated',
    description: `Fleet Manager ${userId} updated`,

  })

  return result
}

export async function deleteFleetAdmin(userId: string, actorId?: string | null) {
  const result = await FleetAdminModel.remove(userId)
  await banArchivedAuthUser(userId)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'fleet_admin_archived',
    description: `Fleet Manager ${userId} archived`,

  })

  return result
}

export async function deactivateFleetAdmin(userId: string, actorId: string | null | undefined, reason: string, notify = false) {
  return deactivateUserWithBan(userId, 'fleet_manager', 'fleet_admin_deactivated', 'Fleet Manager', actorId, reason, notify)
}

export async function activateFleetAdmin(userId: string, actorId?: string | null) {
  return activateUserWithUnban(userId, 'fleet_manager', 'fleet_admin_activated', 'Fleet Manager', actorId)
}
