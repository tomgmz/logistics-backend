import dotenv from 'dotenv';
import express, { Request, Response, NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import swaggerUi from 'swagger-ui-express';
import basicAuth from 'express-basic-auth';
import { swaggerSpec } from './swagger/swagger.config.js';
import adminRoutes from './routes/admin.route.js';
import { authenticate, verifyCsrfToken } from './middlewares/auth.middleware.js';
import { moduleGuard } from './middlewares/moduleAccess.middleware.js';
import clientRoutes from './routes/client.routes.js';
import routeOptimizationRoutes from './routes/routeOptimization.route.js';
import supportRoutes from './routes/support.routes.js';
import supportChatRoutes from './routes/support-chat.routes.js';
import authRoutes from './routes/auth.route.js';
import directionsRouter from './routes/directions.routes.js'
import placesRouter from './routes/places.routes.js'
import driverRoutes from './routes/driver.route.js'
import uploadRoutes from './routes/upload.route.js'
import { adminLimiter } from './middlewares/rateLimit.middleware.js';
import messagingRoutes from './routes/messaging.routes.js'
import notificationsRoutes from './routes/notifications.routes.js'
import transactionHistoryRoutes from './routes/transaction-history.routes.js'
import lockRoutes from './routes/locks.routes.js'
import publicRoutes from './routes/public.routes.js'
import { startFleetRecheckScheduler } from './services/notification/fleet-recheck.scheduler.js'
import { startCompletionScheduler } from './services/notification/completion.scheduler.js'
import { startLicenseExpiryScheduler } from './services/notification/license-expiry.scheduler.js'
import { startRegistrationExpiryScheduler } from './services/notification/registration-expiry.scheduler.js'
import { startContractExpiryScheduler } from './services/notification/contract-expiry.scheduler.js'
import { startClientDataExportScheduler } from './services/admin/client-data-export.service.js'
import { startDriverCallScheduler } from './services/notification/driver-call.scheduler.js'
import { startPauseContinuationScheduler } from './services/notification/pause-continuation.scheduler.js'
import { startDelayScheduler } from './services/notification/delay.scheduler.js'
import { startLateStartScheduler } from './services/notification/late-start.scheduler.js'
import { startVehicleIdleScheduler } from './services/notification/vehicle-idle.scheduler.js'
import { startProofMissingScheduler } from './services/notification/proof-missing.scheduler.js'
import { startSupportChatScheduler } from './services/support/support-chat.scheduler.js'
import { startBreakdownScheduler } from './services/notification/breakdown.scheduler.js'
import { startLateConfirmationScheduler } from './services/notification/late-confirmation.scheduler.js'
import { startItAdminRenderScheduler } from './services/admin/it-admin-render.scheduler.js'
import { startSystemLogIssueScheduler } from './services/admin/system-log-issues.scheduler.js'
import { startLogRetentionScheduler } from './services/admin/log-retention.scheduler.js'
import { requestMetrics, startRequestMetrics } from './lib/request-metrics.js'
import { startLocationPruneScheduler } from './services/driver/tracking.service.js'
import { reportEmailLinkBaseUrl } from './lib/mailer.js'
import { reportWebauthnConfig } from './lib/webauthn-config.js'
import { requestContext } from './lib/request-context.js'
import { logSystem } from './lib/log-system.js'
import { fileUrls } from './middlewares/fileUrls.middleware.js'
import { clientRedact } from './middlewares/clientRedact.middleware.js'
import filesRoutes from './routes/files.routes.js'
import dataExportRoutes from './routes/data-export.routes.js'
import webhooksRoutes from './routes/webhooks.routes.js'
import userGuideRoutes from './routes/user-guide.routes.js'
import { allowedOrigins } from './lib/allowed-origins.js'

dotenv.config();

const app = express();
const PORT: number = Number(process.env.PORT) || 4000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

app.use((req, res, next) => {
  console.log(`>>> ${req.method} ${req.path}`)
  next()
})

// Trust proxy
app.set('trust proxy', 1);

// Requests per minute, failures and wait times for the IT Administrator
// dashboard (lib/request-metrics.ts). First, so refused requests count too.
app.use(requestMetrics);

// SECURITY
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  contentSecurityPolicy: IS_PRODUCTION ? {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
    },
  } : false,
}));

