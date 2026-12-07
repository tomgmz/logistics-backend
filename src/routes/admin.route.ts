import { dismissBreakdownSchema } from '../schema/client/breakdown.schema.js'
import { checkVehicleIdleSchema } from '../schema/client/vehicle-idle.schema.js'
import { Router } from 'express'
import { validate }                  from '../middlewares/validate.middleware.js'
import { lockGuard, fromParam }      from '../lib/record-lock.js'
import { authenticate, authorize }   from '../middlewares/auth.middleware.js'
import { stepUpLimiter }              from '../middlewares/rateLimit.middleware.js'
import { requirePassword }            from '../middlewares/step-up.middleware.js'
import { createAdminSchema, updateAdminSchema }                       from '../schema/admin/admin.schema.js'
import { createClientSchema, updateClientSchema }                     from '../schema/admin/client.schema.js'
import { createDriverSchema, updateDriverSchema }                     from '../schema/admin/driver.schema.js'
import { createTruckSchema, updateTruckSchema, recordTruckInspectionSchema, inspectionPhotoSchema, recordOdometerSchema, recordServiceSchema } from '../schema/admin/truck.schema.js'
import { createTruckModelSchema, updateTruckModelSchema }             from '../schema/admin/truck-model.schema.js'
import { createGeneralManagerSchema, updateGeneralManagerSchema }     from '../schema/admin/general_manager.schema.js'
import { createFleetAdminSchema, updateFleetAdminSchema }             from '../schema/admin/admin_roles.schema.js'
import { createOperationsAdminSchema, updateOperationsAdminSchema }   from '../schema/admin/admin_roles.schema.js'
import { updateITAdminSchema, startHandoverSchema, startTakeoverSchema, itAdminSuccessorSchema, checkSuccessorSchema, revokeItAdminSchema } from '../schema/admin/it-admin.schema.js'
import { assignBookingSchema, replaceCrewSchema, updateDeliveryStatusSchema, officeStepSchema, officeIncidentSchema, lateAcceptSchema, lateDismissSchema } from '../schema/admin/assignment.schema.js'
import * as OfficeProgressController from '../controllers/admin/office-progress.controller.js'
import * as AdminController           from '../controllers/admin/admin.controller.js'
import * as ClientController          from '../controllers/admin/client.controller.js'
import * as DriverController          from '../controllers/admin/driver.controller.js'
import * as TruckController           from '../controllers/admin/truck.controller.js'
import * as TruckModelController      from '../controllers/admin/truck-model.controller.js'
import * as GeneralManagerController  from '../controllers/admin/general_manager.controller.js'
import * as FleetAdminController      from '../controllers/admin/fleet_admin.controller.js'
import * as OperationsAdminController from '../controllers/admin/operations_admin.controller.js'
import * as ITAdminController from '../controllers/admin/it-admin.controller.js'
import * as AssignmentController from '../controllers/admin/assignment.controller.js'
import * as TripController from '../controllers/client/trip.controller.js'
import * as ReportController from '../controllers/driver/report.controller.js'
import * as EmergencyCallController from '../controllers/driver/emergency-call.controller.js'
import { setTripPlanSchema, driverCallTimeSchema, staffPauseTripSchema, staffResumeTripSchema, pauseContinuationSchema, staffSetMilestoneSchema, declineResumeRequestSchema } from '../schema/client/trip.schema.js'
import { setReportStatusSchema, classifyReportSchema, confirmVendorFixSchema } from '../schema/driver/report.schema.js'
import * as UserController from '../controllers/admin/fetch-users.controller.js'
import * as UserRestoreController from '../controllers/admin/user-restore.controller.js'
import * as PasswordResetController from '../controllers/admin/password-reset.controller.js'
import * as AccountSecurityController from '../controllers/admin/account-security.controller.js'
import { deactivateSchema, resetPasswordSchema } from '../schema/admin/account-security.schema.js'
import * as ExternalDriverController from '../controllers/admin/external-driver.controller.js'
import { requireModule, requireModuleFlag, requireAnyModuleFlag } from '../middlewares/moduleAccess.middleware.js'
import * as AuditLogController from '../controllers/admin/audit-logs.controller.js'
import * as SystemLogController from '../controllers/admin/system-logs.controller.js'
import * as ItDashboardController from '../controllers/admin/it-dashboard.controller.js'
import * as StaffDashboardController from '../controllers/admin/staff-dashboard.controller.js'
import * as PermissionsController from '../controllers/admin/permissions.controller.js'
import { replacePermissionsSchema } from '../schema/admin/permissions.schema.js'
import { uploadSingle }    from '../middlewares/upload.middleware.js'
import * as UploadController from '../controllers/admin/uploadImage.controller.js'
import * as DriverOCRController from '../controllers/admin/driver-ocr.controller.js'
import {
  createHandlingCodeSchema, updateHandlingCodeSchema,
  createCommoditySchema,    updateCommoditySchema,
  createProductSchema,      updateProductSchema,
} from '../schema/admin/cargo-catalog.schema.js'
import * as CargoCatalogController from '../controllers/admin/cargo-catalog.controller.js'
import { createLandlinePrefixSchema, updateLandlinePrefixSchema } from '../schema/admin/landline-prefix.schema.js'
import * as LandlinePrefixController from '../controllers/admin/landline-prefix.controller.js'
import { createVehicleTypeSchema, updateVehicleTypeSchema } from '../schema/admin/vehicle-type.schema.js'
import * as VehicleTypeController from '../controllers/admin/vehicle-type.controller.js'
import * as DocumentsController from '../controllers/admin/documents.controller.js'
import { uploadStaffDocumentsSchema } from '../schema/admin/documents.schema.js'
import { uploadDocuments } from '../middlewares/uploadDocuments.middleware.js'

