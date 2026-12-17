import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';

import {
  getUserHierarchyContext,
  getVisibleWorkloadUserIds,
  buildTaskVisibilityWhere,
} from '../services/authorizationService.js';
import {
  calculateProgress,
  calculatePlanPercentage,
  calculateProjectStatus,
  calculateWorkload,
} from '../../lib/calculations.js';

const router = Router();
router.use(requireTenantContext);

interface CachedAlerts {
  data: any;
  expiresAt: number;
}
const alertsCache = new Map<string, CachedAlerts>();
const inflightAlerts = new Map<string, Promise<any>>();

export function clearAlertsCache(userId?: string, companyId?: number) {
  if (userId && companyId) {
    alertsCache.delete(`${companyId}:${userId}`);
  } else if (userId) {
    for (const key of alertsCache.keys()) {
      if (key.endsWith(`:${userId}`)) {
        alertsCache.delete(key);
      }
    }
  } else {
    alertsCache.clear();
  }
}

// GET /api/alerts - Home screen attention engine
router.get('/', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const cacheKey = `${req.tenantId!}:${user.id}`;
    const now = Date.now();
    const cached = alertsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return res.json(cached.data);
    }

    if (inflightAlerts.has(cacheKey)) {
      const data = await inflightAlerts.get(cacheKey)!;
      return res.json(data);
    }

    const compilePromise = (async () => {
      const companyId = req.tenantId!;
      const ctx = await getUserHierarchyContext(user.id);
      const visibleProjectIds = ctx.authorizedProjectIds;

      const isCeoOrExec =
        ctx.isExecutive || String(user.role || '').trim().toUpperCase() === 'CEO';

      // Concurrently fetch independent root data: notifications, pending quality checks, projects tree, workload user IDs, and company-wide active task counts
      const [
        notifications,
        pendingQualityChecks,
        projects,
        visibleWorkloadUserIds,
        generalVisibleTasks,
        pendingApprovalRequests,
      ] = await Promise.all([
        // 1. Direct Notifications for user
        prisma.notification.findMany({
          where: { companyId, userId: user.id },
          orderBy: { createdAt: 'desc' },
          take: 20,
        }),
        // 2. Incomplete Mandatory Quality Checks for user
        prisma.qualityCheck.findMany({
          where: {
            mandatory: true,
            checkedAt: null,
            task: {
              ...buildTaskVisibilityWhere(companyId, user.id),
              assigneeId: user.id,
              state: { not: 'Completed' },
            },
          },
          include: {
            task: {
              include: {
                phase: { include: { project: { select: { id: true, name: true } } } },
              },
            },
          },
        }),
        // 3. Consolidated projects query containing tasks, phases, issues, risks, and memberships
        prisma.project.findMany({
          where: { companyId, id: { in: visibleProjectIds } },
          include: {
            owner: {
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } },
                avatarUrl: true,
              },
            },
            phases: {
              orderBy: { order: 'asc' },
              include: {
                tasks: {
                  where: buildTaskVisibilityWhere(companyId, user.id),
                  select: {
                    id: true,
                    title: true,
                    state: true,
                    priority: true,
                    plannedHours: true,
                    plannedStart: true,
                    plannedEnd: true,
                    assigneeId: true,
                    hasRiskFlag: true,
                    riskFlagReason: true,
                    updatedAt: true,
                    assignee: {
                      select: {
                        id: true,
                        name: true,
                        role: true,
                        roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } },
                        avatarUrl: true,
                      },
                    },
                  },
                },
              },
            },
            memberships: {
              include: {
                user: {
                  select: {
                    id: true,
                    name: true,
                    email: true,
                    role: true,
                    roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } },
                    avatarUrl: true,
                    department: true,
                  },
                },
              },
            },
            issues: {
              where: { state: { in: ['Open', 'In progress'] } },
              select: {
                id: true,
                severity: true,
                state: true,
                title: true,
                detail: true,
                raisedAt: true,
                assigneeId: true,
                subProject: { select: { name: true } },
                assignee: { select: { id: true, name: true } },
              },
            },
            risks: {
              where: { closedAt: null },
              select: {
                id: true,
                severity: true,
                description: true,
                mitigation: true,
                lastReviewedAt: true,
              },
            },
            milestones: {
              where: { actualDate: null },
              select: {
                id: true,
                title: true,
                forecastDate: true,
              },
            },
          },
          orderBy: { name: 'asc' },
        }),
        // 4. Determine visible workload user IDs
        getVisibleWorkloadUserIds(ctx),
        // 5. General (non-project) tasks visible to this user (for 100% reconciled org & personal metrics)
        prisma.task.findMany({
          where: {
            ...buildTaskVisibilityWhere(companyId, user.id),
            phaseId: null,
          },
          select: {
            id: true,
            title: true,
            state: true,
            priority: true,
            plannedHours: true,
            plannedStart: true,
            plannedEnd: true,
            assigneeId: true,
            hasRiskFlag: true,
            riskFlagReason: true,
            updatedAt: true,
            assignee: {
              select: {
                id: true,
                name: true,
                role: true,
                roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } },
                avatarUrl: true,
              },
            },
          },
        }),
        // 6. Pending approval requests across visible projects
        prisma.approvalRequest.findMany({
          where: {
            state: 'Pending',
            projectId: { in: visibleProjectIds },
          },
          select: {
            id: true,
            summary: true,
            type: true,
            projectId: true,
            requestedAt: true,
            project: { select: { name: true } },
          },
          orderBy: { requestedAt: 'desc' },
          take: 25,
        }),
      ]);

      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const weekAgo = new Date(todayStart);
      weekAgo.setDate(weekAgo.getDate() - 7);

      // Derive issues, risks, and tasks from the consolidated projects tree without redundant database round-trips
      const criticalIssues = projects.flatMap((p) =>
        p.issues
          .filter((i) => i.severity === 'Critical')
          .map((i) => ({ ...i, project: { id: p.id, name: p.name } }))
      );

      const highRisks = projects.flatMap((p) =>
        p.risks
          .filter((r) => r.severity === 'High')
          .map((r) => ({ ...r, project: { id: p.id, name: p.name } }))
      );

      const allAuthorizedTasks = projects.flatMap((p) =>
        p.phases.flatMap((ph) =>
          ph.tasks.map((t) => ({
            ...t,
            phaseName: ph.name,
            phase: { project: { id: p.id, name: p.name } },
          }))
        )
      );

      const allOrgVisibleTasks = [
        ...allAuthorizedTasks,
        ...generalVisibleTasks.map((t) => ({
          ...t,
          phaseName: 'General Task',
          phase: null as { project: { id: string; name: string } } | null,
        })),
      ];

      const projectActiveTasksCount = allAuthorizedTasks.filter((t) => t.state !== 'Completed').length;
      const generalActiveTasksCount = generalVisibleTasks.filter((t) => t.state !== 'Completed').length;

      const flaggedTasks = allAuthorizedTasks.filter(
        (t) => t.hasRiskFlag && t.state !== 'Completed'
      );

      const blockedTasks = allAuthorizedTasks.filter((t) => t.state === 'Blocked');

      const myTasks = allAuthorizedTasks
        .filter((t) => t.assigneeId === user.id && t.state !== 'Completed')
        .sort((a, b) => new Date(a.plannedEnd).getTime() - new Date(b.plannedEnd).getTime());

      // Synthesize structured Alert Items
      type AlertItem = {
        id: string;
        category: 'CRITICAL_ISSUE' | 'HIGH_RISK' | 'RISK_FLAG' | 'BLOCKED' | 'QUALITY_CHECK' | 'TASK' | 'NOTIFICATION' | 'PROJECT_RISK' | 'APPROVAL';
        title: string;
        subtitle: string;
        projectId: string;
        projectName: string;
        severity?: 'Critical' | 'High' | 'Normal';
        timestamp: Date;
        linkUrl: string;
      };

      const alertItems: AlertItem[] = [];

      // Critical issues
      for (const issue of criticalIssues) {
        alertItems.push({
          id: `issue-${issue.id}`,
          category: 'CRITICAL_ISSUE',
          title: issue.title,
          subtitle: `Critical issue open: ${issue.detail.slice(0, 90)}...`,
          projectId: issue.project.id,
          projectName: issue.project.name,
          severity: 'Critical',
          timestamp: issue.raisedAt,
          linkUrl: `/projects/${issue.project.id}?tab=issues&issue=${issue.id}`,
        });
      }

      // High risks
      for (const risk of highRisks) {
        alertItems.push({
          id: `risk-${risk.id}`,
          category: 'HIGH_RISK',
          title: `High Risk: ${risk.description.slice(0, 60)}...`,
          subtitle: `Mitigation: ${risk.mitigation || 'No mitigation recorded yet.'}`,
          projectId: risk.project.id,
          projectName: risk.project.name,
          severity: 'High',
          timestamp: risk.lastReviewedAt,
          linkUrl: `/projects/${risk.project.id}?tab=risks`,
        });
      }

      // Flagged tasks
      for (const task of flaggedTasks) {
        alertItems.push({
          id: `flag-${task.id}`,
          category: 'RISK_FLAG',
          title: `Task Risk Flagged: ${task.title}`,
          subtitle: task.riskFlagReason || 'Execution risk noted by team',
          projectId: task.phase?.project?.id ?? null,
          projectName: task.phase?.project?.name ?? 'General Tasks',
          severity: 'High',
          timestamp: task.updatedAt,
          linkUrl: task.phase?.project
            ? `/projects/${task.phase.project.id}?tab=tasks&task=${task.id}`
            : '/general-tasks',
        });
      }

      // Blocked tasks
      for (const task of blockedTasks) {
        alertItems.push({
          id: `blocked-${task.id}`,
          category: 'BLOCKED',
          title: `Task Blocked: ${task.title}`,
          subtitle: `Assigned to ${task.assignee?.name || 'Unassigned'}`,
          projectId: task.phase?.project?.id ?? null,
          projectName: task.phase?.project?.name ?? 'General Tasks',
          severity: 'Critical',
          timestamp: task.updatedAt,
          linkUrl: task.phase?.project
            ? `/projects/${task.phase.project.id}?tab=tasks&task=${task.id}`
            : '/general-tasks',
        });
      }

      // Pending quality checks
      for (const check of pendingQualityChecks) {
        alertItems.push({
          id: `qc-${check.id}`,
          category: 'QUALITY_CHECK',
          title: `Mandatory Quality Check: ${check.label}`,
          subtitle: `Required for completion of "${check.task.title}"`,
          projectId: check.task.phase?.project?.id ?? null,
          projectName: check.task.phase?.project?.name ?? 'General Tasks',
          severity: 'Normal',
          timestamp: check.createdAt,
          linkUrl: check.task.phase?.project
            ? `/projects/${check.task.phase.project.id}?tab=tasks&task=${check.task.id}`
            : '/general-tasks',
        });
      }

      // Pending approval requests
      for (const reqItem of pendingApprovalRequests) {
        alertItems.push({
          id: `approval-${reqItem.id}`,
          category: 'APPROVAL',
          title: `Pending Approval: ${reqItem.summary}`,
          subtitle: `${reqItem.type} approval awaiting decision`,
          projectId: reqItem.projectId,
          projectName: reqItem.project?.name || 'Project',
          severity: 'High',
          timestamp: reqItem.requestedAt,
          linkUrl: `/projects/${reqItem.projectId}?tab=approvals`,
        });
      }

      // Unassigned Critical/Major issues & overdue tasks (for leadership visibility)
      if (isCeoOrExec) {
        for (const p of projects) {
          for (const iss of p.issues) {
            if (!iss.assigneeId && (iss.severity === 'Critical' || iss.severity === 'Major')) {
              alertItems.push({
                id: `unassigned-issue-${iss.id}`,
                category: 'CRITICAL_ISSUE',
                title: `Unassigned ${iss.severity} Issue: ${iss.title}`,
                subtitle: `No engineer assigned yet in ${p.name}`,
                projectId: p.id,
                projectName: p.name,
                severity: iss.severity === 'Critical' ? 'Critical' : 'High',
                timestamp: iss.raisedAt,
                linkUrl: `/issues/${iss.id}`,
              });
            }
          }
        }
      }

      // Sort newest first
      alertItems.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());

    let onTrackCount = 0;
    let atRiskCount = 0;
    let offTrackCount = 0;
    let stalledProjectsCount = 0;

    const dashboardProjects = projects.map((p) => {
      const allTasks = p.phases.flatMap((ph) => ph.tasks);
      const progress = calculateProgress(
        allTasks.map((t) => ({ state: t.state, plannedHours: t.plannedHours }))
      );
      const plan = calculatePlanPercentage(
        p.startDate,
        p.endDate,
        p.phases.map((ph) => ({
          plannedStart: ph.plannedStart,
          plannedEnd: ph.plannedEnd,
          order: ph.order,
        }))
      );
      const hasCritical = p.issues.some((i) => i.severity === 'Critical');
      const hasHighRisk = p.risks.some((r) => r.severity === 'High');

      const status = calculateProjectStatus({
        progress,
        plan,
        hasCriticalIssueOpen: hasCritical,
        hasHighRiskOpen: hasHighRisk,
        statusOverride: p.statusOverride,
      });

      if (status === 'ON_TRACK') onTrackCount++;
      else if (status === 'AT_RISK') atRiskCount++;
      else if (status === 'OFF_TRACK') offTrackCount++;

      const isStalled = new Date(p.startDate) <= todayStart && allTasks.length === 0;
      if (isStalled) {
        stalledProjectsCount++;
      }

      if (isCeoOrExec && (status === 'AT_RISK' || status === 'OFF_TRACK')) {
        alertItems.unshift({
          id: `proj-status-${p.id}`,
          category: 'PROJECT_RISK',
          title: `${p.name} is ${status === 'OFF_TRACK' ? 'Off Track' : 'At Risk'}`,
          subtitle: `Progress ${progress}% vs Plan ${plan}% (${p.issues.length} open issues)`,
          projectId: p.id,
          projectName: p.name,
          severity: status === 'OFF_TRACK' ? 'Critical' : 'High',
          timestamp: p.updatedAt,
          linkUrl: `/projects/${p.id}`,
        });
      } else if (isCeoOrExec && isStalled) {
        alertItems.push({
          id: `proj-stalled-${p.id}`,
          category: 'PROJECT_RISK',
          title: `Stalled Project: ${p.name} (0 tasks planned)`,
          subtitle: `Project started ${new Date(p.startDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} with no tasks`,
          projectId: p.id,
          projectName: p.name,
          severity: 'High',
          timestamp: p.startDate,
          linkUrl: `/projects/${p.id}`,
        });
      }

      // Deduplicate project team contributors & identify interns clearly
      const membersMap = new Map<string, any>();

      if (p.owner) {
        membersMap.set(p.owner.id, {
          id: p.owner.id,
          name: p.owner.name,
          email: p.owner.email,
          role: p.owner.roleDefinition?.name || p.owner.role,
          roleRank: p.owner.roleDefinition?.rank ?? 2,
          isExecutive: p.owner.roleDefinition?.isExecutive ?? false,
          isIntern: (p.owner.roleDefinition?.rank === 4 || p.owner.role === 'Intern'),
          membershipType: 'Project Owner',
          avatarUrl: p.owner.avatarUrl,
          assignedTasksCount: 0,
          activeTasks: [] as string[],
        });
      }

      for (const m of p.memberships) {
        if (!membersMap.has(m.user.id)) {
          const rank = m.user.roleDefinition?.rank ?? (m.user.role === 'Intern' ? 4 : 3);
          membersMap.set(m.user.id, {
            id: m.user.id,
            name: m.user.name,
            email: m.user.email,
            role: m.user.roleDefinition?.name || m.user.role,
            roleRank: rank,
            isExecutive: m.user.roleDefinition?.isExecutive ?? false,
            isIntern: (rank === 4 || m.user.role === 'Intern'),
            membershipType: m.role || 'Member',
            avatarUrl: m.user.avatarUrl,
            department: m.user.department,
            assignedTasksCount: 0,
            activeTasks: [] as string[],
          });
        }
      }

      for (const t of allTasks) {
        if (t.assignee) {
          if (!membersMap.has(t.assignee.id)) {
            const rank = t.assignee.roleDefinition?.rank ?? (t.assignee.role === 'Intern' ? 4 : 3);
            membersMap.set(t.assignee.id, {
              id: t.assignee.id,
              name: t.assignee.name,
              role: t.assignee.roleDefinition?.name || t.assignee.role,
              roleRank: rank,
              isExecutive: t.assignee.roleDefinition?.isExecutive ?? false,
              isIntern: (rank === 4 || t.assignee.role === 'Intern'),
              membershipType: 'Contributor',
              avatarUrl: t.assignee.avatarUrl,
              assignedTasksCount: 0,
              activeTasks: [] as string[],
            });
          }
          const memberEntry = membersMap.get(t.assignee.id);
          memberEntry.assignedTasksCount++;
          if (t.state !== 'Completed') {
            memberEntry.activeTasks.push(t.title);
          }
        }
      }

      const membersList = Array.from(membersMap.values());
      const overdueTasks = allTasks.filter(
        (t) => t.state !== 'Completed' && t.plannedEnd && new Date(t.plannedEnd) < todayStart
      ).length;
      const criticalHighIssues = p.issues.filter(
        (i) => i.severity === 'Critical' || i.severity === 'Major'
      ).length;
      const internCount = membersList.filter((m) => m.isIntern).length;
      const staffCount = membersList.length - internCount;

      return {
        id: p.id,
        name: p.name,
        goal: p.goal,
        status,
        isOverridden: Boolean(p.statusOverride),
        progress,
        plan,
        variance: progress - plan,
        owner: p.owner,
        totalTasksCount: allTasks.length,
        completedTasksCount: allTasks.filter((t) => t.state === 'Completed').length,
        activeTasksCount: allTasks.filter((t) => t.state !== 'Completed').length,
        overdueTasks,
        openIssues: p.issues.length,
        criticalHighIssues,
        openRisks: p.risks.length,
        staffCount,
        internCount,
        memberCount: membersList.length,
        isStalled,
        members: membersList,
      };
    });

    // 9. Compute task distribution scoped to hierarchy permissions (100% reconciled with activeTasks)
    let scopedTasks = isCeoOrExec ? allOrgVisibleTasks : allAuthorizedTasks;

    if (!isCeoOrExec) {
      if (ctx.roleRank <= 2 || ctx.allSubordinateIds.length > 0) {
        // Manager sees tasks of subordinates and themselves
        const allowedAssigneeIds = new Set([user.id, ...ctx.allSubordinateIds]);
        scopedTasks = allAuthorizedTasks.filter(
          (t) => !t.assigneeId || allowedAssigneeIds.has(t.assigneeId)
        );
      } else {
        // Employee / Intern sees their own assigned tasks (including general tasks)
        scopedTasks = allOrgVisibleTasks.filter((t) => t.assigneeId === user.id);
      }
    }

    const taskDistribution = {
      total: scopedTasks.length,
      completed: scopedTasks.filter((t) => t.state === 'Completed').length,
      inProgress: scopedTasks.filter((t) => t.state === 'In progress').length,
      blocked: scopedTasks.filter((t) => t.state === 'Blocked').length,
      notStarted: scopedTasks.filter((t) => t.state === 'Not started').length,
      overdue: scopedTasks.filter(
        (t) => t.state !== 'Completed' && t.plannedEnd && new Date(t.plannedEnd) < todayStart
      ).length,
    };

    // 10. Subordinate tasks for managers
    let subordinateTasks: any[] = [];
    if (ctx.roleRank <= 2 && ctx.allSubordinateIds.length > 0) {
      subordinateTasks = allAuthorizedTasks
        .filter((t) => t.assigneeId && ctx.allSubordinateIds.includes(t.assigneeId) && t.state !== 'Completed')
        .map((t) => ({
          id: t.id,
          title: t.title,
          state: t.state,
          priority: t.priority,
          plannedEnd: t.plannedEnd,
          plannedHours: t.plannedHours,
          assignee: t.assignee,
        }));
    }

    // 11. Workload summary calculation
    const workloadAllocations = await prisma.allocation.findMany({
      where: {
        companyId,
        userId: { in: visibleWorkloadUserIds },
        weekStartDate: new Date('2026-09-14T00:00:00Z'),
        ...(ctx.isExecutive ? {} : { projectId: { in: visibleProjectIds } }),
      },
    });

    const userHoursMap = new Map<string, number>();
    visibleWorkloadUserIds.forEach((id) => userHoursMap.set(id, 0));
    workloadAllocations.forEach((a) => {
      userHoursMap.set(a.userId, (userHoursMap.get(a.userId) || 0) + a.allocatedHours);
    });

    let overallocatedCount = 0;
    let balancedCount = 0;
    let availableCount = 0;
    for (const hours of userHoursMap.values()) {
      const metrics = calculateWorkload(hours, 37);
      if (metrics.status === 'OVER') overallocatedCount++;
      else if (metrics.status === 'BALANCED') balancedCount++;
      else availableCount++;
    }

    const myAllocatedHours = userHoursMap.get(user.id) || 0;
    const myWorkloadMetrics = calculateWorkload(myAllocatedHours, 37);
    const totalAllocatedHours = Array.from(userHoursMap.values()).reduce((sum, h) => sum + h, 0);

    // Active load by member (honest fallback when weekly allocations are 0)
    const memberLoadMap = new Map<
      string,
      { id: string; name: string; role: string; openTasks: number; openIssues: number }
    >();
    for (const t of allOrgVisibleTasks) {
      if (t.state === 'Completed' || !t.assigneeId || !t.assignee) continue;
      const entry = memberLoadMap.get(t.assigneeId) || {
        id: t.assigneeId,
        name: t.assignee.name,
        role: t.assignee.roleDefinition?.name || t.assignee.role || 'Member',
        openTasks: 0,
        openIssues: 0,
      };
      entry.openTasks += 1;
      memberLoadMap.set(t.assigneeId, entry);
    }
    for (const p of projects) {
      for (const iss of p.issues) {
        if (!iss.assigneeId || !iss.assignee) continue;
        const entry = memberLoadMap.get(iss.assigneeId) || {
          id: iss.assigneeId,
          name: iss.assignee.name,
          role: 'Member',
          openTasks: 0,
          openIssues: 0,
        };
        entry.openIssues += 1;
        memberLoadMap.set(iss.assigneeId, entry);
      }
    }
    const activeLoadByMember = Array.from(memberLoadMap.values())
      .sort((a, b) => b.openTasks + b.openIssues - (a.openTasks + a.openIssues))
      .slice(0, 10);

    const openIssuesTotal = projects.reduce((sum, p) => sum + p.issues.length, 0);
    const criticalHighIssuesTotal = projects.reduce(
      (sum, p) =>
        sum + p.issues.filter((i) => i.severity === 'Critical' || i.severity === 'Major').length,
      0
    );
    const openRisksTotal = projects.reduce((sum, p) => sum + p.risks.length, 0);

    // Developer personal execution payload (scoped to user.id)
    const severityRank = (sev: string) =>
      sev === 'Critical' ? 0 : sev === 'Major' ? 1 : 2;
    const stateRank = (st: string) =>
      st === 'In progress' ? 0 : st === 'Blocked' ? 1 : 2;

    const myAllVisibleTasks = allOrgVisibleTasks.filter((t) => t.assigneeId === user.id);
    const myOpenWorkTasks = myAllVisibleTasks
      .filter((t) => t.state !== 'Completed')
      .map((t) => {
        const isOverdue = Boolean(t.plannedEnd && new Date(t.plannedEnd) < todayStart);
        return {
          id: t.id,
          title: t.title,
          state: t.state,
          priority: t.priority,
          plannedEnd: t.plannedEnd,
          hasRiskFlag: Boolean(t.hasRiskFlag),
          isOverdue,
          projectId: t.phase?.project?.id || null,
          projectName: t.phase?.project?.name || 'General Tasks',
          phaseName: t.phaseName,
        };
      })
      .sort((a, b) => {
        if (a.isOverdue !== b.isOverdue) return a.isOverdue ? -1 : 1;
        const sr = stateRank(a.state) - stateRank(b.state);
        if (sr !== 0) return sr;
        return new Date(a.plannedEnd).getTime() - new Date(b.plannedEnd).getTime();
      });

    const myAssignedIssues = projects
      .flatMap((p) =>
        p.issues
          .filter((iss) => iss.assigneeId === user.id)
          .map((iss) => ({
            id: iss.id,
            title: iss.title,
            severity: iss.severity,
            state: iss.state,
            projectId: p.id,
            projectName: p.name,
            subProjectName: iss.subProject?.name || null,
            raisedAt: iss.raisedAt,
          }))
      )
      .sort((a, b) => {
        const sr = severityRank(a.severity) - severityRank(b.severity);
        if (sr !== 0) return sr;
        return new Date(b.raisedAt).getTime() - new Date(a.raisedAt).getTime();
      });

    const myProjectEntities = projects.filter(
      (p) => p.ownerId === user.id || p.memberships.some((m) => m.userId === user.id)
    );
    const myProjectsSummary = myProjectEntities.map((p) => {
      const myProjOpenTasks = p.phases
        .flatMap((ph) => ph.tasks)
        .filter((t) => t.assigneeId === user.id && t.state !== 'Completed').length;
      const myProjOpenIssues = p.issues.filter((i) => i.assigneeId === user.id).length;
      const dashProj = dashboardProjects.find((dp) => dp.id === p.id);
      return {
        id: p.id,
        name: p.name,
        status: dashProj?.status || 'ON_TRACK',
        progress: dashProj?.progress || 0,
        myOpenTasksCount: myProjOpenTasks,
        myOpenIssuesCount: myProjOpenIssues,
      };
    });

    const myUpcomingDeadlines = [
      ...myOpenWorkTasks.map((t) => ({
        id: `task-${t.id}`,
        kind: 'task' as const,
        title: t.title,
        dueDate: t.plannedEnd,
        isOverdue: t.isOverdue,
        projectId: t.projectId,
        projectName: t.projectName,
        priority: t.priority,
      })),
      ...myProjectEntities.flatMap((p) =>
        (p.milestones || []).map((m) => ({
          id: `ms-${m.id}`,
          kind: 'milestone' as const,
          title: m.title,
          dueDate: m.forecastDate,
          isOverdue: Boolean(m.forecastDate && new Date(m.forecastDate) < todayStart),
          projectId: p.id,
          projectName: p.name,
          priority: 'Normal',
        }))
      ),
    ]
      .sort((a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime())
      .slice(0, 6);

    const completedThisWeekCount = myAllVisibleTasks.filter(
      (t) => t.state === 'Completed' && t.updatedAt && new Date(t.updatedAt) >= weekAgo
    ).length;

    const developerExecution = {
      myKpis: {
        myOpenTasks: myOpenWorkTasks.length,
        myInProgressTasks: myOpenWorkTasks.filter((t) => t.state === 'In progress').length,
        myNotStartedTasks: myOpenWorkTasks.filter((t) => t.state === 'Not started').length,
        myOverdueTasks: myOpenWorkTasks.filter((t) => t.isOverdue).length,
        myAssignedIssues: myAssignedIssues.length,
        myCriticalHighIssues: myAssignedIssues.filter(
          (i) => i.severity === 'Critical' || i.severity === 'Major'
        ).length,
        myActiveProjectsCount: myProjectsSummary.length,
        completedThisWeekCount,
      },
      myWorkQueue: {
        tasks: myOpenWorkTasks,
        issues: myAssignedIssues,
      },
      myUpcomingDeadlines,
      myProjects: myProjectsSummary,
    };

    const leadershipHealth = {
      pendingApprovalsCount: pendingApprovalRequests.length,
      atRiskOrDelayedProjectsCount: atRiskCount + offTrackCount,
      stalledProjectsCount,
      actionRequiredCount:
        atRiskCount +
        offTrackCount +
        taskDistribution.overdue +
        pendingApprovalRequests.length +
        criticalHighIssuesTotal,
      openIssuesCount: openIssuesTotal,
      criticalHighIssuesCount: criticalHighIssuesTotal,
      openRisksCount: openRisksTotal,
      totalAllocatedHours,
      activeLoadByMember,
    };

    // Group alerts by project
    const groupedByProject: Record<string, { projectName: string; alerts: AlertItem[] }> = {};
    for (const alert of alertItems) {
      if (!groupedByProject[alert.projectId]) {
        groupedByProject[alert.projectId] = {
          projectName: alert.projectName,
          alerts: [],
        };
      }
      groupedByProject[alert.projectId].alerts.push(alert);
    }

      return {
        summary: {
          criticalIssuesCount: criticalIssues.length,
          highRisksCount: highRisks.length,
          blockedTasksCount: blockedTasks.length,
          myTasksCount: myTasks.length,
          pendingQualityChecksCount: pendingQualityChecks.length,
          totalProjectsCount: projects.length,
          onTrackCount,
          atRiskCount,
          offTrackCount,
          activeTasks: {
            total: projectActiveTasksCount + generalActiveTasksCount,
            projectTasks: projectActiveTasksCount,
            generalTasks: generalActiveTasksCount,
          },
        },
        dashboardScope: {
          roleRank: ctx.roleRank,
          isExecutive: ctx.isExecutive,
          canManageUsers: ctx.canManageUsers,
          isManager: ctx.roleRank <= 2 || ctx.allSubordinateIds.length > 0,
          visibleProjectsCount: projects.length,
          visibleTeamCount: visibleWorkloadUserIds.length,
        },
        dashboardProjects,
        taskDistribution,
        subordinateTasks,
        workloadMetrics: {
          teamDistribution:
            ctx.isExecutive || ctx.roleRank <= 2
              ? {
                  totalTeam: visibleWorkloadUserIds.length,
                  overallocatedCount,
                  balancedCount,
                  availableCount,
                  totalAllocatedHours,
                }
              : null,
          myWorkload: {
            allocatedHours: myAllocatedHours,
            referenceHours: 37,
            percentage: myWorkloadMetrics.percentage,
            status: myWorkloadMetrics.status,
            statusLabel: myWorkloadMetrics.statusLabel,
          },
        },
        leadershipHealth,
        developerExecution,
        groupedByProject,
        alerts: alertItems,
        myTasks,
        notifications,
      };
    })();

    inflightAlerts.set(cacheKey, compilePromise);
    try {
      const data = await compilePromise;
      alertsCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + 15_000, // 15s TTL
      });
      res.json(data);
    } finally {
      inflightAlerts.delete(cacheKey);
    }
  } catch (error: any) {
    console.error('Failed to compile alerts:', error);
    res.status(500).json({ error: 'Failed to retrieve alerts' });
  }
});