// CORS
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  exposedHeaders: ['x-access-token'],
}));


// MIDDLEWARE
app.use(cookieParser(process.env.COOKIE_SECRET));

// Opens the per-request store the loggers read from (request id, path,
// method, and the user id once authenticate() resolves it). Carries no IP or
// other network identifier — see lib/request-context.ts.
app.use(requestContext);
app.use(express.json({
  limit: '10mb',
  // Webhook signatures (Resend/Svix) are over the exact bytes sent, so those
  // routes keep the raw body next to the parsed one.
  verify: (req, _res, buf) => {
    if ((req as { url?: string }).url?.startsWith('/api/webhooks/')) (req as unknown as { rawBody?: Buffer }).rawBody = buf
  },
}));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
// Private file storage: signed links in, r2:// references stored, signed links out.
app.use(fileUrls);
// Fields a client never receives (a driver's license number); see the middleware.
app.use(clientRedact);

if (!IS_PRODUCTION) {
  app.use(morgan('dev'));
  app.use((req: Request, res: Response, next: NextFunction) => {
    console.log(`${req.method} ${req.path}`, {
      cookies: Object.keys(req.cookies || {}),
      body: req.method !== 'GET' ? redactSecrets(req.body) : undefined,
    });
    next();
  });
}

/**
 * The request body for the dev console, with secrets masked. Passwords, sign-in
 * codes, reset/enrolment tokens and the like are what a sign-in or reset body
 * is made of, and a terminal is not a place to keep them, even locally.
 */
function redactSecrets(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(redactSecrets);
  if (!body || typeof body !== 'object') return body;
  return Object.fromEntries(Object.entries(body).map(([key, value]) => [
    key,
    /password|passcode|otp|^code$|token|secret|credential|assertion|signature/i.test(key)
      ? '[redacted]'
      : redactSecrets(value),
  ]));
}

// SWAGGER
app.use(
  '/api-docs',
  basicAuth({
    users: { [process.env.SWAGGER_USER!]: process.env.SWAGGER_PASSWORD! },
    challenge: true,
    realm: 'swagger-only',
  }),
  swaggerUi.serve,
  swaggerUi.setup(swaggerSpec)
);

// ROUTES

// CSRF, at last actually enforced. `verifyCsrfToken` had been written and
// exported months ago and mounted precisely nowhere, so the web app's careful
// token dance protected nothing. It is mounted here, ahead of everything that
// writes, rather than route by route where the next new route would forget it.
//
// /api/auth is excluded: login and the token endpoint are how a session — and
// its CSRF cookie — come into existence in the first place. The middleware also
// waves through Bearer-authenticated callers (the driver app) and all safe
// methods, so this only ever applies to a cookie-carrying browser write.
app.use('/api/auth/csrf', authRoutes)
app.use('/api/auth', authRoutes);

// Sealed file links (lib/file-links.ts): read-only, the token is the permission.
app.use('/api/files', filesRoutes);

// A client's data export link (emailed once sign-in has closed): GET only, the token is the permission.
app.use('/api/data-export', dataExportRoutes);

// Callbacks from outside services (email delivery events). No cookie session:
// each route checks its own shared secret, so CSRF does not apply.
app.use('/api/webhooks', webhooksRoutes);

app.use('/api', verifyCsrfToken);

// Anonymous, read-only aggregates for the marketing site (GET only, so CSRF
// has nothing to check).
app.use('/api/public', publicRoutes);

app.use('/api/booking', clientRoutes);
app.use('/api/route-optimization', routeOptimizationRoutes);
app.use('/api/directions', directionsRouter);
app.use('/api/places', placesRouter);
app.use('/api/driver', driverRoutes)
app.use('/api/admin', authenticate, adminLimiter, moduleGuard, adminRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/messaging', messagingRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/user-guide', userGuideRoutes);

// Client support: the help assistant + conversations with our team (tickets removed 2026-12-07).
app.use('/api/support', supportRoutes);
app.use('/api/support', supportChatRoutes);

// Record locks: who is editing what, so two staff never edit one record at once.
// The write guard on each mutating route is the real gate — see lib/record-lock.
app.use('/api/locks', lockRoutes);

// Staff transaction history. Separate from /api/booking so it answers to the
// transaction-history module rather than booking-management.
app.use('/api/transaction-history', transactionHistoryRoutes);

