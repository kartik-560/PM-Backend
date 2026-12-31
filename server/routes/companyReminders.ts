import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';
import { canManageCompanyReminders } from '../services/permissionService.js';
import {
  computeNextRunAt,
  validateCompanyReminderSchedule,
} from '../services/companyReminderService.js';
import { createNotification } from '../services/notificationService.js';
import { emitToUser } from '../socket.js';

const router = Router();
router.use(requireTenantContext);
router.use(requireAuth);

// Gate all /api/company-reminders endpoints by canManageCompanyReminders
router.use((req: AuthRequest, res: Response, next) => {
  if (!canManageCompanyReminders(req.user)) {
    return res.status(403).json({
      error: 'Forbidden: You do not have permission to manage company reminders.',
    });
  }
  return next();
});

const CreateCompanyReminderSchema = z.object({
  title: z.string().trim().min(1, 'Title is required').max(150, 'Title must be 150 characters or less'),
  message: z.string().trim().min(1, 'Message is required').max(1000, 'Message must be 1000 characters or less'),
  scheduleType: z.enum(['DAILY', 'WEEKLY']).default('WEEKLY'),
  timeOfDay: z.string().trim(),
  daysOfWeek: z.string().trim().optional().default('1,2,3,4,5,6'),
  timezone: z.string().trim().optional().default('Asia/Kolkata'),
  targetScope: z.enum(['ALL', 'ROLES']).default('ALL'),
  targetRoleIds: z.array(z.string().trim().min(1)).optional().default([]),
  isActive: z.boolean().optional().default(true),
});

const UpdateCompanyReminderSchema = z.object({
  title: z.string().trim().min(1).max(150).optional(),
  message: z.string().trim().min(1).max(1000).optional(),
  scheduleType: z.enum(['DAILY', 'WEEKLY']).optional(),
  timeOfDay: z.string().trim().optional(),
  daysOfWeek: z.string().trim().optional(),
  timezone: z.string().trim().optional(),
  targetScope: z.enum(['ALL', 'ROLES']).optional(),
  targetRoleIds: z.array(z.string().trim().min(1)).optional(),
  isActive: z.boolean().optional(),
});

async function validateTenantRoles(companyId: number, roleIds: string[]): Promise<boolean> {
  const uniqueIds = Array.from(new Set(roleIds));
  if (uniqueIds.length === 0) return false;
  const count = await prisma.role.count({
    where: { id: { in: uniqueIds }, companyId },
  });
  return count === uniqueIds.length;
}

// GET /api/company-reminders
router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const [reminders, roles] = await Promise.all([
      prisma.companyReminder.findMany({
        where: { companyId },
        orderBy: [{ isActive: 'desc' }, { nextRunAt: 'asc' }, { createdAt: 'desc' }],
        include: {
          createdBy: { select: { id: true, name: true } },
        },
      }),
      prisma.role.findMany({
        where: { companyId },
        select: { id: true, name: true },
      }),
    ]);

    const roleNameMap = new Map(roles.map((r) => [r.id, r.name]));
    const items = reminders.map((r) => ({
      ...r,
      createdByName: r.createdBy?.name || null,
      targetRoleNames: (r.targetRoleIds || [])
        .map((id) => roleNameMap.get(id))
        .filter((name): name is string => Boolean(name)),
    }));

    return res.json(items);
  } catch (err: any) {
    console.error('[CompanyReminders] List failed:', { companyId: req.tenantId, code: err?.code });
    return res.status(500).json({ error: 'Failed to load company reminders' });
  }
});

