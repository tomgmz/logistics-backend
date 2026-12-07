import { z } from 'zod'

// A Philippine landline area code as the NTC lists it since the 2019 numbering
// change: 2 for Metro Manila, two digits elsewhere (32 Cebu, 82 Davao...). The
// leading 0 is the trunk prefix dialled before it, not part of the code, so it
// is dropped here: "032" and "32" are the same code and are stored as "32".
export const LANDLINE_PREFIX_REGEX = /^[1-9][0-9]?$/

const prefixField = z
  .string()
  .trim()
  .transform(v => v.replace(/^0+/, ''))
  .pipe(
    z.string()
      .min(1, 'Enter the area code without the leading 0')
      .regex(LANDLINE_PREFIX_REGEX, 'Area code must be 1 or 2 digits (e.g. 2 for Metro Manila, 32 for Cebu)'),
  )

// Letters, spaces and the marks real place names use (Las Piñas, Lapu-Lapu, Sto. Niño, Quezon City (North)).
const cityField = z
  .string()
  .trim()
  .min(1, 'Enter the city')
  .max(100, 'City must be at most 100 characters')
  .regex(/^[\p{L}][\p{L} .,'()-]*$/u, 'City can only have letters, spaces and . , \' ( ) -')

export const createLandlinePrefixSchema = z.object({
  prefix: prefixField,
  city:   cityField,
})

export const updateLandlinePrefixSchema = z.object({
  prefix: prefixField.optional(),
  city:   cityField.optional(),
})
