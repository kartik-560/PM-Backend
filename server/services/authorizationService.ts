import { prisma } from '../../lib/prisma.js';
import { AuthenticatedUser } from '../auth.js';

export interface UserHierarchyContext {
  userId: string;
  companyId: number | null;
  name: string;
  email: string;
  roleName: string;
  roleRank: number;
  isExecutive: boolean;
  canManageUsers: boolean;
  bypassPermissions: boolean;
  autoAddToProjects: boolean;
  managerId: string | null;
  directSubordinateIds: string[];
  allSubordinateIds: string[];
  authorizedProjectIds: string[];
}

interface CachedHierarchyContext {
  context: UserHierarchyContext;
  expiresAt: number;
}

const hierarchyCache = new Map<string, CachedHierarchyContext>();
const inflightHierarchyPromises = new Map<string, Promise<UserHierarchyContext>>();
const HIERARCHY_CACHE_TTL_MS = 30_000; // 30 seconds TTL

export function clearUserHierarchyCache(userId?: string): void {
  if (userId) {
    hierarchyCache.delete(userId);
    inflightHierarchyPromises.delete(userId);
  } else {
    hierarchyCache.clear();
    inflightHierarchyPromises.clear();
  }
}

/**
 * Resolves full hierarchy context for a user, including:
 * - Configured role rank & capabilities
 * - Reporting lines (direct and recursive subordinates below current user's rank)
 * - Authorized project scope
 */
