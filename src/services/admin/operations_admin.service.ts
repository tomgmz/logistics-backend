import { supabase } from '../../lib/supabase.js'
import { activateUserWithUnban, banArchivedAuthUser, deactivateUserWithBan } from './user-auth-status.service.js'
import * as OperationsAdminModel from '../../models/admin/operations_admin.model.js'
import { BaseCreateDTO } from '../../types/user.types.js'
import { logEvent } from '../../lib/log-event.js'
import { generateSecurePassword, sendWelcomeEmail } from '../../lib/mailer.js'
import { deleteAuthUserSafely } from '../../lib/auth-helpers.js'
import { assertPhoneAvailable } from '../../lib/phone-unique.js'
import { errorMessage } from '../../lib/error-message.js'

interface UpdateOperationsAdminDTO {
  first_name?: string
  last_name?: string
  middle_name?: string | null
  suffix?: string | null
  email?: string
  phone?: string | null
}

export async function getAllOperationsAdmins() {
  return OperationsAdminModel.findAll()
}

export async function getOperationsAdminById(userId: string) {
  const opsAdmin = await OperationsAdminModel.findById(userId)
  if (!opsAdmin) throw new Error('Operations Manager not found')
  return opsAdmin
}

export async function createOperationsAdmin(dto: BaseCreateDTO, actorId?: string | null) {
  await assertPhoneAvailable(dto.phone)

  const password = generateSecurePassword()
  // Already +639XXXXXXXXX (mobileField). Prefixing +63 again stored 6363… in Auth.
  const e164Phone = dto.phone || undefined

  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email:         dto.email,
    password,
    email_confirm: true,
    phone:         e164Phone ?? undefined,
    user_metadata: { role: 'operations_manager' },
  })
  if (authError) throw new Error(`Auth Error: ${authError.message}`)

  const userId = authData.user.id

  try {
    const result = await OperationsAdminModel.create(userId, { ...dto, created_by: actorId ?? dto.created_by ?? null })

    sendWelcomeEmail({
      to:        dto.email,
      firstName: dto.first_name ?? null,
      role:      'operations_manager',
      password,
    }).catch((err: unknown) => {
      const msg = errorMessage(err)
      console.error('RAW DB ERROR:', JSON.stringify(err, null, 2))
      console.error(`WELCOME_EMAIL_FAILED for operations_manager ${userId}:`, msg)
    })

    logEvent({
      user_id:     actorId,
      log_type:    'user_management',
      action:      'operations_admin_created',
      description: `Operations Manager ${dto.email} created (user: ${userId})`,
  
    })

    return result
  } catch (err: unknown) {
    const msg = errorMessage(err)
    console.error('RAW DB ERROR:', JSON.stringify(err, null, 2))
    console.error('Operations Manager creation failed, rolling back auth user...', msg)
    const ok = await deleteAuthUserSafely(userId)
    if (!ok) console.error('ROLLBACK FAILED. Orphan auth user ID:', userId)
    throw new Error(`Operations Manager creation failed: ${msg}`)
  }
}

export async function updateOperationsAdmin(userId: string, dto: UpdateOperationsAdminDTO, actorId?: string | null) {
  await assertPhoneAvailable(dto.phone, userId)

  if (dto.email) {
    const { error: authError } = await supabase.auth.admin.updateUserById(userId, { email: dto.email })
    if (authError) throw new Error(`Auth update failed: ${authError.message}`)
  }

  const result = await OperationsAdminModel.update(userId, dto)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'operations_admin_updated',
    description: `Operations Manager ${userId} updated`,

  })

  return result
}

export async function deleteOperationsAdmin(userId: string, actorId?: string | null) {
  const result = await OperationsAdminModel.remove(userId)
  await banArchivedAuthUser(userId)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'operations_admin_archived',
    description: `Operations Manager ${userId} archived`,

  })

  return result
}

export async function deactivateOperationsAdmin(userId: string, actorId: string | null | undefined, reason: string, notify = false) {
  return deactivateUserWithBan(userId, 'operations_manager', 'operations_admin_deactivated', 'Operations Manager', actorId, reason, notify)
}

export async function activateOperationsAdmin(userId: string, actorId?: string | null) {
  return activateUserWithUnban(userId, 'operations_manager', 'operations_admin_activated', 'Operations Manager', actorId)
}