// HEALTH CHECK
// serverTime stays: the web and driver app set their clocks from it
// (utils/serverTime.ts, lib/serverTime.ts), and every response's Date header
// carries the time anyway. The environment name is gone (security review
// 2026-11-19, F-12): nothing reads it and it only helps someone probing.
app.get('/api/health', (req: Request, res: Response) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    serverTime: Date.now(),
  });
});

app.get('/', (req: Request, res: Response) => {
  res.json({ status: 'OK', message: 'Logistics Backend API is running...' });
});

// 404
app.use((req: Request, res: Response) => {
  res.status(404).json({ status: 'error', message: 'Route not found' });
});

// GLOBAL ERROR HANDLER
// Every unhandled throw in the app lands here. It used to console.error and
// nothing else, so on Render the entire crash history vanished at the next
// restart and the IT Admin had no way to see that anything had failed. It now
// also lands in system_logs, which is what makes that page show anything.
app.use((err: Error, req: Request, res: Response, next: NextFunction) => {
  // A website we don't allow calling the API (bots, old domains) is a refusal,
  // not a server failure: 403 and a warning, not a 500 and an error issue
  // (168 of these were counted as server errors by 2026-11-21).
  if (err?.message === 'Not allowed by CORS') {
    logSystem({
      log_level:  'warn',
      event_type: 'auth_event',
      source:     'cors',
      message:    'Request from a website that is not allowed to use the API',
      metadata:   { origin: req.headers.origin ?? null },
    });
    res.status(403).json({ status: 'error', message: 'Not allowed' });
    return;
  }

  console.error('GLOBAL ERROR:', {
    message: err.message,
    stack: err.stack,
    path: req.path,
    method: req.method,
  });

  logSystem({
    log_level:  'error',
    event_type: 'server_error',
    source:     'global-error-handler',
    message:    err.message || 'Unhandled error',
    metadata:   { stack: err.stack, name: err.name },
  });

  res.status(500).json({
    status: 'error',
    message: IS_PRODUCTION ? 'Internal server error' : err.message,
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Backend running on port ${PORT}`);
  startRequestMetrics();
  console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`Allowed origins:`, allowedOrigins);
  reportEmailLinkBaseUrl();
  reportWebauthnConfig();

  // A local copy pointed at the production database (test runs) must not run
  // the production jobs a second time.
  if (process.env.DISABLE_SCHEDULERS === '1') {
    console.log('Schedulers disabled (DISABLE_SCHEDULERS=1)');
    return;
  }

  // Reminds the fleet manager to re-run BLOWBAGETS the day before a booking
  // dispatches and again on the day itself.
  startFleetRecheckScheduler();
  startCompletionScheduler();
  startLicenseExpiryScheduler();
  // Tells Fleet Managers + Company Administrators a month before a vehicle's
  // registration expires.
  startRegistrationExpiryScheduler();
  startContractExpiryScheduler();
  startClientDataExportScheduler();
  // Reminds the crew one hour before the driver's call time.
  startDriverCallScheduler();
  // Paused deliveries: reminds the crew before the continuation call time and
  // the office when it passes still paused.
  startPauseContinuationScheduler();
  // Flags a booking whose truck is not at the pick-up point by the client's pick-up time, and tells the client.
  startDelayScheduler();
  // Flags a booking still Assigned 15 min after its call time; tells the drivers + office.
  startLateStartScheduler();
  // Flags a truck on the road that has not moved for 30 min, or whose phone went quiet; tells the office.
  startVehicleIdleScheduler();
  // Reminds the office each office morning about drop-offs with no proof (no photo, no approved Proof of Delivery).
  startProofMissingScheduler();
  startSupportChatScheduler();
  // Reminds the office every 15 min about a driver-reported breakdown with no decision.
  startBreakdownScheduler();
  startLateConfirmationScheduler();
  startItAdminRenderScheduler();
  startSystemLogIssueScheduler();
  // Log retention: audit + system logs 3 months on screen, 12 months kept;
  // info system logs and sign-in history 3 months.
  startLogRetentionScheduler();

  // Drops driver position breadcrumbs past their retention window. The live
  // position table is one row per driver and never needs pruning; the history
  // behind it grows with every ping.
  startLocationPruneScheduler();
});

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

export default app;