export async function getUserHierarchyContext(userId: string): Promise<UserHierarchyContext> {
  const now = Date.now();
  const cached = hierarchyCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached.context;
  }

  // Deduplicate concurrent inflight queries for the same userId
  const existingPromise = inflightHierarchyPromises.get(userId);
  if (existingPromise) {
    return existingPromise;
  }

  const queryPromise = (async () => {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          roleDefinition: true,
          memberships: { select: { projectId: true } },
        },
      });

      if (!user) {
        throw new Error(`User not found: ${userId}`);
      }

      const companyId = user.companyId ?? null;

      // 1. Resolve role and capabilities
      let roleName = user.role;
      let roleRank = 999;
      let isExecutive = false;
      let canManageUsers = false;
      let bypassPermissions = false;
      let autoAddToProjects = false;

      if (user.roleDefinition && user.roleDefinition.isActive) {
        roleName = user.roleDefinition.name;
        roleRank = user.roleDefinition.rank;
        isExecutive = user.roleDefinition.isExecutive;
        canManageUsers = user.roleDefinition.canManageUsers;
        bypassPermissions = Boolean(user.roleDefinition.bypassPermissions);
        autoAddToProjects = Boolean(user.roleDefinition.autoAddToProjects);
      } else {
        // Fallback: look up Role by user.role string name within the same company
        const matchedRole = await prisma.role.findFirst({
          where: { companyId, name: user.role, isActive: true, isSuperAdmin: false },
        });
        if (matchedRole) {
          roleName = matchedRole.name;
          roleRank = matchedRole.rank;
          isExecutive = matchedRole.isExecutive;
          canManageUsers = matchedRole.canManageUsers;
          bypassPermissions = Boolean(matchedRole.bypassPermissions);
          autoAddToProjects = Boolean(matchedRole.autoAddToProjects);
        } else if (user.role === 'CEO') {
          roleRank = 1;
          isExecutive = true;
          canManageUsers = true;
          bypassPermissions = true;
        } else if (user.role === 'CTO' || user.role === 'ProjectOwner') {
          roleRank = 2;
        } else {
          roleRank = 3;
        }
      }

      // 2 & 3. Run direct subordinates and authorized projects queries concurrently in parallel
      const directSubordinatesPromise = companyId
        ? prisma.user.findMany({
            where: { companyId, managerId: user.id, deletedAt: null },
            include: { roleDefinition: true },
          })
        : Promise.resolve([]);

      let authorizedProjectsPromise: Promise<string[]>;
      if (!companyId) {
        authorizedProjectsPromise = Promise.resolve([]);
      } else if (isExecutive) {
        // Executive has organization-wide project visibility within their company
        authorizedProjectsPromise = prisma.project
          .findMany({ where: { companyId }, select: { id: true } })
          .then((allProjects) => allProjects.map((p) => p.id));
      } else {
        // Non-executive project access is determined by ownership, membership, or task assignment
        authorizedProjectsPromise = Promise.all([
          prisma.project.findMany({
            where: { companyId, ownerId: user.id },
            select: { id: true },
          }),
          prisma.task.findMany({
            where: { companyId, assigneeId: user.id },
            select: { phase: { select: { projectId: true } } },
          }),
        ]).then(([ownedProjects, taskProjects]) => {
          const projectSet = new Set<string>();
          ownedProjects.forEach((p) => projectSet.add(p.id));
          user.memberships.forEach((m) => projectSet.add(m.projectId));
          taskProjects.forEach((t) => {
            if (t.phase?.projectId) projectSet.add(t.phase.projectId);
          });
          return Array.from(projectSet);
        });
      }

      const [directSubordinates, authorizedProjectIds] = await Promise.all([
        directSubordinatesPromise,
        authorizedProjectsPromise,
      ]);

      const directSubordinateIds: string[] = [];
      const allSubordinateIds: string[] = [];
      const visited = new Set<string>([user.id]);

      const queue: { id: string; roleRank: number }[] = [];

      for (const sub of directSubordinates) {
        const subRank = sub.roleDefinition?.rank ?? (sub.role === 'Intern' ? 4 : sub.role === 'Employee' ? 3 : 2);
        // Organizational rule: subordinates must be below the manager's rank in configured hierarchy
        if (isExecutive || subRank > roleRank) {
          directSubordinateIds.push(sub.id);
          allSubordinateIds.push(sub.id);
          visited.add(sub.id);
          queue.push({ id: sub.id, roleRank: subRank });
        }
      }

      // Breadth-first search for multi-level subordinate hierarchy
      while (queue.length > 0 && companyId) {
        const current = queue.shift()!;
        const nextLevel = await prisma.user.findMany({
          where: { companyId, managerId: current.id, deletedAt: null },
          include: { roleDefinition: true },
        });

        for (const sub of nextLevel) {
          if (!visited.has(sub.id)) {
            visited.add(sub.id);
            const subRank = sub.roleDefinition?.rank ?? (sub.role === 'Intern' ? 4 : 3);
            if (isExecutive || subRank > roleRank) {
              allSubordinateIds.push(sub.id);
              queue.push({ id: sub.id, roleRank: subRank });
            }
          }
        }
      }

      const context: UserHierarchyContext = {
        userId: user.id,
        companyId,
        name: user.name,
        email: user.email,
        roleName,
        roleRank,
        isExecutive,
        canManageUsers,
        bypassPermissions,
        autoAddToProjects,
        managerId: user.managerId,
        directSubordinateIds,
        allSubordinateIds,
        authorizedProjectIds,
      };

      hierarchyCache.set(userId, { context, expiresAt: Date.now() + HIERARCHY_CACHE_TTL_MS });
      return context;
    } finally {
      inflightHierarchyPromises.delete(userId);
    }
  })();

  inflightHierarchyPromises.set(userId, queryPromise);
  return queryPromise;
}

/**
 * Checks whether user can view a given project
 */
export function canViewProject(ctx: UserHierarchyContext, projectId: string): boolean {
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  return ctx.authorizedProjectIds.includes(projectId);
}

/**
 * Checks whether user can manage (edit charter, update phases, set baseline) a project
 */
export function canManageProject(ctx: UserHierarchyContext, project: { ownerId: string }): boolean {
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  return project.ownerId === ctx.userId;
}

/**
 * Checks whether user can add active members to a project.
 * Granted to bypassPermissions, executive, project owner, project managers,
 * or users with 'add_project_member' permission who belong to the project.
 */