// GET /api/alerts/badges - Lightweight count endpoint for navigation badges
router.get('/badges', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const companyId = req.tenantId!;
    const ctx = await getUserHierarchyContext(user.id);
    const visibleProjectIds = ctx.authorizedProjectIds;

    const [
      criticalIssuesCount,
      highRisksCount,
      flaggedTasksCount,
      blockedTasksCount,
      pendingQualityChecksCount,
    ] = await Promise.all([
      prisma.issue.count({
        where: {
          companyId,
          projectId: { in: visibleProjectIds },
          severity: 'Critical',
          state: { not: 'Closed' },
        },
      }),
      prisma.risk.count({
        where: {
          project: { companyId },
          projectId: { in: visibleProjectIds },
          severity: 'High',
          closedAt: null,
        },
      }),
      prisma.task.count({
        where: {
          ...buildTaskVisibilityWhere(companyId, user.id),
          hasRiskFlag: true,
          phase: { projectId: { in: visibleProjectIds } },
          state: { not: 'Completed' },
        },
      }),
      prisma.task.count({
        where: {
          ...buildTaskVisibilityWhere(companyId, user.id),
          state: 'Blocked',
          phase: { projectId: { in: visibleProjectIds } },
        },
      }),
      prisma.qualityCheck.count({
        where: {
          mandatory: true,
          checkedAt: null,
          task: {
            ...buildTaskVisibilityWhere(companyId, user.id),
            assigneeId: user.id,
            state: { not: 'Completed' },
          },
        },
      }),
    ]);

    const alertsCount =
      criticalIssuesCount +
      highRisksCount +
      flaggedTasksCount +
      blockedTasksCount +
      pendingQualityChecksCount;

    res.json({
      alertsBadge: alertsCount,
      criticalIssuesBadge: criticalIssuesCount,
    });
  } catch (error: any) {
    console.error('Failed to get alert badges:', error);
    res.status(500).json({ error: 'Failed to retrieve alert badges' });
  }
});

// POST /api/alerts/notifications/:id/read - Mark notification as read
router.post('/notifications/:id/read', async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const notification = await prisma.notification.findFirst({
      where: { id: req.params.id, companyId: req.tenantId!, userId: user.id },
    });

    if (!notification) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    await prisma.notification.update({
      where: { id: notification.id },
      data: { isRead: true },
    });
    res.json({ success: true });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to mark notification read' });
  }
});

export default router;
