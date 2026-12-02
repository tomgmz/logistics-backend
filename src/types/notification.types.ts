// In-app notification types for the booking approval workflow.
// Each stage transition emits one of these to a resolved set of recipients.
//
// The live workflow is GM-first: client books -> GM approves -> operations picks
// a vehicle + driver -> the driver is told about the delivery and the fleet
// manager is told one of their vehicles was taken.

export type NotificationType =
  | 'booking.gm_pending'           // new booking -> GMs (+ GM proxies) + admins
  | 'booking.pending_changed'      // client changed a booking still awaiting a decision -> GMs + admins
  | 'booking.rejected_gm'          // GM rejected -> client
  | 'booking.rejected_admin'       // admin rejected outright -> client
  | 'booking.approved_gm'          // GM approved -> client
  | 'booking.approved_admin'       // admin approved on their own authority -> client
  | 'booking.ops_pending'          // GM approved -> ops + admins
  | 'booking.assigned'             // ops assigned -> assigned driver(s)
  | 'booking.vehicle_assigned'     // ops assigned -> fleet + admins (informational)
  | 'booking.fleet_recheck'        // scheduled BLOWBAGETS re-check -> fleet + admins
  | 'booking.vehicle_returned'     // vehicle back in the lot, re-check due -> fleet + admins
  | 'booking.vehicle_out_of_service' // vehicle on a live booking taken out of service -> ops + admins
  | 'booking.delivery_confirm'     // driver finished -> client, please confirm or report a problem
  | 'booking.delivery_confirm_reminder' // day before auto-complete -> client
  | 'booking.delivery_issue'       // client reported a problem -> ops + admins
  | 'booking.delivery_issue_resolved' // staff resolved it, 3 days restart -> client
  | 'booking.delivery_incident'       // office recorded an incident (theft, accident…) -> client
  | 'booking.delivery_incident_staff' // the same -> ops + admins (with the note)
  | 'booking.delivery_failed'         // no drop-off delivered, booking ended Failed -> client
  | 'booking.delivery_failed_staff'   // the same -> ops + admins
  | 'booking.trip_paused'          // office paused the delivery -> client (reason only)
  | 'booking.trip_paused_staff'    // office paused the delivery -> ops + admins (with the note)
  | 'booking.trip_paused_by_staff' // office paused the delivery -> assigned driver(s) (with the note)
  | 'booking.trip_resumed'         // delivery moving again -> client
  | 'booking.trip_resumed_staff'   // pause ended -> ops + admins
  | 'booking.trip_resumed_by_staff' // the office ended the pause -> assigned driver(s)
  | 'booking.pause_continuation'     // office set when a paused delivery continues -> client (date)
  | 'booking.pause_continuation_driver' // ... -> assigned driver(s) (date + call time)
  | 'booking.pause_continuation_due'    // an hour before that call time -> assigned driver(s)
  | 'booking.pause_continuation_overdue' // call time passed, still paused -> ops + admin, every 30 min until resumed or re-dated
  | 'booking.pause_no_date'              // paused 2 h with no continuation date, then each morning -> ops + admin
  | 'booking.pause_unresolved_gm'        // 2 h past the call time, 24 h with no date, or a driver's request 1 h unanswered -> General Manager, once
  | 'booking.pause_resume_requested'     // the driver pressed "Ready to continue" -> ops + admin
  | 'booking.pause_resume_request_waiting' // ... still unanswered, every 15 min -> ops + admin
  | 'booking.pause_resume_declined'      // the office answered "Not yet" with a reason -> the crew
  | 'booking.delivery_delayed'       // truck not at the pick-up by the pick-up time -> client
  | 'booking.dropoff_order_later'    // driver's new drop-off order moves a drop-off 30+ min later -> client
  | 'booking.delivery_delayed_staff' // ... -> ops + admin
  | 'booking.breakdown_unhandled'    // driver-reported breakdown, no pause/dismissal after 15 min -> ops + admin
  | 'booking.late_confirmation'            // old main driver's late drop-off confirmation awaits Accept/Dismiss -> ops + admin
  | 'booking.late_confirmation_unhandled'  // still undecided, every 15 min -> ops + admin
  | 'booking.stop_order_changed'     // driver changed the drop-off order (reason optional) -> ops + admin
  | 'booking.delivery_started'     // driver started navigation, booking in transit -> client
  | 'booking.driver_call_reminder' // 3 hours and 1 hour before the driver's call time -> assigned driver(s)
  | 'booking.late_start_driver'    // still Assigned 15 min after the call time -> assigned driver(s), once
  | 'booking.late_start_staff'     // ... -> ops + admin, then every 30 min until it starts
  | 'booking.driver_unfit_staff'   // BLOWBAGETS Self "not fit" at Start Navigation -> ops
  | 'booking.proof_missing_staff'  // drop-off delivered / pickup loaded without a photo, no Proof of Delivery / Pickup -> ops + admin each office morning
  | 'booking.crew_replaced_off'    // office replaced the crew on the road -> the driver taken off
  | 'booking.crew_replaced_on'     // ... -> the crew now on it (continue where it stopped)
  | 'booking.crew_replaced_client' // ... -> client
  | 'booking.crew_replaced_fleet'  // the vehicle was swapped -> fleet + admins (the old one is out there)
  // Legacy types, still present on historical rows. No longer emitted: accounting
  // was removed from the chain and the fleet stage no longer gates dispatch.
  | 'booking.accounting_pending'
  | 'booking.rejected_accounting'
  | 'booking.fleet_pending'
  | 'booking.fleet_rejected'
  // Raised by a driver from the road, not by a workflow step. These carry
  // `report_id` in `data`; `booking_id` is set only when the driver was on a
  // delivery at the time, so a report raised in the yard leaves it null.
  | 'driver.emergency'                // quick alert or a report that stops the trip -> ops + fleet + admins
  | 'driver.report'                   // detailed report the trip survives -> ops + fleet + admins
  // Scheduled, about the driver themselves: their license expires within a month.
  // Carries `license_expiry` in `data`; `booking_id` is always null.
  // All expiry reminders follow lib/expiry-reminder-stages: 1 month, 3/2/1 weeks, 6..1 days, the day.
  | 'driver.license_expiring'         // license_expiry approaching -> that driver (app, push, email)
  | 'driver.license_expiring_staff'    // a driver's license approaching expiry -> Company Administrators + Operations Managers (app + push)
  // Scheduled, about a fleet vehicle: its registration expires within a month.
  // Carries `truck_id`, `plate_number`, `registration_expiry` in `data`; no booking.
  | 'vehicle.registration_expiring'   // registration_expiry approaching -> Fleet Managers + Company Administrators (app + push)
  // Scheduled, about a client's contract (clients.contract_valid_until). Carries
  // `contract_valid_until` (+ `client_id`, `company_name` for staff); no booking.
  | 'client.contract_expiring'        // the client's own contract ends soon -> that client (app, push, email)
  | 'client.contract_expiring_staff'  // a client's contract ends soon -> Company Administrators + General Managers + Operations Managers (app, push, email)
  // Password resets. Scoped to a reset REQUEST, not a booking, so they carry
  // `request_id` in `data` and leave `booking_id` null. Routed to exactly one
  // admin group: driver/client requests to `admin` (Company Admin), staff
  // requests to `it_admin` — never both.
  | 'auth.password_reset_requested'   // user is locked out / forgot -> the owning admin group
  | 'it_admin.handover'              // IT Administrator stand-in named / took over (2026-11-06)
  | 'auth.password_reset_completed'   // user set a new password -> the admin who sent the link
  // Client support tickets. Carry `ticket_id` + `reference_number` in `data`;
  // `booking_id` stays null even when the ticket names a booking.
  | 'support.ticket_opened'           // client opened a ticket -> Company Administrators + Operations Managers
  | 'support.ticket_replied'          // client replied by email -> Company Administrators + Operations Managers
  | 'support.ticket_reopened'         // client replied to a resolved ticket -> same
  | 'support.ticket_resolved'         // staff resolved it -> the client
  | 'support.ticket_logged'           // staff opened a ticket for a client -> that client
  // Client support conversations (assistant + team + email, 2026-11-22).
  // Carry `conversation_id` + `action_url`.
  | 'support.chat_waiting'            // handed to the team / client wrote -> last replier, else every Ops Manager + Company Administrator
  | 'support.chat_replied'            // the team replied -> the client
  | 'support.chat_resolved'           // staff resolved it -> the client
  | 'support.chat_taken_over'         // a colleague took over a conversation you owned -> you
  // The email provider's webhook says an email we sent was not delivered (bounce, block,
  // invalid address, receiver error). Carries `recipient`, `email_kind`,
  // `reason` in `data`; no booking. Client/driver/unknown -> Company
  // Administrators; staff -> IT Administrator (email-delivery.service.ts).
  | 'email.undelivered'
  // A retired sign-in (refresh) token was used again after the grace period,
  // which can mean it was copied: every session of the account was ended.
  // -> IT Administrator (session-reuse-notify.service.ts).
  | 'auth.session_reuse'
  // 9 wrong passwords / codes in a row locked an account for good.
  // -> IT Administrator; the owner gets an email (account-locked-notify.service.ts).
  | 'auth.account_locked'