export function canAddProjectMember(
  ctx: UserHierarchyContext,
  project: { ownerId: string },
  userPermissions: string[],
  isProjectMember: boolean
): boolean {
  if (ctx.bypassPermissions || ctx.isExecutive || project.ownerId === ctx.userId || canManageProject(ctx, project)) {
    return true;
  }
  return userPermissions.includes('add_project_member') && isProjectMember === true;
}

/**
 * Checks whether user can transfer project ownership
 */
export function canTransferProjectOwnership(ctx: UserHierarchyContext): boolean {
  return ctx.isExecutive || ctx.bypassPermissions;
}

/**
 * Checks whether user can assign project tasks to other users.
 * Granted to bypassPermissions (e.g. CEO), autoAddToProjects (e.g. CTO), or the project owner.
 */
export function canAssignProjectTasks(
  ctx: UserHierarchyContext,
  project: { ownerId: string }
): boolean {
  return Boolean(ctx.bypassPermissions || ctx.autoAddToProjects || project.ownerId === ctx.userId);
}

/**
 * Checks whether user can create/edit/delete organization-wide holidays & company calendar events.
 * Strictly reserved for CEO / HR (bypassPermissions / isExecutive) or explicit 'manage_calendar' permission.
 * Does NOT grant access to CTO (autoAddToProjects, isExecutive: false).
 */
export function canManageCompanyCalendar(
  ctx: UserHierarchyContext,
  user?: { bypassPermissions?: boolean; permissions?: string[] }
): boolean {
  return Boolean(
    ctx.bypassPermissions ||
    ctx.isExecutive ||
    user?.permissions?.includes('manage_calendar')
  );
}

/**
 * Checks whether user has permission to access project budget & financial data
 * (strictly reserved for CEO, HR, CTO, or users with view_budget permission).
 * Never grants access solely based on project ownership.
 */
export function canAccessBudget(
  ctx: UserHierarchyContext,
  user?: { bypassPermissions?: boolean; permissions?: string[] }
): boolean {
  return (
    ctx.bypassPermissions ||
    ctx.isExecutive ||
    ctx.roleRank <= 2 ||
    Boolean(user?.bypassPermissions) ||
    Boolean(user?.permissions?.includes('view_budget'))
  );
}

/**
 * Builds a Prisma where clause enforcing multi-tenant isolation AND strict
 * private-task visibility (private tasks are only visible to their creator).
 */
export function buildTaskVisibilityWhere(companyId: number, userId: string) {
  return {
    companyId,
    OR: [
      { isPrivate: false },
      { isPrivate: true, createdById: userId },
    ],
  };
}

/**
 * Checks whether a task is accessible to a given user under private-task rules.
 */
export function canAccessPrivateTask(
  task: { isPrivate?: boolean | null; createdById?: string | null },
  userId: string
): boolean {
  if (!task.isPrivate) return true;
  return Boolean(task.createdById && task.createdById === userId);
}

/**
 * Checks whether user can view a given task
 */
export function canViewTask(
  ctx: UserHierarchyContext,
  task: {
    isPrivate?: boolean | null;
    createdById?: string | null;
    assigneeId: string | null;
    phase?: { projectId: string; project?: { ownerId: string } } | null;
  }
): boolean {
  if (task.isPrivate) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }

  if (ctx.isExecutive) return true;

  const projectId = task.phase?.projectId;
  if (!projectId) {
    // Standalone (non-project) task visibility
    if (ctx.bypassPermissions || ctx.roleRank <= 2) return true;
    if (task.createdById === ctx.userId || task.assigneeId === ctx.userId) return true;
    if (task.assigneeId && ctx.allSubordinateIds.includes(task.assigneeId)) return true;
    return false;
  }

  if (!ctx.authorizedProjectIds.includes(projectId)) {
    return false;
  }

  // Project owner can view all tasks in their project
  if (task.phase?.project?.ownerId === ctx.userId) return true;

  // Assignee can view their own task
  if (task.assigneeId === ctx.userId) return true;

  // Manager can view tasks of subordinates in authorized projects
  if (task.assigneeId && ctx.allSubordinateIds.includes(task.assigneeId)) return true;

  // Members of the authorized project can view project tasks
  return true;
}