const router = Router()

// Module tiers for routes moduleGuard can't resolve from the path alone (see
// MODULE_ROUTE_MAP in constants/modules.ts). Method picks the flag.
const canManageUsers    = requireModule('user-management')
const canEditCrew       = requireAnyModuleFlag(['booking-management', 'vehicle-management'], 'can_edit')
// Vehicles and models are archived, never deleted, but archiving is the
// destructive action the "All" tier exists for; as a POST it would otherwise
// only need can_create.
const canArchiveFleet   = requireModuleFlag('vehicle-management', 'can_delete')

// Role groups
const isAdmin = authorize('admin', 'it_admin')
// System logs are IT Admin's alone — deliberately narrower than isAdmin.
const isItAdmin = authorize('it_admin')
// The IT Administrator, or the General Manager stepping in on the handover.
const isHandoverHandler = authorize('it_admin', 'general_manager')
const isGm = authorize('general_manager')
// Staff only. Until 2026-11-19 isFleet, isOperations and isFleetRead also
// admitted 'client', and moduleGuard waves clients through (not a managed role),
// so a signed-in client could create drivers and vehicles, assign any booking,
// change delivery status and read every client, driver and staff list. The
// client portal reads only the cargo catalog and vehicle models: isCatalogRead.
const isFleet      = authorize('admin', 'it_admin', 'fleet_manager', 'general_manager')
const isOperations = authorize('admin', 'it_admin', 'operations_manager', 'general_manager')
// Read-only view of drivers/trucks for operations (needed to populate the
// assignment dropdowns). CRUD stays restricted to isFleet.
const isFleetRead  = authorize('admin', 'it_admin', 'fleet_manager', 'general_manager', 'operations_manager')
// Lists the client's booking form and route map read: handling codes,
// commodities, products, landline prefixes, vehicle models. Reads only.
const isCatalogRead = authorize('admin', 'it_admin', 'fleet_manager', 'general_manager', 'operations_manager', 'client')
// Releasing a driver's reservation: whoever owns the fleet plus operations, who
// are the ones the stuck driver disappears on. Not clients — they have no
// business moving a driver between pools.
const isCrewRelease = authorize('admin', 'it_admin', 'fleet_manager', 'general_manager', 'operations_manager')
// Reports: the Company Administrator and the Operations Manager see every
// report; the fleet manager sees only vehicle-related ones (scoped by role in
// the report service). Classifying an unspecified alert is the desk's call.
const isReportsDesk   = authorize('admin', 'it_admin', 'operations_manager', 'fleet_manager')
const isReportsTriage = authorize('admin', 'it_admin', 'operations_manager')
// Replacing the crew on the road and correcting stop times (see below).
const isPauseDesk     = authorize('admin', 'it_admin', 'operations_manager')
// Pausing and resuming a delivery in transit: the Company Administrator and the
// Operations Manager only — not the driver, not IT.
const isPauseControl  = authorize('admin', 'operations_manager')
// The driver's call time in the Trip Planner: the same two desks.
const isCallTimeDesk  = authorize('admin', 'operations_manager')
// Vehicle maintenance records (odometer readings, services): the Company
// Administrator and the Fleet Manager.
const isFleetMaintenance = authorize('admin', 'it_admin', 'fleet_manager')
// Document Management: the portals that carry the module. What each may do
// (view / upload / review / archive / export) is the document-management tier.
// The Fleet Manager sees vehicle files only: documents.controller scopeOf().
const isDocuments = authorize('admin', 'it_admin', 'general_manager', 'operations_manager', 'fleet_manager')

// multer reports a rejected type or an oversized file through `err`; answer it
// as a 400 instead of letting it surface as a 500.
const handleDocumentUpload = (req: any, res: any, next: any) => {
  uploadDocuments(req, res, (err: unknown) => {
    if (err) return res.status(400).json({ status: 'error', message: (err as Error).message })
    next()
  })
}

//Admins — admin / it_admin only
router.get('/admins',        authenticate, isAdmin, AdminController.getAllAdmins)
router.get('/admins/:id',    authenticate, isAdmin, AdminController.getAdminById)
router.post('/admins',       authenticate, isAdmin, validate(createAdminSchema), AdminController.createAdmin)
router.patch('/admins/:id',  authenticate, isAdmin, lockGuard('user', fromParam('id')), validate(updateAdminSchema), AdminController.updateAdmin)
router.patch('/admins/:id/deactivate', authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(deactivateSchema), AdminController.deactivateAdmin)
router.patch('/admins/:id/activate',   authenticate, isItAdmin, lockGuard('user', fromParam('id')), AdminController.activateAdmin)
router.delete('/admins/:id', authenticate, isItAdmin, lockGuard('user', fromParam('id')), AdminController.deleteAdmin)
router.post('/admins/:id/restore', authenticate, isItAdmin, lockGuard('user', fromParam('id')), UserRestoreController.restoreAdmin)

//Clients — setting an account Active / Deactivated / Archived (and restoring
// it) is the IT Administrator's job since 2026-10-24; the Company Administrator
// keeps adding and editing.
router.get('/clients',        authenticate, isOperations, ClientController.getAllClients)
router.get('/clients/:id',    authenticate, isOperations, ClientController.getClientById)
router.post('/clients',       authenticate, isAdmin,  canManageUsers, validate(createClientSchema), ClientController.createClient)
router.patch('/clients/:id',  authenticate, isAdmin,  canManageUsers, lockGuard('user', fromParam('id')), validate(updateClientSchema), ClientController.updateClient)
router.patch('/clients/:id/deactivate', authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(deactivateSchema), ClientController.deactivateClient)
router.patch('/clients/:id/activate',   authenticate, isItAdmin, lockGuard('user', fromParam('id')), ClientController.activateClient)
router.delete('/clients/:id', authenticate, isItAdmin, lockGuard('user', fromParam('id')), ClientController.deleteClient)
router.post('/clients/:id/restore', authenticate, isItAdmin, lockGuard('user', fromParam('id')), UserRestoreController.restoreClient)

