import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.join(process.cwd(), 'backend', '.env') });
dotenv.config({ path: path.join(process.cwd(), '.env') });
dotenv.config();

import express, { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import http from 'http';
import cors from 'cors';
import helmet from 'helmet';
import multer from 'multer';

import { authenticate } from './server/auth.js';
import { requireEmployeeCornerEnabled, requireTenantContext } from './server/middleware/tenant.js';
import { initSocket, getIO } from './server/socket.js';
import { isAllowedOrigin } from './server/utils/origins.js';
import { globalApiLimiter } from './server/utils/rateLimiters.js';

import authRouter from './server/routes/auth.js';
import projectsRouter from './server/routes/projects.js';
import phasesRouter from './server/routes/phases.js';
import tasksRouter from './server/routes/tasks.js';
import issuesRouter from './server/routes/issues.js';
import risksRouter from './server/routes/risks.js';
import alertsRouter from './server/routes/alerts.js';
import workloadRouter from './server/routes/workload.js';
import notificationsRouter from './server/routes/notifications.js';
import pushRouter from './server/routes/push.js';
import chatRouter from './server/routes/chat.js';
import callsRouter from './server/routes/calls.js';
import changelogRouter from './server/routes/changelog.js';
import budgetRouter from './server/routes/budget.js';
import portfolioRouter from './server/routes/portfolio.js';
import documentsRouter from './server/routes/documents.js';
import calendarRouter from './server/routes/calendar.js';
import usersRouter from './server/routes/users.js';
import rolesRouter from './server/routes/roles.js';
import permissionsRouter from './server/routes/permissions.js';
import leaveRouter from './server/routes/leave.js';
import employeeCornerRouter from './server/routes/employeeCorner.js';
import attendanceRouter from './server/routes/attendance.js';
import payslipsRouter from './server/routes/payslips.js';
import superAdminRouter from './server/routes/superAdmin.js';
import companyRemindersRouter from './server/routes/companyReminders.js';
import selfNotesRouter from './server/routes/selfNotes.js';
import { processDueReminders } from './server/services/reminderService.js';
import { processDueCompanyReminders } from './server/services/companyReminderService.js';

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);

const httpServer = http.createServer(app);

// Initialize Socket.IO
initSocket(httpServer);

// Strict CORS configuration for production & development
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (server-to-server, curl, mobile apps)
      if (!origin) return callback(null, true);
      if (isAllowedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Cookie'],
  })
);

// CSRF Origin/Referer guard for cookie-authenticated state-changing /api/* requests
app.use('/api', (req: Request, res: Response, next: NextFunction) => {
  const method = req.method.toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    return next();
  }

  const cookieHeader = req.headers.cookie || '';
  const hasSessionCookie =
    /(?:^|;\s*)ff_session=/.test(cookieHeader) || /(?:^|;\s*)ff_user_id=/.test(cookieHeader);

  if (!hasSessionCookie) {
    return next();
  }

  const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : '';
  let candidateOrigin = originHeader;

  if (!candidateOrigin && typeof req.headers.referer === 'string') {
    try {
      candidateOrigin = new URL(req.headers.referer).origin;
    } catch {
      candidateOrigin = '';
    }
  }

  if (!candidateOrigin || !isAllowedOrigin(candidateOrigin)) {
    return res.status(403).json({ error: 'Forbidden: Cross-origin request blocked.' });
  }

  return next();
});

// Global API rate limiter
app.use('/api', globalApiLimiter);

// Route Socket.IO polling requests directly to Socket.IO engine (prior to JSON body parsing)
app.use((req, res, next) => {
  if (req.url.startsWith('/socket.io') && !res.headersSent) {
    const ioInstance = getIO();
    if (ioInstance) {
      (ioInstance.engine as any).handleRequest(req, res);
      return;
    }
  }
  next();
});

// Middleware
app.use(express.json({ limit: '1mb' }));

// Public health check and root endpoints (zero authentication dependency)
app.get('/', (req, res) => {
  res.json({
    service: 'Fern & Foley — Projects API',
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'Fern & Foley — Projects API',
    timestamp: new Date().toISOString(),
  });
});

// Global Auth Middleware
app.use(authenticate);

// Authentication & SuperAdmin
app.use('/api/auth', authRouter);
app.use('/api/super-admin', superAdminRouter);