/**
 * Checks whether user can edit / update a task
 */
export function canUpdateTask(
  ctx: UserHierarchyContext,
  task: {
    isPrivate?: boolean | null;
    createdById?: string | null;
    assigneeId: string | null;
    phase?: { projectId: string; project?: { ownerId: string } } | null;
  }
): boolean {
  if (task.isPrivate) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }

  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;

  // User can update their own assigned task (or standalone task they created)
  if (task.assigneeId === ctx.userId) return true;
  if (!task.phase?.projectId && task.createdById === ctx.userId) return true;

  // Project owner can update any task in their project
  if (task.phase?.project?.ownerId === ctx.userId) return true;

  // Authorized manager can update subordinate's tasks (in authorized projects or standalone)
  if (
    task.assigneeId &&
    ctx.allSubordinateIds.includes(task.assigneeId) &&
    (!task.phase?.projectId || ctx.authorizedProjectIds.includes(task.phase.projectId))
  ) {
    return true;
  }

  return false;
}

/**
 * Checks whether user can delete a task
 */
export function canDeleteTask(
  ctx: UserHierarchyContext,
  task: {
    isPrivate?: boolean | null;
    createdById?: string | null;
    phase?: { project?: { ownerId: string } } | null;
  }
): boolean {
  if (task.isPrivate) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }

  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  if (!task.phase?.project) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }
  return task.phase.project.ownerId === ctx.userId;
}

/**
 * Checks whether user can manage (update/close/reopen) an issue
 */
