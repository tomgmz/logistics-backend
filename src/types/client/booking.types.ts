// 'delivered': the driver finished every drop-off; 'completed' once the client
// (or staff for them, or the 3-day auto-complete) confirms it.
export type BookingStatus      = 'pending' | 'approved' | 'assigned' | 'in_transit' | 'delivered' | 'completed' | 'failed' | 'cancelled'
export type DestinationStatus  = 'pending' | 'delivered' | 'failed'
export type GmStatus           = 'pending' | 'approved' | 'rejected'
export type OpsStatus          = 'pending' | 'assigned'
// Legacy sub-stages kept for historical rows. Accounting no longer gates the
// flow, and BLOWBAGETS moved off the booking and onto the vehicle.

// The fleet manager's BLOWBAGETS vehicle inspection. Each key is one item of the
// mnemonic; `true` means it passed. Battery and Brakes share the letter B but
// have distinct keys.
export interface BlowbagetsItems {
  battery: boolean
  lights:  boolean
  oil:     boolean
  water:   boolean
  brakes:  boolean
  air:     boolean
  gas:     boolean
  engine:  boolean
  tires:   boolean
  /** The driver's own fitness. Only on inspections before 2026-11-28; now answered by the driver at Start Navigation. */
  self?:   boolean
}

// The snapshot persisted on the booking at the moment of the fleet review.
export interface BlowbagetsCheck {
  items:      BlowbagetsItems
  checked_by: string | null
  checked_at: string
}

export interface BookingCargoItem {
  item_id:        string
  booking_id?:    string
  destination_id?: string | null
  product_id?:    string | null
  commodity_id?:  string | null
  shc_id?:        string | null
  ashc_id?:       string | null
  commodity_text?: string | null
  product_text?:   string | null
  shc_text?:       string | null
  ashc_text?:      string | null
  quantity?:      number | null
  weight_kg?:     number | null
  volume_cbm?:    number | null
  length_cm?:     number | null
  width_cm?:      number | null
  height_cm?:     number | null
  /** Unit the client typed the size in (display only; sizes are cm). null = cm. */
  dimension_unit?: 'cm' | 'm' | 'in' | null
  notes?:         string | null
  created_at?:    Date
  updated_at?:    Date
  // joined relations
  products?:      { name: string; unit?: string | null } | null
  commodities?:   { name: string; category?: string | null } | null
  shc?:           { code: string; name: string; type: string } | null
  ashc?:          { code: string; name: string; type: string } | null
}

export interface CreateCargoItemInput {
  /** The `sequence_order` of the drop-off this line is bound for. */
  dropoff_sequence_order?: number
  commodity_id?:   string
  commodity_text?: string
  product_id?:     string
  product_text?:   string
  shc_id?:         string
  shc_text?:       string
  ashc_id?:        string
  ashc_text?:      string
  quantity?:       number
  weight_kg?:      number
  volume_cbm?:     number
  length_cm?:      number
  width_cm?:       number
  height_cm?:      number
  dimension_unit?:  'cm' | 'm' | 'in'
  notes?:          string
}

export interface UpdateCargoItemInput extends Partial<CreateCargoItemInput> {}

export interface BookingDestination {
  destination_id:  string
  booking_id:      string
  delivery_id?:    string | null
  address:         string
  sequence_order:  number
  status:          DestinationStatus
  delivered_at?:   Date | null
  // Proof of delivery: the photo the driver took at this drop-off.
  proof_photo_url?: string | null
  proof_at?:        Date | null
  notes?:          string | null
  longitude?:      number | null
  latitude?:       number | null
  created_at?:     Date
}

export interface CreateDestinationInput {
  address:        string
  sequence_order: number
  notes?:         string
  longitude?:     number
  latitude?:      number
}

export interface UpdateDestinationInput {
  address?:        string
  sequence_order?: number
  status?:         DestinationStatus
  delivered_at?:   Date | null
  notes?:          string
  longitude?:      number | null
  latitude?:       number | null
}


export interface Booking {
  booking_id:             string
  client_id:              string
  origin:                 string
  origin_longitude?:      number | null
  origin_latitude?:       number | null
  /** Null until operations assigns a vehicle; then that vehicle's model name. */
  truck_type_needed:      string | null
  schedule_date:          string
  call_time:              string
  /** When operations wants the driver at the pickup point (PH time); null = follow call_time. */
  driver_call_time?:      string | null
  /** Day of the driver's call time (PH); null = the booking day. */
  driver_call_date?:      string | null
  status:                 BookingStatus

  gm_status?:             GmStatus | null
  ops_status?:            OpsStatus | null
  blowbagets_check?:      BlowbagetsCheck | null
  /** BLOWBAGETS "Self": the driver said they were fit to drive, at Start Navigation (2026-11-28). */
  driver_self_check_at?:   string | null
  driver_self_check_name?: string | null
  /** The driver said they were NOT fit to drive; the start was refused and the office told. */
  driver_unfit_at?:        string | null
  driver_unfit_name?:      string | null
  rejection_reason?:      string | null
  approval_remarks?:      string | null
  cancelled_by?:          string | null
  cancelled_at?:          Date | null
  /** The client gave up on a rejected booking instead of resubmitting it. */
  client_closed_at?:      Date | null
  /** The client cancelled it themselves before approval ("Cancelled", not "Rejected"). */
  client_cancelled_at?:   Date | null
  /** Optional reason code they picked (lib/client-cancel-reasons.ts). */
  client_cancel_reason?:  string | null
  /** Optional note they typed. */
  client_cancel_note?:    string | null
  /** How many times the client corrected and resubmitted a rejected booking. */
  resubmission_count?:    number | null
  /** Parts the approver marked wrong at rejection (lib/rejection-fields.ts); null = all may change. */
  rejection_fields?:      string[] | null
  /** The rejected booking this one was resubmitted from (a resubmission is a new booking). */
  resubmitted_from?:      string | null
  /** The new booking this rejected one was resubmitted as. */
  resubmitted_as?:        string | null
  /** Reference numbers of the two above, filled in by findById. */
  resubmitted_from_reference?: string | null
  resubmitted_as_reference?:   string | null
  /** Goes up when the client changes the booking or it is decided (BookingModel.decide). */
  review_version?:        number | null
  reference_number?:      string | null