// POST /api/company-reminders
router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    const parsed = CreateCompanyReminderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid payload' });
    }

    const companyId = req.tenantId!;
    const data = parsed.data;

    const scheduleCheck = validateCompanyReminderSchedule({
      scheduleType: data.scheduleType,
      timeOfDay: data.timeOfDay,
      daysOfWeek: data.daysOfWeek,
      timezone: data.timezone,
    });
    if (scheduleCheck.valid === false) {
      return res.status(400).json({ error: scheduleCheck.error });
    }

    let targetRoleIds: string[] = [];
    if (data.targetScope === 'ROLES') {
      targetRoleIds = Array.from(new Set(data.targetRoleIds));
      const rolesValid = await validateTenantRoles(companyId, targetRoleIds);
      if (!rolesValid) {
        return res.status(400).json({ error: 'One or more target roles are invalid for this company.' });
      }
    }

    const nextRunAt = data.isActive ? computeNextRunAt(scheduleCheck.normalized, new Date()) : null;

    const created = await prisma.companyReminder.create({
      data: {
        companyId,
        createdById: req.user!.id,
        title: data.title,
        message: data.message,
        scheduleType: scheduleCheck.normalized.scheduleType,
        timeOfDay: scheduleCheck.normalized.timeOfDay,
        daysOfWeek: scheduleCheck.normalized.daysOfWeek,
        timezone: scheduleCheck.normalized.timezone,
        targetScope: data.targetScope,
        targetRoleIds,
        isActive: data.isActive,
        nextRunAt,
      },
      include: {
        createdBy: { select: { id: true, name: true } },
      },
    });

    console.info('[CompanyReminders] Audit:', {
      companyId,
      actorId: req.user!.id,
      reminderId: created.id,
      action: 'CREATE',
    });

    return res.status(201).json({
      ...created,
      createdByName: created.createdBy?.name || null,
    });
  } catch (err: any) {
    console.error('[CompanyReminders] Create failed:', { companyId: req.tenantId, code: err?.code });
    return res.status(500).json({ error: 'Failed to create company reminder' });
  }
});

// PATCH /api/company-reminders/:id
router.patch('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const existing = await prisma.companyReminder.findFirst({
      where: { id: req.params.id, companyId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Company reminder not found' });
    }

    const parsed = UpdateCompanyReminderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid payload' });
    }
    const patch = parsed.data;

    const nextScheduleType = patch.scheduleType ?? existing.scheduleType;
    const nextTimeOfDay = patch.timeOfDay ?? existing.timeOfDay;
    const nextDaysOfWeek = patch.daysOfWeek ?? existing.daysOfWeek;
    const nextTimezone = patch.timezone ?? existing.timezone;

    const scheduleCheck = validateCompanyReminderSchedule({
      scheduleType: nextScheduleType,
      timeOfDay: nextTimeOfDay,
      daysOfWeek: nextDaysOfWeek,
      timezone: nextTimezone,
    });
    if (scheduleCheck.valid === false) {
      return res.status(400).json({ error: scheduleCheck.error });
    }

    const nextTargetScope = patch.targetScope ?? existing.targetScope;
    let nextTargetRoleIds = patch.targetRoleIds ?? existing.targetRoleIds;
    if (nextTargetScope === 'ROLES') {
      nextTargetRoleIds = Array.from(new Set(nextTargetRoleIds));
      const rolesValid = await validateTenantRoles(companyId, nextTargetRoleIds);
      if (!rolesValid) {
        return res.status(400).json({ error: 'One or more target roles are invalid for this company.' });
      }
    } else {
      nextTargetRoleIds = [];
    }

    const nextIsActive = patch.isActive ?? existing.isActive;
    const scheduleOrActiveChanged =
      patch.scheduleType !== undefined ||
      patch.timeOfDay !== undefined ||
      patch.daysOfWeek !== undefined ||
      patch.timezone !== undefined ||
      patch.isActive !== undefined;

    const nextRunAt = nextIsActive
      ? scheduleOrActiveChanged
        ? computeNextRunAt(scheduleCheck.normalized, new Date())
        : existing.nextRunAt ?? computeNextRunAt(scheduleCheck.normalized, new Date())
      : null;

    const updated = await prisma.companyReminder.update({
      where: { id: existing.id },
      data: {
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.message !== undefined ? { message: patch.message } : {}),
        scheduleType: scheduleCheck.normalized.scheduleType,
        timeOfDay: scheduleCheck.normalized.timeOfDay,
        daysOfWeek: scheduleCheck.normalized.daysOfWeek,
        timezone: scheduleCheck.normalized.timezone,
        targetScope: nextTargetScope,
        targetRoleIds: nextTargetRoleIds,
        isActive: nextIsActive,
        nextRunAt,
      },
      include: {
        createdBy: { select: { id: true, name: true } },
      },
    });

    console.info('[CompanyReminders] Audit:', {
      companyId,
      actorId: req.user!.id,
      reminderId: updated.id,
      action: 'UPDATE',
    });

    return res.json({
      ...updated,
      createdByName: updated.createdBy?.name || null,
    });
  } catch (err: any) {
    console.error('[CompanyReminders] Update failed:', { companyId: req.tenantId, code: err?.code });
    return res.status(500).json({ error: 'Failed to update company reminder' });
  }
});