export function canManageIssue(
  ctx: UserHierarchyContext,
  issue: {
    projectId: string;
    ownerId?: string | null;
    raisedBy: string;
    project?: { ownerId: string } | null;
  }
): boolean {
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;

  // Project owner can manage issues on their project
  if (issue.project && issue.project.ownerId === ctx.userId) return true;

  // User can manage issues they raised or own
  if (issue.raisedBy === ctx.userId || issue.ownerId === ctx.userId) return true;

  // Managers can manage issues of subordinates within authorized projects
  if (ctx.authorizedProjectIds.includes(issue.projectId)) {
    if (
      ctx.allSubordinateIds.includes(issue.raisedBy) ||
      (issue.ownerId && ctx.allSubordinateIds.includes(issue.ownerId))
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Returns list of user IDs visible to current user on the workload screen
 */
export async function getVisibleWorkloadUserIds(ctx: UserHierarchyContext): Promise<string[]> {
  if (!ctx.companyId) return [ctx.userId];

  if (ctx.bypassPermissions || ctx.isExecutive) {
    // Executive / unrestricted users have organization-wide workload visibility within their company
    const allUsers = await prisma.user.findMany({
      where: { companyId: ctx.companyId, deletedAt: null },
      select: { id: true },
    });
    return allUsers.map((u) => u.id);
  }

  if (ctx.autoAddToProjects) {
    // Roles with autoAddToProjects see themselves and all users strictly below their rank (excluding bypassPermissions)
    const lowerRankUsers = await prisma.user.findMany({
      where: {
        companyId: ctx.companyId,
        deletedAt: null,
        roleDefinition: {
          is: {
            companyId: ctx.companyId,
            rank: { gt: ctx.roleRank },
            bypassPermissions: false,
          },
        },
      },
      select: { id: true },
    });
    const idSet = new Set<string>([ctx.userId, ...lowerRankUsers.map((u) => u.id)]);
    return Array.from(idSet);
  }

  // All other roles (e.g., Employee, Intern)
  const candidateIds = new Set<string>([ctx.userId]);
  ctx.allSubordinateIds.forEach((id) => candidateIds.add(id));

  if (ctx.authorizedProjectIds.length > 0) {
    const projectMembers = await prisma.projectMembership.findMany({
      where: { projectId: { in: ctx.authorizedProjectIds } },
      select: { userId: true },
    });
    projectMembers.forEach((m) => candidateIds.add(m.userId));
  }

  // Filter out any user whose roleDefinition.bypassPermissions === true (except ctx.userId)
  const idsToCheck = Array.from(candidateIds).filter((id) => id !== ctx.userId);
  if (idsToCheck.length === 0) {
    return [ctx.userId];
  }

  const bypassUsers = await prisma.user.findMany({
    where: {
      companyId: ctx.companyId,
      id: { in: idsToCheck },
      roleDefinition: {
        is: {
          bypassPermissions: true,
        },
      },
    },
    select: { id: true },
  });
  const bypassSet = new Set<string>(bypassUsers.map((u) => u.id));

  return Array.from(candidateIds).filter((id) => id === ctx.userId || !bypassSet.has(id));
}

/**
 * Returns list of user IDs visible to current user in user directory
 */
export async function getVisibleDirectoryUserIds(ctx: UserHierarchyContext): Promise<string[]> {
  if (!ctx.companyId) return [ctx.userId];

  if (ctx.isExecutive || ctx.canManageUsers) {
    // Executive and HR/User Managers see all active users in their company
    const allUsers = await prisma.user.findMany({
      where: { companyId: ctx.companyId, deletedAt: null },
      select: { id: true },
    });
    return allUsers.map((u) => u.id);
  }

  const visibleIds = new Set<string>([ctx.userId]);

  // Include all subordinates in reporting scope (e.g. interns reporting to current user)
  ctx.allSubordinateIds.forEach((id) => visibleIds.add(id));

  if (ctx.roleRank <= 2 || ctx.autoAddToProjects) {
    // Leadership roles can see all users strictly below their rank in the same company
    const lowerRankUsers = await prisma.user.findMany({
      where: {
        companyId: ctx.companyId,
        deletedAt: null,
        roleDefinition: { is: { companyId: ctx.companyId, rank: { gt: ctx.roleRank }, bypassPermissions: false } },
      },
      select: { id: true },
    });
    lowerRankUsers.forEach((u) => visibleIds.add(u.id));
  }

  // Check if current user is an owner of at least one project
  const ownedProjectsCount = await prisma.project.count({
    where: { companyId: ctx.companyId, ownerId: ctx.userId },
  });
  const isProjectOwner = ownedProjectsCount > 0;

  if (isProjectOwner) {
    // Project owners need to see all employees across their company to staff them onto projects
    const allEmployees = await prisma.user.findMany({
      where: {
        companyId: ctx.companyId,
        deletedAt: null,
        roleDefinition: { is: { companyId: ctx.companyId, rank: 3 } },
      },
      select: { id: true },
    });
    allEmployees.forEach((e) => visibleIds.add(e.id));
  }

  // Include colleagues working on the same authorized projects (exclude interns unless they report to caller)
  const sharedMembers = await prisma.projectMembership.findMany({
    where: { projectId: { in: ctx.authorizedProjectIds } },
    select: {
      userId: true,
      user: {
        select: {
          id: true,
          role: true,
          roleDefinition: { select: { rank: true } },
        },
      },
    },
  });
  sharedMembers.forEach((m) => {
    const isIntern = m.user?.role === 'Intern' || m.user?.roleDefinition?.rank === 4;
    if (!isIntern || ctx.allSubordinateIds.includes(m.userId)) {
      visibleIds.add(m.userId);
    }
  });

  // Include colleagues assigned to tasks on authorized projects (exclude interns unless they report to caller)
  const taskAssignees = await prisma.task.findMany({
    where: {
      phase: { projectId: { in: ctx.authorizedProjectIds } },
      assigneeId: { not: null },
    },
    select: {
      assigneeId: true,
      assignee: {
        select: {
          id: true,
          role: true,
          roleDefinition: { select: { rank: true } },
        },
      },
    },
  });
  taskAssignees.forEach((t) => {
    if (t.assigneeId) {
      const isIntern = t.assignee?.role === 'Intern' || t.assignee?.roleDefinition?.rank === 4;
      if (!isIntern || ctx.allSubordinateIds.includes(t.assigneeId)) {
        visibleIds.add(t.assigneeId);
      }
    }
  });

  return Array.from(visibleIds);
}

/**
 * Resolves the primary designated approver for a user's leave request.
 * Traverses reporting hierarchy: user's managerId -> manager's managerId -> executive.
 */
export async function getLeaveApprover(userId: string): Promise<{ id: string; name: string; email: string; role: string } | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, companyId: true, role: true, managerId: true, roleDefinition: { select: { isExecutive: true, rank: true } } },
  });

  if (!user || !user.companyId || user.roleDefinition?.isExecutive || user.roleDefinition?.rank === 1) {
    return null;
  }

  if (!user.managerId) {
    // If no direct manager, find the highest-ranking executive or active administrator in the same company
    const executive = await prisma.user.findFirst({
      where: {
        companyId: user.companyId,
        deletedAt: null,
        id: { not: userId },
        roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false },
      },
      select: { id: true, name: true, email: true, role: true },
      orderBy: { createdAt: 'asc' },
    });
    return executive;
  }

  const manager = await prisma.user.findFirst({
    where: { id: user.managerId, companyId: user.companyId, deletedAt: null },
    select: { id: true, name: true, email: true, role: true },
  });

  return manager;
}

