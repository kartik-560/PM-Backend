import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest } from '../auth.js';
import { TaskCreateSchema, TaskUpdateSchema, BulkTaskCreateSchema } from '../../lib/validators.js';
import {
  getUserHierarchyContext,
  canViewProject,
  canViewTask,
  canUpdateTask,
  canDeleteTask,
  canAssignProjectTasks,
  buildTaskVisibilityWhere,
  canAccessPrivateTask,
} from '../services/authorizationService.js';
import {
  resolveCanAssignGeneralTasks,
  isExecutiveTaskAdmin,
} from '../services/permissionService.js';
import { createNotification } from '../services/notificationService.js';
import { sendTaskAssignmentEmail } from '../services/emailService.js';
import { requireTenantContext } from '../middleware/tenant.js';

function computeEffectivePlannedHours(
  plannedStart: Date,
  plannedEnd: Date,
  plannedHours: number,
  frequency?: string,
  dailyHours?: number | null
): number {
  if (frequency === 'DAILY' && dailyHours != null && dailyHours > 0) {
    const startDayMs = Date.UTC(plannedStart.getUTCFullYear(), plannedStart.getUTCMonth(), plannedStart.getUTCDate());
    const endDayMs = Date.UTC(plannedEnd.getUTCFullYear(), plannedEnd.getUTCMonth(), plannedEnd.getUTCDate());
    const inclusiveDays = Math.max(1, Math.floor((endDayMs - startDayMs) / 86400000) + 1);
    return Math.min(999, Math.round(inclusiveDays * dailyHours));
  }
  return plannedHours;
}

function normalizeTaskFrequency(freq?: string): 'ONE_TIME' | 'DAILY' | 'WEEKLY' {
  if (freq === 'DAILY') return 'DAILY';
  if (freq === 'WEEKLY') return 'WEEKLY';
  return 'ONE_TIME';
}

function parseTaskDate(val?: string | Date | null): { date: Date | null; invalid: boolean } {
  if (val === undefined || val === null || val === '') {
    return { date: null, invalid: false };
  }
  const dt = val instanceof Date ? new Date(val.getTime()) : new Date(val);
  if (isNaN(dt.getTime())) {
    return { date: null, invalid: true };
  }
  return { date: dt, invalid: false };
}

function resolveEffectiveRank(user: { role?: string | null; roleDefinition?: { rank: number; isExecutive?: boolean } | null }): number {
  if (user.roleDefinition?.rank !== undefined) return user.roleDefinition.rank;
  if (user.roleDefinition?.isExecutive) return 1;
  return 3;
}

const router = Router();
router.use(requireTenantContext);

// Lean task select projections for optimal query performance
const taskListSelect = {
  id: true,
  phaseId: true,
  title: true,
  description: true,
  category: true,
  assigneeId: true,
  createdById: true,
  priority: true,
  plannedStart: true,
  plannedEnd: true,
  plannedHours: true,
  actualHours: true,
  frequency: true,
  dailyHours: true,
  completedDates: true,
  state: true,
  dependsOn: true,
  isBaselined: true,
  isPrivate: true,
  hasRiskFlag: true,
  riskFlagReason: true,
  createdAt: true,
  updatedAt: true,
  assignee: {
    select: {
      id: true,
      name: true,
      email: true,
      avatarUrl: true,
      role: true,
      roleDefinition: {
        select: { id: true, name: true, rank: true, isExecutive: true },
      },
    },
  },
  createdBy: {
    select: { id: true, name: true },
  },
  qualityChecks: {
    select: {
      id: true,
      label: true,
      mandatory: true,
      checkedAt: true,
      checkedBy: true,
    },
  },
  phase: {
    select: {
      id: true,
      name: true,
      projectId: true,
      project: { select: { id: true, name: true } },
    },
  },
};

// GET /api/tasks - List tasks filtered by project, search, state, priority, and hierarchy authorization
router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const {
      projectId,
      phaseId,
      assigneeId,
      scope,
      state,
      priority,
      category,
      assignedToMe,
      dateField,
      datePreset,
      fromDate,
      toDate,
      hasRiskFlag,
      search,
      sortBy,
      sortOrder,
    } = req.query;

    const standaloneVisibilityOr = [
      { createdById: user.id },
      { assigneeId: user.id },
      ...(ctx.allSubordinateIds.length > 0 ? [{ assigneeId: { in: ctx.allSubordinateIds } }] : []),
    ];
    const canSeeAllStandalone =
      ctx.isExecutive || ctx.bypassPermissions || ctx.roleRank <= 2 || isExecutiveTaskAdmin(user);

    const where: any = { AND: [buildTaskVisibilityWhere(req.tenantId!, user.id)] };
    if (projectId) {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this project.' });
      }
      where.phase = { projectId: pId };
    } else if (scope === 'general') {
      where.phaseId = null;
      if (!canSeeAllStandalone) {
        where.AND.push({ OR: standaloneVisibilityOr });
      }
    } else if (scope === 'project') {
      where.phaseId = { not: null };
      if (!ctx.isExecutive) {
        where.phase = { projectId: { in: ctx.authorizedProjectIds } };
      }
    } else if (!ctx.isExecutive) {
      where.AND.push({
        OR: [
          { phase: { projectId: { in: ctx.authorizedProjectIds } } },
          canSeeAllStandalone
            ? { phaseId: null }
            : { phaseId: null, OR: standaloneVisibilityOr },
        ],
      });
    }

    if (phaseId) {
      where.phaseId = String(phaseId);
    }

    if (category && typeof category === 'string' && category !== 'ALL') {
      where.category = category;
    }

    if (assignedToMe === 'true') {
      where.assigneeId = user.id;
    } else if (scope === 'mine') {
      where.assigneeId = user.id;
    } else if (scope === 'subordinates') {
      if (ctx.isExecutive) {
        // Executive sees all subordinate tasks across organization
      } else if (ctx.allSubordinateIds.length > 0) {
        where.assigneeId = { in: ctx.allSubordinateIds };
      } else {
        where.assigneeId = '__none__';
      }
    } else if (assigneeId) {
      where.assigneeId = String(assigneeId);
    }

    const parseDateBound = (raw: string, endOfDay: boolean): Date | null => {
      const trimmed = raw.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
        const d = new Date(`${trimmed}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+05:30`);
        return Number.isNaN(d.getTime()) ? null : d;
      }
      const d = new Date(trimmed);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const getIstDateStr = (d: Date): string => {
      const istMs = d.getTime() + 5.5 * 60 * 60 * 1000;
      return new Date(istMs).toISOString().slice(0, 10);
    };

    const targetDateColumn = dateField === 'dueDate' ? 'plannedEnd' : 'createdAt';
    const preset = typeof datePreset === 'string' ? datePreset : 'all';

    if (preset === 'overdue') {
      const todayIst = getIstDateStr(new Date());
      const todayStart = parseDateBound(todayIst, false);
      if (todayStart) {
        where.plannedEnd = { lt: todayStart };
        where.state = { not: 'Completed' };
      }
    } else if (preset === 'today' || preset === 'last_7_days' || preset === 'this_month') {
      const now = new Date();
      const todayIst = getIstDateStr(now);
      let startStr = todayIst;
      if (preset === 'last_7_days') {
        const sevenDaysAgo = new Date(now.getTime() - 6 * 86400000);
        startStr = getIstDateStr(sevenDaysAgo);
      } else if (preset === 'this_month') {
        startStr = `${todayIst.slice(0, 7)}-01`;
      }
      const gte = parseDateBound(startStr, false);
      const lte = parseDateBound(todayIst, true);
      if (gte && lte) {
        where[targetDateColumn] = { gte, lte };
      }
    } else if (fromDate || toDate) {
      const rangeFilter: any = {};
      if (typeof fromDate === 'string' && fromDate) {
        const d = parseDateBound(fromDate, false);
        if (d) rangeFilter.gte = d;
      }
      if (typeof toDate === 'string' && toDate) {
        const d = parseDateBound(toDate, true);
        if (d) rangeFilter.lte = d;
      }
      if (Object.keys(rangeFilter).length > 0) {
        where[targetDateColumn] = rangeFilter;
      }
    }

    if (state && typeof state === 'string' && state !== 'ALL') {
      where.state = state;
    }

    if (priority && typeof priority === 'string' && priority !== 'ALL') {
      where.priority = priority;
    }

    if (hasRiskFlag !== undefined) {
      where.hasRiskFlag = String(hasRiskFlag).toLowerCase() === 'true';
    }

    if (search && typeof search === 'string' && search.trim()) {
      const term = search.trim();
      where.OR = [
        { title: { contains: term, mode: 'insensitive' } },
        { riskFlagReason: { contains: term, mode: 'insensitive' } },
      ];
    }

    // Dynamic sorting
    const validSortFields = ['plannedStart', 'plannedEnd', 'priority', 'state', 'title', 'plannedHours', 'actualHours', 'createdAt'];
    const sortField = typeof sortBy === 'string' && validSortFields.includes(sortBy) ? sortBy : 'plannedStart';
    const order = sortOrder === 'desc' ? 'desc' : 'asc';
    const orderBy = { [sortField]: order };

    // Server-side pagination
    const isPaginated = req.query.page !== undefined || req.query.limit !== undefined;
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(String(req.query.limit || '10'), 10) || 10), 200);
    const skip = isPaginated ? (page - 1) * limit : undefined;
    const take = isPaginated ? limit : 500;

    const [tasks, totalCount] = await Promise.all([
      prisma.task.findMany({
        where,
        select: taskListSelect,
        orderBy,
        skip,
        take,
      }),
      prisma.task.count({ where }),
    ]);

    res.setHeader('X-Total-Count', String(totalCount));

    if (isPaginated) {
      return res.json({
        tasks,
        pagination: {
          total: totalCount,
          page,
          limit,
          totalPages: Math.ceil(totalCount / limit) || 1,
        },
      });
    }

    res.json(tasks);
  } catch (error: any) {
    console.error('Failed to fetch tasks:', error);
    res.status(500).json({ error: 'Failed to fetch tasks' });
  }
});