export interface NotificationRow {
  notification_id: string
  user_id:         string
  type:            NotificationType
  title:           string
  body:            string
  booking_id:      string | null
  data:            Record<string, unknown>
  read_at:         string | null
  created_at:      string
}

export interface CreateNotificationInput {
  user_id:     string
  type:        NotificationType
  title:       string
  body:        string
  booking_id?: string | null
  data?:       Record<string, unknown>
}

// The approval stages that trigger a notification fan-out.
export type NotificationStage =
  | 'gm_pending'
  | 'pending_changed'
  | 'rejected_gm'
  | 'rejected_admin'
  | 'approved_gm'
  | 'approved_admin'
  | 'ops_pending'
  | 'assigned'
  | 'vehicle_assigned'
  | 'fleet_recheck'
  | 'vehicle_returned'
  | 'vehicle_out_of_service'
  | 'delivery_confirm'
  | 'delivery_confirm_reminder'
  | 'delivery_issue'
  | 'delivery_issue_resolved'
  | 'delivery_incident'
  | 'delivery_incident_staff'
  | 'delivery_failed'
  | 'delivery_failed_staff'
  | 'trip_paused'
  | 'trip_paused_staff'
  | 'trip_paused_by_staff'
  | 'trip_resumed'
  | 'trip_resumed_staff'
  | 'trip_resumed_by_staff'
  | 'pause_continuation'
  | 'pause_continuation_driver'
  | 'pause_continuation_due'
  | 'pause_continuation_overdue'
  | 'pause_no_date'
  | 'pause_unresolved_gm'
  | 'pause_resume_requested'
  | 'pause_resume_request_waiting'
  | 'pause_resume_declined'
  | 'delivery_delayed'
  | 'delivery_delayed_staff'
  | 'breakdown_unhandled'
  | 'late_confirmation'
  | 'late_confirmation_unhandled'
  | 'stop_order_changed'
  | 'dropoff_order_later'
  | 'delivery_started'
  | 'driver_call_reminder'
  | 'late_start_driver'
  | 'late_start_staff'
  // BLOWBAGETS Self: the driver said they are not fit to drive (2026-11-28).
  | 'driver_unfit_staff'
  | 'proof_missing_staff'
  | 'crew_replaced_off'
  | 'crew_replaced_on'
  | 'crew_replaced_client'
  | 'crew_replaced_fleet'