/**
 * Resolves notification recipients when a leave request is submitted.
 * Enforces dynamic recipient rules:
 * 1. Employee or Intern -> Notifies CTO and CEO.
 * 2. CTO -> Notifies CEO only. Requester CTO excluded.
 * 3. CEO -> Does NOT notify CEO. Follows configured approval workflow for determining
 *    whether another authorized approver exists (does not assume another executive exists).
 * 4. Deduplicates recipients, validates active emails, and removes requester.
 */
export async function resolveLeaveNotificationRecipients(
  requesterId: string
): Promise<Array<{ id: string; name: string; email: string; role: string }>> {
  const requester = await prisma.user.findUnique({
    where: { id: requesterId },
    include: {
      roleDefinition: true,
      manager: {
        include: { roleDefinition: true },
      },
    },
  });

  if (!requester || !requester.companyId) {
    return [];
  }

  const companyId = requester.companyId;
  const requesterRank = requester.roleDefinition?.rank ?? 3;
  const isExecutive = Boolean(requester.roleDefinition?.isExecutive) || requesterRank === 1;
  const isCTO = !isExecutive && requesterRank === 2;

  const candidates: Array<{ id: string; name: string; email: string; role: string; roleDefinition?: any }> = [];

  if (isExecutive) {
    const approver = await getLeaveApprover(requester.id);
    if (approver && approver.id !== requester.id) {
      candidates.push(approver);
    }
  } else if (isCTO) {
    const ceoUsers = await prisma.user.findMany({
      where: {
        companyId,
        deletedAt: null,
        id: { not: requester.id },
        isSignupCompleted: true,
        OR: [
          { roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false } },
          { roleDefinition: { rank: 1, isActive: true, isSuperAdmin: false } },
        ],
      },
      include: { roleDefinition: true },
    });
    candidates.push(...ceoUsers);
  } else {
    const ctoUsers = await prisma.user.findMany({
      where: {
        companyId,
        deletedAt: null,
        id: { not: requester.id },
        isSignupCompleted: true,
        roleDefinition: { rank: 2, isActive: true, isSuperAdmin: false },
      },
      include: { roleDefinition: true },
    });

    const ceoUsers = await prisma.user.findMany({
      where: {
        companyId,
        deletedAt: null,
        id: { not: requester.id },
        isSignupCompleted: true,
        OR: [
          { roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false } },
          { roleDefinition: { rank: 1, isActive: true, isSuperAdmin: false } },
        ],
      },
      include: { roleDefinition: true },
    });

    candidates.push(...ctoUsers, ...ceoUsers);
  }

  // Deduplicate and filter out invalid/unauthorized recipients & remove requester
  const recipientMap = new Map<string, { id: string; name: string; email: string; role: string }>();

  for (const c of candidates) {
    if (!c.id || c.id === requester.id) continue;

    const email = c.email?.trim();
    if (!email || !email.includes('@') || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      continue;
    }

    if (email.toLowerCase() === requester.email.trim().toLowerCase()) {
      continue;
    }

    const emailLower = email.toLowerCase();
    const alreadyPresent = Array.from(recipientMap.values()).some(
      (r) => r.id === c.id || r.email.toLowerCase() === emailLower
    );

    if (!alreadyPresent) {
      recipientMap.set(c.id, {
        id: c.id,
        name: c.name,
        email,
        role: c.roleDefinition?.name || c.role,
      });
    }
  }

  return Array.from(recipientMap.values());
}