// GET /api/tasks/summary - Database aggregation summary for tasks
router.get('/summary', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const { projectId, assigneeId, scope, category, assignedToMe } = req.query;

    const standaloneVisibilityOr = [
      { createdById: user.id },
      { assigneeId: user.id },
      ...(ctx.allSubordinateIds.length > 0 ? [{ assigneeId: { in: ctx.allSubordinateIds } }] : []),
    ];
    const canSeeAllStandalone = ctx.isExecutive || ctx.bypassPermissions || ctx.roleRank <= 2;

    const where: any = { AND: [buildTaskVisibilityWhere(req.tenantId!, user.id)] };
    if (projectId) {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this project.' });
      }
      where.phase = { projectId: pId };
    } else if (scope === 'general') {
      where.phaseId = null;
      if (!canSeeAllStandalone) {
        where.AND.push({ OR: standaloneVisibilityOr });
      }
    } else if (scope === 'project') {
      where.phaseId = { not: null };
      if (!ctx.isExecutive) {
        where.phase = { projectId: { in: ctx.authorizedProjectIds } };
      }
    } else if (!ctx.isExecutive) {
      where.AND.push({
        OR: [
          { phase: { projectId: { in: ctx.authorizedProjectIds } } },
          canSeeAllStandalone
            ? { phaseId: null }
            : { phaseId: null, OR: standaloneVisibilityOr },
        ],
      });
    }

    if (category && typeof category === 'string' && category !== 'ALL') {
      where.category = category;
    }

    if (assignedToMe === 'true') {
      where.assigneeId = user.id;
    } else if (scope === 'mine') {
      where.assigneeId = user.id;
    } else if (scope === 'subordinates') {
      if (ctx.isExecutive) {
        // Executive sees all subordinate tasks across organization
      } else if (ctx.allSubordinateIds.length > 0) {
        where.assigneeId = { in: ctx.allSubordinateIds };
      } else {
        where.assigneeId = '__none__';
      }
    } else if (assigneeId) {
      where.assigneeId = String(assigneeId);
    }

    const [stateGrouping, priorityGrouping, hoursAggregate, riskFlaggedCount, totalCount] = await Promise.all([
      prisma.task.groupBy({
        by: ['state'],
        where,
        _count: { id: true },
      }),
      prisma.task.groupBy({
        by: ['priority'],
        where,
        _count: { id: true },
      }),
      prisma.task.aggregate({
        where,
        _sum: {
          plannedHours: true,
          actualHours: true,
        },
      }),
      prisma.task.count({
        where: { ...where, hasRiskFlag: true },
      }),
      prisma.task.count({ where }),
    ]);

    const byState = {
      notStarted: stateGrouping.find((s) => s.state === 'Not started')?._count.id || 0,
      inProgress: stateGrouping.find((s) => s.state === 'In progress')?._count.id || 0,
      blocked: stateGrouping.find((s) => s.state === 'Blocked')?._count.id || 0,
      completed: stateGrouping.find((s) => s.state === 'Completed')?._count.id || 0,
    };

    const byPriority = {
      low: priorityGrouping.find((p) => p.priority === 'Low')?._count.id || 0,
      normal: priorityGrouping.find((p) => p.priority === 'Normal')?._count.id || 0,
      high: priorityGrouping.find((p) => p.priority === 'High')?._count.id || 0,
    };

    res.json({
      total: totalCount,
      byState,
      byPriority,
      plannedHoursTotal: hoursAggregate._sum.plannedHours || 0,
      actualHoursTotal: hoursAggregate._sum.actualHours || 0,
      riskFlaggedCount,
      completionRate: totalCount > 0 ? Math.round((byState.completed / totalCount) * 100) : 0,
    });
  } catch (error: any) {
    console.error('Failed to fetch task summary:', error);
    res.status(500).json({ error: 'Failed to fetch task summary' });
  }
});

// GET /api/tasks/:id - View task with lean relations
router.get('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);

    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      select: {
        id: true,
        phaseId: true,
        title: true,
        assigneeId: true,
        createdById: true,
        priority: true,
        plannedStart: true,
        plannedEnd: true,
        plannedHours: true,
        actualHours: true,
        state: true,
        dependsOn: true,
        isBaselined: true,
        isPrivate: true,
        hasRiskFlag: true,
        riskFlagReason: true,
        createdAt: true,
        updatedAt: true,
        phase: {
          select: {
            id: true,
            name: true,
            projectId: true,
            project: {
              select: { id: true, name: true, ownerId: true },
            },
          },
        },
        assignee: {
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
            role: true,
            roleDefinition: {
              select: { id: true, name: true, rank: true, isExecutive: true },
            },
          },
        },
        qualityChecks: {
          select: {
            id: true,
            taskId: true,
            label: true,
            mandatory: true,
            checkedAt: true,
            checkedBy: true,
            checker: { select: { id: true, name: true } },
          },
        },
        issues: {
          select: {
            id: true,
            title: true,
            severity: true,
            state: true,
            raisedBy: true,
            closedAt: true,
          },
        },
        risks: {
          select: {
            id: true,
            description: true,
            severity: true,
            mitigation: true,
            closedAt: true,
          },
        },
      },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Dynamic hierarchy & project authorization check
    if (!canViewTask(ctx, task)) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this task.' });
    }

    // Check if there is a blocking task dependency
    let blockingTask = null;
    if (task.dependsOn) {
      blockingTask = await prisma.task.findFirst({
        where: { id: task.dependsOn, companyId: req.tenantId! },
        select: { id: true, title: true, state: true },
      });
    }

    res.json({ ...task, blockingTask });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to fetch task' });
  }
});