// Drivers
router.get('/drivers',                     authenticate, isFleetRead, DriverController.getAllDrivers)
router.post('/drivers/scan-license',       authenticate, isFleet, canManageUsers, uploadSingle, DriverOCRController.scanDriverLicense)
// Who can be crewed onto a booking scheduled for ?date — the driver calendar
// decides, so this cannot be answered without one. Before /:id so 'assignable'
// is never read as a driver id.
router.get('/drivers/assignable',          authenticate, isFleetRead, DriverController.getAssignableDrivers)
router.get('/drivers/:id',                 authenticate, isFleetRead, DriverController.getDriverById)
router.get('/drivers/:id/license-history', authenticate, isFleet, canManageUsers, DriverController.getLicenseHistory)
router.post('/drivers',                    authenticate, isFleet, canManageUsers, uploadSingle, validate(createDriverSchema), DriverController.createDriver)
router.patch('/drivers/:id',               authenticate, isFleet, canManageUsers, lockGuard('user', fromParam('id')), uploadSingle, validate(updateDriverSchema), DriverController.updateDriver)
router.patch('/drivers/:id/deactivate',    authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(deactivateSchema), DriverController.deactivateDriver)
router.patch('/drivers/:id/activate',      authenticate, isItAdmin, lockGuard('user', fromParam('id')), DriverController.activateDriver)
// Recovery hatch for a driver left reserved against a delivery that is gone.
// Operations is included because they are the ones who hit the wall — the driver
// silently drops out of the assignment dropdowns and cannot put themselves back.
router.patch('/drivers/:id/stand-down',    authenticate, isCrewRelease, canEditCrew, lockGuard('user', fromParam('id')), DriverController.standDownDriver)
router.delete('/drivers/:id',              authenticate, isItAdmin, lockGuard('user', fromParam('id')), DriverController.deleteDriver)
router.post('/drivers/:id/restore',        authenticate, isItAdmin, lockGuard('user', fromParam('id')), UserRestoreController.restoreDriver)

//Assignments
router.get('/assignments',                    authenticate, isOperations, AssignmentController.getAllAssignments)
router.get('/assignments/:bookingId',         authenticate, isOperations, AssignmentController.getAssignmentByBooking)
router.get('/assignments/:bookingId/history', authenticate, isOperations, AssignmentController.getAssignmentHistory)
// Road distance of the route, which decides second driver (over 30 km) vs helper.
router.get('/assignments/:bookingId/route-distance', authenticate, isOperations, AssignmentController.getRouteDistance)
router.post('/assignments/:bookingId',        authenticate, isOperations, lockGuard('booking', fromParam('bookingId')), validate(assignBookingSchema), AssignmentController.assignBooking)
router.patch('/assignments/:bookingId/status', authenticate, isOperations, lockGuard('booking', fromParam('bookingId')), validate(updateDeliveryStatusSchema), AssignmentController.updateDeliveryStatus)

// How many runs the assigned vehicle makes, and which drop-offs each run serves.
// One truck that shuttles, not several trucks — see the booking_trips migration.
// GET creates the default plan (one run over every drop-off) if none was set, so
// a booking assigned before this existed still opens in the driver app.
//
// Staff-only, NOT isOperations: that list admitted 'client' until 2026-11-19, and these routes have
// no per-client scoping — a client on it could read and re-plan any booking in
// the system, not merely their own. isCrewRelease is the crewing audience
// (admin, IT, fleet, GM, operations) and nobody else.
router.get('/assignments/:bookingId/trips',  authenticate, isCrewRelease, TripController.getTrips)
// Each drop-off's proof state ("Proof missing" / "Proof in review") for the stop card.
router.get('/assignments/:bookingId/dropoff-proof', authenticate, isCrewRelease, DocumentsController.listBookingDropoffs)
router.get('/assignments/:bookingId/pickup-proof', authenticate, isCrewRelease, DocumentsController.listBookingPickups)
router.put('/assignments/:bookingId/trips',  authenticate, isCrewRelease, lockGuard('booking', fromParam('bookingId')), validate(setTripPlanSchema), TripController.setTripPlan)
// When the driver should start so the truck is at the pickup point by the
// client's pick-up time. Required, never the client's own time. Guidance only;
// the driver can still start earlier. Reminded an hour ahead.
router.put('/assignments/:bookingId/driver-call-time', authenticate, isCallTimeDesk, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(driverCallTimeSchema), TripController.setDriverCallTime)