  required_volume_cbm?:   number | null
  required_weight_kg?:    number | null
  required_length_cm?:    number | null
  required_net_weight_kg?: number | null
  stackable_required?:    boolean | null
  non_stackable_cargo?:   boolean | null
  /** Generated by the database from weight / volume; never written directly. */
  cargo_density_kg_cbm?:  number | null
  estimated_delivery?:    string | null

  transaction_documents?: string[] | null

  // Proof of pickup: the photo the driver took at the origin.
  pickup_proof_photo_url?: string | null
  pickup_proof_at?:        Date | null

  created_at?:            Date
  updated_at?:            Date
}

export interface BookingWithRelations extends Booking {
  booking_cargo_items?: BookingCargoItem[]

  booking_destinations?: BookingDestination[]

  clients?: {
    client_id:        string
    company_name?:    string | null
    billing_address?: string | null
    users?: {
      first_name: string
      last_name:  string
      email:      string
      phone?:     string | null
    }
  }

  /** On the driver's own job list only: the seat they hold on this booking. */
  my_crew_role?: 'lead' | 'second'

  driver_assignments?: Array<{
    assignment_id: string
    driver_id:     string
    /** 'lead' = the main driver; 'second' = the optional second driver. */
    crew_role?:    'lead' | 'second'
    assigned_at?:  Date
    drivers?: {
      license_number: string
      users?: {
        first_name: string
        last_name:  string
      }
    }
  }>

  truck_assignments?: Array<{
    assignment_id: string
    truck_id:      string
    assigned_at?:  Date
    trucks?: {
      plate_number:  string
      truck_models?: { vehicle_type: string; name: string } | null
    }
  }>
}

export interface CreateBookingInput {
  client_id:               string
  idempotency_key?:        string
  origin:                  string
  origin_longitude?:       number
  origin_latitude?:        number
  truck_type_needed?:      string
  schedule_date:           string
  call_time:               string
  required_volume_cbm?:    number
  required_weight_kg?:     number
  required_length_cm?:     number
  required_net_weight_kg?: number
  stackable_required?:     boolean
  non_stackable_cargo?:    boolean
  transaction_documents?:  string[]
  destinations:            CreateDestinationInput[]
  cargo_items?:            CreateCargoItemInput[]
}

/**
 * What the API accepts on POST /booking.
 *
 * `client_id` is optional here because for a client caller it is ignored: the
 * owning company comes from the session, never the body. `CreateBookingInput`
 * stays strict, so the model can never be handed an ownerless booking.
 */
export type CreateBookingRequest =
  Omit<CreateBookingInput, 'client_id'> & { client_id?: string }

/**
 * A rejected booking, corrected and sent back for review. The whole booking is
 * restated (route, schedule, cargo and documents) exactly as a new one would
 * be, and it becomes a NEW booking with its own number (user 2026-12-07). The
 * parts the rejection did not mark wrong are replaced by the server with the
 * rejected booking's own values (rejection_fields).
 */
export type ResubmitBookingInput = Omit<CreateBookingInput, 'client_id' | 'idempotency_key'>

/** A booking's stored drop-offs and cargo, in the shape a new booking is created with. */
export interface StoredStopsAndCargo {
  destinations: CreateDestinationInput[]
  cargo_items:  (CreateCargoItemInput & { dropoff_sequence_order?: number })[]
}

export interface UpdateBookingInput {
  origin?:                 string
  origin_longitude?:       number | null
  origin_latitude?:        number | null
  truck_type_needed?:      string
  schedule_date?:          string
  call_time?:              string
  required_volume_cbm?:    number | null
  required_weight_kg?:     number | null
  required_length_cm?:     number | null
  stackable_required?:     boolean | null
  transaction_documents?:  string[] | null
}

export interface GmReviewInput {
  gm_status:         Exclude<GmStatus, 'pending'>
  rejection_reason?: string
  /** What the client has to correct (lib/rejection-fields.ts); required to reject. */
  rejection_fields?: string[]
  approval_remarks?: string
  /** The booking's review_version as the General Manager's screen showed it. */
  expected_version?: number
}

export interface OpsAssignInput {
  ops_status: 'assigned'
}


/**
 * One resubmission of a rejected booking (table booking_revisions). Both sides
 * are booking_snapshot() documents: the request fields, `destinations` and
 * `cargo_items`; `before_snapshot` also carries the rejection it received.
 */
export interface BookingRevision {
  revision_number: number
  /** The booking that was rejected (before) and the one resubmitted from it (after). */
  before_reference?: string | null
  after_reference?:  string | null
  before_snapshot: Record<string, unknown>
  after_snapshot:  Record<string, unknown>
  created_at:      string
}