// POST /api/tasks - Create task
router.post('/', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const validation = TaskCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || 'Invalid input' });
    }

    const companyId = req.tenantId!;
    const rawPhaseId = validation.data.phaseId ? String(validation.data.phaseId).trim() : null;
    const phase = rawPhaseId
      ? await prisma.phase.findFirst({
          where: { id: rawPhaseId, project: { companyId } },
          include: { project: true },
        })
      : null;

    if (rawPhaseId && !phase) {
      return res.status(404).json({ error: 'Phase does not exist.' });
    }

    // Verify project authorization when linked to a phase
    if (phase && !canViewProject(ctx, phase.projectId)) {
      return res.status(403).json({
        error: 'Forbidden: You must have access to this project to create tasks.',
      });
    }

    const isPostBaseline = phase ? !!phase.project.baselineId : false;
    const canAssignOthers = phase
      ? canAssignProjectTasks(ctx, phase.project)
      : resolveCanAssignGeneralTasks(user);

    const rawIds =
      validation.data.assigneeIds && validation.data.assigneeIds.length > 0
        ? validation.data.assigneeIds
        : validation.data.assigneeId
          ? [validation.data.assigneeId]
          : [];
    const dedupedIds = Array.from(new Set(rawIds.filter(Boolean)));

    let effectiveIsPrivate = Boolean(validation.data.isPrivate);
    let targetAssigneeIds: string[];
    if (effectiveIsPrivate && (phase || !dedupedIds.some((id) => id !== ctx.userId))) {
      targetAssigneeIds = [ctx.userId];
    } else if (!canAssignOthers) {
      if (dedupedIds.some((id) => id !== ctx.userId) || dedupedIds.length > 1) {
        return res.status(403).json({
          error: phase
            ? 'You can only create tasks assigned to yourself'
            : 'You do not have permission to assign general tasks to other members',
        });
      }
      targetAssigneeIds = [ctx.userId];
    } else {
      if (dedupedIds.length === 0) {
        return res.status(400).json({ error: 'Please select at least one assignee for the task.' });
      }
      targetAssigneeIds = dedupedIds;
      if (targetAssigneeIds.some((id) => id !== ctx.userId)) {
        effectiveIsPrivate = false;
      }
    }

    const frequency = normalizeTaskFrequency(validation.data.frequency);
    const parsedStart = parseTaskDate(validation.data.startDate ?? validation.data.plannedStart);
    const parsedEnd = parseTaskDate(validation.data.endDate ?? validation.data.dueDate ?? validation.data.plannedEnd);

    if (parsedStart.invalid) {
      return res.status(400).json({ error: 'Invalid start date format.' });
    }
    if (parsedEnd.invalid) {
      return res.status(400).json({ error: 'Invalid end date format.' });
    }

    const startDt = parsedStart.date ?? new Date();
    const endDt = parsedEnd.date ?? startDt;
    if (endDt.getTime() < startDt.getTime()) {
      return res.status(400).json({ error: 'End date cannot be earlier than start date.' });
    }

    const dailyHours = validation.data.dailyHours ?? null;
    const effectivePlannedHours = computeEffectivePlannedHours(
      startDt,
      endDt,
      validation.data.plannedHours,
      frequency,
      dailyHours
    );

    const nonNullAssigneeIds = targetAssigneeIds.filter((id): id is string => Boolean(id));
    if (nonNullAssigneeIds.length > 0) {
      const validAssignees = await prisma.user.findMany({
        where: { id: { in: nonNullAssigneeIds }, companyId, deletedAt: null },
        select: { id: true },
      });
      if (validAssignees.length !== nonNullAssigneeIds.length) {
        return res.status(400).json({ error: 'One or more assignees do not belong to this company.' });
      }

      const now = new Date();

      const activeLeave = await prisma.leaveRequest.findFirst({
        where: {
          companyId,
          requestedBy: { in: nonNullAssigneeIds },
          status: 'Approved',
          OR: [
            { startDate: { lte: now }, endDate: { gte: now } },
            { startDate: { lte: endDt }, endDate: { gte: startDt } },
          ],
        },
        include: { requester: { select: { name: true } } },
      });

      if (activeLeave) {
        return res.status(400).json({
          error: `Cannot assign task to ${activeLeave.requester.name}: User is on approved leave (${new Date(activeLeave.startDate).toLocaleDateString()} – ${new Date(activeLeave.endDate).toLocaleDateString()}).`,
        });
      }
    }

    if (validation.data.dependsOn) {
      const depWhere: any = {
        id: validation.data.dependsOn,
        ...buildTaskVisibilityWhere(companyId, user.id),
      };
      if (phase) {
        depWhere.phase = { projectId: phase.projectId };
      } else {
        depWhere.phaseId = null;
      }
      const depTask = await prisma.task.findFirst({
        where: depWhere,
        select: { id: true },
      });
      if (!depTask) {
        return res.status(400).json({
          error: phase
            ? 'Blocking dependency task does not exist in this project.'
            : 'Blocking dependency task does not exist.',
        });
      }
    }

    const createdTasks = await prisma.$transaction(async (tx) => {
      const created: any[] = [];
      for (const targetAssigneeId of targetAssigneeIds) {
        const t = await tx.task.create({
          data: {
            companyId,
            phaseId: phase ? phase.id : null,
            title: validation.data.title,
            description: validation.data.description ?? null,
            category: validation.data.category ?? (phase ? null : 'General'),
            assigneeId: targetAssigneeId,
            createdById: ctx.userId,
            priority: validation.data.priority,
            plannedStart: startDt,
            plannedEnd: endDt,
            plannedHours: effectivePlannedHours,
            frequency,
            dailyHours,
            dependsOn: validation.data.dependsOn || null,
            isBaselined: phase ? !isPostBaseline : false,
            isPrivate: effectiveIsPrivate,
            state: 'Not started',
          },
          include: {
            assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
            createdBy: { select: { id: true, name: true } },
            qualityChecks: true,
            phase: {
              select: {
                id: true,
                name: true,
                projectId: true,
                project: { select: { id: true, name: true } },
              },
            },
          },
        });
        created.push(t);

        if (phase && isPostBaseline && !effectiveIsPrivate) {
          await tx.changeLogEntry.create({
            data: {
              projectId: phase.projectId,
              what: `Task Added Post-Baseline: ${t.title}`,
              fromValue: 'None',
              toValue: `Planned: ${t.plannedHours} hrs`,
              actorId: user.id,
              sourceType: 'TASK_POST_BASELINE',
              sourceId: t.id,
              entityType: 'TASK',
              entityId: t.id,
              action: 'CREATE_POST_BASELINE',
              details: `Task "${t.title}" added to phase "${phase.name}" after project baseline.`,
              changedBy: user.name,
            },
          });
        }
      }

      if (phase) {
        for (const assigneeUserId of nonNullAssigneeIds) {
          await tx.projectMembership.upsert({
            where: {
              projectId_userId: {
                projectId: phase.projectId,
                userId: assigneeUserId,
              },
            },
            update: {},
            create: {
              projectId: phase.projectId,
              userId: assigneeUserId,
              role: 'Member',
            },
          });
        }
      }

      return created;
    });

    // Post-transaction notifications & non-blocking email delivery
    const assignedTasks = createdTasks.filter((t) => !t.isPrivate && t.assigneeId && t.assigneeId !== ctx.userId);
    for (const t of assignedTasks) {
      const isGeneral = !phase;
      const bodyMessage = isGeneral
        ? `You were assigned: "${t.title}" (${t.category || 'General Tasks'}${t.plannedHours ? `, ${t.plannedHours} hrs planned` : ''})`
        : `You were assigned: "${t.title}" (${t.plannedHours} hrs planned)`;

      void createNotification({
        companyId,
        userId: t.assigneeId!,
        projectId: phase ? phase.projectId : undefined,
        title: isGeneral ? 'New General Task Assigned' : 'New Task Assigned',
        message: bodyMessage,
        type: 'task_assignment',
        linkUrl: phase ? `/projects/${phase.projectId}` : '/general-tasks',
      }).catch((notifyErr) => {
        console.error('[Tasks] Failed to send assignment notification:', notifyErr);
      });

      if (t.assignee?.email) {
        void sendTaskAssignmentEmail({
          to: t.assignee.email,
          assigneeName: t.assignee.name,
          assignerName: user.name,
          projectName: phase ? phase.project.name : null,
          isGeneralTask: isGeneral,
          category: t.category,
          description: t.description,
          ctaPath: phase ? `/projects/${phase.projectId}` : '/general-tasks',
          taskTitle: t.title,
          priority: t.priority,
          plannedStart: t.plannedStart,
          plannedEnd: t.plannedEnd,
          plannedHours: t.plannedHours,
          frequency: t.frequency,
          dailyHours: t.dailyHours,
        }).catch((err) => {
          console.error(isGeneral ? '[GeneralTask Email Failed]' : '[Tasks] Assignment email failed:', err);
        });
      }
    }

    // Self-task notification to higher-ranked members (no email; never for private tasks)
    const selfTasks = createdTasks.filter((t) =>
      phase
        ? !t.isPrivate && t.assigneeId === ctx.userId
        : !t.isPrivate && (!t.assigneeId || t.assigneeId === ctx.userId)
    );
    if (selfTasks.length > 0) {
      try {
        const selfTask = selfTasks[0];
        if (phase) {
          const [memberships, projectOwner] = await Promise.all([
            prisma.projectMembership.findMany({
              where: { projectId: phase.projectId },
              include: {
                user: {
                  select: {
                    id: true,
                    role: true,
                    roleDefinition: { select: { rank: true } },
                  },
                },
              },
            }),
            prisma.user.findUnique({
              where: { id: phase.project.ownerId },
              select: {
                id: true,
                role: true,
                roleDefinition: { select: { rank: true } },
              },
            }),
          ]);

          const candidateMap = new Map<string, { id: string; role?: string | null; roleDefinition?: { rank: number } | null }>();
          if (projectOwner) candidateMap.set(projectOwner.id, projectOwner);
          for (const m of memberships) {
            if (m.user) candidateMap.set(m.user.id, m.user);
          }

          for (const [memberId, memberUser] of candidateMap.entries()) {
            if (memberId === ctx.userId) continue;
            const memberRank = resolveEffectiveRank(memberUser);
            if (memberRank < ctx.roleRank) {
              void createNotification({
                companyId,
                userId: memberId,
                projectId: phase.projectId,
                title: 'New Self-Assigned Task',
                message: `${user.name} created a self-assigned task "${selfTask.title}" in ${phase.project.name}.`,
                type: 'self_task_created',
                linkUrl: `/projects/${phase.projectId}`,
              }).catch((err) => {
                console.error('[Tasks] Self-task notification failed:', err);
              });
            }
          }
        } else {
          // Case A — Self-added general task: notify Reporting Manager + CEO + CTO (In-App + Socket.IO + Web Push; NO email)
          const selfUserRecord = await prisma.user.findUnique({
            where: { id: ctx.userId },
            select: { managerId: true },
          });

          const [managerUser, leadershipUsers] = await Promise.all([
            selfUserRecord?.managerId
              ? prisma.user.findFirst({
                  where: { id: selfUserRecord.managerId, companyId, deletedAt: null },
                  select: { id: true },
                })
              : Promise.resolve(null),
            prisma.user.findMany({
              where: {
                companyId,
                deletedAt: null,
                OR: [
                  { role: { in: ['CEO', 'CTO'], mode: 'insensitive' } },
                  {
                    roleDefinition: {
                      isActive: true,
                      isSuperAdmin: false,
                      name: { in: ['CEO', 'CTO'], mode: 'insensitive' },
                    },
                  },
                ],
              },
              select: { id: true },
            }),
          ]);

          const recipientIds = new Set<string>();
          if (managerUser) {
            recipientIds.add(managerUser.id);
          }
          for (const leader of leadershipUsers) {
            recipientIds.add(leader.id);
          }
          recipientIds.delete(ctx.userId);

          const body = `${user.name} added a general task: "${selfTask.title}" (${selfTask.category || 'General Tasks'}${selfTask.plannedHours ? `, ${selfTask.plannedHours} hrs` : ''})`;
          for (const recipientId of recipientIds) {
            void createNotification({
              companyId,
              userId: recipientId,
              title: 'General Task Added',
              message: body,
              type: 'self_task_created',
              linkUrl: '/general-tasks',
              isPush: true,
            }).catch((err) => {
              console.error('[GeneralTask Notification Failed]', err);
            });
          }
        }
      } catch (notifyErr) {
        console.error('[Tasks] Failed to notify leadership/manager for self-task:', notifyErr);
      }
    }

    res.status(201).json({
      ...createdTasks[0],
      tasks: createdTasks,
      createdCount: createdTasks.length,
    });
  } catch (error: any) {
    console.error('Failed to create task:', error);
    res.status(500).json({ error: 'Failed to create task' });
  }
});