// Pauses on a delivery in transit (weather, breakdown, closed stop…). Reading:
// staff-only for the same reason as the trips above — isOperations admitted
// 'client', and the notes here are never shown to the client. Pausing and
// ending a pause: the Operations Manager and the Company Administrator, with
// booking edit rights. The driver can do neither.
router.get('/assignments/:bookingId/pauses',   authenticate, isCrewRelease, TripController.listPauses)
// Why End Pause is refused right now (the vehicle still has a problem), or null.
router.get('/assignments/:bookingId/pause/vehicle-check', authenticate, isCrewRelease, TripController.pauseVehicleCheck)
router.patch('/assignments/:bookingId/pause',  authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(staffPauseTripSchema), TripController.staffPauseTrip)
router.patch('/assignments/:bookingId/resume', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(staffResumeTripSchema), TripController.staffResumeTrip)
// A breakdown the driver reported, handled without a pause ("truck is moving again").
router.patch('/assignments/:bookingId/breakdown/dismiss', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(dismissBreakdownSchema), TripController.dismissBreakdown)
// Not moving / No location: the office reached the driver ("Checked"); stops the reminders.
router.patch('/assignments/:bookingId/idle/check', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(checkVehicleIdleSchema), TripController.checkVehicleIdle)
// While paused: when it continues (date for the client, date + call time for the driver).
router.patch('/assignments/:bookingId/pause/continuation', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(pauseContinuationSchema), TripController.setPauseContinuation)
// The driver asked to continue ("Ready to continue"); "Not yet" with a reason keeps it paused.
// Ending the pause is the answer "yes" (/resume above).
router.patch('/assignments/:bookingId/resume-request/decline', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(declineResumeRequestSchema), TripController.staffDeclineResume)

// Replacing the driver and/or vehicle of a delivery already on the road. Only
// while the delivery is paused; the booking stays in transit and keeps its
// record. Same desk and rights as ending a pause.
router.get('/assignments/:bookingId/replacements', authenticate, isCrewRelease, AssignmentController.listCrewReplacements)
router.post('/assignments/:bookingId/replace-crew', authenticate, isPauseDesk, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(replaceCrewSchema), AssignmentController.replaceCrew)

// The office finishing the driver's steps when the driver can't (phone stolen
// or dead), and recording an incident on the road (theft, accident…). Same desk
// and rights as pausing; the web keeps the buttons locked until unlocked.
router.post('/assignments/:bookingId/office/trips/:tripId/pickup', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(officeStepSchema), OfficeProgressController.confirmPickup)
router.post('/assignments/:bookingId/office/trip-stops/:tripStopId/delivered', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(officeStepSchema), OfficeProgressController.confirmStop)
router.post('/assignments/:bookingId/office/fleet-return', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(officeStepSchema), OfficeProgressController.confirmFleetReturn)
router.post('/assignments/:bookingId/office/incident', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(officeIncidentSchema), OfficeProgressController.reportIncident)

// Late drop-off confirmations from a previous main driver's phone (after a
// swap), kept for the office: list, accept (recorded with the driver's photo
// and position), dismiss (reason required). The swap dialog's data and the
// delivery's event list are reads like the driving shifts.
router.get('/assignments/:bookingId/late-confirmations', authenticate, isCrewRelease, OfficeProgressController.listLate)
router.post('/assignments/:bookingId/late-confirmations/:lateId/accept', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(lateAcceptSchema), OfficeProgressController.acceptLate)
router.post('/assignments/:bookingId/late-confirmations/:lateId/dismiss', authenticate, isPauseControl, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(lateDismissSchema), OfficeProgressController.dismissLate)
router.get('/assignments/:bookingId/swap-preview', authenticate, isCrewRelease, OfficeProgressController.getSwapPreview)
router.get('/assignments/:bookingId/events', authenticate, isCrewRelease, OfficeProgressController.getEvents)
// The History section's three groups (Approvals / Transaction / Transit), same cards as Transaction History.
router.get('/assignments/:bookingId/activity', authenticate, isCrewRelease, OfficeProgressController.getActivity)

// Times at each stop (arrival, docking, start, finish, departure), with the
// office's corrections. Filling in / correcting one: the pause desk's call.
router.get('/assignments/:bookingId/timeline', authenticate, isCrewRelease, TripController.staffGetTimeline)
router.put('/assignments/:bookingId/timeline', authenticate, isPauseDesk, requireModuleFlag('booking-management', 'can_edit'),
  lockGuard('booking', fromParam('bookingId')), validate(staffSetMilestoneSchema), TripController.staffSetMilestone)

// Incidents raised by drivers from the road — the Reports module. It used to be
// readable by isFleetRead, which admitted 'client': a client could read every
// driver's incident photos and positions. Staff on the Reports desk only now;
// the module tier (reports) is enforced by moduleGuard on top.
router.get('/driver-reports',                 authenticate, isReportsDesk, ReportController.listAllReports)
router.get('/driver-reports/:reportId',       authenticate, isReportsDesk, ReportController.getReport)
router.patch('/driver-reports/:reportId/status', authenticate, isReportsDesk, lockGuard('driver_report', fromParam('reportId')), validate(setReportStatusSchema), ReportController.setReportStatus)
router.patch('/driver-reports/:reportId/classify', authenticate, isReportsTriage, lockGuard('driver_report', fromParam('reportId')), validate(classifyReportSchema), ReportController.classifyReport)
// A vendor's vehicle has no fleet record: the office records the vendor's word
// that it is fixed, which unlocks Resolve. Vendors are the office's to deal with.
router.patch('/driver-reports/:reportId/vendor-fix', authenticate, isReportsTriage, lockGuard('driver_report', fromParam('reportId')), validate(confirmVendorFixSchema), ReportController.confirmVendorFix)

// A driver's in-app emergency call. Operations Managers are rung (Company
// Administrators when there are none); the first to answer gets it. The service
// also checks the caller was one of the people rung.
const isCallDesk = authorize('admin', 'operations_manager')
router.get('/emergency-calls/ringing',          authenticate, isCallDesk, EmergencyCallController.listRinging)
router.post('/emergency-calls/:callId/answer',  authenticate, isCallDesk, EmergencyCallController.answerCall)
router.post('/emergency-calls/:callId/end',     authenticate, isCallDesk, EmergencyCallController.endCallAsStaff)