/**
 * Checks whether user can view a given leave request.
 * - Requester can view their own requests.
 * - Executives can view all organization leave requests.
 * - Managers can view leave requests from direct & indirect subordinates.
 */
export function canViewLeaveRequest(
  ctx: UserHierarchyContext,
  leave: { requestedBy: string; status: string }
): boolean {
  if (leave.requestedBy === ctx.userId) return true;
  if (ctx.isExecutive || ctx.roleRank <= 2 || ctx.roleName === 'CTO') return true;
  if (ctx.allSubordinateIds.includes(leave.requestedBy)) return true;
  return false;
}

/**
 * Checks whether user has authority to approve or reject a leave request.
 * - Strictly prevents self-approval.
 * - Requires request to be in 'Pending' status.
 * - Allowed for executives or managers in the requester's reporting line.
 */
export function canDecideLeaveRequest(
  ctx: UserHierarchyContext,
  leave: { requestedBy: string; status: string }
): { allowed: boolean; reason?: string } {
  if (leave.requestedBy === ctx.userId) {
    return { allowed: false, reason: 'You cannot approve or reject your own leave request.' };
  }

  if (leave.status !== 'Pending') {
    return { allowed: false, reason: `Leave request is already '${leave.status}'.` };
  }

  if (ctx.isExecutive) {
    return { allowed: true };
  }

  if (ctx.allSubordinateIds.includes(leave.requestedBy)) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: 'Forbidden: You do not have approval authority over this employee in the organizational hierarchy.',
  };
}

/**
 * Checks whether user can withdraw a leave request.
 * Only the original requester can withdraw their own pending request.
 */
export function canWithdrawLeaveRequest(
  ctx: UserHierarchyContext,
  leave: { requestedBy: string; status: string }
): boolean {
  if (leave.requestedBy !== ctx.userId) return false;
  if (leave.status === 'Pending') return true;
  if (ctx.isExecutive || ctx.roleRank === 1 || ctx.roleName === 'CEO') return true;
  return false;
}

/**
 * Returns user IDs whose leave requests the current user is authorized to manage or view.
 */
export async function getVisibleLeaveUserIds(ctx: UserHierarchyContext): Promise<string[]> {
  if (!ctx.companyId) return [ctx.userId];

  if (ctx.isExecutive) {
    const allUsers = await prisma.user.findMany({
      where: { companyId: ctx.companyId, deletedAt: null },
      select: { id: true },
    });
    return allUsers.map((u) => u.id);
  }

  if (ctx.allSubordinateIds.length > 0) {
    return [ctx.userId, ...ctx.allSubordinateIds];
  }

  return [ctx.userId];
}

/**
 * Returns user IDs of colleagues working on the same authorized projects.
 */
export async function getSharedProjectUserIds(ctx: UserHierarchyContext): Promise<string[]> {
  if (ctx.authorizedProjectIds.length === 0) return [ctx.userId];

  const members = await prisma.projectMembership.findMany({
    where: { projectId: { in: ctx.authorizedProjectIds } },
    select: { userId: true },
  });

  const taskUsers = await prisma.task.findMany({
    where: {
      phase: { projectId: { in: ctx.authorizedProjectIds } },
      assigneeId: { not: null },
    },
    select: { assigneeId: true },
  });

  const set = new Set<string>([ctx.userId]);
  members.forEach((m) => set.add(m.userId));
  taskUsers.forEach((t) => {
    if (t.assigneeId) set.add(t.assigneeId);
  });

  return Array.from(set);
}