// PATCH /api/tasks/:id - Edit task
router.patch('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { phase: { include: { project: true } } },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Authorization: User, subordinate's manager, project owner, or executive
    const canUpdateThisTask =
      canUpdateTask(ctx, task) || (!task.phaseId && isExecutiveTaskAdmin(user));
    if (!canUpdateThisTask) {
      return res.status(403).json({
        error: 'Forbidden: You can only update tasks assigned to you, your subordinates, or on projects you manage.',
      });
    }

    const companyId = req.tenantId!;
    const validation = TaskUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || 'Invalid input' });
    }

    const rawData: any = { ...validation.data };
    const parsedStart = parseTaskDate(rawData.startDate ?? rawData.plannedStart);
    const parsedEnd = parseTaskDate(rawData.endDate ?? rawData.dueDate ?? rawData.plannedEnd);

    if (parsedStart.invalid) {
      return res.status(400).json({ error: 'Invalid start date format.' });
    }
    if (parsedEnd.invalid) {
      return res.status(400).json({ error: 'Invalid end date format.' });
    }

    const incomingAssigneeIds: string[] | undefined = Array.isArray(rawData.assigneeIds)
      ? Array.from(new Set(rawData.assigneeIds.filter((id: any) => typeof id === 'string' && id.trim())))
      : undefined;

    const data: any = { ...rawData };
    delete data.companyId;
    delete data.startDate;
    delete data.endDate;
    delete data.dueDate;
    delete data.assigneeIds;

    let effectiveProjectId: string | null = task.phase?.projectId ?? null;
    if (data.phaseId && data.phaseId !== task.phaseId) {
      const targetPhase = await prisma.phase.findFirst({
        where: { id: String(data.phaseId), project: { companyId } },
        select: { id: true, projectId: true },
      });
      if (!targetPhase) {
        return res.status(400).json({ error: 'Target phase does not belong to this company.' });
      }
      if (task.phase && targetPhase.projectId !== task.phase.projectId) {
        return res.status(403).json({ error: 'Moving tasks across projects is not permitted.' });
      }
      effectiveProjectId = targetPhase.projectId;
    }

    if (data.dependsOn !== undefined && data.dependsOn !== null && String(data.dependsOn).trim() !== '') {
      const depId = String(data.dependsOn).trim();
      if (depId === task.id) {
        return res.status(400).json({ error: 'A task cannot depend on itself.' });
      }
      const depWhere: any = {
        id: depId,
        ...buildTaskVisibilityWhere(companyId, user.id),
      };
      if (effectiveProjectId) {
        depWhere.phase = { projectId: effectiveProjectId };
      } else {
        depWhere.phaseId = null;
      }
      const depTask = await prisma.task.findFirst({
        where: depWhere,
        select: { id: true },
      });
      if (!depTask) {
        return res.status(400).json({ error: 'Blocking dependency task does not exist in this scope.' });
      }
      data.dependsOn = depId;
    }

    if (data.isPrivate !== undefined && data.isPrivate !== task.isPrivate) {
      if (task.createdById !== user.id) {
        return res.status(403).json({ error: 'Forbidden: Only the task creator can change private visibility.' });
      }
      if (data.isPrivate === true) {
        data.assigneeId = user.id;
      }
    } else if (task.isPrivate && (data.assigneeId !== undefined || incomingAssigneeIds !== undefined)) {
      data.assigneeId = user.id;
    }

    if (incomingAssigneeIds !== undefined && !data.isPrivate && !task.isPrivate) {
      data.assigneeId = incomingAssigneeIds.length > 0 ? incomingAssigneeIds[0] : null;
    }

    if (parsedStart.date) data.plannedStart = parsedStart.date;
    if (parsedEnd.date) data.plannedEnd = parsedEnd.date;
    if (data.frequency !== undefined) {
      data.frequency = normalizeTaskFrequency(data.frequency);
    }

    const effectiveStart = data.plannedStart || task.plannedStart;
    const effectiveEnd = data.plannedEnd || task.plannedEnd;
    if (effectiveEnd.getTime() < effectiveStart.getTime()) {
      return res.status(400).json({ error: 'End date cannot be earlier than start date.' });
    }

    const isChangingAssignees =
      (data.assigneeId !== undefined && data.assigneeId !== task.assigneeId) ||
      (incomingAssigneeIds !== undefined && incomingAssigneeIds.length > 1);

    if (isChangingAssignees) {
      const targetIds = incomingAssigneeIds && incomingAssigneeIds.length > 0
        ? incomingAssigneeIds
        : data.assigneeId
          ? [data.assigneeId]
          : [];
      const assigningOthers = targetIds.some((id: string) => id !== user.id);
      const canReassign = task.phase?.project
        ? canAssignProjectTasks(ctx, task.phase.project)
        : !assigningOthers || resolveCanAssignGeneralTasks(user);
      if (!canReassign) {
        return res.status(403).json({
          error: task.phase?.project
            ? 'Forbidden: Only authorized managers or executives can reassign tasks.'
            : 'You do not have permission to assign general tasks to other members',
        });
      }
      if (!task.phase?.project && assigningOthers) {
        data.isPrivate = false;
      }
    }

    const effectiveFrequency = data.frequency ?? (task as any).frequency ?? 'ONE_TIME';
    const effectiveDailyHours = data.dailyHours !== undefined ? data.dailyHours : (task as any).dailyHours;
    if (effectiveFrequency === 'DAILY' && effectiveDailyHours != null && effectiveDailyHours > 0) {
      data.plannedHours = computeEffectivePlannedHours(
        effectiveStart,
        effectiveEnd,
        data.plannedHours ?? task.plannedHours,
        effectiveFrequency,
        effectiveDailyHours
      );
    }

    // If state change to Completed is attempted here, verify completion rules
    if (data.state === 'Completed' && task.state !== 'Completed') {
      const completionCheck = await verifyTaskCompletion(task.id, companyId);
      if (!completionCheck.allowed) {
        return res.status(400).json({ error: completionCheck.reason });
      }
    }

    const effectiveIsPrivate = data.isPrivate !== undefined ? Boolean(data.isPrivate) : task.isPrivate;
    const allTargetAssigneeIds = effectiveIsPrivate
      ? [user.id]
      : incomingAssigneeIds && incomingAssigneeIds.length > 0
        ? incomingAssigneeIds
        : data.assigneeId
          ? [data.assigneeId]
          : [];

    if (allTargetAssigneeIds.length > 0) {
      const validAssignees = await prisma.user.findMany({
        where: { id: { in: allTargetAssigneeIds }, companyId, deletedAt: null },
        select: { id: true },
      });
      if (validAssignees.length !== allTargetAssigneeIds.length) {
        return res.status(400).json({ error: 'One or more assignees do not belong to this company.' });
      }

      const now = new Date();
      const taskStart = data.plannedStart ? new Date(data.plannedStart) : task.plannedStart;
      const taskEnd = data.plannedEnd ? new Date(data.plannedEnd) : task.plannedEnd;

      const activeLeave = await prisma.leaveRequest.findFirst({
        where: {
          companyId,
          requestedBy: { in: allTargetAssigneeIds },
          status: 'Approved',
          OR: [
            { startDate: { lte: now }, endDate: { gte: now } },
            { startDate: { lte: taskEnd }, endDate: { gte: taskStart } },
          ],
        },
        include: { requester: { select: { name: true } } },
      });

      if (activeLeave) {
        return res.status(400).json({
          error: `Cannot assign task to ${activeLeave.requester.name}: User is on approved leave (${new Date(activeLeave.startDate).toLocaleDateString()} – ${new Date(activeLeave.endDate).toLocaleDateString()}).`,
        });
      }
    }

    const extraAssigneeIds =
      incomingAssigneeIds && incomingAssigneeIds.length > 1 ? incomingAssigneeIds.slice(1) : [];

    const { updated, createdTasks } = await prisma.$transaction(async (tx) => {
      const updatedTask = await tx.task.update({
        where: { id: task.id },
        data,
        include: {
          assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
          createdBy: { select: { id: true, name: true } },
          qualityChecks: true,
        },
      });

      const extraCreated: any[] = [];
      for (const extraAssigneeId of extraAssigneeIds) {
        const created = await tx.task.create({
          data: {
            companyId,
            phaseId: updatedTask.phaseId,
            title: updatedTask.title,
            description: updatedTask.description,
            assigneeId: extraAssigneeId,
            createdById: updatedTask.createdById ?? ctx.userId,
            priority: updatedTask.priority,
            plannedStart: updatedTask.plannedStart,
            plannedEnd: updatedTask.plannedEnd,
            plannedHours: updatedTask.plannedHours,
            frequency: updatedTask.frequency,
            dailyHours: updatedTask.dailyHours,
            dependsOn: updatedTask.dependsOn,
            isBaselined: updatedTask.isBaselined,
            state: updatedTask.state,
          },
          include: {
            assignee: { select: { id: true, name: true, avatarUrl: true } },
            createdBy: { select: { id: true, name: true } },
            qualityChecks: true,
          },
        });
        extraCreated.push(created);
      }

      if (task.phase?.project) {
        for (const uid of allTargetAssigneeIds) {
          await tx.projectMembership.upsert({
            where: {
              projectId_userId: {
                projectId: task.phase.project.id,
                userId: uid,
              },
            },
            update: {},
            create: {
              projectId: task.phase.project.id,
              userId: uid,
              role: 'Member',
            },
          });
        }
      }

      return { updated: updatedTask, createdTasks: extraCreated };
    });

    // Notify newly assigned users on edit/reassignment (never for private tasks)
    const reassignedTargets: any[] = [];
    if (!updated.isPrivate && updated.assigneeId && updated.assigneeId !== task.assigneeId && updated.assigneeId !== ctx.userId) {
      reassignedTargets.push(updated);
    }
    for (const extra of createdTasks) {
      if (!extra.isPrivate && extra.assigneeId && extra.assigneeId !== ctx.userId) {
        reassignedTargets.push(extra);
      }
    }
    for (const t of reassignedTargets) {
      const isGeneral = !task.phase?.project;
      const bodyMessage = isGeneral
        ? `You were assigned: "${t.title}" (${t.category || 'General Tasks'}${t.plannedHours ? `, ${t.plannedHours} hrs planned` : ''})`
        : `${user.name} assigned you: "${t.title}" (${t.plannedHours} hrs planned)`;

      void createNotification({
        companyId,
        userId: t.assigneeId!,
        projectId: task.phase?.project?.id,
        title: isGeneral ? 'New General Task Assigned' : 'Task Assigned to You',
        message: bodyMessage,
        type: 'task_assignment',
        linkUrl: task.phase?.project ? `/projects/${task.phase.project.id}` : '/general-tasks',
      }).catch((notifyErr) => {
        console.error('[Tasks] Failed to notify on task reassignment:', notifyErr);
      });

      if (t.assignee?.email) {
        void sendTaskAssignmentEmail({
          to: t.assignee.email,
          assigneeName: t.assignee.name,
          assignerName: user.name,
          projectName: task.phase?.project?.name || null,
          isGeneralTask: isGeneral,
          category: t.category,
          description: t.description,
          ctaPath: task.phase?.project ? `/projects/${task.phase.project.id}` : '/general-tasks',
          taskTitle: t.title,
          priority: t.priority,
          plannedStart: t.plannedStart,
          plannedEnd: t.plannedEnd,
          plannedHours: t.plannedHours,
          frequency: t.frequency,
          dailyHours: t.dailyHours,
        }).catch((err) => {
          console.error(isGeneral ? '[GeneralTask Email Failed]' : '[Tasks] Reassignment email failed:', err);
        });
      }
    }

    res.json({ ...updated, createdTasks });
  } catch (error: any) {
    console.error('Failed to update task:', error);
    res.status(500).json({ error: 'Failed to update task' });
  }
});