// Trucks
router.get('/trucks',        authenticate, isFleetRead, TruckController.getAllTrucks)
// Vehicles that need a mechanic rather than a routine check: out of service,
// failed their last BLOWBAGETS, or with an open breakdown/accident report from
// a driver. Before /:id so 'maintenance' is never read as a truck id.
router.get('/trucks/maintenance', authenticate, isCrewRelease, TruckController.getMaintenanceQueue)
router.get('/trucks/:id',    authenticate, isFleetRead, TruckController.getTruckById)
// BLOWBAGETS inspections live on the VEHICLE: the fleet manager records them
// here, and only a vehicle whose latest inspection passed can be picked by
// operations. Read is open to the same roles that can read the fleet so the
// assignment UI can show readiness.
router.get('/trucks/:id/inspections',  authenticate, isFleetRead, TruckController.getTruckInspections)
router.post('/trucks/:id/inspections', authenticate, isFleet, lockGuard('truck', fromParam('id')), validate(recordTruckInspectionSchema), TruckController.recordTruckInspection)
// One item's proof photo for the inspection above, uploaded as it is taken (2026-12-07).
router.post('/trucks/:id/inspection-photo', authenticate, isFleet, lockGuard('truck', fromParam('id')), uploadSingle, validate(inspectionPhotoSchema), TruckController.uploadInspectionPhoto)
// Odometer and routine service. The before-delivery reading rides on the
// inspection above; this is the after-delivery one, once the driver has
// stamped the vehicle back in the lot.
router.post('/trucks/:id/odometer', authenticate, isFleetMaintenance, lockGuard('truck', fromParam('id')), validate(recordOdometerSchema), TruckController.recordOdometer)
router.post('/trucks/:id/services', authenticate, isFleetMaintenance, lockGuard('truck', fromParam('id')), validate(recordServiceSchema), TruckController.recordService)
router.get('/trucks/:id/maintenance', authenticate, isCrewRelease, TruckController.getMaintenanceHistory)
router.post('/trucks',       authenticate, isFleet, validate(createTruckSchema), TruckController.createTruck)
router.patch('/trucks/:id',  authenticate, isFleet, lockGuard('truck', fromParam('id')), validate(updateTruckSchema), TruckController.updateTruck)
router.post('/trucks/:id/archive', authenticate, isFleet, canArchiveFleet, lockGuard('truck', fromParam('id')), TruckController.archiveTruck)
router.post('/trucks/:id/restore', authenticate, isFleet, canArchiveFleet, lockGuard('truck', fromParam('id')), TruckController.restoreTruck)

//Truck Models
router.get('/truck-models',        authenticate, isCatalogRead, TruckModelController.getAllTruckModels)
router.get('/truck-models/:id',    authenticate, isCatalogRead, TruckModelController.getTruckModelById)
router.post('/truck-models',       authenticate, isFleet, validate(createTruckModelSchema), TruckModelController.createTruckModel)
router.patch('/truck-models/:id',  authenticate, isFleet, lockGuard('truck_model', fromParam('id')), validate(updateTruckModelSchema), TruckModelController.updateTruckModel)
router.post('/truck-models/:id/archive', authenticate, isFleet, canArchiveFleet, lockGuard('truck_model', fromParam('id')), TruckModelController.archiveTruckModel)
router.post('/truck-models/:id/restore', authenticate, isFleet, canArchiveFleet, lockGuard('truck_model', fromParam('id')), TruckModelController.restoreTruckModel)


//General Managers
router.get('/general-managers',        authenticate, isAdmin, GeneralManagerController.getAllGeneralManagers)
router.get('/general-managers/:id',    authenticate, isAdmin, GeneralManagerController.getGeneralManagerById)
router.post('/general-managers',       authenticate, isAdmin, validate(createGeneralManagerSchema), GeneralManagerController.createGeneralManager)
router.patch('/general-managers/:id',  authenticate, isAdmin, lockGuard('user', fromParam('id')), validate(updateGeneralManagerSchema), GeneralManagerController.updateGeneralManager)
router.patch('/general-managers/:id/deactivate', authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(deactivateSchema), GeneralManagerController.deactivateGeneralManager)
router.patch('/general-managers/:id/activate',   authenticate, isItAdmin, lockGuard('user', fromParam('id')), GeneralManagerController.activateGeneralManager)
router.delete('/general-managers/:id', authenticate, isItAdmin, lockGuard('user', fromParam('id')), GeneralManagerController.deleteGeneralManager)
router.post('/general-managers/:id/restore', authenticate, isItAdmin, lockGuard('user', fromParam('id')), UserRestoreController.restoreGeneralManager)

//Fleet Managers — isAdmin manages, isFleet can view
router.get('/fleet-admins',        authenticate, isFleet,      FleetAdminController.getAllFleetAdmins)
router.get('/fleet-admins/:id',    authenticate, isFleet,      FleetAdminController.getFleetAdminById)
router.post('/fleet-admins',       authenticate, isAdmin, validate(createFleetAdminSchema), FleetAdminController.createFleetAdmin)
router.patch('/fleet-admins/:id',  authenticate, isAdmin, lockGuard('user', fromParam('id')), validate(updateFleetAdminSchema), FleetAdminController.updateFleetAdmin)
router.patch('/fleet-admins/:id/deactivate', authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(deactivateSchema), FleetAdminController.deactivateFleetAdmin)
router.patch('/fleet-admins/:id/activate',   authenticate, isItAdmin, lockGuard('user', fromParam('id')), FleetAdminController.activateFleetAdmin)
router.delete('/fleet-admins/:id', authenticate, isItAdmin, lockGuard('user', fromParam('id')), FleetAdminController.deleteFleetAdmin)
router.post('/fleet-admins/:id/restore', authenticate, isItAdmin, lockGuard('user', fromParam('id')), UserRestoreController.restoreFleetManager)

