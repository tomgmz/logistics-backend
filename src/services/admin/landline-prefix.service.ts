import * as LandlinePrefixModel from '../../models/admin/landline-prefix.model.js'
import { logEvent } from '../../lib/log-event.js'

interface CreateLandlinePrefixDTO {
  prefix:    string
  city:      string
  region?:   string | null
}

interface UpdateLandlinePrefixDTO {
  prefix?:    string
  city?:      string
  region?:    string | null
}

// The prefix is unique (stored without its leading 0, see landline-prefix.schema.ts)
// and so is the city, ignoring case and outer spaces. Checked here for a clear
// message under the field; the database's unique key on prefix catches two
// saves at the same moment (the city has no index, only this check).
function conflict(message: string, field: 'prefix' | 'city') {
  return Object.assign(new Error(message), { status: 409, field })
}
const norm = (v: string | null | undefined) => (v ?? '').trim().toLowerCase()

async function assertUnique(input: { prefix?: string; city?: string }, exceptId?: string) {
  if (input.prefix === undefined && input.city === undefined) return
  const others = ((await LandlinePrefixModel.findAll()) ?? [])
    .filter((p: any) => p.prefix_id !== exceptId)
  if (input.prefix !== undefined) {
    const hit = others.find((p: any) => String(p.prefix).replace(/^0+/, '') === input.prefix)
    if (hit) throw conflict(`Area code ${input.prefix} is already used for ${hit.city}`, 'prefix')
  }
  if (input.city !== undefined) {
    const hit = others.find((p: any) => norm(p.city) === norm(input.city))
    if (hit) throw conflict(`${hit.city} already has area code ${hit.prefix}`, 'city')
  }
}

async function saving<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err: any) {
    if (err?.code === '23505' && String(err.message ?? '').includes('landline_prefixes_prefix_key')) {
      throw conflict('That area code already exists', 'prefix')
    }
    throw err
  }
}

export async function getAllLandlinePrefixes() {
  return LandlinePrefixModel.findAll()
}

export async function getLandlinePrefixById(prefixId: string) {
  const record = await LandlinePrefixModel.findById(prefixId)
  if (!record) throw new Error('Landline prefix not found')
  return record
}

export async function createLandlinePrefix(dto: CreateLandlinePrefixDTO, actorId?: string | null) {
  await assertUnique(dto)
  const result = await saving(() => LandlinePrefixModel.create(dto))

  logEvent({
    user_id:     actorId,
    log_type:    'admin_activity',
    action:      'landline_prefix_created',
    description: `Landline prefix ${dto.prefix} (${dto.city}) created`,
  })

  return result
}

export async function updateLandlinePrefix(prefixId: string, dto: UpdateLandlinePrefixDTO, actorId?: string | null) {
  await assertUnique(dto, prefixId)
  const result = await saving(() => LandlinePrefixModel.update(prefixId, dto))

  logEvent({
    user_id:     actorId,
    log_type:    'admin_activity',
    action:      'landline_prefix_updated',
    description: `Landline prefix ${prefixId} updated`,
  })

  return result
}

export async function deleteLandlinePrefix(prefixId: string, actorId?: string | null) {
  const result = await LandlinePrefixModel.remove(prefixId)

  logEvent({
    user_id:     actorId,
    log_type:    'admin_activity',
    action:      'landline_prefix_deleted',
    description: `Landline prefix ${prefixId} deleted`,
  })

  return result
}