// Helper for task completion validation
async function verifyTaskCompletion(taskId: string, companyId: number): Promise<{ allowed: boolean; reason?: string }> {
  // 1. Mandatory Quality Checks
  const incompleteChecks = await prisma.qualityCheck.findMany({
    where: {
      taskId,
      mandatory: true,
      checkedAt: null,
    },
  });

  if (incompleteChecks.length > 0) {
    const checkNames = incompleteChecks.map((c) => `"${c.label}"`).join(', ');
    return {
      allowed: false,
      reason: `Cannot mark task complete: mandatory quality check(s) incomplete: ${checkNames}.`,
    };
  }

  // 2. Blocking dependency
  const task = await prisma.task.findFirst({
    where: { id: taskId, companyId },
  });

  if (task?.dependsOn) {
    const blockingTask = await prisma.task.findFirst({
      where: { id: task.dependsOn, companyId },
    });

    if (blockingTask && blockingTask.state !== 'Completed') {
      return {
        allowed: false,
        reason: `Cannot mark task complete: blocking dependency "${blockingTask.title}" is still open (${blockingTask.state}).`,
      };
    }
  }

  return { allowed: true };
}

// POST /api/tasks/:id/state - Update task state with strict completion enforcement
router.post('/:id/state', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const { state } = req.body;
    if (!['Not started', 'In progress', 'Blocked', 'Completed'].includes(state)) {
      return res.status(400).json({ error: 'Invalid task state' });
    }

    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { phase: { include: { project: true } } },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Dynamic hierarchy check: assignee, subordinate's manager, owner, or executive
    if (!canUpdateTask(ctx, task)) {
      return res.status(403).json({
        error: 'Forbidden: You can only update tasks assigned to you, your subordinates, or on projects you manage.',
      });
    }

    // Strict completion rule enforcement
    if (state === 'Completed') {
      const check = await verifyTaskCompletion(task.id, req.tenantId!);
      if (!check.allowed) {
        return res.status(400).json({ error: check.reason });
      }
    }

    const updated = await prisma.task.update({
      where: { id: task.id },
      data: { state },
      include: {
        assignee: { select: { id: true, name: true, avatarUrl: true } },
        createdBy: { select: { id: true, name: true } },
        qualityChecks: true,
      },
    });

    if (!task.isPrivate && task.createdById && task.createdById !== user.id && (state === 'Blocked' || state === 'Completed') && task.state !== state) {
      try {
        await createNotification({
          companyId: req.tenantId!,
          userId: task.createdById,
          projectId: task.phase?.project?.id,
          title: state === 'Blocked' ? 'Task Marked Blocked' : 'Task Completed',
          message: `${user.name} marked "${task.title}" as ${state}.`,
          type: state === 'Blocked' ? 'task_blocked' : 'task_assignment',
          linkUrl: task.phase?.project ? `/projects/${task.phase.project.id}` : '/general-tasks',
        });
      } catch (notifyErr) {
        console.error('[Tasks] Failed to notify on state change:', notifyErr);
      }
    }

    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to update task state' });
  }
});