// PATCH /api/company-reminders/:id/toggle
router.patch('/:id/toggle', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const existing = await prisma.companyReminder.findFirst({
      where: { id: req.params.id, companyId },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Company reminder not found' });
    }

    const nextActive = !existing.isActive;
    const nextRunAt = nextActive
      ? computeNextRunAt(
          {
            scheduleType: existing.scheduleType,
            timeOfDay: existing.timeOfDay,
            daysOfWeek: existing.daysOfWeek,
            timezone: existing.timezone,
          },
          new Date()
        )
      : null;

    const updated = await prisma.companyReminder.update({
      where: { id: existing.id },
      data: {
        isActive: nextActive,
        nextRunAt,
      },
      include: {
        createdBy: { select: { id: true, name: true } },
      },
    });

    console.info('[CompanyReminders] Audit:', {
      companyId,
      actorId: req.user!.id,
      reminderId: updated.id,
      action: nextActive ? 'RESUME' : 'PAUSE',
    });

    return res.json({
      ...updated,
      createdByName: updated.createdBy?.name || null,
    });
  } catch (err: any) {
    console.error('[CompanyReminders] Toggle failed:', { companyId: req.tenantId, code: err?.code });
    return res.status(500).json({ error: 'Failed to toggle company reminder' });
  }
});

// DELETE /api/company-reminders/:id
router.delete('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const deleted = await prisma.companyReminder.deleteMany({
      where: { id: req.params.id, companyId },
    });
    if (deleted.count === 0) {
      return res.status(404).json({ error: 'Company reminder not found' });
    }

    console.info('[CompanyReminders] Audit:', {
      companyId,
      actorId: req.user!.id,
      reminderId: req.params.id,
      action: 'DELETE',
    });

    return res.json({ deleted: true, id: req.params.id });
  } catch (err: any) {
    console.error('[CompanyReminders] Delete failed:', { companyId: req.tenantId, code: err?.code });
    return res.status(500).json({ error: 'Failed to delete company reminder' });
  }
});

// POST /api/company-reminders/:id/test
router.post('/:id/test', async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const reminder = await prisma.companyReminder.findFirst({
      where: { id: req.params.id, companyId },
    });
    if (!reminder) {
      return res.status(404).json({ error: 'Company reminder not found' });
    }

    const testTitle = `[Test] ${reminder.title}`;
    await createNotification({
      companyId,
      userId: req.user!.id,
      title: testTitle,
      message: reminder.message,
      type: 'company_reminder',
      linkUrl: '/calendar',
      isPush: true,
    });

    emitToUser(req.user!.id, 'company-reminder:triggered', {
      id: reminder.id,
      title: testTitle,
      message: reminder.message,
      triggeredAt: new Date().toISOString(),
      isTest: true,
    });

    console.info('[CompanyReminders] Audit:', {
      companyId,
      actorId: req.user!.id,
      reminderId: reminder.id,
      action: 'TEST',
    });

    return res.json({ sent: true });
  } catch (err: any) {
    console.error('[CompanyReminders] Test failed:', { companyId: req.tenantId, code: err?.code });
    return res.status(500).json({ error: 'Failed to send test reminder' });
  }
});

export default router;
