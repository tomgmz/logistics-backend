import { supabase } from '../../lib/supabase.js'
import * as ClientModel from '../../models/admin/client.model.js'
import { activateUserWithUnban, banArchivedAuthUser, deactivateUserWithBan } from './user-auth-status.service.js'
import { CreateClientInput, UpdateClientInput } from '../../types/client.types.js'
import { logEvent } from '../../lib/log-event.js'
import { generateSecurePassword, sendWelcomeEmail } from '../../lib/mailer.js'
import { deleteAuthUserSafely } from '../../lib/auth-helpers.js'
import { assertPhoneAvailable } from '../../lib/phone-unique.js'
import { assertCompanyNameAvailable } from '../../lib/company-name-unique.js'
import { errorMessage } from '../../lib/error-message.js'
import { requestContractExpiryCheck } from '../notification/contract-expiry.scheduler.js'
import { CONTRACT_TOO_LONG, contractMaxDay } from '../../lib/contract-status.js'
import { asDay } from '../../lib/ph-date.js'

export async function getAllClient() {
  return ClientModel.findAll()
}

export async function getClientById(userId: string) {
  const client = await ClientModel.findById(userId)
  if (!client) throw new Error('Client not found')
  return client
}

export async function createClient(
  input:   CreateClientInput,
  actorId?: string | null,
) {
  await assertPhoneAvailable(input.phone)
  await assertCompanyNameAvailable(input.company_name)

  const password = generateSecurePassword()

  // 1. Create Supabase Auth user with the generated password
  const { data: authData, error: authError } = await supabase.auth.admin.createUser({
    email:         input.email,
    password,
    email_confirm: true,
    user_metadata: { role: 'client' },
  })
  if (authError) throw new Error(`Auth Error: ${authError.message}`)

  const userId = authData.user.id

  try {
    // 2. Insert into public.users + public.clients
    const result = await ClientModel.create(userId, { ...input, created_by: actorId ?? input.created_by ?? undefined })

    // 3. Fire welcome email — non-blocking: a failure logs but does NOT roll back
    sendWelcomeEmail({
      to:        input.email,
      firstName: input.first_name ?? null,
      role:      'client',
      password,
    }).catch((err: unknown) => {
      const msg = errorMessage(err)
      console.error('RAW DB ERROR:', JSON.stringify(err, null, 2))
      console.error(`WELCOME_EMAIL_FAILED for client ${userId}:`, msg)
    })

    logEvent({
      user_id:     actorId,
      log_type:    'user_management',
      action:      'client_created',
      description: `Client ${input.email} created (user: ${userId})`,
  
    })

    // A contract already inside the reminder window is reminded straight away.
    if (input.contract_valid_until) requestContractExpiryCheck()

    return result
  } catch (err: unknown) {
    // Roll back the Supabase Auth user so no orphan is left
    const msg = errorMessage(err)
    console.error('RAW DB ERROR:', JSON.stringify(err, null, 2))
    console.error('Client creation failed, rolling back auth user...', msg)
    const ok = await deleteAuthUserSafely(userId)
    if (!ok) console.error('ROLLBACK FAILED. Orphan auth user with ID:', userId)
    throw new Error(`Client creation failed: ${msg}`)
  }
}

export async function updateClient(
  userId:   string,
  input:    UpdateClientInput,
  actorId?: string | null,
) {
  await assertPhoneAvailable(input.phone, userId)
  await assertCompanyNameAvailable(input.company_name, userId)

  // A new contract date runs 1 year at most. Only a changed date is checked, so
  // a client saved before the rule with a longer date can still be edited.
  if (input.contract_valid_until && input.contract_valid_until > contractMaxDay()) {
    const { data, error } = await supabase
      .from('clients').select('contract_valid_until').eq('user_id', userId).maybeSingle()
    if (error) throw error
    if (asDay(data?.contract_valid_until ?? null) !== input.contract_valid_until) {
      throw Object.assign(new Error(CONTRACT_TOO_LONG), { status: 400 })
    }
  }

  if (input.email) {
    const { error: authError } = await supabase.auth.admin.updateUserById(userId, {
      email: input.email,
    })
    if (authError) throw new Error(`Auth update failed: ${authError.message}`)
  }

  const result = await ClientModel.update(userId, input)
  if (input.contract_valid_until !== undefined) requestContractExpiryCheck()

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'client_updated',
    description: `Client ${userId} updated`,

  })

  return result
}

export async function deleteClient(
  userId:   string,
  actorId?: string | null,
) {
  const result = await ClientModel.remove(userId)
  await banArchivedAuthUser(userId)

  logEvent({
    user_id:     actorId,
    log_type:    'user_management',
    action:      'client_archived',
    description: `Client ${userId} archived`,

  })

  return result
}

export async function deactivateClient(
  userId:   string,
  actorId:  string | null | undefined,
  reason:   string,
  notify = false,
) {
  return deactivateUserWithBan(userId, 'client', 'client_deactivated', 'Client', actorId, reason, notify)
}

export async function activateClient(
  userId:   string,
  actorId?: string | null,
) {
  return activateUserWithUnban(userId, 'client', 'client_activated', 'Client', actorId)
}