// POST /api/tasks/:id/daily-toggle - Toggle single-day completion for a DAILY task
router.post('/:id/daily-toggle', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { phase: { include: { project: true } } },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    if (!canUpdateTask(ctx, task)) {
      return res.status(403).json({
        error: 'Forbidden: You can only update tasks assigned to you, your subordinates, or on projects you manage.',
      });
    }

    const dateStr =
      typeof req.body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date)
        ? req.body.date
        : new Date().toISOString().slice(0, 10);

    const existingDates: string[] = Array.isArray((task as any).completedDates)
      ? (task as any).completedDates
      : [];
    const alreadyDone = existingDates.includes(dateStr);
    const nextDates = alreadyDone
      ? existingDates.filter((d) => d !== dateStr)
      : [...existingDates, dateStr].sort();

    const dailyStep = Math.round((task as any).dailyHours || 0);
    const nextActualHours = Math.max(0, task.actualHours + (alreadyDone ? -dailyStep : dailyStep));

    const startDayMs = Date.UTC(
      task.plannedStart.getUTCFullYear(),
      task.plannedStart.getUTCMonth(),
      task.plannedStart.getUTCDate()
    );
    const endDayMs = Date.UTC(
      task.plannedEnd.getUTCFullYear(),
      task.plannedEnd.getUTCMonth(),
      task.plannedEnd.getUTCDate()
    );
    const totalDays = Math.max(1, Math.floor((endDayMs - startDayMs) / 86400000) + 1);

    let nextState = task.state;
    if (!alreadyDone) {
      if (nextDates.length >= totalDays) {
        const check = await verifyTaskCompletion(task.id, req.tenantId!);
        if (check.allowed) nextState = 'Completed';
        else if (task.state === 'Not started') nextState = 'In progress';
      } else if (task.state === 'Not started') {
        nextState = 'In progress';
      }
    } else if (task.state === 'Completed' && nextDates.length < totalDays) {
      nextState = 'In progress';
    }

    const updated = await prisma.task.update({
      where: { id: task.id },
      data: {
        completedDates: nextDates,
        actualHours: nextActualHours,
        state: nextState,
      },
      include: {
        assignee: { select: { id: true, name: true, avatarUrl: true } },
        createdBy: { select: { id: true, name: true } },
        qualityChecks: true,
      },
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Failed to toggle daily task completion:', error);
    res.status(500).json({ error: 'Failed to update daily task completion' });
  }
});

// POST /api/tasks/:id/risk-flag - Flag task risk
router.post('/:id/risk-flag', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const { reason, severity = 'Medium' } = req.body;
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { phase: { include: { project: true } } },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Verify user has access to this project
    if (!canViewProject(ctx, task.phase.projectId)) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this project.' });
    }

    const flagReason = (reason && String(reason).trim()) || `Task execution risk flagged on "${task.title}"`;

    const updatedTask = await prisma.task.update({
      where: { id: task.id },
      data: {
        hasRiskFlag: true,
        riskFlagReason: flagReason,
      },
    });

    const existingRisk = await prisma.risk.findFirst({
      where: {
        taskId: task.id,
        closedAt: null,
      },
    });

    if (existingRisk) {
      await prisma.risk.update({
        where: { id: existingRisk.id },
        data: {
          description: flagReason,
          severity: severity || existingRisk.severity,
          lastReviewedAt: new Date(),
        },
      });
    } else {
      await prisma.risk.create({
        data: {
          projectId: task.phase.projectId,
          taskId: task.id,
          description: flagReason,
          severity: severity || 'Medium',
          mitigation: 'No mitigation recorded yet.',
          ownerId: task.phase.project.ownerId,
          lastReviewedAt: new Date(),
        },
      });
    }

    res.json(updatedTask);
  } catch (error: any) {
    console.error('Failed to flag task risk:', error);
    res.status(500).json({ error: 'Failed to flag task risk' });
  }
});