// Internal cron endpoint for processing due reminders (protected by CRON_SECRET)
app.post('/api/internal/process-reminders', async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  const expectedHeader = secret ? `Bearer ${secret}` : '';
  const isAuthorized =
    Boolean(secret) &&
    authHeader.length > 0 &&
    crypto.timingSafeEqual(
      crypto.createHash('sha256').update(authHeader).digest(),
      crypto.createHash('sha256').update(expectedHeader).digest()
    );
  if (!isAuthorized) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const [personalResult, companyResult] = await Promise.all([
      processDueReminders().catch((err) => {
        console.error('[Internal] processDueReminders failed:', err);
        return { processed: 0, emailsSent: 0 };
      }),
      processDueCompanyReminders().catch((err) => {
        console.error('[Internal] processDueCompanyReminders failed:', err);
        return { processed: 0, sent: 0, skippedLate: 0, failed: 0 };
      }),
    ]);
    return res.json({
      ...personalResult,
      companyReminders: companyResult,
    });
  } catch (error) {
    console.error('[Internal] process-reminders failed:', error);
    return res.status(500).json({ error: 'Failed to process reminders' });
  }
});

// Domain Routers (Tenant-Scoped)
app.use('/api/projects', requireTenantContext, projectsRouter);
app.use('/api', requireTenantContext, phasesRouter);
app.use('/api/tasks', requireTenantContext, tasksRouter);

app.post('/api/quality-checks/:id/toggle', requireTenantContext, (req, res, next) => {
  req.url = `/quality-checks/${req.params.id}/toggle`;
  tasksRouter(req, res, next);
});

app.use('/api/issues', requireTenantContext, issuesRouter);
app.use('/api/risks', requireTenantContext, risksRouter);
app.use('/api/alerts', requireTenantContext, alertsRouter);
app.use('/api/workload', requireTenantContext, workloadRouter);
app.use('/api/calendar', requireTenantContext, calendarRouter);
app.use('/api/company-reminders', requireTenantContext, companyRemindersRouter);
app.use('/api/self-notes', requireTenantContext, selfNotesRouter);
app.use('/api/users', requireTenantContext, usersRouter);
app.use('/api/roles', requireTenantContext, rolesRouter);
app.use('/api/permissions', requireTenantContext, permissionsRouter);

// Phase 2 Routers (Tenant-Scoped)
app.use('/api/notifications', requireTenantContext, notificationsRouter);
app.use('/api/push', requireTenantContext, pushRouter);
app.use('/api/calls', requireTenantContext, callsRouter);
app.use('/api', requireTenantContext, chatRouter);
app.use('/api/projects', requireTenantContext, changelogRouter);
app.use('/api/projects', requireTenantContext, budgetRouter);
app.use('/api/portfolio', requireTenantContext, portfolioRouter);
app.use('/api', requireTenantContext, documentsRouter);
app.use('/api/leave', requireTenantContext, leaveRouter);
app.use('/api/employee-corner', requireTenantContext, requireEmployeeCornerEnabled, employeeCornerRouter);
app.use('/api/attendance', requireTenantContext, attendanceRouter);
app.use('/api/payslips', requireTenantContext, payslipsRouter);

// Global Express error handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[Server Error]:', err);

  if (err?.message === 'Not allowed by CORS') {
    return res.status(403).json({ error: 'Forbidden: Origin not allowed by CORS policy.' });
  }

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Uploaded file exceeds the maximum allowed size limit.' });
    }
    return res.status(400).json({ error: err.message });
  }

  if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && 'body' in err)) {
    return res.status(400).json({ error: 'Invalid JSON request payload.' });
  }

  const isProd = process.env.NODE_ENV === 'production';
  return res.status(err?.status || 500).json({
    error: isProd ? 'Internal server error' : err?.message || 'Internal server error',
  });
});

// Local development only (skip auto-listen in test runner or on Vercel)
if (!process.env.VERCEL && process.env.NODE_ENV !== 'test') {
  const PORT = process.env.PORT
    ? parseInt(process.env.PORT, 10)
    : 5000;

  let reminderPoller: NodeJS.Timeout | null = null;

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `\n  ➜ API Server running on: http://localhost:${PORT}\n`
    );

    if (process.env.ENABLE_REMINDER_POLLER !== 'false') {
      reminderPoller = setInterval(() => {
        processDueReminders().catch(console.error);
        processDueCompanyReminders().catch(console.error);
      }, 30_000);
    }
  });

  const stopPoller = () => {
    if (reminderPoller) {
      clearInterval(reminderPoller);
      reminderPoller = null;
    }
  };
  process.on('SIGINT', stopPoller);
  process.on('SIGTERM', stopPoller);
}

// Export for Vercel
export default app;
export { app, httpServer };