//Operations Managers — isAdmin manages, isOperations can view
router.get('/operations-admins',        authenticate, isOperations, OperationsAdminController.getAllOperationsAdmins)
router.get('/operations-admins/:id',    authenticate, isOperations, OperationsAdminController.getOperationsAdminById)
router.post('/operations-admins',       authenticate, isAdmin,  validate(createOperationsAdminSchema), OperationsAdminController.createOperationsAdmin)
router.patch('/operations-admins/:id',  authenticate, isAdmin,  lockGuard('user', fromParam('id')), validate(updateOperationsAdminSchema), OperationsAdminController.updateOperationsAdmin)
router.patch('/operations-admins/:id/deactivate', authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(deactivateSchema), OperationsAdminController.deactivateOperationsAdmin)
router.patch('/operations-admins/:id/activate',   authenticate, isItAdmin, lockGuard('user', fromParam('id')), OperationsAdminController.activateOperationsAdmin)
router.delete('/operations-admins/:id', authenticate, isItAdmin, lockGuard('user', fromParam('id')), OperationsAdminController.deleteOperationsAdmin)
router.post('/operations-admins/:id/restore', authenticate, isItAdmin, lockGuard('user', fromParam('id')), UserRestoreController.restoreOperationsAdmin)

//IT Admins — the IT Administrator's own business since 2026-10-24: the Company
// Administrator no longer sees or manages them. A new IT Admin is only ever made
// through the handover below (there is no plain create).
router.get('/it-admins',        authenticate, isItAdmin, ITAdminController.getAllITAdmins)
// The handover, run by the outgoing IT Admin on themselves (2026-10-25): start
// the 30-day render, add the successor (now or later), resend their sign-in
// email, replace them, or cancel. It ends when the successor sets a password.
// The General Manager handles it whenever the IT Administrator is not there
// (2026-11-27): status and the successor steps; the service checks they are the
// active General Manager. Start and cancel stay the IT Administrator's own.
router.get('/it-admins/handover',                  authenticate, isHandoverHandler, ITAdminController.getHandoverStatus)
// Every step below asks the caller to re-enter their own password first
// (2026-12-03, IT Administrator and General Manager alike): stepUpLimiter caps
// the guesses, requirePassword checks it and drops it from the body.
const pw = (action: string) => [stepUpLimiter, requirePassword(action)]
router.post('/it-admins/handover/start',           authenticate, isItAdmin, ...pw('Start IT Administrator handover'), validate(startHandoverSchema), ITAdminController.startHandover)
// Continue on the replacement form checks the email and mobile first (2026-12-06), no password.
router.post('/it-admins/handover/successor/check', authenticate, isHandoverHandler, validate(checkSuccessorSchema), ITAdminController.checkSuccessor)
router.post('/it-admins/handover/successor',       authenticate, isHandoverHandler, ...pw('Add replacement IT Administrator'), validate(itAdminSuccessorSchema), ITAdminController.addSuccessor)
router.post('/it-admins/handover/successor/resend', authenticate, isHandoverHandler, ...pw('Resend replacement sign-in email'), ITAdminController.resendSuccessor)
router.post('/it-admins/handover/successor/replace', authenticate, isHandoverHandler, ...pw('Replace replacement IT Administrator'), ITAdminController.replaceSuccessor)
router.post('/it-admins/handover/cancel',          authenticate, isHandoverHandler, ...pw('Cancel IT Administrator handover'), ITAdminController.cancelHandover)
// The IT Administrator can't be reached (2026-11-27): the General Manager asks
// to take over (the IT Administrator is emailed and can cancel for 3 days), or,
// with no IT Administrator on record at all, adds one. The service checks the
// caller is the active General Manager.
// The General Manager starts the IT Administrator's normal 30-day handover for
// them (2026-12-06), e.g. after a resignation letter: not a takeover; the IT
// Administrator is emailed, keeps their account, and can cancel it.
router.post('/it-admins/handover/start-for',       authenticate, isGm, ...pw('Start IT Administrator handover for them'), validate(startHandoverSchema), ITAdminController.startHandoverFor)
router.post('/it-admins/handover/takeover',        authenticate, isGm, ...pw('Take over IT Administrator'), validate(startTakeoverSchema), ITAdminController.startTakeover)
router.post('/it-admins/handover/empty-seat',      authenticate, isGm, ...pw('Add IT Administrator to empty seat'), validate(itAdminSuccessorSchema), ITAdminController.addToEmptySeat)
// Immediate revocation (2026-12-01): dismissal or a suspected compromised
// account. The IT Administrator is suspended at once and the General Manager
// stands in. Restore undoes it while nobody has confirmed as the new one.
router.post('/it-admins/handover/revoke',          authenticate, isGm, ...pw('Deactivate IT Administrator'), validate(revokeItAdminSchema), ITAdminController.revokeNow)
router.post('/it-admins/handover/restore',         authenticate, isGm, ...pw('Activate IT Administrator'), ITAdminController.restoreRevoked)
// No stand-in to name since 2026-11-27: the General Manager takes over on day 30.
router.get('/it-admins/:id',    authenticate, isItAdmin, ITAdminController.getITAdminById)
router.patch('/it-admins/:id',  authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(updateITAdminSchema), ITAdminController.updateITAdmin)
router.patch('/it-admins/:id/deactivate', authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(deactivateSchema), ITAdminController.deactivateITAdmin)
router.patch('/it-admins/:id/activate',   authenticate, isItAdmin, lockGuard('user', fromParam('id')), ITAdminController.activateITAdmin)
router.delete('/it-admins/:id', authenticate, isItAdmin, lockGuard('user', fromParam('id')), ITAdminController.deleteITAdmin)
router.post('/it-admins/:id/restore', authenticate, isItAdmin, lockGuard('user', fromParam('id')), UserRestoreController.restoreITAdmin)