// DELETE /api/tasks/:id/risk-flag - Clear task risk
router.delete('/:id/risk-flag', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { phase: { include: { project: true } } },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    if (!canViewProject(ctx, task.phase.projectId)) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this project.' });
    }

    const updatedTask = await prisma.task.update({
      where: { id: task.id },
      data: {
        hasRiskFlag: false,
        riskFlagReason: null,
      },
    });

    await prisma.risk.updateMany({
      where: {
        taskId: task.id,
        closedAt: null,
      },
      data: {
        closedAt: new Date(),
      },
    });

    res.json(updatedTask);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to clear task risk' });
  }
});

// POST /api/tasks/:id/quality-checks - Add quality check to task
router.post('/:id/quality-checks', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { phase: { include: { project: true } } },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    if (!canUpdateTask(ctx, task)) {
      return res.status(403).json({
        error: 'Forbidden: You can only add quality checks on tasks assigned to you, your subordinates, or on projects you manage.',
      });
    }

    const { label, mandatory } = req.body;
    if (!label || !label.trim()) {
      return res.status(400).json({ error: 'Check label is required' });
    }

    const check = await prisma.qualityCheck.create({
      data: {
        taskId: req.params.id,
        label: label.trim(),
        mandatory: !!mandatory,
      },
    });

    res.status(201).json(check);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to add quality check' });
  }
});

// POST /api/tasks/quality-checks/:id/toggle - Tick / untick quality check
router.post('/quality-checks/:id/toggle', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const check = await prisma.qualityCheck.findFirst({
      where: { id: req.params.id, task: { companyId: req.tenantId! } },
      include: { task: { include: { phase: { include: { project: true } } } } },
    });

    if (!check) {
      return res.status(404).json({ error: 'Quality check not found' });
    }

    if (!canUpdateTask(ctx, check.task)) {
      return res.status(403).json({
        error: 'Forbidden: You can only check off quality requirements on your assigned tasks, subordinate tasks, or projects you manage.',
      });
    }

    const isChecked = !!check.checkedAt;
    const updated = await prisma.qualityCheck.update({
      where: { id: check.id },
      data: {
        checkedAt: isChecked ? null : new Date(),
        checkedBy: isChecked ? null : user.id,
      },
      include: {
        checker: { select: { id: true, name: true } },
      },
    });

    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to toggle quality check' });
  }
});

// DELETE /api/tasks/:id - Delete task
router.delete('/:id', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { phase: { include: { project: true } } },
    });

    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Dynamic hierarchy check: only project owner, creator, or executive
    const canDeleteThisTask =
      canDeleteTask(ctx, task) || (!task.phaseId && isExecutiveTaskAdmin(user));
    if (!canDeleteThisTask) {
      return res.status(403).json({
        error: 'Forbidden: Only the Project Owner or Executive leadership can delete tasks.',
      });
    }

    // If other tasks depend on this task, clear their dependsOn
    await prisma.task.updateMany({
      where: { dependsOn: task.id, companyId: req.tenantId! },
      data: { dependsOn: null },
    });

    // Delete quality checks
    await prisma.qualityCheck.deleteMany({
      where: { taskId: task.id },
    });

    // If project is baselined or task was baselined, record in Change Log (never for private tasks)
    const isProjectBaselined = !!task.phase?.project?.baselineId;
    if (task.phase && (isProjectBaselined || task.isBaselined) && !task.isPrivate) {
      await prisma.changeLogEntry.create({
        data: {
          projectId: task.phase.projectId,
          what: `Task Deleted: ${task.title}`,
          fromValue: `Planned: ${task.plannedHours} hrs`,
          toValue: 'Deleted',
          actorId: user.id,
          sourceType: 'TASK',
          sourceId: task.id,
          entityType: 'TASK',
          entityId: task.id,
          action: 'DELETE_TASK',
          details: `Task "${task.title}" deleted from phase "${task.phase.name}" by ${user.name}.`,
          changedBy: user.name,
        },
      });
    }

    await prisma.task.delete({
      where: { id: task.id },
    });

    res.json({ success: true, message: `Task "${task.title}" deleted.` });
  } catch (error: any) {
    console.error('Failed to delete task:', error);
    res.status(500).json({ error: 'Failed to delete task' });
  }
});

