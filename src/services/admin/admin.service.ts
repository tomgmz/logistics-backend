import { supabase } from '../../lib/supabase.js'
import { deleteAuthUserSafely } from '../../lib/auth-helpers.js'
import * as AdminModel from '../../models/admin/admin.model.js'
import { activateUserWithUnban, banArchivedAuthUser, deactivateUserWithBan } from './user-auth-status.service.js'
import { CreateAdminInput, UpdateAdminInput } from '../../types/admin.types.js'
import { logEvent } from '../../lib/log-event.js'
import { generateSecurePassword, sendWelcomeEmail } from '../../lib/mailer.js'
import { assertPhoneAvailable } from '../../lib/phone-unique.js'
import { errorMessage } from '../../lib/error-message.js'
import { assertNotStandin } from './it-admin.service.js'

export async function getAllAdmin() {
  return AdminModel.findAll()
}

export async function getAdminById(userId: string) {
  const admin = await AdminModel.findById(userId)
  if (!admin) throw new Error('Administrator not found')
  return admin
}

export async function createAdmin(input: CreateAdminInput, actorId?: string | null) {
  await assertPhoneAvailable(input.phone)

  // Already +639XXXXXXXXX (mobileField). Prefixing +63 again stored 6363… in Auth.
  const e164Phone = input.phone || undefined
  const password  = generateSecurePassword()

  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email:         input.email,
    password,
    email_confirm: true,
    phone:         e164Phone ?? undefined,
    user_metadata: { role: 'admin' },
  })
  if (authError) throw new Error(`Auth Error: ${authError.message}`)

  const userId = authData.user.id

  try {
    const result = await AdminModel.create(userId, { ...input, created_by: actorId ?? input.created_by ?? undefined })

    sendWelcomeEmail({
      to:        input.email,
      firstName: input.first_name ?? null,
      role:      'admin',
      password,
    }).catch((err: unknown) => {
      const msg = errorMessage(err)
      console.error('RAW DB ERROR:', JSON.stringify(err, null, 2))
      console.error(`WELCOME_EMAIL_FAILED for admin ${userId}:`, msg)
    })

    logEvent({
      user_id:     actorId,
      log_type:    'user_management',
      action:      'admin_created',
      description: `Administrator ${input.email} created (user: ${userId})`,

    })

    return result
  } catch (err: any) {
    console.error('Admin creation failed, rolling back auth user...', err.message)
    const ok = await deleteAuthUserSafely(userId)
    if (!ok) console.error('ROLLBACK FAILED. Orphan with user ID:', userId)
    throw err
  }
}

export async function updateAdmin(userId: string, input: UpdateAdminInput, actorId?: string | null) {
  await assertPhoneAvailable(input.phone, userId)

  if (input.email) {
    const { error: authError } = await supabase.auth.admin.updateUserById(userId, { email: input.email })
    if (authError) throw new Error(`Auth update failed: ${authError.message}`)
  }

  const result = await AdminModel.update(userId, input)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'admin_updated',
    description: `Administrator ${userId} updated`,

  })

  return result
}

export async function deleteAdmin(userId: string, actorId?: string | null) {
  await assertNotStandin(userId)
  const result = await AdminModel.remove(userId)
  await banArchivedAuthUser(userId)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'admin_archived',
    description: `Administrator ${userId} archived`,

  })

  return result
}

export async function deactivateAdmin(userId: string, actorId: string | null | undefined, reason: string, notify = false) {
  await assertNotStandin(userId)
  return deactivateUserWithBan(userId, 'admin', 'admin_deactivated', 'Administrator', actorId, reason, notify)
}

export async function activateAdmin(userId: string, actorId?: string | null) {
  return activateUserWithUnban(userId, 'admin', 'admin_activated', 'Administrator', actorId)
}