// The IT Administrator's account security actions, for every account but their
// own (account-security.service.ts): a temporary password shown once, and
// Activate with a new password for an account whose password may be known.
router.post('/users/:id/reset-password',      authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(resetPasswordSchema), AccountSecurityController.resetPassword)
router.post('/users/:id/activate-with-reset', authenticate, isItAdmin, lockGuard('user', fromParam('id')), validate(resetPasswordSchema), AccountSecurityController.activateWithReset)

//Fetch all users
router.get('/users',       authenticate, isAdmin, UserController.getUsers)
router.get('/users/stats', authenticate, isAdmin, UserController.getUserStats)
router.get('/user-directory', authenticate, isAdmin, UserController.getUserDirectory)

// Password reset queues. Both admin roles reach these routes; which REQUESTS each
// one may act on is enforced in the service (admin handles drivers + clients,
// it_admin handles staff), because authorize() cannot express that split.
router.get('/password-resets',             authenticate, isAdmin, PasswordResetController.listRequests)
router.post('/password-resets/:id/send',   authenticate, isAdmin, lockGuard('password_reset', fromParam('id')), PasswordResetController.sendLink)
router.patch('/password-resets/:id/cancel', authenticate, isAdmin, lockGuard('password_reset', fromParam('id')), PasswordResetController.cancelRequest)

// App access for vendor-supplied drivers. Reading the access state stays open to
// the booking desk (the driver picker shows it); sending a passkey link is the
// IT Administrator's. No Revoke / Restore since 2026-11-11: a vendor driver is
// deactivated or archived like a company driver.
router.get('/external-drivers',                  authenticate, isCrewRelease, ExternalDriverController.list)
router.get('/external-drivers/:userId/access',   authenticate, isCrewRelease, ExternalDriverController.getAccessStatus)
router.post('/external-drivers/:userId/reinvite', authenticate, isItAdmin, lockGuard('user', fromParam('userId')), ExternalDriverController.reinvite)

//Module permissions (RBAC) — managed by admin / it_admin
router.get('/users/:id/permissions', authenticate, isAdmin, PermissionsController.getUserPermissions)
router.put('/users/:id/permissions', authenticate, isAdmin, lockGuard('user', fromParam('id')), validate(replacePermissionsSchema), PermissionsController.setUserPermissions)

// Audit logs — the business trail. Company Admin and IT Admin can both READ it
// (IT Admin is who investigates), and neither can write or delete: rows are
// only ever inserted by logEvent().
router.get('/audit-logs',        authenticate, isAdmin, AuditLogController.getAllLogs)
router.get('/audit-logs/stats',  authenticate, isAdmin, AuditLogController.getLogStats)
// An export is a GET, which moduleGuard maps to can_view, so the export tier
// has to be named here or it would mean nothing. Registered before /:id.
router.get('/audit-logs/export', authenticate, isAdmin, requireModuleFlag('audit-logs', 'can_export'), AuditLogController.exportLogs)
router.get('/audit-logs/:id',    authenticate, isAdmin, AuditLogController.getLogById)

// System logs — the technical trail. IT Admin ONLY. Stack traces, provider
// error codes and internals are not the Company Admin's to read, which is why
// these do not sit behind isAdmin like the audit routes above.
router.get('/system-logs',              authenticate, isItAdmin, SystemLogController.getAllLogs)
router.get('/system-logs/stats',        authenticate, isItAdmin, SystemLogController.getLogStats)
router.get('/system-logs/export',       authenticate, isItAdmin, SystemLogController.exportLogs)
router.get('/system-logs/:id',          authenticate, isItAdmin, SystemLogController.getLogById)
router.patch('/system-logs/:id/resolve', authenticate, isItAdmin, SystemLogController.setResolved)
// Grouped errors (Sentry-style): the issue is what gets resolved, not each row.
router.get('/system-log-issues',        authenticate, isItAdmin, SystemLogController.getIssues)
router.get('/system-log-issues/:id',    authenticate, isItAdmin, SystemLogController.getIssue)
router.patch('/system-log-issues/:id',  authenticate, isItAdmin, SystemLogController.actOnIssue)

// IT Admin dashboard — system health, sign-in security and the account roster
// in one read. IT Admin only, for the same reason as the system logs above.
router.get('/it-dashboard', authenticate, isItAdmin, ItDashboardController.getSummary)
router.get('/it-dashboard/trend', authenticate, isItAdmin, ItDashboardController.getTrend)
router.get('/it-dashboard/accounts',   authenticate, isItAdmin, ItDashboardController.getAccounts)
router.get('/it-dashboard/logistics',  authenticate, isItAdmin, ItDashboardController.getLogistics)
router.get('/it-dashboard/activities', authenticate, isItAdmin, ItDashboardController.getActivities)

// Staff dashboards — each desk's queues, plus the Company Administrator's
// analytics. Counts and short reference lists only.
router.get('/dashboard', authenticate, authorize('admin', 'it_admin', 'general_manager', 'operations_manager', 'fleet_manager'), StaffDashboardController.getSummary)