export async function handleBulkCreatePhaseTasks(req: AuthRequest, res: Response) {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const companyId = req.tenantId!;
    const { projectId, phaseId } = req.params;
    const ctx = await getUserHierarchyContext(user.id);

    const phase = await prisma.phase.findFirst({
      where: { id: phaseId, projectId, project: { companyId } },
      include: {
        project: {
          include: {
            memberships: { select: { userId: true } },
          },
        },
      },
    });

    if (!phase) {
      return res.status(404).json({ error: 'Phase not found in this project.' });
    }

    if (!canViewProject(ctx, phase.projectId)) {
      return res.status(403).json({
        error: 'Forbidden: You must have access to this project to create tasks.',
      });
    }

    const validation = BulkTaskCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        error: validation.error.issues[0]?.message || 'Invalid bulk task payload.',
        rowErrors: validation.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          error: issue.message,
        })),
      });
    }

    const isPostBaseline = !!phase.project.baselineId;
    const canAssignOthers = canAssignProjectTasks(ctx, phase.project);

    // Collect all referenced assignee IDs across all rows for batch validation
    const allReferencedIds = new Set<string>();
    for (const item of validation.data.tasks) {
      const ids =
        item.assigneeIds && item.assigneeIds.length > 0
          ? item.assigneeIds
          : item.assigneeId
            ? [item.assigneeId]
            : [];
      for (const id of ids) {
        if (id) allReferencedIds.add(id);
      }
    }

    const projectMemberPool = new Set<string>([
      phase.project.ownerId,
      ...phase.project.memberships.map((m) => m.userId),
    ]);

    const referencedArray = Array.from(allReferencedIds);
    const [activeUsers, approvedLeaves] = await Promise.all([
      referencedArray.length > 0
        ? prisma.user.findMany({
            where: {
              companyId,
              id: { in: referencedArray },
              deletedAt: null,
              isSignupCompleted: true,
            },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
      referencedArray.length > 0
        ? prisma.leaveRequest.findMany({
            where: {
              companyId,
              requestedBy: { in: referencedArray },
              status: 'Approved',
            },
            include: { requester: { select: { name: true } } },
          })
        : Promise.resolve([]),
    ]);

    const activeUserMap = new Map(activeUsers.map((u) => [u.id, u]));

    interface PreparedRow {
      rowIndex: number;
      title: string;
      description: string | null;
      priority: 'Low' | 'Normal' | 'High';
      startDt: Date;
      endDt: Date;
      plannedHours: number;
      frequency: 'ONE_TIME' | 'DAILY' | 'WEEKLY';
      dailyHours: number | null;
      dependsOn: string | null;
      isPrivate: boolean;
      targetAssigneeIds: (string | null)[];
    }

    const preparedRows: PreparedRow[] = [];
    const rowErrors: Array<{ rowIndex: number; title?: string; error: string }> = [];
    const now = new Date();

    for (let i = 0; i < validation.data.tasks.length; i++) {
      const item = validation.data.tasks[i];
      const frequency = normalizeTaskFrequency(item.frequency);
      const parsedStart = parseTaskDate(item.startDate ?? item.plannedStart);
      const parsedEnd = parseTaskDate(item.endDate ?? item.dueDate ?? item.plannedEnd);

      if (parsedStart.invalid) {
        rowErrors.push({ rowIndex: i, title: item.title, error: 'Invalid start date format.' });
        continue;
      }
      if (parsedEnd.invalid) {
        rowErrors.push({ rowIndex: i, title: item.title, error: 'Invalid end date format.' });
        continue;
      }

      const startDt = parsedStart.date ?? new Date();
      const endDt = parsedEnd.date ?? startDt;
      if (endDt.getTime() < startDt.getTime()) {
        rowErrors.push({
          rowIndex: i,
          title: item.title,
          error: 'End date cannot be earlier than start date.',
        });
        continue;
      }

      const rawIds =
        item.assigneeIds && item.assigneeIds.length > 0
          ? item.assigneeIds
          : item.assigneeId
            ? [item.assigneeId]
            : [];
      const dedupedIds = Array.from(new Set(rawIds.filter(Boolean)));

      const isPrivate = Boolean(item.isPrivate);
      let targetAssigneeIds: (string | null)[];
      if (isPrivate) {
        targetAssigneeIds = [ctx.userId];
      } else if (!canAssignOthers) {
        if (dedupedIds.some((id) => id !== ctx.userId) || dedupedIds.length > 1) {
          rowErrors.push({
            rowIndex: i,
            title: item.title,
            error: 'You can only create tasks assigned to yourself.',
          });
          continue;
        }
        targetAssigneeIds = [ctx.userId];
      } else {
        targetAssigneeIds = dedupedIds.length > 0 ? dedupedIds : [null];
      }

      const nonNullIds = targetAssigneeIds.filter((id): id is string => Boolean(id));
      const invalidUser = nonNullIds.find(
        (id) => !activeUserMap.has(id) || (!canAssignOthers && !projectMemberPool.has(id))
      );
      if (invalidUser) {
        rowErrors.push({
          rowIndex: i,
          title: item.title,
          error: `Assignee "${invalidUser}" is not an active eligible user.`,
        });
        continue;
      }

      const overlappingLeave = approvedLeaves.find(
        (lv) =>
          nonNullIds.includes(lv.requestedBy) &&
          ((lv.startDate <= now && lv.endDate >= now) ||
            (lv.startDate <= endDt && lv.endDate >= startDt))
      );
      if (overlappingLeave) {
        rowErrors.push({
          rowIndex: i,
          title: item.title,
          error: `Cannot assign task to ${overlappingLeave.requester.name}: User is on approved leave.`,
        });
        continue;
      }

      const dailyHours = item.dailyHours ?? null;
      const effectivePlannedHours = computeEffectivePlannedHours(
        startDt,
        endDt,
        item.plannedHours ?? 0,
        frequency,
        dailyHours
      );

      preparedRows.push({
        rowIndex: i,
        title: item.title,
        description: item.description ?? null,
        priority: item.priority || 'Normal',
        startDt,
        endDt,
        plannedHours: effectivePlannedHours,
        frequency,
        dailyHours,
        dependsOn: item.dependsOn || null,
        isPrivate,
        targetAssigneeIds,
      });
    }

    const requestedDepIds = Array.from(
      new Set(
        preparedRows
          .map((r) => r.dependsOn)
          .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      )
    );
    if (requestedDepIds.length > 0) {
      const validDeps = await prisma.task.findMany({
        where: {
          id: { in: requestedDepIds },
          ...buildTaskVisibilityWhere(companyId, user.id),
          phase: { projectId: phase.projectId },
        },
        select: { id: true },
      });
      const validDepSet = new Set(validDeps.map((d) => d.id));
      for (const row of preparedRows) {
        if (row.dependsOn && !validDepSet.has(row.dependsOn)) {
          rowErrors.push({
            rowIndex: row.rowIndex,
            title: row.title,
            error: 'Blocking dependency task does not exist in this project.',
          });
        }
      }
    }

    if (rowErrors.length > 0) {
      return res.status(400).json({
        error: `Validation failed on ${rowErrors.length} task row(s).`,
        rowErrors,
      });
    }

    const totalPlannedCreations = preparedRows.reduce(
      (sum, row) => sum + row.targetAssigneeIds.length,
      0
    );
    if (totalPlannedCreations > 25) {
      return res.status(400).json({
        error: 'Bulk request exceeds the maximum limit of 25 tasks.',
      });
    }

    const allAssigneeIdsToEnsureMembership = Array.from(
      new Set(
        preparedRows.flatMap((r) =>
          r.targetAssigneeIds.filter((id): id is string => Boolean(id))
        )
      )
    );

    const createdTasks = await prisma.$transaction(async (tx) => {
      const created: any[] = [];

      for (const row of preparedRows) {
        for (const targetAssigneeId of row.targetAssigneeIds) {
          const t = await tx.task.create({
            data: {
              companyId,
              phaseId: phase.id,
              title: row.title,
              description: row.description,
              assigneeId: targetAssigneeId,
              createdById: ctx.userId,
              priority: row.priority,
              plannedStart: row.startDt,
              plannedEnd: row.endDt,
              plannedHours: row.plannedHours,
              frequency: row.frequency,
              dailyHours: row.dailyHours,
              dependsOn: row.dependsOn,
              isBaselined: !isPostBaseline,
              isPrivate: row.isPrivate,
              state: 'Not started',
            },
            include: {
              assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
              qualityChecks: true,
            },
          });
          created.push(t);

          if (isPostBaseline && !row.isPrivate) {
            await tx.changeLogEntry.create({
              data: {
                projectId: phase.projectId,
                what: `Task Added Post-Baseline: ${t.title}`,
                fromValue: 'None',
                toValue: `Planned: ${t.plannedHours} hrs`,
                actorId: user.id,
                sourceType: 'TASK_POST_BASELINE',
                sourceId: t.id,
                entityType: 'TASK',
                entityId: t.id,
                action: 'CREATE_POST_BASELINE',
                details: `Task "${t.title}" added to phase "${phase.name}" after project baseline.`,
                changedBy: user.name,
              },
            });
          }
        }
      }

      for (const assigneeUserId of allAssigneeIdsToEnsureMembership) {
        await tx.projectMembership.upsert({
          where: {
            projectId_userId: {
              projectId: phase.projectId,
              userId: assigneeUserId,
            },
          },
          update: {},
          create: {
            projectId: phase.projectId,
            userId: assigneeUserId,
            role: 'Member',
          },
        });
      }

      return created;
    });

    // Post-transaction assignment notifications & emails
    const assignedTasks = createdTasks.filter((t) => !t.isPrivate && t.assigneeId && t.assigneeId !== ctx.userId);
    for (const t of assignedTasks) {
      try {
        await createNotification({
          companyId,
          userId: t.assigneeId!,
          projectId: phase.projectId,
          title: 'New Task Assigned',
          message: `You were assigned: "${t.title}" (${t.plannedHours} hrs planned)`,
          type: 'task_assignment',
          linkUrl: `/projects/${phase.projectId}`,
        });

        if (t.assignee?.email) {
          await sendTaskAssignmentEmail({
            to: t.assignee.email,
            assigneeName: t.assignee.name,
            assignerName: user.name,
            projectName: phase.project.name,
            taskTitle: t.title,
            priority: t.priority,
            plannedStart: t.plannedStart,
            plannedEnd: t.plannedEnd,
            plannedHours: t.plannedHours,
            frequency: t.frequency,
            dailyHours: t.dailyHours,
          });
        }
      } catch (notifyErr) {
        console.error('[Tasks] Failed to send bulk assignment notification/email:', notifyErr);
      }
    }

    return res.status(201).json({
      createdCount: createdTasks.length,
      tasks: createdTasks,
    });
  } catch (error: any) {
    console.error('Failed to bulk create tasks:', error);
    return res.status(500).json({ error: 'Failed to bulk create tasks' });
  }
}

export default router;