// Document Management — a library over every stored file, plus paperwork staff
// attach to a booking. Derived files (proof photos, client attachments, fleet
// receipts) are read-only; only staff uploads are reviewed or archived.
// moduleGuard maps GET/POST/PATCH to view/create/edit; export and archive have
// no verb of their own, so their tier is named explicitly.
router.get('/documents',                authenticate, isDocuments, DocumentsController.listDocuments)
router.get('/documents/export',         authenticate, isDocuments, requireModuleFlag('document-management', 'can_export'), DocumentsController.exportDocuments)
router.get('/documents/bookings',       authenticate, isDocuments, DocumentsController.searchBookings)
router.get('/documents/bookings/:bookingId/dropoffs', authenticate, isDocuments, DocumentsController.listBookingDropoffs)
router.get('/documents/bookings/:bookingId/pickups', authenticate, isDocuments, DocumentsController.listBookingPickups)
router.get('/documents/vehicles',       authenticate, isDocuments, DocumentsController.searchVehicles)
router.get('/documents/other-labels',   authenticate, isDocuments, DocumentsController.listOtherLabels)
router.get('/documents/folders',        authenticate, isDocuments, DocumentsController.listFolders)
router.post('/documents',               authenticate, isDocuments, handleDocumentUpload, validate(uploadStaffDocumentsSchema), DocumentsController.uploadDocuments)
router.post('/documents/:id/archive',   authenticate, isDocuments, requireModuleFlag('document-management', 'can_delete'), DocumentsController.archiveDocument)
router.post('/documents/:id/restore',   authenticate, isDocuments, requireModuleFlag('document-management', 'can_delete'), DocumentsController.restoreDocument)

//upload
router.post('/upload/image', authenticate, isFleet, uploadSingle, UploadController.uploadImage)
router.post('/upload/fleet-photo', authenticate, isFleetMaintenance, uploadSingle, UploadController.uploadFleetRecordPhoto)

// Handling Codes
router.get('/handling-codes',        authenticate, isCatalogRead, CargoCatalogController.getAllHandlingCodes)
router.get('/handling-codes/:id',    authenticate, isCatalogRead, CargoCatalogController.getHandlingCodeById)
router.post('/handling-codes',       authenticate, isAdmin, validate(createHandlingCodeSchema), CargoCatalogController.createHandlingCode)
router.patch('/handling-codes/:id',  authenticate, isAdmin, lockGuard('handling_code', fromParam('id')), validate(updateHandlingCodeSchema), CargoCatalogController.updateHandlingCode)
router.delete('/handling-codes/:id', authenticate, isAdmin, lockGuard('handling_code', fromParam('id')), CargoCatalogController.deleteHandlingCode)

// Commodities
router.get('/commodities',        authenticate, isCatalogRead, CargoCatalogController.getAllCommodities)
router.get('/commodities/:id',    authenticate, isCatalogRead, CargoCatalogController.getCommodityById)
router.post('/commodities',       authenticate, isAdmin, validate(createCommoditySchema), CargoCatalogController.createCommodity)
router.patch('/commodities/:id',  authenticate, isAdmin, lockGuard('commodity', fromParam('id')), validate(updateCommoditySchema), CargoCatalogController.updateCommodity)
router.delete('/commodities/:id', authenticate, isAdmin, lockGuard('commodity', fromParam('id')), CargoCatalogController.deleteCommodity)

// Products — supports ?commodity_id= filter on GET /products
router.get('/products',        authenticate, isCatalogRead, CargoCatalogController.getAllProducts)
router.get('/products/:id',    authenticate, isCatalogRead, CargoCatalogController.getProductById)
router.post('/products',       authenticate, isAdmin, validate(createProductSchema), CargoCatalogController.createProduct)
router.patch('/products/:id',  authenticate, isAdmin, lockGuard('product', fromParam('id')), validate(updateProductSchema), CargoCatalogController.updateProduct)
router.delete('/products/:id', authenticate, isAdmin, lockGuard('product', fromParam('id')), CargoCatalogController.deleteProduct)

//landline prefixes
router.get('/landline-prefixes',        authenticate, isCatalogRead, LandlinePrefixController.getAllLandlinePrefixes)
router.get('/landline-prefixes/:id',    authenticate, isCatalogRead, LandlinePrefixController.getLandlinePrefixById)
router.post('/landline-prefixes',       authenticate, isAdmin, validate(createLandlinePrefixSchema), LandlinePrefixController.createLandlinePrefix)
router.patch('/landline-prefixes/:id',  authenticate, isAdmin, lockGuard('landline_prefix', fromParam('id')), validate(updateLandlinePrefixSchema), LandlinePrefixController.updateLandlinePrefix)
router.delete('/landline-prefixes/:id', authenticate, isAdmin, lockGuard('landline_prefix', fromParam('id')), LandlinePrefixController.deleteLandlinePrefix)

// Vehicle types: managed on System Maintenance (admin), read by the truck model
// form and vehicle form (fleet) and the vendor-vehicle picker (operations), so
// reads are staff-wide and only the writes carry the system-maintenance tier.
// Deliberately not in MODULE_ROUTE_MAP, which would gate the reads too.
const isStaffRead = authorize('admin', 'it_admin', 'fleet_manager', 'general_manager', 'operations_manager')
router.get('/vehicle-types',        authenticate, isStaffRead, VehicleTypeController.getAllVehicleTypes)
router.get('/vehicle-types/:id',    authenticate, isStaffRead, VehicleTypeController.getVehicleTypeById)
router.post('/vehicle-types',       authenticate, isAdmin, requireModuleFlag('system-maintenance', 'can_create'), validate(createVehicleTypeSchema), VehicleTypeController.createVehicleType)
router.patch('/vehicle-types/:id',  authenticate, isAdmin, requireModuleFlag('system-maintenance', 'can_edit'), lockGuard('vehicle_type', fromParam('id')), validate(updateVehicleTypeSchema), VehicleTypeController.updateVehicleType)
router.delete('/vehicle-types/:id', authenticate, isAdmin, requireModuleFlag('system-maintenance', 'can_delete'), lockGuard('vehicle_type', fromParam('id')), VehicleTypeController.deleteVehicleType)

export default router