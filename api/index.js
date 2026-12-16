var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// lib/prisma.ts
import dotenv from "dotenv";
import path from "path";
import { PrismaClient } from "@prisma/client";
var prisma;
var init_prisma = __esm({
  "lib/prisma.ts"() {
    if (!process.env.DATABASE_URL) {
      dotenv.config({ path: path.join(process.cwd(), "backend", ".env") });
      dotenv.config({ path: path.join(process.cwd(), ".env") });
    }
    dotenv.config();
    prisma = global.prisma || new PrismaClient({
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"]
    });
    if (!global.prisma) {
      global.prisma = prisma;
    }
  }
});

// server/services/authorizationService.ts
var authorizationService_exports = {};
__export(authorizationService_exports, {
  buildTaskVisibilityWhere: () => buildTaskVisibilityWhere,
  canAccessBudget: () => canAccessBudget,
  canAccessPrivateTask: () => canAccessPrivateTask,
  canAddProjectMember: () => canAddProjectMember,
  canAssignProjectTasks: () => canAssignProjectTasks,
  canDecideLeaveRequest: () => canDecideLeaveRequest,
  canDeleteTask: () => canDeleteTask,
  canManageCompanyCalendar: () => canManageCompanyCalendar,
  canManageIssue: () => canManageIssue,
  canManageMilestones: () => canManageMilestones,
  canManageProject: () => canManageProject,
  canTransferProjectOwnership: () => canTransferProjectOwnership,
  canUpdateTask: () => canUpdateTask,
  canViewLeaveRequest: () => canViewLeaveRequest,
  canViewProject: () => canViewProject,
  canViewTask: () => canViewTask,
  canWithdrawLeaveRequest: () => canWithdrawLeaveRequest,
  clearUserHierarchyCache: () => clearUserHierarchyCache,
  getLeaveApprover: () => getLeaveApprover,
  getSharedProjectUserIds: () => getSharedProjectUserIds,
  getUserHierarchyContext: () => getUserHierarchyContext,
  getVisibleDirectoryUserIds: () => getVisibleDirectoryUserIds,
  getVisibleLeaveUserIds: () => getVisibleLeaveUserIds,
  getVisibleWorkloadUserIds: () => getVisibleWorkloadUserIds,
  resolveLeaveNotificationRecipients: () => resolveLeaveNotificationRecipients
});
function clearUserHierarchyCache(userId) {
  if (userId) {
    hierarchyCache.delete(userId);
    inflightHierarchyPromises.delete(userId);
  } else {
    hierarchyCache.clear();
    inflightHierarchyPromises.clear();
  }
}
async function getUserHierarchyContext(userId) {
  const now = Date.now();
  const cached = hierarchyCache.get(userId);
  if (cached && cached.expiresAt > now) {
    return cached.context;
  }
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
          memberships: { select: { projectId: true } }
        }
      });
      if (!user) {
        throw new Error(`User not found: ${userId}`);
      }
      const companyId = user.companyId ?? null;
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
        const matchedRole = await prisma.role.findFirst({
          where: { companyId, name: user.role, isActive: true, isSuperAdmin: false }
        });
        if (matchedRole) {
          roleName = matchedRole.name;
          roleRank = matchedRole.rank;
          isExecutive = matchedRole.isExecutive;
          canManageUsers = matchedRole.canManageUsers;
          bypassPermissions = Boolean(matchedRole.bypassPermissions);
          autoAddToProjects = Boolean(matchedRole.autoAddToProjects);
        } else if (user.role === "CEO") {
          roleRank = 1;
          isExecutive = true;
          canManageUsers = true;
          bypassPermissions = true;
        } else if (user.role === "CTO" || user.role === "ProjectOwner") {
          roleRank = 2;
        } else {
          roleRank = 3;
        }
      }
      const directSubordinatesPromise = companyId ? prisma.user.findMany({
        where: { companyId, managerId: user.id, deletedAt: null },
        include: { roleDefinition: true }
      }) : Promise.resolve([]);
      let authorizedProjectsPromise;
      if (!companyId) {
        authorizedProjectsPromise = Promise.resolve([]);
      } else if (isExecutive) {
        authorizedProjectsPromise = prisma.project.findMany({ where: { companyId }, select: { id: true } }).then((allProjects) => allProjects.map((p) => p.id));
      } else {
        authorizedProjectsPromise = Promise.all([
          prisma.project.findMany({
            where: { companyId, ownerId: user.id },
            select: { id: true }
          }),
          prisma.task.findMany({
            where: { companyId, assigneeId: user.id },
            select: { phase: { select: { projectId: true } } }
          })
        ]).then(([ownedProjects, taskProjects]) => {
          const projectSet = /* @__PURE__ */ new Set();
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
        authorizedProjectsPromise
      ]);
      const directSubordinateIds = [];
      const allSubordinateIds = [];
      const visited = /* @__PURE__ */ new Set([user.id]);
      const queue = [];
      for (const sub of directSubordinates) {
        const subRank = sub.roleDefinition?.rank ?? (sub.role === "Intern" ? 4 : sub.role === "Employee" ? 3 : 2);
        if (isExecutive || subRank > roleRank) {
          directSubordinateIds.push(sub.id);
          allSubordinateIds.push(sub.id);
          visited.add(sub.id);
          queue.push({ id: sub.id, roleRank: subRank });
        }
      }
      while (queue.length > 0 && companyId) {
        const current = queue.shift();
        const nextLevel = await prisma.user.findMany({
          where: { companyId, managerId: current.id, deletedAt: null },
          include: { roleDefinition: true }
        });
        for (const sub of nextLevel) {
          if (!visited.has(sub.id)) {
            visited.add(sub.id);
            const subRank = sub.roleDefinition?.rank ?? (sub.role === "Intern" ? 4 : 3);
            if (isExecutive || subRank > roleRank) {
              allSubordinateIds.push(sub.id);
              queue.push({ id: sub.id, roleRank: subRank });
            }
          }
        }
      }
      const context = {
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
        authorizedProjectIds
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
function canViewProject(ctx, projectId) {
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  return ctx.authorizedProjectIds.includes(projectId);
}
function canManageProject(ctx, project) {
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  return project.ownerId === ctx.userId;
}
function canAddProjectMember(ctx, project, userPermissions, isProjectMember) {
  if (ctx.bypassPermissions || ctx.isExecutive || project.ownerId === ctx.userId || canManageProject(ctx, project)) {
    return true;
  }
  return userPermissions.includes("add_project_member") && isProjectMember === true;
}
function canTransferProjectOwnership(ctx) {
  return ctx.isExecutive || ctx.bypassPermissions;
}
function canManageMilestones(ctx, project) {
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  return project.ownerId === ctx.userId;
}
function canAssignProjectTasks(ctx, project) {
  return Boolean(ctx.bypassPermissions || ctx.autoAddToProjects || project.ownerId === ctx.userId);
}
function canManageCompanyCalendar(ctx, user) {
  return Boolean(
    ctx.bypassPermissions || ctx.isExecutive || user?.permissions?.includes("manage_calendar")
  );
}
function canAccessBudget(ctx, user) {
  return ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2 || Boolean(user?.bypassPermissions) || Boolean(user?.permissions?.includes("view_budget"));
}
function buildTaskVisibilityWhere(companyId, userId) {
  return {
    companyId,
    OR: [
      { isPrivate: false },
      { isPrivate: true, createdById: userId }
    ]
  };
}
function canAccessPrivateTask(task, userId) {
  if (!task.isPrivate) return true;
  return Boolean(task.createdById && task.createdById === userId);
}
function canViewTask(ctx, task) {
  if (task.isPrivate) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }
  if (ctx.isExecutive) return true;
  const projectId = task.phase?.projectId;
  if (!projectId) {
    if (ctx.bypassPermissions || ctx.roleRank <= 2) return true;
    if (task.createdById === ctx.userId || task.assigneeId === ctx.userId) return true;
    if (task.assigneeId && ctx.allSubordinateIds.includes(task.assigneeId)) return true;
    return false;
  }
  if (!ctx.authorizedProjectIds.includes(projectId)) {
    return false;
  }
  if (task.phase?.project?.ownerId === ctx.userId) return true;
  if (task.assigneeId === ctx.userId) return true;
  if (task.assigneeId && ctx.allSubordinateIds.includes(task.assigneeId)) return true;
  return true;
}
function canUpdateTask(ctx, task) {
  if (task.isPrivate) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  if (task.assigneeId === ctx.userId) return true;
  if (!task.phase?.projectId && task.createdById === ctx.userId) return true;
  if (task.phase?.project?.ownerId === ctx.userId) return true;
  if (task.assigneeId && ctx.allSubordinateIds.includes(task.assigneeId) && (!task.phase?.projectId || ctx.authorizedProjectIds.includes(task.phase.projectId))) {
    return true;
  }
  return false;
}
function canDeleteTask(ctx, task) {
  if (task.isPrivate) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  if (!task.phase?.project) {
    return Boolean(task.createdById && task.createdById === ctx.userId);
  }
  return task.phase.project.ownerId === ctx.userId;
}
function canManageIssue(ctx, issue) {
  if (ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2) return true;
  if (issue.project && issue.project.ownerId === ctx.userId) return true;
  if (issue.raisedBy === ctx.userId || issue.ownerId === ctx.userId) return true;
  if (ctx.authorizedProjectIds.includes(issue.projectId)) {
    if (ctx.allSubordinateIds.includes(issue.raisedBy) || issue.ownerId && ctx.allSubordinateIds.includes(issue.ownerId)) {
      return true;
    }
  }
  return false;
}
async function getVisibleWorkloadUserIds(ctx) {
  if (!ctx.companyId) return [ctx.userId];
  if (ctx.bypassPermissions || ctx.isExecutive) {
    const allUsers = await prisma.user.findMany({
      where: { companyId: ctx.companyId, deletedAt: null },
      select: { id: true }
    });
    return allUsers.map((u) => u.id);
  }
  if (ctx.autoAddToProjects) {
    const lowerRankUsers = await prisma.user.findMany({
      where: {
        companyId: ctx.companyId,
        deletedAt: null,
        roleDefinition: {
          is: {
            companyId: ctx.companyId,
            rank: { gt: ctx.roleRank },
            bypassPermissions: false
          }
        }
      },
      select: { id: true }
    });
    const idSet = /* @__PURE__ */ new Set([ctx.userId, ...lowerRankUsers.map((u) => u.id)]);
    return Array.from(idSet);
  }
  const candidateIds = /* @__PURE__ */ new Set([ctx.userId]);
  ctx.allSubordinateIds.forEach((id) => candidateIds.add(id));
  if (ctx.authorizedProjectIds.length > 0) {
    const projectMembers = await prisma.projectMembership.findMany({
      where: { projectId: { in: ctx.authorizedProjectIds } },
      select: { userId: true }
    });
    projectMembers.forEach((m) => candidateIds.add(m.userId));
  }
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
          bypassPermissions: true
        }
      }
    },
    select: { id: true }
  });
  const bypassSet = new Set(bypassUsers.map((u) => u.id));
  return Array.from(candidateIds).filter((id) => id === ctx.userId || !bypassSet.has(id));
}
async function getVisibleDirectoryUserIds(ctx) {
  if (!ctx.companyId) return [ctx.userId];
  if (ctx.isExecutive || ctx.canManageUsers) {
    const allUsers = await prisma.user.findMany({
      where: { companyId: ctx.companyId, deletedAt: null },
      select: { id: true }
    });
    return allUsers.map((u) => u.id);
  }
  const visibleIds = /* @__PURE__ */ new Set([ctx.userId]);
  ctx.allSubordinateIds.forEach((id) => visibleIds.add(id));
  if (ctx.roleRank <= 2 || ctx.autoAddToProjects) {
    const lowerRankUsers = await prisma.user.findMany({
      where: {
        companyId: ctx.companyId,
        deletedAt: null,
        roleDefinition: { is: { companyId: ctx.companyId, rank: { gt: ctx.roleRank }, bypassPermissions: false } }
      },
      select: { id: true }
    });
    lowerRankUsers.forEach((u) => visibleIds.add(u.id));
  }
  const ownedProjectsCount = await prisma.project.count({
    where: { companyId: ctx.companyId, ownerId: ctx.userId }
  });
  const isProjectOwner = ownedProjectsCount > 0;
  if (isProjectOwner) {
    const allEmployees = await prisma.user.findMany({
      where: {
        companyId: ctx.companyId,
        deletedAt: null,
        roleDefinition: { is: { companyId: ctx.companyId, rank: 3 } }
      },
      select: { id: true }
    });
    allEmployees.forEach((e) => visibleIds.add(e.id));
  }
  const sharedMembers = await prisma.projectMembership.findMany({
    where: { projectId: { in: ctx.authorizedProjectIds } },
    select: {
      userId: true,
      user: {
        select: {
          id: true,
          role: true,
          roleDefinition: { select: { rank: true } }
        }
      }
    }
  });
  sharedMembers.forEach((m) => {
    const isIntern = m.user?.role === "Intern" || m.user?.roleDefinition?.rank === 4;
    if (!isIntern || ctx.allSubordinateIds.includes(m.userId)) {
      visibleIds.add(m.userId);
    }
  });
  const taskAssignees = await prisma.task.findMany({
    where: {
      phase: { projectId: { in: ctx.authorizedProjectIds } },
      assigneeId: { not: null }
    },
    select: {
      assigneeId: true,
      assignee: {
        select: {
          id: true,
          role: true,
          roleDefinition: { select: { rank: true } }
        }
      }
    }
  });
  taskAssignees.forEach((t) => {
    if (t.assigneeId) {
      const isIntern = t.assignee?.role === "Intern" || t.assignee?.roleDefinition?.rank === 4;
      if (!isIntern || ctx.allSubordinateIds.includes(t.assigneeId)) {
        visibleIds.add(t.assigneeId);
      }
    }
  });
  return Array.from(visibleIds);
}
async function getLeaveApprover(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, companyId: true, role: true, managerId: true, roleDefinition: { select: { isExecutive: true, rank: true } } }
  });
  if (!user || !user.companyId || user.roleDefinition?.isExecutive || user.roleDefinition?.rank === 1) {
    return null;
  }
  if (!user.managerId) {
    const executive = await prisma.user.findFirst({
      where: {
        companyId: user.companyId,
        deletedAt: null,
        id: { not: userId },
        roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false }
      },
      select: { id: true, name: true, email: true, role: true },
      orderBy: { createdAt: "asc" }
    });
    return executive;
  }
  const manager = await prisma.user.findFirst({
    where: { id: user.managerId, companyId: user.companyId, deletedAt: null },
    select: { id: true, name: true, email: true, role: true }
  });
  return manager;
}
async function resolveLeaveNotificationRecipients(requesterId) {
  const requester = await prisma.user.findUnique({
    where: { id: requesterId },
    include: {
      roleDefinition: true,
      manager: {
        include: { roleDefinition: true }
      }
    }
  });
  if (!requester || !requester.companyId) {
    return [];
  }
  const companyId = requester.companyId;
  const requesterRank = requester.roleDefinition?.rank ?? 3;
  const isExecutive = Boolean(requester.roleDefinition?.isExecutive) || requesterRank === 1;
  const isCTO = !isExecutive && requesterRank === 2;
  const candidates = [];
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
          { roleDefinition: { rank: 1, isActive: true, isSuperAdmin: false } }
        ]
      },
      include: { roleDefinition: true }
    });
    candidates.push(...ceoUsers);
  } else {
    const ctoUsers = await prisma.user.findMany({
      where: {
        companyId,
        deletedAt: null,
        id: { not: requester.id },
        isSignupCompleted: true,
        roleDefinition: { rank: 2, isActive: true, isSuperAdmin: false }
      },
      include: { roleDefinition: true }
    });
    const ceoUsers = await prisma.user.findMany({
      where: {
        companyId,
        deletedAt: null,
        id: { not: requester.id },
        isSignupCompleted: true,
        OR: [
          { roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false } },
          { roleDefinition: { rank: 1, isActive: true, isSuperAdmin: false } }
        ]
      },
      include: { roleDefinition: true }
    });
    candidates.push(...ctoUsers, ...ceoUsers);
  }
  const recipientMap = /* @__PURE__ */ new Map();
  for (const c of candidates) {
    if (!c.id || c.id === requester.id) continue;
    const email = c.email?.trim();
    if (!email || !email.includes("@") || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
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
        role: c.roleDefinition?.name || c.role
      });
    }
  }
  return Array.from(recipientMap.values());
}
function canViewLeaveRequest(ctx, leave) {
  if (leave.requestedBy === ctx.userId) return true;
  if (ctx.isExecutive || ctx.roleRank <= 2 || ctx.roleName === "CTO") return true;
  if (ctx.allSubordinateIds.includes(leave.requestedBy)) return true;
  return false;
}
function canDecideLeaveRequest(ctx, leave) {
  if (leave.requestedBy === ctx.userId) {
    return { allowed: false, reason: "You cannot approve or reject your own leave request." };
  }
  if (leave.status !== "Pending") {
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
    reason: "Forbidden: You do not have approval authority over this employee in the organizational hierarchy."
  };
}
function canWithdrawLeaveRequest(ctx, leave) {
  if (leave.requestedBy !== ctx.userId) return false;
  if (leave.status === "Pending") return true;
  if (ctx.isExecutive || ctx.roleRank === 1 || ctx.roleName === "CEO") return true;
  return false;
}
async function getVisibleLeaveUserIds(ctx) {
  if (!ctx.companyId) return [ctx.userId];
  if (ctx.isExecutive) {
    const allUsers = await prisma.user.findMany({
      where: { companyId: ctx.companyId, deletedAt: null },
      select: { id: true }
    });
    return allUsers.map((u) => u.id);
  }
  if (ctx.allSubordinateIds.length > 0) {
    return [ctx.userId, ...ctx.allSubordinateIds];
  }
  return [ctx.userId];
}
async function getSharedProjectUserIds(ctx) {
  if (ctx.authorizedProjectIds.length === 0) return [ctx.userId];
  const members = await prisma.projectMembership.findMany({
    where: { projectId: { in: ctx.authorizedProjectIds } },
    select: { userId: true }
  });
  const taskUsers = await prisma.task.findMany({
    where: {
      phase: { projectId: { in: ctx.authorizedProjectIds } },
      assigneeId: { not: null }
    },
    select: { assigneeId: true }
  });
  const set = /* @__PURE__ */ new Set([ctx.userId]);
  members.forEach((m) => set.add(m.userId));
  taskUsers.forEach((t) => {
    if (t.assigneeId) set.add(t.assigneeId);
  });
  return Array.from(set);
}
var hierarchyCache, inflightHierarchyPromises, HIERARCHY_CACHE_TTL_MS;
var init_authorizationService = __esm({
  "server/services/authorizationService.ts"() {
    init_prisma();
    hierarchyCache = /* @__PURE__ */ new Map();
    inflightHierarchyPromises = /* @__PURE__ */ new Map();
    HIERARCHY_CACHE_TTL_MS = 3e4;
  }
});

// server.ts
import dotenv2 from "dotenv";
import path6 from "path";
import express from "express";
import crypto7 from "crypto";
import http from "http";
import cors from "cors";
import helmet from "helmet";
import multer6 from "multer";

// server/auth.ts
init_prisma();
import crypto from "crypto";

// server/services/permissionService.ts
init_prisma();
var PermissionServiceError = class extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.name = "PermissionServiceError";
    this.status = status;
  }
};
var authCacheInvalidator = null;
function registerAuthCacheInvalidator(fn) {
  authCacheInvalidator = fn;
}
function invalidateUserAuthCache(userId) {
  if (authCacheInvalidator && userId) {
    authCacheInvalidator(userId);
  }
}
function parsePermissionMap(raw) {
  if (!raw) return {};
  let parsed = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const result = {};
  for (const [key, value] of Object.entries(
    parsed
  )) {
    if (typeof value === "boolean") {
      result[key] = value;
    }
  }
  return result;
}
function isUnrestrictedUser(user) {
  return Boolean(user?.bypassPermissions);
}
var CANONICAL_PERMISSIONS = [
  {
    key: "add_project",
    name: "Add Project",
    description: "Can create new projects in the workspace"
  },
  {
    key: "add_user",
    name: "Add User / Pre-Register",
    description: "Can pre-register and manage workspace users"
  },
  {
    key: "add_project_member",
    name: "Add Project Members",
    description: "Can add active users to projects they belong to"
  }
];
var INTERNAL_ASSET_CONFIG_KEYS = ["letter_signature_key", "letter_stamp_key"];
var syncedCompanyPermissions = /* @__PURE__ */ new Set();
async function ensureCompanyCanonicalPermissions(companyId, dbClient = prisma) {
  if (!companyId) return;
  if (dbClient === prisma && syncedCompanyPermissions.has(companyId)) return;
  try {
    for (const perm of CANONICAL_PERMISSIONS) {
      await dbClient.configuration.upsert({
        where: { companyId_key: { companyId, key: perm.key } },
        update: {},
        create: { companyId, key: perm.key, name: perm.name }
      });
    }
    if (dbClient === prisma) {
      syncedCompanyPermissions.add(companyId);
    }
  } catch (err) {
    console.warn(
      "[PermissionService] Failed to ensure canonical permissions for company:",
      companyId,
      err
    );
  }
}
async function getConfigurations(companyId) {
  if (!companyId) return [];
  await ensureCompanyCanonicalPermissions(companyId);
  return prisma.configuration.findMany({
    where: {
      companyId,
      key: { notIn: INTERNAL_ASSET_CONFIG_KEYS }
    },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      key: true,
      createdAt: true
    }
  });
}
async function createConfiguration(actor, data, companyId) {
  if (!isUnrestrictedUser(actor)) {
    throw new PermissionServiceError(
      403,
      "Restricted to top-level executive role"
    );
  }
  if (!companyId) {
    throw new PermissionServiceError(400, "Company context is required");
  }
  const name = String(data?.name || "").trim();
  if (!name || name.length > 100) {
    throw new PermissionServiceError(
      400,
      "Configuration name is required (max 100 characters)"
    );
  }
  const rawKey = String(data?.key || "").trim().toLowerCase();
  const keyRegex = /^[a-z][a-z0-9_]{1,63}$/;
  if (!keyRegex.test(rawKey)) {
    throw new PermissionServiceError(
      400,
      "Invalid configuration key format. Must be 2-64 lowercase alphanumeric characters or underscores, starting with a letter."
    );
  }
  const existing = await prisma.configuration.findFirst({
    where: {
      companyId,
      key: rawKey
    }
  });
  if (existing) {
    throw new PermissionServiceError(409, "Configuration key already exists");
  }
  const created = await prisma.configuration.create({
    data: {
      companyId,
      name,
      key: rawKey
    },
    select: {
      id: true,
      name: true,
      key: true,
      createdAt: true
    }
  });
  return created;
}
async function getUserPermissionKeys(userId) {
  if (!userId) return [];
  const [userRow, permissionRow] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { companyId: true }
    }),
    prisma.permission.findUnique({
      where: { userId },
      select: { permissions: true }
    })
  ]);
  if (!userRow?.companyId || !permissionRow || !permissionRow.permissions)
    return [];
  await ensureCompanyCanonicalPermissions(userRow.companyId);
  const configRows = await prisma.configuration.findMany({
    where: {
      companyId: userRow.companyId,
      key: { notIn: INTERNAL_ASSET_CONFIG_KEYS }
    },
    select: { key: true }
  });
  const map = parsePermissionMap(permissionRow.permissions);
  const validKeySet = new Set(configRows.map((c) => c.key));
  return Object.keys(map).filter(
    (key) => validKeySet.has(key) && map[key] === true
  );
}
async function hasPermission(user, key) {
  if (!user) return false;
  if (isUnrestrictedUser(user)) return true;
  if (Array.isArray(user.permissions)) {
    return user.permissions.includes(key);
  }
  if (user.id) {
    const keys = await getUserPermissionKeys(user.id);
    return keys.includes(key);
  }
  return false;
}
function canManageTargetRank(actor, targetRank) {
  if (isUnrestrictedUser(actor)) {
    return targetRank >= actor.roleRank;
  }
  return targetRank > actor.roleRank;
}
async function canAccessUserManagement(actor) {
  if (!actor) return false;
  if (isUnrestrictedUser(actor)) return true;
  return hasPermission(actor, "add_user");
}
async function getTargetUserPermissions(actor, targetUserId) {
  const hasUserMgmtAccess = await canAccessUserManagement(actor);
  if (!hasUserMgmtAccess) {
    throw new PermissionServiceError(
      403,
      "Forbidden: Insufficient permissions to view or manage users"
    );
  }
  const targetUser = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: { roleDefinition: true }
  });
  if (!targetUser || !actor?.companyId || targetUser.companyId !== actor.companyId || targetUser.deletedAt !== null) {
    throw new PermissionServiceError(404, "Target user not found");
  }
  const targetRank = targetUser.roleDefinition?.rank ?? 4;
  const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);
  if (!canManageTargetRank(actor, targetRank)) {
    throw new PermissionServiceError(
      403,
      "Forbidden: You cannot view or manage permissions of users at or above your hierarchy rank"
    );
  }
  await ensureCompanyCanonicalPermissions(targetUser.companyId);
  const [configs, targetPermissionRow] = await Promise.all([
    prisma.configuration.findMany({
      where: {
        companyId: targetUser.companyId,
        key: { notIn: INTERNAL_ASSET_CONFIG_KEYS }
      },
      orderBy: { createdAt: "asc" },
      select: { key: true, name: true }
    }),
    prisma.permission.findUnique({
      where: { userId: targetUserId },
      select: { permissions: true }
    })
  ]);
  const map = parsePermissionMap(targetPermissionRow?.permissions);
  const permissions = await Promise.all(
    configs.map(async (config) => {
      const isEnabled = targetBypass ? true : Boolean(map[config.key]);
      const actorHasKey = await hasPermission(actor, config.key);
      const canToggle = !targetBypass && actor.id !== targetUserId && actorHasKey;
      return {
        key: config.key,
        name: config.name,
        isEnabled,
        canToggle
      };
    })
  );
  return {
    targetUserId,
    isUnrestricted: targetBypass,
    permissions
  };
}
async function updateUserPermissions(actor, targetUserId, rawUpdates) {
  if (!Array.isArray(rawUpdates) || rawUpdates.length === 0) {
    throw new PermissionServiceError(400, "No permission updates provided");
  }
  if (actor.id === targetUserId) {
    throw new PermissionServiceError(
      403,
      "Forbidden: You cannot modify your own permissions"
    );
  }
  const hasUserMgmtAccess = await canAccessUserManagement(actor);
  if (!hasUserMgmtAccess) {
    throw new PermissionServiceError(
      403,
      "Forbidden: Insufficient permissions to manage users"
    );
  }
  const targetUser = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: { roleDefinition: true }
  });
  if (!targetUser || !actor?.companyId || targetUser.companyId !== actor.companyId || targetUser.deletedAt !== null) {
    throw new PermissionServiceError(404, "Target user not found");
  }
  const targetRank = targetUser.roleDefinition?.rank ?? 4;
  const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);
  if (targetBypass) {
    throw new PermissionServiceError(
      403,
      "Forbidden: Permissions cannot be modified for unrestricted users"
    );
  }
  if (!canManageTargetRank(actor, targetRank)) {
    throw new PermissionServiceError(
      403,
      "Forbidden: You cannot modify permissions of users at or above your hierarchy rank"
    );
  }
  await ensureCompanyCanonicalPermissions(targetUser.companyId);
  const validConfigs = await prisma.configuration.findMany({
    where: {
      companyId: targetUser.companyId,
      key: { notIn: INTERNAL_ASSET_CONFIG_KEYS }
    },
    select: { key: true }
  });
  const validKeySet = new Set(validConfigs.map((c) => c.key));
  for (const update of rawUpdates) {
    if (!validKeySet.has(update.key)) {
      throw new PermissionServiceError(
        400,
        `Unknown configuration key: "${update.key}"`
      );
    }
  }
  if (!isUnrestrictedUser(actor)) {
    for (const update of rawUpdates) {
      const actorHasKey = await hasPermission(actor, update.key);
      if (!actorHasKey) {
        throw new PermissionServiceError(
          403,
          `Forbidden: Cannot assign or revoke permission "${update.key}" which you do not possess`
        );
      }
    }
  }
  await prisma.$transaction(async (tx) => {
    const existingRow = await tx.permission.findUnique({
      where: { userId: targetUserId }
    });
    const currentMap = parsePermissionMap(existingRow?.permissions);
    for (const update of rawUpdates) {
      currentMap[update.key] = Boolean(update.isEnabled);
    }
    await tx.permission.upsert({
      where: { userId: targetUserId },
      create: {
        userId: targetUserId,
        permissions: currentMap,
        updatedById: actor.id
      },
      update: {
        permissions: currentMap,
        updatedById: actor.id
      }
    });
  });
  invalidateUserAuthCache(targetUserId);
  return getTargetUserPermissions(actor, targetUserId);
}
async function addAutoJoinRoleUsersToProject(tx, projectId, companyId) {
  if (!projectId) return;
  let resolvedCompanyId = companyId;
  if (!resolvedCompanyId) {
    const project = await tx.project.findUnique({
      where: { id: projectId },
      select: { companyId: true }
    });
    resolvedCompanyId = project?.companyId;
  }
  if (!resolvedCompanyId) return;
  const users = await tx.user.findMany({
    where: {
      companyId: resolvedCompanyId,
      deletedAt: null,
      roleDefinition: {
        is: {
          companyId: resolvedCompanyId,
          isSuperAdmin: false,
          autoAddToProjects: true,
          isActive: true
        }
      }
    },
    select: { id: true }
  });
  if (users.length > 0) {
    await tx.projectMembership.createMany({
      data: users.map((u) => ({
        projectId,
        userId: u.id,
        role: "Member"
      })),
      skipDuplicates: true
    });
  }
}
async function addUserToAllExistingProjects(userId, companyId) {
  if (!userId) return;
  let resolvedCompanyId = companyId;
  if (!resolvedCompanyId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { companyId: true }
    });
    resolvedCompanyId = user?.companyId ?? void 0;
  }
  if (!resolvedCompanyId) return;
  const projects = await prisma.project.findMany({
    where: { companyId: resolvedCompanyId },
    select: { id: true }
  });
  if (projects.length > 0) {
    await prisma.projectMembership.createMany({
      data: projects.map((p) => ({
        projectId: p.id,
        userId,
        role: "Member"
      })),
      skipDuplicates: true
    });
  }
}

// server/utils/sessionToken.ts
import jwt from "jsonwebtoken";
var SESSION_COOKIE_NAME = "ff_session";
var LEGACY_SESSION_COOKIE_NAME = "ff_user_id";
var SESSION_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
var DEV_FALLBACK_SECRET = "pugarch-local-dev-session-secret-do-not-use-in-prod-32chars";
var hasWarnedDevFallback = false;
function getJwtSecret() {
  const secret = process.env.JWT_SECRET?.trim() || "";
  const isProd = process.env.NODE_ENV === "production";
  if (isProd) {
    if (!secret || secret.length < 32) {
      throw new Error(
        "FATAL: JWT_SECRET environment variable must be set and at least 32 characters long in production."
      );
    }
    return secret;
  }
  if (!secret || secret.length < 32) {
    if (!hasWarnedDevFallback) {
      console.warn(
        "[Auth] WARNING: JWT_SECRET is missing or <32 chars; using deterministic non-production dev fallback."
      );
      hasWarnedDevFallback = true;
    }
    return DEV_FALLBACK_SECRET;
  }
  return secret;
}
function signSessionToken(userId) {
  if (!userId || typeof userId !== "string") {
    throw new Error("Cannot sign session token without a valid userId");
  }
  return jwt.sign(
    { sub: userId, type: "session" },
    getJwtSecret(),
    {
      algorithm: "HS256",
      expiresIn: "7d"
    }
  );
}
function verifySessionToken(token) {
  if (!token || typeof token !== "string") {
    return null;
  }
  try {
    const decoded = jwt.verify(token.trim(), getJwtSecret(), {
      algorithms: ["HS256"]
    });
    if (!decoded || typeof decoded !== "object" || decoded.type !== "session" || typeof decoded.sub !== "string" || !decoded.sub) {
      return null;
    }
    return { userId: decoded.sub };
  } catch {
    return null;
  }
}
function extractSessionTokenFromCookies(cookieHeader) {
  if (!cookieHeader || typeof cookieHeader !== "string") {
    return null;
  }
  let legacyToken = null;
  const cookies = cookieHeader.split(";");
  for (const cookie of cookies) {
    const eqIndex = cookie.indexOf("=");
    if (eqIndex <= 0) continue;
    const name = cookie.slice(0, eqIndex).trim();
    const rawVal = cookie.slice(eqIndex + 1).trim();
    if (!rawVal) continue;
    if (name === SESSION_COOKIE_NAME) {
      try {
        return decodeURIComponent(rawVal);
      } catch {
        return rawVal;
      }
    }
    if (name === LEGACY_SESSION_COOKIE_NAME && !legacyToken) {
      try {
        legacyToken = decodeURIComponent(rawVal);
      } catch {
        legacyToken = rawVal;
      }
    }
  }
  return legacyToken;
}

// server/auth.ts
function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}
function isValidEmail(email) {
  const clean = normalizeEmail(email);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}
function normalizePhone(phone) {
  const trimmed = String(phone || "").trim();
  const hasPlus = trimmed.startsWith("+");
  const digitsOnly = trimmed.replace(/\D/g, "");
  return hasPlus ? `+${digitsOnly}` : digitsOnly;
}
function isValidPhone(phone) {
  const clean = normalizePhone(phone);
  const digits = clean.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15;
}
function validatePassword(password) {
  if (typeof password !== "string") {
    return {
      isValid: false,
      errors: ["Password must be a valid string."],
      details: {
        hasMinLength: false,
        hasUppercase: false,
        hasLowercase: false,
        hasNumber: false,
        hasSpecialChar: false
      }
    };
  }
  const hasMinLength = password.length >= 12 && password.toLowerCase() !== "password123!";
  const hasUppercase = /[A-Z]/.test(password);
  const hasLowercase = /[a-z]/.test(password);
  const hasNumber = /\d/.test(password);
  const hasSpecialChar = /[^A-Za-z0-9]/.test(password);
  const errors = [];
  if (!hasMinLength) errors.push("Password must be at least 12 characters in length.");
  if (!hasUppercase) errors.push("Password must contain at least one uppercase letter (A-Z).");
  if (!hasLowercase) errors.push("Password must contain at least one lowercase letter (a-z).");
  if (!hasNumber) errors.push("Password must contain at least one numeric digit (0-9).");
  if (!hasSpecialChar) errors.push("Password must contain at least one special character.");
  return {
    isValid: errors.length === 0,
    errors,
    details: {
      hasMinLength,
      hasUppercase,
      hasLowercase,
      hasNumber,
      hasSpecialChar
    }
  };
}
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}
function verifyPassword(password, storedHash) {
  if (!storedHash) return false;
  try {
    const [salt, key] = storedHash.split(":");
    if (!salt || !key) return false;
    const keyBuffer = Buffer.from(key, "hex");
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  } catch {
    return false;
  }
}
function parseIdentifier(identifier) {
  const raw = String(identifier || "").trim();
  if (raw.includes("@")) {
    return { type: "email", value: normalizeEmail(raw) };
  }
  return { type: "phone", value: normalizePhone(raw) };
}
var authUserCache = /* @__PURE__ */ new Map();
function clearAuthCache(userId) {
  if (userId) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
}
function invalidateUserAuthCache2(userId) {
  clearAuthCache(userId);
}
var invalidateAuthUserCache = invalidateUserAuthCache2;
registerAuthCacheInvalidator(invalidateUserAuthCache2);
function invalidateAuthCacheForCompany(companyId) {
  if (!companyId) return;
  for (const [userId, entry] of authUserCache.entries()) {
    if (entry.user.companyId === companyId) {
      authUserCache.delete(userId);
    }
  }
}
var AUTH_EXEMPT_PATHS = /* @__PURE__ */ new Set(["/api/auth/login", "/api/auth/logout", "/api/health", "/"]);
function checkCompanyAccess(req, res, authUser) {
  if (AUTH_EXEMPT_PATHS.has(req.path)) {
    return true;
  }
  if (authUser.isSuperAdmin) {
    return true;
  }
  if (!authUser.companyId || !authUser.company) {
    res.status(403).json({ error: "Account is not linked to an active company." });
    return false;
  }
  if (authUser.company.status !== "ACTIVE") {
    res.status(403).json({
      error: "Your company account is suspended. Contact platform support."
    });
    return false;
  }
  return true;
}
async function authenticate(req, res, next) {
  let token = null;
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.substring(7).trim();
  } else if (req.headers.cookie) {
    token = extractSessionTokenFromCookies(req.headers.cookie);
  }
  const verified = verifySessionToken(token);
  const userId = verified?.userId;
  if (!userId) {
    req.user = void 0;
    return next();
  }
  try {
    const now = Date.now();
    const cached = authUserCache.get(userId);
    if (cached && cached.expiresAt > now) {
      if (!checkCompanyAccess(req, res, cached.user)) {
        return;
      }
      req.user = cached.user;
      return next();
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: { roleDefinition: true, company: true }
    });
    if (user) {
      if (user.deletedAt !== null && user.deletedAt !== void 0) {
        authUserCache.delete(user.id);
        req.user = void 0;
        return next();
      }
      const roleDef = user.roleDefinition;
      const isSuperAdmin = Boolean(roleDef?.isSuperAdmin);
      const roleName = roleDef?.name || user.role;
      const roleRank = roleDef?.rank ?? (isSuperAdmin ? 0 : 3);
      const isExecutive = roleDef?.isExecutive ?? false;
      const canManageUsers = roleDef?.canManageUsers ?? false;
      const bypassPermissions = roleDef?.bypassPermissions ?? false;
      const permissions = isSuperAdmin || bypassPermissions ? [] : await getUserPermissionKeys(user.id);
      const company = user.company ? {
        id: user.company.id,
        name: user.company.name,
        slug: user.company.slug,
        status: user.company.status,
        logoUrl: user.company.logoUrl ?? null,
        employeeCornerEnabled: Boolean(user.company.employeeCornerEnabled)
      } : null;
      const authUser = {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone || null,
        role: roleName,
        roleId: user.roleId || roleDef?.id || null,
        roleRank,
        isSuperAdmin,
        isExecutive,
        canManageUsers,
        bypassPermissions,
        permissions,
        companyId: user.companyId ?? null,
        company,
        managerId: user.managerId || null,
        department: user.department,
        avatarUrl: user.avatarUrl,
        isSignupCompleted: user.isSignupCompleted ?? true,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt
      };
      if (!checkCompanyAccess(req, res, authUser)) {
        return;
      }
      authUserCache.set(user.id, { user: authUser, expiresAt: Date.now() + 3e4 });
      req.user = authUser;
    } else {
      req.user = void 0;
    }
    next();
  } catch (error) {
    console.error("Authentication middleware error:", error);
    req.user = void 0;
    next();
  }
}
function requireAuth(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Unauthorized: Authentication required." });
  }
  next();
}
function requireCanManageUsers(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Unauthorized: Authentication required." });
  }
  if (!req.user.canManageUsers && !req.user.isExecutive && !req.user.bypassPermissions) {
    return res.status(403).json({
      error: "Forbidden: You do not have permission to manage users or organizational roles."
    });
  }
  next();
}
function requirePermission(key) {
  return async (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }
    const allowed = await hasPermission(req.user, key);
    if (!allowed) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }
    next();
  };
}
function requireUnrestricted(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Unauthorized: Authentication required." });
  }
  if (!isUnrestrictedUser(req.user)) {
    return res.status(403).json({ error: "Restricted to top-level executive role" });
  }
  next();
}

// server/middleware/tenant.ts
function requireSuperAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Unauthorized: Authentication required." });
  }
  if (req.user.isSuperAdmin !== true || req.user.companyId !== null) {
    return res.status(403).json({ error: "Forbidden: SuperAdmin access required." });
  }
  return next();
}
function requireTenantContext(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Unauthorized: Authentication required." });
  }
  if (req.user.isSuperAdmin) {
    return res.status(403).json({
      error: "Forbidden: SuperAdmin accounts cannot access tenant-scoped endpoints directly."
    });
  }
  if (typeof req.user.companyId !== "number" || !Number.isInteger(req.user.companyId) || req.user.companyId <= 0 || !req.user.company) {
    return res.status(403).json({ error: "Account is not linked to an active company." });
  }
  if (req.user.company.status !== "ACTIVE") {
    return res.status(403).json({
      error: "Your company account is suspended. Contact platform support."
    });
  }
  req.tenantId = req.user.companyId;
  return next();
}
function requireEmployeeCornerEnabled(req, res, next) {
  if (req.user?.company?.employeeCornerEnabled !== true) {
    return res.status(403).json({
      error: "Employee Corner is not enabled for your company.",
      code: "FEATURE_DISABLED"
    });
  }
  return next();
}

// server/socket.ts
init_prisma();
import crypto4 from "crypto";
import { Server as SocketIOServer } from "socket.io";

// server/routes/chat.ts
init_prisma();
import { Router } from "express";

// server/services/notificationService.ts
init_prisma();

// server/services/pushService.ts
init_prisma();
import webpush from "web-push";
var VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY?.trim() || "";
var VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY?.trim() || "";
var VAPID_SUBJECT = process.env.VAPID_SUBJECT?.trim() || "mailto:notifications@example.com";
var vapidEnabled = false;
var warnedMissingVapid = false;
if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  try {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    vapidEnabled = true;
  } catch (err) {
    console.warn("[Push] Invalid VAPID configuration \u2014 Web Push disabled:", err);
    vapidEnabled = false;
  }
} else if (!warnedMissingVapid) {
  warnedMissingVapid = true;
  console.warn("[Push] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not configured \u2014 Web Push notifications disabled.");
}
function isPushEnabled() {
  return vapidEnabled;
}
function getVapidPublicKey() {
  return vapidEnabled ? VAPID_PUBLIC_KEY : null;
}
async function sendPushToUser(params) {
  if (!vapidEnabled) {
    return { sent: 0, removed: 0 };
  }
  try {
    const subscriptions = await prisma.pushSubscription.findMany({
      where: {
        companyId: params.companyId,
        userId: params.userId
      },
      select: {
        id: true,
        endpoint: true,
        p256dh: true,
        auth: true
      }
    });
    if (subscriptions.length === 0) {
      return { sent: 0, removed: 0 };
    }
    const payload = JSON.stringify({
      title: params.title,
      body: params.body,
      url: params.url || "/dashboard",
      tag: params.tag || "workspace-notification",
      ...params.data || {}
    });
    let sent = 0;
    let removed = 0;
    await Promise.all(
      subscriptions.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: {
                p256dh: sub.p256dh,
                auth: sub.auth
              }
            },
            payload,
            { TTL: 86400 }
          );
          sent += 1;
        } catch (err) {
          const statusCode = err?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            await prisma.pushSubscription.deleteMany({
              where: {
                id: sub.id,
                companyId: params.companyId,
                userId: params.userId
              }
            }).catch(() => {
            });
            removed += 1;
          } else {
            console.error("[Push] Delivery failed for subscription:", sub.id, statusCode || err?.message);
          }
        }
      })
    );
    return { sent, removed };
  } catch (error) {
    console.error("[Push] Failed to query or send push notifications:", error);
    return { sent: 0, removed: 0 };
  }
}
async function removeUserPushSubscriptions(params) {
  try {
    const result = await prisma.pushSubscription.deleteMany({
      where: {
        companyId: params.companyId,
        userId: params.userId,
        ...params.endpoint ? { endpoint: params.endpoint } : {}
      }
    });
    return result.count;
  } catch (error) {
    console.error("[Push] Failed to remove user push subscriptions:", error);
    return 0;
  }
}
async function removeCompanyPushSubscriptions(companyId) {
  try {
    const result = await prisma.pushSubscription.deleteMany({
      where: { companyId }
    });
    return result.count;
  } catch (error) {
    console.error("[Push] Failed to remove company push subscriptions:", error);
    return 0;
  }
}

// server/services/notificationService.ts
var PUSH_NOTIFICATION_TYPES = /* @__PURE__ */ new Set([
  "chat_mention",
  "chat_direct",
  "task_assignment",
  "approval_awaiting",
  "approval_decision",
  "critical_issue",
  "issue_assignment",
  "project_ownership_transfer"
]);
async function createNotification(params) {
  const isPush = params.isPush !== void 0 ? params.isPush : PUSH_NOTIFICATION_TYPES.has(params.type);
  try {
    let resolvedCompanyId = params.companyId;
    if (!resolvedCompanyId) {
      const targetUser = await prisma.user.findUnique({
        where: { id: params.userId },
        select: { companyId: true }
      });
      resolvedCompanyId = targetUser?.companyId ?? void 0;
    }
    if (!resolvedCompanyId) {
      return null;
    }
    const notification = await prisma.notification.create({
      data: {
        companyId: resolvedCompanyId,
        userId: params.userId,
        projectId: params.projectId,
        title: params.title,
        message: params.message,
        type: params.type,
        linkUrl: params.linkUrl,
        isPush
      }
    });
    emitToUser(params.userId, "notification:new", notification);
    if (isPush) {
      void sendPushToUser({
        companyId: resolvedCompanyId,
        userId: params.userId,
        title: params.title,
        body: params.message,
        url: params.linkUrl || "/dashboard",
        tag: `${params.type}:${notification.id}`
      });
    }
    return notification;
  } catch (error) {
    console.error("Failed to create notification:", error);
    return null;
  }
}

// server/routes/chat.ts
init_authorizationService();

// server/utils/chatCrypto.ts
import crypto2 from "crypto";
var ENCRYPTED_PREFIX = "enc:v1:";
var ALGORITHM = "aes-256-gcm";
var IV_LENGTH_BYTES = 12;
var AUTH_TAG_LENGTH_BYTES = 16;
function getChatEncryptionKey() {
  const raw = process.env.CHAT_ENCRYPTION_KEY?.trim();
  if (!raw || !/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(
      "CHAT_ENCRYPTION_KEY is missing or invalid. Expected a 64-character hex string (32 bytes)."
    );
  }
  return Buffer.from(raw, "hex");
}
function encryptChatText(plaintext) {
  if (!plaintext) return plaintext;
  if (plaintext.startsWith(ENCRYPTED_PREFIX)) return plaintext;
  const key = getChatEncryptionKey();
  const iv = crypto2.randomBytes(IV_LENGTH_BYTES);
  const cipher = crypto2.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${iv.toString("hex")}:${authTag.toString("hex")}:${encrypted.toString("hex")}`;
}
function decryptChatText(stored) {
  if (!stored) return "";
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return stored;
  try {
    const key = getChatEncryptionKey();
    const payload = stored.slice(ENCRYPTED_PREFIX.length);
    const parts = payload.split(":");
    if (parts.length !== 3) {
      throw new Error("Malformed encrypted payload");
    }
    const [ivHex, authTagHex, ciphertextHex] = parts;
    const iv = Buffer.from(ivHex, "hex");
    const authTag = Buffer.from(authTagHex, "hex");
    const ciphertext = Buffer.from(ciphertextHex, "hex");
    if (iv.length !== IV_LENGTH_BYTES || authTag.length !== AUTH_TAG_LENGTH_BYTES) {
      throw new Error("Invalid IV or auth tag length");
    }
    const decipher = crypto2.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString("utf8");
  } catch (err) {
    console.error("[ChatCrypto] Failed to decrypt message:", err instanceof Error ? err.message : "Unknown error");
    return "[Unable to decrypt message]";
  }
}

// server/routes/chat.ts
function decryptMessageBody(msg) {
  return { ...msg, body: decryptChatText(msg.body) };
}
var router = Router();
router.use(requireTenantContext);
async function canAccessProjectChat(userId, _userRole, projectId, companyId) {
  if (companyId) {
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { id: true }
    });
    if (!project) return false;
  }
  const ctx = await getUserHierarchyContext(userId);
  return canViewProject(ctx, projectId);
}
async function getProjectMembersList(projectId, companyId) {
  const project = await prisma.project.findFirst({
    where: companyId ? { id: projectId, companyId } : { id: projectId },
    include: {
      owner: { select: { id: true, name: true, role: true, avatarUrl: true, department: true, email: true } },
      memberships: {
        include: {
          user: { select: { id: true, name: true, role: true, avatarUrl: true, department: true, email: true } }
        }
      }
    }
  });
  const membersMap = /* @__PURE__ */ new Map();
  if (project?.owner) membersMap.set(project.owner.id, project.owner);
  project?.memberships?.forEach((m) => membersMap.set(m.user.id, m.user));
  return {
    project,
    members: Array.from(membersMap.values())
  };
}
function computeMessageReceipt(params) {
  const { authorId, sentAt, participantIds, readStates } = params;
  const recipients = participantIds.filter((id) => id !== authorId);
  if (recipients.length === 0) {
    return { receiptStatus: "sent", deliveredCount: 0, readCount: 0, totalRecipients: 0 };
  }
  const byUser = /* @__PURE__ */ new Map();
  for (const rs of readStates) {
    const prev = byUser.get(rs.userId);
    if (!prev || rs.lastReadAt > prev.lastReadAt) {
      byUser.set(rs.userId, rs);
    }
  }
  const sentMs = sentAt.getTime();
  let deliveredCount = 0;
  let readCount = 0;
  for (const uid of recipients) {
    const rs = byUser.get(uid);
    if (!rs) continue;
    const readMs = rs.lastReadAt && rs.lastReadAt.getTime() > 0 ? rs.lastReadAt.getTime() : 0;
    const deliveredMs = rs.lastDeliveredAt ? rs.lastDeliveredAt.getTime() : readMs;
    const isRead = readMs >= sentMs;
    const isDelivered = isRead || deliveredMs >= sentMs;
    if (isRead) readCount += 1;
    if (isDelivered) deliveredCount += 1;
  }
  const totalRecipients = recipients.length;
  const receiptStatus = readCount >= totalRecipients ? "read" : deliveredCount >= totalRecipients ? "delivered" : "sent";
  return { receiptStatus, deliveredCount, readCount, totalRecipients };
}
async function getConversationParticipantIds(conversation, companyId) {
  if (conversation.type === "DIRECT") {
    return [conversation.user1Id, conversation.user2Id].filter((id) => Boolean(id));
  }
  const { members } = await getProjectMembersList(conversation.projectId, companyId);
  return members.map((m) => m.id);
}
function emitReceiptUpdateToConversation(params) {
  const { conversation, userId, deliveredAt, readAt } = params;
  const payload = {
    conversationId: conversation.id,
    projectId: conversation.projectId,
    userId,
    deliveredAt: deliveredAt ? deliveredAt.toISOString() : void 0,
    readAt: readAt ? readAt.toISOString() : void 0
  };
  if (conversation.type === "GROUP") {
    emitToProject(conversation.projectId, "chat:receipt:update", payload);
  } else {
    if (conversation.user1Id) emitToUser(conversation.user1Id, "chat:receipt:update", payload);
    if (conversation.user2Id) emitToUser(conversation.user2Id, "chat:receipt:update", payload);
  }
}
async function upsertDeliveryWatermark(params) {
  const { projectId, conversationId, userId, now = /* @__PURE__ */ new Date() } = params;
  await prisma.chatReadState.upsert({
    where: { projectId_userId_conversationId: { projectId, userId, conversationId } },
    update: { lastDeliveredAt: now },
    create: {
      projectId,
      userId,
      conversationId,
      lastDeliveredAt: now,
      lastReadAt: /* @__PURE__ */ new Date(0)
    }
  });
  return now;
}
var undeliveredSyncInFlight = /* @__PURE__ */ new Set();
var lastUndeliveredSyncAt = /* @__PURE__ */ new Map();
var UNDELIVERED_SYNC_COOLDOWN_MS = 15e3;
async function markAllUndeliveredForUser(userId, companyId) {
  if (!companyId) return;
  const nowMs = Date.now();
  const lastRun = lastUndeliveredSyncAt.get(userId) || 0;
  if (undeliveredSyncInFlight.has(userId) || nowMs - lastRun < UNDELIVERED_SYNC_COOLDOWN_MS) {
    return;
  }
  undeliveredSyncInFlight.add(userId);
  lastUndeliveredSyncAt.set(userId, nowMs);
  try {
    const ctx = await getUserHierarchyContext(userId);
    const projects = await prisma.project.findMany({
      where: ctx.isExecutive ? { companyId } : { companyId, id: { in: ctx.authorizedProjectIds } },
      select: { id: true }
    });
    const projectIds = projects.map((p) => p.id);
    if (projectIds.length === 0) return;
    const conversations = await prisma.chatConversation.findMany({
      where: {
        projectId: { in: projectIds },
        OR: [{ type: "GROUP" }, { user1Id: userId }, { user2Id: userId }]
      },
      select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true }
    });
    if (conversations.length === 0) return;
    const convIds = conversations.map((c) => c.id);
    const [existingStates, latestByConv] = await Promise.all([
      prisma.chatReadState.findMany({
        where: { userId, projectId: { in: projectIds } }
      }),
      prisma.chatMessage.groupBy({
        by: ["conversationId"],
        where: {
          conversationId: { in: convIds },
          authorId: { not: userId },
          NOT: { deletedForUserIds: { has: userId } }
        },
        _max: { sentAt: true }
      })
    ]);
    const stateMap = new Map(existingStates.map((rs) => [rs.conversationId || rs.projectId, rs]));
    const latestMap = /* @__PURE__ */ new Map();
    for (const row of latestByConv) {
      if (row.conversationId && row._max.sentAt) {
        latestMap.set(row.conversationId, row._max.sentAt);
      }
    }
    const now = /* @__PURE__ */ new Date();
    const convsToUpdate = conversations.filter((conv) => {
      const latestSentAt = latestMap.get(conv.id);
      if (!latestSentAt) return false;
      const rs = stateMap.get(conv.id) || stateMap.get(conv.projectId);
      const effectiveDelivered = rs?.lastDeliveredAt ?? (rs?.lastReadAt && rs.lastReadAt.getTime() > 0 ? rs.lastReadAt : /* @__PURE__ */ new Date(0));
      return latestSentAt > effectiveDelivered;
    });
    if (convsToUpdate.length === 0) return;
    await Promise.all(
      convsToUpdate.map(async (conv) => {
        await upsertDeliveryWatermark({
          projectId: conv.projectId,
          conversationId: conv.id,
          userId,
          now
        });
        emitReceiptUpdateToConversation({
          conversation: conv,
          userId,
          deliveredAt: now
        });
      })
    );
  } catch (err) {
    console.error("[Chat] Failed to mark undelivered messages on connect:", err);
  } finally {
    undeliveredSyncInFlight.delete(userId);
  }
}
async function getOrCreateGroupConversation(projectId) {
  let group = await prisma.chatConversation.findFirst({
    where: { projectId, type: "GROUP" }
  });
  if (!group) {
    group = await prisma.chatConversation.create({
      data: { projectId, type: "GROUP" }
    });
  }
  return group;
}
async function getOrCreateDirectConversation(projectId, userAId, userBId) {
  const [user1Id, user2Id] = [userAId, userBId].sort();
  let conversation = await prisma.chatConversation.findFirst({
    where: { projectId, type: "DIRECT", user1Id, user2Id },
    include: {
      user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
      user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } }
    }
  });
  if (!conversation) {
    conversation = await prisma.chatConversation.create({
      data: { projectId, type: "DIRECT", user1Id, user2Id },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } }
      }
    });
  }
  return conversation;
}
router.get("/projects/:id/chat/conversations", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not a member of this project and cannot access this chat." });
    }
    const { project, members } = await getProjectMembersList(projectId, req.tenantId);
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const group = await getOrCreateGroupConversation(projectId);
    const allProjectReadStates = await prisma.chatReadState.findMany({
      where: { projectId }
    });
    const myReadStateMap = new Map(
      allProjectReadStates.filter((rs) => rs.userId === user.id).map((rs) => [rs.conversationId || group.id, rs.lastReadAt])
    );
    const groupMemberIds = members.map((m) => m.id);
    const groupReadStates = allProjectReadStates.filter(
      (rs) => rs.conversationId === group.id || rs.conversationId === null
    );
    const groupLastRead = myReadStateMap.get(group.id) || /* @__PURE__ */ new Date(0);
    const [groupUnreadCount, groupLastMessageRaw] = await Promise.all([
      prisma.chatMessage.count({
        where: {
          OR: [
            { conversationId: group.id },
            { projectId, conversationId: null }
          ],
          authorId: { not: user.id },
          sentAt: { gt: groupLastRead },
          NOT: { deletedForUserIds: { has: user.id } }
        }
      }),
      prisma.chatMessage.findFirst({
        where: {
          OR: [
            { conversationId: group.id },
            { projectId, conversationId: null }
          ],
          NOT: { deletedForUserIds: { has: user.id } }
        },
        orderBy: { sentAt: "desc" },
        include: { author: { select: { id: true, name: true } } }
      })
    ]);
    const groupLastMessage = groupLastMessageRaw ? {
      ...decryptMessageBody(groupLastMessageRaw),
      ...computeMessageReceipt({
        authorId: groupLastMessageRaw.authorId,
        sentAt: groupLastMessageRaw.sentAt,
        participantIds: groupMemberIds,
        readStates: groupReadStates
      })
    } : null;
    const directConvs = await prisma.chatConversation.findMany({
      where: {
        projectId,
        type: "DIRECT",
        OR: [{ user1Id: user.id }, { user2Id: user.id }]
      },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } }
      },
      orderBy: { updatedAt: "desc" }
    });
    const directConversationsWithMeta = await Promise.all(
      directConvs.map(async (conv) => {
        const otherUser = conv.user1Id === user.id ? conv.user2 : conv.user1;
        const lastRead = myReadStateMap.get(conv.id) || /* @__PURE__ */ new Date(0);
        const [unreadCount, lastMessageRaw] = await Promise.all([
          prisma.chatMessage.count({
            where: {
              conversationId: conv.id,
              authorId: { not: user.id },
              sentAt: { gt: lastRead },
              NOT: { deletedForUserIds: { has: user.id } }
            }
          }),
          prisma.chatMessage.findFirst({
            where: {
              conversationId: conv.id,
              NOT: { deletedForUserIds: { has: user.id } }
            },
            orderBy: { sentAt: "desc" },
            include: { author: { select: { id: true, name: true } } }
          })
        ]);
        const convReadStates = allProjectReadStates.filter((rs) => rs.conversationId === conv.id);
        const convParticipants = [conv.user1Id, conv.user2Id].filter((id) => Boolean(id));
        const lastMessage = lastMessageRaw ? {
          ...decryptMessageBody(lastMessageRaw),
          ...computeMessageReceipt({
            authorId: lastMessageRaw.authorId,
            sentAt: lastMessageRaw.sentAt,
            participantIds: convParticipants,
            readStates: convReadStates
          })
        } : null;
        return {
          id: conv.id,
          projectId: conv.projectId,
          type: conv.type,
          otherUser,
          unreadCount,
          lastMessage,
          updatedAt: conv.updatedAt
        };
      })
    );
    res.json({
      project: { id: project.id, name: project.name },
      groupConversation: {
        id: group.id,
        projectId: group.projectId,
        type: group.type,
        memberCount: members.length,
        unreadCount: groupUnreadCount,
        lastMessage: groupLastMessage,
        updatedAt: group.updatedAt
      },
      directConversations: directConversationsWithMeta,
      members
    });
  } catch (error) {
    console.error("Failed to get chat conversations:", error);
    res.status(500).json({ error: "Failed to retrieve conversations" });
  }
});
router.get("/projects/:id/chat/conversations/:conversationId/messages", requireAuth, async (req, res) => {
  try {
    const { id: projectId, conversationId } = req.params;
    const user = req.user;
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not a member of this project and cannot access this chat." });
    }
    const conversation = await prisma.chatConversation.findFirst({
      where: { id: conversationId, project: { companyId: req.tenantId } },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } }
      }
    });
    if (!conversation || conversation.projectId !== projectId) {
      return res.status(404).json({ error: "Conversation not found in this project" });
    }
    if (conversation.type === "DIRECT") {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: "You do not have permission to view this private direct conversation." });
      }
    }
    const messages = await prisma.chatMessage.findMany({
      where: {
        OR: [
          { conversationId },
          conversation.type === "GROUP" ? { projectId, conversationId: null } : { conversationId }
        ],
        NOT: { deletedForUserIds: { has: user.id } }
      },
      orderBy: { sentAt: "asc" },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true }
        }
      }
    });
    const { project, members } = await getProjectMembersList(projectId, req.tenantId);
    const now = /* @__PURE__ */ new Date();
    await prisma.chatReadState.upsert({
      where: {
        projectId_userId_conversationId: { projectId, userId: user.id, conversationId }
      },
      update: { lastDeliveredAt: now, lastReadAt: now },
      create: { projectId, userId: user.id, conversationId, lastDeliveredAt: now, lastReadAt: now }
    });
    emitReceiptUpdateToConversation({
      conversation,
      userId: user.id,
      deliveredAt: now,
      readAt: now
    });
    const convReadStates = await prisma.chatReadState.findMany({
      where: {
        projectId,
        OR: [
          { conversationId },
          conversation.type === "GROUP" ? { conversationId: null } : { conversationId }
        ]
      }
    });
    const participantIds = conversation.type === "DIRECT" ? [conversation.user1Id, conversation.user2Id].filter((id) => Boolean(id)) : members.map((m) => m.id);
    const messagesWithReceipts = messages.map((m) => ({
      ...decryptMessageBody(m),
      ...computeMessageReceipt({
        authorId: m.authorId,
        sentAt: m.sentAt,
        participantIds,
        readStates: convReadStates
      })
    }));
    const otherUser = conversation.type === "DIRECT" ? conversation.user1Id === user.id ? conversation.user2 : conversation.user1 : null;
    res.json({
      conversation: {
        ...conversation,
        otherUser
      },
      messages: messagesWithReceipts,
      members,
      project: { id: project?.id, name: project?.name }
    });
  } catch (error) {
    console.error("Failed to get conversation messages:", error);
    res.status(500).json({ error: "Failed to retrieve conversation messages" });
  }
});
router.post("/projects/:id/chat/conversations/:conversationId/messages", requireAuth, async (req, res) => {
  try {
    const { id: projectId, conversationId } = req.params;
    const { body } = req.body;
    const user = req.user;
    if (!body || typeof body !== "string" || body.trim().length === 0) {
      return res.status(400).json({ error: "Message body cannot be empty" });
    }
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not a member of this project and cannot send messages." });
    }
    const conversation = await prisma.chatConversation.findFirst({
      where: { id: conversationId, project: { companyId: req.tenantId } },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true } },
        project: { select: { id: true, name: true } }
      }
    });
    if (!conversation || conversation.projectId !== projectId) {
      return res.status(404).json({ error: "Conversation not found in this project" });
    }
    if (conversation.type === "DIRECT") {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: "You cannot send messages in this private direct conversation." });
      }
    }
    const { members } = await getProjectMembersList(projectId, req.tenantId);
    const candidateUsers = /* @__PURE__ */ new Map();
    members.forEach((m) => {
      candidateUsers.set(m.name.toLowerCase(), { id: m.id, name: m.name });
    });
    const mentionedUserIds = [];
    const mentionRegex = /@([A-Za-z0-9_ -]+?)(?=[.,!?\s]|$)/g;
    let match;
    while ((match = mentionRegex.exec(body)) !== null) {
      const mentionCandidate = match[1].trim().toLowerCase();
      for (const [nameKey, u] of candidateUsers.entries()) {
        if (nameKey === mentionCandidate || nameKey.startsWith(mentionCandidate)) {
          if (!mentionedUserIds.includes(u.id)) {
            mentionedUserIds.push(u.id);
          }
        }
      }
    }
    const plaintextBody = body.trim();
    const encryptedBody = encryptChatText(plaintextBody);
    const message = await prisma.chatMessage.create({
      data: {
        projectId,
        conversationId,
        authorId: user.id,
        body: encryptedBody,
        mentions: JSON.stringify(mentionedUserIds)
      },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true }
        }
      }
    });
    await prisma.chatConversation.update({
      where: { id: conversationId },
      data: { updatedAt: /* @__PURE__ */ new Date() }
    });
    const now = /* @__PURE__ */ new Date();
    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId } },
      update: { lastDeliveredAt: now, lastReadAt: now },
      create: { projectId, userId: user.id, conversationId, lastDeliveredAt: now, lastReadAt: now }
    });
    const participantIds = conversation.type === "DIRECT" ? [conversation.user1Id, conversation.user2Id].filter((id) => Boolean(id)) : members.map((m) => m.id);
    const otherParticipants = participantIds.filter((id) => id !== user.id);
    const onlineRecipients = otherParticipants.filter((id) => isUserOnline(id));
    for (const rid of onlineRecipients) {
      await upsertDeliveryWatermark({ projectId, conversationId, userId: rid, now });
    }
    const totalRecipients = otherParticipants.length;
    const deliveredCount = onlineRecipients.length;
    const receiptStatus = totalRecipients > 0 && deliveredCount >= totalRecipients ? "delivered" : "sent";
    const payload = {
      ...message,
      body: plaintextBody,
      conversationId,
      conversationType: conversation.type,
      receiptStatus,
      deliveredCount,
      readCount: 0,
      totalRecipients
    };
    if (conversation.type === "GROUP") {
      emitToProject(projectId, "chat:message", payload);
      for (const mentionedId of mentionedUserIds) {
        if (mentionedId !== user.id) {
          await createNotification({
            companyId: req.tenantId,
            userId: mentionedId,
            projectId,
            title: `Mentioned in ${conversation.project.name}`,
            message: `${user.name}: "${body.length > 80 ? body.substring(0, 80) + "..." : body}"`,
            type: "chat_mention",
            linkUrl: `/projects/${projectId}?tab=chat`,
            isPush: true
          });
        }
      }
    } else {
      const recipientId = conversation.user1Id === user.id ? conversation.user2Id : conversation.user1Id;
      emitToUser(recipientId, "chat:message", payload);
      emitToUser(user.id, "chat:message", payload);
      await createNotification({
        companyId: req.tenantId,
        userId: recipientId,
        projectId,
        title: `Direct message from ${user.name} (${conversation.project.name})`,
        message: body.length > 80 ? body.substring(0, 80) + "..." : body,
        type: "chat_direct",
        linkUrl: `/projects/${projectId}?tab=chat&conversationId=${conversationId}`,
        isPush: true
      });
    }
    res.status(201).json(payload);
  } catch (error) {
    console.error("Failed to post message:", error);
    res.status(500).json({ error: "Failed to send message" });
  }
});
router.post("/projects/:id/chat/direct", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const { recipientId } = req.body;
    const user = req.user;
    if (!recipientId || typeof recipientId !== "string") {
      return res.status(400).json({ error: "Recipient ID is required" });
    }
    if (recipientId === user.id) {
      return res.status(400).json({ error: "Cannot start a direct message conversation with yourself" });
    }
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not authorized for this project" });
    }
    const recipientUser = await prisma.user.findFirst({
      where: { id: recipientId, companyId: req.tenantId, deletedAt: null },
      select: { id: true, name: true, role: true, avatarUrl: true, department: true }
    });
    if (!recipientUser) {
      return res.status(404).json({ error: "Target member not found" });
    }
    const recipientHasAccess = await canAccessProjectChat(recipientId, recipientUser.role, projectId, req.tenantId);
    if (!recipientHasAccess) {
      return res.status(403).json({ error: "Target member does not have access to this project" });
    }
    const conversation = await getOrCreateDirectConversation(projectId, user.id, recipientId);
    const otherUser = conversation.user1Id === user.id ? conversation.user2 : conversation.user1;
    res.json({
      conversation: {
        id: conversation.id,
        projectId: conversation.projectId,
        type: conversation.type,
        updatedAt: conversation.updatedAt
      },
      otherUser
    });
  } catch (error) {
    console.error("Failed to create or get direct conversation:", error);
    res.status(500).json({ error: "Failed to initiate direct conversation" });
  }
});
router.post("/projects/:id/chat/conversations/:conversationId/read", requireAuth, async (req, res) => {
  try {
    const { id: projectId, conversationId } = req.params;
    const user = req.user;
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not a member of this project and cannot access this chat." });
    }
    const conversation = await prisma.chatConversation.findFirst({
      where: { id: conversationId, projectId },
      select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true }
    });
    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found in this project." });
    }
    if (conversation.type === "DIRECT" && conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
      return res.status(403).json({ error: "You do not have permission to access this private direct conversation." });
    }
    const now = /* @__PURE__ */ new Date();
    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId } },
      update: { lastDeliveredAt: now, lastReadAt: now },
      create: { projectId, userId: user.id, conversationId, lastDeliveredAt: now, lastReadAt: now }
    });
    emitReceiptUpdateToConversation({
      conversation,
      userId: user.id,
      deliveredAt: now,
      readAt: now
    });
    res.json({ success: true, deliveredAt: now.toISOString(), readAt: now.toISOString() });
  } catch (error) {
    res.status(500).json({ error: "Failed to update read state" });
  }
});
router.get("/projects/:id/chat", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const conversationIdQuery = req.query.conversationId;
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not a member of this project and cannot access this chat." });
    }
    let conversation;
    if (conversationIdQuery) {
      conversation = await prisma.chatConversation.findFirst({
        where: { id: conversationIdQuery, project: { companyId: req.tenantId } },
        include: {
          user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
          user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } }
        }
      });
      if (!conversation || conversation.projectId !== projectId) {
        return res.status(404).json({ error: "Conversation not found" });
      }
      if (conversation.type === "DIRECT" && conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: "Access denied to this private direct conversation" });
      }
    } else {
      conversation = await getOrCreateGroupConversation(projectId);
    }
    const messages = await prisma.chatMessage.findMany({
      where: {
        OR: [
          { conversationId: conversation.id },
          conversation.type === "GROUP" ? { projectId, conversationId: null } : { conversationId: conversation.id }
        ],
        NOT: { deletedForUserIds: { has: user.id } }
      },
      orderBy: { sentAt: "asc" },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true }
        }
      }
    });
    const { project, members } = await getProjectMembersList(projectId, req.tenantId);
    await prisma.chatReadState.upsert({
      where: {
        projectId_userId_conversationId: { projectId, userId: user.id, conversationId: conversation.id }
      },
      update: { lastReadAt: /* @__PURE__ */ new Date() },
      create: { projectId, userId: user.id, conversationId: conversation.id, lastReadAt: /* @__PURE__ */ new Date() }
    });
    res.json({
      conversationId: conversation.id,
      conversationType: conversation.type,
      messages: messages.map((m) => decryptMessageBody(m)),
      members,
      project: { id: project?.id, name: project?.name }
    });
  } catch (error) {
    console.error("Failed to get chat messages:", error);
    res.status(500).json({ error: "Failed to retrieve project chat" });
  }
});
router.post("/projects/:id/chat", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const { body, conversationId: explicitConvId } = req.body;
    const user = req.user;
    if (!body || typeof body !== "string" || body.trim().length === 0) {
      return res.status(400).json({ error: "Message body cannot be empty" });
    }
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not a member of this project and cannot send messages." });
    }
    let conversation;
    if (explicitConvId) {
      conversation = await prisma.chatConversation.findFirst({
        where: { id: explicitConvId, project: { companyId: req.tenantId } },
        include: { project: { select: { id: true, name: true } } }
      });
      if (!conversation || conversation.projectId !== projectId) {
        return res.status(404).json({ error: "Conversation not found" });
      }
      if (conversation.type === "DIRECT" && conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: "Access denied to direct conversation" });
      }
    } else {
      conversation = await getOrCreateGroupConversation(projectId);
    }
    const { project, members } = await getProjectMembersList(projectId, req.tenantId);
    if (!project) return res.status(404).json({ error: "Project not found" });
    const candidateUsers = /* @__PURE__ */ new Map();
    members.forEach((m) => {
      candidateUsers.set(m.name.toLowerCase(), { id: m.id, name: m.name });
    });
    const mentionedUserIds = [];
    const mentionRegex = /@([A-Za-z0-9_ -]+?)(?=[.,!?\s]|$)/g;
    let match;
    while ((match = mentionRegex.exec(body)) !== null) {
      const mentionCandidate = match[1].trim().toLowerCase();
      for (const [nameKey, u] of candidateUsers.entries()) {
        if (nameKey === mentionCandidate || nameKey.startsWith(mentionCandidate)) {
          if (!mentionedUserIds.includes(u.id)) {
            mentionedUserIds.push(u.id);
          }
        }
      }
    }
    const plaintextBody = body.trim();
    const encryptedBody = encryptChatText(plaintextBody);
    const message = await prisma.chatMessage.create({
      data: {
        projectId,
        conversationId: conversation.id,
        authorId: user.id,
        body: encryptedBody,
        mentions: JSON.stringify(mentionedUserIds)
      },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true }
        }
      }
    });
    await prisma.chatConversation.update({
      where: { id: conversation.id },
      data: { updatedAt: /* @__PURE__ */ new Date() }
    });
    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId: conversation.id } },
      update: { lastDeliveredAt: /* @__PURE__ */ new Date(), lastReadAt: /* @__PURE__ */ new Date() },
      create: { projectId, userId: user.id, conversationId: conversation.id, lastDeliveredAt: /* @__PURE__ */ new Date(), lastReadAt: /* @__PURE__ */ new Date() }
    });
    const payload = {
      ...message,
      body: plaintextBody,
      conversationId: conversation.id,
      conversationType: conversation.type
    };
    if (conversation.type === "GROUP") {
      emitToProject(projectId, "chat:message", payload);
      for (const mentionedId of mentionedUserIds) {
        if (mentionedId !== user.id) {
          await createNotification({
            companyId: req.tenantId,
            userId: mentionedId,
            projectId,
            title: `Mentioned in ${project.name}`,
            message: `${user.name}: "${body.length > 80 ? body.substring(0, 80) + "..." : body}"`,
            type: "chat_mention",
            linkUrl: `/projects/${projectId}?tab=chat`,
            isPush: true
          });
        }
      }
    } else {
      const recipientId = conversation.user1Id === user.id ? conversation.user2Id : conversation.user1Id;
      emitToUser(recipientId, "chat:message", payload);
      emitToUser(user.id, "chat:message", payload);
      await createNotification({
        companyId: req.tenantId,
        userId: recipientId,
        projectId,
        title: `Direct message from ${user.name} (${project.name})`,
        message: body.length > 80 ? body.substring(0, 80) + "..." : body,
        type: "chat_direct",
        linkUrl: `/projects/${projectId}?tab=chat&conversationId=${conversation.id}`,
        isPush: true
      });
    }
    res.status(201).json(payload);
  } catch (error) {
    console.error("Failed to post message:", error);
    res.status(500).json({ error: "Failed to send message" });
  }
});
router.post("/projects/:id/chat/read", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId);
    if (!hasAccess) {
      return res.status(403).json({ error: "You are not a member of this project and cannot access this chat." });
    }
    const group = await getOrCreateGroupConversation(projectId);
    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId: group.id } },
      update: { lastReadAt: /* @__PURE__ */ new Date() },
      create: { projectId, userId: user.id, conversationId: group.id, lastReadAt: /* @__PURE__ */ new Date() }
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: "Failed to update read state" });
  }
});
router.get("/chat/unread-counts", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const projects = await prisma.project.findMany({
      where: ctx.isExecutive ? { companyId: req.tenantId } : { companyId: req.tenantId, id: { in: ctx.authorizedProjectIds } },
      select: { id: true }
    });
    const projectIds = projects.map((p) => p.id);
    const readStates = await prisma.chatReadState.findMany({
      where: { userId: user.id }
    });
    const readStateMap = new Map(readStates.map((rs) => [rs.conversationId || rs.projectId, rs.lastReadAt]));
    const conversations = await prisma.chatConversation.findMany({
      where: {
        projectId: { in: projectIds },
        OR: [
          { type: "GROUP" },
          { user1Id: user.id },
          { user2Id: user.id }
        ]
      },
      select: { id: true, projectId: true, type: true }
    });
    const unreadCounts = {};
    const unreadByConversation = {};
    for (const conv of conversations) {
      const lastRead = readStateMap.get(conv.id) || readStateMap.get(conv.projectId) || /* @__PURE__ */ new Date(0);
      const count = await prisma.chatMessage.count({
        where: {
          conversationId: conv.id,
          sentAt: { gt: lastRead },
          authorId: { not: user.id },
          NOT: { deletedForUserIds: { has: user.id } }
        }
      });
      if (count > 0) {
        unreadCounts[conv.projectId] = (unreadCounts[conv.projectId] || 0) + count;
        unreadByConversation[conv.id] = count;
      }
    }
    res.json({ unreadCounts, unreadByConversation });
  } catch (error) {
    console.error("Failed to get chat unread counts:", error);
    res.status(500).json({ error: "Failed to get unread counts" });
  }
});
async function handleDeleteChatMessage(req, res) {
  try {
    const { messageId } = req.params;
    const rawScope = req.body?.scope ?? req.query?.scope;
    const scope = rawScope === "me" || rawScope === "permanent" ? rawScope : null;
    const user = req.user;
    if (!scope) {
      return res.status(400).json({ error: 'Invalid delete scope. Expected "me" or "permanent".' });
    }
    const message = await prisma.chatMessage.findFirst({
      where: {
        id: messageId,
        project: { companyId: req.tenantId }
      },
      include: {
        conversation: {
          select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true }
        }
      }
    });
    if (!message) {
      return res.status(404).json({ error: "Message not found" });
    }
    const conversation = message.conversation || await getOrCreateGroupConversation(message.projectId);
    if (conversation.type === "DIRECT") {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: "You are not a participant in this conversation." });
      }
    } else {
      const hasAccess = await canAccessProjectChat(user.id, user.role, message.projectId, req.tenantId);
      if (!hasAccess) {
        return res.status(403).json({ error: "You are not a member of this project and cannot modify this chat." });
      }
    }
    const fetchLatestVisible = async (forUserId) => {
      const latest = await prisma.chatMessage.findFirst({
        where: {
          OR: [
            { conversationId: conversation.id },
            conversation.type === "GROUP" ? { projectId: message.projectId, conversationId: null } : { conversationId: conversation.id }
          ],
          ...forUserId ? { NOT: { deletedForUserIds: { has: forUserId } } } : {}
        },
        orderBy: { sentAt: "desc" },
        include: { author: { select: { id: true, name: true } } }
      });
      return latest ? decryptMessageBody(latest) : null;
    };
    if (scope === "me") {
      const nextDeletedFor = Array.from(/* @__PURE__ */ new Set([...message.deletedForUserIds || [], user.id]));
      await prisma.chatMessage.update({
        where: { id: messageId },
        data: { deletedForUserIds: nextDeletedFor }
      });
      const newLastMessage2 = await fetchLatestVisible(user.id);
      const eventPayload2 = {
        conversationId: conversation.id,
        projectId: message.projectId,
        messageId,
        scope: "me",
        newLastMessage: newLastMessage2
      };
      emitToUser(user.id, "chat:message:deleted", eventPayload2);
      return res.json({ success: true, ...eventPayload2 });
    }
    if (message.authorId !== user.id) {
      return res.status(403).json({ error: "Only the sender can permanently delete a message." });
    }
    await prisma.chatMessage.delete({
      where: { id: messageId }
    });
    const newLastMessage = await fetchLatestVisible();
    const eventPayload = {
      conversationId: conversation.id,
      projectId: message.projectId,
      messageId,
      scope: "permanent",
      newLastMessage
    };
    if (conversation.type === "GROUP") {
      emitToProject(message.projectId, "chat:message:deleted", eventPayload);
    } else {
      if (conversation.user1Id) emitToUser(conversation.user1Id, "chat:message:deleted", eventPayload);
      if (conversation.user2Id) emitToUser(conversation.user2Id, "chat:message:deleted", eventPayload);
    }
    return res.json({ success: true, ...eventPayload });
  } catch (error) {
    console.error("[Chat] Failed to delete message:", error);
    return res.status(500).json({ error: "Failed to delete message" });
  }
}
router.delete("/chat/messages/:messageId", requireAuth, handleDeleteChatMessage);
router.post("/chat/messages/:messageId/delete", requireAuth, handleDeleteChatMessage);
var chat_default = router;

// server/utils/origins.ts
var LOCAL_DEV_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:3000",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:3000"
];
function parseOrigin(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}
function getAllowedOrigins() {
  const allowed = /* @__PURE__ */ new Set();
  const rawList = process.env.ALLOWED_ORIGINS || "";
  for (const item of rawList.split(",")) {
    const origin = parseOrigin(item);
    if (origin) allowed.add(origin);
  }
  for (const candidate of [process.env.FRONTEND_URL, process.env.APP_URL]) {
    const origin = parseOrigin(candidate);
    if (origin) allowed.add(origin);
  }
  if (process.env.NODE_ENV !== "production") {
    for (const devOrigin of LOCAL_DEV_ORIGINS) {
      allowed.add(devOrigin);
    }
  }
  return allowed;
}
function isAllowedOrigin(origin) {
  const normalized = parseOrigin(origin);
  if (!normalized) return false;
  return getAllowedOrigins().has(normalized);
}
function getDefaultPortalUrl() {
  const envUrl = parseOrigin(process.env.FRONTEND_URL) || parseOrigin(process.env.APP_URL);
  if (envUrl) return envUrl;
  const firstAllowed = getAllowedOrigins().values().next().value;
  if (firstAllowed) return firstAllowed;
  if (process.env.VERCEL || process.env.NODE_ENV === "production") {
    return "https://pm-frontend-rouge.vercel.app";
  }
  return "http://localhost:5173";
}

// server/utils/agoraCalls.ts
import crypto3 from "crypto";
import pkg from "agora-token";
var { RtcTokenBuilder, RtcRole } = pkg;
var AGORA_TOKEN_EXPIRY_SECONDS = 1800;
function getAgoraConfig() {
  const appId = process.env.AGORA_APP_ID?.trim() || "";
  const appCertificate = process.env.AGORA_APP_CERTIFICATE?.trim() || "";
  if (!appId || !appCertificate) {
    return null;
  }
  return { appId, appCertificate };
}
function buildTenantChannelName(companyId, conversationId) {
  const hash = crypto3.createHash("sha256").update(`${companyId}:${conversationId}`).digest("hex").slice(0, 24);
  return `call_${companyId}_${hash}`;
}
function deriveAgoraUid(userId) {
  const hash = crypto3.createHash("sha256").update(userId).digest();
  const raw = hash.readUInt32BE(0) & 2147483647;
  return raw === 0 ? 1 : raw;
}
function mintAgoraVoiceToken(companyId, conversationId, userId) {
  const config = getAgoraConfig();
  if (!config) {
    return null;
  }
  const channelName = buildTenantChannelName(companyId, conversationId);
  const uid = deriveAgoraUid(userId);
  const expiresIn = AGORA_TOKEN_EXPIRY_SECONDS;
  const token = RtcTokenBuilder.buildTokenWithUid(
    config.appId,
    config.appCertificate,
    channelName,
    uid,
    RtcRole.PUBLISHER,
    expiresIn,
    expiresIn
  );
  return {
    appId: config.appId,
    channelName,
    token,
    uid,
    expiresIn
  };
}

// server/socket.ts
var io = null;
var activeTypingBySocket = /* @__PURE__ */ new Map();
var activeCalls = /* @__PURE__ */ new Map();
var busyUsers = /* @__PURE__ */ new Map();
function cleanupCallSession(callId) {
  const session = activeCalls.get(callId);
  if (!session) return;
  if (session.timeoutHandle) {
    clearTimeout(session.timeoutHandle);
    session.timeoutHandle = void 0;
  }
  for (const uid of session.joinedUserIds) {
    if (busyUsers.get(uid) === callId) {
      busyUsers.delete(uid);
    }
  }
  if (busyUsers.get(session.callerId) === callId) {
    busyUsers.delete(session.callerId);
  }
  activeCalls.delete(callId);
}
function getAllInvolvedUserIds(session) {
  return Array.from(/* @__PURE__ */ new Set([session.callerId, ...session.targetUserIds, ...session.joinedUserIds]));
}
function isUserOnline(userId) {
  if (!io || !userId) return false;
  const room = io.sockets.adapter.rooms.get(`user:${userId}`);
  return Boolean(room && room.size > 0);
}
async function authenticateSocketToken(socket, token) {
  const verified = verifySessionToken(token);
  if (!verified?.userId) {
    return false;
  }
  try {
    const user = await prisma.user.findFirst({
      where: {
        id: verified.userId,
        deletedAt: null,
        isSignupCompleted: true
      },
      select: { id: true, name: true, email: true, role: true, companyId: true }
    });
    if (user) {
      socket.data.userId = user.id;
      socket.data.user = user;
      return true;
    }
  } catch (err) {
    console.error("[Socket] User lookup error:", err);
  }
  return false;
}
function initSocket(httpServer2) {
  io = new SocketIOServer(httpServer2, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || isAllowedOrigin(origin)) {
          return callback(null, true);
        }
        return callback(new Error("Not allowed by CORS"));
      },
      methods: ["GET", "POST"],
      credentials: true
    },
    pingInterval: 25e3,
    pingTimeout: 2e4,
    transports: ["websocket", "polling"],
    allowEIO3: true
  });
  io.use(async (socket, next) => {
    try {
      let token = null;
      if (typeof socket.handshake.auth?.token === "string" && socket.handshake.auth.token.trim()) {
        token = socket.handshake.auth.token.trim();
      } else {
        const authHeader = socket.handshake.headers.authorization;
        if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
          token = authHeader.substring(7).trim();
        } else if (typeof socket.handshake.headers.cookie === "string") {
          token = extractSessionTokenFromCookies(socket.handshake.headers.cookie);
        }
      }
      const isAuthenticated = await authenticateSocketToken(socket, token);
      if (!isAuthenticated) {
        return next(new Error("Unauthorized"));
      }
      return next();
    } catch (err) {
      console.error("[Socket] Authentication middleware error:", err);
      return next(new Error("Unauthorized"));
    }
  });
  io.on("connection", (socket) => {
    const authenticatedUserId = socket.data?.userId;
    const authenticatedUser = socket.data?.user;
    if (authenticatedUserId) {
      socket.join(`user:${authenticatedUserId}`);
      if (authenticatedUser?.companyId) {
        void markAllUndeliveredForUser(authenticatedUserId, authenticatedUser.companyId);
      }
    }
    const resolveAuthorizedConversation = async (conversationId) => {
      if (!conversationId || typeof conversationId !== "string" || !authenticatedUser?.id || !authenticatedUser.companyId) {
        return null;
      }
      const conv = await prisma.chatConversation.findFirst({
        where: { id: conversationId, project: { companyId: authenticatedUser.companyId } },
        select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true }
      });
      if (!conv) return null;
      if (conv.type === "DIRECT") {
        if (conv.user1Id !== authenticatedUser.id && conv.user2Id !== authenticatedUser.id) {
          return null;
        }
      } else {
        const hasAccess = await canAccessProjectChat(
          authenticatedUser.id,
          authenticatedUser.role,
          conv.projectId,
          authenticatedUser.companyId
        );
        if (!hasAccess) return null;
      }
      const participantIds = await getConversationParticipantIds(conv, authenticatedUser.companyId);
      const otherParticipantIds = participantIds.filter((id) => id !== authenticatedUser.id);
      return { conv, otherParticipantIds };
    };
    const handleTypingEvent = async (conversationId, isTyping) => {
      try {
        if (!authenticatedUser?.id || !conversationId) return;
        const resolved = await resolveAuthorizedConversation(conversationId);
        if (!resolved) return;
        const { conv, otherParticipantIds } = resolved;
        let socketMap = activeTypingBySocket.get(socket.id);
        if (isTyping) {
          if (!socketMap) {
            socketMap = /* @__PURE__ */ new Map();
            activeTypingBySocket.set(socket.id, socketMap);
          }
          socketMap.set(conv.id, { projectId: conv.projectId });
        } else if (socketMap) {
          socketMap.delete(conv.id);
          if (socketMap.size === 0) {
            activeTypingBySocket.delete(socket.id);
          }
        }
        const updatePayload = {
          conversationId: conv.id,
          projectId: conv.projectId,
          userId: authenticatedUser.id,
          userName: authenticatedUser.name || "Team Member",
          isTyping
        };
        for (const recipientId of otherParticipantIds) {
          emitToUser(recipientId, "chat:typing:update", updatePayload);
        }
      } catch (err) {
        console.error("[Socket] Typing event error:", err);
      }
    };
    socket.on("join:project", async (data, callback) => {
      try {
        const projectId = typeof data === "string" ? data : data?.projectId;
        if (!projectId || typeof projectId !== "string") {
          if (callback) callback({ error: "Project ID is required" });
          return;
        }
        const user = socket.data?.user;
        const userId = socket.data?.userId;
        if (!userId || !user?.id) {
          if (callback) callback({ error: "Unauthorized: Authentication required" });
          return;
        }
        const hasAccess = await canAccessProjectChat(userId, user.role, projectId);
        if (!hasAccess) {
          console.warn(`[Socket] Access denied: User ${user.name} (${userId}) cannot access project ${projectId}`);
          if (callback) callback({ error: "Unauthorized to join project room" });
          return;
        }
        socket.join(`project:${projectId}`);
        console.log(`[Socket] User ${user.name} (${userId}) successfully joined project:${projectId}`);
        if (callback) callback({ success: true, room: `project:${projectId}` });
      } catch (err) {
        console.error("[Socket] Failed to join project room:", err);
        if (callback) callback({ error: "Failed to join room" });
      }
    });
    socket.on("leave:project", (data) => {
      const projectId = typeof data === "string" ? data : data?.projectId;
      if (projectId && typeof projectId === "string") {
        socket.leave(`project:${projectId}`);
      }
    });
    socket.on("chat:typing:start", (payload) => {
      void handleTypingEvent(payload?.conversationId, true);
    });
    socket.on("chat:typing:stop", (payload) => {
      void handleTypingEvent(payload?.conversationId, false);
    });
    socket.on("typing:start", (payload) => {
      void handleTypingEvent(payload?.conversationId, true);
    });
    socket.on("typing:stop", (payload) => {
      void handleTypingEvent(payload?.conversationId, false);
    });
    socket.on("chat:message:delivered", async (payload) => {
      try {
        if (!authenticatedUser?.id || !payload?.conversationId) return;
        const resolved = await resolveAuthorizedConversation(payload.conversationId);
        if (!resolved) return;
        const now = await upsertDeliveryWatermark({
          projectId: resolved.conv.projectId,
          conversationId: resolved.conv.id,
          userId: authenticatedUser.id
        });
        emitReceiptUpdateToConversation({
          conversation: resolved.conv,
          userId: authenticatedUser.id,
          deliveredAt: now
        });
      } catch (err) {
        console.error("[Socket] chat:message:delivered error:", err);
      }
    });
    socket.on("chat:messages:read", async (payload) => {
      try {
        if (!authenticatedUser?.id || !payload?.conversationId) return;
        const resolved = await resolveAuthorizedConversation(payload.conversationId);
        if (!resolved) return;
        const now = /* @__PURE__ */ new Date();
        await prisma.chatReadState.upsert({
          where: {
            projectId_userId_conversationId: {
              projectId: resolved.conv.projectId,
              userId: authenticatedUser.id,
              conversationId: resolved.conv.id
            }
          },
          update: { lastDeliveredAt: now, lastReadAt: now },
          create: {
            projectId: resolved.conv.projectId,
            userId: authenticatedUser.id,
            conversationId: resolved.conv.id,
            lastDeliveredAt: now,
            lastReadAt: now
          }
        });
        emitReceiptUpdateToConversation({
          conversation: resolved.conv,
          userId: authenticatedUser.id,
          deliveredAt: now,
          readAt: now
        });
      } catch (err) {
        console.error("[Socket] chat:messages:read error:", err);
      }
    });
    const handleUserLeaveOrEndCall = (userId, callId, reason = "ended") => {
      const session = activeCalls.get(callId);
      if (!session) return;
      session.joinedUserIds.delete(userId);
      session.participantInfo.delete(userId);
      if (busyUsers.get(userId) === callId) {
        busyUsers.delete(userId);
      }
      const shouldTerminate = session.type === "direct" || session.joinedUserIds.size <= 1;
      if (shouldTerminate) {
        const involved = getAllInvolvedUserIds(session);
        cleanupCallSession(callId);
        for (const uid of involved) {
          emitToUser(uid, "call:ended", {
            callId,
            conversationId: session.conversationId,
            reason,
            endedBy: userId
          });
        }
      } else {
        const remainingParticipants = Array.from(session.participantInfo.values());
        for (const uid of session.joinedUserIds) {
          emitToUser(uid, "call:participant:left", {
            callId,
            conversationId: session.conversationId,
            userId,
            participants: remainingParticipants
          });
        }
      }
    };
    socket.on(
      "call:initiate",
      async (payload, callback) => {
        try {
          if (!authenticatedUser?.id || !authenticatedUser.companyId || !payload?.conversationId) {
            callback?.({ error: "Invalid call request" });
            return;
          }
          if (busyUsers.has(authenticatedUser.id)) {
            callback?.({ error: "You are already in an active call." });
            return;
          }
          const resolved = await resolveAuthorizedConversation(payload.conversationId);
          if (!resolved) {
            callback?.({ error: "Conversation not found or access denied." });
            return;
          }
          const { conv, otherParticipantIds } = resolved;
          const callType = conv.type === "DIRECT" ? "direct" : "group";
          if (callType === "direct") {
            const targetId = otherParticipantIds[0];
            if (!targetId) {
              callback?.({ error: "Recipient not found." });
              return;
            }
            if (busyUsers.has(targetId)) {
              socket.emit("call:busy", { conversationId: conv.id, targetUserId: targetId });
              callback?.({ error: "User is busy on another call.", busy: true });
              return;
            }
            if (!isUserOnline(targetId)) {
              socket.emit("call:unavailable", {
                conversationId: conv.id,
                message: "User is currently offline."
              });
              callback?.({ error: "User is currently offline.", offline: true });
              return;
            }
          } else if (otherParticipantIds.length === 0) {
            socket.emit("call:unavailable", {
              conversationId: conv.id,
              message: "No other members available in this group."
            });
            callback?.({ error: "No other members available in this group." });
            return;
          }
          let groupName;
          if (callType === "group") {
            const proj = await prisma.project.findUnique({
              where: { id: conv.projectId },
              select: { name: true }
            });
            groupName = proj?.name || "Group Discussion";
          }
          const callId = crypto4.randomUUID();
          const channelName = buildTenantChannelName(authenticatedUser.companyId, conv.id);
          const callerInfo = {
            id: authenticatedUser.id,
            name: authenticatedUser.name || "Team Member",
            uid: deriveAgoraUid(authenticatedUser.id)
          };
          const session = {
            callId,
            companyId: authenticatedUser.companyId,
            conversationId: conv.id,
            projectId: conv.projectId,
            type: callType,
            channelName,
            callerId: authenticatedUser.id,
            callerName: callerInfo.name,
            groupName,
            targetUserIds: otherParticipantIds,
            joinedUserIds: /* @__PURE__ */ new Set([authenticatedUser.id]),
            participantInfo: /* @__PURE__ */ new Map([[authenticatedUser.id, callerInfo]]),
            createdAt: Date.now()
          };
          session.timeoutHandle = setTimeout(() => {
            const live = activeCalls.get(callId);
            if (!live) return;
            if (live.joinedUserIds.size <= 1) {
              const involved = getAllInvolvedUserIds(live);
              cleanupCallSession(callId);
              for (const uid of involved) {
                emitToUser(uid, "call:missed", {
                  callId,
                  conversationId: live.conversationId
                });
              }
            }
          }, 35e3);
          activeCalls.set(callId, session);
          busyUsers.set(authenticatedUser.id, callId);
          const participants = Array.from(session.participantInfo.values());
          socket.emit("call:started", {
            callId,
            conversationId: conv.id,
            projectId: conv.projectId,
            type: callType,
            channelName,
            groupName,
            participants
          });
          callback?.({
            ok: true,
            callId,
            channelName,
            type: callType,
            groupName,
            participants
          });
          for (const targetId of otherParticipantIds) {
            emitToUser(targetId, "call:incoming", {
              callId,
              conversationId: conv.id,
              projectId: conv.projectId,
              type: callType,
              channelName,
              caller: { id: callerInfo.id, name: callerInfo.name },
              groupName
            });
          }
        } catch (err) {
          console.error("[Socket] call:initiate error:", err);
          callback?.({ error: "Failed to initiate call" });
        }
      }
    );
    socket.on("call:accept", async (payload, callback) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !authenticatedUser.companyId || !callId) {
          callback?.({ error: "Invalid call accept payload" });
          return;
        }
        const session = activeCalls.get(callId);
        if (!session || session.companyId !== authenticatedUser.companyId) {
          callback?.({ error: "Call has ended or is no longer available." });
          return;
        }
        if (!session.targetUserIds.includes(authenticatedUser.id)) {
          callback?.({ error: "You are not invited to this call." });
          return;
        }
        if (session.timeoutHandle) {
          clearTimeout(session.timeoutHandle);
          session.timeoutHandle = void 0;
        }
        const accepterInfo = {
          id: authenticatedUser.id,
          name: authenticatedUser.name || "Team Member",
          uid: deriveAgoraUid(authenticatedUser.id)
        };
        session.joinedUserIds.add(authenticatedUser.id);
        session.participantInfo.set(authenticatedUser.id, accepterInfo);
        busyUsers.set(authenticatedUser.id, callId);
        const participants = Array.from(session.participantInfo.values());
        emitToUser(authenticatedUser.id, "call:handled", {
          callId,
          action: "accepted"
        });
        for (const uid of session.joinedUserIds) {
          emitToUser(uid, "call:accepted", {
            callId,
            conversationId: session.conversationId,
            acceptedBy: accepterInfo,
            participants
          });
        }
        callback?.({
          ok: true,
          callId,
          conversationId: session.conversationId,
          projectId: session.projectId,
          type: session.type,
          channelName: session.channelName,
          groupName: session.groupName,
          participants
        });
      } catch (err) {
        console.error("[Socket] call:accept error:", err);
        callback?.({ error: "Failed to accept call" });
      }
    });
    socket.on("call:reject", (payload) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !callId) return;
        const session = activeCalls.get(callId);
        if (!session || session.companyId !== authenticatedUser.companyId) return;
        emitToUser(authenticatedUser.id, "call:handled", {
          callId,
          action: "rejected"
        });
        if (session.type === "direct" && session.joinedUserIds.size <= 1) {
          cleanupCallSession(callId);
          emitToUser(session.callerId, "call:rejected", {
            callId,
            conversationId: session.conversationId,
            rejectedBy: {
              id: authenticatedUser.id,
              name: authenticatedUser.name || "Team Member"
            }
          });
        }
      } catch (err) {
        console.error("[Socket] call:reject error:", err);
      }
    });
    socket.on("call:cancel", (payload) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !callId) return;
        const session = activeCalls.get(callId);
        if (!session || session.callerId !== authenticatedUser.id) return;
        const involved = getAllInvolvedUserIds(session);
        cleanupCallSession(callId);
        for (const uid of involved) {
          emitToUser(uid, "call:ended", {
            callId,
            conversationId: session.conversationId,
            reason: "cancelled",
            endedBy: authenticatedUser.id
          });
        }
      } catch (err) {
        console.error("[Socket] call:cancel error:", err);
      }
    });
    socket.on("call:end", (payload) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !callId) return;
        handleUserLeaveOrEndCall(authenticatedUser.id, callId, "ended");
      } catch (err) {
        console.error("[Socket] call:end error:", err);
      }
    });
    socket.on("disconnect", () => {
      const tracked = activeTypingBySocket.get(socket.id);
      if (tracked && tracked.size > 0) {
        for (const [convId] of tracked.entries()) {
          void handleTypingEvent(convId, false);
        }
      }
      activeTypingBySocket.delete(socket.id);
      if (authenticatedUserId) {
        const userRoom = io?.sockets.adapter.rooms.get(`user:${authenticatedUserId}`);
        const remaining = userRoom ? userRoom.size : 0;
        if (remaining === 0) {
          const activeCallId = busyUsers.get(authenticatedUserId);
          if (activeCallId) {
            handleUserLeaveOrEndCall(authenticatedUserId, activeCallId, "disconnected");
          }
        }
      }
    });
  });
  return io;
}
function getIO() {
  return io;
}
function emitToUser(userId, event, data) {
  if (io) {
    io.to(`user:${userId}`).emit(event, data);
  }
}
function emitToProject(projectId, event, data) {
  if (io) {
    const room = `project:${projectId}`;
    const socketsInRoom = io.sockets.adapter.rooms.get(room);
    const count = socketsInRoom ? socketsInRoom.size : 0;
    console.log(`[Socket] emitToProject -> room: ${room}, event: ${event}, subscribers: ${count}`);
    io.to(room).emit(event, data);
  } else {
    console.warn("[Socket] emitToProject called before io is initialized");
  }
}

// server/utils/rateLimiters.ts
import rateLimit from "express-rate-limit";
var globalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1e3,
  max: 1500,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === "/health" || req.originalUrl === "/api/health",
  message: { error: "Too many requests. Please try again later." }
});
var authLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1e3,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many login attempts. Please try again in 15 minutes." }
});
var otpResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1e3,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many verification or password reset requests. Please try again later." }
});
var inviteBulkLimiter = rateLimit({
  windowMs: 15 * 60 * 1e3,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many invite or bulk upload requests. Please try again later." }
});
var fileUploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1e3,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many file upload requests. Please try again later." }
});

// server/routes/auth.ts
init_prisma();
import { Router as Router2 } from "express";

// server/services/otpService.ts
import crypto5 from "crypto";
var OTP_EXPIRATION_MINUTES = 5;
var OTP_EXPIRATION_MS = OTP_EXPIRATION_MINUTES * 60 * 1e3;
var RESEND_COOLDOWN_SECONDS = 60;
var RESEND_COOLDOWN_MS = RESEND_COOLDOWN_SECONDS * 1e3;
var MAX_VERIFICATION_ATTEMPTS = 5;
var MAX_RESEND_COUNT = 5;
function generateOtp() {
  return crypto5.randomInt(1e5, 1e6).toString();
}
function getOtpExpiration() {
  return new Date(Date.now() + OTP_EXPIRATION_MS);
}
function hashOtp(otp, userId, purpose) {
  const salt = crypto5.randomBytes(16).toString("hex");
  const payload = `${userId}:${purpose}:${otp.trim()}`;
  const hash = crypto5.createHmac("sha256", salt).update(payload).digest("hex");
  return `${salt}:${hash}`;
}
function verifyOtp(submittedOtp, storedHash, userId, purpose) {
  if (!storedHash || !submittedOtp) return false;
  try {
    const [salt, expectedHash] = storedHash.split(":");
    if (!salt || !expectedHash) return false;
    const payload = `${userId}:${purpose}:${submittedOtp.trim()}`;
    const actualHash = crypto5.createHmac("sha256", salt).update(payload).digest("hex");
    const expectedBuffer = Buffer.from(expectedHash, "hex");
    const actualBuffer = Buffer.from(actualHash, "hex");
    if (expectedBuffer.length !== actualBuffer.length) return false;
    return crypto5.timingSafeEqual(expectedBuffer, actualBuffer);
  } catch {
    return false;
  }
}
function parseVerificationChallenge(stored) {
  if (!stored) return null;
  if (stored.startsWith("{")) {
    try {
      const parsed = JSON.parse(stored);
      return {
        codeHash: typeof parsed.codeHash === "string" ? parsed.codeHash : null,
        purpose: parsed.purpose === "PASSWORD_RESET" ? "PASSWORD_RESET" : "ACCOUNT_VERIFICATION",
        attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
        maxAttempts: typeof parsed.maxAttempts === "number" ? parsed.maxAttempts : MAX_VERIFICATION_ATTEMPTS,
        resendCount: typeof parsed.resendCount === "number" ? parsed.resendCount : 1,
        maxResends: typeof parsed.maxResends === "number" ? parsed.maxResends : MAX_RESEND_COUNT,
        lastSentAt: typeof parsed.lastSentAt === "string" ? parsed.lastSentAt : null,
        isEmailVerified: Boolean(parsed.isEmailVerified),
        verifiedAt: typeof parsed.verifiedAt === "string" ? parsed.verifiedAt : null
      };
    } catch {
      return null;
    }
  }
  if (stored.includes(":")) {
    return {
      codeHash: stored,
      purpose: "ACCOUNT_VERIFICATION",
      attempts: 0,
      maxAttempts: MAX_VERIFICATION_ATTEMPTS,
      resendCount: 1,
      maxResends: MAX_RESEND_COUNT,
      lastSentAt: null,
      isEmailVerified: false,
      verifiedAt: null
    };
  }
  return null;
}
function serializeVerificationChallenge(data) {
  return JSON.stringify(data);
}
function createVerificationChallenge(params) {
  const { code, userId, purpose, previous } = params;
  const expiry = getOtpExpiration();
  const codeHash = hashOtp(code, userId, purpose);
  const challenge = {
    codeHash,
    purpose,
    attempts: 0,
    maxAttempts: MAX_VERIFICATION_ATTEMPTS,
    resendCount: (previous?.resendCount || 0) + 1,
    maxResends: MAX_RESEND_COUNT,
    lastSentAt: (/* @__PURE__ */ new Date()).toISOString(),
    isEmailVerified: false,
    verifiedAt: null
  };
  return {
    challenge,
    serialized: serializeVerificationChallenge(challenge),
    expiry
  };
}
function consumeVerificationChallenge(challenge) {
  const consumed = {
    ...challenge,
    codeHash: null,
    // Consumed: cannot be replayed or reused
    attempts: 0,
    isEmailVerified: true,
    verifiedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  return {
    challenge: consumed,
    serialized: serializeVerificationChallenge(consumed)
  };
}
function recordFailedAttempt(challenge) {
  const newAttempts = challenge.attempts + 1;
  const isLocked = newAttempts >= challenge.maxAttempts;
  const remainingAttempts = Math.max(0, challenge.maxAttempts - newAttempts);
  const updated = {
    ...challenge,
    attempts: newAttempts,
    // If locked, invalidate code immediately
    codeHash: isLocked ? null : challenge.codeHash
  };
  return {
    challenge: updated,
    serialized: serializeVerificationChallenge(updated),
    isLocked,
    remainingAttempts
  };
}
function checkResendCooldown(challenge) {
  if (!challenge?.lastSentAt) {
    return { allowed: true, remainingSeconds: 0 };
  }
  const elapsedMs = Date.now() - new Date(challenge.lastSentAt).getTime();
  if (elapsedMs < RESEND_COOLDOWN_MS) {
    const remainingSeconds = Math.ceil((RESEND_COOLDOWN_MS - elapsedMs) / 1e3);
    return { allowed: false, remainingSeconds };
  }
  return { allowed: true, remainingSeconds: 0 };
}

// server/services/emailService.ts
import nodemailer from "nodemailer";
function escapeHtml(val) {
  if (!val) return "";
  return String(val).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function getTransporter() {
  const host = process.env.SMTP_HOST?.trim();
  const user = process.env.SMTP_USER?.trim();
  const pass = process.env.SMTP_PASS?.trim();
  const missing = [];
  if (!host) missing.push("SMTP_HOST");
  if (!user) missing.push("SMTP_USER");
  if (!pass) missing.push("SMTP_PASS");
  if (missing.length > 0) {
    console.error("[EmailService] Missing SMTP env vars:", missing);
    return null;
  }
  const parsedPort = parseInt(process.env.SMTP_PORT?.trim() || "587", 10);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 ? parsedPort : 587;
  const secure = port === 465 ? true : port === 587 ? false : process.env.SMTP_SECURE?.trim() === "true" || process.env.SMTP_SECURE?.trim() === "1";
  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: 1e4,
    greetingTimeout: 1e4,
    socketTimeout: 15e3
  });
}
function getFromAddress() {
  return process.env.EMAIL_FROM?.trim() || "PugArch Project Management <no-reply@pugarch.internal>";
}
function getAppTimeZone() {
  return process.env.APP_TIMEZONE?.trim() || "Asia/Kolkata";
}
async function deliverMail(params) {
  const transporter = getTransporter();
  if (!transporter) {
    return { delivered: false, unconfigured: true };
  }
  const from = getFromAddress();
  try {
    const info = await transporter.sendMail({
      from,
      to: params.to,
      subject: params.subject,
      text: params.text,
      html: params.html
    });
    console.info("[EmailService] Sent:", {
      to: params.to,
      subject: params.subject,
      messageId: info.messageId
    });
    return { delivered: true };
  } catch (err) {
    console.error("[EmailService] Failed:", {
      to: params.to,
      subject: params.subject,
      code: err?.code,
      responseCode: err?.responseCode,
      command: err?.command,
      message: err?.message
    });
    return { delivered: false };
  }
}
async function sendVerificationOtpEmail(params) {
  const { to, name, otp } = params;
  const from = getFromAddress();
  const transporter = getTransporter();
  const subject = `${otp} is your PugArch account verification code`;
  const text = `
Hello ${name || "Team Member"},

Your 6-digit identity verification code is: ${otp}

This code will expire in 5 minutes.

To complete your account registration, enter this verification code on the PugArch activation screen.

If you did not request this verification code, please ignore this email or notify your system administrator.

\u2014
PugArch Projects Cloud
Enterprise Architecture & Access Control
`.trim();
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Account Verification Code</title>
</head>
<body style="margin: 0; padding: 0; background-color: #FBF9F4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #231E1B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #FBF9F4; padding: 40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width: 540px; background-color: #FFFFFF; border: 1px solid #E8E2D5; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 20px rgba(35, 30, 27, 0.05);">
          <!-- Brand Header -->
          <tr>
            <td style="background-color: #231E1B; padding: 28px 32px; text-align: left;">
              <span style="font-family: Georgia, serif; font-size: 20px; font-weight: bold; color: #FFFFFF; letter-spacing: 0.5px;">
                PugArch &mdash; <span style="color: #E28C68;">Projects</span>
              </span>
              <div style="font-size: 11px; color: #A49C90; margin-top: 4px; text-transform: uppercase; letter-spacing: 1px;">
                Enterprise Identity Verification
              </div>
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td style="padding: 36px 32px;">
              <h1 style="font-size: 18px; font-weight: 700; color: #231E1B; margin: 0 0 16px 0; letter-spacing: -0.2px;">
                Verify Your Pre-Registered Account
              </h1>
              <p style="font-size: 14px; line-height: 22px; color: #5A524A; margin: 0 0 24px 0;">
                Hello <strong>${name || "Team Member"}</strong>,<br>
                Your organization has pre-registered your work account. Use the one-time verification code below to verify your identity and set up your workspace password.
              </p>

              <!-- OTP Callout Box -->
              <div style="background-color: #FAF7F0; border: 1px solid #DDD6C8; border-radius: 14px; padding: 20px 24px; text-align: center; margin: 24px 0;">
                <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; color: #70685F; letter-spacing: 1.5px; margin-bottom: 8px;">
                  Your 6-Digit Verification Code
                </div>
                <div style="font-family: 'Courier New', Courier, monospace; font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #C85A32; line-height: 1.2;">
                  ${otp}
                </div>
                <div style="font-size: 11px; color: #8F867A; margin-top: 8px;">
                  &bull; Valid for <strong>5 minutes</strong> &bull;
                </div>
              </div>

              <!-- Security Information -->
              <p style="font-size: 12px; line-height: 18px; color: #70685F; margin: 0 0 16px 0;">
                Enter this code on the activation screen to complete verification. For security purposes, this code is strictly single-use and will expire in 5 minutes.
              </p>
              <p style="font-size: 11px; line-height: 16px; color: #A49C90; margin: 0;">
                If you did not request this verification code, please ignore this email or alert your system administrator immediately.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: #F8F5EE; padding: 20px 32px; border-top: 1px solid #EDE7DC; text-align: center;">
              <p style="font-size: 11px; color: #8F867A; margin: 0;">
                End-to-End Enterprise Access Control &bull; PugArch Cloud
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`.trim();
  const result = await deliverMail({ to, subject, text, html });
  if (result.delivered) {
    return { delivered: true };
  }
  if (result.unconfigured && process.env.NODE_ENV !== "production") {
    console.log(`
======================================================`);
    console.log(`[EmailService DEV] Simulated verification email to: ${to}`);
    console.log(`[EmailService DEV] OTP Code: ${otp} (Expires in 5 minutes)`);
    console.log(`======================================================
`);
    return { delivered: true, mockLogged: true };
  }
  return { delivered: false };
}
async function sendPasswordResetOtpEmail(params) {
  const { to, name, otp } = params;
  const from = getFromAddress();
  const transporter = getTransporter();
  const subject = `${otp} is your PugArch password recovery code`;
  const text = `
Hello ${name || "Team Member"},

Your 6-digit password recovery code is: ${otp}

This code will expire in 5 minutes.

Use this code on the password reset screen to securely create a new password.

If you did not request a password recovery code, please notify your administrator immediately.

\u2014
PugArch Projects Cloud
Enterprise Architecture & Access Control
`.trim();
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Password Recovery Code</title>
</head>
<body style="margin: 0; padding: 0; background-color: #FBF9F4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #231E1B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #FBF9F4; padding: 40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width: 540px; background-color: #FFFFFF; border: 1px solid #E8E2D5; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 20px rgba(35, 30, 27, 0.05);">
          <!-- Brand Header -->
          <tr>
            <td style="background-color: #231E1B; padding: 28px 32px; text-align: left;">
              <span style="font-family: Georgia, serif; font-size: 20px; font-weight: bold; color: #FFFFFF; letter-spacing: 0.5px;">
                PugArch &mdash; <span style="color: #E28C68;">Projects</span>
              </span>
              <div style="font-size: 11px; color: #A49C90; margin-top: 4px; text-transform: uppercase; letter-spacing: 1px;">
                Password Recovery Authorization
              </div>
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td style="padding: 36px 32px;">
              <h1 style="font-size: 18px; font-weight: 700; color: #231E1B; margin: 0 0 16px 0; letter-spacing: -0.2px;">
                Reset Your Workspace Password
              </h1>
              <p style="font-size: 14px; line-height: 22px; color: #5A524A; margin: 0 0 24px 0;">
                Hello <strong>${name || "Team Member"}</strong>,<br>
                We received a request to reset your password. Use the 6-digit recovery code below to proceed.
              </p>

              <!-- OTP Callout Box -->
              <div style="background-color: #FAF7F0; border: 1px solid #DDD6C8; border-radius: 14px; padding: 20px 24px; text-align: center; margin: 24px 0;">
                <div style="font-size: 11px; font-weight: 600; text-transform: uppercase; color: #70685F; letter-spacing: 1.5px; margin-bottom: 8px;">
                  Your 6-Digit Recovery Code
                </div>
                <div style="font-family: 'Courier New', Courier, monospace; font-size: 36px; font-weight: 800; letter-spacing: 8px; color: #C85A32; line-height: 1.2;">
                  ${otp}
                </div>
                <div style="font-size: 11px; color: #8F867A; margin-top: 8px;">
                  &bull; Valid for <strong>5 minutes</strong> &bull;
                </div>
              </div>

              <p style="font-size: 12px; line-height: 18px; color: #70685F; margin: 0 0 16px 0;">
                For your security, this recovery code is strictly single-use and will expire in 5 minutes.
              </p>
              <p style="font-size: 11px; line-height: 16px; color: #A49C90; margin: 0;">
                If you did not request this recovery code, someone may have entered your identifier by mistake. No changes have been made to your account.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: #F8F5EE; padding: 20px 32px; border-top: 1px solid #EDE7DC; text-align: center;">
              <p style="font-size: 11px; color: #8F867A; margin: 0;">
                End-to-End Enterprise Access Control &bull; PugArch Cloud
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`.trim();
  const result = await deliverMail({ to, subject, text, html });
  if (result.delivered) {
    return { delivered: true };
  }
  if (result.unconfigured && process.env.NODE_ENV !== "production") {
    console.log(`
======================================================`);
    console.log(`[EmailService DEV] Simulated password recovery email to: ${to}`);
    console.log(`[EmailService DEV] Recovery Code: ${otp} (Expires in 5 minutes)`);
    console.log(`======================================================
`);
    return { delivered: true, mockLogged: true };
  }
  return { delivered: false };
}
function resolvePortalUrl(req, bodyPortalUrl) {
  const candidates = [];
  if (bodyPortalUrl && typeof bodyPortalUrl === "string") {
    candidates.push(bodyPortalUrl);
  }
  const origin = req?.get?.("origin") || req?.headers?.origin;
  if (origin && typeof origin === "string") {
    candidates.push(origin);
  }
  const referer = req?.get?.("referer") || req?.headers?.referer;
  if (referer && typeof referer === "string") {
    candidates.push(referer);
  }
  for (const raw of candidates) {
    try {
      const parsed = new URL(raw.trim());
      if (isAllowedOrigin(parsed.origin)) {
        return parsed.origin;
      }
    } catch {
    }
  }
  return getDefaultPortalUrl();
}
async function sendPreRegistrationEmail(params) {
  const { to, name, phone, role, department, portalUrl } = params;
  const from = getFromAddress();
  const transporter = getTransporter();
  const baseUrl = resolvePortalUrl(void 0, portalUrl);
  const signupLink = `${baseUrl}/signup?email=${encodeURIComponent(to)}&phone=${encodeURIComponent(phone)}`;
  const safeSignupLink = escapeHtml(signupLink);
  const safeRole = escapeHtml(role || "Employee");
  const safeDepartment = escapeHtml(department || "Operations");
  const safeTo = escapeHtml(to);
  const safePhone = escapeHtml(phone);
  const subject = `Welcome to PugArch \u2014 You have been registered on the workspace portal`;
  const text = `
Hello ${name || "Team Member"},

Your organization has registered your account on the PugArch Projects portal.

Your Pre-Registered Details:
\u2022 Portal: PugArch Projects
\u2022 Assigned Role: ${role || "Employee"}
\u2022 Department: ${department || "Operations"}
\u2022 Pre-Registered Email: ${to}
\u2022 Pre-Registered Mobile: ${phone}

To complete your account registration and set up your password, visit the portal link below:
${signupLink}

Follow the on-screen steps to verify your identity with a one-time verification code and activate your account.

\u2014
PugArch Projects Cloud
Enterprise Architecture & Access Control
`.trim();
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Welcome to PugArch</title>
</head>
<body style="margin: 0; padding: 0; background-color: #FBF9F4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #231E1B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #FBF9F4; padding: 40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width: 560px; background-color: #FFFFFF; border: 1px solid #E8E2D5; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 20px rgba(35, 30, 27, 0.05);">
          <!-- Brand Header -->
          <tr>
            <td style="background-color: #231E1B; padding: 28px 32px; text-align: left;">
              <span style="font-family: Georgia, serif; font-size: 22px; font-weight: bold; color: #FFFFFF; letter-spacing: 0.5px;">
                PugArch &mdash; <span style="color: #E28C68;">Projects</span>
              </span>
              <div style="font-size: 11px; color: #A49C90; margin-top: 4px; text-transform: uppercase; letter-spacing: 1px;">
                Enterprise Workspace Invitation
              </div>
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td style="padding: 36px 32px;">
              <h1 style="font-size: 20px; font-weight: 700; color: #231E1B; margin: 0 0 16px 0; letter-spacing: -0.3px;">
                Welcome to PugArch, ${name || "Team Member"}!
              </h1>
              <p style="font-size: 14px; line-height: 22px; color: #5A524A; margin: 0 0 24px 0;">
                Your organization has pre-registered your work account on the <strong>PugArch Projects</strong> portal. You can now complete your activation and set up your workspace password.
              </p>

              <!-- Account Details Card -->
              <div style="background-color: #FAF7F0; border: 1px solid #DDD6C8; border-radius: 14px; padding: 20px 24px; margin: 24px 0;">
                <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #70685F; letter-spacing: 1.2px; margin-bottom: 14px; border-bottom: 1px solid #E8E2D5; padding-bottom: 8px;">
                  Your Pre-Registered Details
                </div>
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="font-size: 13px; line-height: 22px;">
                  <tr>
                    <td style="color: #8F867A; width: 140px; padding: 4px 0;">Assigned Role:</td>
                    <td style="color: #231E1B; font-weight: 600; padding: 4px 0;">${safeRole}</td>
                  </tr>
                  <tr>
                    <td style="color: #8F867A; padding: 4px 0;">Department:</td>
                    <td style="color: #231E1B; font-weight: 600; padding: 4px 0;">${safeDepartment}</td>
                  </tr>
                  <tr>
                    <td style="color: #8F867A; padding: 4px 0;">Registered Email:</td>
                    <td style="color: #231E1B; font-weight: 600; padding: 4px 0;">${safeTo}</td>
                  </tr>
                  <tr>
                    <td style="color: #8F867A; padding: 4px 0;">Registered Phone:</td>
                    <td style="color: #231E1B; font-weight: 600; padding: 4px 0;">${safePhone}</td>
                  </tr>
                </table>
              </div>

              <!-- CTA Button -->
              <div style="text-align: center; margin: 32px 0 24px 0;">
                <a href="${safeSignupLink}" target="_blank" style="display: inline-block; background-color: #C85A32; color: #FFFFFF; font-size: 14px; font-weight: 600; text-decoration: none; padding: 14px 32px; border-radius: 12px; box-shadow: 0 4px 12px rgba(200, 90, 50, 0.25);">
                  Activate Account &amp; Set Password &rarr;
                </a>
              </div>

              <div style="background-color: #F8F5EE; border-radius: 10px; padding: 12px 16px; margin-top: 20px; font-size: 12px; color: #70685F; line-height: 18px;">
                <strong>Next Step:</strong> When prompted on the activation screen, verify your email with a one-time security code to finalize your password.
              </div>

              <p style="font-size: 11px; line-height: 16px; color: #A49C90; margin: 24px 0 0 0; word-break: break-all;">
                Direct Link: <a href="${safeSignupLink}" style="color: #C85A32; text-decoration: underline;">${safeSignupLink}</a>
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: #F8F5EE; padding: 20px 32px; border-top: 1px solid #EDE7DC; text-align: center;">
              <p style="font-size: 11px; color: #8F867A; margin: 0;">
                End-to-End Enterprise Access Control &bull; PugArch Projects Cloud
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`.trim();
  const result = await deliverMail({ to, subject, text, html });
  if (result.delivered) {
    return { delivered: true };
  }
  if (result.unconfigured && process.env.NODE_ENV !== "production") {
    console.log(`
======================================================`);
    console.log(`[EmailService DEV] Simulated pre-registration email to: ${to}`);
    console.log(`[EmailService DEV] Signup URL: ${signupLink}`);
    console.log(`======================================================
`);
    return { delivered: true, mockLogged: true };
  }
  return { delivered: false };
}
async function sendLeaveRequestEmail(params) {
  const {
    to,
    recipientName,
    requesterName,
    requesterRole,
    leaveType,
    dayType,
    startDate,
    endDate,
    submissionDate,
    status,
    viewLink
  } = params;
  const from = getFromAddress();
  const transporter = getTransporter();
  const subject = `[PugArch] New Leave Request Submitted: ${requesterName} (${leaveType})`;
  const text = `
Hello ${recipientName || "Team Leader"},

A new leave request has been submitted by ${requesterName} (${requesterRole}) and is pending review.

Request Details:
- Requester: ${requesterName} (${requesterRole})
- Leave Type: ${leaveType} (${dayType})
- Dates: ${startDate}${endDate && endDate !== startDate ? ` \u2013 ${endDate}` : ""}
- Submitted: ${submissionDate}
- Approval Status: ${status}

Review this request in your dashboard:
${viewLink}

\u2014
PugArch Cloud Operations
Organizational Hierarchy & Leave Management
`.trim();
  const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>New Leave Request Submitted</title>
</head>
<body style="margin: 0; padding: 0; background-color: #FBF9F4; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #231E1B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color: #FBF9F4; padding: 40px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width: 560px; background-color: #FFFFFF; border: 1px solid #E8E2D5; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 20px rgba(35, 30, 27, 0.05);">
          <!-- Brand Header -->
          <tr>
            <td style="background-color: #231E1B; padding: 26px 32px; text-align: left;">
              <span style="font-family: Georgia, serif; font-size: 20px; font-weight: bold; color: #FFFFFF; letter-spacing: 0.5px;">
                PugArch &mdash; <span style="color: #E28C68;">Operations</span>
              </span>
              <div style="font-size: 11px; color: #A49C90; margin-top: 4px; text-transform: uppercase; letter-spacing: 1px;">
                Leave Management Notification
              </div>
            </td>
          </tr>

          <!-- Main Content -->
          <tr>
            <td style="padding: 32px 32px 24px 32px;">
              <h1 style="font-size: 18px; font-weight: 700; color: #231E1B; margin: 0 0 12px 0; letter-spacing: -0.2px;">
                New Leave Request Pending Review
              </h1>
              <p style="font-size: 14px; line-height: 22px; color: #5A524A; margin: 0 0 20px 0;">
                Hello <strong>${recipientName || "Team Leader"}</strong>,<br>
                A new leave request has been submitted by <strong>${requesterName}</strong> (${requesterRole}) and is awaiting review in accordance with organizational hierarchy rules.
              </p>

              <!-- Leave Details Box -->
              <table role="presentation" width="100%" style="background-color: #FAF7F0; border: 1px solid #DDD6C8; border-radius: 14px; margin: 20px 0; border-collapse: separate; border-spacing: 0;">
                <tr>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 12px; color: #70685F; width: 36%; font-weight: 600;">
                    Requester:
                  </td>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 13px; color: #231E1B; font-weight: bold;">
                    ${requesterName} <span style="font-size: 11px; color: #70685F; font-weight: normal;">(${requesterRole})</span>
                  </td>
                </tr>
                <tr>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 12px; color: #70685F; font-weight: 600;">
                    Leave Type:
                  </td>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 13px; color: #231E1B; font-weight: 600;">
                    ${leaveType} <span style="font-size: 11px; color: #70685F; font-weight: normal;">&bull; ${dayType}</span>
                  </td>
                </tr>
                <tr>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 12px; color: #70685F; font-weight: 600;">
                    Requested Dates:
                  </td>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 13px; color: #231E1B;">
                    <strong>${startDate}</strong>${endDate && endDate !== startDate ? ` &ndash; <strong>${endDate}</strong>` : ""}
                  </td>
                </tr>
                <tr>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 12px; color: #70685F; font-weight: 600;">
                    Submitted:
                  </td>
                  <td style="padding: 12px 16px; border-bottom: 1px solid #E8E2D5; font-size: 12px; color: #5A524A;">
                    ${submissionDate}
                  </td>
                </tr>
                <tr>
                  <td style="padding: 12px 16px; font-size: 12px; color: #70685F; font-weight: 600;">
                    Approval Status:
                  </td>
                  <td style="padding: 12px 16px; font-size: 12px;">
                    <span style="display: inline-block; padding: 3px 10px; border-radius: 12px; font-weight: 700; font-size: 11px; background-color: #F2EDE2; color: #70685F; border: 1px solid #DDD6C8;">
                      ${status}
                    </span>
                  </td>
                </tr>
              </table>

              <!-- Call to Action Button -->
              <div style="text-align: center; margin: 26px 0 16px 0;">
                <a href="${viewLink}" style="display: inline-block; background-color: #C85A32; color: #FFFFFF; text-decoration: none; font-size: 13px; font-weight: 600; padding: 12px 28px; border-radius: 9999px; box-shadow: 0 2px 6px rgba(200, 90, 50, 0.25);">
                  Review Request in Dashboard &rarr;
                </a>
              </div>

              <!-- Privacy Notice -->
              <p style="font-size: 11px; line-height: 16px; color: #8F867A; margin: 20px 0 0 0; text-align: center;">
                Confidential employee details and private notes are safeguarded in accordance with organization privacy rules and can only be accessed through the secure portal by authorized personnel.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background-color: #F8F5EE; padding: 18px 32px; border-top: 1px solid #EDE7DC; text-align: center;">
              <p style="font-size: 11px; color: #8F867A; margin: 0;">
                Organizational Hierarchy &amp; Leave Management &bull; PugArch Cloud
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>
`.trim();
  const result = await deliverMail({ to, subject, text, html });
  if (result.delivered) {
    return { delivered: true };
  }
  if (result.unconfigured && process.env.NODE_ENV !== "production") {
    console.log(`
======================================================`);
    console.log(`[EmailService DEV] Simulated leave request email to: ${to} (${recipientName})`);
    console.log(`[EmailService DEV] Requester: ${requesterName} (${requesterRole})`);
    console.log(`[EmailService DEV] Dates: ${startDate} to ${endDate} | Type: ${leaveType} (${dayType})`);
    console.log(`======================================================
`);
    return { delivered: true, mockLogged: true };
  }
  return { delivered: false };
}
async function dispatchLeaveSubmissionEmails(params) {
  const {
    requesterId,
    requesterName,
    requesterRole,
    leaveType,
    dayType,
    startDate,
    endDate,
    submissionDate,
    status
  } = params;
  const { resolveLeaveNotificationRecipients: resolveLeaveNotificationRecipients2 } = await Promise.resolve().then(() => (init_authorizationService(), authorizationService_exports));
  const recipients = await resolveLeaveNotificationRecipients2(requesterId);
  const timeZone = getAppTimeZone();
  const fmtDate = (d) => {
    const date = typeof d === "string" ? new Date(d) : d;
    return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone });
  };
  const fmtSubmission = (d) => {
    const date = typeof d === "string" ? new Date(d) : d;
    return date.toLocaleDateString("en-GB", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone
    });
  };
  const appBaseUrl = resolvePortalUrl();
  const viewLink = `${appBaseUrl}/dashboard`;
  const startDateStr = fmtDate(startDate);
  const endDateStr = fmtDate(endDate);
  const submissionDateStr = fmtSubmission(submissionDate);
  let delivered = 0;
  const errors = [];
  for (const recipient of recipients) {
    try {
      await sendLeaveRequestEmail({
        to: recipient.email,
        recipientName: recipient.name,
        recipientRole: recipient.role,
        requesterName,
        requesterRole,
        leaveType,
        dayType,
        startDate: startDateStr,
        endDate: endDateStr,
        submissionDate: submissionDateStr,
        status,
        viewLink
      });
      delivered++;
    } catch (err) {
      console.error(`[EmailService] Delivery error for recipient ${recipient.email}:`, err.message || err);
      errors.push(`${recipient.email}: ${err.message || "Delivery error"}`);
    }
  }
  return {
    attempted: recipients.length,
    delivered,
    recipients,
    errors
  };
}
async function sendTaskAssignmentEmail(params) {
  const isStandalone = Boolean(params.isGeneralTask || !params.projectName);
  try {
    const {
      to,
      assigneeName,
      assignerName,
      projectName,
      category,
      description,
      ctaPath,
      taskTitle,
      priority,
      plannedStart,
      plannedEnd,
      plannedHours,
      frequency = "ONE_TIME",
      dailyHours
    } = params;
    const portalUrl = resolvePortalUrl();
    const contextLabel = projectName ? projectName : category ? `General Tasks \u2014 ${category}` : "General Tasks";
    const targetPath = ctaPath || (isStandalone ? "/general-tasks" : "/projects");
    const ctaUrl = `${portalUrl}${targetPath.startsWith("/") ? targetPath : `/${targetPath}`}`;
    const ctaLabel = isStandalone ? "Open General Tasks" : "Open PugArch Projects";
    const timeZone = getAppTimeZone();
    const fmtDate = (d) => new Date(d).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      timeZone
    });
    const startStr = fmtDate(plannedStart);
    const endStr = fmtDate(plannedEnd);
    const scheduleLabel = frequency === "DAILY" && dailyHours ? `Daily (${dailyHours} hrs/day, ${plannedHours} hrs total)` : frequency === "WEEKLY" ? `Weekly (${plannedHours} hrs planned)` : `One-time (${plannedHours} hrs planned)`;
    const subject = isStandalone ? `New General Task Assigned: ${taskTitle} (${contextLabel})` : `New Task Assigned: ${taskTitle} (${contextLabel})`;
    const text = `
Hello ${assigneeName || "Team Member"},

${assignerName} has assigned you a new ${isStandalone ? "general task" : "task"} in "${contextLabel}":

Task: ${taskTitle}${description ? `
Description: ${description}` : ""}${isStandalone && category ? `
Category: ${category}` : ""}
Priority: ${priority}
Schedule: ${startStr} to ${endStr}
Effort: ${scheduleLabel}

View your tasks on PugArch: ${ctaUrl}

\u2014
PugArch Projects Cloud
`.trim();
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background-color:#F7F4ED;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#231E1B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F7F4ED;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border-radius:20px;border:1px solid #EAE3D5;overflow:hidden;">
          <tr>
            <td style="padding:24px 28px;border-bottom:1px solid #F0EAE0;background-color:#FBF9F4;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#C85A32;">${isStandalone ? "General Task Assignment" : "Task Assignment"}</div>
              <h1 style="margin:6px 0 0;font-size:20px;line-height:1.3;color:#231E1B;">${taskTitle}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 28px;font-size:14px;line-height:1.6;color:#4B443D;">
              <p style="margin:0 0 16px;">Hello <strong>${assigneeName || "Team Member"}</strong>,</p>
              <p style="margin:0 0 16px;"><strong>${assignerName}</strong> assigned you a ${isStandalone ? "general task" : "task"} in <strong>${contextLabel}</strong>.</p>${description ? `<p style="margin:0 0 16px;font-size:13px;color:#5D554D;">${description}</p>` : ""}
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#FAF8F4;border:1px solid #EBE4D5;border-radius:12px;padding:14px 16px;margin-bottom:20px;font-size:13px;">
                ${isStandalone && category ? `<tr><td style="padding:4px 0;color:#70675D;width:110px;">Category</td><td style="padding:4px 0;font-weight:600;color:#231E1B;">${category}</td></tr>` : ""}
                <tr><td style="padding:4px 0;color:#70675D;width:110px;">Priority</td><td style="padding:4px 0;font-weight:600;color:#231E1B;">${priority}</td></tr>
                <tr><td style="padding:4px 0;color:#70675D;">Dates</td><td style="padding:4px 0;font-weight:600;color:#231E1B;">${startStr} \u2013 ${endStr}</td></tr>
                <tr><td style="padding:4px 0;color:#70675D;">Effort</td><td style="padding:4px 0;font-weight:600;color:#231E1B;">${scheduleLabel}</td></tr>
              </table>
              <a href="${ctaUrl}" style="display:inline-block;padding:10px 20px;background-color:#C85A32;color:#FFFFFF;text-decoration:none;border-radius:999px;font-size:13px;font-weight:600;">${ctaLabel}</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
    const result = await deliverMail({ to, subject, text, html });
    if (!result.delivered && !result.unconfigured && isStandalone) {
      console.error("[GeneralTask Email Failed]", { to, taskTitle });
    }
    return { delivered: result.delivered, mockLogged: result.unconfigured };
  } catch (err) {
    console.error(
      isStandalone ? "[GeneralTask Email Failed]" : "[EmailService] Failed to send task assignment email:",
      err?.message || err
    );
    return { delivered: false };
  }
}
async function sendReminderEmail(params) {
  try {
    const { to, userName, title, description, remindAt } = params;
    const portalUrl = resolvePortalUrl();
    const formattedTime = new Date(remindAt).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: getAppTimeZone(),
      timeZoneName: "short"
    });
    const subject = `Reminder: ${title}`;
    const text = [
      `Hello ${userName || "Team Member"},`,
      "",
      `This is your scheduled reminder: ${title}`,
      description ? `Details: ${description}` : "",
      `Scheduled for: ${formattedTime}`,
      "",
      `Open PugArch Calendar: ${portalUrl}/calendar`
    ].filter(Boolean).join("\n");
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background-color:#F7F4ED;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#231E1B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F7F4ED;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border-radius:20px;border:1px solid #EAE3D5;overflow:hidden;">
          <tr>
            <td style="padding:24px 28px;border-bottom:1px solid #F0EAE0;background-color:#FBF9F4;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#C85A32;">Personal Reminder</div>
              <h1 style="margin:6px 0 0;font-size:20px;line-height:1.3;color:#231E1B;">${title}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 28px;font-size:14px;line-height:1.6;color:#4B443D;">
              <p style="margin:0 0 14px;">Hello <strong>${userName || "Team Member"}</strong>,</p>
              ${description ? `<p style="margin:0 0 16px;padding:12px 14px;background-color:#FAF8F4;border:1px solid #EBE4D5;border-radius:12px;font-size:13px;">${description}</p>` : ""}
              <p style="margin:0 0 20px;font-size:13px;color:#70675D;">Scheduled time: <strong style="color:#231E1B;">${formattedTime}</strong></p>
              <a href="${portalUrl}/calendar" style="display:inline-block;padding:10px 20px;background-color:#C85A32;color:#FFFFFF;text-decoration:none;border-radius:999px;font-size:13px;font-weight:600;">Open Calendar</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
    const result = await deliverMail({ to, subject, text, html });
    return result.delivered;
  } catch (err) {
    console.error("[EmailService] Failed to send reminder email:", err?.message || err);
    return false;
  }
}
async function sendIssueWorkflowEmail(params) {
  try {
    const {
      to,
      recipientName,
      actorName,
      projectName,
      projectId,
      issueTitle,
      severity,
      action,
      note
    } = params;
    const portalUrl = resolvePortalUrl();
    const issueUrl = `${portalUrl}/projects/${projectId}?tab=issues`;
    const isResolved = action === "MARK_RESOLVED";
    const eyebrow = isResolved ? "Issue Resolution \u2014 Verification Required" : "Issue Reopened \u2014 Action Required";
    const subject = isResolved ? `Issue Marked Resolved \u2014 Please Verify: ${issueTitle} (${projectName})` : `Issue Still Not Resolved \u2014 Reassigned: ${issueTitle} (${projectName})`;
    const headline = isResolved ? `<strong>${actorName}</strong> marked <strong>"${issueTitle}"</strong> as resolved in <strong>${projectName}</strong>. Please verify and close the issue.` : `<strong>${actorName}</strong> reopened <strong>"${issueTitle}"</strong> in <strong>${projectName}</strong>${note ? `: "${note}"` : " \u2014 still not resolved."}`;
    const text = [
      `Hello ${recipientName || "Team Member"},`,
      "",
      isResolved ? `${actorName} marked "${issueTitle}" as resolved in "${projectName}". Please verify and close the issue.` : `${actorName} reopened "${issueTitle}" in "${projectName}"${note ? `: ${note}` : " \u2014 still not resolved."}`,
      `Severity: ${severity}`,
      note ? `Note: ${note}` : "",
      "",
      `Open Project Issues: ${issueUrl}`
    ].filter(Boolean).join("\n");
    const html = `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:0;background-color:#F7F4ED;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#231E1B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F7F4ED;padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border-radius:20px;border:1px solid #EAE3D5;overflow:hidden;">
          <tr>
            <td style="padding:24px 28px;border-bottom:1px solid #F0EAE0;background-color:#FBF9F4;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;color:#6A0D2A;">${eyebrow}</div>
              <h1 style="margin:6px 0 0;font-size:20px;line-height:1.3;color:#231E1B;">${issueTitle}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 28px;font-size:14px;line-height:1.6;color:#4B443D;">
              <p style="margin:0 0 14px;">Hello <strong>${recipientName || "Team Member"}</strong>,</p>
              <p style="margin:0 0 16px;">${headline}</p>
              ${note ? `<p style="margin:0 0 16px;padding:12px 14px;background-color:#FAF8F4;border:1px solid #EBE4D5;border-radius:12px;font-size:13px;"><strong>Note:</strong> ${note}</p>` : ""}
              <a href="${issueUrl}" style="display:inline-block;padding:10px 20px;background-color:#6A0D2A;color:#FFFFFF;text-decoration:none;border-radius:999px;font-size:13px;font-weight:600;">Review Issue</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
    const result = await deliverMail({ to, subject, text, html });
    if (!result.delivered && !result.unconfigured) {
      console.error("[IssueWorkflow Email Failed]", { to, action, issueTitle });
    }
    return { delivered: result.delivered };
  } catch (err) {
    console.error("[IssueWorkflow Email Failed]", err?.message || err);
    return { delivered: false };
  }
}

// server/routes/auth.ts
var router2 = Router2();
function getCookieFlags() {
  const isProd = process.env.NODE_ENV === "production" || !!process.env.VERCEL;
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? "none" : "lax",
    path: "/"
  };
}
function setSessionCookie(res, token) {
  const flags = getCookieFlags();
  res.cookie(SESSION_COOKIE_NAME, token, {
    ...flags,
    maxAge: SESSION_MAX_AGE_SECONDS * 1e3
  });
  res.clearCookie(LEGACY_SESSION_COOKIE_NAME, flags);
}
function clearSessionCookies(res) {
  const flags = getCookieFlags();
  res.clearCookie(SESSION_COOKIE_NAME, flags);
  res.clearCookie(LEGACY_SESSION_COOKIE_NAME, flags);
}
var OTP_COOLDOWN_MS = RESEND_COOLDOWN_SECONDS * 1e3;
var otpCooldownMap = /* @__PURE__ */ new Map();
function checkInMemoryOtpCooldown(key) {
  const now = Date.now();
  const expiresAt = otpCooldownMap.get(key);
  if (expiresAt && expiresAt > now) {
    return {
      allowed: false,
      remainingSeconds: Math.max(1, Math.ceil((expiresAt - now) / 1e3))
    };
  }
  return { allowed: true, remainingSeconds: 0 };
}
function recordInMemoryOtpCooldown(key) {
  otpCooldownMap.set(key, Date.now() + OTP_COOLDOWN_MS);
  if (otpCooldownMap.size > 5e3) {
    const now = Date.now();
    for (const [k, exp] of otpCooldownMap.entries()) {
      if (exp <= now) otpCooldownMap.delete(k);
    }
  }
}
router2.get("/me", async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Not authenticated" });
    }
    const [allUsers, pushSubscriptionCount] = await Promise.all([
      req.user.companyId ? prisma.user.findMany({
        where: {
          companyId: req.user.companyId,
          isSignupCompleted: true,
          deletedAt: null
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          department: true,
          avatarUrl: true
        },
        orderBy: { name: "asc" }
      }) : Promise.resolve([]),
      !req.user.isSuperAdmin && req.user.companyId ? prisma.pushSubscription.count({
        where: {
          companyId: req.user.companyId,
          userId: req.user.id
        }
      }) : Promise.resolve(0)
    ]);
    res.json({
      token: signSessionToken(req.user.id),
      currentUser: {
        ...req.user,
        desktopPushEnabled: pushSubscriptionCount > 0
      },
      isSuperAdmin: req.user.isSuperAdmin,
      companyId: req.user.companyId,
      company: req.user.company,
      directory: allUsers
    });
  } catch (error) {
    console.error("Error fetching current user:", error);
    res.status(500).json({ error: "Failed to retrieve session" });
  }
});
router2.post("/login", authLoginLimiter, async (req, res) => {
  try {
    const { identifier, email, phone, password } = req.body || {};
    if (typeof password !== "string" || password.length === 0) {
      return res.status(401).json({ error: "Invalid credentials." });
    }
    let user = null;
    if (identifier && typeof identifier === "string") {
      const parsed = parseIdentifier(identifier);
      if (parsed.type === "email") {
        user = await prisma.user.findUnique({
          where: { email: parsed.value },
          include: { roleDefinition: true, company: true }
        });
      } else {
        const candidates = await prisma.user.findMany({
          where: { phone: parsed.value, deletedAt: null },
          include: { roleDefinition: true, company: true }
        });
        user = candidates.find((c) => typeof c.password === "string" && verifyPassword(password, c.password)) || candidates[0] || null;
      }
    } else if (email && typeof email === "string") {
      user = await prisma.user.findUnique({
        where: { email: normalizeEmail(email) },
        include: { roleDefinition: true, company: true }
      });
    } else if (phone && typeof phone === "string") {
      const candidates = await prisma.user.findMany({
        where: { phone: normalizePhone(phone), deletedAt: null },
        include: { roleDefinition: true, company: true }
      });
      user = candidates.find((c) => typeof c.password === "string" && verifyPassword(password, c.password)) || candidates[0] || null;
    }
    const storedHash = user ? user.password : null;
    if (!user || !storedHash || typeof storedHash !== "string") {
      return res.status(401).json({ error: "Invalid credentials." });
    }
    const isValid = verifyPassword(password, storedHash);
    if (!isValid) {
      return res.status(401).json({ error: "Invalid credentials." });
    }
    if (user.deletedAt !== null && user.deletedAt !== void 0 || !user.isSignupCompleted) {
      return res.status(403).json({
        error: "Account is not active. Please complete signup or contact your administrator."
      });
    }
    const isSuperAdmin = Boolean(user.roleDefinition?.isSuperAdmin);
    if (!isSuperAdmin && (!user.companyId || !user.company)) {
      return res.status(403).json({
        error: "Account is not linked to an active company."
      });
    }
    if (!isSuperAdmin && user.company.status !== "ACTIVE") {
      return res.status(403).json({
        error: "Your company account is suspended. Contact platform support."
      });
    }
    const companyPayload = user.company ? {
      id: user.company.id,
      name: user.company.name,
      slug: user.company.slug,
      status: user.company.status,
      logoUrl: user.company.logoUrl ?? null,
      employeeCornerEnabled: Boolean(user.company.employeeCornerEnabled)
    } : null;
    const token = signSessionToken(user.id);
    setSessionCookie(res, token);
    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.roleDefinition?.name || user.role,
        department: user.department,
        avatarUrl: user.avatarUrl,
        isSuperAdmin,
        companyId: user.companyId ?? null,
        company: companyPayload
      }
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Authentication failed" });
  }
});
function isMatchingPhone(p1, p2) {
  if (!p1 || !p2) return false;
  const d1 = p1.replace(/\D/g, "");
  const d2 = p2.replace(/\D/g, "");
  if (!d1 || !d2) return false;
  if (d1 === d2) return true;
  if (d1.length >= 10 && d2.length >= 10 && d1.slice(-10) === d2.slice(-10))
    return true;
  return false;
}
async function resolvePreRegisteredCandidate(reqBody) {
  const { email, phone, identifier } = reqBody || {};
  let candidateEmail = "";
  let candidatePhone = phone && typeof phone === "string" ? normalizePhone(phone) : null;
  if (email && typeof email === "string" && isValidEmail(email)) {
    candidateEmail = normalizeEmail(email);
  } else if (identifier && typeof identifier === "string") {
    const parsed = parseIdentifier(identifier);
    if (parsed.type === "email") {
      candidateEmail = normalizeEmail(parsed.value);
    } else {
      candidatePhone = normalizePhone(parsed.value);
    }
  }
  if (!candidateEmail && !candidatePhone) {
    return {
      errorStatus: 400,
      errorMessage: "A valid email address or registered mobile number is required.",
      user: null
    };
  }
  let user = null;
  if (candidateEmail) {
    user = await prisma.user.findUnique({
      where: { email: candidateEmail },
      include: { company: true, roleDefinition: true }
    });
  } else if (candidatePhone) {
    const matches = await prisma.user.findMany({
      where: { phone: candidatePhone, deletedAt: null },
      include: { company: true, roleDefinition: true }
    });
    if (matches.length > 1) {
      return {
        errorStatus: 400,
        errorMessage: "Multiple accounts match this phone number. Please use your work email address instead.",
        user: null
      };
    }
    user = matches[0] || null;
  }
  const uniformUnavailableMsg = "Registration is not available for the provided details. Please contact your company administrator or sign in if you already have an account.";
  if (!user || user.deletedAt !== null && user.deletedAt !== void 0) {
    return {
      errorStatus: 403,
      errorMessage: uniformUnavailableMsg,
      user: null
    };
  }
  if (candidatePhone) {
    const prePhone = user.phone ? normalizePhone(user.phone) : null;
    if (prePhone && !isMatchingPhone(prePhone, candidatePhone)) {
      return {
        errorStatus: 403,
        errorMessage: uniformUnavailableMsg,
        user: null
      };
    }
  }
  if (!user.roleDefinition?.isSuperAdmin && user.company?.status !== "ACTIVE") {
    return {
      errorStatus: 403,
      errorMessage: uniformUnavailableMsg,
      user: null
    };
  }
  if (user.isSignupCompleted) {
    return {
      errorStatus: 403,
      errorMessage: uniformUnavailableMsg,
      user: null
    };
  }
  return { errorStatus: null, errorMessage: null, user };
}
var handleSendOrResendVerificationOtp = async (req, res, options = {}) => {
  try {
    const { errorStatus, errorMessage, user } = await resolvePreRegisteredCandidate(req.body);
    if (!user || errorStatus) {
      return res.status(errorStatus || 403).json({ error: errorMessage });
    }
    const previousChallenge = parseVerificationChallenge(
      user.verificationCode
    );
    if (previousChallenge?.isEmailVerified) {
      return res.status(400).json({
        error: "This email address has already been verified. Please proceed to complete your registration.",
        isEmailVerified: true
      });
    }
    const memCooldownKey = `verify:${user.id}`;
    const memCooldown = checkInMemoryOtpCooldown(memCooldownKey);
    if (!memCooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${memCooldown.remainingSeconds} second${memCooldown.remainingSeconds === 1 ? "" : "s"} before requesting a new verification code.`,
        remainingSeconds: memCooldown.remainingSeconds
      });
    }
    const cooldown = checkResendCooldown(previousChallenge);
    if (!cooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${cooldown.remainingSeconds} second${cooldown.remainingSeconds === 1 ? "" : "s"} before requesting a new verification code.`,
        remainingSeconds: cooldown.remainingSeconds
      });
    }
    if (previousChallenge && previousChallenge.resendCount >= MAX_RESEND_COUNT) {
      return res.status(429).json({
        error: "Maximum verification code requests exceeded. Please contact HR/CEO administration or try again later."
      });
    }
    const code = generateOtp();
    const { serialized, expiry } = createVerificationChallenge({
      code,
      userId: user.id,
      purpose: "ACCOUNT_VERIFICATION",
      previous: previousChallenge
    });
    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: {
          verificationCode: serialized,
          verificationExpiry: expiry
        }
      });
    });
    try {
      await sendVerificationOtpEmail({
        to: user.email,
        // Trusted server-side record
        name: user.name,
        otp: code
      });
    } catch (deliveryError) {
      console.error("Email delivery error in send-code:", deliveryError);
      await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: user.id },
          data: {
            verificationCode: user.verificationCode || null,
            verificationExpiry: user.verificationExpiry || null
          }
        });
      });
      return res.status(502).json({
        error: "Failed to deliver verification email. Please check your email configuration or contact your administrator."
      });
    }
    recordInMemoryOtpCooldown(`verify:${user.id}`);
    return res.status(200).json({
      success: true,
      message: options.isResend ? "A new 6-digit verification code has been dispatched to your registered email address." : "A 6-digit verification code has been dispatched to your registered email address.",
      cooldownSeconds: RESEND_COOLDOWN_SECONDS
    });
  } catch (error) {
    console.error("Error generating verification code:", error);
    return res.status(500).json({ error: "Failed to process verification code request" });
  }
};
var handleVerifyOtp = async (req, res) => {
  try {
    const { code } = req.body || {};
    if (!code || typeof code !== "string") {
      return res.status(400).json({ error: "A 6-digit verification code is required." });
    }
    const cleanCode = code.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return res.status(400).json({ error: "Verification code must be exactly 6 digits." });
    }
    const { errorStatus, errorMessage, user } = await resolvePreRegisteredCandidate(req.body);
    if (!user || errorStatus) {
      return res.status(errorStatus || 403).json({ error: errorMessage });
    }
    const outcome = await prisma.$transaction(async (tx) => {
      const freshUser = await tx.user.findUnique({
        where: { id: user.id },
        select: {
          id: true,
          email: true,
          verificationCode: true,
          verificationExpiry: true,
          isSignupCompleted: true
        }
      });
      if (!freshUser) {
        return { status: 404, data: { error: "User record not found." } };
      }
      if (freshUser.isSignupCompleted) {
        return {
          status: 400,
          data: {
            error: "An account with this email address has already completed registration. Please sign in instead."
          }
        };
      }
      const challenge = parseVerificationChallenge(freshUser.verificationCode);
      if (challenge?.isEmailVerified) {
        return {
          status: 200,
          data: {
            success: true,
            message: "Email address has already been verified.",
            isEmailVerified: true
          }
        };
      }
      if (!challenge || !challenge.codeHash) {
        return {
          status: 400,
          data: {
            error: "No active verification code found. Please request a new verification code."
          }
        };
      }
      if (freshUser.verificationExpiry && /* @__PURE__ */ new Date() > new Date(freshUser.verificationExpiry)) {
        return {
          status: 400,
          data: {
            error: "Verification code has expired. Please request a new code."
          }
        };
      }
      if (challenge.attempts >= challenge.maxAttempts) {
        return {
          status: 429,
          data: {
            error: "Maximum verification attempts exceeded. Please request a new verification code.",
            isLocked: true
          }
        };
      }
      const isValid = verifyOtp(
        cleanCode,
        challenge.codeHash,
        freshUser.id,
        "ACCOUNT_VERIFICATION"
      );
      if (!isValid) {
        const { serialized, isLocked, remainingAttempts } = recordFailedAttempt(challenge);
        await tx.user.update({
          where: { id: freshUser.id },
          data: {
            verificationCode: serialized,
            verificationExpiry: isLocked ? /* @__PURE__ */ new Date(0) : freshUser.verificationExpiry
          }
        });
        return {
          status: 400,
          data: {
            error: isLocked ? "Maximum verification attempts exceeded. Please request a new verification code." : `Invalid verification code. ${remainingAttempts} attempt${remainingAttempts === 1 ? "" : "s"} remaining.`,
            remainingAttempts,
            isLocked
          }
        };
      }
      const { serialized: consumedSerialized } = consumeVerificationChallenge(challenge);
      await tx.user.update({
        where: { id: freshUser.id },
        data: {
          verificationCode: consumedSerialized,
          verificationExpiry: null
        }
      });
      return {
        status: 200,
        data: {
          success: true,
          message: "Email address verified successfully.",
          isEmailVerified: true
        }
      };
    });
    return res.status(outcome.status).json(outcome.data);
  } catch (error) {
    console.error("Error verifying OTP code:", error);
    return res.status(500).json({ error: "Failed to verify code" });
  }
};
var handleRegister = async (req, res) => {
  try {
    const { name, email, phone, password, confirmPassword, code } = req.body;
    if (!email || typeof email !== "string" || !isValidEmail(email)) {
      return res.status(400).json({ error: "A valid email address is required." });
    }
    if (!phone || typeof phone !== "string" || !isValidPhone(phone)) {
      return res.status(400).json({ error: "A valid phone number is required (7\u201315 digits)." });
    }
    if (confirmPassword !== void 0 && confirmPassword !== password) {
      return res.status(400).json({
        error: "Passwords do not match. Please ensure both fields are identical."
      });
    }
    const passwordValidation = validatePassword(password);
    if (!passwordValidation.isValid) {
      return res.status(400).json({
        error: passwordValidation.errors[0] || "Password does not meet the security requirements.",
        errors: passwordValidation.errors
      });
    }
    const cleanEmail = normalizeEmail(email);
    const cleanPhone = phone.replace(/\D/g, "");
    const preRegisteredUser = await prisma.user.findUnique({
      where: { email: cleanEmail },
      include: { company: true, roleDefinition: true }
    });
    const uniformRegisterMsg = "Registration is not available for the provided details. Please contact your company administrator or sign in if you already have an account.";
    if (!preRegisteredUser || preRegisteredUser.deletedAt !== null && preRegisteredUser.deletedAt !== void 0) {
      return res.status(403).json({ error: uniformRegisterMsg });
    }
    const prePhone = preRegisteredUser.phone ? normalizePhone(preRegisteredUser.phone) : null;
    if (!prePhone || !isMatchingPhone(prePhone, cleanPhone)) {
      return res.status(403).json({ error: uniformRegisterMsg });
    }
    if (!preRegisteredUser.roleDefinition?.isSuperAdmin && preRegisteredUser.company?.status !== "ACTIVE") {
      return res.status(403).json({
        error: "Your company account is suspended. Contact platform support."
      });
    }
    if (preRegisteredUser.isSignupCompleted) {
      return res.status(403).json({ error: uniformRegisterMsg });
    }
    const challenge = parseVerificationChallenge(
      preRegisteredUser.verificationCode
    );
    const isAlreadyVerified = challenge?.isEmailVerified === true;
    if (!isAlreadyVerified) {
      if (!code || typeof code !== "string") {
        return res.status(400).json({
          error: "Email verification is required. Please enter your 6-digit verification code."
        });
      }
      const cleanCode = code.trim();
      if (!/^\d{6}$/.test(cleanCode)) {
        return res.status(400).json({ error: "Verification code must be exactly 6 digits." });
      }
      if (!challenge || !challenge.codeHash) {
        return res.status(400).json({
          error: "No active verification code found. Please request a new verification code."
        });
      }
      const expiry = preRegisteredUser.verificationExpiry;
      if (expiry && /* @__PURE__ */ new Date() > new Date(expiry)) {
        return res.status(400).json({
          error: "Verification code has expired. Please request a new code."
        });
      }
      if (challenge.attempts >= challenge.maxAttempts) {
        return res.status(429).json({
          error: "Maximum verification attempts exceeded. Please request a new verification code."
        });
      }
      const isValidCode = verifyOtp(
        cleanCode,
        challenge.codeHash,
        preRegisteredUser.id,
        "ACCOUNT_VERIFICATION"
      );
      if (!isValidCode) {
        const { serialized, isLocked, remainingAttempts } = recordFailedAttempt(challenge);
        await prisma.user.update({
          where: { id: preRegisteredUser.id },
          data: {
            verificationCode: serialized,
            verificationExpiry: isLocked ? /* @__PURE__ */ new Date(0) : preRegisteredUser.verificationExpiry
          }
        });
        return res.status(400).json({
          error: isLocked ? "Maximum verification attempts exceeded. Please request a new verification code." : `Invalid verification code. ${remainingAttempts} attempt${remainingAttempts === 1 ? "" : "s"} remaining.`,
          remainingAttempts
        });
      }
    }
    const passwordHash = hashPassword(password);
    const updatedUser = await prisma.$transaction(async (tx) => {
      return await tx.user.update({
        where: { id: preRegisteredUser.id },
        data: {
          password: passwordHash,
          isSignupCompleted: true,
          verificationCode: null,
          verificationExpiry: null,
          name: name && typeof name === "string" && name.trim().length >= 2 ? name.trim() : preRegisteredUser.name,
          avatarUrl: preRegisteredUser.avatarUrl || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(preRegisteredUser.name)}`
        }
      });
    });
    const token = signSessionToken(updatedUser.id);
    setSessionCookie(res, token);
    return res.status(200).json({
      message: "Account signup completed successfully.",
      token,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        phone: updatedUser.phone,
        role: updatedUser.role,
        department: updatedUser.department,
        avatarUrl: updatedUser.avatarUrl,
        isSignupCompleted: true
      }
    });
  } catch (error) {
    console.error("Registration completion error:", error);
    return res.status(500).json({ error: "Failed to complete registration" });
  }
};
router2.post(
  "/register/send-code",
  otpResetLimiter,
  (req, res) => handleSendOrResendVerificationOtp(req, res, { isResend: false })
);
router2.post(
  "/otp/send",
  otpResetLimiter,
  (req, res) => handleSendOrResendVerificationOtp(req, res, { isResend: false })
);
router2.post(
  "/register/resend-code",
  otpResetLimiter,
  (req, res) => handleSendOrResendVerificationOtp(req, res, { isResend: true })
);
router2.post(
  "/otp/resend",
  otpResetLimiter,
  (req, res) => handleSendOrResendVerificationOtp(req, res, { isResend: true })
);
router2.post("/register/verify-code", handleVerifyOtp);
router2.post("/otp/verify", handleVerifyOtp);
router2.post("/otp/status", async (req, res) => {
  try {
    const { errorStatus, errorMessage, user } = await resolvePreRegisteredCandidate(req.body);
    if (!user || errorStatus) {
      return res.status(errorStatus || 403).json({ error: errorMessage });
    }
    const challenge = parseVerificationChallenge(
      user.verificationCode
    );
    const cooldown = checkResendCooldown(challenge);
    return res.json({
      isEmailVerified: Boolean(challenge?.isEmailVerified),
      verifiedAt: challenge?.verifiedAt || null,
      canResend: cooldown.allowed,
      cooldownRemainingSeconds: cooldown.remainingSeconds
    });
  } catch (error) {
    return res.status(500).json({ error: "Failed to retrieve OTP status" });
  }
});
router2.post("/register", handleRegister);
router2.post("/signup", handleRegister);
router2.post("/forgot-password", otpResetLimiter, async (req, res) => {
  try {
    const { identifier } = req.body || {};
    if (!identifier || typeof identifier !== "string") {
      return res.status(400).json({ error: "Email address or mobile phone number is required." });
    }
    const parsed = parseIdentifier(identifier);
    const cooldownKey = `reset:${parsed.type}:${parsed.value}`;
    const cooldown = checkInMemoryOtpCooldown(cooldownKey);
    if (!cooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${cooldown.remainingSeconds} second${cooldown.remainingSeconds === 1 ? "" : "s"} before requesting a new recovery code.`,
        remainingSeconds: cooldown.remainingSeconds
      });
    }
    let user = null;
    if (parsed.type === "email") {
      user = await prisma.user.findUnique({
        where: { email: parsed.value },
        include: { company: true, roleDefinition: true }
      });
    } else {
      const matches = await prisma.user.findMany({
        where: { phone: parsed.value, deletedAt: null },
        include: { company: true, roleDefinition: true }
      });
      if (matches.length > 1) {
        return res.status(400).json({
          error: "Multiple accounts match this phone number. Please use your email address instead."
        });
      }
      user = matches[0] || null;
    }
    if (!user || !user.isSignupCompleted || user.deletedAt !== null && user.deletedAt !== void 0 || !user.roleDefinition?.isSuperAdmin && user.company?.status !== "ACTIVE") {
      recordInMemoryOtpCooldown(cooldownKey);
      return res.json({
        success: true,
        message: "If an account matches your details, a 6-digit recovery code has been sent."
      });
    }
    const code = generateOtp();
    const { serialized, expiry } = createVerificationChallenge({
      code,
      userId: user.id,
      purpose: "PASSWORD_RESET"
    });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        resetToken: serialized,
        resetTokenExpiry: expiry
      }
    });
    try {
      await sendPasswordResetOtpEmail({
        to: user.email,
        name: user.name,
        otp: code
      });
    } catch (deliveryError) {
      console.error("Password reset email delivery error:", deliveryError);
      await prisma.user.update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null
        }
      });
      return res.status(502).json({
        error: "Failed to deliver password recovery email. Please check your email configuration and try again."
      });
    }
    recordInMemoryOtpCooldown(cooldownKey);
    res.json({
      success: true,
      message: "If an account matches your details, a 6-digit recovery code has been sent."
    });
  } catch (error) {
    console.error("Forgot password error:", error);
    res.status(500).json({ error: "Failed to process password recovery request" });
  }
});
router2.post("/reset-password", otpResetLimiter, async (req, res) => {
  try {
    const { identifier, code, newPassword, confirmPassword } = req.body || {};
    if (!identifier || typeof identifier !== "string") {
      return res.status(400).json({ error: "Email address or mobile phone number is required." });
    }
    if (!code || typeof code !== "string") {
      return res.status(400).json({ error: "6-digit recovery code is required." });
    }
    if (confirmPassword !== void 0 && confirmPassword !== newPassword) {
      return res.status(400).json({
        error: "Passwords do not match. Please ensure both fields are identical."
      });
    }
    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({
        error: passwordValidation.errors[0] || "Password does not meet the security requirements.",
        errors: passwordValidation.errors
      });
    }
    const parsed = parseIdentifier(identifier);
    let user = null;
    if (parsed.type === "email") {
      user = await prisma.user.findUnique({
        where: { email: parsed.value },
        include: { company: true, roleDefinition: true }
      });
    } else {
      const matches = await prisma.user.findMany({
        where: { phone: parsed.value, deletedAt: null },
        include: { company: true, roleDefinition: true }
      });
      if (matches.length > 1) {
        return res.status(400).json({
          error: "Multiple accounts match this phone number. Please use your email address instead."
        });
      }
      user = matches[0] || null;
    }
    if (!user || user.deletedAt !== null && user.deletedAt !== void 0 || !user.roleDefinition?.isSuperAdmin && user.company?.status !== "ACTIVE") {
      return res.status(400).json({ error: "Invalid recovery code or account details." });
    }
    const storedToken = user.resetToken;
    const tokenExpiry = user.resetTokenExpiry;
    if (!storedToken) {
      return res.status(400).json({ error: "Invalid recovery code or account details." });
    }
    if (tokenExpiry && /* @__PURE__ */ new Date() > new Date(tokenExpiry)) {
      return res.status(400).json({
        error: "Recovery code has expired. Please request a new code."
      });
    }
    const challenge = parseVerificationChallenge(storedToken);
    const codeHashToCheck = challenge ? challenge.codeHash : storedToken;
    if (challenge && challenge.attempts >= MAX_VERIFICATION_ATTEMPTS) {
      await prisma.user.update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null
        }
      });
      return res.status(429).json({
        error: "Too many invalid attempts. Please request a new reset code."
      });
    }
    const isValidToken = verifyOtp(
      String(code).trim(),
      codeHashToCheck,
      user.id,
      "PASSWORD_RESET"
    );
    if (!isValidToken) {
      if (challenge) {
        const { serialized, isLocked } = recordFailedAttempt(challenge);
        await prisma.user.update({
          where: { id: user.id },
          data: {
            resetToken: isLocked ? null : serialized,
            resetTokenExpiry: isLocked ? null : tokenExpiry
          }
        });
        if (isLocked) {
          return res.status(429).json({
            error: "Too many invalid attempts. Please request a new reset code."
          });
        }
      }
      return res.status(400).json({ error: "Invalid recovery code. Please check and try again." });
    }
    const passwordHash = hashPassword(newPassword);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: passwordHash,
        resetToken: null,
        resetTokenExpiry: null
      }
    });
    res.json({
      success: true,
      message: "Your password has been reset successfully. You can now sign in with your new password."
    });
  } catch (error) {
    console.error("Reset password error:", error);
    res.status(500).json({ error: "Failed to reset password" });
  }
});
router2.post("/change-password/send-otp", requireAuth, otpResetLimiter, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }
    const user = await prisma.user.findUnique({
      where: { id: userId }
    });
    if (!user || user.deletedAt !== null) {
      return res.status(404).json({ error: "Account not found." });
    }
    const cooldownKey = `pw-change:${user.id}`;
    const cooldown = checkInMemoryOtpCooldown(cooldownKey);
    if (!cooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${cooldown.remainingSeconds} seconds before requesting another verification code.`,
        remainingSeconds: cooldown.remainingSeconds
      });
    }
    const code = generateOtp();
    const { serialized, expiry } = createVerificationChallenge({
      code,
      userId: user.id,
      purpose: "PASSWORD_RESET"
    });
    await prisma.user.update({
      where: { id: user.id },
      data: {
        resetToken: serialized,
        resetTokenExpiry: expiry
      }
    });
    try {
      await sendPasswordResetOtpEmail({
        to: user.email,
        name: user.name,
        otp: code
      });
    } catch (deliveryError) {
      console.error("Change password OTP email delivery error:", deliveryError);
      await prisma.user.update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null
        }
      });
      return res.status(502).json({
        error: "Failed to deliver verification email. Please check your email configuration and try again."
      });
    }
    recordInMemoryOtpCooldown(cooldownKey);
    return res.json({
      success: true,
      message: "A 6-digit verification code has been sent to your email."
    });
  } catch (error) {
    console.error("Change password send-otp error:", error);
    return res.status(500).json({ error: "Failed to send verification code." });
  }
});
router2.post("/change-password", requireAuth, otpResetLimiter, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }
    const { code, newPassword, confirmPassword } = req.body || {};
    if (!code || typeof code !== "string" || !/^\d{6}$/.test(code.trim())) {
      return res.status(400).json({ error: "Please enter a valid 6-digit verification code." });
    }
    if (!newPassword || typeof newPassword !== "string") {
      return res.status(400).json({ error: "New password is required." });
    }
    if (confirmPassword !== void 0 && confirmPassword !== newPassword) {
      return res.status(400).json({
        error: "Passwords do not match. Please ensure both fields are identical."
      });
    }
    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({
        error: passwordValidation.errors[0] || "Password does not meet the security requirements.",
        errors: passwordValidation.errors
      });
    }
    const user = await prisma.user.findUnique({
      where: { id: userId }
    });
    if (!user || user.deletedAt !== null) {
      return res.status(404).json({ error: "Account not found." });
    }
    const storedToken = user.resetToken;
    const tokenExpiry = user.resetTokenExpiry;
    if (!storedToken) {
      return res.status(400).json({ error: "No active verification code found. Please request a new code." });
    }
    if (tokenExpiry && /* @__PURE__ */ new Date() > new Date(tokenExpiry)) {
      return res.status(400).json({ error: "Verification code has expired. Please request a new code." });
    }
    const challenge = parseVerificationChallenge(storedToken);
    const codeHashToCheck = challenge ? challenge.codeHash : storedToken;
    if (challenge && challenge.attempts >= MAX_VERIFICATION_ATTEMPTS) {
      await prisma.user.update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null
        }
      });
      return res.status(429).json({
        error: "Too many invalid attempts. Please request a new verification code."
      });
    }
    const isValidToken = verifyOtp(
      code.trim(),
      codeHashToCheck,
      user.id,
      "PASSWORD_RESET"
    );
    if (!isValidToken) {
      if (challenge) {
        const { serialized, isLocked } = recordFailedAttempt(challenge);
        await prisma.user.update({
          where: { id: user.id },
          data: {
            resetToken: isLocked ? null : serialized,
            resetTokenExpiry: isLocked ? null : tokenExpiry
          }
        });
        if (isLocked) {
          return res.status(429).json({
            error: "Too many invalid attempts. Please request a new verification code."
          });
        }
      }
      return res.status(400).json({ error: "Invalid verification code. Please check and try again." });
    }
    const passwordHash = hashPassword(newPassword);
    await prisma.user.update({
      where: { id: user.id },
      data: {
        password: passwordHash,
        resetToken: null,
        resetTokenExpiry: null
      }
    });
    return res.json({
      success: true,
      message: "Your password has been updated successfully."
    });
  } catch (error) {
    console.error("Change password error:", error);
    return res.status(500).json({ error: "Failed to update password." });
  }
});
router2.post("/logout", async (req, res) => {
  const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint.trim() : "";
  if (req.user?.id && req.user?.companyId && endpoint) {
    await removeUserPushSubscriptions({
      companyId: req.user.companyId,
      userId: req.user.id,
      endpoint
    });
  }
  clearSessionCookies(res);
  res.json({ success: true, message: "Logged out successfully" });
});
router2.get("/profile", requireAuth, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        department: true,
        avatarUrl: true,
        isSignupCompleted: true,
        createdAt: true,
        updatedAt: true
      }
    });
    if (!user) {
      return res.status(404).json({ error: "User profile not found." });
    }
    res.json({ user });
  } catch (error) {
    console.error("Failed to retrieve user profile:", error);
    res.status(500).json({ error: "Failed to retrieve profile." });
  }
});
router2.patch(
  "/profile",
  requireAuth,
  async (req, res) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ error: "Unauthorized: Authentication required." });
      }
      const currentUser = await prisma.user.findUnique({
        where: { id: userId }
      });
      if (!currentUser) {
        return res.status(404).json({ error: "User account not found." });
      }
      const {
        name,
        department,
        role,
        email,
        phone,
        password,
        resetToken,
        isSignupCompleted
      } = req.body || {};
      if (role !== void 0 && role !== currentUser.role) {
        return res.status(403).json({
          error: "Forbidden: User role cannot be modified. Roles are managed strictly by executive leadership."
        });
      }
      if (password !== void 0 || resetToken !== void 0 || isSignupCompleted !== void 0) {
        return res.status(400).json({
          error: "Modifying security credentials or signup status via profile updates is forbidden."
        });
      }
      let newEmail;
      if (email !== void 0) {
        if (typeof email !== "string") {
          return res.status(400).json({ error: "Email must be a valid text string." });
        }
        const cleanEmail = normalizeEmail(email);
        if (!isValidEmail(cleanEmail)) {
          return res.status(400).json({ error: "Please enter a valid email address." });
        }
        if (cleanEmail !== currentUser.email) {
          const existingEmail = await prisma.user.findFirst({
            where: {
              email: cleanEmail,
              NOT: { id: userId }
            }
          });
          if (existingEmail) {
            return res.status(400).json({
              error: "An account with this email address already exists."
            });
          }
          newEmail = cleanEmail;
        }
      }
      let newPhone;
      if (phone !== void 0) {
        if (typeof phone !== "string") {
          return res.status(400).json({ error: "Mobile phone must be a valid text string." });
        }
        const rawPhone = phone.trim();
        if (rawPhone) {
          const cleanPhone = normalizePhone(rawPhone);
          if (!isValidPhone(cleanPhone)) {
            return res.status(400).json({
              error: "Please enter a valid mobile phone number (7\u201315 digits)."
            });
          }
          const currentPhone = currentUser.phone ? normalizePhone(currentUser.phone) : "";
          if (cleanPhone !== currentPhone) {
            const existingPhone = await prisma.user.findFirst({
              where: {
                phone: cleanPhone,
                NOT: { id: userId }
              }
            });
            if (existingPhone) {
              return res.status(400).json({
                error: "An account with this phone number already exists."
              });
            }
            newPhone = cleanPhone;
          }
        } else if (currentUser.phone) {
          newPhone = null;
        }
      }
      let newName;
      if (name !== void 0) {
        if (typeof name !== "string") {
          return res.status(400).json({ error: "Full name must be a valid text string." });
        }
        const trimmedName = name.trim();
        if (trimmedName.length < 2 || trimmedName.length > 100) {
          return res.status(400).json({
            error: "Full name must be between 2 and 100 characters in length."
          });
        }
        if (/[<>{}]/.test(trimmedName)) {
          return res.status(400).json({ error: "Full name contains invalid characters." });
        }
        if (trimmedName !== currentUser.name) {
          newName = trimmedName;
        }
      }
      let newDept;
      if (department !== void 0) {
        if (typeof department !== "string") {
          return res.status(400).json({ error: "Department must be a valid text string." });
        }
        const trimmedDept = department.trim();
        if (currentUser.isExecutive) {
          if (trimmedDept.length < 2 || trimmedDept.length > 100) {
            return res.status(400).json({
              error: "Department must be between 2 and 100 characters in length."
            });
          }
          if (/[<>{}]/.test(trimmedDept)) {
            return res.status(400).json({ error: "Department contains invalid characters." });
          }
          if (trimmedDept !== (currentUser.department || "")) {
            newDept = trimmedDept;
          }
        } else {
          if (trimmedDept !== (currentUser.department || "")) {
            return res.status(403).json({
              error: "Forbidden: Department assignments are managed by executive management."
            });
          }
        }
      }
      if (newName === void 0 && newEmail === void 0 && newPhone === void 0 && newDept === void 0) {
        return res.json({
          message: "No changes were detected in your profile.",
          user: {
            id: currentUser.id,
            name: currentUser.name,
            email: currentUser.email,
            phone: currentUser.phone,
            role: currentUser.role,
            department: currentUser.department,
            avatarUrl: currentUser.avatarUrl,
            isSignupCompleted: currentUser.isSignupCompleted,
            createdAt: currentUser.createdAt,
            updatedAt: currentUser.updatedAt
          }
        });
      }
      const updateData = {};
      if (newName) {
        updateData.name = newName;
        updateData.avatarUrl = `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(newName)}`;
      }
      if (newEmail) {
        updateData.email = newEmail;
      }
      if (newPhone !== void 0) {
        updateData.phone = newPhone;
      }
      if (newDept !== void 0) {
        updateData.department = newDept;
      }
      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: updateData,
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          role: true,
          department: true,
          avatarUrl: true,
          isSignupCompleted: true,
          createdAt: true,
          updatedAt: true
        }
      });
      invalidateAuthUserCache(userId);
      res.json({
        message: "Profile updated successfully.",
        user: updatedUser
      });
    } catch (error) {
      console.error("Failed to update user profile:", error);
      res.status(500).json({ error: "Failed to update profile." });
    }
  }
);
var auth_default = router2;

// server/routes/projects.ts
init_prisma();
import { Router as Router4 } from "express";
import multer from "multer";
import { v2 as cloudinary } from "cloudinary";

// server/routes/tasks.ts
init_prisma();
import { Router as Router3 } from "express";

// lib/validators.ts
import { z } from "zod";
var TaskFrequencySchema = z.enum(["ONCE", "ONE_TIME", "DAILY", "WEEKLY"]);
var TaskDescriptionSchema = z.union([
  z.string().trim().max(5e3, "Description cannot exceed 5000 characters").transform((val) => val.length === 0 ? null : val),
  z.null()
]).optional();
var TaskCreateSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(120, "Title cannot exceed 120 characters"),
  description: TaskDescriptionSchema,
  phaseId: z.string().min(1, "Phase is required").nullable().optional(),
  category: z.string().trim().max(50).nullable().optional(),
  assigneeId: z.string().nullable().optional(),
  assigneeIds: z.array(z.string().min(1)).max(50).optional(),
  priority: z.enum(["Low", "Normal", "High"]).default("Normal"),
  plannedStart: z.string().or(z.date()).optional(),
  plannedEnd: z.string().or(z.date()).optional(),
  startDate: z.string().or(z.date()).nullable().optional(),
  endDate: z.string().or(z.date()).optional(),
  dueDate: z.string().or(z.date()).optional(),
  plannedHours: z.coerce.number().int("Hours must be an integer").min(0, "Min hours is 0").max(999, "Max hours is 999").default(0),
  frequency: TaskFrequencySchema.optional().default("ONE_TIME"),
  dailyHours: z.number().min(0.5).max(24).nullable().optional(),
  dependsOn: z.string().nullable().optional(),
  isPrivate: z.boolean().optional().default(false)
}).refine(
  (data) => {
    const rawStart = data.startDate ?? data.plannedStart;
    const rawEnd = data.endDate ?? data.dueDate ?? data.plannedEnd;
    if (!rawStart || !rawEnd) return true;
    const start = new Date(rawStart).getTime();
    const end = new Date(rawEnd).getTime();
    if (isNaN(start) || isNaN(end)) return false;
    return end >= start;
  },
  {
    message: "End date cannot be earlier than start date.",
    path: ["plannedEnd"]
  }
);
var TaskUpdateSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(120, "Title cannot exceed 120 characters").optional(),
  description: TaskDescriptionSchema,
  phaseId: z.string().min(1, "Phase is required").nullable().optional(),
  category: z.string().trim().max(50).nullable().optional(),
  assigneeId: z.string().nullable().optional(),
  assigneeIds: z.array(z.string().min(1)).max(50).optional(),
  priority: z.enum(["Low", "Normal", "High"]).optional(),
  plannedStart: z.string().or(z.date()).optional(),
  plannedEnd: z.string().or(z.date()).optional(),
  startDate: z.string().or(z.date()).nullable().optional(),
  endDate: z.string().or(z.date()).optional(),
  dueDate: z.string().or(z.date()).optional(),
  plannedHours: z.coerce.number().int().min(0).max(999).optional(),
  actualHours: z.coerce.number().int().min(0).optional(),
  frequency: TaskFrequencySchema.optional(),
  dailyHours: z.number().min(0.5).max(24).nullable().optional(),
  state: z.enum(["Not started", "In progress", "Blocked", "Completed"]).optional(),
  dependsOn: z.string().nullable().optional(),
  hasRiskFlag: z.boolean().optional(),
  riskFlagReason: z.string().nullable().optional(),
  isPrivate: z.boolean().optional()
}).refine(
  (data) => {
    const rawStart = data.startDate ?? data.plannedStart;
    const rawEnd = data.endDate ?? data.dueDate ?? data.plannedEnd;
    if (rawStart && rawEnd) {
      const start = new Date(rawStart).getTime();
      const end = new Date(rawEnd).getTime();
      if (isNaN(start) || isNaN(end)) return false;
      return end >= start;
    }
    return true;
  },
  {
    message: "End date cannot be earlier than start date.",
    path: ["plannedEnd"]
  }
);
var BulkTaskItemSchema = z.object({
  title: z.string().trim().min(1, "Title is required").max(120, "Title cannot exceed 120 characters"),
  description: TaskDescriptionSchema,
  assigneeId: z.string().nullable().optional(),
  assigneeIds: z.array(z.string().min(1)).max(50).optional(),
  priority: z.enum(["Low", "Normal", "High"]).optional().default("Normal"),
  startDate: z.string().or(z.date()).nullable().optional(),
  plannedStart: z.string().or(z.date()).optional(),
  endDate: z.string().or(z.date()).optional(),
  dueDate: z.string().or(z.date()).optional(),
  plannedEnd: z.string().or(z.date()).optional(),
  plannedHours: z.coerce.number().int("Hours must be an integer").min(0, "Min hours is 0").max(999, "Max hours is 999").optional().default(0),
  frequency: TaskFrequencySchema.optional().default("ONCE"),
  dailyHours: z.number().min(0.5).max(24).nullable().optional(),
  dependsOn: z.string().nullable().optional(),
  isPrivate: z.boolean().optional().default(false)
});
var BulkTaskCreateSchema = z.object({
  tasks: z.array(BulkTaskItemSchema).min(1, "At least 1 task is required.").max(25, "Maximum 25 tasks allowed per bulk request.")
});
var PhaseCreateSchema = z.object({
  name: z.string().trim().min(1, "Phase name is required").max(100, "Phase name cannot exceed 100 characters"),
  plannedStart: z.string().or(z.date()),
  plannedEnd: z.string().or(z.date()),
  order: z.coerce.number().int().optional()
}).refine(
  (data) => {
    const start = new Date(data.plannedStart).getTime();
    const end = new Date(data.plannedEnd).getTime();
    return !Number.isNaN(start) && !Number.isNaN(end);
  },
  {
    message: "Invalid phase start or end date",
    path: ["plannedStart"]
  }
).refine(
  (data) => {
    const start = new Date(data.plannedStart).getTime();
    const end = new Date(data.plannedEnd).getTime();
    return end >= start;
  },
  {
    message: "End date cannot be earlier than start date.",
    path: ["plannedEnd"]
  }
);
var PhaseRenameSchema = z.object({
  name: z.string().trim().min(1, "Phase name is required").max(100, "Phase name cannot exceed 100 characters")
});
var nullableTrimmedId = z.union([z.string().trim(), z.null()]).optional().transform((val) => val === "" ? null : val);
var IssueCreateSchema = z.object({
  projectId: z.string({ error: "Project is required" }).min(1, "Project is required"),
  subProjectId: nullableTrimmedId,
  assigneeId: nullableTrimmedId,
  taskId: z.string().nullable().optional(),
  title: z.string({ error: "Title is required" }).trim().min(1, "Title is required").max(150, "Title cannot exceed 150 characters"),
  severity: z.enum(["Minor", "Major", "Critical"], { error: "Severity is required" }),
  detail: z.string({ error: "Detailed context is required" }).trim().min(1, "Detailed context is required"),
  stepsToReproduce: z.string().trim().nullable().optional()
});
var IssueUpdateSchema = z.object({
  title: z.string().trim().min(1).max(150).optional(),
  severity: z.enum(["Minor", "Major", "Critical"]).optional(),
  detail: z.string().trim().min(1).optional(),
  stepsToReproduce: z.string().trim().min(1).optional(),
  state: z.enum(["Open", "In progress", "Closed"]).optional(),
  reopenComment: z.string().trim().optional(),
  subProjectId: nullableTrimmedId,
  assigneeId: nullableTrimmedId
});
var SUB_PROJECT_TYPES = ["APP", "DASHBOARD", "WEB", "API", "OTHER"];
var SubProjectCreateSchema = z.object({
  name: z.string().trim().min(1, "Sub-project name is required").max(100, "Name cannot exceed 100 characters"),
  type: z.enum(SUB_PROJECT_TYPES).optional().default("APP"),
  description: z.union([z.string().trim().max(300, "Description cannot exceed 300 characters"), z.null()]).optional().transform((val) => val === "" ? null : val)
});
var SubProjectUpdateSchema = SubProjectCreateSchema.partial();
var RiskCreateSchema = z.object({
  projectId: z.string().min(1, "Project is required"),
  taskId: z.string().nullable().optional(),
  description: z.string().trim().min(1, "Description is required").max(250, "Description cannot exceed 250 characters"),
  severity: z.enum(["Low", "Medium", "High"]).default("Medium"),
  mitigation: z.string().trim().optional()
});
var RiskUpdateSchema = z.object({
  description: z.string().trim().min(1).max(250).optional(),
  severity: z.enum(["Low", "Medium", "High"]).optional(),
  mitigation: z.string().trim().optional(),
  closed: z.boolean().optional()
});
var MilestoneCreateSchema = z.object({
  projectId: z.string().min(1, "Project is required"),
  title: z.string().trim().min(1, "Title is required").max(120),
  baselineDate: z.string().or(z.date()),
  forecastDate: z.string().or(z.date())
});
var DATA_URI_IMAGE_REGEX = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;
var logoUrlSchema = z.union([z.string().trim(), z.null()]).optional().transform((val) => val === "" ? null : val).superRefine((val, ctx) => {
  if (val === void 0 || val === null) return;
  const lower = val.toLowerCase();
  if (lower.startsWith("data:image/svg+xml")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "SVG logos are not allowed for security reasons. Use PNG, JPEG, or WebP."
    });
    return;
  }
  if (lower.startsWith("javascript:")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Invalid logo URL protocol."
    });
    return;
  }
  if (lower.startsWith("data:")) {
    if (!DATA_URI_IMAGE_REGEX.test(val)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Logo data URI must be a valid Base64 PNG, JPEG, or WebP image."
      });
      return;
    }
    if (val.length > 35e4) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Logo image exceeds maximum allowed size (~250 KB)."
      });
    }
    return;
  }
  if (!val.startsWith("https://")) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Logo URL must be an https:// URL or a valid PNG/JPEG/WebP Base64 data URI."
    });
    return;
  }
  if (val.length > 2048) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Logo URL cannot exceed 2048 characters."
    });
    return;
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== "https:") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Logo URL must use https://."
      });
    }
  } catch {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Invalid logo URL format."
    });
  }
});
var ProjectCreateSchema = z.object({
  name: z.string().trim().min(1, "Project name is required").max(150, "Name cannot exceed 150 characters"),
  goal: z.string().trim().min(1, "Goal is required"),
  sponsor: z.string().trim().min(1, "Client is required"),
  startDate: z.string().or(z.date()),
  endDate: z.string().or(z.date()),
  ownerId: z.string().min(1).optional(),
  plannedBudget: z.coerce.number().min(0, "Budget must be positive").max(1e8).optional().default(0),
  contingency: z.coerce.number().min(0, "Contingency must be positive").max(1e8).optional().default(0),
  logoUrl: logoUrlSchema,
  subProjects: z.array(SubProjectCreateSchema).max(20, "Maximum 20 sub-projects allowed").optional()
}).refine(
  (data) => {
    const start = new Date(data.startDate).getTime();
    const end = new Date(data.endDate).getTime();
    return !Number.isNaN(start) && !Number.isNaN(end);
  },
  {
    message: "Invalid project start or end date",
    path: ["startDate"]
  }
).refine(
  (data) => {
    const start = new Date(data.startDate).getTime();
    const end = new Date(data.endDate).getTime();
    return end >= start;
  },
  {
    message: "End date cannot be earlier than start date.",
    path: ["endDate"]
  }
);
var ProjectCharterUpdateSchema = z.object({
  name: z.string().trim().min(1, "Project name is required").max(150).optional(),
  goal: z.string().trim().min(1, "Goal is required").optional(),
  sponsor: z.string().trim().min(1, "Client is required").optional(),
  startDate: z.string().or(z.date()).optional(),
  endDate: z.string().or(z.date()).optional(),
  plannedBudget: z.coerce.number().min(0, "Planned budget cannot be negative").optional(),
  contingency: z.coerce.number().min(0, "Contingency cannot be negative").optional(),
  logoUrl: logoUrlSchema
}).refine(
  (data) => {
    if (data.startDate !== void 0 && Number.isNaN(new Date(data.startDate).getTime())) {
      return false;
    }
    if (data.endDate !== void 0 && Number.isNaN(new Date(data.endDate).getTime())) {
      return false;
    }
    return true;
  },
  {
    message: "Invalid project start or end date",
    path: ["startDate"]
  }
).refine(
  (data) => {
    if (data.startDate && data.endDate) {
      const start = new Date(data.startDate).getTime();
      const end = new Date(data.endDate).getTime();
      return end >= start;
    }
    return true;
  },
  {
    message: "End date cannot be earlier than start date.",
    path: ["endDate"]
  }
);
var ProjectTransferOwnershipSchema = z.object({
  newOwnerId: z.string().trim().min(1, "newOwnerId is required")
});
var ApprovalRequestCreateSchema = z.object({
  projectId: z.string().min(1, "Project is required"),
  type: z.enum(["Budget", "Timeline", "Scope"]),
  summary: z.string().trim().min(1, "Summary is required").max(150),
  detail: z.string().trim().min(1, "Detail is required"),
  impact: z.string().trim().optional(),
  requestedAmount: z.coerce.number().min(0).optional().default(0),
  movesBaselinedMilestone: z.boolean().optional().default(false),
  payload: z.any().optional()
});
var StatusOverrideSchema = z.object({
  status: z.enum(["ON_TRACK", "AT_RISK", "OFF_TRACK"]),
  reason: z.string().trim().min(5, "Reason must be at least 5 characters")
});

// server/routes/tasks.ts
init_authorizationService();
function computeEffectivePlannedHours(plannedStart, plannedEnd, plannedHours, frequency, dailyHours) {
  if (frequency === "DAILY" && dailyHours != null && dailyHours > 0) {
    const startDayMs = Date.UTC(plannedStart.getUTCFullYear(), plannedStart.getUTCMonth(), plannedStart.getUTCDate());
    const endDayMs = Date.UTC(plannedEnd.getUTCFullYear(), plannedEnd.getUTCMonth(), plannedEnd.getUTCDate());
    const inclusiveDays = Math.max(1, Math.floor((endDayMs - startDayMs) / 864e5) + 1);
    return Math.min(999, Math.round(inclusiveDays * dailyHours));
  }
  return plannedHours;
}
function normalizeTaskFrequency(freq) {
  if (freq === "DAILY") return "DAILY";
  if (freq === "WEEKLY") return "WEEKLY";
  return "ONE_TIME";
}
function parseTaskDate(val) {
  if (val === void 0 || val === null || val === "") {
    return { date: null, invalid: false };
  }
  const dt = val instanceof Date ? new Date(val.getTime()) : new Date(val);
  if (isNaN(dt.getTime())) {
    return { date: null, invalid: true };
  }
  return { date: dt, invalid: false };
}
function resolveEffectiveRank(user) {
  if (user.roleDefinition?.rank !== void 0) return user.roleDefinition.rank;
  if (user.roleDefinition?.isExecutive) return 1;
  return 3;
}
var router3 = Router3();
router3.use(requireTenantContext);
var taskListSelect = {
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
        select: { id: true, name: true, rank: true, isExecutive: true }
      }
    }
  },
  createdBy: {
    select: { id: true, name: true }
  },
  qualityChecks: {
    select: {
      id: true,
      label: true,
      mandatory: true,
      checkedAt: true,
      checkedBy: true
    }
  },
  phase: {
    select: {
      id: true,
      name: true,
      projectId: true,
      project: { select: { id: true, name: true } }
    }
  }
};
router3.get("/", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const { projectId, phaseId, assigneeId, scope, state, priority, category, assignedToMe, fromDate, toDate, hasRiskFlag, search, sortBy, sortOrder } = req.query;
    const standaloneVisibilityOr = [
      { createdById: user.id },
      { assigneeId: user.id },
      ...ctx.allSubordinateIds.length > 0 ? [{ assigneeId: { in: ctx.allSubordinateIds } }] : []
    ];
    const canSeeAllStandalone = ctx.isExecutive || ctx.bypassPermissions || ctx.roleRank <= 2;
    const where = { AND: [buildTaskVisibilityWhere(req.tenantId, user.id)] };
    if (projectId) {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: "Forbidden: You do not have access to this project." });
      }
      where.phase = { projectId: pId };
    } else if (scope === "general") {
      where.phaseId = null;
      if (!canSeeAllStandalone) {
        where.AND.push({ OR: standaloneVisibilityOr });
      }
    } else if (scope === "project") {
      where.phaseId = { not: null };
      if (!ctx.isExecutive) {
        where.phase = { projectId: { in: ctx.authorizedProjectIds } };
      }
    } else if (!ctx.isExecutive) {
      where.AND.push({
        OR: [
          { phase: { projectId: { in: ctx.authorizedProjectIds } } },
          canSeeAllStandalone ? { phaseId: null } : { phaseId: null, OR: standaloneVisibilityOr }
        ]
      });
    }
    if (phaseId) {
      where.phaseId = String(phaseId);
    }
    if (category && typeof category === "string" && category !== "ALL") {
      where.category = category;
    }
    if (assignedToMe === "true") {
      where.assigneeId = user.id;
    } else if (scope === "mine") {
      where.assigneeId = user.id;
    } else if (scope === "subordinates") {
      if (ctx.isExecutive) {
      } else if (ctx.allSubordinateIds.length > 0) {
        where.assigneeId = { in: ctx.allSubordinateIds };
      } else {
        where.assigneeId = "__none__";
      }
    } else if (assigneeId) {
      where.assigneeId = String(assigneeId);
    }
    if (fromDate || toDate) {
      const createdAtFilter = {};
      if (typeof fromDate === "string" && fromDate) {
        const d = new Date(fromDate);
        if (!isNaN(d.getTime())) createdAtFilter.gte = d;
      }
      if (typeof toDate === "string" && toDate) {
        const d = new Date(toDate);
        if (!isNaN(d.getTime())) createdAtFilter.lte = d;
      }
      if (Object.keys(createdAtFilter).length > 0) {
        where.createdAt = createdAtFilter;
      }
    }
    if (state && typeof state === "string" && state !== "ALL") {
      where.state = state;
    }
    if (priority && typeof priority === "string" && priority !== "ALL") {
      where.priority = priority;
    }
    if (hasRiskFlag !== void 0) {
      where.hasRiskFlag = String(hasRiskFlag).toLowerCase() === "true";
    }
    if (search && typeof search === "string" && search.trim()) {
      const term = search.trim();
      where.OR = [
        { title: { contains: term, mode: "insensitive" } },
        { riskFlagReason: { contains: term, mode: "insensitive" } }
      ];
    }
    const validSortFields = ["plannedStart", "plannedEnd", "priority", "state", "title", "plannedHours", "actualHours", "createdAt"];
    const sortField = typeof sortBy === "string" && validSortFields.includes(sortBy) ? sortBy : "plannedStart";
    const order = sortOrder === "desc" ? "desc" : "asc";
    const orderBy = { [sortField]: order };
    const isPaginated = req.query.page !== void 0 || req.query.limit !== void 0;
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(String(req.query.limit || "10"), 10) || 10), 200);
    const skip = isPaginated ? (page - 1) * limit : void 0;
    const take = isPaginated ? limit : 500;
    const [tasks, totalCount] = await Promise.all([
      prisma.task.findMany({
        where,
        select: taskListSelect,
        orderBy,
        skip,
        take
      }),
      prisma.task.count({ where })
    ]);
    res.setHeader("X-Total-Count", String(totalCount));
    if (isPaginated) {
      return res.json({
        tasks,
        pagination: {
          total: totalCount,
          page,
          limit,
          totalPages: Math.ceil(totalCount / limit) || 1
        }
      });
    }
    res.json(tasks);
  } catch (error) {
    console.error("Failed to fetch tasks:", error);
    res.status(500).json({ error: "Failed to fetch tasks" });
  }
});
router3.get("/summary", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const { projectId, assigneeId, scope, category, assignedToMe } = req.query;
    const standaloneVisibilityOr = [
      { createdById: user.id },
      { assigneeId: user.id },
      ...ctx.allSubordinateIds.length > 0 ? [{ assigneeId: { in: ctx.allSubordinateIds } }] : []
    ];
    const canSeeAllStandalone = ctx.isExecutive || ctx.bypassPermissions || ctx.roleRank <= 2;
    const where = { AND: [buildTaskVisibilityWhere(req.tenantId, user.id)] };
    if (projectId) {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: "Forbidden: You do not have access to this project." });
      }
      where.phase = { projectId: pId };
    } else if (scope === "general") {
      where.phaseId = null;
      if (!canSeeAllStandalone) {
        where.AND.push({ OR: standaloneVisibilityOr });
      }
    } else if (scope === "project") {
      where.phaseId = { not: null };
      if (!ctx.isExecutive) {
        where.phase = { projectId: { in: ctx.authorizedProjectIds } };
      }
    } else if (!ctx.isExecutive) {
      where.AND.push({
        OR: [
          { phase: { projectId: { in: ctx.authorizedProjectIds } } },
          canSeeAllStandalone ? { phaseId: null } : { phaseId: null, OR: standaloneVisibilityOr }
        ]
      });
    }
    if (category && typeof category === "string" && category !== "ALL") {
      where.category = category;
    }
    if (assignedToMe === "true") {
      where.assigneeId = user.id;
    } else if (scope === "mine") {
      where.assigneeId = user.id;
    } else if (scope === "subordinates") {
      if (ctx.isExecutive) {
      } else if (ctx.allSubordinateIds.length > 0) {
        where.assigneeId = { in: ctx.allSubordinateIds };
      } else {
        where.assigneeId = "__none__";
      }
    } else if (assigneeId) {
      where.assigneeId = String(assigneeId);
    }
    const [stateGrouping, priorityGrouping, hoursAggregate, riskFlaggedCount, totalCount] = await Promise.all([
      prisma.task.groupBy({
        by: ["state"],
        where,
        _count: { id: true }
      }),
      prisma.task.groupBy({
        by: ["priority"],
        where,
        _count: { id: true }
      }),
      prisma.task.aggregate({
        where,
        _sum: {
          plannedHours: true,
          actualHours: true
        }
      }),
      prisma.task.count({
        where: { ...where, hasRiskFlag: true }
      }),
      prisma.task.count({ where })
    ]);
    const byState = {
      notStarted: stateGrouping.find((s) => s.state === "Not started")?._count.id || 0,
      inProgress: stateGrouping.find((s) => s.state === "In progress")?._count.id || 0,
      blocked: stateGrouping.find((s) => s.state === "Blocked")?._count.id || 0,
      completed: stateGrouping.find((s) => s.state === "Completed")?._count.id || 0
    };
    const byPriority = {
      low: priorityGrouping.find((p) => p.priority === "Low")?._count.id || 0,
      normal: priorityGrouping.find((p) => p.priority === "Normal")?._count.id || 0,
      high: priorityGrouping.find((p) => p.priority === "High")?._count.id || 0
    };
    res.json({
      total: totalCount,
      byState,
      byPriority,
      plannedHoursTotal: hoursAggregate._sum.plannedHours || 0,
      actualHoursTotal: hoursAggregate._sum.actualHours || 0,
      riskFlaggedCount,
      completionRate: totalCount > 0 ? Math.round(byState.completed / totalCount * 100) : 0
    });
  } catch (error) {
    console.error("Failed to fetch task summary:", error);
    res.status(500).json({ error: "Failed to fetch task summary" });
  }
});
router3.get("/:id", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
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
              select: { id: true, name: true, ownerId: true }
            }
          }
        },
        assignee: {
          select: {
            id: true,
            name: true,
            email: true,
            avatarUrl: true,
            role: true,
            roleDefinition: {
              select: { id: true, name: true, rank: true, isExecutive: true }
            }
          }
        },
        qualityChecks: {
          select: {
            id: true,
            taskId: true,
            label: true,
            mandatory: true,
            checkedAt: true,
            checkedBy: true,
            checker: { select: { id: true, name: true } }
          }
        },
        issues: {
          select: {
            id: true,
            title: true,
            severity: true,
            state: true,
            raisedBy: true,
            closedAt: true
          }
        },
        risks: {
          select: {
            id: true,
            description: true,
            severity: true,
            mitigation: true,
            closedAt: true
          }
        }
      }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canViewTask(ctx, task)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to this task." });
    }
    let blockingTask = null;
    if (task.dependsOn) {
      blockingTask = await prisma.task.findFirst({
        where: { id: task.dependsOn, companyId: req.tenantId },
        select: { id: true, title: true, state: true }
      });
    }
    res.json({ ...task, blockingTask });
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch task" });
  }
});
router3.post("/", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const validation = TaskCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const companyId = req.tenantId;
    const rawPhaseId = validation.data.phaseId ? String(validation.data.phaseId).trim() : null;
    const phase = rawPhaseId ? await prisma.phase.findFirst({
      where: { id: rawPhaseId, project: { companyId } },
      include: { project: true }
    }) : null;
    if (rawPhaseId && !phase) {
      return res.status(404).json({ error: "Phase does not exist." });
    }
    if (phase && !canViewProject(ctx, phase.projectId)) {
      return res.status(403).json({
        error: "Forbidden: You must have access to this project to create tasks."
      });
    }
    const isPostBaseline = phase ? !!phase.project.baselineId : false;
    const canAssignOthers = phase ? canAssignProjectTasks(ctx, phase.project) : ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2 || ctx.allSubordinateIds.length > 0;
    const rawIds = validation.data.assigneeIds && validation.data.assigneeIds.length > 0 ? validation.data.assigneeIds : validation.data.assigneeId ? [validation.data.assigneeId] : [];
    const dedupedIds = Array.from(new Set(rawIds.filter(Boolean)));
    const isPrivate = Boolean(validation.data.isPrivate);
    let targetAssigneeIds;
    if (isPrivate) {
      targetAssigneeIds = [ctx.userId];
    } else if (!canAssignOthers) {
      if (dedupedIds.some((id) => id !== ctx.userId) || dedupedIds.length > 1) {
        return res.status(403).json({ error: "You can only create tasks assigned to yourself" });
      }
      targetAssigneeIds = [ctx.userId];
    } else {
      if (dedupedIds.length === 0) {
        return res.status(400).json({ error: "Please select at least one assignee for the task." });
      }
      targetAssigneeIds = dedupedIds;
    }
    const frequency = normalizeTaskFrequency(validation.data.frequency);
    const parsedStart = parseTaskDate(validation.data.startDate ?? validation.data.plannedStart);
    const parsedEnd = parseTaskDate(validation.data.endDate ?? validation.data.dueDate ?? validation.data.plannedEnd);
    if (parsedStart.invalid) {
      return res.status(400).json({ error: "Invalid start date format." });
    }
    if (parsedEnd.invalid) {
      return res.status(400).json({ error: "Invalid end date format." });
    }
    const startDt = parsedStart.date ?? /* @__PURE__ */ new Date();
    const endDt = parsedEnd.date ?? startDt;
    if (endDt.getTime() < startDt.getTime()) {
      return res.status(400).json({ error: "End date cannot be earlier than start date." });
    }
    const dailyHours = validation.data.dailyHours ?? null;
    const effectivePlannedHours = computeEffectivePlannedHours(
      startDt,
      endDt,
      validation.data.plannedHours,
      frequency,
      dailyHours
    );
    const nonNullAssigneeIds = targetAssigneeIds.filter((id) => Boolean(id));
    if (nonNullAssigneeIds.length > 0) {
      const validAssignees = await prisma.user.findMany({
        where: { id: { in: nonNullAssigneeIds }, companyId, deletedAt: null },
        select: { id: true }
      });
      if (validAssignees.length !== nonNullAssigneeIds.length) {
        return res.status(400).json({ error: "One or more assignees do not belong to this company." });
      }
      const now = /* @__PURE__ */ new Date();
      const activeLeave = await prisma.leaveRequest.findFirst({
        where: {
          companyId,
          requestedBy: { in: nonNullAssigneeIds },
          status: "Approved",
          OR: [
            { startDate: { lte: now }, endDate: { gte: now } },
            { startDate: { lte: endDt }, endDate: { gte: startDt } }
          ]
        },
        include: { requester: { select: { name: true } } }
      });
      if (activeLeave) {
        return res.status(400).json({
          error: `Cannot assign task to ${activeLeave.requester.name}: User is on approved leave (${new Date(activeLeave.startDate).toLocaleDateString()} \u2013 ${new Date(activeLeave.endDate).toLocaleDateString()}).`
        });
      }
    }
    if (validation.data.dependsOn) {
      const depWhere = {
        id: validation.data.dependsOn,
        ...buildTaskVisibilityWhere(companyId, user.id)
      };
      if (phase) {
        depWhere.phase = { projectId: phase.projectId };
      } else {
        depWhere.phaseId = null;
      }
      const depTask = await prisma.task.findFirst({
        where: depWhere,
        select: { id: true }
      });
      if (!depTask) {
        return res.status(400).json({
          error: phase ? "Blocking dependency task does not exist in this project." : "Blocking dependency task does not exist."
        });
      }
    }
    const createdTasks = await prisma.$transaction(async (tx) => {
      const created = [];
      for (const targetAssigneeId of targetAssigneeIds) {
        const t = await tx.task.create({
          data: {
            companyId,
            phaseId: phase ? phase.id : null,
            title: validation.data.title,
            description: validation.data.description ?? null,
            category: validation.data.category ?? (phase ? null : "General"),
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
            isPrivate,
            state: "Not started"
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
                project: { select: { id: true, name: true } }
              }
            }
          }
        });
        created.push(t);
        if (phase && isPostBaseline && !isPrivate) {
          await tx.changeLogEntry.create({
            data: {
              projectId: phase.projectId,
              what: `Task Added Post-Baseline: ${t.title}`,
              fromValue: "None",
              toValue: `Planned: ${t.plannedHours} hrs`,
              actorId: user.id,
              sourceType: "TASK_POST_BASELINE",
              sourceId: t.id,
              entityType: "TASK",
              entityId: t.id,
              action: "CREATE_POST_BASELINE",
              details: `Task "${t.title}" added to phase "${phase.name}" after project baseline.`,
              changedBy: user.name
            }
          });
        }
      }
      if (phase) {
        for (const assigneeUserId of nonNullAssigneeIds) {
          await tx.projectMembership.upsert({
            where: {
              projectId_userId: {
                projectId: phase.projectId,
                userId: assigneeUserId
              }
            },
            update: {},
            create: {
              projectId: phase.projectId,
              userId: assigneeUserId,
              role: "Member"
            }
          });
        }
      }
      return created;
    });
    const assignedTasks = createdTasks.filter((t) => !t.isPrivate && t.assigneeId && t.assigneeId !== ctx.userId);
    for (const t of assignedTasks) {
      const isGeneral = !phase;
      const bodyMessage = isGeneral ? `You were assigned: "${t.title}" (${t.category || "General Tasks"}${t.plannedHours ? `, ${t.plannedHours} hrs planned` : ""})` : `You were assigned: "${t.title}" (${t.plannedHours} hrs planned)`;
      void createNotification({
        companyId,
        userId: t.assigneeId,
        projectId: phase ? phase.projectId : void 0,
        title: isGeneral ? "New General Task Assigned" : "New Task Assigned",
        message: bodyMessage,
        type: "task_assignment",
        linkUrl: phase ? `/projects/${phase.projectId}` : "/general-tasks"
      }).catch((notifyErr) => {
        console.error("[Tasks] Failed to send assignment notification:", notifyErr);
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
          ctaPath: phase ? `/projects/${phase.projectId}` : "/general-tasks",
          taskTitle: t.title,
          priority: t.priority,
          plannedStart: t.plannedStart,
          plannedEnd: t.plannedEnd,
          plannedHours: t.plannedHours,
          frequency: t.frequency,
          dailyHours: t.dailyHours
        }).catch((err) => {
          console.error(isGeneral ? "[GeneralTask Email Failed]" : "[Tasks] Assignment email failed:", err);
        });
      }
    }
    const selfTasks = createdTasks.filter(
      (t) => phase ? !t.isPrivate && t.assigneeId === ctx.userId : !t.isPrivate && (!t.assigneeId || t.assigneeId === ctx.userId)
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
                    roleDefinition: { select: { rank: true } }
                  }
                }
              }
            }),
            prisma.user.findUnique({
              where: { id: phase.project.ownerId },
              select: {
                id: true,
                role: true,
                roleDefinition: { select: { rank: true } }
              }
            })
          ]);
          const candidateMap = /* @__PURE__ */ new Map();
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
                title: "New Self-Assigned Task",
                message: `${user.name} created a self-assigned task "${selfTask.title}" in ${phase.project.name}.`,
                type: "self_task_created",
                linkUrl: `/projects/${phase.projectId}`
              }).catch((err) => {
                console.error("[Tasks] Self-task notification failed:", err);
              });
            }
          }
        } else {
          const selfUserRecord = await prisma.user.findUnique({
            where: { id: ctx.userId },
            select: { managerId: true }
          });
          const [managerUser, leadershipUsers] = await Promise.all([
            selfUserRecord?.managerId ? prisma.user.findFirst({
              where: { id: selfUserRecord.managerId, companyId, deletedAt: null },
              select: { id: true }
            }) : Promise.resolve(null),
            prisma.user.findMany({
              where: {
                companyId,
                deletedAt: null,
                OR: [
                  { role: { in: ["CEO", "CTO"], mode: "insensitive" } },
                  {
                    roleDefinition: {
                      isActive: true,
                      isSuperAdmin: false,
                      name: { in: ["CEO", "CTO"], mode: "insensitive" }
                    }
                  }
                ]
              },
              select: { id: true }
            })
          ]);
          const recipientIds = /* @__PURE__ */ new Set();
          if (managerUser) {
            recipientIds.add(managerUser.id);
          }
          for (const leader of leadershipUsers) {
            recipientIds.add(leader.id);
          }
          recipientIds.delete(ctx.userId);
          const body = `${user.name} added a general task: "${selfTask.title}" (${selfTask.category || "General Tasks"}${selfTask.plannedHours ? `, ${selfTask.plannedHours} hrs` : ""})`;
          for (const recipientId of recipientIds) {
            void createNotification({
              companyId,
              userId: recipientId,
              title: "General Task Added",
              message: body,
              type: "self_task_created",
              linkUrl: "/general-tasks",
              isPush: true
            }).catch((err) => {
              console.error("[GeneralTask Notification Failed]", err);
            });
          }
        }
      } catch (notifyErr) {
        console.error("[Tasks] Failed to notify leadership/manager for self-task:", notifyErr);
      }
    }
    res.status(201).json({
      ...createdTasks[0],
      tasks: createdTasks,
      createdCount: createdTasks.length
    });
  } catch (error) {
    console.error("Failed to create task:", error);
    res.status(500).json({ error: "Failed to create task" });
  }
});
router3.patch("/:id", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { phase: { include: { project: true } } }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canUpdateTask(ctx, task)) {
      return res.status(403).json({
        error: "Forbidden: You can only update tasks assigned to you, your subordinates, or on projects you manage."
      });
    }
    const companyId = req.tenantId;
    const validation = TaskUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const rawData = { ...validation.data };
    const parsedStart = parseTaskDate(rawData.startDate ?? rawData.plannedStart);
    const parsedEnd = parseTaskDate(rawData.endDate ?? rawData.dueDate ?? rawData.plannedEnd);
    if (parsedStart.invalid) {
      return res.status(400).json({ error: "Invalid start date format." });
    }
    if (parsedEnd.invalid) {
      return res.status(400).json({ error: "Invalid end date format." });
    }
    const incomingAssigneeIds = Array.isArray(rawData.assigneeIds) ? Array.from(new Set(rawData.assigneeIds.filter((id) => typeof id === "string" && id.trim()))) : void 0;
    const data = { ...rawData };
    delete data.companyId;
    delete data.startDate;
    delete data.endDate;
    delete data.dueDate;
    delete data.assigneeIds;
    let effectiveProjectId = task.phase?.projectId ?? null;
    if (data.phaseId && data.phaseId !== task.phaseId) {
      const targetPhase = await prisma.phase.findFirst({
        where: { id: String(data.phaseId), project: { companyId } },
        select: { id: true, projectId: true }
      });
      if (!targetPhase) {
        return res.status(400).json({ error: "Target phase does not belong to this company." });
      }
      if (task.phase && targetPhase.projectId !== task.phase.projectId) {
        return res.status(403).json({ error: "Moving tasks across projects is not permitted." });
      }
      effectiveProjectId = targetPhase.projectId;
    }
    if (data.dependsOn !== void 0 && data.dependsOn !== null && String(data.dependsOn).trim() !== "") {
      const depId = String(data.dependsOn).trim();
      if (depId === task.id) {
        return res.status(400).json({ error: "A task cannot depend on itself." });
      }
      const depWhere = {
        id: depId,
        ...buildTaskVisibilityWhere(companyId, user.id)
      };
      if (effectiveProjectId) {
        depWhere.phase = { projectId: effectiveProjectId };
      } else {
        depWhere.phaseId = null;
      }
      const depTask = await prisma.task.findFirst({
        where: depWhere,
        select: { id: true }
      });
      if (!depTask) {
        return res.status(400).json({ error: "Blocking dependency task does not exist in this scope." });
      }
      data.dependsOn = depId;
    }
    if (data.isPrivate !== void 0 && data.isPrivate !== task.isPrivate) {
      if (task.createdById !== user.id) {
        return res.status(403).json({ error: "Forbidden: Only the task creator can change private visibility." });
      }
      if (data.isPrivate === true) {
        data.assigneeId = user.id;
      }
    } else if (task.isPrivate && (data.assigneeId !== void 0 || incomingAssigneeIds !== void 0)) {
      data.assigneeId = user.id;
    }
    if (incomingAssigneeIds !== void 0 && !data.isPrivate && !task.isPrivate) {
      data.assigneeId = incomingAssigneeIds.length > 0 ? incomingAssigneeIds[0] : null;
    }
    if (parsedStart.date) data.plannedStart = parsedStart.date;
    if (parsedEnd.date) data.plannedEnd = parsedEnd.date;
    if (data.frequency !== void 0) {
      data.frequency = normalizeTaskFrequency(data.frequency);
    }
    const effectiveStart = data.plannedStart || task.plannedStart;
    const effectiveEnd = data.plannedEnd || task.plannedEnd;
    if (effectiveEnd.getTime() < effectiveStart.getTime()) {
      return res.status(400).json({ error: "End date cannot be earlier than start date." });
    }
    const isChangingAssignees = data.assigneeId !== void 0 && data.assigneeId !== task.assigneeId || incomingAssigneeIds !== void 0 && incomingAssigneeIds.length > 1;
    if (isChangingAssignees) {
      const canReassign = task.phase?.project ? canAssignProjectTasks(ctx, task.phase.project) : ctx.bypassPermissions || ctx.isExecutive || ctx.roleRank <= 2 || ctx.allSubordinateIds.length > 0;
      if (!canReassign) {
        return res.status(403).json({
          error: "Forbidden: Only authorized managers or executives can reassign tasks."
        });
      }
    }
    const effectiveFrequency = data.frequency ?? task.frequency ?? "ONE_TIME";
    const effectiveDailyHours = data.dailyHours !== void 0 ? data.dailyHours : task.dailyHours;
    if (effectiveFrequency === "DAILY" && effectiveDailyHours != null && effectiveDailyHours > 0) {
      data.plannedHours = computeEffectivePlannedHours(
        effectiveStart,
        effectiveEnd,
        data.plannedHours ?? task.plannedHours,
        effectiveFrequency,
        effectiveDailyHours
      );
    }
    if (data.state === "Completed" && task.state !== "Completed") {
      const completionCheck = await verifyTaskCompletion(task.id, companyId);
      if (!completionCheck.allowed) {
        return res.status(400).json({ error: completionCheck.reason });
      }
    }
    const effectiveIsPrivate = data.isPrivate !== void 0 ? Boolean(data.isPrivate) : task.isPrivate;
    const allTargetAssigneeIds = effectiveIsPrivate ? [user.id] : incomingAssigneeIds && incomingAssigneeIds.length > 0 ? incomingAssigneeIds : data.assigneeId ? [data.assigneeId] : [];
    if (allTargetAssigneeIds.length > 0) {
      const validAssignees = await prisma.user.findMany({
        where: { id: { in: allTargetAssigneeIds }, companyId, deletedAt: null },
        select: { id: true }
      });
      if (validAssignees.length !== allTargetAssigneeIds.length) {
        return res.status(400).json({ error: "One or more assignees do not belong to this company." });
      }
      const now = /* @__PURE__ */ new Date();
      const taskStart = data.plannedStart ? new Date(data.plannedStart) : task.plannedStart;
      const taskEnd = data.plannedEnd ? new Date(data.plannedEnd) : task.plannedEnd;
      const activeLeave = await prisma.leaveRequest.findFirst({
        where: {
          companyId,
          requestedBy: { in: allTargetAssigneeIds },
          status: "Approved",
          OR: [
            { startDate: { lte: now }, endDate: { gte: now } },
            { startDate: { lte: taskEnd }, endDate: { gte: taskStart } }
          ]
        },
        include: { requester: { select: { name: true } } }
      });
      if (activeLeave) {
        return res.status(400).json({
          error: `Cannot assign task to ${activeLeave.requester.name}: User is on approved leave (${new Date(activeLeave.startDate).toLocaleDateString()} \u2013 ${new Date(activeLeave.endDate).toLocaleDateString()}).`
        });
      }
    }
    const extraAssigneeIds = incomingAssigneeIds && incomingAssigneeIds.length > 1 ? incomingAssigneeIds.slice(1) : [];
    const { updated, createdTasks } = await prisma.$transaction(async (tx) => {
      const updatedTask = await tx.task.update({
        where: { id: task.id },
        data,
        include: {
          assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
          createdBy: { select: { id: true, name: true } },
          qualityChecks: true
        }
      });
      const extraCreated = [];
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
            state: updatedTask.state
          },
          include: {
            assignee: { select: { id: true, name: true, avatarUrl: true } },
            createdBy: { select: { id: true, name: true } },
            qualityChecks: true
          }
        });
        extraCreated.push(created);
      }
      if (task.phase?.project) {
        for (const uid of allTargetAssigneeIds) {
          await tx.projectMembership.upsert({
            where: {
              projectId_userId: {
                projectId: task.phase.project.id,
                userId: uid
              }
            },
            update: {},
            create: {
              projectId: task.phase.project.id,
              userId: uid,
              role: "Member"
            }
          });
        }
      }
      return { updated: updatedTask, createdTasks: extraCreated };
    });
    const reassignedTargets = [];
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
      const bodyMessage = isGeneral ? `You were assigned: "${t.title}" (${t.category || "General Tasks"}${t.plannedHours ? `, ${t.plannedHours} hrs planned` : ""})` : `${user.name} assigned you: "${t.title}" (${t.plannedHours} hrs planned)`;
      void createNotification({
        companyId,
        userId: t.assigneeId,
        projectId: task.phase?.project?.id,
        title: isGeneral ? "New General Task Assigned" : "Task Assigned to You",
        message: bodyMessage,
        type: "task_assignment",
        linkUrl: task.phase?.project ? `/projects/${task.phase.project.id}` : "/general-tasks"
      }).catch((notifyErr) => {
        console.error("[Tasks] Failed to notify on task reassignment:", notifyErr);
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
          ctaPath: task.phase?.project ? `/projects/${task.phase.project.id}` : "/general-tasks",
          taskTitle: t.title,
          priority: t.priority,
          plannedStart: t.plannedStart,
          plannedEnd: t.plannedEnd,
          plannedHours: t.plannedHours,
          frequency: t.frequency,
          dailyHours: t.dailyHours
        }).catch((err) => {
          console.error(isGeneral ? "[GeneralTask Email Failed]" : "[Tasks] Reassignment email failed:", err);
        });
      }
    }
    res.json({ ...updated, createdTasks });
  } catch (error) {
    console.error("Failed to update task:", error);
    res.status(500).json({ error: "Failed to update task" });
  }
});
async function verifyTaskCompletion(taskId, companyId) {
  const incompleteChecks = await prisma.qualityCheck.findMany({
    where: {
      taskId,
      mandatory: true,
      checkedAt: null
    }
  });
  if (incompleteChecks.length > 0) {
    const checkNames = incompleteChecks.map((c) => `"${c.label}"`).join(", ");
    return {
      allowed: false,
      reason: `Cannot mark task complete: mandatory quality check(s) incomplete: ${checkNames}.`
    };
  }
  const task = await prisma.task.findFirst({
    where: { id: taskId, companyId }
  });
  if (task?.dependsOn) {
    const blockingTask = await prisma.task.findFirst({
      where: { id: task.dependsOn, companyId }
    });
    if (blockingTask && blockingTask.state !== "Completed") {
      return {
        allowed: false,
        reason: `Cannot mark task complete: blocking dependency "${blockingTask.title}" is still open (${blockingTask.state}).`
      };
    }
  }
  return { allowed: true };
}
router3.post("/:id/state", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const { state } = req.body;
    if (!["Not started", "In progress", "Blocked", "Completed"].includes(state)) {
      return res.status(400).json({ error: "Invalid task state" });
    }
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { phase: { include: { project: true } } }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canUpdateTask(ctx, task)) {
      return res.status(403).json({
        error: "Forbidden: You can only update tasks assigned to you, your subordinates, or on projects you manage."
      });
    }
    if (state === "Completed") {
      const check = await verifyTaskCompletion(task.id, req.tenantId);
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
        qualityChecks: true
      }
    });
    if (!task.isPrivate && task.createdById && task.createdById !== user.id && (state === "Blocked" || state === "Completed") && task.state !== state) {
      try {
        await createNotification({
          companyId: req.tenantId,
          userId: task.createdById,
          projectId: task.phase?.project?.id,
          title: state === "Blocked" ? "Task Marked Blocked" : "Task Completed",
          message: `${user.name} marked "${task.title}" as ${state}.`,
          type: state === "Blocked" ? "task_blocked" : "task_assignment",
          linkUrl: task.phase?.project ? `/projects/${task.phase.project.id}` : "/general-tasks"
        });
      } catch (notifyErr) {
        console.error("[Tasks] Failed to notify on state change:", notifyErr);
      }
    }
    res.json(updated);
  } catch (error) {
    res.status(500).json({ error: "Failed to update task state" });
  }
});
router3.post("/:id/daily-toggle", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { phase: { include: { project: true } } }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canUpdateTask(ctx, task)) {
      return res.status(403).json({
        error: "Forbidden: You can only update tasks assigned to you, your subordinates, or on projects you manage."
      });
    }
    const dateStr = typeof req.body?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date) ? req.body.date : (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    const existingDates = Array.isArray(task.completedDates) ? task.completedDates : [];
    const alreadyDone = existingDates.includes(dateStr);
    const nextDates = alreadyDone ? existingDates.filter((d) => d !== dateStr) : [...existingDates, dateStr].sort();
    const dailyStep = Math.round(task.dailyHours || 0);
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
    const totalDays = Math.max(1, Math.floor((endDayMs - startDayMs) / 864e5) + 1);
    let nextState = task.state;
    if (!alreadyDone) {
      if (nextDates.length >= totalDays) {
        const check = await verifyTaskCompletion(task.id, req.tenantId);
        if (check.allowed) nextState = "Completed";
        else if (task.state === "Not started") nextState = "In progress";
      } else if (task.state === "Not started") {
        nextState = "In progress";
      }
    } else if (task.state === "Completed" && nextDates.length < totalDays) {
      nextState = "In progress";
    }
    const updated = await prisma.task.update({
      where: { id: task.id },
      data: {
        completedDates: nextDates,
        actualHours: nextActualHours,
        state: nextState
      },
      include: {
        assignee: { select: { id: true, name: true, avatarUrl: true } },
        createdBy: { select: { id: true, name: true } },
        qualityChecks: true
      }
    });
    res.json(updated);
  } catch (error) {
    console.error("Failed to toggle daily task completion:", error);
    res.status(500).json({ error: "Failed to update daily task completion" });
  }
});
router3.post("/:id/risk-flag", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const { reason, severity = "Medium" } = req.body;
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { phase: { include: { project: true } } }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canViewProject(ctx, task.phase.projectId)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to this project." });
    }
    const flagReason = reason && String(reason).trim() || `Task execution risk flagged on "${task.title}"`;
    const updatedTask = await prisma.task.update({
      where: { id: task.id },
      data: {
        hasRiskFlag: true,
        riskFlagReason: flagReason
      }
    });
    const existingRisk = await prisma.risk.findFirst({
      where: {
        taskId: task.id,
        closedAt: null
      }
    });
    if (existingRisk) {
      await prisma.risk.update({
        where: { id: existingRisk.id },
        data: {
          description: flagReason,
          severity: severity || existingRisk.severity,
          lastReviewedAt: /* @__PURE__ */ new Date()
        }
      });
    } else {
      await prisma.risk.create({
        data: {
          projectId: task.phase.projectId,
          taskId: task.id,
          description: flagReason,
          severity: severity || "Medium",
          mitigation: "No mitigation recorded yet.",
          ownerId: task.phase.project.ownerId,
          lastReviewedAt: /* @__PURE__ */ new Date()
        }
      });
    }
    res.json(updatedTask);
  } catch (error) {
    console.error("Failed to flag task risk:", error);
    res.status(500).json({ error: "Failed to flag task risk" });
  }
});
router3.delete("/:id/risk-flag", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { phase: { include: { project: true } } }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canViewProject(ctx, task.phase.projectId)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to this project." });
    }
    const updatedTask = await prisma.task.update({
      where: { id: task.id },
      data: {
        hasRiskFlag: false,
        riskFlagReason: null
      }
    });
    await prisma.risk.updateMany({
      where: {
        taskId: task.id,
        closedAt: null
      },
      data: {
        closedAt: /* @__PURE__ */ new Date()
      }
    });
    res.json(updatedTask);
  } catch (error) {
    res.status(500).json({ error: "Failed to clear task risk" });
  }
});
router3.post("/:id/quality-checks", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { phase: { include: { project: true } } }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canUpdateTask(ctx, task)) {
      return res.status(403).json({
        error: "Forbidden: You can only add quality checks on tasks assigned to you, your subordinates, or on projects you manage."
      });
    }
    const { label, mandatory } = req.body;
    if (!label || !label.trim()) {
      return res.status(400).json({ error: "Check label is required" });
    }
    const check = await prisma.qualityCheck.create({
      data: {
        taskId: req.params.id,
        label: label.trim(),
        mandatory: !!mandatory
      }
    });
    res.status(201).json(check);
  } catch (error) {
    res.status(500).json({ error: "Failed to add quality check" });
  }
});
router3.post("/quality-checks/:id/toggle", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const check = await prisma.qualityCheck.findFirst({
      where: { id: req.params.id, task: { companyId: req.tenantId } },
      include: { task: { include: { phase: { include: { project: true } } } } }
    });
    if (!check) {
      return res.status(404).json({ error: "Quality check not found" });
    }
    if (!canUpdateTask(ctx, check.task)) {
      return res.status(403).json({
        error: "Forbidden: You can only check off quality requirements on your assigned tasks, subordinate tasks, or projects you manage."
      });
    }
    const isChecked = !!check.checkedAt;
    const updated = await prisma.qualityCheck.update({
      where: { id: check.id },
      data: {
        checkedAt: isChecked ? null : /* @__PURE__ */ new Date(),
        checkedBy: isChecked ? null : user.id
      },
      include: {
        checker: { select: { id: true, name: true } }
      }
    });
    res.json(updated);
  } catch (error) {
    res.status(500).json({ error: "Failed to toggle quality check" });
  }
});
router3.delete("/:id", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const task = await prisma.task.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { phase: { include: { project: true } } }
    });
    if (!task || !canAccessPrivateTask(task, user.id)) {
      return res.status(404).json({ error: "Task not found" });
    }
    if (!canDeleteTask(ctx, task)) {
      return res.status(403).json({
        error: "Forbidden: Only the Project Owner or Executive leadership can delete tasks."
      });
    }
    await prisma.task.updateMany({
      where: { dependsOn: task.id, companyId: req.tenantId },
      data: { dependsOn: null }
    });
    await prisma.qualityCheck.deleteMany({
      where: { taskId: task.id }
    });
    const isProjectBaselined = !!task.phase?.project?.baselineId;
    if (task.phase && (isProjectBaselined || task.isBaselined) && !task.isPrivate) {
      await prisma.changeLogEntry.create({
        data: {
          projectId: task.phase.projectId,
          what: `Task Deleted: ${task.title}`,
          fromValue: `Planned: ${task.plannedHours} hrs`,
          toValue: "Deleted",
          actorId: user.id,
          sourceType: "TASK",
          sourceId: task.id,
          entityType: "TASK",
          entityId: task.id,
          action: "DELETE_TASK",
          details: `Task "${task.title}" deleted from phase "${task.phase.name}" by ${user.name}.`,
          changedBy: user.name
        }
      });
    }
    await prisma.task.delete({
      where: { id: task.id }
    });
    res.json({ success: true, message: `Task "${task.title}" deleted.` });
  } catch (error) {
    console.error("Failed to delete task:", error);
    res.status(500).json({ error: "Failed to delete task" });
  }
});
async function handleBulkCreatePhaseTasks(req, res) {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const companyId = req.tenantId;
    const { projectId, phaseId } = req.params;
    const ctx = await getUserHierarchyContext(user.id);
    const phase = await prisma.phase.findFirst({
      where: { id: phaseId, projectId, project: { companyId } },
      include: {
        project: {
          include: {
            memberships: { select: { userId: true } }
          }
        }
      }
    });
    if (!phase) {
      return res.status(404).json({ error: "Phase not found in this project." });
    }
    if (!canViewProject(ctx, phase.projectId)) {
      return res.status(403).json({
        error: "Forbidden: You must have access to this project to create tasks."
      });
    }
    const validation = BulkTaskCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        error: validation.error.issues[0]?.message || "Invalid bulk task payload.",
        rowErrors: validation.error.issues.map((issue) => ({
          path: issue.path.join("."),
          error: issue.message
        }))
      });
    }
    const isPostBaseline = !!phase.project.baselineId;
    const canAssignOthers = canAssignProjectTasks(ctx, phase.project);
    const allReferencedIds = /* @__PURE__ */ new Set();
    for (const item of validation.data.tasks) {
      const ids = item.assigneeIds && item.assigneeIds.length > 0 ? item.assigneeIds : item.assigneeId ? [item.assigneeId] : [];
      for (const id of ids) {
        if (id) allReferencedIds.add(id);
      }
    }
    const projectMemberPool = /* @__PURE__ */ new Set([
      phase.project.ownerId,
      ...phase.project.memberships.map((m) => m.userId)
    ]);
    const referencedArray = Array.from(allReferencedIds);
    const [activeUsers, approvedLeaves] = await Promise.all([
      referencedArray.length > 0 ? prisma.user.findMany({
        where: {
          companyId,
          id: { in: referencedArray },
          deletedAt: null,
          isSignupCompleted: true
        },
        select: { id: true, name: true }
      }) : Promise.resolve([]),
      referencedArray.length > 0 ? prisma.leaveRequest.findMany({
        where: {
          companyId,
          requestedBy: { in: referencedArray },
          status: "Approved"
        },
        include: { requester: { select: { name: true } } }
      }) : Promise.resolve([])
    ]);
    const activeUserMap = new Map(activeUsers.map((u) => [u.id, u]));
    const preparedRows = [];
    const rowErrors = [];
    const now = /* @__PURE__ */ new Date();
    for (let i = 0; i < validation.data.tasks.length; i++) {
      const item = validation.data.tasks[i];
      const frequency = normalizeTaskFrequency(item.frequency);
      const parsedStart = parseTaskDate(item.startDate ?? item.plannedStart);
      const parsedEnd = parseTaskDate(item.endDate ?? item.dueDate ?? item.plannedEnd);
      if (parsedStart.invalid) {
        rowErrors.push({ rowIndex: i, title: item.title, error: "Invalid start date format." });
        continue;
      }
      if (parsedEnd.invalid) {
        rowErrors.push({ rowIndex: i, title: item.title, error: "Invalid end date format." });
        continue;
      }
      const startDt = parsedStart.date ?? /* @__PURE__ */ new Date();
      const endDt = parsedEnd.date ?? startDt;
      if (endDt.getTime() < startDt.getTime()) {
        rowErrors.push({
          rowIndex: i,
          title: item.title,
          error: "End date cannot be earlier than start date."
        });
        continue;
      }
      const rawIds = item.assigneeIds && item.assigneeIds.length > 0 ? item.assigneeIds : item.assigneeId ? [item.assigneeId] : [];
      const dedupedIds = Array.from(new Set(rawIds.filter(Boolean)));
      const isPrivate = Boolean(item.isPrivate);
      let targetAssigneeIds;
      if (isPrivate) {
        targetAssigneeIds = [ctx.userId];
      } else if (!canAssignOthers) {
        if (dedupedIds.some((id) => id !== ctx.userId) || dedupedIds.length > 1) {
          rowErrors.push({
            rowIndex: i,
            title: item.title,
            error: "You can only create tasks assigned to yourself."
          });
          continue;
        }
        targetAssigneeIds = [ctx.userId];
      } else {
        targetAssigneeIds = dedupedIds.length > 0 ? dedupedIds : [null];
      }
      const nonNullIds = targetAssigneeIds.filter((id) => Boolean(id));
      const invalidUser = nonNullIds.find(
        (id) => !activeUserMap.has(id) || !canAssignOthers && !projectMemberPool.has(id)
      );
      if (invalidUser) {
        rowErrors.push({
          rowIndex: i,
          title: item.title,
          error: `Assignee "${invalidUser}" is not an active eligible user.`
        });
        continue;
      }
      const overlappingLeave = approvedLeaves.find(
        (lv) => nonNullIds.includes(lv.requestedBy) && (lv.startDate <= now && lv.endDate >= now || lv.startDate <= endDt && lv.endDate >= startDt)
      );
      if (overlappingLeave) {
        rowErrors.push({
          rowIndex: i,
          title: item.title,
          error: `Cannot assign task to ${overlappingLeave.requester.name}: User is on approved leave.`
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
        priority: item.priority || "Normal",
        startDt,
        endDt,
        plannedHours: effectivePlannedHours,
        frequency,
        dailyHours,
        dependsOn: item.dependsOn || null,
        isPrivate,
        targetAssigneeIds
      });
    }
    const requestedDepIds = Array.from(
      new Set(
        preparedRows.map((r) => r.dependsOn).filter((id) => typeof id === "string" && id.trim().length > 0)
      )
    );
    if (requestedDepIds.length > 0) {
      const validDeps = await prisma.task.findMany({
        where: {
          id: { in: requestedDepIds },
          ...buildTaskVisibilityWhere(companyId, user.id),
          phase: { projectId: phase.projectId }
        },
        select: { id: true }
      });
      const validDepSet = new Set(validDeps.map((d) => d.id));
      for (const row of preparedRows) {
        if (row.dependsOn && !validDepSet.has(row.dependsOn)) {
          rowErrors.push({
            rowIndex: row.rowIndex,
            title: row.title,
            error: "Blocking dependency task does not exist in this project."
          });
        }
      }
    }
    if (rowErrors.length > 0) {
      return res.status(400).json({
        error: `Validation failed on ${rowErrors.length} task row(s).`,
        rowErrors
      });
    }
    const totalPlannedCreations = preparedRows.reduce(
      (sum, row) => sum + row.targetAssigneeIds.length,
      0
    );
    if (totalPlannedCreations > 25) {
      return res.status(400).json({
        error: "Bulk request exceeds the maximum limit of 25 tasks."
      });
    }
    const allAssigneeIdsToEnsureMembership = Array.from(
      new Set(
        preparedRows.flatMap(
          (r) => r.targetAssigneeIds.filter((id) => Boolean(id))
        )
      )
    );
    const createdTasks = await prisma.$transaction(async (tx) => {
      const created = [];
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
              state: "Not started"
            },
            include: {
              assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
              qualityChecks: true
            }
          });
          created.push(t);
          if (isPostBaseline && !row.isPrivate) {
            await tx.changeLogEntry.create({
              data: {
                projectId: phase.projectId,
                what: `Task Added Post-Baseline: ${t.title}`,
                fromValue: "None",
                toValue: `Planned: ${t.plannedHours} hrs`,
                actorId: user.id,
                sourceType: "TASK_POST_BASELINE",
                sourceId: t.id,
                entityType: "TASK",
                entityId: t.id,
                action: "CREATE_POST_BASELINE",
                details: `Task "${t.title}" added to phase "${phase.name}" after project baseline.`,
                changedBy: user.name
              }
            });
          }
        }
      }
      for (const assigneeUserId of allAssigneeIdsToEnsureMembership) {
        await tx.projectMembership.upsert({
          where: {
            projectId_userId: {
              projectId: phase.projectId,
              userId: assigneeUserId
            }
          },
          update: {},
          create: {
            projectId: phase.projectId,
            userId: assigneeUserId,
            role: "Member"
          }
        });
      }
      return created;
    });
    const assignedTasks = createdTasks.filter((t) => !t.isPrivate && t.assigneeId && t.assigneeId !== ctx.userId);
    for (const t of assignedTasks) {
      try {
        await createNotification({
          companyId,
          userId: t.assigneeId,
          projectId: phase.projectId,
          title: "New Task Assigned",
          message: `You were assigned: "${t.title}" (${t.plannedHours} hrs planned)`,
          type: "task_assignment",
          linkUrl: `/projects/${phase.projectId}`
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
            dailyHours: t.dailyHours
          });
        }
      } catch (notifyErr) {
        console.error("[Tasks] Failed to send bulk assignment notification/email:", notifyErr);
      }
    }
    return res.status(201).json({
      createdCount: createdTasks.length,
      tasks: createdTasks
    });
  } catch (error) {
    console.error("Failed to bulk create tasks:", error);
    return res.status(500).json({ error: "Failed to bulk create tasks" });
  }
}
var tasks_default = router3;

// lib/currency.ts
var CURRENCY_CODE = "INR";
var CURRENCY_LOCALE = "en-IN";
var formatCurrency = (amount, options) => {
  const numericAmount = typeof amount === "number" ? amount : Number(amount) || 0;
  return new Intl.NumberFormat(CURRENCY_LOCALE, {
    style: "currency",
    currency: CURRENCY_CODE,
    maximumFractionDigits: options?.maximumFractionDigits ?? 2,
    ...options?.minimumFractionDigits !== void 0 ? { minimumFractionDigits: options.minimumFractionDigits } : {}
  }).format(numericAmount);
};

// lib/calculations.ts
function calculateProgress(tasks) {
  if (!tasks || tasks.length === 0) {
    return 0;
  }
  let totalWeight = 0;
  let completedWeight = 0;
  for (const task of tasks) {
    const weight = task.plannedHours && task.plannedHours > 0 ? task.plannedHours : 1;
    totalWeight += weight;
    if (task.state === "Completed" || task.state === "DONE") {
      completedWeight += weight;
    }
  }
  if (totalWeight === 0) return 0;
  const rawProgress = completedWeight / totalWeight * 100;
  return Math.round(rawProgress * 10) / 10;
}
function calculatePlanPercentage(projectStart, projectEnd, phases = [], asOfDate = /* @__PURE__ */ new Date()) {
  const pStart = new Date(projectStart).getTime();
  const pEnd = new Date(projectEnd).getTime();
  const now = asOfDate.getTime();
  if (now <= pStart) return 0;
  if (now >= pEnd) return 100;
  if (phases && phases.length > 0) {
    const sortedPhases = [...phases].sort(
      (a, b) => new Date(a.plannedStart).getTime() - new Date(b.plannedStart).getTime()
    );
    let cumulativeWeight = 0;
    const totalPhases = sortedPhases.length;
    const phaseWeight = 100 / totalPhases;
    for (const phase of sortedPhases) {
      const phStart = new Date(phase.plannedStart).getTime();
      const phEnd = new Date(phase.plannedEnd).getTime();
      if (now >= phEnd) {
        cumulativeWeight += phaseWeight;
      } else if (now > phStart && phEnd > phStart) {
        const phaseFraction = (now - phStart) / (phEnd - phStart);
        cumulativeWeight += phaseFraction * phaseWeight;
      }
    }
    const clamped2 = Math.min(100, Math.max(0, cumulativeWeight));
    return Math.round(clamped2 * 10) / 10;
  }
  const fraction = (now - pStart) / (pEnd - pStart);
  const clamped = Math.min(100, Math.max(0, fraction * 100));
  return Math.round(clamped * 10) / 10;
}
function calculateProjectStatus(params) {
  if (params.statusOverride) {
    const override = params.statusOverride.toUpperCase();
    if (override === "ON_TRACK" || override === "AT_RISK" || override === "OFF_TRACK") {
      return override;
    }
  }
  const { progress, plan, hasCriticalIssueOpen, hasHighRiskOpen } = params;
  if (progress < plan - 15 || hasCriticalIssueOpen) {
    return "OFF_TRACK";
  }
  if (progress < plan - 5 || hasHighRiskOpen) {
    return "AT_RISK";
  }
  return "ON_TRACK";
}
function calculateWorkload(allocatedHours, referenceHours = 37) {
  const percentage = Math.round(allocatedHours / referenceHours * 100);
  let status = "AVAILABLE";
  let statusLabel = "Available";
  if (percentage > 100) {
    status = "OVER";
    statusLabel = "Overallocated";
  } else if (percentage >= 70) {
    status = "BALANCED";
    statusLabel = "Near Capacity";
  }
  return { percentage, status, statusLabel };
}
function calculateMilestoneSlippage(baselineDate, forecastDate) {
  const bDate = new Date(baselineDate).getTime();
  const fDate = new Date(forecastDate).getTime();
  const diffDays = Math.round((fDate - bDate) / (1e3 * 60 * 60 * 24));
  if (diffDays <= 0) {
    return { days: diffDays, weeks: 0, isSlipped: false };
  }
  const weeks = Math.ceil(diffDays / 7);
  return { days: diffDays, weeks, isSlipped: true };
}
function determineApprovalRoute(input) {
  const {
    type,
    requestedAmount = 0,
    projectContingency = 0,
    movesBaselinedMilestone = false,
    requesterId,
    projectOwnerId,
    ceoId
  } = input;
  let targetRole = "ProjectOwner";
  let designatedId = projectOwnerId;
  let escalation = null;
  if (type === "Scope") {
    targetRole = "CEO";
    designatedId = ceoId;
    escalation = "Scope changes require executive sign-off from CEO.";
  } else if (type === "Timeline") {
    if (movesBaselinedMilestone) {
      targetRole = "CEO";
      designatedId = ceoId;
      escalation = "Timeline change shifts a baselined milestone (Client/CEO approval required).";
    } else {
      targetRole = "ProjectOwner";
      designatedId = projectOwnerId;
    }
  } else if (type === "Budget") {
    const isOver50k = requestedAmount > 5e4;
    const exceedsContingency = requestedAmount > projectContingency;
    if (isOver50k || exceedsContingency) {
      targetRole = "CEO";
      designatedId = ceoId;
      escalation = isOver50k ? `Budget change exceeds ${formatCurrency(5e4, { maximumFractionDigits: 0, minimumFractionDigits: 0 })} threshold (CEO approval required).` : "Budget change exceeds project contingency (CEO approval required).";
    } else {
      targetRole = "ProjectOwner";
      designatedId = projectOwnerId;
    }
  }
  if (designatedId === requesterId) {
    if (targetRole === "ProjectOwner") {
      targetRole = "CEO";
      designatedId = ceoId;
      escalation = escalation ? `${escalation} Escalate to CEO: Project Owner cannot self-approve.` : "Escalated to CEO: requester cannot self-approve their own request.";
    }
  }
  return {
    requiredRole: targetRole,
    designatedApproverId: designatedId,
    escalationReason: escalation
  };
}
function calculateBudgetHealth(params) {
  const { plannedBudget, contingency, spendToDate, planPercent } = params;
  const totalBudget = plannedBudget + contingency;
  const remaining = Math.max(0, totalBudget - spendToDate);
  const plannedSpendToDate = Math.round(plannedBudget * Math.min(100, Math.max(0, planPercent)) / 100 * 100) / 100;
  const variance = Math.round((spendToDate - plannedSpendToDate) * 100) / 100;
  const spendPercent = plannedBudget > 0 ? Math.round(spendToDate / plannedBudget * 1e3) / 10 : 0;
  const isOverBudget = spendToDate > totalBudget;
  const isWarning90Percent = plannedBudget > 0 && spendToDate / plannedBudget >= 0.9;
  return {
    totalBudget,
    remaining,
    plannedSpendToDate,
    variance,
    spendPercent,
    isOverBudget,
    isWarning90Percent
  };
}

// server/routes/projects.ts
init_authorizationService();
var router4 = Router4();
router4.use(requireTenantContext);
var ALLOWED_LOGO_MIME_TYPES = /* @__PURE__ */ new Set(["image/png", "image/jpeg", "image/webp"]);
var logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!ALLOWED_LOGO_MIME_TYPES.has(file.mimetype)) {
      cb(new Error("Invalid file type. Only PNG, JPEG, and WebP images are allowed (SVG is not permitted)."));
      return;
    }
    cb(null, true);
  }
});
async function enrichProject(project) {
  const tasks = project.phases?.flatMap((p) => p.tasks || []) || [];
  const phases = project.phases || [];
  const progress = calculateProgress(tasks);
  const plan = calculatePlanPercentage(project.startDate, project.endDate, phases);
  const hasCriticalIssueOpen = (project.issues || []).some(
    (i) => i.severity === "Critical" && i.state !== "Closed"
  );
  const hasHighRiskOpen = (project.risks || []).some(
    (r) => r.severity === "High" && !r.closedAt
  );
  const calculatedStatus = calculateProjectStatus({
    progress,
    plan,
    hasCriticalIssueOpen,
    hasHighRiskOpen,
    statusOverride: project.statusOverride
  });
  const now = /* @__PURE__ */ new Date();
  const nextMilestone = (project.milestones || []).filter((m) => !m.actualDate && new Date(m.forecastDate) >= now).sort((a, b) => new Date(a.forecastDate).getTime() - new Date(b.forecastDate).getTime())[0];
  return {
    ...project,
    metrics: {
      progress,
      plan,
      status: calculatedStatus,
      isOverridden: !!project.statusOverride,
      hasCriticalIssueOpen,
      hasHighRiskOpen,
      totalTasks: tasks.length,
      completedTasks: tasks.filter((t) => t.state === "Completed").length,
      nextMilestone: nextMilestone || null
    }
  };
}
function sanitizeProjectForRole(project, userRoleOrRankOrCanAccess, userOrExecutive, _isOwner) {
  let canAccess = false;
  if (typeof userRoleOrRankOrCanAccess === "boolean") {
    canAccess = userRoleOrRankOrCanAccess;
  } else if (userRoleOrRankOrCanAccess && typeof userRoleOrRankOrCanAccess === "object" && "roleRank" in userRoleOrRankOrCanAccess) {
    canAccess = canAccessBudget(userRoleOrRankOrCanAccess, userOrExecutive);
  } else if (typeof userOrExecutive === "boolean" && userOrExecutive) {
    canAccess = true;
  } else if (typeof userRoleOrRankOrCanAccess === "number" && userRoleOrRankOrCanAccess <= 2) {
    canAccess = true;
  }
  if (canAccess) {
    return project;
  }
  return {
    ...project,
    plannedBudget: 0,
    contingency: 0,
    spendToDate: 0,
    isBudgetRestricted: true,
    phases: project.phases?.map((ph) => ({
      ...ph,
      plannedBudget: 0,
      spendToDate: 0
    }))
  };
}
router4.get("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const whereClause = ctx.isExecutive ? { companyId: req.tenantId } : { companyId: req.tenantId, id: { in: ctx.authorizedProjectIds } };
    if (req.query.minimal === "true") {
      const minimalProjects = await prisma.project.findMany({
        where: whereClause,
        select: {
          id: true,
          name: true,
          ownerId: true,
          startDate: true,
          endDate: true,
          statusOverride: true,
          logoUrl: true
        },
        orderBy: { name: "asc" }
      });
      return res.json(minimalProjects);
    }
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    if (search) {
      whereClause.AND = [
        ...whereClause.AND || [],
        {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { goal: { contains: search, mode: "insensitive" } },
            { sponsor: { contains: search, mode: "insensitive" } },
            { owner: { name: { contains: search, mode: "insensitive" } } }
          ]
        }
      ];
    }
    const sortBy = typeof req.query.sortBy === "string" ? req.query.sortBy : "startDate";
    const sortOrder = req.query.sortOrder === "desc" ? "desc" : "asc";
    const allowedSortFields = {
      startDate: { startDate: sortOrder },
      endDate: { endDate: sortOrder },
      name: { name: sortOrder },
      createdAt: { createdAt: sortOrder }
    };
    const orderBy = allowedSortFields[sortBy] || { startDate: "asc" };
    const now = /* @__PURE__ */ new Date();
    const projects = await prisma.project.findMany({
      where: whereClause,
      select: {
        id: true,
        name: true,
        goal: true,
        sponsor: true,
        startDate: true,
        endDate: true,
        plannedBudget: true,
        contingency: true,
        spendToDate: true,
        statusOverride: true,
        logoUrl: true,
        ownerId: true,
        owner: {
          select: { id: true, name: true, email: true, role: true, avatarUrl: true }
        },
        phases: {
          where: { isArchived: false },
          select: {
            id: true,
            plannedStart: true,
            plannedEnd: true,
            order: true,
            tasks: {
              where: buildTaskVisibilityWhere(req.tenantId, user.id),
              select: {
                id: true,
                state: true,
                plannedHours: true
              }
            }
          },
          orderBy: { plannedStart: "asc" }
        },
        issues: {
          where: { severity: "Critical", state: { not: "Closed" } },
          select: { id: true, severity: true, state: true },
          take: 1
        },
        risks: {
          where: { severity: "High", closedAt: null },
          select: { id: true, severity: true, closedAt: true },
          take: 1
        },
        milestones: {
          where: { actualDate: null, forecastDate: { gte: now } },
          select: {
            id: true,
            title: true,
            forecastDate: true,
            actualDate: true
          },
          orderBy: { forecastDate: "asc" },
          take: 1
        }
      },
      orderBy
    });
    const enriched = await Promise.all(projects.map(enrichProject));
    const statusParam = typeof req.query.status === "string" ? req.query.status.toUpperCase() : "ALL";
    let filtered = enriched;
    if (statusParam && statusParam !== "ALL") {
      filtered = enriched.filter((p) => p.metrics?.status === statusParam);
    }
    const totalCount = filtered.length;
    res.setHeader("X-Total-Count", String(totalCount));
    const isPaginated = req.query.page !== void 0 || req.query.limit !== void 0;
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(String(req.query.limit || "10"), 10) || 10), 200);
    const paginatedItems = isPaginated ? filtered.slice((page - 1) * limit, page * limit) : filtered.slice(0, 500);
    const sanitized = paginatedItems.map(
      (p) => sanitizeProjectForRole(p, canAccessBudget(ctx, user))
    );
    if (isPaginated) {
      return res.json({
        projects: sanitized,
        pagination: {
          total: totalCount,
          page,
          limit,
          totalPages: Math.ceil(totalCount / limit) || 1
        }
      });
    }
    res.json(sanitized);
  } catch (error) {
    console.error("Failed to fetch projects:", error);
    res.status(500).json({ error: "Failed to retrieve projects" });
  }
});
router4.post("/", requireAuth, requirePermission("add_project"), async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const validation = ProjectCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid project input" });
    }
    const { name, goal, sponsor, startDate, endDate, plannedBudget = 0, contingency = 0, logoUrl, subProjects } = validation.data;
    const hasBudgetAccess = canAccessBudget(ctx, user);
    const effectivePlannedBudget = hasBudgetAccess ? Number(plannedBudget) : 0;
    const effectiveContingency = hasBudgetAccess ? Number(contingency) : 0;
    let designatedOwnerId = user.id;
    if (ctx.isExecutive && validation.data.ownerId) {
      const targetUser = await prisma.user.findFirst({
        where: { id: validation.data.ownerId, companyId: req.tenantId, deletedAt: null }
      });
      if (!targetUser) {
        return res.status(400).json({ error: "Designated project owner does not belong to this company." });
      }
      designatedOwnerId = targetUser.id;
    }
    const start = new Date(startDate);
    const end = new Date(endDate);
    const project = await prisma.$transaction(async (tx) => {
      const p = await tx.project.create({
        data: {
          companyId: req.tenantId,
          name,
          goal,
          sponsor,
          ownerId: designatedOwnerId,
          startDate: start,
          endDate: end,
          plannedBudget: effectivePlannedBudget,
          contingency: effectiveContingency,
          spendToDate: 0,
          logoUrl: logoUrl ?? null
        }
      });
      await tx.projectMembership.create({
        data: {
          projectId: p.id,
          userId: designatedOwnerId,
          role: "Owner"
        }
      });
      if (ctx.isExecutive && designatedOwnerId !== user.id) {
        await tx.projectMembership.create({
          data: {
            projectId: p.id,
            userId: user.id,
            role: "Executive"
          }
        });
      }
      await addAutoJoinRoleUsersToProject(tx, p.id, req.tenantId);
      if (subProjects && subProjects.length > 0) {
        const seenNames = /* @__PURE__ */ new Set();
        const uniqueSubProjects = [];
        for (const sp of subProjects) {
          const key = sp.name.trim().toLowerCase();
          if (!key || seenNames.has(key)) continue;
          seenNames.add(key);
          uniqueSubProjects.push({
            projectId: p.id,
            name: sp.name.trim(),
            type: sp.type || "APP",
            description: sp.description ?? null
          });
        }
        if (uniqueSubProjects.length > 0) {
          await tx.subProject.createMany({ data: uniqueSubProjects });
        }
      }
      await tx.changeLogEntry.create({
        data: {
          projectId: p.id,
          entityType: "PROJECT",
          entityId: p.id,
          action: "PROJECT_CREATED",
          what: "Project Created",
          fromValue: "None",
          toValue: name,
          actorId: user.id,
          sourceType: "PROJECT",
          sourceId: p.id,
          details: `Project "${name}" chartered by ${user.name} with ${formatCurrency(plannedBudget)} budget and ${formatCurrency(contingency)} contingency.`,
          changedBy: user.name
        }
      });
      return p;
    });
    const fullProject = await prisma.project.findUnique({
      where: { id: project.id },
      include: {
        owner: { select: { id: true, name: true, email: true, role: true, avatarUrl: true } },
        memberships: { include: { user: true } },
        phases: { include: { tasks: true } },
        milestones: true,
        issues: true,
        risks: true,
        subProjects: { orderBy: { createdAt: "asc" } }
      }
    });
    const enriched = await enrichProject(fullProject);
    res.status(201).json(sanitizeProjectForRole(enriched, canAccessBudget(ctx, user)));
  } catch (error) {
    console.error("Failed to create project:", error);
    res.status(500).json({ error: "Failed to create project" });
  }
});
router4.post("/logo", requireAuth, fileUploadLimiter, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const canAdd = await hasPermission(user, "add_project");
    const ownsProject = ctx.isExecutive || ctx.bypassPermissions || canAdd ? true : await prisma.project.count({ where: { companyId: req.tenantId, ownerId: user.id } }) > 0;
    if (!ownsProject) {
      return res.status(403).json({ error: "Forbidden: You are not authorized to upload project logos." });
    }
    await new Promise((resolve, reject) => {
      logoUpload.single("logo")(req, res, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
    if (!req.file) {
      return res.status(400).json({ error: 'Logo image file is required (field name: "logo").' });
    }
    const buf = req.file.buffer;
    const isPng = buf.length >= 8 && buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71 && buf[4] === 13 && buf[5] === 10 && buf[6] === 26 && buf[7] === 10;
    const isJpeg = buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255;
    const isWebp = buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
    const detectedLogoMime = isPng ? "image/png" : isJpeg ? "image/jpeg" : isWebp ? "image/webp" : null;
    if (!detectedLogoMime) {
      return res.status(400).json({
        error: "Invalid file type. Logo file contents must be a valid PNG, JPEG, or WebP image."
      });
    }
    const cloudinaryUrl2 = process.env.CLOUDINARY_URL?.trim();
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
    const apiKey = process.env.CLOUDINARY_API_KEY?.trim();
    const apiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
    const isCloudinaryConfigured = Boolean(cloudinaryUrl2 || cloudName && apiKey && apiSecret);
    if (isCloudinaryConfigured) {
      if (cloudinaryUrl2) {
        cloudinary.config({ secure: true });
      } else {
        cloudinary.config({
          cloud_name: cloudName,
          api_key: apiKey,
          api_secret: apiSecret,
          secure: true
        });
      }
      const uploadResult = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: "project-logos",
            resource_type: "image",
            transformation: {
              width: 256,
              height: 256,
              crop: "limit",
              quality: "auto",
              fetch_format: "auto"
            }
          },
          (error, result) => {
            if (error || !result?.secure_url) {
              return reject(error || new Error("Cloudinary upload failed"));
            }
            resolve({ secure_url: result.secure_url });
          }
        );
        stream.end(req.file.buffer);
      });
      return res.status(200).json({ logoUrl: uploadResult.secure_url });
    }
    if (req.file.size > 250 * 1024) {
      return res.status(400).json({
        error: "Logo must be under 250KB when cloud storage is not configured."
      });
    }
    const base64Logo = `data:${detectedLogoMime};base64,${req.file.buffer.toString("base64")}`;
    return res.status(200).json({ logoUrl: base64Logo });
  } catch (err) {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "Logo file size must not exceed 2 MB." });
      }
      return res.status(400).json({ error: err.message });
    }
    if (err?.message?.includes("Invalid file type")) {
      return res.status(400).json({ error: err.message });
    }
    console.error("[Projects] Logo upload failed:", err);
    return res.status(500).json({ error: "Failed to upload project logo" });
  }
});
router4.get("/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, req.params.id)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to this project" });
    }
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } },
            department: true,
            avatarUrl: true
          }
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
                department: true,
                avatarUrl: true
              }
            }
          }
        },
        phases: {
          orderBy: { order: "asc" },
          include: {
            tasks: {
              where: buildTaskVisibilityWhere(req.tenantId, user.id),
              include: {
                assignee: {
                  select: {
                    id: true,
                    name: true,
                    avatarUrl: true,
                    role: true,
                    roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } }
                  }
                },
                createdBy: {
                  select: { id: true, name: true }
                },
                qualityChecks: {
                  include: {
                    checker: { select: { id: true, name: true } }
                  }
                }
              },
              orderBy: { plannedStart: "asc" }
            }
          }
        },
        milestones: {
          orderBy: { forecastDate: "asc" }
        },
        issues: {
          include: {
            owner: { select: { id: true, name: true } },
            assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
            subProject: { select: { id: true, name: true, type: true } },
            raiser: { select: { id: true, name: true } },
            attachments: {
              select: {
                id: true,
                fileName: true,
                fileSize: true,
                mimeType: true,
                fileType: true,
                createdAt: true
              }
            }
          },
          orderBy: { raisedAt: "desc" }
        },
        subProjects: {
          orderBy: { createdAt: "asc" },
          include: { _count: { select: { issues: true } } }
        },
        risks: {
          include: {
            owner: { select: { id: true, name: true } }
          },
          orderBy: { severity: "desc" }
        },
        statusLogs: {
          include: {
            user: { select: { id: true, name: true } }
          },
          orderBy: { createdAt: "desc" },
          take: 20
        }
      }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const enriched = await enrichProject(project);
    const sanitized = sanitizeProjectForRole(enriched, canAccessBudget(ctx, user));
    res.json(sanitized);
  } catch (error) {
    console.error("Failed to fetch project details:", error);
    res.status(500).json({ error: "Failed to retrieve project details" });
  }
});
router4.get("/:id/summary", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, req.params.id)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to this project" });
    }
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      select: {
        id: true,
        name: true,
        startDate: true,
        endDate: true,
        statusOverride: true,
        plannedBudget: true,
        contingency: true,
        spendToDate: true,
        phases: {
          where: { isArchived: false },
          select: {
            id: true,
            plannedStart: true,
            plannedEnd: true,
            tasks: {
              where: buildTaskVisibilityWhere(req.tenantId, user.id),
              select: {
                id: true,
                state: true,
                priority: true,
                plannedHours: true,
                actualHours: true,
                assigneeId: true
              }
            }
          }
        },
        issues: {
          select: { id: true, severity: true, state: true }
        },
        risks: {
          select: { id: true, severity: true, closedAt: true }
        }
      }
    });
    if (!project) return res.status(404).json({ error: "Project not found" });
    const tasks = project.phases.flatMap((ph) => ph.tasks);
    const totalTasks = tasks.length;
    const completedTasks = tasks.filter((t) => t.state === "Completed").length;
    const inProgressTasks = tasks.filter((t) => t.state === "In progress").length;
    const notStartedTasks = tasks.filter((t) => t.state === "Not started").length;
    const blockedTasks = tasks.filter((t) => t.state === "Blocked").length;
    const highPriorityTasks = tasks.filter((t) => t.priority === "High").length;
    const totalPlannedHours = tasks.reduce((sum, t) => sum + (t.plannedHours || 0), 0);
    const totalActualHours = tasks.reduce((sum, t) => sum + (t.actualHours || 0), 0);
    const progress = calculateProgress(tasks);
    const plan = calculatePlanPercentage(project.startDate, project.endDate, project.phases);
    const hasCriticalIssueOpen = project.issues.some((i) => i.severity === "Critical" && i.state !== "Closed");
    const hasHighRiskOpen = project.risks.some((r) => r.severity === "High" && !r.closedAt);
    const status = calculateProjectStatus({
      progress,
      plan,
      hasCriticalIssueOpen,
      hasHighRiskOpen,
      statusOverride: project.statusOverride
    });
    res.json({
      projectId: project.id,
      name: project.name,
      status,
      isOverridden: !!project.statusOverride,
      progress,
      plan,
      tasks: {
        total: totalTasks,
        completed: completedTasks,
        inProgress: inProgressTasks,
        notStarted: notStartedTasks,
        blocked: blockedTasks,
        highPriority: highPriorityTasks
      },
      hours: {
        planned: totalPlannedHours,
        actual: totalActualHours,
        variance: totalActualHours - totalPlannedHours
      },
      issues: {
        total: project.issues.length,
        openCritical: project.issues.filter((i) => i.severity === "Critical" && i.state !== "Closed").length
      },
      risks: {
        total: project.risks.length,
        openHigh: project.risks.filter((r) => r.severity === "High" && !r.closedAt).length
      }
    });
  } catch (error) {
    console.error("Failed to fetch project summary:", error);
    res.status(500).json({ error: "Failed to retrieve project summary" });
  }
});
router4.patch("/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { owner: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: You can only edit projects you own or manage." });
    }
    if (req.body && req.body.ownerId !== void 0) {
      return res.status(400).json({
        error: "Project ownership cannot be changed via charter update. Use PATCH /api/projects/:id/transfer-ownership."
      });
    }
    const validation = ProjectCharterUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const data = validation.data;
    const newStart = data.startDate ? new Date(data.startDate) : project.startDate;
    const newEnd = data.endDate ? new Date(data.endDate) : project.endDate;
    if (Number.isNaN(newStart.getTime()) || Number.isNaN(newEnd.getTime())) {
      return res.status(400).json({ error: "Invalid project start or end date." });
    }
    if (newEnd.getTime() < newStart.getTime()) {
      return res.status(400).json({ error: "End date cannot be earlier than start date." });
    }
    const updateData = {};
    const changeLogs = [];
    if (data.name && data.name !== project.name) {
      updateData.name = data.name;
      changeLogs.push({
        what: "Project Name Updated",
        fromValue: project.name,
        toValue: data.name,
        details: `Project name changed from "${project.name}" to "${data.name}".`
      });
    }
    if (data.goal && data.goal !== project.goal) {
      updateData.goal = data.goal;
      changeLogs.push({
        what: "Project Goal Updated",
        fromValue: project.goal,
        toValue: data.goal,
        details: `Project strategic goal updated by ${user.name}.`
      });
    }
    if (data.sponsor && data.sponsor !== project.sponsor) {
      updateData.sponsor = data.sponsor;
      changeLogs.push({
        what: "Client Updated",
        fromValue: project.sponsor,
        toValue: data.sponsor,
        details: `Client updated from "${project.sponsor}" to "${data.sponsor}".`
      });
    }
    if (data.logoUrl !== void 0 && data.logoUrl !== project.logoUrl) {
      updateData.logoUrl = data.logoUrl;
      changeLogs.push({
        what: "Project Logo Updated",
        fromValue: project.logoUrl ? "Custom Logo" : "None",
        toValue: data.logoUrl ? "Custom Logo" : "Removed",
        details: data.logoUrl ? `Project logo updated by ${user.name}.` : `Project logo removed by ${user.name}.`
      });
    }
    if (data.startDate && new Date(data.startDate).getTime() !== project.startDate.getTime()) {
      updateData.startDate = newStart;
      changeLogs.push({
        what: "Start Date Shifted",
        fromValue: project.startDate.toISOString().split("T")[0],
        toValue: newStart.toISOString().split("T")[0],
        details: `Project start date shifted to ${newStart.toISOString().split("T")[0]}.`
      });
    }
    if (data.endDate && new Date(data.endDate).getTime() !== project.endDate.getTime()) {
      updateData.endDate = newEnd;
      changeLogs.push({
        what: "End Date Shifted",
        fromValue: project.endDate.toISOString().split("T")[0],
        toValue: newEnd.toISOString().split("T")[0],
        details: `Project end date shifted to ${newEnd.toISOString().split("T")[0]}.`
      });
    }
    const hasBudgetAccess = canAccessBudget(ctx, user);
    if (hasBudgetAccess) {
      if (data.plannedBudget !== void 0 || req.body.plannedBudget !== void 0) {
        const rawBudget = data.plannedBudget ?? req.body.plannedBudget;
        const pb = Number(rawBudget);
        if (!isNaN(pb) && pb >= 0 && pb !== project.plannedBudget) {
          updateData.plannedBudget = pb;
          changeLogs.push({
            what: "Planned Budget Updated",
            fromValue: formatCurrency(project.plannedBudget),
            toValue: formatCurrency(pb),
            details: `Project planned budget updated to ${formatCurrency(pb)}.`
          });
        }
      }
      if (data.contingency !== void 0 || req.body.contingency !== void 0) {
        const rawContingency = data.contingency ?? req.body.contingency;
        const ct = Number(rawContingency);
        if (!isNaN(ct) && ct >= 0 && ct !== project.contingency) {
          updateData.contingency = ct;
          changeLogs.push({
            what: "Contingency Updated",
            fromValue: formatCurrency(project.contingency),
            toValue: formatCurrency(ct),
            details: `Project contingency updated to ${formatCurrency(ct)}.`
          });
        }
      }
    }
    await prisma.$transaction(
      async (tx) => {
        await tx.project.update({
          where: { id: project.id },
          data: updateData
        });
        if (changeLogs.length > 0) {
          await tx.changeLogEntry.createMany({
            data: changeLogs.map((log) => ({
              projectId: project.id,
              entityType: "PROJECT",
              entityId: project.id,
              action: "CHARTER_UPDATE",
              what: log.what,
              fromValue: log.fromValue,
              toValue: log.toValue,
              actorId: user.id,
              sourceType: "PROJECT",
              sourceId: project.id,
              details: log.details,
              changedBy: user.name
            }))
          });
        }
      },
      { maxWait: 1e4, timeout: 15e3 }
    );
    const updated = await prisma.project.findUnique({
      where: { id: project.id },
      include: {
        owner: { select: { id: true, name: true, email: true, role: true, department: true, avatarUrl: true } },
        memberships: { include: { user: true } },
        phases: {
          orderBy: { order: "asc" },
          include: {
            tasks: {
              where: buildTaskVisibilityWhere(req.tenantId, user.id),
              include: {
                assignee: { select: { id: true, name: true, avatarUrl: true } },
                qualityChecks: true
              }
            }
          }
        },
        milestones: true,
        issues: true,
        risks: true,
        subProjects: { orderBy: { createdAt: "asc" } }
      }
    });
    const enriched = await enrichProject(updated);
    res.json(sanitizeProjectForRole(enriched, canAccessBudget(ctx, user)));
  } catch (error) {
    console.error("Failed to update project charter:", error);
    res.status(500).json({ error: "Failed to update project charter" });
  }
});
router4.post("/:id/status-override", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const validation = StatusOverrideSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Only the Project Owner or Executive leadership can override status" });
    }
    const previousStatus = project.statusOverride || "AUTO";
    const newStatus = validation.data.status;
    const [updatedProject, log] = await prisma.$transaction([
      prisma.project.update({
        where: { id: project.id },
        data: { statusOverride: newStatus }
      }),
      prisma.statusOverrideLog.create({
        data: {
          projectId: project.id,
          fromStatus: previousStatus,
          toStatus: newStatus,
          reason: validation.data.reason,
          overriddenBy: user.id
        }
      }),
      prisma.changeLogEntry.create({
        data: {
          projectId: project.id,
          entityType: "PROJECT",
          entityId: project.id,
          action: "STATUS_OVERRIDE",
          details: `Status overridden from ${previousStatus} to ${newStatus}. Reason: ${validation.data.reason}`,
          changedBy: user.name
        }
      })
    ]);
    res.json({ project: updatedProject, log });
  } catch (error) {
    console.error("Failed to override project status:", error);
    res.status(500).json({ error: "Failed to override status" });
  }
});
router4.delete("/:id/status-override", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: Only the Project Owner or Executive can remove status override" });
    }
    const updated = await prisma.project.update({
      where: { id: project.id },
      data: { statusOverride: null }
    });
    res.json({ message: "Status override removed", project: updated });
  } catch (error) {
    res.status(500).json({ error: "Failed to remove status override" });
  }
});
router4.get("/:id/members", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, req.params.id)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to view this project." });
    }
    const memberships = await prisma.projectMembership.findMany({
      where: { projectId: req.params.id, project: { companyId: req.tenantId } },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            department: true,
            avatarUrl: true,
            roleDefinition: { select: { rank: true, name: true } }
          }
        }
      },
      orderBy: { createdAt: "asc" }
    });
    res.json(memberships);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch project members" });
  }
});
router4.patch("/:id/transfer-ownership", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        owner: { select: { id: true, name: true, deletedAt: true } }
      }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (project.ownerId !== user.id && !ctx.bypassPermissions && !ctx.isExecutive) {
      return res.status(403).json({
        error: "Forbidden: Only the current Project Owner or an Executive can transfer project ownership."
      });
    }
    const validation = ProjectTransferOwnershipSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "newOwnerId is required" });
    }
    const { newOwnerId } = validation.data;
    if (newOwnerId === project.ownerId) {
      return res.status(400).json({ error: "This user is already the project owner." });
    }
    const targetMembership = await prisma.projectMembership.findUnique({
      where: { projectId_userId: { projectId: project.id, userId: newOwnerId } },
      include: {
        user: {
          select: { id: true, name: true, deletedAt: true, isSignupCompleted: true }
        }
      }
    });
    if (!targetMembership || !targetMembership.user || targetMembership.user.deletedAt !== null || !targetMembership.user.isSignupCompleted) {
      return res.status(400).json({
        error: "Ownership can only be transferred to an existing active member of this project."
      });
    }
    const previousOwnerId = project.ownerId;
    const previousOwnerDeleted = project.owner?.deletedAt !== null;
    await prisma.$transaction(
      async (tx) => {
        await tx.project.update({
          where: { id: project.id },
          data: { ownerId: newOwnerId }
        });
        if (!previousOwnerDeleted) {
          await tx.projectMembership.upsert({
            where: { projectId_userId: { projectId: project.id, userId: previousOwnerId } },
            create: { projectId: project.id, userId: previousOwnerId, role: "Member" },
            update: {}
          });
        }
        await tx.changeLogEntry.create({
          data: {
            projectId: project.id,
            entityType: "PROJECT",
            entityId: project.id,
            action: "OWNERSHIP_TRANSFERRED",
            what: "Project Ownership Transferred",
            fromValue: project.owner?.name || previousOwnerId,
            toValue: targetMembership.user.name,
            actorId: user.id,
            sourceType: "PROJECT",
            sourceId: project.id,
            details: `Project ownership transferred from ${project.owner?.name || previousOwnerId} to ${targetMembership.user.name} by ${user.name}.`,
            changedBy: user.name
          }
        });
      },
      { maxWait: 1e4, timeout: 15e3 }
    );
    clearUserHierarchyCache();
    try {
      await createNotification({
        userId: newOwnerId,
        projectId: project.id,
        title: "Project Ownership Transferred",
        message: `You are now the owner of project "${project.name}"`,
        type: "project_ownership_transfer",
        linkUrl: `/projects/${project.id}`
      });
    } catch (notifyErr) {
      console.error("[Projects] Ownership transfer notification failed:", notifyErr);
    }
    const updatedProject = await prisma.project.findUnique({
      where: { id: project.id },
      include: {
        owner: {
          select: { id: true, name: true, email: true, role: true, department: true, avatarUrl: true }
        },
        memberships: {
          include: {
            user: {
              select: { id: true, name: true, email: true, role: true, department: true, avatarUrl: true }
            }
          }
        }
      }
    });
    res.json(updatedProject);
  } catch (error) {
    console.error("Failed to transfer project ownership:", error);
    res.status(500).json({ error: "Failed to transfer project ownership" });
  }
});
router4.post("/:id/members", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const callerMembership = await prisma.projectMembership.findUnique({
      where: { projectId_userId: { projectId: project.id, userId: user.id } },
      select: { id: true }
    });
    const isProjectMember = project.ownerId === user.id || Boolean(callerMembership);
    const userPermissions = Array.isArray(user.permissions) ? user.permissions : await getUserPermissionKeys(user.id);
    if (!canAddProjectMember(ctx, project, userPermissions, isProjectMember)) {
      return res.status(403).json({
        error: "Forbidden: You do not have permission to add members to this project."
      });
    }
    const { userId, userIds, role = "Member" } = req.body || {};
    const isBatchRequest = Array.isArray(userIds);
    const rawIds = isBatchRequest ? userIds : userId !== void 0 ? [userId] : [];
    const normalizedIds = Array.from(
      new Set(
        rawIds.filter((id) => typeof id === "string").map((id) => id.trim()).filter(Boolean)
      )
    );
    if (normalizedIds.length === 0) {
      return res.status(400).json({ error: "At least one userId is required" });
    }
    if (normalizedIds.length > 100) {
      return res.status(400).json({ error: "Cannot add more than 100 members in a single request." });
    }
    const cleanRole = typeof role === "string" && role.trim() ? role.trim() : "Member";
    const targetUsers = await prisma.user.findMany({
      where: { id: { in: normalizedIds }, companyId: req.tenantId },
      select: { id: true, deletedAt: true, isSignupCompleted: true }
    });
    const targetUserMap = new Map(targetUsers.map((u) => [u.id, u]));
    if (!isBatchRequest) {
      const singleId = normalizedIds[0];
      const targetUser = targetUserMap.get(singleId);
      if (!targetUser || targetUser.deletedAt !== null) {
        return res.status(404).json({ error: "Target user does not exist" });
      }
      if (!targetUser.isSignupCompleted) {
        return res.status(400).json({ error: "Only active users who have completed signup can be added." });
      }
      if (targetUser.id === project.ownerId) {
        return res.status(409).json({ error: "This user is already the owner of this project." });
      }
    }
    const validIds = [];
    let invalidCount = 0;
    for (const id of normalizedIds) {
      const targetUser = targetUserMap.get(id);
      if (!targetUser || targetUser.deletedAt !== null || !targetUser.isSignupCompleted) {
        invalidCount++;
        continue;
      }
      if (targetUser.id === project.ownerId) {
        invalidCount++;
        continue;
      }
      validIds.push(id);
    }
    if (validIds.length === 0) {
      return res.status(400).json({
        error: "No eligible active users found to add to this project."
      });
    }
    const existingMemberships = await prisma.projectMembership.findMany({
      where: { projectId: project.id, userId: { in: validIds } },
      select: { userId: true }
    });
    const existingSet = new Set(existingMemberships.map((m) => m.userId));
    const idsToAdd = validIds.filter((id) => !existingSet.has(id));
    if (idsToAdd.length === 0) {
      return res.status(409).json({
        error: isBatchRequest ? "All selected users are already members of this project." : "User is already a member of this project."
      });
    }
    const createdMemberships = await prisma.$transaction(async (tx) => {
      await tx.projectMembership.createMany({
        data: idsToAdd.map((uid) => ({
          projectId: project.id,
          userId: uid,
          role: cleanRole
        })),
        skipDuplicates: true
      });
      return tx.projectMembership.findMany({
        where: { projectId: project.id, userId: { in: idsToAdd } },
        include: {
          user: {
            select: { id: true, name: true, email: true, role: true, avatarUrl: true }
          }
        }
      });
    });
    for (const uid of idsToAdd) {
      clearUserHierarchyCache(uid);
    }
    if (!isBatchRequest) {
      return res.status(201).json(createdMemberships[0]);
    }
    res.status(201).json({
      addedCount: createdMemberships.length,
      skippedCount: existingSet.size + invalidCount,
      memberships: createdMemberships
    });
  } catch (error) {
    res.status(500).json({ error: "Failed to add project member" });
  }
});
router4.get("/:id/member-candidates", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      select: {
        id: true,
        ownerId: true,
        memberships: { select: { userId: true } }
      }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const isProjectMember = project.ownerId === user.id || project.memberships.some((m) => m.userId === user.id);
    const userPermissions = Array.isArray(user.permissions) ? user.permissions : await getUserPermissionKeys(user.id);
    if (!canAddProjectMember(ctx, project, userPermissions, isProjectMember)) {
      return res.status(403).json({
        error: "Forbidden: You do not have permission to view member candidates for this project."
      });
    }
    const excludedIds = Array.from(
      /* @__PURE__ */ new Set([project.ownerId, ...project.memberships.map((m) => m.userId)])
    );
    const candidates = await prisma.user.findMany({
      where: {
        companyId: req.tenantId,
        deletedAt: null,
        isSignupCompleted: true,
        id: { notIn: excludedIds }
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        avatarUrl: true
      },
      orderBy: { name: "asc" }
    });
    res.json(candidates);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch member candidates" });
  }
});
router4.patch("/:id/members/:userId", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: Only the Project Owner or Executive can manage project team members." });
    }
    const targetUserId = req.params.userId;
    if (targetUserId === project.ownerId) {
      return res.status(400).json({ error: "Cannot change the Project Owner role here." });
    }
    const rawRole = typeof req.body?.role === "string" ? req.body.role.trim() : "";
    if (!rawRole) {
      return res.status(400).json({ error: "role is required" });
    }
    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId },
      select: { id: true, deletedAt: true }
    });
    if (!targetUser || targetUser.deletedAt) {
      return res.status(404).json({ error: "Target user not found" });
    }
    const membership = await prisma.projectMembership.upsert({
      where: { projectId_userId: { projectId: project.id, userId: targetUserId } },
      create: { projectId: project.id, userId: targetUserId, role: rawRole },
      update: { role: rawRole },
      include: {
        user: {
          select: { id: true, name: true, email: true, role: true, avatarUrl: true }
        }
      }
    });
    res.json(membership);
  } catch (error) {
    res.status(500).json({ error: "Failed to update project member role" });
  }
});
router4.delete("/:id/members/:userId", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: Only the Project Owner or Executive can manage project team members." });
    }
    const targetUserId = req.params.userId;
    if (targetUserId === project.ownerId) {
      return res.status(400).json({ error: "Transfer project ownership before removing the owner." });
    }
    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "Target user not found" });
    }
    const targetIsLeadership = Boolean(targetUser.roleDefinition?.isExecutive) || Boolean(targetUser.roleDefinition?.bypassPermissions) || targetUser.roleDefinition?.rank !== void 0 && targetUser.roleDefinition.rank <= 2 || Boolean(targetUser.roleDefinition?.autoAddToProjects);
    if (!ctx.isExecutive && !ctx.bypassPermissions && targetIsLeadership) {
      return res.status(403).json({
        error: "Forbidden: Project owners cannot remove executive leadership (CEO / CTO) from project membership."
      });
    }
    await prisma.projectMembership.deleteMany({
      where: { projectId: project.id, userId: targetUserId }
    });
    res.json({ success: true, message: "Member removed from project." });
  } catch (error) {
    res.status(500).json({ error: "Failed to remove project member" });
  }
});
router4.get("/:id/sub-projects", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, req.params.id)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to view this project." });
    }
    const subProjects = await prisma.subProject.findMany({
      where: { projectId: req.params.id, project: { companyId: req.tenantId } },
      orderBy: { createdAt: "asc" },
      include: { _count: { select: { issues: true } } }
    });
    res.json(subProjects);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch sub-projects" });
  }
});
router4.post("/:id/sub-projects", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({ where: { id: req.params.id, companyId: req.tenantId } });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: Only the Project Owner or Executive can manage sub-projects." });
    }
    const validation = SubProjectCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid sub-project input" });
    }
    const { name, type, description } = validation.data;
    const duplicate = await prisma.subProject.findFirst({
      where: {
        projectId: project.id,
        name: { equals: name, mode: "insensitive" }
      }
    });
    if (duplicate) {
      return res.status(409).json({ error: `A sub-project named "${name}" already exists in this project.` });
    }
    const created = await prisma.subProject.create({
      data: {
        projectId: project.id,
        name,
        type,
        description: description ?? null
      },
      include: { _count: { select: { issues: true } } }
    });
    res.status(201).json(created);
  } catch (error) {
    if (error?.code === "P2002") {
      return res.status(409).json({ error: "A sub-project with that name already exists in this project." });
    }
    res.status(500).json({ error: "Failed to create sub-project" });
  }
});
router4.patch("/:id/sub-projects/:subProjectId", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({ where: { id: req.params.id, companyId: req.tenantId } });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: Only the Project Owner or Executive can manage sub-projects." });
    }
    const existing = await prisma.subProject.findUnique({ where: { id: req.params.subProjectId } });
    if (!existing || existing.projectId !== project.id) {
      return res.status(404).json({ error: "Sub-project not found in this project" });
    }
    const validation = SubProjectUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid sub-project input" });
    }
    const { name, type, description } = validation.data;
    if (name !== void 0 && name.toLowerCase() !== existing.name.toLowerCase()) {
      const duplicate = await prisma.subProject.findFirst({
        where: {
          projectId: project.id,
          id: { not: existing.id },
          name: { equals: name, mode: "insensitive" }
        }
      });
      if (duplicate) {
        return res.status(409).json({ error: `A sub-project named "${name}" already exists in this project.` });
      }
    }
    const updated = await prisma.subProject.update({
      where: { id: existing.id },
      data: {
        ...name !== void 0 ? { name } : {},
        ...type !== void 0 ? { type } : {},
        ...description !== void 0 ? { description } : {}
      },
      include: { _count: { select: { issues: true } } }
    });
    res.json(updated);
  } catch (error) {
    if (error?.code === "P2002") {
      return res.status(409).json({ error: "A sub-project with that name already exists in this project." });
    }
    res.status(500).json({ error: "Failed to update sub-project" });
  }
});
router4.delete("/:id/sub-projects/:subProjectId", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({ where: { id: req.params.id, companyId: req.tenantId } });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: Only the Project Owner or Executive can manage sub-projects." });
    }
    const existing = await prisma.subProject.findUnique({ where: { id: req.params.subProjectId } });
    if (!existing || existing.projectId !== project.id) {
      return res.status(404).json({ error: "Sub-project not found in this project" });
    }
    await prisma.subProject.delete({ where: { id: existing.id } });
    res.json({ deleted: true, id: existing.id });
  } catch (error) {
    res.status(500).json({ error: "Failed to delete sub-project" });
  }
});
router4.get("/:id/assignable-members", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, req.params.id)) {
      return res.status(403).json({ error: "Forbidden: You do not have access to view this project." });
    }
    const project = await prisma.project.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      select: {
        ownerId: true,
        memberships: { select: { userId: true } }
      }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const candidateIds = Array.from(
      /* @__PURE__ */ new Set([project.ownerId, ...project.memberships.map((m) => m.userId)])
    );
    const activeMembers = await prisma.user.findMany({
      where: {
        companyId: req.tenantId,
        id: { in: candidateIds },
        deletedAt: null,
        isSignupCompleted: true
      },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        avatarUrl: true
      },
      orderBy: { name: "asc" }
    });
    res.json(activeMembers);
  } catch (error) {
    res.status(500).json({ error: "Failed to fetch assignable project members" });
  }
});
router4.post("/:projectId/phases/:phaseId/tasks/bulk", requireAuth, handleBulkCreatePhaseTasks);
var projects_default = router4;

// server/routes/phases.ts
init_prisma();
import { Router as Router5 } from "express";
init_authorizationService();
var router5 = Router5();
router5.use(requireTenantContext);
router5.post("/projects/:projectId/phases", requireAuth, async (req, res) => {
  try {
    const { projectId } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const validation = PhaseCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      include: { phases: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: You can only create phases for projects you own or manage." });
    }
    const existing = await prisma.phase.findUnique({
      where: {
        projectId_name: {
          projectId,
          name: validation.data.name
        }
      }
    });
    if (existing) {
      return res.status(400).json({ error: `Phase with name "${validation.data.name}" already exists in this project.` });
    }
    const nextOrder = (project.phases.length || 0) + 1;
    const phase = await prisma.phase.create({
      data: {
        projectId,
        name: validation.data.name,
        plannedStart: new Date(validation.data.plannedStart),
        plannedEnd: new Date(validation.data.plannedEnd),
        order: validation.data.order || nextOrder
      }
    });
    if (project.baselineId) {
      await prisma.changeLogEntry.create({
        data: {
          projectId,
          entityType: "PHASE",
          entityId: phase.id,
          action: "CREATE_POST_BASELINE",
          details: `Phase "${phase.name}" created after baseline was established.`,
          changedBy: user.name
        }
      });
    }
    res.status(201).json(phase);
  } catch (error) {
    console.error("Failed to create phase:", error);
    res.status(500).json({ error: "Failed to create phase" });
  }
});
router5.patch("/phases/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { name, plannedStart, plannedEnd } = req.body;
    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!phase) {
      return res.status(404).json({ error: "Phase not found" });
    }
    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: "Forbidden: You can only update phases on projects you own or manage." });
    }
    const updateData = {};
    if (name) {
      const renameCheck = PhaseRenameSchema.safeParse({ name });
      if (!renameCheck.success) {
        return res.status(400).json({ error: renameCheck.error.issues[0]?.message || "Invalid input" });
      }
      const duplicate = await prisma.phase.findFirst({
        where: {
          projectId: phase.projectId,
          name,
          id: { not: id }
        }
      });
      if (duplicate) {
        return res.status(400).json({ error: `Another phase is already named "${name}".` });
      }
      updateData.name = name;
    }
    if (plannedStart !== void 0) {
      const parsedStart = new Date(plannedStart);
      if (Number.isNaN(parsedStart.getTime())) {
        return res.status(400).json({ error: "Invalid planned start date." });
      }
      updateData.plannedStart = parsedStart;
    }
    if (plannedEnd !== void 0) {
      const parsedEnd = new Date(plannedEnd);
      if (Number.isNaN(parsedEnd.getTime())) {
        return res.status(400).json({ error: "Invalid planned end date." });
      }
      updateData.plannedEnd = parsedEnd;
    }
    const effectiveStart = updateData.plannedStart ?? phase.plannedStart;
    const effectiveEnd = updateData.plannedEnd ?? phase.plannedEnd;
    if (effectiveEnd.getTime() < effectiveStart.getTime()) {
      return res.status(400).json({ error: "End date cannot be earlier than start date." });
    }
    const updated = await prisma.phase.update({
      where: { id },
      data: updateData
    });
    res.json(updated);
  } catch (error) {
    console.error("Failed to update phase:", error);
    res.status(500).json({ error: "Failed to update phase" });
  }
});
router5.post("/phases/:id/archive", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!phase) {
      return res.status(404).json({ error: "Phase not found" });
    }
    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: "Forbidden: You can only archive phases on projects you own or manage." });
    }
    const updated = await prisma.phase.update({
      where: { id },
      data: { isArchived: true }
    });
    res.json({ message: "Phase archived successfully", phase: updated });
  } catch (error) {
    res.status(500).json({ error: "Failed to archive phase" });
  }
});
router5.post("/phases/:id/unarchive", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!phase) {
      return res.status(404).json({ error: "Phase not found" });
    }
    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: "Forbidden: You can only unarchive phases on projects you own or manage." });
    }
    const updated = await prisma.phase.update({
      where: { id },
      data: { isArchived: false }
    });
    res.json({ message: "Phase unarchived successfully", phase: updated });
  } catch (error) {
    res.status(500).json({ error: "Failed to unarchive phase" });
  }
});
router5.delete("/phases/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!phase) {
      return res.status(404).json({ error: "Phase not found" });
    }
    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: "Forbidden: You can only delete phases on projects you own or manage." });
    }
    const taskCount = await prisma.task.count({
      where: { phaseId: id }
    });
    if (taskCount > 0) {
      return res.status(400).json({
        error: `A phase containing tasks cannot be deleted (${taskCount} tasks exist). It can only be renamed or archived.`
      });
    }
    await prisma.phase.delete({ where: { id } });
    res.json({ message: "Empty phase deleted successfully" });
  } catch (error) {
    res.status(500).json({ error: "Failed to delete phase" });
  }
});
var phases_default = router5;

// server/routes/issues.ts
init_prisma();
import { Router as Router6 } from "express";
import multer2 from "multer";
init_authorizationService();

// server/services/evidenceService.ts
import crypto6 from "crypto";
import path3 from "path";

// server/services/s3Service.ts
import fs from "fs";
import path2 from "path";
import { v2 as cloudinary2 } from "cloudinary";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
var MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;
var ALLOWED_EXTENSIONS = /* @__PURE__ */ new Set(["pdf", "xlsx", "docx", "dwg", "png", "jpg", "jpeg"]);
var isVercel = !!process.env.VERCEL;
var LOCAL_S3_DIR = isVercel ? path2.join("/tmp", "storage", "s3") : path2.join(process.cwd(), "storage", "s3");
try {
  if (!fs.existsSync(LOCAL_S3_DIR)) {
    fs.mkdirSync(LOCAL_S3_DIR, { recursive: true });
  }
} catch {
}
var cloudinaryCloudName = process.env.CLOUDINARY_CLOUD_NAME?.trim();
var cloudinaryApiKey = process.env.CLOUDINARY_API_KEY?.trim();
var cloudinaryApiSecret = process.env.CLOUDINARY_API_SECRET?.trim();
var cloudinaryUrl = process.env.CLOUDINARY_URL?.trim();
var hasCloudinaryCredentials = !!(cloudinaryUrl || cloudinaryCloudName && cloudinaryApiKey && cloudinaryApiSecret);
if (hasCloudinaryCredentials) {
  if (cloudinaryUrl) {
    cloudinary2.config({ secure: true });
  } else {
    cloudinary2.config({
      cloud_name: cloudinaryCloudName,
      api_key: cloudinaryApiKey,
      api_secret: cloudinaryApiSecret,
      secure: true
    });
  }
}
var s3Bucket = process.env.AWS_S3_BUCKET || "fern-foley-documents-vault";
var hasAwsCredentials = !!(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY);
var s3Client = hasAwsCredentials ? new S3Client({
  region: process.env.AWS_REGION || "eu-west-2",
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
  }
}) : null;
var CANONICAL_MIME_BY_EXT = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  dwg: "application/acad"
};
function matchesMagicBytes(ext, buffer) {
  if (!buffer || buffer.length < 4) return false;
  switch (ext) {
    case "pdf":
      return buffer.length >= 5 && buffer[0] === 37 && buffer[1] === 80 && buffer[2] === 68 && buffer[3] === 70 && buffer[4] === 45;
    case "png":
      return buffer.length >= 8 && buffer[0] === 137 && buffer[1] === 80 && buffer[2] === 78 && buffer[3] === 71 && buffer[4] === 13 && buffer[5] === 10 && buffer[6] === 26 && buffer[7] === 10;
    case "jpg":
    case "jpeg":
      return buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
    case "docx":
    case "xlsx":
      return buffer[0] === 80 && buffer[1] === 75 && buffer[2] === 3 && buffer[3] === 4;
    case "dwg":
      return buffer[0] === 65 && buffer[1] === 67 && buffer[2] === 49 && buffer[3] === 48;
    default:
      return false;
  }
}
function resolveSafeLocalPath(key) {
  if (!key || typeof key !== "string" || key.includes("\0")) {
    throw new Error("Invalid storage key");
  }
  const normalizedKey = key.replace(/\\/g, "/");
  const segments = normalizedKey.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new Error("Invalid storage key: path traversal detected");
  }
  const baseDir = path2.resolve(LOCAL_S3_DIR);
  const resolved = path2.resolve(baseDir, key);
  if (resolved !== baseDir && !resolved.startsWith(baseDir + path2.sep)) {
    throw new Error("Invalid storage key: path escapes local storage root");
  }
  return resolved;
}
function validateFileType(fileName, buffer) {
  const parts = fileName.split(".");
  if (parts.length < 2) {
    return {
      valid: false,
      error: "File must have a valid extension (.pdf, .xlsx, .docx, .dwg, .png, .jpg)",
      extension: "",
      canonicalMimeType: "application/octet-stream"
    };
  }
  const ext = parts[parts.length - 1].toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: `File extension .${ext} is not allowed. Allowed types: PDF, XLSX, DOCX, DWG, PNG, JPG.`,
      extension: ext,
      canonicalMimeType: "application/octet-stream"
    };
  }
  if (!buffer || !matchesMagicBytes(ext, buffer)) {
    return {
      valid: false,
      error: `File contents do not match the .${ext} file signature.`,
      extension: ext,
      canonicalMimeType: "application/octet-stream"
    };
  }
  return {
    valid: true,
    extension: ext.toUpperCase(),
    canonicalMimeType: CANONICAL_MIME_BY_EXT[ext] || "application/octet-stream"
  };
}
async function uploadToS3(params) {
  if (hasCloudinaryCredentials) {
    const ext = path2.extname(params.key).toLowerCase().replace(".", "");
    const isImage = ["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(ext);
    const resourceType = isImage ? "image" : "raw";
    const publicId = isImage ? params.key.replace(/\.[^/.]+$/, "") : params.key;
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary2.uploader.upload_stream(
        {
          public_id: publicId,
          resource_type: resourceType,
          overwrite: true
        },
        (error, result) => {
          if (error || !result) {
            console.error("[s3Service] Cloudinary upload failed:", error);
            return reject(error || new Error("Cloudinary upload returned empty response"));
          }
          resolve({
            s3Key: result.secure_url,
            s3Bucket: "cloudinary"
          });
        }
      );
      uploadStream.end(params.body);
    });
  }
  if (s3Client && hasAwsCredentials) {
    await s3Client.send(
      new PutObjectCommand({
        Bucket: s3Bucket,
        Key: params.key,
        Body: params.body,
        ContentType: params.contentType
      })
    );
    return { s3Key: params.key, s3Bucket };
  }
  const destPath = resolveSafeLocalPath(params.key);
  const destDir = path2.dirname(destPath);
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }
  fs.writeFileSync(destPath, params.body);
  return { s3Key: params.key, s3Bucket: "local" };
}
async function getFromS3(key) {
  if (key.startsWith("http://") || key.startsWith("https://")) {
    let parsedUrl;
    try {
      parsedUrl = new URL(key);
    } catch {
      throw new Error("Invalid remote storage URL");
    }
    const extraHosts = (process.env.ALLOWED_EXTERNAL_ASSET_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
    const allowedHosts = /* @__PURE__ */ new Set(["res.cloudinary.com", ...extraHosts]);
    const hostname = parsedUrl.hostname.toLowerCase();
    if (parsedUrl.protocol !== "https:" || !allowedHosts.has(hostname)) {
      throw new Error("Blocked remote storage URL host");
    }
    const response = await fetch(parsedUrl.toString());
    if (!response.ok) {
      throw new Error(`Failed to retrieve file from remote storage (HTTP ${response.status})`);
    }
    const arrayBuffer = await response.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      contentType: response.headers.get("content-type") || "application/octet-stream"
    };
  }
  if (s3Client && hasAwsCredentials) {
    const response = await s3Client.send(
      new GetObjectCommand({
        Bucket: s3Bucket,
        Key: key
      })
    );
    const streamToBuffer = (stream) => new Promise((resolve, reject) => {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("error", reject);
      stream.on("end", () => resolve(Buffer.concat(chunks)));
    });
    const buffer2 = await streamToBuffer(response.Body);
    return { buffer: buffer2, contentType: response.ContentType || "application/octet-stream" };
  }
  const filePath = resolveSafeLocalPath(key);
  if (!fs.existsSync(filePath)) {
    throw new Error("File not found in storage");
  }
  const buffer = fs.readFileSync(filePath);
  return { buffer, contentType: "application/octet-stream" };
}
async function deleteFromS3(key) {
  try {
    if (!key) return true;
    if (hasCloudinaryCredentials) {
      const cloudinaryUrlMatch = key.match(
        /\/res\.cloudinary\.com\/[^\/]+\/(image|raw|video)\/upload\/(?:[a-zA-Z0-9_,]+\/)*(?:v\d+\/)?([^?#]+)/
      );
      if (cloudinaryUrlMatch) {
        const resourceType = cloudinaryUrlMatch[1];
        let publicId = decodeURIComponent(cloudinaryUrlMatch[2]);
        if (resourceType === "image") {
          publicId = publicId.replace(/\.[a-zA-Z0-9]+$/, "");
        }
        try {
          const res = await cloudinary2.uploader.destroy(publicId, { resource_type: resourceType });
          console.log(`[s3Service] Cloudinary destroy result for "${publicId}" (${resourceType}):`, res);
          if (res?.result === "not found") {
            const altType = resourceType === "image" ? "raw" : "image";
            const altId = altType === "image" ? publicId.replace(/\.[a-zA-Z0-9]+$/, "") : publicId;
            const retryRes = await cloudinary2.uploader.destroy(altId, { resource_type: altType });
            console.log(`[s3Service] Cloudinary retry destroy result for "${altId}" (${altType}):`, retryRes);
          }
        } catch (cErr) {
          console.warn(`[s3Service] Error calling cloudinary.uploader.destroy for "${publicId}":`, cErr);
        }
        return true;
      }
      if (!key.startsWith("http://") && !key.startsWith("https://")) {
        const ext = path2.extname(key).toLowerCase().replace(".", "");
        const isImage = ["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(ext);
        const resourceType = isImage ? "image" : "raw";
        const publicId = isImage ? key.replace(/\.[^/.]+$/, "") : key;
        try {
          const res = await cloudinary2.uploader.destroy(publicId, { resource_type: resourceType });
          console.log(`[s3Service] Cloudinary direct destroy result for "${publicId}" (${resourceType}):`, res);
        } catch (cErr) {
        }
      }
    }
    if (s3Client && hasAwsCredentials && !key.startsWith("http://") && !key.startsWith("https://")) {
      await s3Client.send(
        new DeleteObjectCommand({
          Bucket: s3Bucket,
          Key: key
        })
      );
      return true;
    }
    if (!key.startsWith("http://") && !key.startsWith("https://")) {
      const filePath = resolveSafeLocalPath(key);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    return true;
  } catch (err) {
    console.warn(`[s3Service] Failed to delete object with key "${key}":`, err);
    return false;
  }
}

// server/services/evidenceService.ts
var MAX_EVIDENCE_FILE_SIZE_BYTES = 5 * 1024 * 1024;
var MAX_EVIDENCE_ATTACHMENTS = 5;
var ALLOWED_IMAGE_EXTENSIONS = /* @__PURE__ */ new Set(["png", "jpg", "jpeg", "webp"]);
var ALLOWED_DOCUMENT_EXTENSIONS = /* @__PURE__ */ new Set(["pdf", "txt", "doc", "docx", "xls", "xlsx"]);
var ALLOWED_EXTENSIONS2 = /* @__PURE__ */ new Set([
  ...ALLOWED_IMAGE_EXTENSIONS,
  ...ALLOWED_DOCUMENT_EXTENSIONS
]);
var MIME_TYPE_MAP = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  pdf: "application/pdf",
  txt: "text/plain",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
};
var DANGEROUS_EXTENSIONS = /* @__PURE__ */ new Set([
  "exe",
  "bat",
  "cmd",
  "sh",
  "php",
  "js",
  "mjs",
  "cjs",
  "ts",
  "vbs",
  "scr",
  "msi",
  "jar",
  "ps1",
  "py",
  "pl",
  "rb",
  "hta",
  "cpl",
  "gadget",
  "wsf",
  "com"
]);
function verifyMagicBytes(buffer, ext) {
  if (!buffer || buffer.length === 0) return false;
  if (buffer.length >= 2 && buffer[0] === 77 && buffer[1] === 90) {
    return false;
  }
  if (buffer.length >= 4 && buffer[0] === 127 && buffer[1] === 69 && buffer[2] === 76 && buffer[3] === 70) {
    return false;
  }
  if (buffer.length >= 2 && buffer[0] === 35 && buffer[1] === 33) {
    return false;
  }
  switch (ext) {
    case "png":
      return buffer.length >= 8 && buffer[0] === 137 && buffer[1] === 80 && buffer[2] === 78 && buffer[3] === 71 && buffer[4] === 13 && buffer[5] === 10 && buffer[6] === 26 && buffer[7] === 10;
    case "jpg":
    case "jpeg":
      return buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255;
    case "webp":
      return buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP";
    case "pdf":
      return buffer.length >= 4 && buffer.toString("ascii", 0, 4) === "%PDF";
    case "docx":
    case "xlsx":
      return buffer.length >= 4 && buffer[0] === 80 && buffer[1] === 75 && (buffer[2] === 3 || buffer[2] === 5 || buffer[2] === 7) && (buffer[3] === 4 || buffer[3] === 6 || buffer[3] === 8);
    case "doc":
    case "xls":
      return buffer.length >= 8 && buffer[0] === 208 && buffer[1] === 207 && buffer[2] === 17 && buffer[3] === 224 && buffer[4] === 161 && buffer[5] === 177 && buffer[6] === 26 && buffer[7] === 225;
    case "txt":
      const checkLength = Math.min(buffer.length, 1024);
      for (let i = 0; i < checkLength; i++) {
        if (buffer[i] === 0) return false;
      }
      return true;
    default:
      return false;
  }
}
function validateEvidenceFile(file) {
  if (!file || !file.originalname) {
    return {
      valid: false,
      error: "File is required and must have a valid filename.",
      extension: "",
      mimeType: "",
      fileType: "DOCUMENT"
    };
  }
  if (file.size > MAX_EVIDENCE_FILE_SIZE_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
    return {
      valid: false,
      error: `File "${file.originalname}" (${sizeMb} MB) exceeds the maximum allowed size of 5 MB.`,
      extension: "",
      mimeType: "",
      fileType: "DOCUMENT"
    };
  }
  const rawExt = path3.extname(file.originalname).replace(/^\./, "").toLowerCase().trim();
  if (!rawExt) {
    return {
      valid: false,
      error: `File "${file.originalname}" must have a valid extension (.png, .jpg, .webp, .pdf, .txt, .docx, .xlsx).`,
      extension: "",
      mimeType: "",
      fileType: "DOCUMENT"
    };
  }
  if (DANGEROUS_EXTENSIONS.has(rawExt)) {
    return {
      valid: false,
      error: `File type .${rawExt} is prohibited for security reasons.`,
      extension: rawExt,
      mimeType: "",
      fileType: "DOCUMENT"
    };
  }
  if (!ALLOWED_EXTENSIONS2.has(rawExt)) {
    return {
      valid: false,
      error: `Unsupported file format .${rawExt}. Supported types are: PNG, JPG, JPEG, WEBP, PDF, TXT, DOC, DOCX, XLS, XLSX.`,
      extension: rawExt,
      mimeType: "",
      fileType: "DOCUMENT"
    };
  }
  if (file.buffer && !verifyMagicBytes(file.buffer, rawExt)) {
    return {
      valid: false,
      error: `File content does not match its claimed file extension .${rawExt}. File verification failed.`,
      extension: rawExt,
      mimeType: "",
      fileType: "DOCUMENT"
    };
  }
  const fileType = ALLOWED_IMAGE_EXTENSIONS.has(rawExt) ? "IMAGE" : "DOCUMENT";
  const canonicalMime = MIME_TYPE_MAP[rawExt] || file.mimetype || "application/octet-stream";
  return {
    valid: true,
    extension: rawExt,
    mimeType: canonicalMime,
    fileType
  };
}
function generateEvidenceStorageKey(tenantId, projectId, originalName, ext) {
  const baseName = path3.basename(originalName, path3.extname(originalName)).replace(/[^a-zA-Z0-9_-]/g, "_").substring(0, 50);
  const safeTenantId = String(tenantId).replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeProjectId = projectId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const uniqueToken = crypto6.randomUUID();
  const timestamp = Date.now();
  return `tenants/${safeTenantId}/issues/${safeProjectId}/${timestamp}-${uniqueToken}-${baseName}.${ext}`;
}
async function storeEvidenceAttachment(params) {
  const s3Key = generateEvidenceStorageKey(params.tenantId, params.projectId, params.file.originalname, params.validation.extension);
  return await uploadToS3({
    key: s3Key,
    body: params.file.buffer,
    contentType: params.validation.mimeType
  });
}
async function cleanupEvidenceFiles(s3Keys) {
  if (!s3Keys || s3Keys.length === 0) return;
  await Promise.allSettled(
    s3Keys.map(async (key) => {
      try {
        await deleteFromS3(key);
      } catch (err) {
        console.warn(`[EvidenceService] Failed to clean up orphaned key "${key}":`, err);
      }
    })
  );
}

// server/services/issueExportService.ts
import ExcelJS from "exceljs";
function sanitizeExcelCell(value) {
  if (value === null || value === void 0) return "";
  const str = String(value);
  const trimmed = str.trimStart();
  if (trimmed.length > 0 && /^[=+\-@]/.test(trimmed)) {
    return `'${str}`;
  }
  return str;
}
function resolveAttachmentAbsoluteUrl(issueId, attachmentIdOrUrl, baseUrl) {
  if (/^https?:\/\//i.test(attachmentIdOrUrl)) {
    return attachmentIdOrUrl;
  }
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  if (attachmentIdOrUrl.startsWith("/")) {
    return `${normalizedBase}${attachmentIdOrUrl}`;
  }
  return `${normalizedBase}/api/issues/${encodeURIComponent(issueId)}/attachments/${encodeURIComponent(attachmentIdOrUrl)}`;
}
function classifyFileType(att) {
  const mime = (att.mimeType || "").toLowerCase();
  const type = (att.fileType || "").toLowerCase();
  const name = (att.fileName || "").toLowerCase();
  if (mime.includes("pdf") || type === "pdf" || name.endsWith(".pdf")) return "PDF";
  if (mime.startsWith("image/") || type === "image" || /\.(png|jpe?g|webp|gif|bmp)$/i.test(name)) {
    return "Image";
  }
  return "File";
}
function formatExcelDate(dt) {
  if (!dt) return "\u2014";
  const d = dt instanceof Date ? dt : new Date(dt);
  if (Number.isNaN(d.getTime())) return "\u2014";
  return d.toISOString().slice(0, 16).replace("T", " ");
}
var BORDER_THIN = {
  style: "thin",
  color: { argb: "FFE5D6C9" }
};
var CELL_BORDERS = {
  top: BORDER_THIN,
  bottom: BORDER_THIN,
  left: BORDER_THIN,
  right: BORDER_THIN
};
function solidFill(argb) {
  return {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb }
  };
}
function styleHeaderRow(row, colCount, centeredCols) {
  row.height = 28;
  row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    if (colNumber > colCount) return;
    cell.fill = solidFill("FF6A0D2A");
    cell.font = {
      bold: true,
      color: { argb: "FFFFFFFF" },
      size: 11,
      name: "Calibri"
    };
    cell.alignment = {
      vertical: "middle",
      horizontal: centeredCols.has(colNumber) ? "center" : "left",
      wrapText: true
    };
    cell.border = CELL_BORDERS;
  });
}
function styleBaseBodyRow(row, colCount, isOddRow, minHeight = 22) {
  if (!row.height || row.height < minHeight) {
    row.height = minHeight;
  }
  const zebraArgb = isOddRow ? "FFFAF6F2" : "FFFFFFFF";
  row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
    if (colNumber > colCount) return;
    cell.fill = solidFill(zebraArgb);
    cell.font = {
      size: 10,
      color: { argb: "FF1F2937" },
      name: "Calibri"
    };
    cell.alignment = {
      vertical: "middle",
      horizontal: "left"
    };
    cell.border = CELL_BORDERS;
  });
}
function getStatusStyle(status) {
  const normalized = status.trim().toLowerCase();
  if (normalized === "open" || normalized === "active") {
    return { fillArgb: "FFFFEDD5", fontArgb: "FF9A3412" };
  }
  if (normalized === "in progress" || normalized === "in_progress") {
    return { fillArgb: "FFDBEAFE", fontArgb: "FF1E40AF" };
  }
  if (normalized === "pending verification" || normalized === "pending_verification") {
    return { fillArgb: "FFE0E7FF", fontArgb: "FF3730A3" };
  }
  if (normalized === "resolved" || normalized === "closed") {
    return { fillArgb: "FFDCFCE7", fontArgb: "FF166534" };
  }
  return null;
}
function getSeverityStyle(severity) {
  const normalized = severity.trim().toLowerCase();
  if (normalized === "critical") {
    return { fillArgb: "FFFEE2E2", fontArgb: "FF991B1B" };
  }
  if (normalized === "major") {
    return { fillArgb: "FFFEF3C7", fontArgb: "FF92400E" };
  }
  if (normalized === "minor") {
    return { fillArgb: "FFE0F2FE", fontArgb: "FF075985" };
  }
  return null;
}
async function buildIssuesWorkbook(issues, baseUrl) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Project Management Workspace";
  workbook.created = /* @__PURE__ */ new Date();
  const issuesSheet = workbook.addWorksheet("Issues", {
    views: [{ state: "frozen", ySplit: 1 }]
  });
  issuesSheet.columns = [
    { header: "Sr. No.", key: "srNo", width: 8 },
    { header: "Project", key: "project", width: 26 },
    { header: "Sub-Project", key: "subProject", width: 20 },
    { header: "Title", key: "title", width: 34 },
    { header: "Description", key: "description", width: 48 },
    { header: "Status", key: "state", width: 15 },
    { header: "Severity", key: "severity", width: 14 },
    { header: "Reported By", key: "reporter", width: 22 },
    { header: "Assigned To", key: "assignee", width: 22 },
    { header: "Created Date", key: "raisedAt", width: 19 },
    { header: "Resolved Date", key: "closedAt", width: 19 },
    { header: "Attachment Link", key: "attachmentLink", width: 38 },
    { header: "Attachment Count", key: "attachmentCount", width: 16 }
  ];
  styleHeaderRow(issuesSheet.getRow(1), 13, /* @__PURE__ */ new Set([1, 6, 7, 10, 11, 13]));
  issuesSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 13 }
  };
  const allAttachmentRows = [];
  issues.forEach((issue, index) => {
    const srNo = index + 1;
    const descriptionParts = [issue.detail];
    if (issue.stepsToReproduce) {
      descriptionParts.push(`Steps: ${issue.stepsToReproduce}`);
    }
    if (issue.reopenComment) {
      descriptionParts.push(`Reopen note: ${issue.reopenComment}`);
    }
    const combinedDescription = descriptionParts.filter(Boolean).join("\n");
    const row = issuesSheet.addRow({
      srNo,
      project: sanitizeExcelCell(issue.project?.name || "Unknown Project"),
      subProject: sanitizeExcelCell(
        issue.subProject ? `${issue.subProject.name} (${issue.subProject.type})` : "Project-wide"
      ),
      title: sanitizeExcelCell(issue.title),
      description: sanitizeExcelCell(combinedDescription),
      state: sanitizeExcelCell(issue.state),
      severity: sanitizeExcelCell(issue.severity),
      reporter: sanitizeExcelCell(issue.raiser?.name || "Unknown"),
      assignee: sanitizeExcelCell(issue.assignee?.name || "Unassigned"),
      raisedAt: formatExcelDate(issue.raisedAt),
      closedAt: formatExcelDate(issue.closedAt),
      attachmentLink: "None",
      attachmentCount: issue.attachments.length
    });
    const approxDescLines = combinedDescription.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 44)), 0);
    const approxTitleLines = Math.max(1, Math.ceil((issue.title || "").length / 30));
    const computedHeight = Math.max(22, Math.max(approxDescLines, approxTitleLines) * 15);
    row.height = computedHeight;
    styleBaseBodyRow(row, 13, index % 2 === 1, 22);
    const srCell = row.getCell("srNo");
    srCell.alignment = { vertical: "middle", horizontal: "center" };
    srCell.font = { size: 10, bold: true, color: { argb: "FF475569" }, name: "Calibri" };
    row.getCell("title").alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    row.getCell("description").alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    row.getCell("raisedAt").alignment = { vertical: "middle", horizontal: "center" };
    row.getCell("closedAt").alignment = { vertical: "middle", horizontal: "center" };
    const statusCell = row.getCell("state");
    statusCell.alignment = { vertical: "middle", horizontal: "center" };
    const statusStyle = getStatusStyle(issue.state || "");
    if (statusStyle) {
      statusCell.fill = solidFill(statusStyle.fillArgb);
      statusCell.font = { size: 10, bold: true, color: { argb: statusStyle.fontArgb }, name: "Calibri" };
    }
    const severityCell = row.getCell("severity");
    severityCell.alignment = { vertical: "middle", horizontal: "center" };
    const severityStyle = getSeverityStyle(issue.severity || "");
    if (severityStyle) {
      severityCell.fill = solidFill(severityStyle.fillArgb);
      severityCell.font = { size: 10, bold: true, color: { argb: severityStyle.fontArgb }, name: "Calibri" };
    }
    const countCell = row.getCell("attachmentCount");
    countCell.alignment = { vertical: "middle", horizontal: "center" };
    countCell.font = {
      size: 10,
      bold: issue.attachments.length > 0,
      color: { argb: issue.attachments.length > 0 ? "FF6A0D2A" : "FF94A3B8" },
      name: "Calibri"
    };
    const linkCell = row.getCell("attachmentLink");
    if (issue.attachments.length === 0) {
      linkCell.value = "None";
      linkCell.font = { color: { argb: "FF94A3B8" }, italic: true, size: 10, name: "Calibri" };
    } else {
      const primary = issue.attachments[0];
      const primaryUrl = resolveAttachmentAbsoluteUrl(issue.id, primary.id, baseUrl);
      const primaryKind = classifyFileType(primary);
      const label = issue.attachments.length === 1 ? primaryKind === "Image" ? `Open Image (${sanitizeExcelCell(primary.fileName)})` : primaryKind === "PDF" ? `Open PDF (${sanitizeExcelCell(primary.fileName)})` : sanitizeExcelCell(primary.fileName) : `Open Primary (+${issue.attachments.length - 1} more \u2014 see Attachments tab)`;
      linkCell.value = {
        text: label,
        hyperlink: primaryUrl,
        tooltip: primaryUrl
      };
      linkCell.fill = solidFill("FFEFF6FF");
      linkCell.font = {
        color: { argb: "FF1D4ED8" },
        underline: true,
        size: 10,
        name: "Calibri"
      };
      for (const att of issue.attachments) {
        allAttachmentRows.push({
          issueSrNo: srNo,
          projectName: issue.project?.name || "Unknown Project",
          issueTitle: issue.title,
          fileType: classifyFileType(att),
          fileName: att.fileName,
          absoluteUrl: resolveAttachmentAbsoluteUrl(issue.id, att.id, baseUrl)
        });
      }
    }
  });
  const attachSheet = workbook.addWorksheet("Attachments", {
    views: [{ state: "frozen", ySplit: 1 }]
  });
  attachSheet.columns = [
    { header: "Issue #", key: "issueSrNo", width: 10 },
    { header: "Project", key: "project", width: 26 },
    { header: "Issue Title", key: "issueTitle", width: 34 },
    { header: "File Type", key: "fileType", width: 12 },
    { header: "File Name", key: "fileName", width: 34 },
    { header: "Direct Link", key: "directLink", width: 64 }
  ];
  styleHeaderRow(attachSheet.getRow(1), 6, /* @__PURE__ */ new Set([1, 4]));
  attachSheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: 6 }
  };
  if (allAttachmentRows.length === 0) {
    const emptyRow = attachSheet.addRow({
      issueSrNo: "\u2014",
      project: "\u2014",
      issueTitle: "No attachments found for the exported issues.",
      fileType: "\u2014",
      fileName: "\u2014",
      directLink: "\u2014"
    });
    styleBaseBodyRow(emptyRow, 6, false, 22);
    emptyRow.getCell("issueSrNo").alignment = { vertical: "middle", horizontal: "center" };
    emptyRow.getCell("fileType").alignment = { vertical: "middle", horizontal: "center" };
    emptyRow.getCell("issueTitle").font = { italic: true, color: { argb: "FF94A3B8" }, size: 10, name: "Calibri" };
  } else {
    allAttachmentRows.forEach((item, idx) => {
      const row = attachSheet.addRow({
        issueSrNo: item.issueSrNo,
        project: sanitizeExcelCell(item.projectName),
        issueTitle: sanitizeExcelCell(item.issueTitle),
        fileType: item.fileType,
        fileName: sanitizeExcelCell(item.fileName),
        directLink: {
          text: item.absoluteUrl,
          hyperlink: item.absoluteUrl,
          tooltip: item.absoluteUrl
        }
      });
      const approxTitleLines = Math.max(1, Math.ceil((item.issueTitle || "").length / 30));
      row.height = Math.max(22, approxTitleLines * 15);
      styleBaseBodyRow(row, 6, idx % 2 === 1, 22);
      const srCell = row.getCell("issueSrNo");
      srCell.alignment = { vertical: "middle", horizontal: "center" };
      srCell.font = { size: 10, bold: true, color: { argb: "FF475569" }, name: "Calibri" };
      row.getCell("issueTitle").alignment = { vertical: "middle", horizontal: "left", wrapText: true };
      const typeCell = row.getCell("fileType");
      typeCell.alignment = { vertical: "middle", horizontal: "center" };
      if (item.fileType === "Image") {
        typeCell.fill = solidFill("FFE0E7FF");
        typeCell.font = { size: 10, bold: true, color: { argb: "FF3730A3" }, name: "Calibri" };
      } else if (item.fileType === "PDF") {
        typeCell.fill = solidFill("FFFFE4E6");
        typeCell.font = { size: 10, bold: true, color: { argb: "FF9F1239" }, name: "Calibri" };
      }
      const directLinkCell = row.getCell("directLink");
      directLinkCell.fill = solidFill("FFEFF6FF");
      directLinkCell.font = {
        color: { argb: "FF1D4ED8" },
        underline: true,
        size: 10,
        name: "Calibri"
      };
    });
  }
  return workbook;
}

// server/routes/issues.ts
var router6 = Router6();
router6.use(requireTenantContext);
async function validateIssueSubProjectAndAssignee(companyId, projectId, projectOwnerId, subProjectId, assigneeId) {
  let subProjectName = null;
  if (subProjectId) {
    const sp = await prisma.subProject.findFirst({
      where: { id: subProjectId, projectId, project: { companyId } },
      select: { id: true, name: true }
    });
    if (!sp) {
      return { error: "Selected sub-project does not belong to this project." };
    }
    subProjectName = sp.name;
  }
  if (assigneeId) {
    const targetUser = await prisma.user.findFirst({
      where: { id: assigneeId, companyId },
      select: { id: true, deletedAt: true }
    });
    if (!targetUser || targetUser.deletedAt !== null) {
      return { error: "Issue assignee must be an active member of this project." };
    }
    if (assigneeId !== projectOwnerId) {
      const membership = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId, userId: assigneeId } },
        select: { id: true }
      });
      if (!membership) {
        return { error: "Issue assignee must be an active member of this project." };
      }
    }
  }
  return { subProjectName };
}
var SERVERLESS_MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || Math.floor(4.5 * 1024 * 1024);
function safeIssueErrorMessage(error, fallback) {
  return process.env.NODE_ENV === "production" ? fallback : error?.message || fallback;
}
async function logIssueActivity(params) {
  try {
    await prisma.issueActivityLog.create({
      data: {
        companyId: params.companyId,
        issueId: params.issueId,
        actorId: params.actorId,
        action: params.action,
        fromValue: params.fromValue ?? null,
        toValue: params.toValue ?? null,
        summary: params.summary
      }
    });
  } catch (err) {
    console.error("[Issues] Failed to write IssueActivityLog:", err);
  }
}
var upload = multer2({
  storage: multer2.memoryStorage(),
  limits: {
    fileSize: Math.min(MAX_EVIDENCE_FILE_SIZE_BYTES, SERVERLESS_MAX_UPLOAD_BYTES),
    files: MAX_EVIDENCE_ATTACHMENTS
  }
});
router6.get("/summary", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { projectId } = req.query;
    const where = { companyId: req.tenantId };
    if (projectId && projectId !== "ALL") {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: "You do not have access to issues for this project." });
      }
      where.projectId = pId;
    } else {
      if (!ctx.isExecutive) {
        where.projectId = { in: ctx.authorizedProjectIds };
      }
    }
    const [stateGroups, severityGroups, total] = await Promise.all([
      prisma.issue.groupBy({
        by: ["state"],
        where,
        _count: { id: true }
      }),
      prisma.issue.groupBy({
        by: ["severity"],
        where,
        _count: { id: true }
      }),
      prisma.issue.count({ where })
    ]);
    const stateCounts = {};
    stateGroups.forEach((g) => {
      stateCounts[g.state] = g._count.id;
    });
    const severityCounts = {
      Minor: 0,
      Major: 0,
      Critical: 0
    };
    severityGroups.forEach((g) => {
      severityCounts[g.severity] = g._count.id;
    });
    const closedCount = stateCounts["Closed"] || 0;
    const openCount = total - closedCount;
    res.json({
      total,
      openCount,
      closedCount,
      byState: stateCounts,
      bySeverity: severityCounts,
      criticalCount: severityCounts["Critical"] || 0,
      majorCount: severityCounts["Major"] || 0,
      minorCount: severityCounts["Minor"] || 0
    });
  } catch (error) {
    console.error("Failed to get issues summary:", error);
    res.status(500).json({ error: "Failed to retrieve issues summary" });
  }
});
function buildIssueFilterWhere(companyId, ctx, query, userId) {
  const { projectId, subProjectId, assigneeId, assignedToMe, reportedById, severity, state, search, fromDate, toDate } = query;
  const where = { companyId };
  if (projectId && projectId !== "ALL") {
    const pId = String(projectId);
    if (!canViewProject(ctx, pId)) {
      return { error: "You do not have access to issues for this project.", status: 403 };
    }
    where.projectId = pId;
  } else if (!ctx.isExecutive) {
    where.projectId = { in: ctx.authorizedProjectIds };
  }
  if (severity && severity !== "ALL") {
    where.severity = String(severity);
  }
  if (subProjectId && subProjectId !== "ALL") {
    const sub = String(subProjectId);
    if (sub === "main" || sub === "MAIN") {
      where.subProjectId = null;
    } else {
      where.subProjectId = sub;
    }
  }
  if (reportedById && reportedById !== "ALL") {
    where.raisedBy = String(reportedById);
  }
  if (assignedToMe === "true") {
    where.assigneeId = userId;
  } else if (assigneeId && assigneeId !== "ALL") {
    where.assigneeId = String(assigneeId);
  }
  if (state && state !== "ALL") {
    const s = String(state);
    if (s === "OPEN" || s === "Open") {
      where.state = { not: "Closed" };
    } else if (s === "OPEN_ONLY") {
      where.state = "Open";
    } else if (s === "PENDING_VERIFICATION" || s === "Pending Verification") {
      where.state = "Pending Verification";
    } else if (s === "CLOSED" || s === "Closed") {
      where.state = "Closed";
    } else {
      where.state = s;
    }
  }
  const createdAtFilter = {};
  if (typeof fromDate === "string" && fromDate.trim()) {
    const parsedFrom = new Date(fromDate.trim());
    if (!Number.isNaN(parsedFrom.getTime())) {
      createdAtFilter.gte = parsedFrom;
    }
  }
  if (typeof toDate === "string" && toDate.trim()) {
    const parsedTo = new Date(toDate.trim());
    if (!Number.isNaN(parsedTo.getTime())) {
      createdAtFilter.lte = parsedTo;
    }
  }
  if (createdAtFilter.gte || createdAtFilter.lte) {
    where.createdAt = createdAtFilter;
  }
  if (search && typeof search === "string" && search.trim()) {
    const term = search.trim();
    where.OR = [
      { title: { contains: term, mode: "insensitive" } },
      { detail: { contains: term, mode: "insensitive" } },
      { project: { name: { contains: term, mode: "insensitive" } } }
    ];
  }
  return { where };
}
router6.get("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const {
      page,
      limit,
      sortBy = "raisedAt",
      sortOrder = "desc"
    } = req.query;
    const filterResult = buildIssueFilterWhere(req.tenantId, ctx, req.query, user.id);
    if (filterResult.error) {
      return res.status(filterResult.status || 403).json({ error: filterResult.error });
    }
    const where = filterResult.where;
    const selectProjection = {
      id: true,
      projectId: true,
      subProjectId: true,
      taskId: true,
      title: true,
      severity: true,
      detail: true,
      stepsToReproduce: true,
      state: true,
      ownerId: true,
      assigneeId: true,
      raisedBy: true,
      raisedAt: true,
      closedAt: true,
      reopenComment: true,
      createdAt: true,
      updatedAt: true,
      project: { select: { id: true, name: true, ownerId: true } },
      subProject: { select: { id: true, name: true, type: true } },
      task: { select: { id: true, title: true } },
      owner: { select: { id: true, name: true, avatarUrl: true } },
      assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
      raiser: { select: { id: true, name: true, avatarUrl: true } },
      attachments: {
        select: {
          id: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          fileType: true,
          createdAt: true
        }
      }
    };
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;
    const validSortFields = ["raisedAt", "severity", "state", "title"];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : "raisedAt";
    const order = String(sortOrder).toLowerCase() === "asc" ? "asc" : "desc";
    const orderBy = [{ [field]: order }];
    if (isPaginated) {
      const [total, issues2] = await Promise.all([
        prisma.issue.count({ where }),
        prisma.issue.findMany({
          where,
          select: selectProjection,
          orderBy,
          skip,
          take
        })
      ]);
      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader("X-Total-Count", String(total));
      return res.json({
        issues: issues2,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    const issues = await prisma.issue.findMany({
      where,
      select: selectProjection,
      orderBy: { raisedAt: "desc" }
    });
    res.setHeader("X-Total-Count", String(issues.length));
    res.json(issues);
  } catch (error) {
    console.error("Failed to fetch issues:", error);
    res.status(500).json({ error: "Failed to fetch issues" });
  }
});
router6.get("/export", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const filterResult = buildIssueFilterWhere(req.tenantId, ctx, req.query, user.id);
    if (filterResult.error) {
      return res.status(filterResult.status || 403).json({ error: filterResult.error });
    }
    const exportWhere = { ...filterResult.where };
    const rawIds = req.query.ids;
    if (typeof rawIds === "string" && rawIds.trim()) {
      const parsedIds = Array.from(
        new Set(
          rawIds.split(",").map((id) => id.trim()).filter(Boolean)
        )
      ).slice(0, 5e3);
      if (parsedIds.length > 0) {
        exportWhere.id = { in: parsedIds };
      }
    }
    const { sortBy = "raisedAt", sortOrder = "desc" } = req.query;
    const validSortFields = ["raisedAt", "severity", "state", "title"];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : "raisedAt";
    const order = String(sortOrder).toLowerCase() === "asc" ? "asc" : "desc";
    const issues = await prisma.issue.findMany({
      where: exportWhere,
      select: {
        id: true,
        title: true,
        detail: true,
        stepsToReproduce: true,
        state: true,
        severity: true,
        raisedAt: true,
        closedAt: true,
        reopenComment: true,
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        raiser: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            mimeType: true,
            fileType: true
          },
          orderBy: { createdAt: "asc" }
        }
      },
      orderBy: [{ [field]: order }],
      take: 5e3
    });
    const baseUrl = process.env.PUBLIC_API_URL || process.env.BACKEND_URL || `${req.protocol}://${req.get("host")}`;
    const workbook = await buildIssuesWorkbook(issues, baseUrl);
    const dateStamp = (/* @__PURE__ */ new Date()).toISOString().slice(0, 10);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="issues-export-${dateStamp}.xlsx"`
    );
    await workbook.xlsx.write(res);
    res.end();
  } catch (error) {
    console.error("Failed to export issues to Excel:", error);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to export issues to Excel" });
    }
  }
});
router6.post("/", requireAuth, fileUploadLimiter, upload.array("evidence", MAX_EVIDENCE_ATTACHMENTS), async (req, res) => {
  const uploadedS3Keys = [];
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const validation = IssueCreateSchema.safeParse(req.body);
    if (!validation.success) {
      const firstIssue = validation.error.issues[0];
      const field = firstIssue?.path?.[0] ? `${String(firstIssue.path[0])}: ` : "";
      return res.status(400).json({
        error: `${field}${firstIssue?.message || "Invalid input"}`,
        details: validation.error.format()
      });
    }
    const companyId = req.tenantId;
    const project = await prisma.project.findFirst({
      where: { id: validation.data.projectId, companyId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, project.id)) {
      return res.status(403).json({ error: "Forbidden: You must have access to the project to raise an issue." });
    }
    const refCheck = await validateIssueSubProjectAndAssignee(
      companyId,
      project.id,
      project.ownerId,
      validation.data.subProjectId,
      validation.data.assigneeId
    );
    if (refCheck.error) {
      return res.status(400).json({ error: refCheck.error });
    }
    if (validation.data.taskId) {
      const targetTask = await prisma.task.findFirst({
        where: { id: validation.data.taskId, ...buildTaskVisibilityWhere(companyId, user.id), phase: { projectId: project.id } },
        select: { id: true }
      });
      if (!targetTask) {
        return res.status(400).json({ error: "Selected task does not belong to this project." });
      }
    }
    const files = req.files || [];
    if (files.length > MAX_EVIDENCE_ATTACHMENTS) {
      return res.status(400).json({ error: "Maximum 5 proof images are allowed per issue." });
    }
    const validatedFilesData = [];
    for (const file of files) {
      if (!file.mimetype || !file.mimetype.startsWith("image/")) {
        return res.status(400).json({ error: "Only image files are allowed for proof uploads." });
      }
      const fileValidation = validateEvidenceFile(file);
      if (!fileValidation.valid || fileValidation.fileType !== "IMAGE") {
        return res.status(400).json({
          error: fileValidation.error || "Only image files (PNG, JPG, JPEG, WEBP) are allowed for proof uploads."
        });
      }
      validatedFilesData.push({ file, validation: fileValidation });
    }
    const attachmentsToCreate = [];
    for (const item of validatedFilesData) {
      const uploadResult = await storeEvidenceAttachment({
        tenantId: companyId,
        projectId: project.id,
        file: item.file,
        validation: item.validation
      });
      uploadedS3Keys.push(uploadResult.s3Key);
      attachmentsToCreate.push({
        fileName: item.file.originalname,
        fileSize: item.file.size,
        mimeType: item.validation.mimeType,
        fileType: item.validation.fileType,
        s3Key: uploadResult.s3Key,
        s3Bucket: uploadResult.s3Bucket
      });
    }
    const issue = await prisma.issue.create({
      data: {
        companyId,
        projectId: validation.data.projectId,
        subProjectId: validation.data.subProjectId ?? null,
        assigneeId: validation.data.assigneeId ?? null,
        taskId: validation.data.taskId || null,
        title: validation.data.title,
        severity: validation.data.severity,
        detail: validation.data.detail,
        stepsToReproduce: validation.data.stepsToReproduce,
        state: "Open",
        // Rule: issue starts Open
        ownerId: project.ownerId,
        raisedBy: user.id,
        attachments: {
          create: attachmentsToCreate
        }
      },
      include: {
        project: { select: { id: true, name: true, ownerId: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true, avatarUrl: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true, avatarUrl: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true
          }
        }
      }
    });
    await logIssueActivity({
      companyId,
      issueId: issue.id,
      actorId: user.id,
      action: "CREATED",
      summary: `Raised issue "${issue.title}"`
    });
    if (issue.assignee) {
      await logIssueActivity({
        companyId,
        issueId: issue.id,
        actorId: user.id,
        action: "ASSIGNEE_CHANGED",
        fromValue: "Unassigned",
        toValue: issue.assignee.name,
        summary: `Assigned to ${issue.assignee.name}`
      });
    }
    if (attachmentsToCreate.length > 0) {
      await logIssueActivity({
        companyId,
        issueId: issue.id,
        actorId: user.id,
        action: "ATTACHMENT_ADDED",
        toValue: `${attachmentsToCreate.length} image${attachmentsToCreate.length === 1 ? "" : "s"}`,
        summary: `Uploaded ${attachmentsToCreate.length} proof image${attachmentsToCreate.length === 1 ? "" : "s"}`
      });
    }
    if (issue.assigneeId && issue.assigneeId !== user.id) {
      const subLabel = issue.subProject?.name ? ` [${issue.subProject.name}]` : "";
      await createNotification({
        companyId,
        userId: issue.assigneeId,
        projectId: project.id,
        title: "Issue Assigned",
        message: `${user.name} assigned you to "${issue.title}" on ${project.name}${subLabel}`,
        type: "issue_assignment",
        linkUrl: `/issues?issue=${issue.id}`
      });
    }
    if (issue.severity === "Critical") {
      const executives = await prisma.user.findMany({
        where: {
          companyId,
          deletedAt: null,
          roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false }
        }
      });
      for (const exec of executives) {
        await prisma.notification.create({
          data: {
            companyId,
            userId: exec.id,
            projectId: project.id,
            title: "CRITICAL ISSUE RAISED",
            message: `${project.name}: "${issue.title}" raised by ${user.name}`,
            type: "CRITICAL_ISSUE",
            linkUrl: `/issues?issue=${issue.id}`
          }
        });
      }
      if (project.ownerId !== user.id) {
        await prisma.notification.create({
          data: {
            companyId,
            userId: project.ownerId,
            projectId: project.id,
            title: "Critical Issue on Your Project",
            message: `"${issue.title}" raised on ${project.name}`,
            type: "CRITICAL_ISSUE",
            linkUrl: `/issues?issue=${issue.id}`
          }
        });
      }
    }
    res.status(201).json(issue);
  } catch (error) {
    if (uploadedS3Keys.length > 0) {
      await cleanupEvidenceFiles(uploadedS3Keys);
    }
    console.error("Failed to raise issue:", error);
    res.status(500).json({ error: safeIssueErrorMessage(error, "Failed to raise issue") });
  }
});
router6.get("/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        project: true,
        subProject: { select: { id: true, name: true, type: true } },
        task: true,
        owner: { select: { id: true, name: true, email: true, avatarUrl: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true, email: true, avatarUrl: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true
          }
        },
        activityLogs: {
          orderBy: { createdAt: "desc" },
          include: {
            actor: { select: { id: true, name: true, email: true, avatarUrl: true } }
          }
        }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive && !ctx.bypassPermissions) {
      const isOwner = issue.project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: issue.projectId, userId: user.id } }
      });
      const isRaiser = issue.raisedBy === user.id;
      const isIssueOwner = issue.ownerId === user.id;
      const isAssignee = issue.assigneeId === user.id;
      if (!isOwner && !isMember && !isRaiser && !isIssueOwner && !isAssignee) {
        return res.status(403).json({ error: "Forbidden: You do not have access to view this issue." });
      }
    }
    res.json(issue);
  } catch (error) {
    res.status(500).json({ error: "Failed to retrieve issue" });
  }
});
router6.get("/:id/attachments/:attachmentId", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const { id: issueId, attachmentId } = req.params;
    const download = req.query.download === "true" || req.query.download === "1";
    const issue = await prisma.issue.findFirst({
      where: { id: issueId, companyId: req.tenantId },
      include: {
        project: { select: { id: true, ownerId: true } },
        attachments: { where: { id: attachmentId } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const attachment = issue.attachments[0];
    if (!attachment) {
      return res.status(404).json({ error: "Attachment not found for this issue" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive && !ctx.bypassPermissions) {
      const isOwner = issue.project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: issue.projectId, userId: user.id } }
      });
      const isRaiser = issue.raisedBy === user.id;
      const isIssueOwner = issue.ownerId === user.id;
      if (!isOwner && !isMember && !isRaiser && !isIssueOwner) {
        return res.status(403).json({ error: "Forbidden: You do not have access to view evidence for this issue." });
      }
    }
    const s3Data = await getFromS3(attachment.s3Key);
    res.setHeader("Content-Type", attachment.mimeType || "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    const disposition = download ? "attachment" : "inline";
    res.setHeader(
      "Content-Disposition",
      `${disposition}; filename="${encodeURIComponent(attachment.fileName)}"`
    );
    res.send(s3Data.buffer);
  } catch (error) {
    console.error("Failed to retrieve issue attachment:", error);
    res.status(500).json({ error: "Failed to retrieve evidence file from storage" });
  }
});
router6.patch("/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageIssue(ctx, issue)) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to update this issue." });
    }
    const validation = IssueUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const refCheck = await validateIssueSubProjectAndAssignee(
      req.tenantId,
      issue.projectId,
      issue.project.ownerId,
      validation.data.subProjectId,
      validation.data.assigneeId
    );
    if (refCheck.error) {
      return res.status(400).json({ error: refCheck.error });
    }
    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: validation.data,
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true
          }
        }
      }
    });
    if (validation.data.state && validation.data.state !== issue.state) {
      await logIssueActivity({
        companyId: req.tenantId,
        issueId: updated.id,
        actorId: user.id,
        action: "STATUS_CHANGED",
        fromValue: issue.state,
        toValue: updated.state,
        summary: `Changed status from ${issue.state} to ${updated.state}`
      });
    }
    if (validation.data.assigneeId !== void 0 && validation.data.assigneeId !== issue.assigneeId) {
      const fromName = issue.assignee?.name || "Unassigned";
      const toName = updated.assignee?.name || "Unassigned";
      await logIssueActivity({
        companyId: req.tenantId,
        issueId: updated.id,
        actorId: user.id,
        action: "ASSIGNEE_CHANGED",
        fromValue: fromName,
        toValue: toName,
        summary: toName === "Unassigned" ? `Unassigned from ${fromName}` : `Reassigned from ${fromName} to ${toName}`
      });
    }
    if (validation.data.severity && validation.data.severity !== issue.severity) {
      await logIssueActivity({
        companyId: req.tenantId,
        issueId: updated.id,
        actorId: user.id,
        action: "SEVERITY_CHANGED",
        fromValue: issue.severity,
        toValue: updated.severity,
        summary: `Changed severity from ${issue.severity} to ${updated.severity}`
      });
    }
    const detailsChanged = validation.data.title !== void 0 && validation.data.title !== issue.title || validation.data.detail !== void 0 && validation.data.detail !== issue.detail || validation.data.stepsToReproduce !== void 0 && (validation.data.stepsToReproduce ?? null) !== (issue.stepsToReproduce ?? null);
    if (detailsChanged) {
      await logIssueActivity({
        companyId: req.tenantId,
        issueId: updated.id,
        actorId: user.id,
        action: "UPDATED",
        summary: "Updated issue details"
      });
    }
    if (validation.data.assigneeId && validation.data.assigneeId !== issue.assigneeId && validation.data.assigneeId !== user.id) {
      const subLabel = updated.subProject?.name ? ` [${updated.subProject.name}]` : "";
      await createNotification({
        companyId: req.tenantId,
        userId: validation.data.assigneeId,
        projectId: issue.projectId,
        title: "Issue Assigned",
        message: `${user.name} assigned you to "${updated.title}" on ${updated.project.name}${subLabel}`,
        type: "issue_assignment",
        linkUrl: `/issues?issue=${updated.id}`
      });
    }
    res.json(updated);
  } catch (error) {
    res.status(500).json({ error: "Failed to update issue" });
  }
});
router6.post("/:id/mark-resolved", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const { resolutionNote } = req.body || {};
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        project: true,
        raiser: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isAssignee = issue.assigneeId === user.id;
    const isManagerOrAdmin = canManageIssue(ctx, issue);
    if (!isAssignee && !isManagerOrAdmin) {
      return res.status(403).json({
        error: "Forbidden: Only the Assignee, Project Manager, or Admin can mark this issue resolved."
      });
    }
    const trimmedNote = typeof resolutionNote === "string" && resolutionNote.trim() ? resolutionNote.trim() : null;
    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: "Pending Verification",
        resolutionNote: trimmedNote
      },
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } }
      }
    });
    if (issue.raisedBy && issue.raisedBy !== user.id) {
      void createNotification({
        companyId: req.tenantId,
        userId: issue.raisedBy,
        projectId: issue.projectId,
        title: "Issue Marked Resolved \u2014 Please Verify",
        message: `${user.name} marked "${issue.title}" as resolved. Please verify and close the issue.`,
        type: "issue_assignment",
        linkUrl: `/projects/${issue.projectId}?tab=issues`,
        isPush: true
      }).catch((err) => {
        console.error("[Issues] Mark-resolved notification failed:", err);
      });
      if (issue.raiser?.email) {
        void sendIssueWorkflowEmail({
          to: issue.raiser.email,
          recipientName: issue.raiser.name,
          actorName: user.name,
          projectName: issue.project.name,
          projectId: issue.projectId,
          issueTitle: issue.title,
          severity: issue.severity,
          action: "MARK_RESOLVED",
          note: trimmedNote
        });
      }
    }
    await logIssueActivity({
      companyId: req.tenantId,
      issueId: updated.id,
      actorId: user.id,
      action: "STATUS_CHANGED",
      fromValue: issue.state,
      toValue: "Pending Verification",
      summary: "Marked issue as Pending Verification"
    });
    res.json({ message: "Issue marked resolved and awaiting verification", issue: updated });
  } catch (error) {
    console.error("Failed to mark issue resolved:", error);
    res.status(500).json({ error: "Failed to mark issue resolved" });
  }
});
router6.post("/:id/verify-close", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isReporter = issue.raisedBy === user.id;
    const isManagerOrAdmin = canManageIssue(ctx, issue);
    if (!isReporter && !isManagerOrAdmin) {
      return res.status(403).json({
        error: "Forbidden: Only the Reporter, Project Manager, or Admin can verify and close this issue."
      });
    }
    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: "Closed",
        closedAt: /* @__PURE__ */ new Date()
      },
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } }
      }
    });
    if (issue.assigneeId && issue.assigneeId !== user.id) {
      void createNotification({
        companyId: req.tenantId,
        userId: issue.assigneeId,
        projectId: issue.projectId,
        title: "Issue Verified & Closed",
        message: `${user.name} verified and closed "${issue.title}".`,
        type: "issue_assignment",
        linkUrl: `/projects/${issue.projectId}?tab=issues`,
        isPush: true
      }).catch((err) => {
        console.error("[Issues] Verify-close notification failed:", err);
      });
    }
    await logIssueActivity({
      companyId: req.tenantId,
      issueId: updated.id,
      actorId: user.id,
      action: "STATUS_CHANGED",
      fromValue: issue.state,
      toValue: "Closed",
      summary: "Verified and closed issue"
    });
    res.json({ message: "Issue verified and closed", issue: updated });
  } catch (error) {
    console.error("Failed to verify and close issue:", error);
    res.status(500).json({ error: "Failed to verify and close issue" });
  }
});
router6.post("/:id/close", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageIssue(ctx, issue)) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to close this issue." });
    }
    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: "Closed",
        closedAt: /* @__PURE__ */ new Date()
      }
    });
    await logIssueActivity({
      companyId: req.tenantId,
      issueId: updated.id,
      actorId: user.id,
      action: "STATUS_CHANGED",
      fromValue: issue.state,
      toValue: "Closed",
      summary: "Marked issue as Closed"
    });
    res.json({ message: "Issue closed", issue: updated });
  } catch (error) {
    res.status(500).json({ error: "Failed to close issue" });
  }
});
router6.post("/:id/reopen", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const { comment, reason, assigneeId } = req.body || {};
    const note = typeof reason === "string" && reason.trim() ? reason.trim() : typeof comment === "string" && comment.trim() ? comment.trim() : "";
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isReporter = issue.raisedBy === user.id;
    if (!isReporter && !canManageIssue(ctx, issue)) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to reopen this issue." });
    }
    let targetAssigneeId = issue.assigneeId;
    if (typeof assigneeId === "string" && assigneeId.trim()) {
      const validUser = await prisma.user.findFirst({
        where: { id: assigneeId.trim(), companyId: req.tenantId, deletedAt: null },
        select: { id: true }
      });
      if (!validUser) {
        return res.status(400).json({ error: "Selected assignee does not belong to this company." });
      }
      targetAssigneeId = validUser.id;
    }
    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: "Open",
        closedAt: null,
        assigneeId: targetAssigneeId,
        reopenComment: note || issue.reopenComment
      },
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } }
      }
    });
    if (targetAssigneeId && targetAssigneeId !== user.id) {
      void createNotification({
        companyId: req.tenantId,
        userId: targetAssigneeId,
        projectId: issue.projectId,
        title: "Issue Still Not Resolved \u2014 Reassigned",
        message: `${user.name} reopened "${issue.title}"${note ? `: ${note}` : " \u2014 still not resolved."}`,
        type: "issue_assignment",
        linkUrl: `/projects/${issue.projectId}?tab=issues`,
        isPush: true
      }).catch((err) => {
        console.error("[Issues] Reopen notification failed:", err);
      });
      if (updated.assignee?.email) {
        void sendIssueWorkflowEmail({
          to: updated.assignee.email,
          recipientName: updated.assignee.name,
          actorName: user.name,
          projectName: issue.project.name,
          projectId: issue.projectId,
          issueTitle: issue.title,
          severity: issue.severity,
          action: "REOPENED",
          note: note || null
        });
      }
    }
    await logIssueActivity({
      companyId: req.tenantId,
      issueId: updated.id,
      actorId: user.id,
      action: "STATUS_CHANGED",
      fromValue: issue.state,
      toValue: "Open",
      summary: note ? `Reopened issue: ${note}` : "Reopened issue"
    });
    if (targetAssigneeId !== issue.assigneeId) {
      const prevAssignee = issue.assigneeId ? await prisma.user.findUnique({ where: { id: issue.assigneeId }, select: { name: true } }) : null;
      await logIssueActivity({
        companyId: req.tenantId,
        issueId: updated.id,
        actorId: user.id,
        action: "ASSIGNEE_CHANGED",
        fromValue: prevAssignee?.name || "Unassigned",
        toValue: updated.assignee?.name || "Unassigned",
        summary: `Reassigned from ${prevAssignee?.name || "Unassigned"} to ${updated.assignee?.name || "Unassigned"}`
      });
    }
    res.json({ message: "Issue reopened", issue: updated });
  } catch (error) {
    console.error("Failed to reopen issue:", error);
    res.status(500).json({ error: "Failed to reopen issue" });
  }
});
router6.delete("/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: {
        attachments: true,
        project: { select: { id: true, ownerId: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = issue.project?.ownerId === user.id;
    const isRaiser = issue.raisedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isRaiser || canManageIssue(ctx, issue);
    if (!canDelete) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to delete this issue." });
    }
    for (const att of issue.attachments) {
      if (att.s3Key) {
        try {
          await deleteFromS3(att.s3Key);
        } catch (delErr) {
          console.warn(`[issues] Failed to delete Cloudinary evidence file for attachment ${att.id}:`, delErr);
        }
      }
    }
    await prisma.issue.delete({
      where: { id: issue.id }
    });
    res.json({
      success: true,
      message: `Issue "${issue.title}" and its ${issue.attachments.length} attachment(s) deleted permanently from cloud storage.`
    });
  } catch (error) {
    console.error("Failed to delete issue:", error);
    res.status(500).json({ error: safeIssueErrorMessage(error, "Failed to delete issue") });
  }
});
router6.delete("/:id/attachments/:attachmentId", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const { id: issueId, attachmentId } = req.params;
    const issue = await prisma.issue.findFirst({
      where: { id: issueId, companyId: req.tenantId },
      include: {
        project: { select: { id: true, ownerId: true } }
      }
    });
    if (!issue) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = issue.project?.ownerId === user.id;
    const isRaiser = issue.raisedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isRaiser || canManageIssue(ctx, issue);
    if (!canDelete) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to delete this attachment." });
    }
    const attachment = await prisma.issueAttachment.findFirst({
      where: { id: attachmentId, issueId, issue: { companyId: req.tenantId } }
    });
    if (!attachment) {
      return res.status(404).json({ error: "Attachment not found" });
    }
    if (attachment.s3Key) {
      await deleteFromS3(attachment.s3Key);
    }
    await prisma.issueAttachment.delete({
      where: { id: attachmentId }
    });
    await logIssueActivity({
      companyId: req.tenantId,
      issueId,
      actorId: user.id,
      action: "ATTACHMENT_REMOVED",
      fromValue: attachment.fileName,
      summary: `Removed proof image "${attachment.fileName}"`
    });
    res.json({
      success: true,
      message: `Attachment "${attachment.fileName}" deleted permanently from cloud storage.`
    });
  } catch (error) {
    console.error("Failed to delete attachment:", error);
    res.status(500).json({ error: safeIssueErrorMessage(error, "Failed to delete attachment") });
  }
});
router6.post(
  "/:id/attachments",
  requireAuth,
  fileUploadLimiter,
  upload.array("evidence", MAX_EVIDENCE_ATTACHMENTS),
  async (req, res) => {
    const uploadedS3Keys = [];
    try {
      const user = req.user;
      const companyId = req.tenantId;
      const issue = await prisma.issue.findFirst({
        where: { id: req.params.id, companyId },
        include: {
          project: { select: { id: true, ownerId: true } },
          _count: { select: { attachments: true } }
        }
      });
      if (!issue) {
        return res.status(404).json({ error: "Issue not found" });
      }
      const ctx = await getUserHierarchyContext(user.id);
      if (!canManageIssue(ctx, issue)) {
        return res.status(403).json({
          error: "Forbidden: You do not have permission to upload attachments to this issue."
        });
      }
      const files = req.files || [];
      if (files.length === 0) {
        return res.status(400).json({ error: "No image files provided." });
      }
      if (issue._count.attachments + files.length > MAX_EVIDENCE_ATTACHMENTS) {
        return res.status(400).json({
          error: "Maximum 5 proof images are allowed per issue."
        });
      }
      const validatedFilesData = [];
      for (const file of files) {
        if (!file.mimetype || !file.mimetype.startsWith("image/")) {
          return res.status(400).json({ error: "Only image files are allowed for proof uploads." });
        }
        const fileValidation = validateEvidenceFile(file);
        if (!fileValidation.valid || fileValidation.fileType !== "IMAGE") {
          return res.status(400).json({
            error: fileValidation.error || "Only image files (PNG, JPG, JPEG, WEBP) are allowed for proof uploads."
          });
        }
        validatedFilesData.push({ file, validation: fileValidation });
      }
      const createdAttachments = [];
      for (const item of validatedFilesData) {
        const uploadResult = await storeEvidenceAttachment({
          tenantId: companyId,
          projectId: issue.projectId,
          file: item.file,
          validation: item.validation
        });
        uploadedS3Keys.push(uploadResult.s3Key);
        const created = await prisma.issueAttachment.create({
          data: {
            issueId: issue.id,
            fileName: item.file.originalname,
            fileSize: item.file.size,
            mimeType: item.validation.mimeType,
            fileType: item.validation.fileType,
            s3Key: uploadResult.s3Key,
            s3Bucket: uploadResult.s3Bucket
          },
          select: {
            id: true,
            issueId: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true
          }
        });
        createdAttachments.push(created);
      }
      await logIssueActivity({
        companyId,
        issueId: issue.id,
        actorId: user.id,
        action: "ATTACHMENT_ADDED",
        toValue: `${createdAttachments.length} image${createdAttachments.length === 1 ? "" : "s"}`,
        summary: `Uploaded ${createdAttachments.length} proof image${createdAttachments.length === 1 ? "" : "s"}`
      });
      return res.status(201).json({ attachments: createdAttachments });
    } catch (error) {
      if (uploadedS3Keys.length > 0) {
        await cleanupEvidenceFiles(uploadedS3Keys).catch(() => {
        });
      }
      console.error("Failed to upload issue attachments:", error);
      return res.status(500).json({ error: safeIssueErrorMessage(error, "Failed to upload proof images") });
    }
  }
);
var issues_default = router6;

// server/routes/risks.ts
init_prisma();
import { Router as Router7 } from "express";
init_authorizationService();
var router7 = Router7();
router7.use(requireTenantContext);
function checkRiskStale(risk) {
  const lastReviewed = new Date(risk.lastReviewedAt).getTime();
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1e3;
  const isStale = Date.now() - lastReviewed > thirtyDaysMs && !risk.closedAt;
  return {
    ...risk,
    isStale,
    mitigation: risk.mitigation && risk.mitigation.trim() ? risk.mitigation : "No mitigation recorded yet."
  };
}
router7.get("/summary", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const { projectId, includeClosed } = req.query;
    const where = { project: { companyId: req.tenantId } };
    if (projectId && projectId !== "ALL") {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: "You do not have access to risks for this project." });
      }
      where.projectId = pId;
    } else {
      if (!ctx.isExecutive) {
        where.projectId = { in: ctx.authorizedProjectIds };
      }
    }
    if (includeClosed !== "true") {
      where.closedAt = null;
    }
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1e3);
    const [severityGroups, total, staleCount] = await Promise.all([
      prisma.risk.groupBy({
        by: ["severity"],
        where,
        _count: { id: true }
      }),
      prisma.risk.count({ where }),
      prisma.risk.count({
        where: {
          ...where,
          closedAt: null,
          lastReviewedAt: { lt: thirtyDaysAgo }
        }
      })
    ]);
    const bySeverity = {
      Low: 0,
      Medium: 0,
      High: 0
    };
    severityGroups.forEach((g) => {
      bySeverity[g.severity] = g._count.id;
    });
    res.json({
      total,
      bySeverity,
      highRiskCount: bySeverity["High"] || 0,
      mediumRiskCount: bySeverity["Medium"] || 0,
      lowRiskCount: bySeverity["Low"] || 0,
      staleCount
    });
  } catch (error) {
    console.error("Failed to get risks summary:", error);
    res.status(500).json({ error: "Failed to retrieve risks summary" });
  }
});
router7.get("/", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const {
      projectId,
      severity,
      includeClosed,
      search,
      page,
      limit,
      sortBy = "severity",
      sortOrder = "desc"
    } = req.query;
    const where = { project: { companyId: req.tenantId } };
    if (projectId && projectId !== "ALL") {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: "You do not have access to risks for this project." });
      }
      where.projectId = pId;
    } else {
      if (!ctx.isExecutive) {
        where.projectId = { in: ctx.authorizedProjectIds };
      }
    }
    if (severity && severity !== "ALL") {
      where.severity = String(severity);
    }
    if (includeClosed !== "true") {
      where.closedAt = null;
    }
    if (search && typeof search === "string" && search.trim()) {
      const term = search.trim();
      where.OR = [
        { description: { contains: term, mode: "insensitive" } },
        { mitigation: { contains: term, mode: "insensitive" } },
        { project: { name: { contains: term, mode: "insensitive" } } }
      ];
    }
    const selectProjection = {
      id: true,
      projectId: true,
      taskId: true,
      description: true,
      severity: true,
      mitigation: true,
      ownerId: true,
      lastReviewedAt: true,
      closedAt: true,
      createdAt: true,
      updatedAt: true,
      project: { select: { id: true, name: true, ownerId: true } },
      task: { select: { id: true, title: true } },
      owner: { select: { id: true, name: true, avatarUrl: true } }
    };
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;
    const validSortFields = ["severity", "lastReviewedAt", "createdAt"];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : "lastReviewedAt";
    const order = String(sortOrder).toLowerCase() === "asc" ? "asc" : "desc";
    const orderBy = [{ [field]: order }];
    if (isPaginated) {
      const [total, risks2] = await Promise.all([
        prisma.risk.count({ where }),
        prisma.risk.findMany({
          where,
          select: selectProjection,
          orderBy,
          skip,
          take
        })
      ]);
      const enriched2 = risks2.map(checkRiskStale);
      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader("X-Total-Count", String(total));
      return res.json({
        risks: enriched2,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    const risks = await prisma.risk.findMany({
      where,
      select: selectProjection,
      orderBy: [{ severity: "desc" }, { lastReviewedAt: "desc" }]
    });
    const enriched = risks.map(checkRiskStale);
    res.setHeader("X-Total-Count", String(enriched.length));
    res.json(enriched);
  } catch (error) {
    console.error("Failed to fetch risks:", error);
    res.status(500).json({ error: "Failed to fetch risks" });
  }
});
router7.post("/", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const validation = RiskCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const companyId = req.tenantId;
    const project = await prisma.project.findFirst({
      where: { id: validation.data.projectId, companyId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (validation.data.taskId) {
      const targetTask = await prisma.task.findFirst({
        where: { id: validation.data.taskId, ...buildTaskVisibilityWhere(companyId, user.id), phase: { projectId: project.id } },
        select: { id: true }
      });
      if (!targetTask) {
        return res.status(400).json({ error: "Selected task does not belong to this project." });
      }
    }
    if (!user.isExecutive) {
      const isOwner = project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: project.id, userId: user.id } }
      });
      if (!isOwner && !isMember) {
        return res.status(403).json({ error: "Forbidden: You must be a member of the project to raise a risk." });
      }
    }
    const mitigationText = validation.data.mitigation && validation.data.mitigation.trim() ? validation.data.mitigation.trim() : "No mitigation recorded yet.";
    const risk = await prisma.risk.create({
      data: {
        projectId: validation.data.projectId,
        taskId: validation.data.taskId || null,
        description: validation.data.description,
        severity: validation.data.severity || "Medium",
        mitigation: mitigationText,
        ownerId: project.ownerId,
        lastReviewedAt: /* @__PURE__ */ new Date()
      },
      include: {
        project: { select: { id: true, name: true } },
        owner: { select: { id: true, name: true } }
      }
    });
    if (risk.severity === "High") {
      const ceos = await prisma.user.findMany({
        where: {
          companyId,
          deletedAt: null,
          roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false }
        }
      });
      for (const ceo of ceos) {
        await prisma.notification.create({
          data: {
            companyId,
            userId: ceo.id,
            projectId: project.id,
            title: "HIGH RISK REGISTERED",
            message: `${project.name}: "${risk.description}"`,
            type: "HIGH_RISK",
            linkUrl: `/projects/${project.id}?tab=risks`
          }
        });
      }
    }
    res.status(201).json(checkRiskStale(risk));
  } catch (error) {
    console.error("Failed to create risk:", error);
    res.status(500).json({ error: "Failed to create risk" });
  }
});
router7.patch("/:id", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const risk = await prisma.risk.findFirst({
      where: { id: req.params.id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!risk) {
      return res.status(404).json({ error: "Risk not found" });
    }
    if (!user.isExecutive) {
      const isOwner = risk.project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: risk.projectId, userId: user.id } }
      });
      if (!isOwner && !isMember) {
        return res.status(403).json({ error: "Forbidden: You do not have permission to update this risk." });
      }
    }
    const validation = RiskUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const data = { ...validation.data, lastReviewedAt: /* @__PURE__ */ new Date() };
    if (data.closed !== void 0) {
      data.closedAt = data.closed ? /* @__PURE__ */ new Date() : null;
      delete data.closed;
    }
    const updated = await prisma.risk.update({
      where: { id: req.params.id },
      data,
      include: {
        project: { select: { id: true, name: true } },
        owner: { select: { id: true, name: true } }
      }
    });
    res.json(checkRiskStale(updated));
  } catch (error) {
    res.status(500).json({ error: "Failed to update risk" });
  }
});
router7.post("/:id/close", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const risk = await prisma.risk.findFirst({
      where: { id: req.params.id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!risk) {
      return res.status(404).json({ error: "Risk not found" });
    }
    if (!user.isExecutive) {
      const isOwner = risk.project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: risk.projectId, userId: user.id } }
      });
      if (!isOwner && !isMember) {
        return res.status(403).json({ error: "Forbidden: You do not have permission to close this risk." });
      }
    }
    const updated = await prisma.risk.update({
      where: { id: req.params.id },
      data: { closedAt: /* @__PURE__ */ new Date() }
    });
    res.json({ message: "Risk closed", risk: checkRiskStale(updated) });
  } catch (error) {
    res.status(500).json({ error: "Failed to close risk" });
  }
});
var risks_default = router7;

// server/routes/milestones.ts
init_prisma();
import { Router as Router8 } from "express";
init_authorizationService();
var router8 = Router8();
router8.use(requireTenantContext);
router8.post("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const validation = MilestoneCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const project = await prisma.project.findFirst({
      where: { id: validation.data.projectId, companyId: req.tenantId }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageMilestones(ctx, project)) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to manage milestones for this project." });
    }
    const baselineDate = new Date(validation.data.baselineDate);
    const forecastDate = new Date(validation.data.forecastDate);
    const pStart = new Date(project.startDate).getTime();
    const pEnd = new Date(project.endDate).getTime();
    if (baselineDate.getTime() < pStart || baselineDate.getTime() > pEnd) {
      return res.status(400).json({
        error: `Milestone baseline date (${baselineDate.toISOString().slice(0, 10)}) must fall within the project window (${project.startDate.toISOString().slice(0, 10)} to ${project.endDate.toISOString().slice(0, 10)}).`
      });
    }
    if (forecastDate.getTime() < pStart || forecastDate.getTime() > pEnd) {
      return res.status(400).json({
        error: `Milestone forecast date (${forecastDate.toISOString().slice(0, 10)}) must fall within the project window.`
      });
    }
    const milestone = await prisma.milestone.create({
      data: {
        projectId: validation.data.projectId,
        title: validation.data.title,
        baselineDate,
        forecastDate,
        isBaselined: !!project.baselineId
      }
    });
    res.status(201).json(milestone);
  } catch (error) {
    console.error("Failed to create milestone:", error);
    res.status(500).json({ error: "Failed to create milestone" });
  }
});
router8.patch("/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const { baselineDate, forecastDate, actualDate, title } = req.body;
    const milestone = await prisma.milestone.findFirst({
      where: { id: req.params.id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!milestone) {
      return res.status(404).json({ error: "Milestone not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageMilestones(ctx, milestone.project)) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to manage milestones for this project." });
    }
    const pStart = new Date(milestone.project.startDate).getTime();
    const pEnd = new Date(milestone.project.endDate).getTime();
    const data = {};
    if (title) data.title = title.trim();
    if (baselineDate) {
      if (milestone.isBaselined) {
        return res.status(400).json({
          error: "Moving or altering a baselined milestone date requires a formal Timeline Change Request and Client/CEO approval."
        });
      }
      const bDate = new Date(baselineDate);
      if (Number.isNaN(bDate.getTime())) {
        return res.status(400).json({ error: "Invalid milestone baselineDate." });
      }
      if (bDate.getTime() < pStart || bDate.getTime() > pEnd) {
        return res.status(400).json({
          error: "Milestone baseline date must fall within project schedule window."
        });
      }
      data.baselineDate = bDate;
    }
    if (forecastDate) {
      const fDate = new Date(forecastDate);
      if (Number.isNaN(fDate.getTime())) {
        return res.status(400).json({ error: "Invalid milestone forecastDate." });
      }
      if (fDate.getTime() < pStart || fDate.getTime() > pEnd) {
        return res.status(400).json({
          error: "Milestone forecast date must be inside project schedule window."
        });
      }
      data.forecastDate = fDate;
      if (milestone.isBaselined) {
        await prisma.changeLogEntry.create({
          data: {
            projectId: milestone.projectId,
            entityType: "MILESTONE",
            entityId: milestone.id,
            action: "FORECAST_DATE_UPDATE",
            what: `Milestone Forecast Shifted: ${milestone.title}`,
            fromValue: milestone.forecastDate.toISOString().slice(0, 10),
            toValue: fDate.toISOString().slice(0, 10),
            actorId: req.user.id,
            details: `Milestone "${milestone.title}" forecast shifted from ${milestone.forecastDate.toISOString().slice(0, 10)} to ${fDate.toISOString().slice(0, 10)}.`,
            changedBy: req.user.name
          }
        });
      }
    }
    if (actualDate !== void 0) {
      if (actualDate) {
        const aDate = new Date(actualDate);
        if (Number.isNaN(aDate.getTime())) {
          return res.status(400).json({ error: "Invalid milestone actualDate." });
        }
        data.actualDate = aDate;
        await prisma.changeLogEntry.create({
          data: {
            projectId: milestone.projectId,
            entityType: "MILESTONE",
            entityId: milestone.id,
            action: "MILESTONE_ACHIEVED",
            what: `Milestone Achieved: ${milestone.title}`,
            fromValue: "Pending",
            toValue: aDate.toISOString().slice(0, 10),
            actorId: req.user.id,
            details: `Milestone "${milestone.title}" was marked as Achieved on ${aDate.toISOString().slice(0, 10)} by ${req.user.name}.`,
            changedBy: req.user.name
          }
        });
      } else {
        data.actualDate = null;
        await prisma.changeLogEntry.create({
          data: {
            projectId: milestone.projectId,
            entityType: "MILESTONE",
            entityId: milestone.id,
            action: "MILESTONE_REOPENED",
            what: `Milestone Reopened: ${milestone.title}`,
            fromValue: "Achieved",
            toValue: "Pending",
            actorId: req.user.id,
            details: `Milestone "${milestone.title}" was reverted to Pending by ${req.user.name}.`,
            changedBy: req.user.name
          }
        });
      }
    }
    const updated = await prisma.milestone.update({
      where: { id: req.params.id },
      data
    });
    res.json(updated);
  } catch (error) {
    res.status(500).json({ error: "Failed to update milestone" });
  }
});
router8.delete("/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const milestone = await prisma.milestone.findFirst({
      where: { id: req.params.id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!milestone) {
      return res.status(404).json({ error: "Milestone not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageMilestones(ctx, milestone.project)) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to manage milestones for this project." });
    }
    await prisma.milestone.delete({
      where: { id: req.params.id }
    });
    await prisma.changeLogEntry.create({
      data: {
        projectId: milestone.projectId,
        entityType: "MILESTONE",
        entityId: milestone.id,
        action: "MILESTONE_DELETED",
        what: `Milestone Deleted: ${milestone.title}`,
        actorId: req.user.id,
        details: `Milestone "${milestone.title}" was deleted by ${req.user.name}.`,
        changedBy: req.user.name
      }
    });
    res.json({ success: true, message: "Milestone deleted" });
  } catch (error) {
    console.error("Failed to delete milestone:", error);
    res.status(500).json({ error: "Failed to delete milestone" });
  }
});
var milestones_default = router8;

// server/routes/alerts.ts
init_prisma();
import { Router as Router9 } from "express";
init_authorizationService();
var router9 = Router9();
router9.use(requireTenantContext);
var alertsCache = /* @__PURE__ */ new Map();
var inflightAlerts = /* @__PURE__ */ new Map();
router9.get("/", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const cacheKey = `${req.tenantId}:${user.id}`;
    const now = Date.now();
    const cached = alertsCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return res.json(cached.data);
    }
    if (inflightAlerts.has(cacheKey)) {
      const data = await inflightAlerts.get(cacheKey);
      return res.json(data);
    }
    const compilePromise = (async () => {
      const companyId = req.tenantId;
      const ctx = await getUserHierarchyContext(user.id);
      const visibleProjectIds = ctx.authorizedProjectIds;
      const isCeoOrExec = ctx.isExecutive || String(user.role || "").trim().toUpperCase() === "CEO";
      const [
        notifications,
        pendingQualityChecks,
        projects,
        visibleWorkloadUserIds,
        projectActiveTasksCount,
        generalActiveTasksCount
      ] = await Promise.all([
        // 1. Direct Notifications for user
        prisma.notification.findMany({
          where: { companyId, userId: user.id },
          orderBy: { createdAt: "desc" },
          take: 20
        }),
        // 2. Incomplete Mandatory Quality Checks for user
        prisma.qualityCheck.findMany({
          where: {
            mandatory: true,
            checkedAt: null,
            task: {
              ...buildTaskVisibilityWhere(companyId, user.id),
              assigneeId: user.id,
              state: { not: "Completed" }
            }
          },
          include: {
            task: {
              include: {
                phase: { include: { project: { select: { id: true, name: true } } } }
              }
            }
          }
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
                avatarUrl: true
              }
            },
            phases: {
              orderBy: { order: "asc" },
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
                        avatarUrl: true
                      }
                    }
                  }
                }
              }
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
                    department: true
                  }
                }
              }
            },
            issues: {
              where: { state: { in: ["Open", "In progress"] } },
              select: {
                id: true,
                severity: true,
                title: true,
                detail: true,
                raisedAt: true
              }
            },
            risks: {
              where: { closedAt: null },
              select: {
                id: true,
                severity: true,
                description: true,
                mitigation: true,
                lastReviewedAt: true
              }
            }
          },
          orderBy: { name: "asc" }
        }),
        // 4. Determine visible workload user IDs
        getVisibleWorkloadUserIds(ctx),
        // 5. Company-wide active project tasks & general tasks (for CEO dashboard KPI)
        isCeoOrExec ? prisma.task.count({
          where: {
            companyId,
            phaseId: { not: null },
            state: { not: "Completed" }
          }
        }) : Promise.resolve(0),
        isCeoOrExec ? prisma.task.count({
          where: {
            companyId,
            phaseId: null,
            state: { not: "Completed" }
          }
        }) : Promise.resolve(0)
      ]);
      const criticalIssues = projects.flatMap(
        (p) => p.issues.filter((i) => i.severity === "Critical").map((i) => ({ ...i, project: { id: p.id, name: p.name } }))
      );
      const highRisks = projects.flatMap(
        (p) => p.risks.filter((r) => r.severity === "High").map((r) => ({ ...r, project: { id: p.id, name: p.name } }))
      );
      const allAuthorizedTasks = projects.flatMap(
        (p) => p.phases.flatMap(
          (ph) => ph.tasks.map((t) => ({
            ...t,
            phase: { project: { id: p.id, name: p.name } }
          }))
        )
      );
      const flaggedTasks = allAuthorizedTasks.filter(
        (t) => t.hasRiskFlag && t.state !== "Completed"
      );
      const blockedTasks = allAuthorizedTasks.filter((t) => t.state === "Blocked");
      const myTasks = allAuthorizedTasks.filter((t) => t.assigneeId === user.id && t.state !== "Completed").sort((a, b) => new Date(a.plannedEnd).getTime() - new Date(b.plannedEnd).getTime());
      const alertItems = [];
      for (const issue of criticalIssues) {
        alertItems.push({
          id: `issue-${issue.id}`,
          category: "CRITICAL_ISSUE",
          title: issue.title,
          subtitle: `Critical issue open: ${issue.detail.slice(0, 90)}...`,
          projectId: issue.project.id,
          projectName: issue.project.name,
          severity: "Critical",
          timestamp: issue.raisedAt,
          linkUrl: `/projects/${issue.project.id}?tab=issues&issue=${issue.id}`
        });
      }
      for (const risk of highRisks) {
        alertItems.push({
          id: `risk-${risk.id}`,
          category: "HIGH_RISK",
          title: `High Risk: ${risk.description.slice(0, 60)}...`,
          subtitle: `Mitigation: ${risk.mitigation || "No mitigation recorded yet."}`,
          projectId: risk.project.id,
          projectName: risk.project.name,
          severity: "High",
          timestamp: risk.lastReviewedAt,
          linkUrl: `/projects/${risk.project.id}?tab=risks`
        });
      }
      for (const task of flaggedTasks) {
        alertItems.push({
          id: `flag-${task.id}`,
          category: "RISK_FLAG",
          title: `Task Risk Flagged: ${task.title}`,
          subtitle: task.riskFlagReason || "Execution risk noted by team",
          projectId: task.phase?.project?.id ?? null,
          projectName: task.phase?.project?.name ?? "General Tasks",
          severity: "High",
          timestamp: task.updatedAt,
          linkUrl: task.phase?.project ? `/projects/${task.phase.project.id}?tab=tasks&task=${task.id}` : "/general-tasks"
        });
      }
      for (const task of blockedTasks) {
        alertItems.push({
          id: `blocked-${task.id}`,
          category: "BLOCKED",
          title: `Task Blocked: ${task.title}`,
          subtitle: `Assigned to ${task.assignee?.name || "Unassigned"}`,
          projectId: task.phase?.project?.id ?? null,
          projectName: task.phase?.project?.name ?? "General Tasks",
          severity: "Critical",
          timestamp: task.updatedAt,
          linkUrl: task.phase?.project ? `/projects/${task.phase.project.id}?tab=tasks&task=${task.id}` : "/general-tasks"
        });
      }
      for (const check of pendingQualityChecks) {
        alertItems.push({
          id: `qc-${check.id}`,
          category: "QUALITY_CHECK",
          title: `Mandatory Quality Check: ${check.label}`,
          subtitle: `Required for completion of "${check.task.title}"`,
          projectId: check.task.phase?.project?.id ?? null,
          projectName: check.task.phase?.project?.name ?? "General Tasks",
          severity: "Normal",
          timestamp: check.createdAt,
          linkUrl: check.task.phase?.project ? `/projects/${check.task.phase.project.id}?tab=tasks&task=${check.task.id}` : "/general-tasks"
        });
      }
      alertItems.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      let onTrackCount = 0;
      let atRiskCount = 0;
      let offTrackCount = 0;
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
            order: ph.order
          }))
        );
        const hasCritical = p.issues.some((i) => i.severity === "Critical");
        const hasHighRisk = p.risks.some((r) => r.severity === "High");
        const status = calculateProjectStatus({
          progress,
          plan,
          hasCriticalIssueOpen: hasCritical,
          hasHighRiskOpen: hasHighRisk,
          statusOverride: p.statusOverride
        });
        if (status === "ON_TRACK") onTrackCount++;
        else if (status === "AT_RISK") atRiskCount++;
        else if (status === "OFF_TRACK") offTrackCount++;
        const membersMap = /* @__PURE__ */ new Map();
        if (p.owner) {
          membersMap.set(p.owner.id, {
            id: p.owner.id,
            name: p.owner.name,
            email: p.owner.email,
            role: p.owner.roleDefinition?.name || p.owner.role,
            roleRank: p.owner.roleDefinition?.rank ?? 2,
            isExecutive: p.owner.roleDefinition?.isExecutive ?? false,
            isIntern: p.owner.roleDefinition?.rank === 4 || p.owner.role === "Intern",
            membershipType: "Project Owner",
            avatarUrl: p.owner.avatarUrl,
            assignedTasksCount: 0,
            activeTasks: []
          });
        }
        for (const m of p.memberships) {
          if (!membersMap.has(m.user.id)) {
            const rank = m.user.roleDefinition?.rank ?? (m.user.role === "Intern" ? 4 : 3);
            membersMap.set(m.user.id, {
              id: m.user.id,
              name: m.user.name,
              email: m.user.email,
              role: m.user.roleDefinition?.name || m.user.role,
              roleRank: rank,
              isExecutive: m.user.roleDefinition?.isExecutive ?? false,
              isIntern: rank === 4 || m.user.role === "Intern",
              membershipType: m.role || "Member",
              avatarUrl: m.user.avatarUrl,
              department: m.user.department,
              assignedTasksCount: 0,
              activeTasks: []
            });
          }
        }
        for (const t of allTasks) {
          if (t.assignee) {
            if (!membersMap.has(t.assignee.id)) {
              const rank = t.assignee.roleDefinition?.rank ?? (t.assignee.role === "Intern" ? 4 : 3);
              membersMap.set(t.assignee.id, {
                id: t.assignee.id,
                name: t.assignee.name,
                role: t.assignee.roleDefinition?.name || t.assignee.role,
                roleRank: rank,
                isExecutive: t.assignee.roleDefinition?.isExecutive ?? false,
                isIntern: rank === 4 || t.assignee.role === "Intern",
                membershipType: "Contributor",
                avatarUrl: t.assignee.avatarUrl,
                assignedTasksCount: 0,
                activeTasks: []
              });
            }
            const memberEntry = membersMap.get(t.assignee.id);
            memberEntry.assignedTasksCount++;
            if (t.state !== "Completed") {
              memberEntry.activeTasks.push(t.title);
            }
          }
        }
        return {
          id: p.id,
          name: p.name,
          goal: p.goal,
          status,
          progress,
          plan,
          owner: p.owner,
          totalTasksCount: allTasks.length,
          completedTasksCount: allTasks.filter((t) => t.state === "Completed").length,
          activeTasksCount: allTasks.filter((t) => t.state !== "Completed").length,
          members: Array.from(membersMap.values())
        };
      });
      let scopedTasks = allAuthorizedTasks;
      if (!ctx.isExecutive) {
        if (ctx.roleRank <= 2 || ctx.allSubordinateIds.length > 0) {
          const allowedAssigneeIds = /* @__PURE__ */ new Set([user.id, ...ctx.allSubordinateIds]);
          scopedTasks = allAuthorizedTasks.filter(
            (t) => !t.assigneeId || allowedAssigneeIds.has(t.assigneeId)
          );
        } else {
          scopedTasks = allAuthorizedTasks.filter((t) => t.assigneeId === user.id);
        }
      }
      const taskDistribution = {
        total: scopedTasks.length,
        completed: scopedTasks.filter((t) => t.state === "Completed").length,
        inProgress: scopedTasks.filter((t) => t.state === "In progress").length,
        blocked: scopedTasks.filter((t) => t.state === "Blocked").length,
        notStarted: scopedTasks.filter((t) => t.state === "Not started").length
      };
      let subordinateTasks = [];
      if (ctx.roleRank <= 2 && ctx.allSubordinateIds.length > 0) {
        subordinateTasks = allAuthorizedTasks.filter((t) => t.assigneeId && ctx.allSubordinateIds.includes(t.assigneeId) && t.state !== "Completed").map((t) => ({
          id: t.id,
          title: t.title,
          state: t.state,
          priority: t.priority,
          plannedEnd: t.plannedEnd,
          plannedHours: t.plannedHours,
          assignee: t.assignee
        }));
      }
      const workloadAllocations = await prisma.allocation.findMany({
        where: {
          companyId,
          userId: { in: visibleWorkloadUserIds },
          weekStartDate: /* @__PURE__ */ new Date("2026-09-14T00:00:00Z"),
          ...ctx.isExecutive ? {} : { projectId: { in: visibleProjectIds } }
        }
      });
      const userHoursMap = /* @__PURE__ */ new Map();
      visibleWorkloadUserIds.forEach((id) => userHoursMap.set(id, 0));
      workloadAllocations.forEach((a) => {
        userHoursMap.set(a.userId, (userHoursMap.get(a.userId) || 0) + a.allocatedHours);
      });
      let overallocatedCount = 0;
      let balancedCount = 0;
      let availableCount = 0;
      for (const hours of userHoursMap.values()) {
        const metrics = calculateWorkload(hours, 37);
        if (metrics.status === "OVER") overallocatedCount++;
        else if (metrics.status === "BALANCED") balancedCount++;
        else availableCount++;
      }
      const myAllocatedHours = userHoursMap.get(user.id) || 0;
      const myWorkloadMetrics = calculateWorkload(myAllocatedHours, 37);
      const groupedByProject = {};
      for (const alert of alertItems) {
        if (!groupedByProject[alert.projectId]) {
          groupedByProject[alert.projectId] = {
            projectName: alert.projectName,
            alerts: []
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
            generalTasks: generalActiveTasksCount
          }
        },
        dashboardScope: {
          roleRank: ctx.roleRank,
          isExecutive: ctx.isExecutive,
          canManageUsers: ctx.canManageUsers,
          isManager: ctx.roleRank <= 2 || ctx.allSubordinateIds.length > 0,
          visibleProjectsCount: projects.length,
          visibleTeamCount: visibleWorkloadUserIds.length
        },
        dashboardProjects,
        taskDistribution,
        subordinateTasks,
        workloadMetrics: {
          teamDistribution: ctx.isExecutive || ctx.roleRank <= 2 ? {
            totalTeam: visibleWorkloadUserIds.length,
            overallocatedCount,
            balancedCount,
            availableCount
          } : null,
          myWorkload: {
            allocatedHours: myAllocatedHours,
            referenceHours: 37,
            percentage: myWorkloadMetrics.percentage,
            status: myWorkloadMetrics.status,
            statusLabel: myWorkloadMetrics.statusLabel
          }
        },
        groupedByProject,
        alerts: alertItems,
        myTasks,
        notifications
      };
    })();
    inflightAlerts.set(cacheKey, compilePromise);
    try {
      const data = await compilePromise;
      alertsCache.set(cacheKey, {
        data,
        expiresAt: Date.now() + 15e3
        // 15s TTL
      });
      res.json(data);
    } finally {
      inflightAlerts.delete(cacheKey);
    }
  } catch (error) {
    console.error("Failed to compile alerts:", error);
    res.status(500).json({ error: "Failed to retrieve alerts" });
  }
});
router9.get("/badges", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const companyId = req.tenantId;
    const ctx = await getUserHierarchyContext(user.id);
    const visibleProjectIds = ctx.authorizedProjectIds;
    const [
      criticalIssuesCount,
      highRisksCount,
      flaggedTasksCount,
      blockedTasksCount,
      pendingQualityChecksCount
    ] = await Promise.all([
      prisma.issue.count({
        where: {
          companyId,
          projectId: { in: visibleProjectIds },
          severity: "Critical",
          state: { not: "Closed" }
        }
      }),
      prisma.risk.count({
        where: {
          project: { companyId },
          projectId: { in: visibleProjectIds },
          severity: "High",
          closedAt: null
        }
      }),
      prisma.task.count({
        where: {
          ...buildTaskVisibilityWhere(companyId, user.id),
          hasRiskFlag: true,
          phase: { projectId: { in: visibleProjectIds } },
          state: { not: "Completed" }
        }
      }),
      prisma.task.count({
        where: {
          ...buildTaskVisibilityWhere(companyId, user.id),
          state: "Blocked",
          phase: { projectId: { in: visibleProjectIds } }
        }
      }),
      prisma.qualityCheck.count({
        where: {
          mandatory: true,
          checkedAt: null,
          task: {
            ...buildTaskVisibilityWhere(companyId, user.id),
            assigneeId: user.id,
            state: { not: "Completed" }
          }
        }
      })
    ]);
    const alertsCount = criticalIssuesCount + highRisksCount + flaggedTasksCount + blockedTasksCount + pendingQualityChecksCount;
    res.json({
      alertsBadge: alertsCount,
      criticalIssuesBadge: criticalIssuesCount
    });
  } catch (error) {
    console.error("Failed to get alert badges:", error);
    res.status(500).json({ error: "Failed to retrieve alert badges" });
  }
});
router9.post("/notifications/:id/read", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const notification = await prisma.notification.findFirst({
      where: { id: req.params.id, companyId: req.tenantId, userId: user.id }
    });
    if (!notification) {
      return res.status(404).json({ error: "Notification not found" });
    }
    await prisma.notification.update({
      where: { id: notification.id },
      data: { isRead: true }
    });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: "Failed to mark notification read" });
  }
});
var alerts_default = router9;

// server/routes/workload.ts
init_prisma();
import { Router as Router10 } from "express";
init_authorizationService();
var router10 = Router10();
router10.use(requireTenantContext);
router10.get("/summary", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { weekStart: queryWeekStart } = req.query;
    let weekDate;
    if (queryWeekStart) {
      weekDate = new Date(String(queryWeekStart));
    } else {
      weekDate = /* @__PURE__ */ new Date("2026-09-14T00:00:00Z");
    }
    const visibleUserIds = await getVisibleWorkloadUserIds(ctx);
    const weekStart = weekDate;
    const weekEnd = new Date(weekDate.getTime() + 7 * 24 * 60 * 60 * 1e3 - 1);
    const companyId = req.tenantId;
    const [users, approvedLeaves] = await Promise.all([
      prisma.user.findMany({
        where: {
          companyId,
          id: { in: visibleUserIds },
          isSignupCompleted: true,
          deletedAt: null
        },
        select: {
          id: true,
          allocations: {
            where: {
              companyId,
              weekStartDate: weekDate,
              ...ctx.bypassPermissions || ctx.isExecutive ? {} : { projectId: { in: ctx.authorizedProjectIds } }
            },
            select: {
              allocatedHours: true
            }
          },
          tasks: {
            where: {
              ...buildTaskVisibilityWhere(companyId, user.id),
              state: { not: "Completed" },
              ...ctx.bypassPermissions || ctx.isExecutive ? {} : { OR: [{ phaseId: null }, { phase: { projectId: { in: ctx.authorizedProjectIds } } }] }
            },
            select: {
              id: true,
              plannedStart: true,
              plannedEnd: true
            }
          }
        }
      }),
      prisma.leaveRequest.findMany({
        where: {
          companyId,
          requestedBy: { in: visibleUserIds },
          status: "Approved",
          startDate: { lte: weekEnd },
          endDate: { gte: weekStart }
        },
        select: {
          id: true,
          requestedBy: true,
          dayType: true,
          startDate: true,
          endDate: true
        }
      })
    ]);
    let overallocatedCount = 0;
    let balancedCount = 0;
    let availableCount = 0;
    let teamOnLeaveCount = 0;
    let schedulingConflictsCount = 0;
    for (const u of users) {
      const userLeaves = approvedLeaves.filter((l) => l.requestedBy === u.id);
      if (userLeaves.length > 0) teamOnLeaveCount++;
      let leaveDeductionHours = 0;
      for (const l of userLeaves) {
        const lStart = Math.max(new Date(l.startDate).getTime(), weekStart.getTime());
        const lEnd = Math.min(new Date(l.endDate).getTime(), weekEnd.getTime());
        const days = Math.max(1, Math.round((lEnd - lStart) / (1e3 * 60 * 60 * 24)) + 1);
        const dayHours = l.dayType === "Half day" ? 3.7 : 7.4;
        leaveDeductionHours += days * dayHours;
      }
      leaveDeductionHours = Math.min(37, Math.round(leaveDeductionHours * 10) / 10);
      const effectiveReferenceHours = Math.max(0, 37 - leaveDeductionHours);
      const totalAllocatedHours = u.allocations.reduce((sum, a) => sum + a.allocatedHours, 0);
      const metrics = calculateWorkload(totalAllocatedHours, effectiveReferenceHours > 0 ? effectiveReferenceHours : 1);
      let status = metrics.status;
      if (effectiveReferenceHours === 0) {
        status = totalAllocatedHours > 0 ? "OVER" : "AVAILABLE";
      }
      if (status === "OVER") overallocatedCount++;
      else if (status === "BALANCED") balancedCount++;
      else availableCount++;
      let hasConflict = false;
      for (const t of u.tasks) {
        for (const l of userLeaves) {
          const tStart = t.plannedStart ? new Date(t.plannedStart).getTime() : weekStart.getTime();
          const tEnd = t.plannedEnd ? new Date(t.plannedEnd).getTime() : weekEnd.getTime();
          const lStart = new Date(l.startDate).getTime();
          const lEnd = new Date(l.endDate).getTime();
          if (tStart <= lEnd && tEnd >= lStart) {
            hasConflict = true;
            break;
          }
        }
        if (hasConflict) break;
      }
      if (hasConflict) schedulingConflictsCount++;
    }
    res.json({
      weekStartDate: weekDate.toISOString(),
      summary: {
        totalTeam: users.length,
        overallocatedCount,
        balancedCount,
        availableCount,
        teamOnLeaveCount,
        schedulingConflictsCount
      },
      scope: {
        isExecutive: ctx.isExecutive,
        subordinatesCount: ctx.allSubordinateIds.length,
        visibleUserCount: users.length,
        hasTeamVisibility: Boolean(ctx.bypassPermissions || ctx.isExecutive || ctx.autoAddToProjects || ctx.allSubordinateIds.length > 0)
      }
    });
  } catch (error) {
    console.error("Failed to calculate workload summary:", error);
    res.status(500).json({ error: "Failed to retrieve workload summary" });
  }
});
router10.get("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { weekStart: queryWeekStart, search, status: statusFilter } = req.query;
    let weekDate;
    if (queryWeekStart) {
      weekDate = new Date(String(queryWeekStart));
    } else {
      weekDate = /* @__PURE__ */ new Date("2026-09-14T00:00:00Z");
    }
    const visibleUserIds = await getVisibleWorkloadUserIds(ctx);
    const weekStart = weekDate;
    const weekEnd = new Date(weekDate.getTime() + 7 * 24 * 60 * 60 * 1e3 - 1);
    const companyId = req.tenantId;
    const [users, approvedLeaves] = await Promise.all([
      prisma.user.findMany({
        where: {
          companyId,
          id: { in: visibleUserIds },
          isSignupCompleted: true,
          deletedAt: null
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          department: true,
          avatarUrl: true,
          allocations: {
            where: {
              companyId,
              weekStartDate: weekDate,
              ...ctx.bypassPermissions || ctx.isExecutive ? {} : { projectId: { in: ctx.authorizedProjectIds } }
            },
            select: {
              id: true,
              allocatedHours: true,
              projectId: true,
              project: { select: { id: true, name: true } }
            }
          },
          tasks: {
            where: {
              ...buildTaskVisibilityWhere(companyId, user.id),
              state: { not: "Completed" },
              ...ctx.bypassPermissions || ctx.isExecutive ? {} : { OR: [{ phaseId: null }, { phase: { projectId: { in: ctx.authorizedProjectIds } } }] }
            },
            select: {
              id: true,
              title: true,
              plannedStart: true,
              plannedEnd: true
            }
          }
        },
        orderBy: [{ role: "asc" }, { name: "asc" }]
      }),
      // Query APPROVED leaves for visible users during active week (pending requests are never treated as approved absences)
      prisma.leaveRequest.findMany({
        where: {
          companyId,
          requestedBy: { in: visibleUserIds },
          status: "Approved",
          startDate: { lte: weekEnd },
          endDate: { gte: weekStart }
        },
        select: {
          id: true,
          requestedBy: true,
          leaveType: true,
          dayType: true,
          startDate: true,
          endDate: true,
          reason: true
        }
      })
    ]);
    const workloadData = users.map((u) => {
      const userLeaves = approvedLeaves.filter((l) => l.requestedBy === u.id);
      let leaveDeductionHours = 0;
      for (const l of userLeaves) {
        const lStart = Math.max(new Date(l.startDate).getTime(), weekStart.getTime());
        const lEnd = Math.min(new Date(l.endDate).getTime(), weekEnd.getTime());
        const days = Math.max(1, Math.round((lEnd - lStart) / (1e3 * 60 * 60 * 24)) + 1);
        const dayHours = l.dayType === "Half day" ? 3.7 : 7.4;
        leaveDeductionHours += days * dayHours;
      }
      leaveDeductionHours = Math.min(37, Math.round(leaveDeductionHours * 10) / 10);
      const effectiveReferenceHours = Math.max(0, 37 - leaveDeductionHours);
      const totalAllocatedHours = u.allocations.reduce((sum, a) => sum + a.allocatedHours, 0);
      const metrics = calculateWorkload(totalAllocatedHours, effectiveReferenceHours > 0 ? effectiveReferenceHours : 1);
      if (effectiveReferenceHours === 0) {
        if (totalAllocatedHours > 0) {
          metrics.status = "OVER";
          metrics.statusLabel = "Overallocated (On Leave)";
        } else {
          metrics.status = "AVAILABLE";
          metrics.statusLabel = "On Full Leave";
        }
      }
      const schedulingConflicts = [];
      for (const t of u.tasks) {
        for (const l of userLeaves) {
          const tStart = t.plannedStart ? new Date(t.plannedStart).getTime() : weekStart.getTime();
          const tEnd = t.plannedEnd ? new Date(t.plannedEnd).getTime() : weekEnd.getTime();
          const lStart = new Date(l.startDate).getTime();
          const lEnd = new Date(l.endDate).getTime();
          if (tStart <= lEnd && tEnd >= lStart) {
            schedulingConflicts.push(`Task "${t.title}" scheduled during approved ${l.leaveType}`);
          }
        }
      }
      const projectMap = /* @__PURE__ */ new Map();
      for (const a of u.allocations) {
        if (!projectMap.has(a.project.id)) {
          projectMap.set(a.project.id, { id: a.project.id, name: a.project.name, hours: a.allocatedHours });
        } else {
          projectMap.get(a.project.id).hours += a.allocatedHours;
        }
      }
      return {
        user: {
          id: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          department: u.department,
          avatarUrl: u.avatarUrl
        },
        referenceHours: 37,
        effectiveReferenceHours,
        leaveDeductionHours,
        approvedLeaves: userLeaves.map((l) => ({
          id: l.id,
          leaveType: l.leaveType,
          dayType: l.dayType,
          startDate: l.startDate,
          endDate: l.endDate,
          // Reason is sanitized to null for colleagues to safeguard private information
          reason: u.id === ctx.userId || ctx.allSubordinateIds.includes(u.id) || ctx.isExecutive ? l.reason : null
        })),
        hasSchedulingConflict: schedulingConflicts.length > 0,
        schedulingConflicts,
        allocatedHours: totalAllocatedHours,
        workloadPercentage: metrics.percentage,
        status: metrics.status,
        statusLabel: metrics.statusLabel,
        projects: Array.from(projectMap.values()),
        activeTasksCount: u.tasks.length
      };
    });
    const overallocatedCount = workloadData.filter((w) => w.status === "OVER").length;
    const balancedCount = workloadData.filter((w) => w.status === "BALANCED").length;
    const availableCount = workloadData.filter((w) => w.status === "AVAILABLE").length;
    const teamOnLeaveCount = workloadData.filter((w) => w.approvedLeaves.length > 0).length;
    const schedulingConflictsCount = workloadData.filter((w) => w.hasSchedulingConflict).length;
    let filteredWorkload = workloadData;
    if (search && typeof search === "string" && search.trim()) {
      const q = search.trim().toLowerCase();
      filteredWorkload = filteredWorkload.filter(
        (m) => m.user.name.toLowerCase().includes(q) || m.user.email.toLowerCase().includes(q) || m.user.department && m.user.department.toLowerCase().includes(q)
      );
    }
    if (statusFilter && typeof statusFilter === "string" && statusFilter !== "ALL") {
      const sf = statusFilter.toUpperCase();
      if (sf === "ON_LEAVE") {
        filteredWorkload = filteredWorkload.filter((m) => m.approvedLeaves.length > 0);
      } else {
        filteredWorkload = filteredWorkload.filter((m) => m.status === sf);
      }
    }
    const totalCount = filteredWorkload.length;
    res.setHeader("X-Total-Count", String(totalCount));
    const isPaginated = req.query.page !== void 0 || req.query.limit !== void 0;
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10) || 1);
    const limit = Math.min(Math.max(1, parseInt(String(req.query.limit || "10"), 10) || 10), 200);
    const paginatedItems = isPaginated ? filteredWorkload.slice((page - 1) * limit, page * limit) : filteredWorkload.slice(0, 500);
    const responsePayload = {
      weekStartDate: weekDate.toISOString(),
      summary: {
        totalTeam: users.length,
        overallocatedCount,
        balancedCount,
        availableCount,
        teamOnLeaveCount,
        schedulingConflictsCount
      },
      workload: paginatedItems,
      scope: {
        isExecutive: ctx.isExecutive,
        subordinatesCount: ctx.allSubordinateIds.length,
        visibleUserCount: users.length,
        hasTeamVisibility: Boolean(ctx.bypassPermissions || ctx.isExecutive || ctx.autoAddToProjects || ctx.allSubordinateIds.length > 0)
      }
    };
    if (isPaginated) {
      responsePayload.pagination = {
        total: totalCount,
        page,
        limit,
        totalPages: Math.ceil(totalCount / limit) || 1
      };
    }
    res.json(responsePayload);
  } catch (error) {
    console.error("Failed to calculate workload:", error);
    res.status(500).json({ error: "Failed to retrieve workload data" });
  }
});
router10.post("/allocate", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { userId, projectId, weekStartDate, allocatedHours } = req.body;
    if (!userId || !projectId || !weekStartDate || allocatedHours === void 0) {
      return res.status(400).json({ error: "userId, projectId, weekStartDate, and allocatedHours are required" });
    }
    const parsedWeekStart = new Date(weekStartDate);
    if (Number.isNaN(parsedWeekStart.getTime())) {
      return res.status(400).json({ error: "Invalid weekStartDate." });
    }
    const numericHours = Number(allocatedHours);
    if (!Number.isFinite(numericHours) || numericHours < 0 || numericHours > 168) {
      return res.status(400).json({ error: "allocatedHours must be a number between 0 and 168." });
    }
    const companyId = req.tenantId;
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { ownerId: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const isMember = await prisma.projectMembership.findUnique({
      where: { projectId_userId: { projectId, userId } }
    });
    const callerMembership = await prisma.projectMembership.findUnique({
      where: { projectId_userId: { projectId, userId: ctx.userId } }
    });
    const canAllocateOnProject = ctx.bypassPermissions || ctx.isExecutive || project.ownerId === ctx.userId || ctx.autoAddToProjects && (Boolean(isMember) || Boolean(callerMembership));
    if (!canAllocateOnProject) {
      return res.status(403).json({ error: "Forbidden: You can only allocate resources on projects you own or manage." });
    }
    const isSelf = userId === ctx.userId;
    const isSubordinate = ctx.allSubordinateIds.includes(userId);
    const targetUser = await prisma.user.findFirst({
      where: { id: userId, companyId, deletedAt: null },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "Target user does not exist in this company" });
    }
    const targetRank = targetUser.roleDefinition?.rank ?? 3;
    const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);
    if (!ctx.bypassPermissions) {
      if (targetBypass && !isSubordinate && !isSelf) {
        return res.status(403).json({
          error: "Forbidden: Cannot allocate a user with administrative bypass permissions."
        });
      }
      if (targetRank <= ctx.roleRank && !isSubordinate && !isSelf) {
        return res.status(403).json({
          error: "Forbidden: Cannot allocate a user at or above your hierarchy level."
        });
      }
    }
    const isEligibleTarget = ctx.bypassPermissions || isSelf || isSubordinate || ctx.autoAddToProjects && targetRank > ctx.roleRank && !targetBypass || Boolean(isMember) && !ctx.bypassPermissions && !ctx.isExecutive;
    if (!isEligibleTarget) {
      return res.status(403).json({
        error: "Forbidden: Cannot allocate a user who is not a project member or in your reporting scope."
      });
    }
    if (!isMember) {
      await prisma.projectMembership.create({
        data: {
          projectId,
          userId,
          role: "Member"
        }
      });
    }
    const allocation = await prisma.allocation.upsert({
      where: {
        userId_projectId_weekStartDate: {
          userId,
          projectId,
          weekStartDate: parsedWeekStart
        }
      },
      update: {
        allocatedHours: numericHours
      },
      create: {
        companyId,
        userId,
        projectId,
        weekStartDate: parsedWeekStart,
        allocatedHours: numericHours
      },
      include: {
        user: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } }
      }
    });
    res.json(allocation);
  } catch (error) {
    console.error("Failed to save allocation:", error);
    res.status(500).json({ error: "Failed to save allocation" });
  }
});
var workload_default = router10;

// server/routes/notifications.ts
init_prisma();
import { Router as Router11 } from "express";
var router11 = Router11();
router11.use(requireTenantContext);
router11.get("/unread-count", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const unreadCount = await prisma.notification.count({
      where: { companyId: req.tenantId, userId, isRead: false }
    });
    res.json({ unreadCount });
  } catch (error) {
    console.error("Failed to get notification unread count:", error);
    res.status(500).json({ error: "Failed to retrieve notification count" });
  }
});
router11.get("/", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { page, limit, unreadOnly } = req.query;
    const where = { companyId: req.tenantId, userId };
    if (unreadOnly === "true" || unreadOnly === "1") {
      where.isRead = false;
    }
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;
    const [notifications, total, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: "desc" },
        take,
        skip
      }),
      prisma.notification.count({ where }),
      prisma.notification.count({
        where: { companyId: req.tenantId, userId, isRead: false }
      })
    ]);
    res.setHeader("X-Total-Count", String(total));
    if (isPaginated) {
      const totalPages = Math.ceil(total / take) || 1;
      return res.json({
        notifications,
        unreadCount,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    res.json({ notifications, unreadCount });
  } catch (error) {
    console.error("Failed to get notifications:", error);
    res.status(500).json({ error: "Failed to retrieve notifications" });
  }
});
router11.post("/:id/read", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const notification = await prisma.notification.findFirst({
      where: { id, companyId: req.tenantId, userId }
    });
    if (!notification) {
      return res.status(404).json({ error: "Notification not found" });
    }
    const updated = await prisma.notification.update({
      where: { id },
      data: { isRead: true }
    });
    const unreadCount = await prisma.notification.count({
      where: { companyId: req.tenantId, userId, isRead: false }
    });
    res.json({ notification: updated, unreadCount });
  } catch (error) {
    console.error("Failed to mark notification read:", error);
    res.status(500).json({ error: "Failed to update notification" });
  }
});
router11.post("/read-all", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    await prisma.notification.updateMany({
      where: { companyId: req.tenantId, userId, isRead: false },
      data: { isRead: true }
    });
    res.json({ success: true, unreadCount: 0 });
  } catch (error) {
    console.error("Failed to mark all read:", error);
    res.status(500).json({ error: "Failed to update notifications" });
  }
});
router11.delete("/:id", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;
    const notification = await prisma.notification.findFirst({
      where: { id, companyId: req.tenantId, userId }
    });
    if (!notification) {
      return res.status(404).json({ error: "Notification not found" });
    }
    await prisma.notification.delete({
      where: { id }
    });
    const unreadCount = await prisma.notification.count({
      where: { companyId: req.tenantId, userId, isRead: false }
    });
    res.json({ success: true, unreadCount });
  } catch (error) {
    console.error("Failed to delete notification:", error);
    res.status(500).json({ error: "Failed to delete notification" });
  }
});
var notifications_default = router11;

// server/routes/push.ts
init_prisma();
import { Router as Router12 } from "express";
import { z as z2 } from "zod";
var router12 = Router12();
router12.use(requireTenantContext);
var PushSubscribeSchema = z2.object({
  endpoint: z2.string().url("Invalid push endpoint URL").max(2e3),
  keys: z2.object({
    p256dh: z2.string().min(1, "Missing p256dh key").max(512),
    auth: z2.string().min(1, "Missing auth key").max(256)
  }),
  userAgent: z2.string().max(500).optional()
});
var PushUnsubscribeSchema = z2.object({
  endpoint: z2.string().url().max(2e3).optional()
});
router12.get("/vapid-public-key", (_req, res) => {
  return res.json({
    enabled: isPushEnabled(),
    publicKey: getVapidPublicKey()
  });
});
router12.get("/status", async (req, res) => {
  try {
    const companyId = req.tenantId;
    const userId = req.user.id;
    const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint.trim() : "";
    const [subscriptionCount, matching] = await Promise.all([
      prisma.pushSubscription.count({
        where: { companyId, userId }
      }),
      endpoint ? prisma.pushSubscription.findFirst({
        where: { companyId, userId, endpoint },
        select: { id: true }
      }) : Promise.resolve(null)
    ]);
    return res.json({
      enabled: isPushEnabled(),
      subscriptionCount,
      subscribed: endpoint ? Boolean(matching) : subscriptionCount > 0
    });
  } catch (error) {
    console.error("[Push] Failed to check status:", error);
    return res.status(500).json({ error: "Failed to check desktop push status" });
  }
});
router12.post("/subscribe", async (req, res) => {
  try {
    if (!isPushEnabled()) {
      return res.status(503).json({ error: "Desktop push notifications are not configured on the server." });
    }
    const parsed = PushSubscribeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid push subscription" });
    }
    const companyId = req.tenantId;
    const userId = req.user.id;
    const { endpoint, keys, userAgent } = parsed.data;
    const subscription = await prisma.pushSubscription.upsert({
      where: { endpoint },
      update: {
        companyId,
        userId,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: userAgent || req.get("user-agent") || null
      },
      create: {
        companyId,
        userId,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        userAgent: userAgent || req.get("user-agent") || null
      },
      select: {
        id: true,
        endpoint: true,
        createdAt: true
      }
    });
    return res.status(201).json({ ok: true, subscription });
  } catch (error) {
    console.error("[Push] Failed to save subscription:", error);
    return res.status(500).json({ error: "Failed to save push subscription" });
  }
});
router12.post("/unsubscribe", async (req, res) => {
  try {
    const parsed = PushUnsubscribeSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid unsubscribe payload" });
    }
    const removed = await removeUserPushSubscriptions({
      companyId: req.tenantId,
      userId: req.user.id,
      endpoint: parsed.data.endpoint
    });
    return res.json({ ok: true, removed });
  } catch (error) {
    console.error("[Push] Failed to unsubscribe:", error);
    return res.status(500).json({ error: "Failed to remove push subscription" });
  }
});
router12.post("/test", async (req, res) => {
  try {
    if (!isPushEnabled()) {
      return res.status(503).json({ error: "Desktop push notifications are not configured on the server." });
    }
    const result = await sendPushToUser({
      companyId: req.tenantId,
      userId: req.user.id,
      title: "Desktop Push Active",
      body: "You will now receive workspace alerts even when this tab is in the background or closed.",
      url: "/settings",
      tag: "push-test"
    });
    if (result.sent === 0) {
      return res.status(400).json({
        error: "No active push subscription found for this browser. Enable Desktop Push first."
      });
    }
    return res.json({ ok: true, ...result });
  } catch (error) {
    console.error("[Push] Failed to send test notification:", error);
    return res.status(500).json({ error: "Failed to send test push notification" });
  }
});
var push_default = router12;

// server/routes/calls.ts
init_prisma();
import { Router as Router13 } from "express";
import { z as z3 } from "zod";
var router13 = Router13();
var CallTokenSchema = z3.object({
  conversationId: z3.string().trim().min(1, "conversationId is required"),
  type: z3.enum(["direct", "group"]).optional()
});
router13.post("/token", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const companyId = req.tenantId;
    const parsed = CallTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid request" });
    }
    const { conversationId } = parsed.data;
    const conversation = await prisma.chatConversation.findFirst({
      where: {
        id: conversationId,
        project: { companyId }
      },
      select: {
        id: true,
        projectId: true,
        type: true,
        user1Id: true,
        user2Id: true
      }
    });
    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }
    if (conversation.type === "DIRECT") {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: "Forbidden: You are not a participant of this conversation." });
      }
    } else {
      const hasAccess = await canAccessProjectChat(user.id, user.role, conversation.projectId, companyId);
      if (!hasAccess) {
        return res.status(403).json({ error: "Forbidden: You do not have access to this group chat." });
      }
    }
    const minted = mintAgoraVoiceToken(companyId, conversation.id, user.id);
    if (!minted) {
      return res.status(503).json({
        error: "Voice calling is not configured on the server (missing AGORA_APP_ID or AGORA_APP_CERTIFICATE)."
      });
    }
    return res.json(minted);
  } catch (error) {
    console.error("[Calls] Failed to mint Agora token:", error);
    return res.status(500).json({ error: "Failed to generate voice call token" });
  }
});
var calls_default = router13;

// server/routes/approvals.ts
init_prisma();
import { Router as Router14 } from "express";
init_authorizationService();
var router14 = Router14();
router14.use(requireTenantContext);
router14.get("/summary", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { projectId } = req.query;
    let whereClause = { project: { companyId: req.tenantId } };
    if (projectId && projectId !== "ALL") {
      const targetProjectId = String(projectId);
      if (!canViewProject(ctx, targetProjectId)) {
        return res.status(403).json({ error: "Forbidden: You do not have access to this project." });
      }
      whereClause.projectId = targetProjectId;
    } else if (!ctx.isExecutive) {
      whereClause = {
        project: { companyId: req.tenantId },
        OR: [
          { approverId: user.id },
          { requestedBy: user.id },
          { projectId: { in: ctx.authorizedProjectIds } },
          ...ctx.allSubordinateIds.length > 0 ? [{ requestedBy: { in: ctx.allSubordinateIds } }] : []
        ]
      };
    }
    const [stateGroups, actionableCount, total] = await Promise.all([
      prisma.approvalRequest.groupBy({
        by: ["state"],
        where: whereClause,
        _count: { id: true }
      }),
      prisma.approvalRequest.count({
        where: {
          ...whereClause,
          approverId: user.id,
          state: "Pending"
        }
      }),
      prisma.approvalRequest.count({ where: whereClause })
    ]);
    const byState = {
      Pending: 0,
      Approved: 0,
      Rejected: 0
    };
    stateGroups.forEach((g) => {
      byState[g.state] = g._count.id;
    });
    res.json({
      total,
      pendingCount: byState["Pending"] || 0,
      approvedCount: byState["Approved"] || 0,
      rejectedCount: byState["Rejected"] || 0,
      actionableCount
    });
  } catch (error) {
    console.error("Failed to get approvals summary:", error);
    res.status(500).json({ error: "Failed to retrieve approvals summary" });
  }
});
router14.get("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const {
      filter,
      // 'actionable' | 'all' | 'mine'
      projectId,
      type,
      state,
      page,
      limit
    } = req.query;
    const ctx = await getUserHierarchyContext(user.id);
    const baseTenantFilter = { project: { companyId: req.tenantId } };
    let whereClause = { ...baseTenantFilter };
    if (filter === "actionable") {
      whereClause = { ...baseTenantFilter, approverId: user.id, state: "Pending" };
    } else if (filter === "mine") {
      whereClause = { ...baseTenantFilter, requestedBy: user.id };
    } else if (ctx.isExecutive) {
      whereClause = { ...baseTenantFilter };
    } else {
      whereClause = {
        ...baseTenantFilter,
        OR: [
          { approverId: user.id },
          { requestedBy: user.id },
          { projectId: { in: ctx.authorizedProjectIds } },
          ...ctx.allSubordinateIds.length > 0 ? [{ requestedBy: { in: ctx.allSubordinateIds } }] : []
        ]
      };
    }
    if (projectId && projectId !== "ALL") {
      const targetProjectId = String(projectId);
      const targetProject = await prisma.project.findFirst({
        where: { id: targetProjectId, companyId: req.tenantId },
        select: { id: true }
      });
      if (!targetProject) {
        return res.status(404).json({ error: "Project not found" });
      }
      if (!ctx.isExecutive && !canViewProject(ctx, targetProjectId)) {
        return res.status(403).json({ error: "Forbidden: You do not have access to this project." });
      }
      whereClause.projectId = targetProjectId;
    }
    if (type && type !== "ALL") {
      whereClause.type = String(type);
    }
    if (state && state !== "ALL") {
      whereClause.state = String(state);
    }
    const selectProjection = {
      id: true,
      projectId: true,
      type: true,
      summary: true,
      detail: true,
      impact: true,
      requestedBy: true,
      requestedAt: true,
      approverId: true,
      state: true,
      decidedAt: true,
      decisionNote: true,
      payload: true,
      version: true,
      previousRequestId: true,
      project: { select: { id: true, name: true, ownerId: true, sponsor: true } },
      requester: { select: { id: true, name: true, role: true, avatarUrl: true } },
      approver: { select: { id: true, name: true, role: true, avatarUrl: true } }
    };
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;
    if (isPaginated) {
      const [total, approvals2] = await Promise.all([
        prisma.approvalRequest.count({ where: whereClause }),
        prisma.approvalRequest.findMany({
          where: whereClause,
          select: selectProjection,
          orderBy: { requestedAt: "desc" },
          skip,
          take
        })
      ]);
      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader("X-Total-Count", String(total));
      return res.json({
        approvals: approvals2,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    const approvals = await prisma.approvalRequest.findMany({
      where: whereClause,
      select: selectProjection,
      orderBy: { requestedAt: "desc" }
    });
    res.setHeader("X-Total-Count", String(approvals.length));
    res.json(approvals);
  } catch (error) {
    console.error("Failed to get approvals:", error);
    res.status(500).json({ error: "Failed to retrieve approval requests" });
  }
});
router14.get("/project/:projectId", requireAuth, async (req, res) => {
  try {
    const { projectId } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      select: { id: true, ownerId: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!ctx.isExecutive) {
      const isOwner = project.ownerId === user.id ? project : null;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId, userId: user.id } }
      });
      if (!isOwner && !isMember) {
        return res.status(403).json({ error: "You do not have access to view approvals for this project." });
      }
    }
    const approvals = await prisma.approvalRequest.findMany({
      where: { projectId, project: { companyId: req.tenantId } },
      orderBy: { requestedAt: "desc" },
      include: {
        project: { select: { id: true, name: true, ownerId: true } },
        requester: { select: { id: true, name: true, role: true, avatarUrl: true } },
        approver: { select: { id: true, name: true, role: true, avatarUrl: true } }
      }
    });
    res.json(approvals);
  } catch (error) {
    console.error("Failed to get project approvals:", error);
    res.status(500).json({ error: "Failed to retrieve approvals" });
  }
});
router14.post("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const {
      projectId,
      type,
      // 'Budget' | 'Timeline' | 'Scope'
      summary,
      detail,
      impact,
      requestedAmount,
      movesBaselinedMilestone,
      payload
    } = req.body;
    if (!projectId || !type || !summary || !detail) {
      return res.status(400).json({ error: "projectId, type, summary, and detail are required" });
    }
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      include: { owner: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive) {
      const isOwner = project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId, userId: user.id } }
      });
      if (!isOwner && !isMember) {
        return res.status(403).json({ error: "You do not have access to submit approvals for this project." });
      }
    }
    if (type === "Budget") {
      const isOwner = project.ownerId === user.id;
      if (ctx.roleRank >= 3 && !isOwner && !ctx.isExecutive) {
        return res.status(403).json({ error: "Employees are not authorized to submit budget approval requests." });
      }
    }
    const ceo = await prisma.user.findFirst({
      where: {
        companyId: req.tenantId,
        deletedAt: null,
        roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false }
      }
    });
    const ceoId = ceo?.id || project.ownerId;
    const route = determineApprovalRoute({
      type,
      requestedAmount: Number(requestedAmount) || 0,
      projectContingency: project.contingency,
      movesBaselinedMilestone: !!movesBaselinedMilestone,
      requesterId: user.id,
      requesterRole: user.role,
      projectOwnerId: project.ownerId,
      ceoId,
      sponsorName: project.sponsor
    });
    const approval = await prisma.approvalRequest.create({
      data: {
        projectId,
        type,
        summary,
        detail,
        impact: impact || (route.escalationReason ? `[Route note: ${route.escalationReason}]` : "Standard approval workflow"),
        requestedBy: user.id,
        approverId: route.designatedApproverId,
        state: "Pending",
        payload: typeof payload === "string" ? payload : JSON.stringify(payload || {}),
        version: 1
      },
      include: {
        project: { select: { id: true, name: true, ownerId: true } },
        requester: { select: { id: true, name: true, role: true } },
        approver: { select: { id: true, name: true, role: true } }
      }
    });
    await createNotification({
      companyId: req.tenantId,
      userId: route.designatedApproverId,
      projectId,
      title: `Approval Required: ${summary}`,
      message: `${user.name} submitted a ${type} request for "${project.name}".`,
      type: "approval_awaiting",
      linkUrl: `/projects/${projectId}?tab=approvals`,
      isPush: true
    });
    res.status(201).json(approval);
  } catch (error) {
    console.error("Failed to create approval request:", error);
    res.status(500).json({ error: "Failed to create approval request" });
  }
});
router14.post("/:id/decide", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const { action, decisionNote } = req.body;
    const user = req.user;
    if (action !== "APPROVE" && action !== "SEND_BACK") {
      return res.status(400).json({ error: "action must be APPROVE or SEND_BACK" });
    }
    const approval = await prisma.approvalRequest.findFirst({
      where: { id, project: { companyId: req.tenantId } },
      include: {
        project: true,
        requester: true
      }
    });
    if (!approval) {
      return res.status(404).json({ error: "Approval request not found" });
    }
    if (approval.state !== "Pending") {
      return res.status(400).json({ error: `Request is already in '${approval.state}' state.` });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isExecutive = ctx.isExecutive;
    const isProjectOwner = approval.project.ownerId === user.id;
    const isDesignatedApprover = user.id === approval.approverId;
    const isAuthorizedManager = ctx.allSubordinateIds.includes(approval.requestedBy) && ctx.authorizedProjectIds.includes(approval.projectId);
    const canDecide = isExecutive || isProjectOwner || isDesignatedApprover || isAuthorizedManager;
    if (!canDecide) {
      return res.status(403).json({ error: "You are not authorized to decide this request." });
    }
    const now = /* @__PURE__ */ new Date();
    if (action === "SEND_BACK") {
      const updated2 = await prisma.approvalRequest.update({
        where: { id },
        data: {
          state: "Sent back",
          decidedAt: now,
          decisionNote: decisionNote || "Sent back for revisions."
        },
        include: {
          requester: { select: { id: true, name: true } },
          project: { select: { id: true, name: true } }
        }
      });
      await createNotification({
        userId: approval.requestedBy,
        projectId: approval.projectId,
        title: `Request Sent Back: ${approval.summary}`,
        message: `${user.name} sent back your ${approval.type} request: "${decisionNote || "Revisions required"}"`,
        type: "approval_decision",
        linkUrl: `/projects/${approval.projectId}?tab=approvals`,
        isPush: true
      });
      return res.json(updated2);
    }
    const updated = await prisma.approvalRequest.update({
      where: { id },
      data: {
        state: "Approved",
        decidedAt: now,
        decisionNote: decisionNote || "Approved"
      },
      include: {
        requester: { select: { id: true, name: true } },
        project: { select: { id: true, name: true } }
      }
    });
    let payloadData = {};
    try {
      payloadData = JSON.parse(approval.payload || "{}");
    } catch (e) {
      payloadData = {};
    }
    let changeLogDetails = `${approval.type} change approved by ${user.name}: ${approval.summary}`;
    if (approval.type === "Budget") {
      const budgetDelta = Number(payloadData.budgetIncrease) || 0;
      const contingencyDelta = Number(payloadData.contingencyIncrease) || 0;
      if (budgetDelta !== 0 || contingencyDelta !== 0) {
        await prisma.project.update({
          where: { id: approval.projectId },
          data: {
            plannedBudget: { increment: budgetDelta },
            contingency: { increment: contingencyDelta }
          }
        });
        changeLogDetails += ` (Planned Budget +${formatCurrency(budgetDelta)}, Contingency +${formatCurrency(contingencyDelta)})`;
      }
    } else if (approval.type === "Timeline") {
      if (payloadData.milestoneId && payloadData.newForecastDate) {
        const verifiedMilestone = await prisma.milestone.findFirst({
          where: {
            id: String(payloadData.milestoneId),
            projectId: approval.projectId,
            project: { companyId: req.tenantId }
          },
          select: { id: true }
        });
        if (!verifiedMilestone) {
          return res.status(404).json({ error: "Target milestone not found in this project." });
        }
        await prisma.milestone.update({
          where: { id: verifiedMilestone.id },
          data: { forecastDate: new Date(payloadData.newForecastDate) }
        });
        changeLogDetails += ` (Milestone updated to ${payloadData.newForecastDate})`;
      }
    }
    await prisma.changeLogEntry.create({
      data: {
        projectId: approval.projectId,
        what: `${approval.type} Change Approved`,
        fromValue: approval.state,
        toValue: "Approved",
        actorId: user.id,
        at: now,
        sourceType: approval.type.toUpperCase(),
        sourceId: approval.id,
        action: `APPROVED_${approval.type.toUpperCase()}`,
        details: changeLogDetails,
        changedBy: user.name
      }
    });
    await createNotification({
      userId: approval.requestedBy,
      projectId: approval.projectId,
      title: `Request Approved: ${approval.summary}`,
      message: `${user.name} approved your ${approval.type} request.`,
      type: "approval_decision",
      linkUrl: `/projects/${approval.projectId}?tab=approvals`,
      isPush: true
    });
    res.json(updated);
  } catch (error) {
    console.error("Failed to decide approval request:", error);
    res.status(500).json({ error: "Failed to process approval decision" });
  }
});
router14.post("/:id/resubmit", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const { summary, detail, impact, payload } = req.body;
    const prevRequest = await prisma.approvalRequest.findFirst({
      where: { id, project: { companyId: req.tenantId } },
      include: { project: true }
    });
    if (!prevRequest) {
      return res.status(404).json({ error: "Original approval request not found" });
    }
    if (prevRequest.requestedBy !== user.id && !user.isExecutive) {
      return res.status(403).json({ error: "Only the original requester can revise and resubmit this request." });
    }
    if (prevRequest.state !== "Sent back") {
      return res.status(400).json({ error: 'Only requests in "Sent back" state can be resubmitted.' });
    }
    const newVersion = prevRequest.version + 1;
    const newApproval = await prisma.approvalRequest.create({
      data: {
        projectId: prevRequest.projectId,
        type: prevRequest.type,
        summary: summary || prevRequest.summary,
        detail: detail || prevRequest.detail,
        impact: impact || prevRequest.impact,
        requestedBy: user.id,
        approverId: prevRequest.approverId,
        state: "Pending",
        payload: payload ? typeof payload === "string" ? payload : JSON.stringify(payload) : prevRequest.payload,
        version: newVersion,
        previousRequestId: prevRequest.id
      },
      include: {
        project: { select: { id: true, name: true } },
        requester: { select: { id: true, name: true, role: true } },
        approver: { select: { id: true, name: true, role: true } }
      }
    });
    await createNotification({
      companyId: req.tenantId,
      userId: prevRequest.approverId,
      projectId: prevRequest.projectId,
      title: `Revised Request (v${newVersion}): ${newApproval.summary}`,
      message: `${user.name} revised and resubmitted a ${prevRequest.type} request.`,
      type: "approval_awaiting",
      linkUrl: `/projects/${prevRequest.projectId}?tab=approvals`,
      isPush: true
    });
    res.status(201).json(newApproval);
  } catch (error) {
    console.error("Failed to resubmit approval:", error);
    res.status(500).json({ error: "Failed to resubmit request" });
  }
});
var approvals_default = router14;

// server/routes/baselines.ts
init_prisma();
import { Router as Router15 } from "express";
init_authorizationService();
var router15 = Router15();
router15.use(requireTenantContext);
function sanitizeBaselineForViewer(baseline, hideFinancials) {
  if (!hideFinancials) return baseline;
  try {
    const snap = JSON.parse(baseline.dataSnapshot);
    if (snap.project) {
      snap.project.plannedBudget = 0;
      snap.project.contingency = 0;
    }
    if (snap.phases) {
      snap.phases = snap.phases.map((ph) => ({
        ...ph,
        plannedBudget: 0
      }));
    }
    return { ...baseline, dataSnapshot: JSON.stringify(snap) };
  } catch {
    return baseline;
  }
}
router15.get("/:id/baselines", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      select: { id: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, projectId)) {
      return res.status(403).json({ error: "You do not have access to view baselines for this project." });
    }
    const baselines = await prisma.baseline.findMany({
      where: { projectId },
      orderBy: { version: "desc" }
    });
    const hideFinancials = !canAccessBudget(ctx, user);
    const sanitizedBaselines = baselines.map((b) => sanitizeBaselineForViewer(b, hideFinancials));
    res.json(sanitizedBaselines);
  } catch (error) {
    console.error("Failed to get baselines:", error);
    res.status(500).json({ error: "Failed to retrieve baselines" });
  }
});
router15.post("/:id/baselines", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const { name } = req.body;
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      include: {
        phases: {
          include: {
            tasks: true
          }
        },
        milestones: true
      }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: "Only the Project Owner or Executive can establish a baseline." });
    }
    const latestBaseline = await prisma.baseline.findFirst({
      where: { projectId },
      orderBy: { version: "desc" }
    });
    const nextVersion = (latestBaseline?.version || 0) + 1;
    const dataSnapshot = {
      version: nextVersion,
      capturedAt: (/* @__PURE__ */ new Date()).toISOString(),
      project: {
        id: project.id,
        name: project.name,
        startDate: project.startDate,
        endDate: project.endDate,
        plannedBudget: project.plannedBudget,
        contingency: project.contingency
      },
      phases: project.phases.map((ph) => ({
        id: ph.id,
        name: ph.name,
        plannedStart: ph.plannedStart,
        plannedEnd: ph.plannedEnd,
        plannedBudget: ph.plannedBudget,
        taskCount: ph.tasks.length,
        tasks: ph.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          plannedStart: t.plannedStart,
          plannedEnd: t.plannedEnd,
          plannedHours: t.plannedHours,
          assigneeId: t.assigneeId
        }))
      })),
      milestones: project.milestones.map((m) => ({
        id: m.id,
        title: m.title,
        baselineDate: m.baselineDate,
        forecastDate: m.forecastDate
      }))
    };
    const baselineName = name || `Baseline v${nextVersion}`;
    const baseline = await prisma.baseline.create({
      data: {
        projectId,
        name: baselineName,
        version: nextVersion,
        approvedBy: user.name,
        approvedAt: /* @__PURE__ */ new Date(),
        dataSnapshot: JSON.stringify(dataSnapshot)
      }
    });
    for (const phase of project.phases) {
      await prisma.task.updateMany({
        where: { phaseId: phase.id },
        data: { isBaselined: true }
      });
    }
    await prisma.milestone.updateMany({
      where: { projectId },
      data: { isBaselined: true }
    });
    await prisma.project.update({
      where: { id: projectId },
      data: { baselineId: baseline.id }
    });
    await prisma.changeLogEntry.create({
      data: {
        projectId,
        what: `Baseline Established (v${nextVersion})`,
        fromValue: latestBaseline ? `v${latestBaseline.version}` : "None",
        toValue: `v${nextVersion}`,
        actorId: user.id,
        sourceType: "BASELINE",
        sourceId: baseline.id,
        action: "BASELINE_CREATED",
        details: `Baseline "${baselineName}" established by ${user.name}. All existing tasks and milestones locked to baseline v${nextVersion}.`,
        changedBy: user.name
      }
    });
    const hideFinancials = !canAccessBudget(ctx, user);
    res.status(201).json(sanitizeBaselineForViewer(baseline, hideFinancials));
  } catch (error) {
    console.error("Failed to create baseline:", error);
    res.status(500).json({ error: "Failed to create baseline" });
  }
});
router15.get("/:id/baselines/compare", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const versionParam = req.query.version;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, projectId)) {
      return res.status(403).json({ error: "You do not have access to view baseline comparison for this project." });
    }
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      include: {
        phases: { include: { tasks: true } },
        milestones: true
      }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    let baseline = null;
    if (versionParam) {
      baseline = await prisma.baseline.findFirst({
        where: { projectId, version: Number(versionParam) }
      });
    } else if (project.baselineId) {
      baseline = await prisma.baseline.findUnique({
        where: { id: project.baselineId }
      });
    } else {
      baseline = await prisma.baseline.findFirst({
        where: { projectId },
        orderBy: { version: "desc" }
      });
    }
    if (!baseline) {
      return res.json({
        hasBaseline: false,
        message: "No baseline has been established for this project yet.",
        milestones: project.milestones.map((m) => ({
          id: m.id,
          title: m.title,
          baselineDate: m.baselineDate,
          forecastDate: m.forecastDate,
          slippage: calculateMilestoneSlippage(m.baselineDate, m.forecastDate)
        })),
        unbaselinedTasks: project.phases.flatMap((ph) => ph.tasks.filter((t) => !t.isBaselined))
      });
    }
    const snapshot = JSON.parse(baseline.dataSnapshot);
    const milestoneComparisons = project.milestones.map((currentM) => {
      const baselinedM = snapshot.milestones?.find((bm) => bm.id === currentM.id);
      const bDate = baselinedM?.baselineDate || currentM.baselineDate;
      const fDate = currentM.forecastDate;
      const slippage = calculateMilestoneSlippage(bDate, fDate);
      return {
        id: currentM.id,
        title: currentM.title,
        baselineDate: bDate,
        forecastDate: fDate,
        actualDate: currentM.actualDate,
        slippageDays: slippage.days,
        slippageWeeks: slippage.weeks,
        isSlipped: slippage.isSlipped
      };
    });
    const unbaselinedTasks = project.phases.flatMap(
      (ph) => ph.tasks.filter((t) => !t.isBaselined)
    );
    let snapshotPlannedHours = 0;
    snapshot.phases?.forEach((ph) => {
      ph.tasks?.forEach((t) => {
        snapshotPlannedHours += Number(t.plannedHours) || 0;
      });
    });
    const currentTotalPlannedHours = project.phases.reduce(
      (sum, ph) => sum + ph.tasks.reduce((tSum, t) => tSum + t.plannedHours, 0),
      0
    );
    const hideBudget = !canAccessBudget(ctx, user);
    const budgetComparison = hideBudget ? { baselinedBudget: 0, currentBudget: 0, deltaBudget: 0 } : {
      baselinedBudget: snapshot.project?.plannedBudget || 0,
      currentBudget: project.plannedBudget,
      deltaBudget: project.plannedBudget - (snapshot.project?.plannedBudget || 0)
    };
    res.json({
      hasBaseline: true,
      baseline: {
        id: baseline.id,
        name: baseline.name,
        version: baseline.version,
        approvedBy: baseline.approvedBy,
        approvedAt: baseline.approvedAt
      },
      milestones: milestoneComparisons,
      unbaselinedTasksCount: unbaselinedTasks.length,
      unbaselinedTasks,
      hoursComparison: {
        baselinedHours: snapshotPlannedHours,
        currentHours: currentTotalPlannedHours,
        deltaHours: currentTotalPlannedHours - snapshotPlannedHours
      },
      budgetComparison
    });
  } catch (error) {
    console.error("Failed to compare baseline:", error);
    res.status(500).json({ error: "Failed to generate baseline comparison" });
  }
});
var baselines_default = router15;

// server/routes/changelog.ts
init_prisma();
import { Router as Router16 } from "express";
init_authorizationService();
var router16 = Router16();
router16.use(requireTenantContext);
router16.get("/:id/changelog", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      select: { id: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, projectId)) {
      return res.status(403).json({ error: "You do not have access to view this project change log." });
    }
    const logs = await prisma.changeLogEntry.findMany({
      where: { projectId },
      orderBy: { at: "desc" }
    });
    const statusLogs = await prisma.statusOverrideLog.findMany({
      where: { projectId },
      orderBy: { createdAt: "desc" },
      include: { user: { select: { id: true, name: true } } }
    });
    const mappedStatusLogs = statusLogs.map((s) => ({
      id: s.id,
      projectId: s.projectId,
      what: "Status Override",
      fromValue: s.fromStatus,
      toValue: s.toStatus,
      actorId: s.user?.name || s.overriddenBy,
      at: s.createdAt,
      sourceType: "STATUS",
      sourceId: s.id,
      action: "STATUS_OVERRIDE",
      details: s.reason,
      changedBy: s.user?.name || s.overriddenBy
    }));
    const unifiedLogs = [...logs, ...mappedStatusLogs].sort(
      (a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()
    );
    res.json(unifiedLogs);
  } catch (error) {
    console.error("Failed to get changelog:", error);
    res.status(500).json({ error: "Failed to retrieve change logs" });
  }
});
var changelog_default = router16;

// server/routes/budget.ts
init_prisma();
import { Router as Router17 } from "express";
init_authorizationService();
var router17 = Router17();
router17.use(requireTenantContext);
router17.get("/:id/budget", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      include: {
        phases: {
          orderBy: { order: "asc" }
        },
        owner: { select: { id: true, name: true } }
      }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canAccessBudget(ctx, user) || !canViewProject(ctx, project.id)) {
      return res.status(403).json({ error: "Forbidden: Budget access restricted" });
    }
    const planPercent = calculatePlanPercentage(
      project.startDate,
      project.endDate,
      project.phases.map((ph) => ({
        plannedStart: ph.plannedStart,
        plannedEnd: ph.plannedEnd,
        order: ph.order
      }))
    );
    const health = calculateBudgetHealth({
      plannedBudget: project.plannedBudget,
      contingency: project.contingency,
      spendToDate: project.spendToDate,
      planPercent
    });
    const phasesBudget = project.phases.map((ph) => {
      const phBudget = ph.plannedBudget || 0;
      const phSpend = ph.spendToDate || 0;
      const phPercent = phBudget > 0 ? Math.round(phSpend / phBudget * 1e3) / 10 : 0;
      const isPhWarning = phBudget > 0 && phSpend / phBudget >= 0.9;
      return {
        id: ph.id,
        name: ph.name,
        plannedStart: ph.plannedStart,
        plannedEnd: ph.plannedEnd,
        plannedBudget: phBudget,
        spendToDate: phSpend,
        remaining: Math.max(0, phBudget - phSpend),
        spendPercent: phPercent,
        isWarning90Percent: isPhWarning
      };
    });
    res.json({
      projectId: project.id,
      projectName: project.name,
      plannedBudget: project.plannedBudget,
      contingency: project.contingency,
      totalBudget: health.totalBudget,
      spendToDate: project.spendToDate,
      remaining: health.remaining,
      planPercent,
      plannedSpendToDate: health.plannedSpendToDate,
      variance: health.variance,
      spendPercent: health.spendPercent,
      isOverBudget: health.isOverBudget,
      isWarning90Percent: health.isWarning90Percent,
      phases: phasesBudget
    });
  } catch (error) {
    console.error("Failed to get budget:", error);
    res.status(500).json({ error: "Failed to retrieve project budget" });
  }
});
router17.post("/:id/budget/spend", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const { amount, phaseId, description } = req.body;
    const ctx = await getUserHierarchyContext(user.id);
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId },
      include: { owner: true, phases: true }
    });
    if (!project) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!canAccessBudget(ctx, user) || !canViewProject(ctx, project.id)) {
      return res.status(403).json({ error: "Forbidden: Budget access restricted" });
    }
    const spendDelta = Number(amount);
    if (!spendDelta || spendDelta <= 0) {
      return res.status(400).json({ error: "Spend amount must be a positive number" });
    }
    if (phaseId) {
      const phase = await prisma.phase.findFirst({
        where: { id: String(phaseId), projectId },
        select: { id: true }
      });
      if (!phase) {
        return res.status(404).json({ error: "Phase not found in this project" });
      }
    }
    const newProjectSpend = project.spendToDate + spendDelta;
    await prisma.project.update({
      where: { id: projectId },
      data: { spendToDate: newProjectSpend }
    });
    if (phaseId) {
      await prisma.phase.update({
        where: { id: String(phaseId) },
        data: { spendToDate: { increment: spendDelta } }
      });
    }
    if (project.plannedBudget > 0 && newProjectSpend / project.plannedBudget >= 0.9) {
      const ceo = await prisma.user.findFirst({
        where: {
          companyId: req.tenantId,
          deletedAt: null,
          roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false }
        }
      });
      const alertMsg = `Project "${project.name}" spend (${formatCurrency(newProjectSpend)}) has reached ${Math.round(newProjectSpend / project.plannedBudget * 100)}% of planned budget (${formatCurrency(project.plannedBudget)}).`;
      await createNotification({
        companyId: req.tenantId,
        userId: project.ownerId,
        projectId,
        title: "Budget Threshold Warning (90%)",
        message: alertMsg,
        type: "budget_warning",
        linkUrl: `/projects/${projectId}?tab=budget`,
        isPush: true
      });
      if (ceo && ceo.id !== project.ownerId) {
        await createNotification({
          userId: ceo.id,
          projectId,
          title: `Budget Alert: ${project.name}`,
          message: alertMsg,
          type: "budget_warning",
          linkUrl: `/projects/${projectId}?tab=budget`,
          isPush: true
        });
      }
    }
    await prisma.changeLogEntry.create({
      data: {
        projectId,
        what: "Budget Spend Recorded",
        fromValue: formatCurrency(project.spendToDate),
        toValue: formatCurrency(newProjectSpend),
        actorId: user.id,
        sourceType: "BUDGET",
        action: "SPEND_RECORDED",
        details: `Spend of ${formatCurrency(spendDelta)} recorded by ${user.name}${description ? ` (${description})` : ""}`,
        changedBy: user.name
      }
    });
    res.json({ success: true, spendToDate: newProjectSpend });
  } catch (error) {
    console.error("Failed to record spend:", error);
    res.status(500).json({ error: "Failed to record spend" });
  }
});
var budget_default = router17;

// server/routes/portfolio.ts
init_prisma();
import { Router as Router18 } from "express";
init_authorizationService();
var router18 = Router18();
router18.use(requireTenantContext);
router18.get("/summary", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive && ctx.roleRank > 2) {
      return res.status(403).json({
        error: "Forbidden: Portfolio dashboard is restricted to executive leadership and management."
      });
    }
    const where = { companyId: req.tenantId };
    if (!ctx.isExecutive) {
      where.id = { in: ctx.authorizedProjectIds };
    }
    const projects = await prisma.project.findMany({
      where,
      select: {
        id: true,
        startDate: true,
        endDate: true,
        statusOverride: true,
        plannedBudget: true,
        contingency: true,
        spendToDate: true,
        phases: {
          select: {
            plannedStart: true,
            plannedEnd: true,
            order: true,
            tasks: {
              where: buildTaskVisibilityWhere(req.tenantId, user.id),
              select: {
                state: true,
                plannedHours: true
              }
            }
          }
        },
        issues: {
          where: { state: { in: ["Open", "In progress"] } },
          select: { severity: true }
        },
        risks: {
          where: { closedAt: null },
          select: { severity: true }
        }
      }
    });
    let totalBudget = 0;
    let totalContingency = 0;
    let totalSpend = 0;
    let onTrackCount = 0;
    let atRiskCount = 0;
    let offTrackCount = 0;
    let totalCriticalIssues = 0;
    let totalHighRisks = 0;
    projects.forEach((p) => {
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
          order: ph.order
        }))
      );
      const hasCritical = p.issues.some((i) => i.severity === "Critical");
      const hasHighRisk = p.risks.some((r) => r.severity === "High");
      const status = calculateProjectStatus({
        progress,
        plan,
        hasCriticalIssueOpen: hasCritical,
        hasHighRiskOpen: hasHighRisk,
        statusOverride: p.statusOverride
      });
      if (status === "ON_TRACK") onTrackCount++;
      else if (status === "AT_RISK") atRiskCount++;
      else if (status === "OFF_TRACK") offTrackCount++;
      totalCriticalIssues += p.issues.filter((i) => i.severity === "Critical").length;
      totalHighRisks += p.risks.filter((r) => r.severity === "High").length;
      totalBudget += p.plannedBudget;
      totalContingency += p.contingency;
      totalSpend += p.spendToDate;
    });
    const totalPortfolioFunds = totalBudget + totalContingency;
    const portfolioRemaining = Math.max(0, totalPortfolioFunds - totalSpend);
    const overallSpendPercent = totalBudget > 0 ? Math.round(totalSpend / totalBudget * 1e3) / 10 : 0;
    res.json({
      kpis: {
        totalProjects: projects.length,
        onTrackCount,
        atRiskCount,
        offTrackCount,
        totalBudget,
        totalContingency,
        totalPortfolioFunds,
        totalSpend,
        portfolioRemaining,
        overallSpendPercent,
        totalCriticalIssues,
        totalHighRisks
      }
    });
  } catch (error) {
    console.error("Failed to get portfolio summary:", error);
    res.status(500).json({ error: "Failed to retrieve portfolio summary" });
  }
});
router18.get(["/", "/ceo"], requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { page, limit, filter } = req.query;
    if (!ctx.isExecutive && ctx.roleRank > 2) {
      return res.status(403).json({
        error: "Forbidden: Portfolio dashboard is restricted to executive leadership and management."
      });
    }
    const where = { companyId: req.tenantId };
    if (!ctx.isExecutive) {
      where.id = { in: ctx.authorizedProjectIds };
    }
    const projects = await prisma.project.findMany({
      where,
      include: {
        owner: { select: { id: true, name: true, avatarUrl: true } },
        phases: {
          select: {
            plannedStart: true,
            plannedEnd: true,
            order: true,
            tasks: {
              where: buildTaskVisibilityWhere(req.tenantId, user.id),
              select: {
                state: true,
                plannedHours: true
              }
            }
          }
        },
        issues: {
          where: { state: { in: ["Open", "In progress"] } },
          select: { severity: true }
        },
        risks: {
          where: { closedAt: null },
          select: { severity: true }
        }
      },
      orderBy: { name: "asc" }
    });
    let totalBudget = 0;
    let totalContingency = 0;
    let totalSpend = 0;
    let onTrackCount = 0;
    let atRiskCount = 0;
    let offTrackCount = 0;
    let totalCriticalIssues = 0;
    let totalHighRisks = 0;
    let projectSummaries = projects.map((p) => {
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
          order: ph.order
        }))
      );
      const hasCritical = p.issues.some((i) => i.severity === "Critical");
      const hasHighRisk = p.risks.some((r) => r.severity === "High");
      const status = calculateProjectStatus({
        progress,
        plan,
        hasCriticalIssueOpen: hasCritical,
        hasHighRiskOpen: hasHighRisk,
        statusOverride: p.statusOverride
      });
      if (status === "ON_TRACK") onTrackCount++;
      else if (status === "AT_RISK") atRiskCount++;
      else if (status === "OFF_TRACK") offTrackCount++;
      const criticalCount = p.issues.filter((i) => i.severity === "Critical").length;
      const highRiskCount = p.risks.filter((r) => r.severity === "High").length;
      totalCriticalIssues += criticalCount;
      totalHighRisks += highRiskCount;
      totalBudget += p.plannedBudget;
      totalContingency += p.contingency;
      totalSpend += p.spendToDate;
      const budgetHealth = calculateBudgetHealth({
        plannedBudget: p.plannedBudget,
        contingency: p.contingency,
        spendToDate: p.spendToDate,
        planPercent: plan
      });
      return {
        id: p.id,
        name: p.name,
        goal: p.goal,
        sponsor: p.sponsor,
        owner: p.owner,
        startDate: p.startDate,
        endDate: p.endDate,
        status,
        isOverridden: !!p.statusOverride,
        progress,
        plan,
        plannedBudget: p.plannedBudget,
        contingency: p.contingency,
        spendToDate: p.spendToDate,
        remainingBudget: budgetHealth.remaining,
        variance: budgetHealth.variance,
        isWarning90Percent: budgetHealth.isWarning90Percent,
        isOverBudget: budgetHealth.isOverBudget,
        criticalIssuesCount: criticalCount,
        highRisksCount: highRiskCount,
        openIssuesCount: p.issues.length,
        openRisksCount: p.risks.length
      };
    });
    if (filter && typeof filter === "string" && filter !== "ALL") {
      projectSummaries = projectSummaries.filter((p) => {
        if (filter === "ON_TRACK") return p.status === "ON_TRACK";
        if (filter === "AT_RISK") return p.status === "AT_RISK";
        if (filter === "OFF_TRACK") return p.status === "OFF_TRACK";
        if (filter === "FINANCIAL_CONCERN") return p.isWarning90Percent || p.isOverBudget;
        if (filter === "CRITICAL") return p.criticalIssuesCount > 0;
        return true;
      });
    }
    const totalPortfolioFunds = totalBudget + totalContingency;
    const portfolioRemaining = Math.max(0, totalPortfolioFunds - totalSpend);
    const overallSpendPercent = totalBudget > 0 ? Math.round(totalSpend / totalBudget * 1e3) / 10 : 0;
    const total = projectSummaries.length;
    res.setHeader("X-Total-Count", String(total));
    const isPaginated = page !== void 0 || limit !== void 0;
    if (isPaginated) {
      const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
      const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 20)) : 20;
      const skip = (pageNum - 1) * take;
      const paginatedProjects = projectSummaries.slice(skip, skip + take);
      const totalPages = Math.ceil(total / take) || 1;
      return res.json({
        kpis: {
          totalProjects: projects.length,
          onTrackCount,
          atRiskCount,
          offTrackCount,
          totalBudget,
          totalContingency,
          totalPortfolioFunds,
          totalSpend,
          portfolioRemaining,
          overallSpendPercent,
          totalCriticalIssues,
          totalHighRisks
        },
        projects: paginatedProjects,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    res.json({
      kpis: {
        totalProjects: projects.length,
        onTrackCount,
        atRiskCount,
        offTrackCount,
        totalBudget,
        totalContingency,
        totalPortfolioFunds,
        totalSpend,
        portfolioRemaining,
        overallSpendPercent,
        totalCriticalIssues,
        totalHighRisks
      },
      projects: projectSummaries
    });
  } catch (error) {
    console.error("Failed to get portfolio:", error);
    res.status(500).json({ error: "Failed to retrieve CEO portfolio" });
  }
});
var portfolio_default = router18;

// server/routes/documents.ts
init_prisma();
import { Router as Router19 } from "express";
import multer3 from "multer";
init_authorizationService();
var router19 = Router19();
router19.use(requireTenantContext);
var SERVERLESS_MAX_UPLOAD_BYTES2 = Number(process.env.MAX_UPLOAD_BYTES) || Math.floor(4.5 * 1024 * 1024);
function safeErrorMessage(error, fallback) {
  return process.env.NODE_ENV === "production" ? fallback : error?.message || fallback;
}
var upload2 = multer3({
  storage: multer3.memoryStorage(),
  limits: {
    fileSize: SERVERLESS_MAX_UPLOAD_BYTES2
  }
});
async function canAccessDocuments(userId, companyId, projectId) {
  const project = await prisma.project.findFirst({
    where: { id: projectId, companyId },
    select: { ownerId: true }
  });
  if (!project) return { exists: false, allowed: false };
  const ctx = await getUserHierarchyContext(userId);
  if (ctx.isExecutive) return { exists: true, allowed: true };
  if (canViewProject(ctx, projectId)) return { exists: true, allowed: true };
  if (project.ownerId === userId) return { exists: true, allowed: true };
  const membership = await prisma.projectMembership.findUnique({
    where: { projectId_userId: { projectId, userId } }
  });
  if (membership) return { exists: true, allowed: true };
  const hasTask = await prisma.task.findFirst({
    where: { companyId, assigneeId: userId, phase: { projectId } }
  });
  return { exists: true, allowed: !!hasTask };
}
router19.get("/projects/:id/documents", requireAuth, async (req, res) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user;
    const companyId = req.tenantId;
    const { search, page, limit } = req.query;
    const access = await canAccessDocuments(user.id, companyId, projectId);
    if (!access.exists) {
      return res.status(404).json({ error: "Project not found" });
    }
    if (!access.allowed) {
      return res.status(403).json({ error: "You are not a member of this project and cannot access its documents." });
    }
    const where = { companyId, projectId };
    if (search && typeof search === "string" && search.trim()) {
      const term = search.trim();
      where.OR = [
        { title: { contains: term, mode: "insensitive" } },
        { description: { contains: term, mode: "insensitive" } }
      ];
    }
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.min(Math.max(1, parseInt(String(limit), 10) || 50), 200) : 50;
    const skip = (pageNum - 1) * take;
    const selectProjection = {
      id: true,
      projectId: true,
      title: true,
      description: true,
      fileType: true,
      currentVersion: true,
      uploadedBy: true,
      createdAt: true,
      updatedAt: true,
      uploader: { select: { id: true, name: true, role: true } },
      versions: {
        orderBy: { version: "desc" },
        select: {
          id: true,
          version: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          uploadedBy: true,
          comment: true,
          uploadedAt: true,
          uploader: { select: { id: true, name: true } }
        }
      }
    };
    if (isPaginated) {
      const [total, documents2] = await Promise.all([
        prisma.document.count({ where }),
        prisma.document.findMany({
          where,
          orderBy: { updatedAt: "desc" },
          select: selectProjection,
          skip,
          take
        })
      ]);
      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader("X-Total-Count", String(total));
      return res.json({
        documents: documents2,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    const documents = await prisma.document.findMany({
      where,
      orderBy: { updatedAt: "desc" },
      select: selectProjection,
      take: 500
    });
    res.setHeader("X-Total-Count", String(documents.length));
    res.json(documents);
  } catch (error) {
    console.error("Failed to get documents:", error);
    res.status(500).json({ error: "Failed to retrieve documents" });
  }
});
router19.post(
  "/projects/:id/documents",
  requireAuth,
  fileUploadLimiter,
  upload2.single("file"),
  async (req, res) => {
    try {
      const { id: projectId } = req.params;
      const user = req.user;
      const file = req.file;
      const { title, description, comment } = req.body;
      const companyId = req.tenantId;
      const access = await canAccessDocuments(user.id, companyId, projectId);
      if (!access.exists) {
        return res.status(404).json({ error: "Project not found" });
      }
      if (!access.allowed) {
        return res.status(403).json({ error: "You are not a member of this project and cannot upload documents." });
      }
      if (!file) {
        return res.status(400).json({ error: "A file must be provided for upload." });
      }
      if (file.size > MAX_FILE_SIZE_BYTES) {
        return res.status(400).json({ error: "File exceeds the maximum allowed size of 10 MB." });
      }
      const validation = validateFileType(file.originalname, file.buffer);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }
      const docTitle = title?.trim() || file.originalname;
      const s3Key = `tenants/${companyId}/documents/${projectId}/${Date.now()}_v1_${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const s3Result = await uploadToS3({
        key: s3Key,
        body: file.buffer,
        contentType: validation.canonicalMimeType
      });
      const document = await prisma.document.create({
        data: {
          companyId,
          projectId,
          title: docTitle,
          description: description?.trim() || null,
          fileType: validation.extension,
          currentVersion: 1,
          uploadedBy: user.id,
          versions: {
            create: {
              version: 1,
              fileName: file.originalname,
              fileSize: file.size,
              mimeType: validation.canonicalMimeType,
              s3Key: s3Result.s3Key,
              s3Bucket: s3Result.s3Bucket,
              uploadedBy: user.id,
              comment: comment?.trim() || "Initial version"
            }
          }
        },
        include: {
          uploader: { select: { id: true, name: true, role: true } },
          versions: {
            include: {
              uploader: { select: { id: true, name: true } }
            }
          }
        }
      });
      res.status(201).json(document);
    } catch (error) {
      console.error("Failed to upload document:", error);
      res.status(500).json({ error: safeErrorMessage(error, "Failed to upload document") });
    }
  }
);
router19.post(
  "/documents/:id/versions",
  requireAuth,
  fileUploadLimiter,
  upload2.single("file"),
  async (req, res) => {
    try {
      const { id: documentId } = req.params;
      const user = req.user;
      const file = req.file;
      const { comment } = req.body;
      const companyId = req.tenantId;
      const doc = await prisma.document.findFirst({
        where: { id: documentId, companyId },
        include: { versions: { orderBy: { version: "desc" }, take: 1 } }
      });
      if (!doc) {
        return res.status(404).json({ error: "Document not found" });
      }
      const access = await canAccessDocuments(user.id, companyId, doc.projectId);
      if (!access.allowed) {
        return res.status(403).json({ error: "You are not a member of this project and cannot add new versions." });
      }
      if (!file) {
        return res.status(400).json({ error: "A file must be provided for the new version." });
      }
      if (file.size > MAX_FILE_SIZE_BYTES) {
        return res.status(400).json({ error: "File exceeds the maximum allowed size of 10 MB." });
      }
      const validation = validateFileType(file.originalname, file.buffer);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }
      const nextVersion = doc.currentVersion + 1;
      const s3Key = `tenants/${companyId}/documents/${doc.projectId}/${Date.now()}_v${nextVersion}_${file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const s3Result = await uploadToS3({
        key: s3Key,
        body: file.buffer,
        contentType: validation.canonicalMimeType
      });
      const newVersionRecord = await prisma.documentVersion.create({
        data: {
          documentId,
          version: nextVersion,
          fileName: file.originalname,
          fileSize: file.size,
          mimeType: validation.canonicalMimeType,
          s3Key: s3Result.s3Key,
          s3Bucket: s3Result.s3Bucket,
          uploadedBy: user.id,
          comment: comment?.trim() || `Revision v${nextVersion}`
        }
      });
      await prisma.document.update({
        where: { id: documentId },
        data: {
          currentVersion: nextVersion,
          fileType: validation.extension
        }
      });
      res.status(201).json(newVersionRecord);
    } catch (error) {
      console.error("Failed to upload new document version:", error);
      res.status(500).json({ error: safeErrorMessage(error, "Failed to upload version") });
    }
  }
);
router19.get("/documents/:id/download", requireAuth, async (req, res) => {
  try {
    const { id: documentId } = req.params;
    const versionParam = req.query.version;
    const user = req.user;
    const companyId = req.tenantId;
    const doc = await prisma.document.findFirst({
      where: { id: documentId, companyId },
      include: {
        versions: true
      }
    });
    if (!doc) {
      return res.status(404).json({ error: "Document not found" });
    }
    const access = await canAccessDocuments(user.id, companyId, doc.projectId);
    if (!access.allowed) {
      return res.status(403).json({ error: "Unauthorized to download this document." });
    }
    const versionNum = versionParam ? Number(versionParam) : doc.currentVersion;
    const versionRecord = doc.versions.find((v) => v.version === versionNum);
    if (!versionRecord) {
      return res.status(404).json({ error: `Version ${versionNum} not found for this document.` });
    }
    const s3Data = await getFromS3(versionRecord.s3Key);
    const SAFE_INLINE_MIMES = /* @__PURE__ */ new Set(["application/pdf", "image/png", "image/jpeg"]);
    const SAFE_CANONICAL_MIMES = /* @__PURE__ */ new Set([
      "application/pdf",
      "image/png",
      "image/jpeg",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/acad"
    ]);
    const storedMime = (versionRecord.mimeType || "").toLowerCase().trim();
    const safeContentType = SAFE_CANONICAL_MIMES.has(storedMime) ? storedMime : "application/octet-stream";
    const allowInline = req.query.inline === "true" && SAFE_INLINE_MIMES.has(safeContentType);
    const disposition = allowInline ? "inline" : "attachment";
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", safeContentType);
    res.setHeader(
      "Content-Disposition",
      `${disposition}; filename="${encodeURIComponent(versionRecord.fileName)}"`
    );
    res.send(s3Data.buffer);
  } catch (error) {
    console.error("Failed to download document:", error);
    res.status(500).json({ error: "Failed to retrieve document binary from storage" });
  }
});
router19.delete("/documents/:id", requireAuth, async (req, res) => {
  try {
    const { id: documentId } = req.params;
    const user = req.user;
    const doc = await prisma.document.findFirst({
      where: { id: documentId, companyId: req.tenantId },
      include: {
        versions: true,
        project: { select: { id: true, ownerId: true } }
      }
    });
    if (!doc) {
      return res.status(404).json({ error: "Document not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = doc.project?.ownerId === user.id;
    const isUploader = doc.uploadedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isUploader;
    if (!canDelete) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to delete this document." });
    }
    for (const version of doc.versions) {
      if (version.s3Key) {
        try {
          await deleteFromS3(version.s3Key);
        } catch (delErr) {
          console.warn(`[documents] Failed to delete Cloudinary file for version ${version.version}:`, delErr);
        }
      }
    }
    await prisma.document.delete({
      where: { id: documentId }
    });
    res.json({
      success: true,
      message: `Document "${doc.title}" and its ${doc.versions.length} version(s) deleted permanently from cloud storage.`
    });
  } catch (error) {
    console.error("Failed to delete document:", error);
    res.status(500).json({ error: safeErrorMessage(error, "Failed to delete document") });
  }
});
router19.delete("/documents/:id/versions/:version", requireAuth, async (req, res) => {
  try {
    const { id: documentId, version: versionStr } = req.params;
    const versionNum = parseInt(versionStr, 10);
    const user = req.user;
    if (isNaN(versionNum)) {
      return res.status(400).json({ error: "Invalid version number" });
    }
    const doc = await prisma.document.findFirst({
      where: { id: documentId, companyId: req.tenantId },
      include: {
        versions: { orderBy: { version: "desc" } },
        project: { select: { id: true, ownerId: true } }
      }
    });
    if (!doc) {
      return res.status(404).json({ error: "Document not found" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = doc.project?.ownerId === user.id;
    const isUploader = doc.uploadedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isUploader;
    if (!canDelete) {
      return res.status(403).json({ error: "Forbidden: You do not have permission to delete this version." });
    }
    const targetVersion = doc.versions.find((v) => v.version === versionNum);
    if (!targetVersion) {
      return res.status(404).json({ error: `Version ${versionNum} not found` });
    }
    if (doc.versions.length <= 1) {
      if (targetVersion.s3Key) {
        await deleteFromS3(targetVersion.s3Key);
      }
      await prisma.document.delete({ where: { id: documentId } });
      return res.json({
        success: true,
        message: "Document and its only version deleted permanently from cloud storage.",
        documentDeleted: true
      });
    }
    if (targetVersion.s3Key) {
      await deleteFromS3(targetVersion.s3Key);
    }
    await prisma.documentVersion.delete({
      where: { id: targetVersion.id }
    });
    if (doc.currentVersion === versionNum) {
      const remainingVersions = doc.versions.filter((v) => v.version !== versionNum);
      const highestRemaining = remainingVersions[0];
      await prisma.document.update({
        where: { id: documentId },
        data: {
          currentVersion: highestRemaining.version,
          fileType: highestRemaining.fileName.split(".").pop()?.toUpperCase() || doc.fileType
        }
      });
    }
    res.json({
      success: true,
      message: `Version ${versionNum} deleted permanently from cloud storage.`,
      documentDeleted: false
    });
  } catch (error) {
    console.error("Failed to delete document version:", error);
    res.status(500).json({ error: safeErrorMessage(error, "Failed to delete document version") });
  }
});
var documents_default = router19;

// server/routes/calendar.ts
init_prisma();
import { Router as Router20 } from "express";
import { z as z4 } from "zod";
init_authorizationService();
var router20 = Router20();
router20.use(requireTenantContext);
var CompanyCalendarEventCreateSchema = z4.object({
  title: z4.string().trim().min(1, "Title is required").max(120, "Title cannot exceed 120 characters"),
  description: z4.string().trim().nullable().optional(),
  startDate: z4.string().min(1, "Start date is required"),
  endDate: z4.string().nullable().optional(),
  eventType: z4.enum(["HOLIDAY", "COMPANY_EVENT", "NON_WORKING"]).optional().default("HOLIDAY")
}).refine(
  (data) => {
    if (data.endDate) {
      const start = new Date(data.startDate).getTime();
      const end = new Date(data.endDate).getTime();
      return !isNaN(start) && !isNaN(end) && end >= start;
    }
    return true;
  },
  { message: "End date cannot precede start date", path: ["endDate"] }
);
var CompanyCalendarEventUpdateSchema = z4.object({
  title: z4.string().trim().min(1, "Title is required").max(120, "Title cannot exceed 120 characters").optional(),
  description: z4.string().trim().nullable().optional(),
  startDate: z4.string().min(1).optional(),
  endDate: z4.string().nullable().optional(),
  eventType: z4.enum(["HOLIDAY", "COMPANY_EVENT", "NON_WORKING"]).optional()
});
var COMPANY_EVENT_COLORS = {
  HOLIDAY: "#DC2626",
  COMPANY_EVENT: "#2563EB",
  NON_WORKING: "#D97706"
};
async function getCalendarEvents(user, companyId, startDate, endDate) {
  const events = [];
  const companyFilter = { companyId };
  const [tasks, reminders, companyEvents] = await Promise.all([
    // 1. Personal Tasks (strictly assigned to authenticated user)
    prisma.task.findMany({
      where: {
        AND: [buildTaskVisibilityWhere(companyId, user.id)],
        assigneeId: user.id,
        OR: [
          { plannedStart: { lte: endDate }, plannedEnd: { gte: startDate } }
        ]
      },
      include: {
        phase: {
          include: {
            project: {
              select: { id: true, name: true }
            }
          }
        },
        assignee: {
          select: { id: true, name: true, avatarUrl: true }
        }
      }
    }),
    // 2. Personal Reminders (strictly owned by authenticated user)
    prisma.reminder.findMany({
      where: {
        ...companyFilter,
        userId: user.id,
        isCompleted: false,
        OR: [
          { remindAt: { gte: startDate, lte: endDate } },
          { remindAt: null, reminderDate: { gte: startDate, lte: endDate } }
        ]
      }
    }),
    // 3. Organization Holidays / Company Events (visible to all authenticated users in company)
    prisma.companyCalendarEvent.findMany({
      where: {
        ...companyFilter,
        startDate: { lte: endDate },
        OR: [
          { endDate: { gte: startDate } },
          { endDate: null, startDate: { gte: startDate } }
        ]
      },
      orderBy: { startDate: "asc" }
    })
  ]);
  for (const task of tasks) {
    events.push({
      id: `task-${task.id}`,
      title: task.title,
      start: task.plannedStart,
      end: task.plannedEnd,
      allDay: true,
      color: "#3B82F6",
      // Blue for tasks
      extendedProps: {
        type: "task",
        projectId: task.phase?.project?.id ?? null,
        projectName: task.phase?.project?.name ?? (task.category ? `General (${task.category})` : "General Tasks"),
        category: task.category ?? null,
        taskId: task.id,
        assigneeId: task.assigneeId,
        assigneeName: task.assignee?.name,
        state: task.state,
        priority: task.priority,
        createdAt: task.createdAt.toISOString(),
        plannedStart: task.plannedStart.toISOString(),
        plannedEnd: task.plannedEnd.toISOString(),
        frequency: task.frequency,
        dailyHours: task.dailyHours
      }
    });
  }
  for (const reminder of reminders) {
    const effectiveTime = reminder.remindAt ?? reminder.reminderDate;
    events.push({
      id: `reminder-${reminder.id}`,
      title: `Reminder: ${reminder.title}`,
      start: effectiveTime,
      allDay: false,
      color: "#8B5CF6",
      // Purple for reminders
      extendedProps: {
        type: "reminder",
        reminderId: reminder.id,
        description: reminder.description,
        isCompleted: reminder.isCompleted,
        remindAt: effectiveTime.toISOString()
      }
    });
  }
  for (const evt of companyEvents) {
    events.push({
      id: `holiday-${evt.id}`,
      title: evt.title,
      start: evt.startDate,
      end: evt.endDate ?? evt.startDate,
      allDay: true,
      color: COMPANY_EVENT_COLORS[evt.eventType] || "#DC2626",
      extendedProps: {
        type: "holiday",
        rawId: evt.id,
        eventType: evt.eventType,
        description: evt.description
      }
    });
  }
  return events;
}
router20.get("/", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { start, end } = req.query;
    const startDate = start ? new Date(start) : /* @__PURE__ */ new Date();
    const endDate = end ? new Date(end) : /* @__PURE__ */ new Date();
    if (!start && !end) {
      startDate.setDate(1);
      startDate.setHours(0, 0, 0, 0);
      endDate.setMonth(endDate.getMonth() + 1);
      endDate.setDate(0);
      endDate.setHours(23, 59, 59, 999);
    }
    const events = await getCalendarEvents(user, req.tenantId, startDate, endDate);
    res.json(events);
  } catch (error) {
    console.error("Calendar API error:", error);
    res.status(500).json({ error: "Failed to fetch calendar events" });
  }
});
router20.get("/today", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const visibleProjectIds = ctx.authorizedProjectIds;
    const dateQuery = typeof req.query.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : null;
    let dayStartUtc;
    let dayEndUtc;
    let dayStartLocal;
    let dayEndLocal;
    if (dateQuery) {
      const [y, m, d] = dateQuery.split("-").map(Number);
      dayStartUtc = new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
      dayEndUtc = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999));
      dayStartLocal = new Date(y, m - 1, d, 0, 0, 0, 0);
      dayEndLocal = new Date(y, m - 1, d, 23, 59, 59, 999);
    } else {
      const now = /* @__PURE__ */ new Date();
      dayStartUtc = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0));
      dayEndUtc = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999));
      dayStartLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      dayEndLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    }
    const earliestStart = new Date(Math.min(dayStartUtc.getTime(), dayStartLocal.getTime()));
    const latestEnd = new Date(Math.max(dayEndUtc.getTime(), dayEndLocal.getTime()));
    const tasks = await prisma.task.findMany({
      where: {
        AND: [buildTaskVisibilityWhere(req.tenantId, user.id)],
        assigneeId: user.id,
        phase: {
          projectId: { in: visibleProjectIds }
        },
        state: { not: "Completed" },
        OR: [
          // Starts today
          { plannedStart: { gte: earliestStart, lte: latestEnd } },
          // Due / ends today
          { plannedEnd: { gte: earliestStart, lte: latestEnd } }
        ]
      },
      include: {
        phase: {
          include: {
            project: {
              select: { id: true, name: true }
            }
          }
        },
        assignee: {
          select: { id: true, name: true, avatarUrl: true }
        }
      },
      orderBy: [
        { priority: "desc" },
        { plannedStart: "asc" }
      ],
      take: 10
    });
    const todayTasks = tasks.map((task) => ({
      id: `task-${task.id}`,
      title: task.title,
      start: task.plannedStart,
      end: task.plannedEnd,
      allDay: true,
      color: "#3B82F6",
      extendedProps: {
        type: "task",
        projectId: task.phase?.project?.id ?? null,
        projectName: task.phase?.project?.name ?? (task.category ? `General (${task.category})` : "General Tasks"),
        category: task.category ?? null,
        taskId: task.id,
        assigneeId: task.assigneeId,
        assigneeName: task.assignee?.name,
        state: task.state,
        priority: task.priority,
        createdAt: task.createdAt.toISOString()
      }
    }));
    res.json(todayTasks);
  } catch (error) {
    console.error("Today's tasks API error:", error);
    res.status(500).json({ error: "Failed to fetch today's tasks" });
  }
});
router20.get("/reminders/due", requireAuth, async (req, res) => {
  try {
    const now = /* @__PURE__ */ new Date();
    const thirtyMinsAgo = new Date(now.getTime() - 30 * 60 * 1e3);
    const dueReminders = await prisma.reminder.findMany({
      where: {
        companyId: req.tenantId,
        userId: req.user.id,
        dismissedAt: null,
        remindAt: {
          gte: thirtyMinsAgo,
          lte: now
        }
      },
      orderBy: { remindAt: "asc" }
    });
    res.json(dueReminders);
  } catch (error) {
    console.error("Fetch due reminders error:", error);
    res.status(500).json({ error: "Failed to fetch due reminders" });
  }
});
router20.post("/reminders", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { title, description, reminderDate, remindAt } = req.body;
    const rawDate = remindAt ?? reminderDate;
    if (!title || !rawDate) {
      return res.status(400).json({ error: "Title and reminder date/time are required" });
    }
    const parsedDate = new Date(rawDate);
    if (isNaN(parsedDate.getTime())) {
      return res.status(400).json({ error: "Invalid reminder date/time" });
    }
    if (parsedDate.getTime() <= Date.now() - 6e4) {
      return res.status(400).json({ error: "Reminder time must be in the future" });
    }
    const reminder = await prisma.reminder.create({
      data: {
        companyId: req.tenantId,
        userId: user.id,
        title,
        description,
        reminderDate: parsedDate,
        remindAt: parsedDate
      }
    });
    res.json(reminder);
  } catch (error) {
    console.error("Create reminder error:", error);
    res.status(500).json({ error: "Failed to create reminder" });
  }
});
router20.put("/reminders/:id", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { id } = req.params;
    const { title, description, reminderDate, remindAt, isCompleted } = req.body;
    const existingReminder = await prisma.reminder.findFirst({
      where: { id, companyId: req.tenantId, userId: user.id }
    });
    if (!existingReminder) {
      return res.status(404).json({ error: "Reminder not found" });
    }
    const rawDate = remindAt ?? reminderDate;
    let nextDate;
    let resetDelivery = false;
    if (rawDate !== void 0) {
      const parsed = new Date(rawDate);
      if (isNaN(parsed.getTime())) {
        return res.status(400).json({ error: "Invalid reminder date/time" });
      }
      nextDate = parsed;
      if (parsed.getTime() > Date.now() - 6e4) {
        resetDelivery = true;
      }
    }
    const reminder = await prisma.reminder.update({
      where: { id },
      data: {
        title,
        description,
        reminderDate: nextDate,
        remindAt: nextDate,
        ...resetDelivery ? { triggeredAt: null, emailSentAt: null, dismissedAt: null } : {},
        isCompleted
      }
    });
    res.json(reminder);
  } catch (error) {
    console.error("Update reminder error:", error);
    res.status(500).json({ error: "Failed to update reminder" });
  }
});
router20.patch("/reminders/:id/dismiss", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await prisma.reminder.findFirst({
      where: { id, companyId: req.tenantId }
    });
    if (!existing) {
      return res.status(404).json({ error: "Reminder not found" });
    }
    if (existing.userId !== req.user.id) {
      return res.status(403).json({ error: "Forbidden" });
    }
    const updated = await prisma.reminder.update({
      where: { id },
      data: { dismissedAt: /* @__PURE__ */ new Date() }
    });
    try {
      emitToUser(req.user.id, "reminder:dismissed", { id: updated.id });
    } catch (socketErr) {
      console.error("Dismiss reminder socket emit error:", socketErr);
    }
    res.json({ id: updated.id, dismissedAt: updated.dismissedAt });
  } catch (error) {
    console.error("Dismiss reminder error:", error);
    res.status(500).json({ error: "Failed to dismiss reminder" });
  }
});
router20.delete("/reminders/:id", async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: "Unauthorized" });
    }
    const { id } = req.params;
    const existingReminder = await prisma.reminder.findFirst({
      where: { id, companyId: req.tenantId, userId: user.id }
    });
    if (!existingReminder) {
      return res.status(404).json({ error: "Reminder not found" });
    }
    await prisma.reminder.delete({
      where: { id }
    });
    res.json({ success: true });
  } catch (error) {
    console.error("Delete reminder error:", error);
    res.status(500).json({ error: "Failed to delete reminder" });
  }
});
router20.post("/company-events", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageCompanyCalendar(ctx, user)) {
      return res.status(403).json({
        error: "Forbidden: Only executive leadership / HR can manage organization calendar events"
      });
    }
    const validation = CompanyCalendarEventCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const { title, description, startDate, endDate, eventType } = validation.data;
    const startDt = new Date(startDate);
    if (isNaN(startDt.getTime())) {
      return res.status(400).json({ error: "Invalid startDate" });
    }
    const endDt = endDate ? new Date(endDate) : null;
    if (endDt && isNaN(endDt.getTime())) {
      return res.status(400).json({ error: "Invalid endDate" });
    }
    const created = await prisma.companyCalendarEvent.create({
      data: {
        companyId: req.tenantId,
        title,
        description: description || null,
        startDate: startDt,
        endDate: endDt,
        eventType,
        createdById: user.id
      }
    });
    res.status(201).json(created);
  } catch (error) {
    console.error("Create company calendar event error:", error);
    res.status(500).json({ error: "Failed to create company calendar event" });
  }
});
router20.put("/company-events/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageCompanyCalendar(ctx, user)) {
      return res.status(403).json({
        error: "Forbidden: Only executive leadership / HR can manage organization calendar events"
      });
    }
    const existing = await prisma.companyCalendarEvent.findFirst({
      where: { id: req.params.id, companyId: req.tenantId }
    });
    if (!existing) {
      return res.status(404).json({ error: "Company calendar event not found" });
    }
    const validation = CompanyCalendarEventUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || "Invalid input" });
    }
    const { title, description, startDate, endDate, eventType } = validation.data;
    const effectiveStart = startDate ? new Date(startDate) : existing.startDate;
    const effectiveEnd = endDate === null ? null : endDate !== void 0 ? new Date(endDate) : existing.endDate;
    if (isNaN(effectiveStart.getTime()) || effectiveEnd && isNaN(effectiveEnd.getTime())) {
      return res.status(400).json({ error: "Invalid date value" });
    }
    if (effectiveEnd && effectiveEnd.getTime() < effectiveStart.getTime()) {
      return res.status(400).json({ error: "End date cannot precede start date" });
    }
    const updated = await prisma.companyCalendarEvent.update({
      where: { id: existing.id },
      data: {
        ...title !== void 0 ? { title } : {},
        ...description !== void 0 ? { description } : {},
        ...startDate !== void 0 ? { startDate: effectiveStart } : {},
        ...endDate !== void 0 ? { endDate: effectiveEnd } : {},
        ...eventType !== void 0 ? { eventType } : {}
      }
    });
    res.json(updated);
  } catch (error) {
    console.error("Update company calendar event error:", error);
    res.status(500).json({ error: "Failed to update company calendar event" });
  }
});
router20.delete("/company-events/:id", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageCompanyCalendar(ctx, user)) {
      return res.status(403).json({
        error: "Forbidden: Only executive leadership / HR can manage organization calendar events"
      });
    }
    const existing = await prisma.companyCalendarEvent.findFirst({
      where: { id: req.params.id, companyId: req.tenantId }
    });
    if (!existing) {
      return res.status(404).json({ error: "Company calendar event not found" });
    }
    await prisma.companyCalendarEvent.delete({ where: { id: existing.id } });
    res.json({ deleted: true, id: existing.id });
  } catch (error) {
    console.error("Delete company calendar event error:", error);
    res.status(500).json({ error: "Failed to delete company calendar event" });
  }
});
var calendar_default = router20;

// server/routes/users.ts
init_prisma();
import { Router as Router21 } from "express";
import multer4 from "multer";
import path4 from "path";
import ExcelJS3 from "exceljs";
init_authorizationService();

// server/utils/bulkUserImport.ts
init_prisma();
import ExcelJS2 from "exceljs";
import { Readable } from "stream";
var MAX_BULK_IMPORT_ROWS = 200;
var MAX_BULK_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
var BulkImportError = class extends Error {
  status;
  constructor(status, message) {
    super(message);
    this.name = "BulkImportError";
    this.status = status;
  }
};
function extractExcelJsCellString(val) {
  if (val === null || val === void 0) return "";
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return "";
    return val.toLocaleString("fullwide", { useGrouping: false });
  }
  if (typeof val === "string" || typeof val === "boolean") {
    return String(val).trim();
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (typeof val === "object") {
    if ("richText" in val && Array.isArray(val.richText)) {
      return val.richText.map((part) => String(part?.text ?? "")).join("").trim();
    }
    if ("text" in val && val.text !== void 0) {
      const inner = val.text;
      if (typeof inner === "object" && inner !== null && "richText" in inner) {
        return extractExcelJsCellString(inner);
      }
      return String(inner).trim();
    }
    if ("hyperlink" in val && val.hyperlink !== void 0) {
      return String(val.hyperlink).trim();
    }
    if ("result" in val) {
      return extractExcelJsCellString(val.result);
    }
  }
  return String(val).trim();
}
function isLegacyXlsBuffer(buffer) {
  return buffer.length >= 8 && buffer[0] === 208 && buffer[1] === 207 && buffer[2] === 17 && buffer[3] === 224 && buffer[4] === 161 && buffer[5] === 177 && buffer[6] === 26 && buffer[7] === 225;
}
function isZipXlsxBuffer(buffer) {
  return buffer.length >= 4 && buffer[0] === 80 && buffer[1] === 75 && buffer[2] === 3 && buffer[3] === 4;
}
async function parseAndValidateBulkUsers(buffer, actor, fileExt) {
  const normalizedExt = (fileExt || "").toLowerCase();
  if (normalizedExt === ".xls" || isLegacyXlsBuffer(buffer)) {
    throw new BulkImportError(
      400,
      "Legacy .xls format is not supported for security reasons. Please save the file as .xlsx or .csv and re-upload."
    );
  }
  const workbook = new ExcelJS2.Workbook();
  try {
    if (normalizedExt === ".csv" || !normalizedExt && !isZipXlsxBuffer(buffer)) {
      await workbook.csv.read(Readable.from(buffer));
    } else {
      await workbook.xlsx.load(buffer);
    }
  } catch {
    throw new BulkImportError(400, "Unable to read spreadsheet file. Please upload a valid .xlsx or .csv file.");
  }
  const sheet = workbook.worksheets[0];
  if (!sheet) {
    throw new BulkImportError(400, "Uploaded spreadsheet contains no worksheets.");
  }
  if (sheet.rowCount === 0) {
    throw new BulkImportError(400, "Uploaded spreadsheet is empty.");
  }
  const headerExcelRow = sheet.getRow(1);
  const headerValues = [];
  const maxHeaderCol = Math.max(headerExcelRow.cellCount, headerExcelRow.actualCellCount, 1);
  for (let c = 1; c <= maxHeaderCol; c++) {
    headerValues.push(extractExcelJsCellString(headerExcelRow.getCell(c).value).toLowerCase());
  }
  if (headerValues.every((h) => h === "")) {
    throw new BulkImportError(400, "Uploaded spreadsheet is empty.");
  }
  const colIndex = {
    name: headerValues.indexOf("name") + 1,
    email: headerValues.indexOf("email") + 1,
    phone: headerValues.indexOf("phone") + 1,
    role: headerValues.indexOf("role") + 1,
    department: headerValues.indexOf("department") + 1,
    managerEmail: headerValues.findIndex((h) => h === "manageremail" || h === "manager_email" || h === "manager email") + 1
  };
  const missingHeaders = [];
  if (colIndex.name === 0) missingHeaders.push("name");
  if (colIndex.email === 0) missingHeaders.push("email");
  if (colIndex.phone === 0) missingHeaders.push("phone");
  if (colIndex.role === 0) missingHeaders.push("role");
  if (missingHeaders.length > 0) {
    throw new BulkImportError(
      400,
      `Missing required columns: ${missingHeaders.join(", ")}.`
    );
  }
  const parsedRows = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;
    const name = colIndex.name > 0 ? extractExcelJsCellString(row.getCell(colIndex.name).value) : "";
    const rawEmail = colIndex.email > 0 ? extractExcelJsCellString(row.getCell(colIndex.email).value) : "";
    const rawPhone = colIndex.phone > 0 ? extractExcelJsCellString(row.getCell(colIndex.phone).value) : "";
    const rawRole = colIndex.role > 0 ? extractExcelJsCellString(row.getCell(colIndex.role).value) : "";
    const rawDept = colIndex.department > 0 ? extractExcelJsCellString(row.getCell(colIndex.department).value) : "";
    const rawManagerEmail = colIndex.managerEmail > 0 ? extractExcelJsCellString(row.getCell(colIndex.managerEmail).value) : "";
    if (!name && !rawEmail && !rawPhone && !rawRole && !rawDept && !rawManagerEmail) {
      return;
    }
    parsedRows.push({
      rowNumber,
      name,
      rawEmail,
      normalizedEmail: rawEmail ? normalizeEmail(rawEmail) : "",
      rawPhone,
      cleanPhone: rawPhone.replace(/\D/g, ""),
      rawRole,
      department: rawDept || "Operations",
      rawManagerEmail,
      normalizedManagerEmail: rawManagerEmail ? normalizeEmail(rawManagerEmail) : ""
    });
  });
  if (parsedRows.length === 0) {
    throw new BulkImportError(400, "Uploaded spreadsheet has 0 data rows.");
  }
  if (parsedRows.length > MAX_BULK_IMPORT_ROWS) {
    throw new BulkImportError(
      400,
      `Uploaded spreadsheet exceeds the maximum of ${MAX_BULK_IMPORT_ROWS} data rows (found ${parsedRows.length}).`
    );
  }
  const candidateEmails = Array.from(
    new Set(parsedRows.map((r) => r.normalizedEmail).filter((e) => e && isValidEmail(e)))
  );
  const candidatePhones = Array.from(
    new Set(parsedRows.map((r) => r.cleanPhone).filter((p) => p && isValidPhone(p)))
  );
  const candidateManagerEmails = Array.from(
    new Set(parsedRows.map((r) => r.normalizedManagerEmail).filter((e) => e && isValidEmail(e)))
  );
  const companyId = actor?.companyId;
  if (!companyId) {
    throw new BulkImportError(403, "Tenant company context is required for bulk import.");
  }
  const [existingUsers, activeRoles, managerUsers] = await Promise.all([
    candidateEmails.length > 0 || candidatePhones.length > 0 ? prisma.user.findMany({
      where: {
        OR: [
          ...candidateEmails.length > 0 ? [{ email: { in: candidateEmails } }] : [],
          ...candidatePhones.length > 0 ? [{ companyId, phone: { in: candidatePhones } }] : []
        ]
      },
      select: { id: true, email: true, phone: true, deletedAt: true }
    }) : Promise.resolve([]),
    prisma.role.findMany({
      where: { companyId, isSuperAdmin: false, isActive: true },
      orderBy: { rank: "asc" }
    }),
    candidateManagerEmails.length > 0 ? prisma.user.findMany({
      where: {
        companyId,
        email: { in: candidateManagerEmails },
        deletedAt: null
      },
      include: { roleDefinition: true }
    }) : Promise.resolve([])
  ]);
  const dbByEmail = /* @__PURE__ */ new Map();
  const dbByPhone = /* @__PURE__ */ new Map();
  for (const u of existingUsers) {
    if (u.email) dbByEmail.set(normalizeEmail(u.email), { id: u.id, deletedAt: u.deletedAt });
    if (u.phone) dbByPhone.set(u.phone, { id: u.id, deletedAt: u.deletedAt });
  }
  const roleByName = /* @__PURE__ */ new Map();
  const roleById = /* @__PURE__ */ new Map();
  for (const r of activeRoles) {
    roleByName.set(r.name.trim().toLowerCase(), r);
    roleById.set(r.id, r);
  }
  const managerByEmail = /* @__PURE__ */ new Map();
  for (const m of managerUsers) {
    if (m.email) managerByEmail.set(normalizeEmail(m.email), m);
  }
  const seenEmails = /* @__PURE__ */ new Map();
  const seenPhones = /* @__PURE__ */ new Map();
  const validatedRows = parsedRows.map((row) => {
    const errors = [];
    if (!row.name || row.name.length < 2) {
      errors.push("Full name is required (minimum 2 characters).");
    }
    const emailValid = Boolean(row.rawEmail && isValidEmail(row.rawEmail));
    if (!emailValid) {
      errors.push("A valid email address is required.");
    }
    const phoneValid = Boolean(row.cleanPhone && isValidPhone(row.cleanPhone));
    if (!phoneValid) {
      errors.push("A valid phone number is required (7\u201315 digits).");
    }
    if (emailValid) {
      const firstRow = seenEmails.get(row.normalizedEmail);
      if (firstRow !== void 0) {
        errors.push(`Duplicate email in uploaded file (row ${firstRow})`);
      } else {
        seenEmails.set(row.normalizedEmail, row.rowNumber);
      }
    }
    if (phoneValid) {
      const firstRow = seenPhones.get(row.cleanPhone);
      if (firstRow !== void 0) {
        errors.push(`Duplicate phone in uploaded file (row ${firstRow})`);
      } else {
        seenPhones.set(row.cleanPhone, row.rowNumber);
      }
    }
    const emailMatch = emailValid ? dbByEmail.get(row.normalizedEmail) : void 0;
    const phoneMatch = phoneValid ? dbByPhone.get(row.cleanPhone) : void 0;
    const deletedCollision = emailMatch && emailMatch.deletedAt !== null || phoneMatch && phoneMatch.deletedAt !== null;
    const activeCollision = emailMatch && emailMatch.deletedAt === null || phoneMatch && phoneMatch.deletedAt === null;
    if (deletedCollision) {
      errors.push("Deleted user exists \u2014 restore from the Deleted Users tab instead");
    } else if (activeCollision) {
      errors.push("Email/phone already registered");
    }
    const targetRole = row.rawRole ? roleByName.get(row.rawRole.toLowerCase()) || roleById.get(row.rawRole) : void 0;
    if (!targetRole) {
      errors.push("Selected role is invalid or inactive.");
    } else if (!canManageTargetRank(actor, targetRole.rank) || !isUnrestrictedUser(actor) && targetRole.bypassPermissions) {
      errors.push("Cannot assign a role at or above your hierarchy level.");
    }
    let resolvedManagerId = null;
    if (row.rawManagerEmail) {
      const mgr = isValidEmail(row.rawManagerEmail) ? managerByEmail.get(row.normalizedManagerEmail) : void 0;
      if (!mgr) {
        errors.push("Manager email not found or inactive");
      } else {
        const mgrRank = mgr.roleDefinition?.rank ?? (mgr.role === "CEO" || mgr.role === "HR" ? 1 : mgr.role === "CTO" ? 2 : 3);
        if (targetRole && mgrRank >= targetRole.rank) {
          errors.push("Reporting manager must have a higher hierarchy level (lower rank) than the assigned role.");
        } else {
          resolvedManagerId = mgr.id;
        }
      }
    }
    const isValid = errors.length === 0 && Boolean(targetRole);
    return {
      rowNumber: row.rowNumber,
      name: row.name,
      email: row.normalizedEmail || row.rawEmail,
      phone: row.cleanPhone || row.rawPhone,
      role: targetRole ? targetRole.name : row.rawRole,
      department: row.department,
      managerEmail: row.normalizedManagerEmail || row.rawManagerEmail,
      status: isValid ? "valid" : "invalid",
      errors,
      ...isValid && targetRole ? {
        resolved: {
          roleId: targetRole.id,
          roleName: targetRole.name,
          autoAddToProjects: Boolean(targetRole.autoAddToProjects),
          managerId: resolvedManagerId
        }
      } : {}
    };
  });
  const validCount = validatedRows.filter((r) => r.status === "valid").length;
  return {
    totalRows: validatedRows.length,
    validCount,
    invalidCount: validatedRows.length - validCount,
    rows: validatedRows
  };
}

// server/routes/users.ts
var router21 = Router21();
router21.use(requireTenantContext);
var SeatLimitError = class extends Error {
  status;
  constructor(message) {
    super(message);
    this.status = 403;
  }
};
async function assertCompanySeatCapacity(tx, companyId, slotsNeeded) {
  const locked = await tx.$queryRaw`
    SELECT id, "maxUsers" FROM "Company" WHERE id = ${companyId} FOR UPDATE
  `;
  const companyRow = locked?.[0];
  const activeCount = await tx.user.count({
    where: { companyId, deletedAt: null }
  });
  const maxUsers = companyRow?.maxUsers ?? null;
  if (maxUsers !== null && maxUsers !== void 0 && activeCount + slotsNeeded > maxUsers) {
    throw new SeatLimitError(`Seat limit reached (${maxUsers} users max for your company).`);
  }
  return { maxUsers, activeCount };
}
function sanitizeSpreadsheetCell(val) {
  const str = String(val ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}
function sanitizeUser(user) {
  const {
    password: _password,
    resetToken: _resetToken,
    resetTokenExpiry: _resetTokenExpiry,
    verificationCode: _verificationCode,
    verificationExpiry: _verificationExpiry,
    ...safeUser
  } = user;
  return safeUser;
}
var bulkUpload = multer4({
  storage: multer4.memoryStorage(),
  limits: { fileSize: MAX_BULK_IMPORT_FILE_BYTES }
});
var ALLOWED_BULK_EXTENSIONS = /* @__PURE__ */ new Set([".xlsx", ".csv"]);
router21.get("/summary", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive && ctx.roleRank > 2) {
      return res.status(403).json({ error: "Forbidden: Insufficient privileges to view user summary metrics." });
    }
    const companyId = req.tenantId;
    const [totalUsers, activeUsers, pendingUsers, deletedUsers, departmentGroups, companyRecord] = await Promise.all([
      prisma.user.count({ where: { companyId, deletedAt: null } }),
      prisma.user.count({ where: { companyId, isSignupCompleted: true, deletedAt: null } }),
      prisma.user.count({ where: { companyId, isSignupCompleted: false, deletedAt: null } }),
      prisma.user.count({ where: { companyId, deletedAt: { not: null } } }),
      prisma.user.groupBy({
        by: ["department"],
        where: { companyId, deletedAt: null },
        _count: { id: true }
      }),
      prisma.company.findUnique({
        where: { id: companyId },
        select: { maxUsers: true }
      })
    ]);
    res.json({
      totalUsers,
      activeUsers,
      pendingUsers,
      deletedUsers,
      maxUsers: companyRecord?.maxUsers ?? null,
      departmentCounts: departmentGroups.map((d) => ({
        department: d.department || "Unassigned",
        count: d._count.id
      }))
    });
  } catch (error) {
    console.error("Failed to get user summary metrics:", error);
    res.status(500).json({ error: "Failed to retrieve user summary metrics" });
  }
});
router21.get("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const visibleIds = await getVisibleDirectoryUserIds(ctx);
    const {
      search,
      department,
      roleId,
      page,
      limit,
      sortBy = "name",
      sortOrder = "asc"
    } = req.query;
    const where = {
      companyId: req.tenantId,
      id: { in: visibleIds },
      isSignupCompleted: true,
      deletedAt: null
    };
    if (search && typeof search === "string" && search.trim()) {
      const term = search.trim();
      where.OR = [
        { name: { contains: term, mode: "insensitive" } },
        { email: { contains: term, mode: "insensitive" } },
        { department: { contains: term, mode: "insensitive" } }
      ];
    }
    if (department && typeof department === "string" && department !== "ALL") {
      where.department = department;
    }
    if (roleId && typeof roleId === "string" && roleId !== "ALL") {
      where.roleId = roleId;
    }
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;
    const now = /* @__PURE__ */ new Date();
    const selectProjection = {
      id: true,
      name: true,
      email: true,
      role: true,
      roleId: true,
      department: true,
      avatarUrl: true,
      managerId: true,
      roleDefinition: {
        select: { id: true, name: true, rank: true, isExecutive: true }
      },
      manager: {
        select: { id: true, name: true, role: true }
      },
      leaveRequests: {
        where: {
          status: "Approved",
          startDate: { lte: now },
          endDate: { gte: now }
        },
        select: { id: true }
      }
    };
    const formatUser = (u) => ({
      ...u,
      isOnLeave: Array.isArray(u.leaveRequests) && u.leaveRequests.length > 0,
      leaveRequests: void 0
    });
    const validSortFields = ["name", "email", "department", "role"];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : "name";
    const order = String(sortOrder).toLowerCase() === "desc" ? "desc" : "asc";
    const orderBy = [{ [field]: order }];
    if (isPaginated) {
      const [total, users2] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          select: selectProjection,
          orderBy,
          skip,
          take
        })
      ]);
      const formattedUsers2 = users2.map(formatUser);
      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader("X-Total-Count", String(total));
      return res.json({
        users: formattedUsers2,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    const users = await prisma.user.findMany({
      where,
      select: selectProjection,
      orderBy: [{ role: "asc" }, { name: "asc" }],
      take: 500
    });
    const formattedUsers = users.map(formatUser);
    res.setHeader("X-Total-Count", String(formattedUsers.length));
    res.json(formattedUsers);
  } catch (error) {
    console.error("Failed to fetch users:", error);
    res.status(500).json({ error: "Failed to retrieve users" });
  }
});
router21.get("/management", requireAuth, requirePermission("add_user"), async (req, res) => {
  try {
    const {
      search,
      status,
      roleId,
      department,
      page,
      limit,
      sortBy = "name",
      sortOrder = "asc"
    } = req.query;
    const callerRank = req.user.roleRank;
    const hierarchyFilter = isUnrestrictedUser(req.user) ? {
      OR: [
        { roleDefinition: { rank: { gte: callerRank } } },
        { roleDefinition: null }
      ]
    } : {
      roleDefinition: {
        rank: { gt: callerRank },
        bypassPermissions: false
      }
    };
    const companyId = req.tenantId;
    const hierarchyWhere = {
      AND: [{ companyId }, hierarchyFilter]
    };
    const isDeletedView = status === "deleted";
    const where = {
      AND: [{ companyId }, hierarchyFilter, isDeletedView ? { deletedAt: { not: null } } : { deletedAt: null }]
    };
    if (status === "pending") {
      where.AND.push({ isSignupCompleted: false });
    } else if (status === "completed") {
      where.AND.push({ isSignupCompleted: true });
    }
    if (search && typeof search === "string" && search.trim()) {
      const term = search.trim();
      where.AND.push({
        OR: [
          { name: { contains: term, mode: "insensitive" } },
          { email: { contains: term, mode: "insensitive" } },
          { phone: { contains: term } },
          { department: { contains: term, mode: "insensitive" } },
          { role: { contains: term, mode: "insensitive" } }
        ]
      });
    }
    if (roleId && typeof roleId === "string" && roleId !== "ALL") {
      where.AND.push({ roleId });
    }
    if (department && typeof department === "string" && department !== "ALL") {
      where.AND.push({ department });
    }
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;
    const selectProjection = {
      id: true,
      name: true,
      email: true,
      phone: true,
      role: true,
      roleId: true,
      managerId: true,
      department: true,
      avatarUrl: true,
      isSignupCompleted: true,
      deletedAt: true,
      deletedById: true,
      createdAt: true,
      roleDefinition: {
        select: { id: true, name: true, rank: true, isExecutive: true }
      },
      manager: {
        select: { id: true, name: true, role: true }
      },
      deletedBy: {
        select: { id: true, name: true }
      }
    };
    const validSortFields = ["name", "email", "department", "role", "createdAt", "isSignupCompleted", "deletedAt"];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : "name";
    const order = String(sortOrder).toLowerCase() === "desc" ? "desc" : "asc";
    const orderBy = isDeletedView ? [{ deletedAt: "desc" }] : [{ isSignupCompleted: "asc" }, { [field]: order }];
    if (isPaginated) {
      const [total, pendingCount, completedCount, deletedCount, users2] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.count({
          where: {
            AND: [...hierarchyWhere.AND, { isSignupCompleted: false, deletedAt: null }]
          }
        }),
        prisma.user.count({
          where: {
            AND: [...hierarchyWhere.AND, { isSignupCompleted: true, deletedAt: null }]
          }
        }),
        prisma.user.count({
          where: {
            AND: [...hierarchyWhere.AND, { deletedAt: { not: null } }]
          }
        }),
        prisma.user.findMany({
          where,
          select: selectProjection,
          orderBy,
          skip,
          take
        })
      ]);
      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader("X-Total-Count", String(total));
      return res.json({
        users: users2,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        },
        summary: {
          total: pendingCount + completedCount,
          pending: pendingCount,
          completed: completedCount,
          deleted: deletedCount
        }
      });
    }
    const users = await prisma.user.findMany({
      where,
      select: selectProjection,
      orderBy: isDeletedView ? [{ deletedAt: "desc" }] : [{ isSignupCompleted: "asc" }, { name: "asc" }],
      take: 500
    });
    res.setHeader("X-Total-Count", String(users.length));
    res.json(users);
  } catch (error) {
    console.error("Failed to fetch user directory for management:", error);
    res.status(500).json({ error: "Failed to retrieve user directory" });
  }
});
router21.post("/pre-register", requireAuth, requirePermission("add_user"), async (req, res) => {
  try {
    const { name, email, phone, role, roleId, department, managerId, portalUrl: clientPortalUrl } = req.body;
    if (!name || typeof name !== "string" || name.trim().length < 2) {
      return res.status(400).json({ error: "Full name is required (minimum 2 characters)." });
    }
    if (!email || typeof email !== "string" || !isValidEmail(email)) {
      return res.status(400).json({ error: "A valid email address is required." });
    }
    if (!phone || typeof phone !== "string" || !isValidPhone(phone)) {
      return res.status(400).json({ error: "A valid phone number is required (7\u201315 digits)." });
    }
    const companyId = req.tenantId;
    const cleanEmail = normalizeEmail(email);
    const cleanPhone = phone.replace(/\D/g, "");
    const existingEmail = await prisma.user.findUnique({
      where: { email: cleanEmail }
    });
    if (existingEmail) {
      if (existingEmail.companyId === companyId && existingEmail.deletedAt !== null) {
        return res.status(409).json({
          error: "A deleted user with this email/phone already exists. Restore the account from the Deleted Users tab instead."
        });
      }
      return res.status(400).json({ error: "An account with this email address already exists." });
    }
    const existingPhone = await prisma.user.findUnique({
      where: { companyId_phone: { companyId, phone: cleanPhone } }
    });
    if (existingPhone) {
      if (existingPhone.deletedAt !== null) {
        return res.status(409).json({
          error: "A deleted user with this email/phone already exists. Restore the account from the Deleted Users tab instead."
        });
      }
      return res.status(400).json({ error: "An account with this phone number already exists." });
    }
    let targetRole = null;
    if (roleId) {
      targetRole = await prisma.role.findFirst({
        where: { id: String(roleId), companyId, isSuperAdmin: false }
      });
    } else if (role) {
      targetRole = await prisma.role.findFirst({
        where: { name: String(role), companyId, isSuperAdmin: false }
      });
    }
    if (!targetRole || !targetRole.isActive) {
      return res.status(400).json({ error: "Selected role is invalid or inactive." });
    }
    if (!canManageTargetRank(req.user, targetRole.rank) || !isUnrestrictedUser(req.user) && targetRole.bypassPermissions) {
      return res.status(403).json({ error: "Cannot assign a role at or above your hierarchy level" });
    }
    const assignedRoleName = targetRole.name;
    const assignedRoleId = targetRole.id;
    let assignedManagerId = null;
    if (managerId) {
      const managerUser = await prisma.user.findFirst({
        where: { id: String(managerId), companyId, deletedAt: null },
        include: { roleDefinition: true }
      });
      if (!managerUser) {
        return res.status(400).json({ error: "Selected reporting manager does not belong to this company." });
      }
      const mgrRank = managerUser.roleDefinition?.rank ?? 3;
      if (mgrRank >= targetRole.rank) {
        return res.status(400).json({
          error: "Forbidden: A reporting manager must have a higher hierarchy level (lower rank) than the user being assigned."
        });
      }
      assignedManagerId = managerUser.id;
    }
    let preRegistered;
    try {
      preRegistered = await prisma.$transaction(async (tx) => {
        await assertCompanySeatCapacity(tx, companyId, 1);
        return tx.user.create({
          data: {
            companyId,
            name: name.trim(),
            email: cleanEmail,
            phone: cleanPhone,
            role: assignedRoleName,
            roleId: assignedRoleId,
            managerId: assignedManagerId,
            department: department ? String(department).trim() : "Operations",
            avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name.trim())}`,
            isSignupCompleted: false
          },
          include: {
            roleDefinition: true,
            manager: { select: { id: true, name: true, role: true } }
          }
        });
      });
    } catch (txErr) {
      if (txErr instanceof SeatLimitError) {
        return res.status(txErr.status).json({ error: txErr.message });
      }
      throw txErr;
    }
    if (targetRole.autoAddToProjects === true) {
      await addUserToAllExistingProjects(preRegistered.id, companyId);
    }
    try {
      const portalUrl = resolvePortalUrl(req, clientPortalUrl);
      await sendPreRegistrationEmail({
        to: preRegistered.email,
        name: preRegistered.name,
        phone: preRegistered.phone,
        role: preRegistered.role,
        department: preRegistered.department,
        portalUrl
      });
    } catch (emailErr) {
      console.error("[PreRegister] Failed to send activation invitation email:", emailErr.message || emailErr);
    }
    res.status(201).json({
      message: "User successfully pre-registered with organizational role and reporting manager.",
      user: {
        id: preRegistered.id,
        name: preRegistered.name,
        email: preRegistered.email,
        phone: preRegistered.phone,
        role: preRegistered.role,
        roleId: preRegistered.roleId,
        managerId: preRegistered.managerId,
        manager: preRegistered.manager,
        roleDefinition: preRegistered.roleDefinition,
        department: preRegistered.department,
        isSignupCompleted: false,
        createdAt: preRegistered.createdAt
      }
    });
  } catch (error) {
    console.error("Pre-registration error:", error);
    res.status(500).json({ error: "Failed to pre-register user" });
  }
});
router21.get("/bulk-template", requireAuth, requirePermission("add_user"), async (req, res) => {
  try {
    const activeRoles = await prisma.role.findMany({
      where: { companyId: req.tenantId, isSuperAdmin: false, isActive: true },
      orderBy: { rank: "asc" }
    });
    const assignableRoles = activeRoles.filter(
      (r) => canManageTargetRank(req.user, r.rank) && (isUnrestrictedUser(req.user) || !r.bypassPermissions)
    );
    const exampleRoleName = sanitizeSpreadsheetCell(
      assignableRoles[assignableRoles.length - 1]?.name || assignableRoles[0]?.name || "Employee"
    );
    const wb = new ExcelJS3.Workbook();
    const usersSheet = wb.addWorksheet("Users");
    usersSheet.addRow(["name", "email", "phone", "role", "department", "managerEmail"]);
    usersSheet.addRow([
      "Example User (replace or delete)",
      "example.user@company.com",
      "9876543210",
      exampleRoleName,
      "Operations",
      ""
    ]);
    const rolesSheet = wb.addWorksheet("Assignable Roles");
    rolesSheet.addRow(["role", "rank"]);
    for (const r of assignableRoles) {
      rolesSheet.addRow([sanitizeSpreadsheetCell(r.name), r.rank]);
    }
    const rawBuffer = await wb.xlsx.writeBuffer();
    const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="bulk-users-template.xlsx"'
    );
    res.send(buffer);
  } catch (error) {
    console.error("Bulk template generation error:", error);
    res.status(500).json({ error: "Failed to generate bulk user template" });
  }
});
router21.post("/bulk-pre-register", requireAuth, inviteBulkLimiter, requirePermission("add_user"), async (req, res) => {
  try {
    await new Promise((resolve, reject) => {
      bulkUpload.single("file")(req, res, (err) => {
        if (err) return reject(err);
        resolve();
      });
    });
    if (!req.file) {
      return res.status(400).json({ error: 'Spreadsheet file is required (field name: "file").' });
    }
    const ext = path4.extname(req.file.originalname || "").toLowerCase();
    if (ext === ".xls") {
      return res.status(400).json({
        error: "Legacy .xls format is not supported for security reasons. Please save the file as .xlsx or .csv and re-upload."
      });
    }
    if (!ALLOWED_BULK_EXTENSIONS.has(ext)) {
      return res.status(400).json({
        error: "Invalid file format. Only .xlsx and .csv files are supported."
      });
    }
    const dryRun = req.body?.dryRun === true || req.body?.dryRun === "true" || req.query?.dryRun === "true";
    const sendEmails = req.body?.sendEmails === true || req.body?.sendEmails === "true" || req.query?.sendEmails === "true";
    const portalUrl = resolvePortalUrl(req, req.body?.portalUrl);
    const parsed = await parseAndValidateBulkUsers(req.file.buffer, req.user, ext);
    if (dryRun) {
      return res.status(200).json({
        dryRun: true,
        totalRows: parsed.totalRows,
        validCount: parsed.validCount,
        invalidCount: parsed.invalidCount,
        rows: parsed.rows.map(({ resolved, ...rest }) => rest)
      });
    }
    const createdUsers = [];
    const results = [];
    const companyId = req.tenantId;
    const { maxUsers, remainingSeats: initialRemaining } = await prisma.$transaction(async (tx) => {
      const { maxUsers: cap, activeCount } = await assertCompanySeatCapacity(tx, companyId, 0);
      return {
        maxUsers: cap,
        remainingSeats: cap !== null && cap !== void 0 ? Math.max(0, cap - activeCount) : Infinity
      };
    });
    let remainingSeats = initialRemaining;
    for (const row of parsed.rows) {
      if (row.status === "invalid" || !row.resolved) {
        results.push({
          rowNumber: row.rowNumber,
          name: row.name,
          email: row.email,
          phone: row.phone,
          role: row.role,
          department: row.department,
          managerEmail: row.managerEmail,
          status: "failed",
          errors: row.errors
        });
        continue;
      }
      if (remainingSeats <= 0) {
        results.push({
          rowNumber: row.rowNumber,
          name: row.name,
          email: row.email,
          phone: row.phone,
          role: row.role,
          department: row.department,
          managerEmail: row.managerEmail,
          status: "failed",
          errors: [`Company seat limit (${maxUsers}) reached`]
        });
        continue;
      }
      try {
        const created = await prisma.$transaction(async (tx) => {
          await assertCompanySeatCapacity(tx, companyId, 1);
          return tx.user.create({
            data: {
              companyId,
              name: row.name,
              email: row.email,
              phone: row.phone,
              role: row.resolved.roleName,
              roleId: row.resolved.roleId,
              managerId: row.resolved.managerId,
              department: row.department,
              avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(row.name)}`,
              isSignupCompleted: false
            }
          });
        });
        remainingSeats--;
        if (row.resolved.autoAddToProjects) {
          await addUserToAllExistingProjects(created.id, companyId);
        }
        createdUsers.push({
          id: created.id,
          name: created.name,
          email: created.email,
          phone: created.phone || row.phone,
          role: created.role,
          department: created.department || "Operations"
        });
        results.push({
          rowNumber: row.rowNumber,
          name: created.name,
          email: created.email,
          phone: created.phone || row.phone,
          role: created.role,
          department: created.department || "Operations",
          managerEmail: row.managerEmail,
          status: "created",
          errors: []
        });
      } catch (createErr) {
        results.push({
          rowNumber: row.rowNumber,
          name: row.name,
          email: row.email,
          phone: row.phone,
          role: row.role,
          department: row.department,
          managerEmail: row.managerEmail,
          status: "failed",
          errors: [createErr?.code === "P2002" ? "Email/phone already registered" : "Failed to create user"]
        });
      }
    }
    let emailsSent = 0;
    let emailsFailed = 0;
    let emailsSkippedReason = null;
    if (sendEmails && createdUsers.length > 0) {
      if (createdUsers.length > 15) {
        emailsSkippedReason = "Skipped automatic emails for >15 users to prevent timeout. Use Resend Invite on pending users.";
      } else {
        const BATCH_SIZE = 3;
        for (let i = 0; i < createdUsers.length; i += BATCH_SIZE) {
          const batch = createdUsers.slice(i, i + BATCH_SIZE);
          const outcomes = await Promise.allSettled(
            batch.map(
              (u) => sendPreRegistrationEmail({
                to: u.email,
                name: u.name,
                phone: u.phone,
                role: u.role,
                department: u.department,
                portalUrl
              })
            )
          );
          for (const outcome of outcomes) {
            if (outcome.status === "fulfilled" && outcome.value?.delivered) {
              emailsSent++;
            } else {
              emailsFailed++;
            }
          }
        }
      }
    }
    res.status(201).json({
      dryRun: false,
      totalRows: parsed.totalRows,
      createdCount: createdUsers.length,
      failedCount: parsed.totalRows - createdUsers.length,
      emailsSent,
      emailsFailed,
      emailsSkippedReason,
      results
    });
  } catch (error) {
    if (error instanceof multer4.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "Spreadsheet file size must not exceed 2 MB." });
      }
      return res.status(400).json({ error: error.message });
    }
    if (error instanceof BulkImportError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Bulk pre-registration error:", error);
    res.status(500).json({ error: "Failed to process bulk user pre-registration" });
  }
});
router21.post("/:id/resend-invite", requireAuth, inviteBulkLimiter, requirePermission("add_user"), async (req, res) => {
  try {
    const targetUser = await prisma.user.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetUser.deletedAt !== null) {
      return res.status(400).json({ error: "Cannot send invite to a deleted user." });
    }
    if (targetUser.isSignupCompleted) {
      return res.status(400).json({ error: "User has already completed signup." });
    }
    const targetRoleRank = targetUser.roleDefinition?.rank ?? 3;
    if (!canManageTargetRank(req.user, targetRoleRank)) {
      return res.status(403).json({ error: "Cannot resend invite for a user at or above your hierarchy level" });
    }
    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        verificationCode: null,
        verificationExpiry: null
      }
    });
    const portalUrl = resolvePortalUrl(req, req.body?.portalUrl);
    await sendPreRegistrationEmail({
      to: targetUser.email,
      name: targetUser.name,
      phone: targetUser.phone || "",
      role: targetUser.role,
      department: targetUser.department || "Operations",
      portalUrl
    });
    res.status(200).json({ message: "Invitation email resent and verification limit reset successfully." });
  } catch (error) {
    console.error("Resend invite error:", error);
    res.status(500).json({ error: "Failed to resend invitation email" });
  }
});
router21.post("/:id/reset-otp-limit", requireAuth, inviteBulkLimiter, requirePermission("add_user"), async (req, res) => {
  try {
    const targetUser = await prisma.user.findFirst({
      where: { id: req.params.id, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetUser.deletedAt !== null) {
      return res.status(400).json({ error: "Cannot reset verification limit for a deleted user." });
    }
    if (targetUser.isSignupCompleted) {
      return res.status(400).json({ error: "User has already completed signup." });
    }
    const targetRoleRank = targetUser.roleDefinition?.rank ?? 3;
    const callerUnrestricted = isUnrestrictedUser(req.user);
    if (!canManageTargetRank(req.user, targetRoleRank) || !callerUnrestricted && (targetUser.roleDefinition?.bypassPermissions || targetUser.roleDefinition?.isExecutive)) {
      return res.status(403).json({ error: "Cannot reset verification limit for a user at or above your hierarchy level." });
    }
    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        verificationCode: null,
        verificationExpiry: null
      }
    });
    res.status(200).json({ message: "Verification OTP limit reset successfully." });
  } catch (error) {
    console.error("Reset OTP limit error:", error);
    res.status(500).json({ error: "Failed to reset verification OTP limit" });
  }
});
router21.patch("/:id/manager", requireAuth, requireCanManageUsers, async (req, res) => {
  try {
    const targetUserId = req.params.id;
    const { managerId } = req.body;
    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetUser.deletedAt !== null && targetUser.deletedAt !== void 0) {
      return res.status(400).json({ error: "Cannot modify reporting manager for a deleted user." });
    }
    const targetRank = targetUser.roleDefinition?.rank ?? 3;
    const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);
    if (!canManageTargetRank(req.user, targetRank) || !isUnrestrictedUser(req.user) && (targetBypass || targetUser.roleDefinition?.isExecutive)) {
      return res.status(403).json({
        error: "Forbidden: Insufficient hierarchy privileges to modify this user\u2019s reporting manager."
      });
    }
    if (managerId === null || managerId === "") {
      const updated2 = await prisma.user.update({
        where: { id: targetUserId },
        data: { managerId: null },
        include: {
          manager: { select: { id: true, name: true, role: true } },
          roleDefinition: true
        }
      });
      return res.json({ message: "Reporting manager removed.", user: sanitizeUser(updated2) });
    }
    if (managerId === targetUserId) {
      return res.status(400).json({ error: "A user cannot report to themselves." });
    }
    const managerUser = await prisma.user.findFirst({
      where: { id: String(managerId), companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!managerUser) {
      return res.status(404).json({ error: "Designated manager does not exist in this company." });
    }
    if (managerUser.deletedAt !== null && managerUser.deletedAt !== void 0) {
      return res.status(400).json({ error: "Cannot assign a deleted user as reporting manager." });
    }
    const mgrRank = managerUser.roleDefinition?.rank ?? 3;
    if (mgrRank >= targetRank) {
      return res.status(400).json({
        error: "Forbidden: A reporting manager must have a higher hierarchy level (lower rank) than the user being assigned."
      });
    }
    let currentCheckId = managerUser.managerId;
    const visited = /* @__PURE__ */ new Set([managerUser.id]);
    while (currentCheckId) {
      if (currentCheckId === targetUserId) {
        return res.status(400).json({
          error: "Circular reporting relationship detected: the designated manager already reports to this user."
        });
      }
      visited.add(currentCheckId);
      const nextMgr = await prisma.user.findFirst({
        where: { id: currentCheckId, companyId: req.tenantId },
        select: { managerId: true }
      });
      currentCheckId = nextMgr?.managerId || null;
      if (currentCheckId && visited.has(currentCheckId)) break;
    }
    const updated = await prisma.user.update({
      where: { id: targetUserId },
      data: { managerId: String(managerId) },
      include: {
        manager: { select: { id: true, name: true, role: true } },
        roleDefinition: true
      }
    });
    res.json({ message: "Reporting manager updated successfully.", user: sanitizeUser(updated) });
  } catch (error) {
    console.error("Failed to update reporting manager:", error);
    res.status(500).json({ error: "Failed to update reporting manager" });
  }
});
router21.patch("/:id/role", requireAuth, requireCanManageUsers, async (req, res) => {
  try {
    const targetUserId = req.params.id;
    const { roleId, role } = req.body;
    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetUser.id === req.user.id) {
      return res.status(403).json({ error: "Forbidden: You cannot modify your own role." });
    }
    if (targetUser.deletedAt !== null && targetUser.deletedAt !== void 0) {
      return res.status(400).json({ error: "Cannot change role for a deleted user." });
    }
    const targetCurrentRank = targetUser.roleDefinition?.rank ?? 3;
    const callerUnrestricted = isUnrestrictedUser(req.user);
    if (!canManageTargetRank(req.user, targetCurrentRank) || !callerUnrestricted && (targetUser.roleDefinition?.bypassPermissions || targetUser.roleDefinition?.isExecutive)) {
      return res.status(403).json({ error: "Forbidden: Insufficient hierarchy privileges to modify this user\u2019s role." });
    }
    let targetRole = null;
    if (roleId) {
      targetRole = await prisma.role.findFirst({
        where: { id: String(roleId), companyId: req.tenantId, isSuperAdmin: false }
      });
    } else if (role) {
      targetRole = await prisma.role.findFirst({
        where: { name: String(role), companyId: req.tenantId, isSuperAdmin: false }
      });
    }
    if (!targetRole) {
      return res.status(400).json({ error: "Valid role definition is required." });
    }
    if (!canManageTargetRank(req.user, targetRole.rank)) {
      return res.status(403).json({ error: "Forbidden: Cannot assign a role at or above your own hierarchy rank." });
    }
    if (!callerUnrestricted && (targetRole.bypassPermissions || targetRole.isExecutive)) {
      return res.status(403).json({ error: "Forbidden: Only unrestricted administrators can assign executive or permission-bypass roles." });
    }
    const updated = await prisma.user.update({
      where: { id: targetUserId },
      data: {
        roleId: targetRole.id,
        role: targetRole.name
      },
      include: {
        roleDefinition: true,
        manager: { select: { id: true, name: true, role: true } }
      }
    });
    invalidateAuthUserCache(updated.id);
    clearUserHierarchyCache(updated.id);
    if (targetRole.autoAddToProjects === true) {
      await addUserToAllExistingProjects(updated.id, req.tenantId);
    }
    res.json({ message: `Role updated to "${targetRole.name}".`, user: sanitizeUser(updated) });
  } catch (error) {
    console.error("Failed to update user role:", error);
    res.status(500).json({ error: "Failed to update user role" });
  }
});
router21.get("/profile", requireAuth, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }
    const user = await prisma.user.findFirst({
      where: { id: userId, companyId: req.tenantId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        roleId: true,
        managerId: true,
        department: true,
        avatarUrl: true,
        isSignupCompleted: true,
        createdAt: true,
        updatedAt: true,
        roleDefinition: {
          select: { id: true, name: true, rank: true, isExecutive: true }
        },
        manager: {
          select: { id: true, name: true, role: true }
        }
      }
    });
    if (!user) {
      return res.status(404).json({ error: "User profile not found." });
    }
    res.json({ user });
  } catch (error) {
    console.error("Failed to retrieve user profile:", error);
    res.status(500).json({ error: "Failed to retrieve profile." });
  }
});
var handleProfileUpdate = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }
    const currentUser = await prisma.user.findFirst({
      where: { id: userId, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!currentUser) {
      return res.status(404).json({ error: "User account not found." });
    }
    const { name, department, role, email, phone, password, resetToken, isSignupCompleted } = req.body || {};
    if (role !== void 0 && role !== currentUser.role) {
      return res.status(403).json({
        error: "Forbidden: User role cannot be self-modified. Roles are managed by organizational administration."
      });
    }
    if (password !== void 0 || resetToken !== void 0 || isSignupCompleted !== void 0) {
      return res.status(400).json({
        error: "Modifying security credentials or signup status via profile updates is forbidden."
      });
    }
    let newEmail;
    if (email !== void 0) {
      if (typeof email !== "string") {
        return res.status(400).json({ error: "Email must be a valid text string." });
      }
      const cleanEmail = normalizeEmail(email);
      if (!isValidEmail(cleanEmail)) {
        return res.status(400).json({ error: "Please enter a valid email address." });
      }
      if (cleanEmail !== currentUser.email) {
        const existingEmail = await prisma.user.findFirst({
          where: {
            email: cleanEmail,
            NOT: { id: userId }
          }
        });
        if (existingEmail) {
          return res.status(400).json({ error: "An account with this email address already exists." });
        }
        newEmail = cleanEmail;
      }
    }
    let newPhone;
    if (phone !== void 0) {
      if (typeof phone !== "string") {
        return res.status(400).json({ error: "Mobile phone must be a valid text string." });
      }
      const rawPhone = phone.trim();
      if (rawPhone) {
        const cleanPhone = normalizePhone(rawPhone);
        if (!isValidPhone(cleanPhone)) {
          return res.status(400).json({ error: "Please enter a valid mobile phone number (7\u201315 digits)." });
        }
        const currentPhone = currentUser.phone ? normalizePhone(currentUser.phone) : "";
        if (cleanPhone !== currentPhone) {
          const existingPhone = await prisma.user.findFirst({
            where: {
              companyId: req.tenantId,
              phone: cleanPhone,
              NOT: { id: userId }
            }
          });
          if (existingPhone) {
            return res.status(400).json({ error: "An account with this phone number already exists." });
          }
          newPhone = cleanPhone;
        }
      } else if (currentUser.phone) {
        newPhone = null;
      }
    }
    let newName;
    if (name !== void 0) {
      if (typeof name !== "string") {
        return res.status(400).json({ error: "Full name must be a valid text string." });
      }
      const trimmedName = name.trim();
      if (trimmedName.length < 2 || trimmedName.length > 100) {
        return res.status(400).json({ error: "Full name must be between 2 and 100 characters in length." });
      }
      if (/[<>{}]/.test(trimmedName)) {
        return res.status(400).json({ error: "Full name contains invalid characters." });
      }
      if (trimmedName !== currentUser.name) {
        newName = trimmedName;
      }
    }
    let newDept;
    if (department !== void 0) {
      if (typeof department !== "string") {
        return res.status(400).json({ error: "Department must be a valid text string." });
      }
      const trimmedDept = department.trim();
      const isExecutive = Boolean(currentUser.roleDefinition?.isExecutive);
      if (isExecutive) {
        if (trimmedDept.length < 2 || trimmedDept.length > 100) {
          return res.status(400).json({ error: "Department must be between 2 and 100 characters in length." });
        }
        if (/[<>{}]/.test(trimmedDept)) {
          return res.status(400).json({ error: "Department contains invalid characters." });
        }
        if (trimmedDept !== (currentUser.department || "")) {
          newDept = trimmedDept;
        }
      } else {
        if (trimmedDept !== (currentUser.department || "")) {
          return res.status(403).json({
            error: "Forbidden: Department assignments are managed by organizational administration."
          });
        }
      }
    }
    if (newName === void 0 && newEmail === void 0 && newPhone === void 0 && newDept === void 0) {
      return res.json({
        message: "No changes were detected in your profile.",
        user: {
          id: currentUser.id,
          name: currentUser.name,
          email: currentUser.email,
          phone: currentUser.phone,
          role: currentUser.role,
          department: currentUser.department,
          avatarUrl: currentUser.avatarUrl,
          isSignupCompleted: currentUser.isSignupCompleted,
          createdAt: currentUser.createdAt,
          updatedAt: currentUser.updatedAt
        }
      });
    }
    const updateData = {};
    if (newName) {
      updateData.name = newName;
      updateData.avatarUrl = `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(newName)}`;
    }
    if (newEmail) {
      updateData.email = newEmail;
    }
    if (newPhone !== void 0) {
      updateData.phone = newPhone;
    }
    if (newDept !== void 0) {
      updateData.department = newDept;
    }
    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: updateData,
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        department: true,
        avatarUrl: true,
        isSignupCompleted: true,
        createdAt: true,
        updatedAt: true,
        roleDefinition: {
          select: { id: true, name: true, rank: true, isExecutive: true }
        }
      }
    });
    invalidateAuthUserCache(userId);
    res.json({
      message: "Profile updated successfully.",
      user: updatedUser
    });
  } catch (error) {
    console.error("Failed to update user profile:", error);
    res.status(500).json({ error: "Failed to update profile." });
  }
};
router21.patch("/profile", requireAuth, handleProfileUpdate);
router21.put("/profile", requireAuth, handleProfileUpdate);
router21.get("/:id", requireAuth, requirePermission("add_user"), async (req, res) => {
  try {
    const targetUserId = req.params.id;
    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId },
      include: {
        roleDefinition: true,
        manager: {
          select: { id: true, name: true, email: true, role: true }
        }
      }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetUser.deletedAt !== null && targetUser.deletedAt !== void 0) {
      return res.status(400).json({ error: "Cannot change role for a deleted user." });
    }
    const targetRoleRank = targetUser.roleDefinition?.rank ?? 4;
    const targetBypassPermissions = Boolean(targetUser.roleDefinition?.bypassPermissions);
    if (!canManageTargetRank(req.user, targetRoleRank) || !isUnrestrictedUser(req.user) && targetBypassPermissions) {
      return res.status(403).json({
        error: "Forbidden: You cannot view user details of users at or above your hierarchy level"
      });
    }
    const permissionState = await getTargetUserPermissions(req.user, targetUser.id);
    const userDetail = {
      id: targetUser.id,
      name: targetUser.name,
      email: targetUser.email,
      phone: targetUser.phone || null,
      role: targetUser.role,
      roleId: targetUser.roleId,
      roleRank: targetRoleRank,
      department: targetUser.department,
      managerId: targetUser.managerId,
      manager: targetUser.manager,
      isSignupCompleted: targetUser.isSignupCompleted ?? true,
      createdAt: targetUser.createdAt,
      updatedAt: targetUser.updatedAt,
      isUnrestricted: targetBypassPermissions,
      permissionState
    };
    res.json(userDetail);
  } catch (error) {
    console.error("Failed to retrieve user details:", error);
    res.status(500).json({ error: "Failed to retrieve user details" });
  }
});
router21.delete("/:id", requireAuth, requireCanManageUsers, async (req, res) => {
  try {
    const targetUserId = req.params.id;
    if (targetUserId === req.user.id) {
      return res.status(400).json({ error: "You cannot delete your own account." });
    }
    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetUser.deletedAt !== null) {
      return res.status(400).json({ error: "User is already deleted." });
    }
    const targetRank = targetUser.roleDefinition?.rank ?? 3;
    const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);
    if (!canManageTargetRank(req.user, targetRank) || !isUnrestrictedUser(req.user) && targetBypass) {
      return res.status(403).json({ error: "Forbidden: Insufficient hierarchy privileges to delete this user." });
    }
    const deletedAt = /* @__PURE__ */ new Date();
    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        deletedAt,
        deletedById: req.user.id
      }
    });
    invalidateAuthUserCache(targetUser.id);
    clearUserHierarchyCache(targetUser.id);
    await removeUserPushSubscriptions({
      companyId: req.tenantId,
      userId: targetUser.id
    });
    res.json({
      message: "User soft-deleted successfully",
      id: targetUser.id,
      deletedAt
    });
  } catch (error) {
    console.error("Failed to soft-delete user:", error);
    res.status(500).json({ error: "Failed to delete user" });
  }
});
router21.patch("/:id/restore", requireAuth, requireCanManageUsers, async (req, res) => {
  try {
    const targetUserId = req.params.id;
    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId },
      include: { roleDefinition: true }
    });
    if (!targetUser) {
      return res.status(404).json({ error: "User not found" });
    }
    if (targetUser.deletedAt === null) {
      return res.status(400).json({ error: "User is not deleted." });
    }
    const targetRank = targetUser.roleDefinition?.rank ?? 3;
    const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);
    if (!canManageTargetRank(req.user, targetRank) || !isUnrestrictedUser(req.user) && targetBypass) {
      return res.status(403).json({ error: "Forbidden: Insufficient hierarchy privileges to restore this user." });
    }
    let updatedUser;
    try {
      updatedUser = await prisma.$transaction(async (tx) => {
        await assertCompanySeatCapacity(tx, req.tenantId, 1);
        return tx.user.update({
          where: { id: targetUser.id },
          data: {
            deletedAt: null,
            deletedById: null
          },
          include: {
            roleDefinition: true,
            manager: { select: { id: true, name: true, role: true } }
          }
        });
      });
    } catch (txErr) {
      if (txErr instanceof SeatLimitError) {
        return res.status(txErr.status).json({ error: txErr.message });
      }
      throw txErr;
    }
    invalidateAuthUserCache(targetUser.id);
    clearUserHierarchyCache(targetUser.id);
    await removeUserPushSubscriptions({
      companyId: req.tenantId,
      userId: targetUser.id
    });
    res.json({
      message: "User restored successfully",
      user: sanitizeUser(updatedUser)
    });
  } catch (error) {
    console.error("Failed to restore user:", error);
    res.status(500).json({ error: "Failed to restore user" });
  }
});
var users_default = router21;

// server/routes/roles.ts
init_prisma();
import { Router as Router22 } from "express";
init_authorizationService();
var router22 = Router22();
router22.use(requireTenantContext);
router22.get("/", requireAuth, async (req, res) => {
  try {
    const roles = await prisma.role.findMany({
      where: { companyId: req.tenantId, isSuperAdmin: false },
      orderBy: [{ rank: "asc" }, { name: "asc" }],
      include: {
        _count: {
          select: { users: true }
        }
      }
    });
    if (req.query.assignableOnly === "true") {
      const isCallerUnrestricted = isUnrestrictedUser(req.user);
      const filtered = roles.filter((role) => {
        if (!role.isActive) return false;
        if (!canManageTargetRank(req.user, role.rank)) return false;
        if (!isCallerUnrestricted && role.bypassPermissions) return false;
        return true;
      });
      return res.json(filtered);
    }
    res.json(roles);
  } catch (error) {
    console.error("Failed to retrieve roles:", error);
    res.status(500).json({ error: "Failed to retrieve role hierarchy configuration" });
  }
});
router22.get("/hierarchy", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    if (!isUnrestrictedUser(user) && !user.isExecutive) {
      return res.status(403).json({ error: "Forbidden: Access to organizational hierarchy is restricted to executives." });
    }
    const ctx = await getUserHierarchyContext(user.id);
    const roles = await prisma.role.findMany({
      where: { companyId: req.tenantId, isSuperAdmin: false },
      orderBy: { rank: "asc" }
    });
    const users = await prisma.user.findMany({
      where: { companyId: req.tenantId, isSignupCompleted: true, deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        roleId: true,
        managerId: true,
        department: true,
        avatarUrl: true,
        roleDefinition: {
          select: { id: true, name: true, rank: true, isExecutive: true }
        }
      },
      orderBy: [{ role: "asc" }, { name: "asc" }]
    });
    res.json({
      currentUserContext: {
        userId: ctx.userId,
        roleName: ctx.roleName,
        roleRank: ctx.roleRank,
        isExecutive: ctx.isExecutive,
        subordinatesCount: ctx.allSubordinateIds.length
      },
      roles,
      users
    });
  } catch (error) {
    console.error("Failed to retrieve hierarchy tree:", error);
    res.status(500).json({ error: "Failed to retrieve hierarchy tree" });
  }
});
router22.post("/", requireAuth, requireCanManageUsers, async (req, res) => {
  try {
    const { name, rank, isExecutive = false, canManageUsers = false, bypassPermissions = false } = req.body;
    if (!name || typeof name !== "string" || name.trim().length < 2) {
      return res.status(400).json({ error: "Role name is required (minimum 2 characters)." });
    }
    const parsedRank = parseInt(String(rank), 10);
    if (isNaN(parsedRank) || parsedRank < 1) {
      return res.status(400).json({ error: "Rank must be a positive integer (e.g. 1 for Executive, 2, 3, etc.)." });
    }
    if (!canManageTargetRank(req.user, parsedRank)) {
      return res.status(403).json({ error: "Forbidden: Cannot create a role at or above your hierarchy rank." });
    }
    if (!isUnrestrictedUser(req.user) && (Boolean(bypassPermissions) || Boolean(isExecutive) || Boolean(canManageUsers))) {
      return res.status(403).json({
        error: "Forbidden: Only unrestricted administrators can grant executive, user-management, or permission-bypass privileges."
      });
    }
    const cleanName = name.trim();
    const existing = await prisma.role.findUnique({
      where: {
        companyId_name: {
          companyId: req.tenantId,
          name: cleanName
        }
      }
    });
    if (existing) {
      return res.status(409).json({ error: `A role with name "${cleanName}" already exists.` });
    }
    const newRole = await prisma.role.create({
      data: {
        companyId: req.tenantId,
        name: cleanName,
        rank: parsedRank,
        isSuperAdmin: false,
        isSystemRole: false,
        isExecutive: Boolean(isExecutive),
        canManageUsers: Boolean(canManageUsers),
        bypassPermissions: Boolean(bypassPermissions),
        isActive: true
      }
    });
    res.status(201).json(newRole);
  } catch (error) {
    console.error("Failed to create role:", error);
    res.status(500).json({ error: "Failed to create role" });
  }
});
router22.patch("/:id", requireAuth, requireCanManageUsers, async (req, res) => {
  try {
    const { id } = req.params;
    const { name, rank, isExecutive, canManageUsers, bypassPermissions, isActive } = req.body;
    const existing = await prisma.role.findFirst({
      where: { id, companyId: req.tenantId, isSuperAdmin: false }
    });
    if (!existing) {
      return res.status(404).json({ error: "Role not found" });
    }
    const callerUnrestricted = isUnrestrictedUser(req.user);
    if (!callerUnrestricted && (existing.bypassPermissions || existing.isExecutive)) {
      return res.status(403).json({ error: "Forbidden: Cannot modify an executive or unrestricted role." });
    }
    if (!canManageTargetRank(req.user, existing.rank)) {
      return res.status(403).json({ error: "Forbidden: Cannot modify a role at or above your hierarchy rank." });
    }
    const updateData = {};
    if (name !== void 0) {
      const cleanName = String(name).trim();
      if (cleanName.length < 2) {
        return res.status(400).json({ error: "Role name must be at least 2 characters." });
      }
      if (cleanName !== existing.name) {
        const nameConflict = await prisma.role.findUnique({
          where: { companyId_name: { companyId: req.tenantId, name: cleanName } }
        });
        if (nameConflict) {
          return res.status(409).json({ error: `A role with name "${cleanName}" already exists.` });
        }
        updateData.name = cleanName;
      }
    }
    if (rank !== void 0) {
      const parsedRank = parseInt(String(rank), 10);
      if (isNaN(parsedRank) || parsedRank < 1) {
        return res.status(400).json({ error: "Rank must be a positive integer." });
      }
      if (!canManageTargetRank(req.user, parsedRank)) {
        return res.status(403).json({ error: "Forbidden: Cannot set a role rank at or above your own hierarchy rank." });
      }
      updateData.rank = parsedRank;
    }
    if (!callerUnrestricted && (isExecutive !== void 0 && Boolean(isExecutive) !== existing.isExecutive || canManageUsers !== void 0 && Boolean(canManageUsers) !== existing.canManageUsers || bypassPermissions !== void 0 && Boolean(bypassPermissions) !== existing.bypassPermissions || Boolean(isExecutive) || Boolean(canManageUsers) || Boolean(bypassPermissions))) {
      return res.status(403).json({
        error: "Forbidden: Only unrestricted administrators can modify executive, user-management, or permission-bypass privileges."
      });
    }
    if (isExecutive !== void 0) updateData.isExecutive = Boolean(isExecutive);
    if (canManageUsers !== void 0) updateData.canManageUsers = Boolean(canManageUsers);
    if (bypassPermissions !== void 0) updateData.bypassPermissions = Boolean(bypassPermissions);
    if (isActive !== void 0) updateData.isActive = Boolean(isActive);
    const updated = await prisma.role.update({
      where: { id },
      data: updateData
    });
    if (updateData.name && updateData.name !== existing.name) {
      await prisma.user.updateMany({
        where: { roleId: id, companyId: req.tenantId },
        data: { role: updateData.name }
      });
    }
    invalidateAuthCacheForCompany(req.tenantId);
    res.json(updated);
  } catch (error) {
    console.error("Failed to update role:", error);
    res.status(500).json({ error: "Failed to update role" });
  }
});
router22.delete("/:id", requireAuth, requireCanManageUsers, async (req, res) => {
  try {
    const { id } = req.params;
    const role = await prisma.role.findFirst({
      where: { id, companyId: req.tenantId, isSuperAdmin: false },
      include: {
        _count: {
          select: { users: { where: { deletedAt: null } } }
        }
      }
    });
    if (!role) {
      return res.status(404).json({ error: "Role not found" });
    }
    if (role.isSystemRole) {
      return res.status(400).json({ error: "Cannot delete a system role." });
    }
    if (!isUnrestrictedUser(req.user) && (role.bypassPermissions || role.isExecutive)) {
      return res.status(403).json({ error: "Forbidden: Cannot delete an executive or unrestricted role." });
    }
    if (!canManageTargetRank(req.user, role.rank)) {
      return res.status(403).json({ error: "Forbidden: Cannot delete a role at or above your hierarchy rank." });
    }
    if (role._count.users > 0) {
      return res.status(400).json({
        error: `Cannot delete role "${role.name}" because it has ${role._count.users} active assigned user(s).`
      });
    }
    await prisma.role.delete({ where: { id } });
    invalidateAuthCacheForCompany(req.tenantId);
    res.json({ message: `Role "${role.name}" removed successfully.` });
  } catch (error) {
    console.error("Failed to delete role:", error);
    res.status(500).json({ error: "Failed to delete role" });
  }
});
var roles_default = router22;

// server/routes/permissions.ts
import { Router as Router23 } from "express";
var router23 = Router23();
router23.use(requireTenantContext);
router23.get("/configurations", requireAuth, async (req, res) => {
  try {
    const configurations = await getConfigurations(req.tenantId);
    res.json(configurations);
  } catch (error) {
    if (error instanceof PermissionServiceError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Error fetching configurations:", error);
    res.status(500).json({ error: "Failed to fetch configurations" });
  }
});
router23.post("/configurations", requireAuth, requireUnrestricted, async (req, res) => {
  try {
    const { name, key } = req.body || {};
    const created = await createConfiguration(req.user, { name, key }, req.tenantId);
    res.status(201).json(created);
  } catch (error) {
    if (error instanceof PermissionServiceError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Error creating configuration:", error);
    res.status(500).json({ error: "Failed to create configuration" });
  }
});
router23.get("/users/:userId", requireAuth, async (req, res) => {
  try {
    const result = await getTargetUserPermissions(req.user, req.params.userId);
    res.json(result);
  } catch (error) {
    if (error instanceof PermissionServiceError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Error fetching user permissions:", error);
    res.status(500).json({ error: "Failed to fetch user permissions" });
  }
});
router23.put("/users/:userId", requireAuth, async (req, res) => {
  try {
    const body = req.body || {};
    let updates = [];
    if (Array.isArray(body.updates)) {
      updates = body.updates;
    } else if (typeof body.key === "string") {
      updates = [{ key: body.key, isEnabled: Boolean(body.isEnabled) }];
    } else {
      return res.status(400).json({ error: 'Invalid payload: provide "updates" array or { key, isEnabled }' });
    }
    const result = await updateUserPermissions(req.user, req.params.userId, updates);
    res.json(result);
  } catch (error) {
    if (error instanceof PermissionServiceError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error("Error updating user permissions:", error);
    res.status(500).json({ error: "Failed to update user permissions" });
  }
});
var permissions_default = router23;

// server/routes/leave.ts
init_prisma();
import { Router as Router24 } from "express";
init_authorizationService();
var router24 = Router24();
router24.use(requireTenantContext);
var LEAVE_TYPES = ["Annual Leave", "Sick Leave", "Personal Leave", "Unpaid Leave", "Other"];
var DAY_TYPES = ["Full day", "Half day"];
router24.get("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { status, scope, startDate, endDate, search, page, limit } = req.query;
    const isCEOorCTO = ctx.isExecutive || ctx.roleRank <= 2;
    const where = { companyId: req.tenantId };
    if (!isCEOorCTO || scope === "mine") {
      where.requestedBy = user.id;
    } else if (scope === "subordinates" || scope === "pending_review") {
      if (!ctx.isExecutive && ctx.roleRank > 2) {
        where.requestedBy = { in: ctx.allSubordinateIds.length > 0 ? ctx.allSubordinateIds : [] };
      }
    } else if (scope === "team" || scope === "availability") {
      if (!ctx.isExecutive && ctx.roleRank > 2) {
        const sharedIds = await getSharedProjectUserIds(ctx);
        const subordinateSet = /* @__PURE__ */ new Set([user.id, ...ctx.allSubordinateIds, ...sharedIds]);
        where.requestedBy = { in: Array.from(subordinateSet) };
      }
    } else {
    }
    if (status && typeof status === "string" && status !== "ALL") {
      where.status = status;
    } else if (scope === "pending_review") {
      where.status = "Pending";
    }
    if (startDate || endDate) {
      if (startDate) where.endDate = { gte: new Date(String(startDate)) };
      if (endDate) where.startDate = { lte: new Date(String(endDate)) };
    }
    if (search && typeof search === "string" && search.trim()) {
      const term = search.trim();
      where.OR = [
        { reason: { contains: term, mode: "insensitive" } },
        { leaveType: { contains: term, mode: "insensitive" } },
        { requester: { name: { contains: term, mode: "insensitive" } } }
      ];
    }
    const selectProjection = {
      id: true,
      requestedBy: true,
      startDate: true,
      endDate: true,
      dayType: true,
      leaveType: true,
      reason: true,
      status: true,
      reviewedBy: true,
      reviewedAt: true,
      reviewNote: true,
      createdAt: true,
      updatedAt: true,
      requester: {
        select: {
          id: true,
          name: true,
          role: true,
          department: true,
          avatarUrl: true,
          roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } }
        }
      },
      reviewer: {
        select: {
          id: true,
          name: true,
          role: true,
          roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } }
        }
      }
    };
    const isPaginated = page !== void 0 || limit !== void 0;
    const pageNum = Math.max(1, parseInt(String(page || "1"), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;
    const [total, requests] = await Promise.all([
      prisma.leaveRequest.count({ where }),
      prisma.leaveRequest.findMany({
        where,
        select: selectProjection,
        orderBy: { createdAt: "desc" },
        ...isPaginated ? { skip, take } : {}
      })
    ]);
    const sanitizedRequests = requests.filter((reqItem) => {
      const isSelf = reqItem.requestedBy === ctx.userId;
      const isSubordinate = ctx.allSubordinateIds.includes(reqItem.requestedBy);
      if (isSelf || isSubordinate || isCEOorCTO) {
        return true;
      }
      return reqItem.status === "Approved";
    }).map((reqItem) => {
      const isSelf = reqItem.requestedBy === ctx.userId;
      const isSubordinate = ctx.allSubordinateIds.includes(reqItem.requestedBy);
      const hasFullAccess = isSelf || isSubordinate || isCEOorCTO;
      if (!hasFullAccess) {
        return {
          ...reqItem,
          reason: null,
          // Sanitized for peer privacy
          reviewNote: null
        };
      }
      return reqItem;
    });
    res.setHeader("X-Total-Count", String(total));
    if (isPaginated) {
      const totalPages = Math.ceil(total / take) || 1;
      return res.json({
        leaveRequests: sanitizedRequests,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages
        }
      });
    }
    res.json(sanitizedRequests);
  } catch (error) {
    console.error("Failed to get leave requests:", error);
    res.status(500).json({ error: "Failed to retrieve leave requests" });
  }
});
router24.get("/approver", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const approver = await getLeaveApprover(user.id);
    res.json({ approver });
  } catch (error) {
    console.error("Failed to get designated approver:", error);
    res.status(500).json({ error: "Failed to resolve leave approver" });
  }
});
router24.get("/summary", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const now = /* @__PURE__ */ new Date();
    const companyId = req.tenantId;
    const [myLeaves, teamLeavesData] = await Promise.all([
      prisma.leaveRequest.findMany({
        where: { companyId, requestedBy: user.id },
        select: { status: true, startDate: true, endDate: true }
      }),
      ctx.isExecutive || ctx.allSubordinateIds.length > 0 ? (async () => {
        const subordinateIds = ctx.isExecutive ? (await prisma.user.findMany({ where: { companyId, deletedAt: null }, select: { id: true } })).map((u) => u.id).filter((id) => id !== user.id) : ctx.allSubordinateIds;
        const leaves = await prisma.leaveRequest.findMany({
          where: { companyId, requestedBy: { in: subordinateIds } },
          select: { status: true, startDate: true, endDate: true }
        });
        return { subordinateIds, leaves };
      })() : Promise.resolve(null)
    ]);
    const myApproved = myLeaves.filter((l) => l.status === "Approved");
    const myPending = myLeaves.filter((l) => l.status === "Pending");
    const currentlyOnLeave = myApproved.some(
      (l) => new Date(l.startDate) <= now && new Date(l.endDate) >= now
    );
    let teamSummary = null;
    if (teamLeavesData) {
      const { subordinateIds, leaves } = teamLeavesData;
      const teamPending = leaves.filter((l) => l.status === "Pending");
      const teamApproved = leaves.filter((l) => l.status === "Approved");
      const teamCurrentlyOnLeave = teamApproved.filter(
        (l) => new Date(l.startDate) <= now && new Date(l.endDate) >= now
      );
      teamSummary = {
        totalSubordinatesCount: subordinateIds.length,
        pendingApprovalsCount: teamPending.length,
        currentlyOnLeaveCount: teamCurrentlyOnLeave.length,
        totalApprovedLeavesCount: teamApproved.length
      };
    }
    res.json({
      mySummary: {
        totalSubmitted: myLeaves.length,
        pendingCount: myPending.length,
        approvedCount: myApproved.length,
        currentlyOnLeave
      },
      teamSummary,
      canApproveLeaves: ctx.isExecutive || ctx.allSubordinateIds.length > 0
    });
  } catch (error) {
    console.error("Failed to get leave summary:", error);
    res.status(500).json({ error: "Failed to retrieve leave summary" });
  }
});
router24.post("/", requireAuth, async (req, res) => {
  try {
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { startDate, endDate, dayType, leaveType, reason } = req.body;
    if (!startDate || !endDate || !leaveType) {
      return res.status(400).json({ error: "startDate, endDate, and leaveType are required." });
    }
    if (!LEAVE_TYPES.includes(leaveType)) {
      return res.status(400).json({ error: `Invalid leaveType. Must be one of: ${LEAVE_TYPES.join(", ")}` });
    }
    if (dayType && !DAY_TYPES.includes(dayType)) {
      return res.status(400).json({ error: `Invalid dayType. Must be 'Full day' or 'Half day'.` });
    }
    const start = new Date(startDate);
    const end = new Date(endDate);
    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      return res.status(400).json({ error: "Invalid date format." });
    }
    const startMs = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
    const endMs = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
    if (endMs < startMs) {
      return res.status(400).json({ error: "End date cannot be before start date." });
    }
    const companyId = req.tenantId;
    const overlapping = await prisma.leaveRequest.findFirst({
      where: {
        companyId,
        requestedBy: user.id,
        status: { in: ["Pending", "Approved"] },
        startDate: { lte: end },
        endDate: { gte: start }
      }
    });
    if (overlapping) {
      return res.status(400).json({
        error: `You already have a ${overlapping.status.toLowerCase()} leave request for overlapping dates (${new Date(overlapping.startDate).toLocaleDateString()} \u2013 ${new Date(overlapping.endDate).toLocaleDateString()}).`
      });
    }
    const isCEOUser = ctx.isExecutive && ctx.roleRank === 1;
    const approver = isCEOUser ? null : await getLeaveApprover(user.id);
    const leave = await prisma.leaveRequest.create({
      data: {
        companyId,
        requestedBy: user.id,
        startDate: start,
        endDate: end,
        dayType: dayType || "Full day",
        leaveType,
        reason: typeof reason === "string" && reason.trim() ? reason.trim() : null,
        status: isCEOUser ? "Approved" : "Pending",
        reviewedBy: isCEOUser ? user.id : null,
        reviewedAt: isCEOUser ? /* @__PURE__ */ new Date() : null,
        reviewNote: isCEOUser ? reason ? `CEO leave: ${reason}` : "CEO self-declared leave" : null
      },
      include: {
        requester: {
          select: {
            id: true,
            name: true,
            role: true,
            department: true,
            avatarUrl: true,
            roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } }
          }
        },
        reviewer: {
          select: {
            id: true,
            name: true,
            role: true,
            roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } }
          }
        }
      }
    });
    if (!isCEOUser && approver && approver.id !== user.id) {
      try {
        await prisma.notification.create({
          data: {
            companyId,
            userId: approver.id,
            title: "New Leave Request Pending Review",
            message: `${user.name} submitted a ${leaveType} request (${dayType || "Full day"}) for your review.`,
            type: "LEAVE_REQUEST",
            linkUrl: "/dashboard"
          }
        });
      } catch (notifErr) {
        console.error("Failed to create leave request notification:", notifErr);
      }
    }
    if (!isCEOUser) {
      try {
        await dispatchLeaveSubmissionEmails({
          leaveId: leave.id,
          requesterId: user.id,
          requesterName: user.name,
          requesterRole: leave.requester?.roleDefinition?.name || user.role,
          leaveType: leave.leaveType,
          dayType: leave.dayType,
          startDate: leave.startDate,
          endDate: leave.endDate,
          submissionDate: leave.createdAt,
          status: leave.status
        });
      } catch (emailErr) {
        console.error("[LeaveAPI] Failed to dispatch leave submission emails:", emailErr.message || emailErr);
      }
    }
    res.status(201).json({
      ...leave,
      designatedApprover: approver
    });
  } catch (error) {
    console.error("Failed to create leave request:", error);
    res.status(500).json({ error: "Failed to submit leave request" });
  }
});
router24.post("/:id/decide", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const { action, reviewNote } = req.body;
    let normalizedAction = (action || "").toUpperCase().trim().replace(/[\s-]+/g, "_");
    if (normalizedAction === "DECLINE" || normalizedAction === "DECLINED") normalizedAction = "REJECT";
    if (normalizedAction === "APPROVED") normalizedAction = "APPROVE";
    if (normalizedAction === "SENT_BACK") normalizedAction = "SEND_BACK";
    if (!["APPROVE", "SEND_BACK", "REJECT"].includes(normalizedAction)) {
      return res.status(400).json({ error: "action must be 'APPROVE', 'SEND_BACK', or 'REJECT'." });
    }
    const trimmedNote = typeof reviewNote === "string" ? reviewNote.trim() : "";
    if ((normalizedAction === "SEND_BACK" || normalizedAction === "REJECT") && !trimmedNote) {
      return res.status(400).json({ error: "A review note is required when sending back or declining a request." });
    }
    const leave = await prisma.leaveRequest.findFirst({
      where: { id, companyId: req.tenantId },
      include: {
        requester: {
          select: { id: true, name: true, role: true, department: true }
        }
      }
    });
    if (!leave) {
      return res.status(404).json({ error: "Leave request not found." });
    }
    const decisionAuth = canDecideLeaveRequest(ctx, leave);
    if (!decisionAuth.allowed) {
      return res.status(403).json({ error: decisionAuth.reason || "Forbidden: Insufficient approval authority." });
    }
    const statusMap = {
      APPROVE: "Approved",
      SEND_BACK: "Sent back",
      REJECT: "Declined"
    };
    const updatedStatus = statusMap[normalizedAction];
    const updated = await prisma.leaveRequest.update({
      where: { id },
      data: {
        status: updatedStatus,
        reviewNote: trimmedNote || (normalizedAction === "APPROVE" ? "Approved." : null),
        reviewedBy: user.id,
        reviewedAt: /* @__PURE__ */ new Date()
      },
      include: {
        requester: {
          select: {
            id: true,
            name: true,
            role: true,
            department: true,
            avatarUrl: true,
            roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } }
          }
        },
        reviewer: {
          select: {
            id: true,
            name: true,
            role: true,
            roleDefinition: { select: { id: true, name: true, rank: true, isExecutive: true } }
          }
        }
      }
    });
    try {
      await prisma.notification.create({
        data: {
          companyId: req.tenantId,
          userId: leave.requestedBy,
          title: `Leave Request ${updatedStatus}`,
          message: `Your ${leave.leaveType} request was ${updatedStatus.toLowerCase()} by ${user.name}.`,
          type: "LEAVE_DECISION",
          linkUrl: "/workload"
        }
      });
    } catch (notifErr) {
      console.error("Failed to create leave decision notification:", notifErr);
    }
    res.json(updated);
  } catch (error) {
    console.error("Failed to decide leave request:", error);
    res.status(500).json({ error: "Failed to process leave decision." });
  }
});
var handleWithdraw = async (req, res) => {
  try {
    const { id } = req.params;
    const user = req.user;
    const ctx = await getUserHierarchyContext(user.id);
    const leave = await prisma.leaveRequest.findFirst({
      where: { id, companyId: req.tenantId }
    });
    if (!leave) {
      return res.status(404).json({ error: "Leave request not found." });
    }
    if (!canWithdrawLeaveRequest(ctx, leave)) {
      if (leave.requestedBy !== user.id) {
        return res.status(403).json({ error: "You can only cancel or withdraw your own leave requests." });
      }
      return res.status(400).json({
        error: `Only pending requests can be withdrawn. This request is already '${leave.status}'.`
      });
    }
    await prisma.leaveRequest.delete({ where: { id } });
    res.json({ success: true, message: "Leave request successfully withdrawn." });
  } catch (error) {
    console.error("Failed to withdraw leave request:", error);
    res.status(500).json({ error: "Failed to withdraw leave request." });
  }
};
router24.post("/:id/withdraw", requireAuth, handleWithdraw);
router24.delete("/:id/withdraw", requireAuth, handleWithdraw);
router24.delete("/:id", requireAuth, handleWithdraw);
var leave_default = router24;

// server/routes/employeeCorner.ts
init_prisma();
import path5 from "path";
import { Router as Router25 } from "express";
import multer5 from "multer";
import { z as z5 } from "zod";

// server/services/externalHrAdapter.ts
function deriveMockEmployeeId(userId) {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) % 9e3;
  }
  const num = 100 + Math.abs(hash) % 900;
  return `EMP-${String(num).padStart(4, "0")}`;
}
async function fetchExternalEmployeeProfile(user) {
  const employeeId = deriveMockEmployeeId(user.id);
  const fullName = user.name && user.name.trim() || user.email.split("@")[0] || "Employee";
  return {
    fullName,
    profilePhotoUrl: user.avatarUrl || null,
    employeeId,
    officialEmail: user.email,
    contactNumber: user.phone || "Not Configured",
    address: "Not Configured",
    department: user.department || "Operations",
    designation: user.role || "Staff Member",
    reportingManager: "Reporting Lead",
    dateOfJoining: "2025-04-01",
    employmentType: "Full-Time",
    employmentStatus: "Active",
    officeLocation: "Head Office",
    isMockData: true,
    lastSyncedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
}

// server/utils/experienceLetterPdf.ts
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
function getBranding() {
  return {
    companyName: sanitizeWinAnsi(process.env.COMPANY_NAME || "PugArch Technology Pvt. Ltd."),
    companyAddress: sanitizeWinAnsi(process.env.COMPANY_ADDRESS || "Nagpur, Maharashtra, India"),
    signatoryName: sanitizeWinAnsi(process.env.SIGNATORY_NAME || "Authorized Signatory"),
    signatoryTitle: sanitizeWinAnsi(process.env.SIGNATORY_TITLE || "Director of Operations")
  };
}
function sanitizeWinAnsi(input) {
  if (!input) return "";
  return String(input).replace(/[\u2018\u2019\u201A]/g, "'").replace(/[\u201C\u201D\u201E]/g, '"').replace(/[\u2013\u2014\u2212]/g, "-").replace(/\u2026/g, "...").replace(/\u2022/g, "*").replace(/\u20B9/g, "INR ").replace(/[\u00A0\u2000-\u200B\uFEFF]/g, " ").replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/[^\x0A\x20-\x7E\xA0-\xFF]/g, "");
}
function formatDateReadable(value) {
  if (!value) return "N/A";
  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return "N/A";
  return sanitizeWinAnsi(
    dt.toLocaleDateString("en-US", {
      year: "numeric",
      month: "long",
      day: "numeric"
    })
  );
}
function drawWrappedText(page, text, options) {
  const { x, maxWidth, font, size, lineHeight, color = rgb(0.12, 0.12, 0.14) } = options;
  let currentY = options.y;
  const paragraphs = sanitizeWinAnsi(text).split("\n");
  for (const para of paragraphs) {
    const trimmed = para.trim();
    if (!trimmed) {
      currentY -= lineHeight * 0.6;
      continue;
    }
    const words = trimmed.split(/\s+/);
    let line = "";
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
        line = candidate;
      } else {
        if (line) {
          page.drawText(line, { x, y: currentY, size, font, color });
          currentY -= lineHeight;
        }
        line = word;
      }
    }
    if (line) {
      page.drawText(line, { x, y: currentY, size, font, color });
      currentY -= lineHeight;
    }
  }
  return currentY;
}
async function generateExperienceLetterPdf(record) {
  const branding = getBranding();
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]);
  const { width, height } = page.getSize();
  const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const marginX = 56;
  const contentWidth = width - marginX * 2;
  const darkInk = rgb(0.1, 0.11, 0.14);
  const mutedInk = rgb(0.38, 0.41, 0.46);
  const accentColor = rgb(0.24, 0.27, 0.72);
  const borderColor = rgb(0.84, 0.85, 0.88);
  let y = height - 60;
  page.drawText(branding.companyName, {
    x: marginX,
    y,
    size: 18,
    font: fontBold,
    color: darkInk
  });
  y -= 18;
  page.drawText(branding.companyAddress, {
    x: marginX,
    y,
    size: 10,
    font: fontRegular,
    color: mutedInk
  });
  y -= 16;
  page.drawLine({
    start: { x: marginX, y },
    end: { x: width - marginX, y },
    thickness: 1.5,
    color: accentColor
  });
  y -= 28;
  const issueDateStr = formatDateReadable(record.letterIssueDate || /* @__PURE__ */ new Date());
  const issueYear = new Date(record.letterIssueDate || Date.now()).getFullYear() || (/* @__PURE__ */ new Date()).getFullYear();
  const safeEmpId = sanitizeWinAnsi(record.employeeId || "EMP");
  const refText = `Ref: EXP/${safeEmpId}/${issueYear}`;
  page.drawText(refText, {
    x: marginX,
    y,
    size: 10,
    font: fontBold,
    color: darkInk
  });
  const dateLabel = `Date: ${issueDateStr}`;
  const dateWidth = fontRegular.widthOfTextAtSize(dateLabel, 10);
  page.drawText(dateLabel, {
    x: width - marginX - dateWidth,
    y,
    size: 10,
    font: fontRegular,
    color: darkInk
  });
  y -= 42;
  const heading = "TO WHOMSOEVER IT MAY CONCERN";
  const headingWidth = fontBold.widthOfTextAtSize(heading, 13);
  page.drawText(heading, {
    x: (width - headingWidth) / 2,
    y,
    size: 13,
    font: fontBold,
    color: darkInk
  });
  page.drawLine({
    start: { x: (width - headingWidth) / 2, y: y - 3 },
    end: { x: (width + headingWidth) / 2, y: y - 3 },
    thickness: 1,
    color: darkInk
  });
  y -= 38;
  const safeName = sanitizeWinAnsi(record.employeeName);
  const safeDesignation = sanitizeWinAnsi(record.designation);
  const safeDepartment = sanitizeWinAnsi(record.department);
  const dojStr = formatDateReadable(record.dateOfJoining);
  const lwdStr = record.lastWorkingDate ? formatDateReadable(record.lastWorkingDate) : null;
  const tenurePhrase = lwdStr ? `from ${dojStr} to ${lwdStr}.` : `since ${dojStr} and continues to be employed with the organization as of the date of this letter.`;
  const bodyParagraph1 = `This is to certify that ${safeName} (Employee ID: ${safeEmpId}) was employed with ${branding.companyName} in the capacity of ${safeDesignation} within the ${safeDepartment} department, ${tenurePhrase}`;
  y = drawWrappedText(page, bodyParagraph1, {
    x: marginX,
    y,
    maxWidth: contentWidth,
    font: fontRegular,
    size: 11,
    lineHeight: 18,
    color: darkInk
  });
  y -= 14;
  const bodyParagraph2 = `During their tenure with us, ${safeName} demonstrated professionalism, dedication, and strong competence in discharging their assigned responsibilities. Their conduct and performance were found to be satisfactory.`;
  y = drawWrappedText(page, bodyParagraph2, {
    x: marginX,
    y,
    maxWidth: contentWidth,
    font: fontRegular,
    size: 11,
    lineHeight: 18,
    color: darkInk
  });
  y -= 14;
  if (record.remarks && sanitizeWinAnsi(record.remarks).trim()) {
    const remarksText = `Additional Remarks: ${sanitizeWinAnsi(record.remarks).trim()}`;
    y = drawWrappedText(page, remarksText, {
      x: marginX,
      y,
      maxWidth: contentWidth,
      font: fontRegular,
      size: 10.5,
      lineHeight: 17,
      color: mutedInk
    });
    y -= 14;
  }
  const closingParagraph = `We wish ${safeName} every success in all future endeavors.`;
  y = drawWrappedText(page, closingParagraph, {
    x: marginX,
    y,
    maxWidth: contentWidth,
    font: fontRegular,
    size: 11,
    lineHeight: 18,
    color: darkInk
  });
  y = Math.min(y - 44, 240);
  page.drawText(`For ${branding.companyName}`, {
    x: marginX,
    y,
    size: 11,
    font: fontBold,
    color: darkInk
  });
  y -= 56;
  const sigLineY = y + 10;
  if (record.signatureImage) {
    try {
      const sigImg = record.signatureImage.mimeType === "image/png" ? await pdfDoc.embedPng(record.signatureImage.buffer) : await pdfDoc.embedJpg(record.signatureImage.buffer);
      const dims = sigImg.scaleToFit(150, 44);
      page.drawImage(sigImg, {
        x: marginX,
        y: sigLineY + 4,
        width: dims.width,
        height: dims.height
      });
    } catch (err) {
      console.warn("[ExperienceLetterPdf] Failed to embed signature image:", err);
    }
  }
  if (record.stampImage) {
    try {
      const stampImg = record.stampImage.mimeType === "image/png" ? await pdfDoc.embedPng(record.stampImage.buffer) : await pdfDoc.embedJpg(record.stampImage.buffer);
      const dims = stampImg.scaleToFit(95, 76);
      page.drawImage(stampImg, {
        x: marginX + 200,
        y: sigLineY - 24,
        width: dims.width,
        height: dims.height
      });
    } catch (err) {
      console.warn("[ExperienceLetterPdf] Failed to embed stamp image:", err);
    }
  }
  page.drawLine({
    start: { x: marginX, y: sigLineY },
    end: { x: marginX + 180, y: sigLineY },
    thickness: 0.75,
    color: borderColor
  });
  page.drawText(branding.signatoryName, {
    x: marginX,
    y: y - 4,
    size: 11,
    font: fontBold,
    color: darkInk
  });
  page.drawText(branding.signatoryTitle, {
    x: marginX,
    y: y - 20,
    size: 10,
    font: fontRegular,
    color: mutedInk
  });
  page.drawLine({
    start: { x: marginX, y: 58 },
    end: { x: width - marginX, y: 58 },
    thickness: 0.5,
    color: borderColor
  });
  page.drawText(
    sanitizeWinAnsi(`${branding.companyName} | System-generated Experience Letter (${refText})`),
    {
      x: marginX,
      y: 42,
      size: 8.5,
      font: fontRegular,
      color: mutedInk
    }
  );
  const bytes = await pdfDoc.save();
  return Buffer.from(bytes);
}

// server/routes/employeeCorner.ts
var router25 = Router25();
router25.use(requireTenantContext);
var MAX_EXPERIENCE_PDF_BYTES = Math.floor(4.5 * 1024 * 1024);
var upload3 = multer5({
  storage: multer5.memoryStorage(),
  limits: {
    fileSize: MAX_EXPERIENCE_PDF_BYTES
  }
});
var ALLOWED_STATUSES = ["NOT_ELIGIBLE", "PROCESSING", "AVAILABLE"];
var ALLOWED_SOURCE_TYPES = ["GENERATED", "UPLOADED"];
var ExperienceLetterUpsertSchema = z5.object({
  employeeName: z5.string().trim().min(1, "Employee name is required").max(120, "Employee name max 120 characters"),
  employeeId: z5.string().trim().min(1, "Employee ID is required").max(60, "Employee ID max 60 characters"),
  designation: z5.string().trim().min(1, "Designation is required").max(120, "Designation max 120 characters"),
  department: z5.string().trim().min(1, "Department is required").max(120, "Department max 120 characters"),
  dateOfJoining: z5.string().min(1, "Date of joining is required"),
  lastWorkingDate: z5.string().nullable().optional(),
  letterIssueDate: z5.string().nullable().optional(),
  status: z5.enum(ALLOWED_STATUSES),
  sourceType: z5.enum(ALLOWED_SOURCE_TYPES),
  remarks: z5.string().trim().max(1e3, "Remarks max 1000 characters").nullable().optional()
}).superRefine((data, ctx) => {
  const doj = new Date(data.dateOfJoining);
  if (Number.isNaN(doj.getTime())) {
    ctx.addIssue({
      code: z5.ZodIssueCode.custom,
      message: "Invalid date of joining",
      path: ["dateOfJoining"]
    });
  }
  if (data.lastWorkingDate) {
    const lwd = new Date(data.lastWorkingDate);
    if (Number.isNaN(lwd.getTime())) {
      ctx.addIssue({
        code: z5.ZodIssueCode.custom,
        message: "Invalid last working date",
        path: ["lastWorkingDate"]
      });
    } else if (!Number.isNaN(doj.getTime()) && lwd.getTime() < doj.getTime()) {
      ctx.addIssue({
        code: z5.ZodIssueCode.custom,
        message: "Last working date cannot be earlier than date of joining",
        path: ["lastWorkingDate"]
      });
    }
  }
  if (data.letterIssueDate) {
    const issue = new Date(data.letterIssueDate);
    if (Number.isNaN(issue.getTime())) {
      ctx.addIssue({
        code: z5.ZodIssueCode.custom,
        message: "Invalid letter issue date",
        path: ["letterIssueDate"]
      });
    }
  }
});
function sanitizePdfFileName(rawName, fallback = "document.pdf") {
  const base = path5.basename(String(rawName || fallback)).trim() || fallback;
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned.toLowerCase().endsWith(".pdf") ? cleaned : `${cleaned}.pdf`;
}
function isPdfBuffer(buffer) {
  if (!buffer || buffer.length < 5) return false;
  return buffer[0] === 37 && // %
  buffer[1] === 80 && // P
  buffer[2] === 68 && // D
  buffer[3] === 70 && // F
  buffer[4] === 45;
}
var SIGNATURE_CONFIG_KEY = "EXP_LETTER_SIGNATURE_KEY";
var STAMP_CONFIG_KEY = "EXP_LETTER_STAMP_KEY";
function detectImageMime(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer[0] === 137 && buffer[1] === 80 && buffer[2] === 78 && buffer[3] === 71) {
    return "image/png";
  }
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) {
    return "image/jpeg";
  }
  return null;
}
async function loadEmbeddedLetterAssets(companyId) {
  try {
    const configs = await prisma.configuration.findMany({
      where: { companyId, key: { in: [SIGNATURE_CONFIG_KEY, STAMP_CONFIG_KEY] } }
    });
    const sigKey = configs.find((c) => c.key === SIGNATURE_CONFIG_KEY)?.name;
    const stampKey = configs.find((c) => c.key === STAMP_CONFIG_KEY)?.name;
    const loadOne = async (key) => {
      if (!key) return null;
      try {
        const stored = await getFromS3(key);
        const mimeType = detectImageMime(stored.buffer);
        if (!mimeType) return null;
        return { buffer: stored.buffer, mimeType };
      } catch {
        return null;
      }
    };
    const [signatureImage, stampImage] = await Promise.all([loadOne(sigKey), loadOne(stampKey)]);
    return { signatureImage, stampImage };
  } catch {
    return { signatureImage: null, stampImage: null };
  }
}
function streamPdfResponse(res, buffer, fileName, inline) {
  const safeName = sanitizePdfFileName(fileName);
  const dispositionType = inline ? "inline" : "attachment";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", `${dispositionType}; filename="${safeName}"`);
  return res.send(buffer);
}
function sanitizeExperienceLetterRecord(record) {
  if (!record) return null;
  const { fileKey, ...rest } = record;
  return {
    ...rest,
    hasUploadedFile: Boolean(fileKey)
  };
}
function requireEmployeeCornerAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: "Unauthorized: Authentication required." });
  }
  if (!isUnrestrictedUser(req.user) && !req.user.canManageUsers) {
    return res.status(403).json({
      error: "Forbidden: You do not have permission to manage employee experience letters."
    });
  }
  return next();
}
async function resolveManagedTargetUser(req, res, targetUserId) {
  const targetUser = await prisma.user.findFirst({
    where: { id: targetUserId, companyId: req.tenantId },
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
      deletedAt: true,
      roleDefinition: {
        select: {
          rank: true,
          bypassPermissions: true
        }
      }
    }
  });
  if (!targetUser || targetUser.deletedAt !== null) {
    res.status(404).json({ error: "Target user not found." });
    return null;
  }
  const targetRank = targetUser.roleDefinition?.rank ?? 3;
  const actorUnrestricted = isUnrestrictedUser(req.user);
  if (!actorUnrestricted && (!canManageTargetRank(req.user, targetRank) || targetUser.roleDefinition?.bypassPermissions)) {
    res.status(403).json({
      error: "Forbidden: Insufficient hierarchy privileges to manage this employee."
    });
    return null;
  }
  return targetUser;
}
router25.get("/profile", requireAuth, async (req, res) => {
  try {
    const profile = await fetchExternalEmployeeProfile(req.user);
    return res.json(profile);
  } catch (error) {
    console.error("[EmployeeCorner] Failed to fetch profile:", error);
    return res.status(500).json({ error: "Failed to load employee profile." });
  }
});
router25.get("/experience-letter", requireAuth, async (req, res) => {
  try {
    const record = await prisma.experienceLetter.findFirst({
      where: { userId: req.user.id, companyId: req.tenantId }
    });
    if (!record) {
      return res.json({
        status: "NOT_ELIGIBLE",
        sourceType: "GENERATED",
        employeeName: req.user.name || "",
        employeeId: null,
        designation: null,
        department: null,
        dateOfJoining: null,
        lastWorkingDate: null,
        letterIssueDate: null,
        fileName: null,
        remarks: null
      });
    }
    return res.json(sanitizeExperienceLetterRecord(record));
  } catch (error) {
    console.error("[EmployeeCorner] Failed to load experience letter:", error);
    return res.status(500).json({ error: "Failed to load experience letter status." });
  }
});
router25.get("/experience-letter/pdf", requireAuth, async (req, res) => {
  try {
    const inline = req.query.inline === "true";
    const record = await prisma.experienceLetter.findFirst({
      where: { userId: req.user.id, companyId: req.tenantId }
    });
    if (!record || record.status !== "AVAILABLE") {
      return res.status(403).json({ error: "Experience letter is not available for download yet." });
    }
    const downloadName = record.fileName || `Experience_Letter_${record.employeeId}.pdf`;
    if (record.sourceType === "UPLOADED") {
      if (!record.fileKey) {
        return res.status(404).json({ error: "Uploaded experience letter file not found." });
      }
      try {
        const stored = await getFromS3(record.fileKey);
        return streamPdfResponse(res, stored.buffer, downloadName, inline);
      } catch {
        return res.status(404).json({ error: "Uploaded experience letter file could not be retrieved." });
      }
    }
    const assets = await loadEmbeddedLetterAssets(req.tenantId);
    const buffer = await generateExperienceLetterPdf({
      ...record,
      ...assets
    });
    return streamPdfResponse(res, buffer, downloadName, inline);
  } catch (error) {
    console.error("[EmployeeCorner] Failed to stream experience letter PDF:", error);
    return res.status(500).json({ error: "Failed to generate experience letter PDF." });
  }
});
router25.get(
  "/admin/experience-letters",
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req, res) => {
    try {
      const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
      const rawPage = Number.parseInt(String(req.query.page || "1"), 10);
      const rawLimit = Number.parseInt(String(req.query.limit || "20"), 10);
      const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
      const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 20;
      const skip = (page - 1) * limit;
      const where = {
        companyId: req.tenantId,
        deletedAt: null
      };
      if (search) {
        where.OR = [
          { name: { contains: search, mode: "insensitive" } },
          { email: { contains: search, mode: "insensitive" } },
          { department: { contains: search, mode: "insensitive" } },
          {
            experienceLetter: {
              is: {
                employeeId: { contains: search, mode: "insensitive" }
              }
            }
          }
        ];
      }
      const [total, users] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          orderBy: { name: "asc" },
          skip,
          take: limit,
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            department: true,
            experienceLetter: true
          }
        })
      ]);
      const items = users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        department: u.department,
        experienceLetter: sanitizeExperienceLetterRecord(u.experienceLetter)
      }));
      return res.json({
        items,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      });
    } catch (error) {
      console.error("[EmployeeCorner] Admin list experience letters failed:", error);
      return res.status(500).json({ error: "Failed to load experience letters." });
    }
  }
);
router25.put(
  "/admin/experience-letters/:userId",
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req, res) => {
    try {
      const { userId } = req.params;
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;
      const validation = ExperienceLetterUpsertSchema.safeParse(req.body);
      if (!validation.success) {
        return res.status(400).json({
          error: validation.error.issues[0]?.message || "Invalid experience letter input."
        });
      }
      const data = validation.data;
      const existing = await prisma.experienceLetter.findUnique({
        where: { userId }
      });
      if (data.sourceType === "UPLOADED" && data.status === "AVAILABLE" && !existing?.fileKey) {
        return res.status(400).json({
          error: "Upload a signed PDF before marking an uploaded letter as Available, or switch sourceType to GENERATED."
        });
      }
      let nextFileKey = existing?.fileKey ?? null;
      let nextFileName = existing?.fileName ?? null;
      if (data.sourceType === "GENERATED") {
        if (existing?.fileKey) {
          await deleteFromS3(existing.fileKey);
        }
        nextFileKey = null;
        nextFileName = sanitizePdfFileName(`Experience_Letter_${data.employeeId}.pdf`);
      } else if (!nextFileName) {
        nextFileName = sanitizePdfFileName(`Experience_Letter_${data.employeeId}.pdf`);
      }
      const saved = await prisma.experienceLetter.upsert({
        where: { userId },
        create: {
          companyId: req.tenantId,
          userId,
          employeeName: data.employeeName,
          employeeId: data.employeeId,
          designation: data.designation,
          department: data.department,
          dateOfJoining: new Date(data.dateOfJoining),
          lastWorkingDate: data.lastWorkingDate ? new Date(data.lastWorkingDate) : null,
          letterIssueDate: data.letterIssueDate ? new Date(data.letterIssueDate) : null,
          status: data.status,
          sourceType: data.sourceType,
          fileKey: nextFileKey,
          fileName: nextFileName,
          remarks: data.remarks || null,
          issuedById: req.user.id
        },
        update: {
          employeeName: data.employeeName,
          employeeId: data.employeeId,
          designation: data.designation,
          department: data.department,
          dateOfJoining: new Date(data.dateOfJoining),
          lastWorkingDate: data.lastWorkingDate ? new Date(data.lastWorkingDate) : null,
          letterIssueDate: data.letterIssueDate ? new Date(data.letterIssueDate) : null,
          status: data.status,
          sourceType: data.sourceType,
          fileKey: nextFileKey,
          fileName: nextFileName,
          remarks: data.remarks || null,
          issuedById: req.user.id
        }
      });
      return res.json(sanitizeExperienceLetterRecord(saved));
    } catch (error) {
      console.error("[EmployeeCorner] Admin upsert experience letter failed:", error);
      return res.status(500).json({ error: "Failed to save experience letter." });
    }
  }
);
router25.post(
  "/admin/experience-letters/:userId/upload",
  requireAuth,
  requireEmployeeCornerAdmin,
  fileUploadLimiter,
  upload3.single("file"),
  async (req, res) => {
    try {
      const { userId } = req.params;
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;
      const existing = await prisma.experienceLetter.findUnique({
        where: { userId }
      });
      if (!existing) {
        return res.status(400).json({
          error: "Save employee experience letter metadata before uploading a PDF."
        });
      }
      if (!req.file) {
        return res.status(400).json({ error: "A PDF file must be provided for upload." });
      }
      const ext = path5.extname(req.file.originalname || "").toLowerCase();
      if (ext !== ".pdf" || !isPdfBuffer(req.file.buffer)) {
        return res.status(400).json({
          error: "Invalid file: only genuine PDF documents (%PDF-) with a .pdf extension are allowed."
        });
      }
      let nextStatus = existing.status;
      if (typeof req.body?.status === "string" && req.body.status.trim()) {
        const candidateStatus = req.body.status.trim();
        if (!ALLOWED_STATUSES.includes(candidateStatus)) {
          return res.status(400).json({ error: "Invalid experience letter status." });
        }
        nextStatus = candidateStatus;
      }
      const safeFileName = sanitizePdfFileName(
        req.file.originalname || `Experience_Letter_${existing.employeeId}.pdf`
      );
      const storageKey = `tenants/${req.tenantId}/experience-letters/${userId}/${Date.now()}.pdf`;
      const s3Result = await uploadToS3({
        key: storageKey,
        body: req.file.buffer,
        contentType: "application/pdf"
      });
      if (existing.fileKey && existing.fileKey !== s3Result.s3Key) {
        await deleteFromS3(existing.fileKey);
      }
      const updated = await prisma.experienceLetter.update({
        where: { userId },
        data: {
          sourceType: "UPLOADED",
          fileKey: s3Result.s3Key,
          fileName: safeFileName,
          status: nextStatus,
          issuedById: req.user.id
        }
      });
      return res.json(sanitizeExperienceLetterRecord(updated));
    } catch (error) {
      console.error("[EmployeeCorner] Admin upload experience letter PDF failed:", error);
      return res.status(500).json({ error: "Failed to upload experience letter PDF." });
    }
  }
);
router25.get(
  "/admin/experience-letters/:userId/pdf",
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req, res) => {
    try {
      const { userId } = req.params;
      const inline = req.query.inline === "true";
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;
      const record = await prisma.experienceLetter.findUnique({
        where: { userId }
      });
      if (!record) {
        return res.status(404).json({ error: "Experience letter record not found for this employee." });
      }
      const downloadName = record.fileName || `Experience_Letter_${record.employeeId}.pdf`;
      if (record.sourceType === "UPLOADED") {
        if (!record.fileKey) {
          return res.status(404).json({ error: "No uploaded PDF file is stored for this employee." });
        }
        try {
          const stored = await getFromS3(record.fileKey);
          return streamPdfResponse(res, stored.buffer, downloadName, inline);
        } catch {
          return res.status(404).json({ error: "Uploaded experience letter file could not be retrieved." });
        }
      }
      const assets = await loadEmbeddedLetterAssets(req.tenantId);
      const buffer = await generateExperienceLetterPdf({
        ...record,
        ...assets
      });
      return streamPdfResponse(res, buffer, downloadName, inline);
    } catch (error) {
      console.error("[EmployeeCorner] Admin preview experience letter PDF failed:", error);
      return res.status(500).json({ error: "Failed to generate experience letter PDF preview." });
    }
  }
);
router25.delete(
  "/admin/experience-letters/:userId/pdf",
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req, res) => {
    try {
      const { userId } = req.params;
      const targetUser = await resolveManagedTargetUser(req, res, userId);
      if (!targetUser) return;
      const existing = await prisma.experienceLetter.findUnique({
        where: { userId }
      });
      if (!existing) {
        return res.status(404).json({ error: "Experience letter record not found." });
      }
      if (existing.fileKey) {
        await deleteFromS3(existing.fileKey);
      }
      const updated = await prisma.experienceLetter.update({
        where: { userId },
        data: {
          fileKey: null,
          sourceType: "GENERATED",
          fileName: sanitizePdfFileName(`Experience_Letter_${existing.employeeId}.pdf`),
          issuedById: req.user.id
        }
      });
      return res.json(sanitizeExperienceLetterRecord(updated));
    } catch (error) {
      console.error("[EmployeeCorner] Admin delete uploaded PDF failed:", error);
      return res.status(500).json({ error: "Failed to remove uploaded experience letter PDF." });
    }
  }
);
async function getAssetStatusPayload(companyId) {
  const configs = await prisma.configuration.findMany({
    where: { companyId, key: { in: [SIGNATURE_CONFIG_KEY, STAMP_CONFIG_KEY] } },
    select: { key: true }
  });
  const keys = new Set(configs.map((c) => c.key));
  return {
    hasSignature: keys.has(SIGNATURE_CONFIG_KEY),
    hasStamp: keys.has(STAMP_CONFIG_KEY)
  };
}
router25.get(
  "/admin/experience-letter-assets",
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req, res) => {
    try {
      return res.json(await getAssetStatusPayload(req.tenantId));
    } catch (error) {
      console.error("[EmployeeCorner] Failed to get signature/stamp status:", error);
      return res.status(500).json({ error: "Failed to load signature & stamp settings." });
    }
  }
);
router25.get(
  "/admin/experience-letter-assets/:assetType/image",
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req, res) => {
    try {
      const { assetType } = req.params;
      if (assetType !== "signature" && assetType !== "stamp") {
        return res.status(400).json({ error: "Invalid asset type." });
      }
      const configKey = assetType === "signature" ? SIGNATURE_CONFIG_KEY : STAMP_CONFIG_KEY;
      const config = await prisma.configuration.findUnique({
        where: { companyId_key: { companyId: req.tenantId, key: configKey } }
      });
      if (!config?.name) {
        return res.status(404).json({ error: "Asset not uploaded." });
      }
      const stored = await getFromS3(config.name);
      const mimeType = detectImageMime(stored.buffer) || "image/png";
      res.setHeader("Content-Type", mimeType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      return res.send(stored.buffer);
    } catch (error) {
      console.error("[EmployeeCorner] Failed to stream signature/stamp image:", error);
      return res.status(404).json({ error: "Asset image not found." });
    }
  }
);
router25.post(
  "/admin/experience-letter-assets/:assetType",
  requireAuth,
  requireEmployeeCornerAdmin,
  fileUploadLimiter,
  upload3.single("file"),
  async (req, res) => {
    try {
      const { assetType } = req.params;
      if (assetType !== "signature" && assetType !== "stamp") {
        return res.status(400).json({ error: "Invalid asset type. Expected signature or stamp." });
      }
      if (!req.file) {
        return res.status(400).json({ error: "An image file (PNG or JPG) must be provided." });
      }
      const ext = path5.extname(req.file.originalname || "").toLowerCase();
      const mimeType = detectImageMime(req.file.buffer);
      if (![".png", ".jpg", ".jpeg"].includes(ext) || !mimeType) {
        return res.status(400).json({
          error: "Invalid image: only genuine PNG or JPG/JPEG files are supported for PDF embedding."
        });
      }
      const companyId = req.tenantId;
      const configKey = assetType === "signature" ? SIGNATURE_CONFIG_KEY : STAMP_CONFIG_KEY;
      const existing = await prisma.configuration.findUnique({
        where: { companyId_key: { companyId, key: configKey } }
      });
      const fileExt = mimeType === "image/png" ? "png" : "jpg";
      const storageKey = `tenants/${companyId}/company-assets/${assetType}-${Date.now()}.${fileExt}`;
      const s3Result = await uploadToS3({
        key: storageKey,
        body: req.file.buffer,
        contentType: mimeType
      });
      if (existing?.name && existing.name !== s3Result.s3Key) {
        await deleteFromS3(existing.name);
      }
      await prisma.configuration.upsert({
        where: { companyId_key: { companyId, key: configKey } },
        create: { companyId, key: configKey, name: s3Result.s3Key },
        update: { name: s3Result.s3Key }
      });
      return res.json(await getAssetStatusPayload(companyId));
    } catch (error) {
      console.error("[EmployeeCorner] Failed to upload signature/stamp asset:", error);
      return res.status(500).json({ error: "Failed to upload image." });
    }
  }
);
router25.delete(
  "/admin/experience-letter-assets/:assetType",
  requireAuth,
  requireEmployeeCornerAdmin,
  async (req, res) => {
    try {
      const { assetType } = req.params;
      if (assetType !== "signature" && assetType !== "stamp") {
        return res.status(400).json({ error: "Invalid asset type." });
      }
      const companyId = req.tenantId;
      const configKey = assetType === "signature" ? SIGNATURE_CONFIG_KEY : STAMP_CONFIG_KEY;
      const existing = await prisma.configuration.findUnique({
        where: { companyId_key: { companyId, key: configKey } }
      });
      if (existing?.name) {
        await deleteFromS3(existing.name);
        await prisma.configuration.delete({
          where: { companyId_key: { companyId, key: configKey } }
        });
      }
      return res.json(await getAssetStatusPayload(companyId));
    } catch (error) {
      console.error("[EmployeeCorner] Failed to delete signature/stamp asset:", error);
      return res.status(500).json({ error: "Failed to remove image." });
    }
  }
);
var employeeCorner_default = router25;

// server/routes/attendance.ts
init_prisma();
import { Router as Router26 } from "express";

// server/services/hrmsClient.ts
var HrmsClientError = class extends Error {
  statusCode;
  constructor(statusCode, message) {
    super(message);
    this.name = "HrmsClientError";
    this.statusCode = statusCode;
  }
};
async function postHrmsApi(endpointPath, payload) {
  const rawBaseUrl = process.env.HRMS_API_BASE_URL || process.env.ATTENDANCE_API_URL || "";
  const rawToken = process.env.HRMS_SECURITY_TOKEN || process.env.ATTENDANCE_SECURITY_TOKEN || "";
  const baseUrl = rawBaseUrl.trim().replace(/\/+$/, "");
  const securityToken = rawToken.trim();
  if (!baseUrl || !securityToken) {
    throw new HrmsClientError(
      503,
      "HRMS API base URL or security token is not configured on the server."
    );
  }
  const normalizedPath = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  const targetUrl = baseUrl.endsWith(normalizedPath) ? baseUrl : `${baseUrl}${normalizedPath}`;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15e3);
  let upstreamRes;
  try {
    upstreamRes = await fetch(targetUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...payload,
        security_token: securityToken
      }),
      signal: controller.signal
    });
  } catch (err) {
    const isTimeout = err?.name === "AbortError";
    console.error("[HRMS Client] Request failed:", err?.message || err);
    throw new HrmsClientError(
      isTimeout ? 504 : 502,
      isTimeout ? "HRMS service timed out. Please try again." : "Unable to reach HRMS service."
    );
  } finally {
    clearTimeout(timeoutId);
  }
  const data = await upstreamRes.json().catch(() => null);
  if (!upstreamRes.ok || !data || data.success !== true) {
    const upstreamMsg = typeof data?.message === "string" && data.message || typeof data?.error === "string" && data.error || "Failed to fetch data from HRMS service.";
    throw new HrmsClientError(upstreamRes.ok ? 502 : upstreamRes.status, upstreamMsg);
  }
  return data;
}

// server/routes/attendance.ts
var router26 = Router26();
var ALLOWED_VIEW_OTHER_ROLES = /* @__PURE__ */ new Set(["HR", "CTO", "CEO"]);
function normalizeContact(phone) {
  if (!phone) return null;
  let digits = String(phone).replace(/\D/g, "");
  if (digits.length > 10 && digits.startsWith("91")) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith("0")) {
    digits = digits.slice(1);
  }
  return /^\d{10}$/.test(digits) ? digits : null;
}
function canViewOtherAttendance(user) {
  const roleName = (user.roleDefinition?.name || user.role || "").trim().toUpperCase();
  return ALLOWED_VIEW_OTHER_ROLES.has(roleName);
}
function getTodayIST() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: process.env.APP_TIMEZONE || "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(/* @__PURE__ */ new Date());
}
function isValidYmd(val) {
  return typeof val === "string" && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}
router26.get("/meta", async (req, res) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const companyId = req.tenantId;
    const selfRecord = await prisma.user.findFirst({
      where: { id: user.id, companyId, deletedAt: null },
      select: {
        id: true,
        phone: true,
        role: true,
        roleDefinition: { select: { name: true } }
      }
    });
    if (!selfRecord) {
      return res.status(404).json({ error: "User not found" });
    }
    const canViewOthers = canViewOtherAttendance(selfRecord);
    const selfHasPhone = Boolean(normalizeContact(selfRecord.phone));
    if (!canViewOthers) {
      return res.json({ canViewOthers: false, selfHasPhone });
    }
    const companyUsers = await prisma.user.findMany({
      where: { companyId, deletedAt: null },
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        role: true,
        department: true,
        phone: true,
        roleDefinition: { select: { name: true } }
      }
    });
    const employees = companyUsers.map((u) => ({
      id: u.id,
      name: u.name,
      role: u.roleDefinition?.name || u.role,
      department: u.department,
      hasPhone: Boolean(normalizeContact(u.phone))
    }));
    return res.json({ canViewOthers: true, selfHasPhone, employees });
  } catch (err) {
    console.error("[Attendance] Failed to load meta:", err);
    return res.status(500).json({ error: "Failed to load attendance metadata." });
  }
});
router26.post("/fetch", async (req, res) => {
  try {
    const user = req.user;
    if (!user) return res.status(401).json({ error: "Unauthorized" });
    const companyId = req.tenantId;
    const {
      mode = "self",
      targetUserId,
      from_date,
      to_date,
      status = "all",
      per_page = 50,
      page = 1
    } = req.body || {};
    const selfRecord = await prisma.user.findFirst({
      where: { id: user.id, companyId, deletedAt: null },
      select: {
        id: true,
        name: true,
        role: true,
        department: true,
        phone: true,
        roleDefinition: { select: { name: true } }
      }
    });
    if (!selfRecord) {
      return res.status(404).json({ error: "User not found" });
    }
    const canViewOthers = canViewOtherAttendance(selfRecord);
    const wantsOther = mode === "employee" && typeof targetUserId === "string" && targetUserId.trim() !== "" && targetUserId !== user.id || typeof targetUserId === "string" && targetUserId.trim() !== "" && targetUserId !== user.id;
    if (wantsOther && !canViewOthers) {
      return res.status(403).json({
        error: "Forbidden: Only HR, CTO, or CEO can view another employee\u2019s attendance."
      });
    }
    let targetUser = selfRecord;
    if (wantsOther) {
      const resolved = await prisma.user.findFirst({
        where: { id: String(targetUserId).trim(), companyId, deletedAt: null },
        select: {
          id: true,
          name: true,
          role: true,
          department: true,
          phone: true,
          roleDefinition: { select: { name: true } }
        }
      });
      if (!resolved) {
        return res.status(404).json({ error: "Target employee not found in this company." });
      }
      targetUser = resolved;
    }
    const contact = normalizeContact(targetUser.phone);
    if (!contact) {
      return res.status(400).json({
        error: targetUser.id === user.id ? "No valid 10-digit mobile number is linked to your profile." : `No valid 10-digit mobile number is linked for ${targetUser.name}.`
      });
    }
    const todayStr = getTodayIST();
    const resolvedFrom = isValidYmd(from_date) ? from_date.trim() : todayStr;
    const resolvedTo = isValidYmd(to_date) ? to_date.trim() : resolvedFrom;
    if (resolvedTo < resolvedFrom) {
      return res.status(400).json({ error: "to_date cannot be earlier than from_date." });
    }
    const parsedPerPage = Math.min(Math.max(1, Number(per_page) || 50), 100);
    const parsedPage = Math.max(1, Number(page) || 1);
    const resolvedStatus = typeof status === "string" && status.trim() ? status.trim() : "all";
    const upstream = await postHrmsApi("/api/v1/attendance/fetch", {
      contact,
      scope: "self",
      from_date: resolvedFrom,
      to_date: resolvedTo,
      status: resolvedStatus,
      per_page: parsedPerPage,
      page: parsedPage
    });
    const summary = upstream.summary || {};
    const pagination = upstream.pagination || {};
    const rawRows = Array.isArray(upstream.data) ? upstream.data : [];
    return res.json({
      targetUser: {
        id: targetUser.id,
        name: targetUser.name,
        role: targetUser.roleDefinition?.name || targetUser.role,
        department: targetUser.department
      },
      dateRange: upstream.date_range ?? {
        from_date: resolvedFrom,
        to_date: resolvedTo
      },
      summary: {
        totalRecords: Number(summary.total_records ?? 0),
        presentDays: Number(summary.present_days ?? 0),
        lateDays: Number(summary.late_days ?? 0),
        leaveDays: Number(summary.leave_days ?? 0),
        totalHours: Number(summary.total_hours ?? 0)
      },
      records: rawRows.map((row) => ({
        id: row.id,
        date: row.date,
        entryTime: row.entry_time ?? null,
        exitTime: row.exit_time ?? null,
        duration: row.duration ?? null,
        lateMinutes: Number(row.late_minutes ?? 0),
        inOutStatus: row.in_out_status ?? null,
        location: row.geo_name ?? null,
        userName: row.user_name ?? targetUser.name
      })),
      pagination: {
        currentPage: Number(pagination.current_page ?? parsedPage),
        perPage: Number(pagination.per_page ?? parsedPerPage),
        total: Number(pagination.total ?? rawRows.length),
        lastPage: Number(pagination.last_page ?? 1)
      }
    });
  } catch (err) {
    if (err instanceof HrmsClientError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error("[Attendance] Unexpected proxy error:", err?.message || err);
    return res.status(500).json({ error: "Failed to fetch attendance data." });
  }
});
var attendance_default = router26;

// server/routes/payslips.ts
init_prisma();
import { Router as Router27 } from "express";
var router27 = Router27();
function getCurrentMonthYearIST() {
  const now = /* @__PURE__ */ new Date();
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: process.env.APP_TIMEZONE || "Asia/Kolkata",
    year: "numeric",
    month: "2-digit"
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value || now.getFullYear());
  const month = Number(parts.find((p) => p.type === "month")?.value || now.getMonth() + 1);
  return { month, year };
}
function normalizePayslipItem(raw, fallbackCompanyName) {
  if (!raw || typeof raw !== "object") return null;
  return {
    source: raw.source ?? null,
    id: raw.id ?? null,
    ref_no: raw.ref_no ?? null,
    generated_date: raw.generated_date ?? null,
    user_id: raw.user_id ?? null,
    company_name: raw.company_name || fallbackCompanyName || null,
    company_subtitle: raw.company_subtitle ?? null,
    company_address: raw.company_address ?? null,
    company_phone: raw.company_phone ?? null,
    company_email: raw.company_email ?? null,
    employee: raw.employee ? {
      name: raw.employee.name ?? null,
      contact: raw.employee.contact ?? null,
      email: raw.employee.email ?? null,
      gen_id: raw.employee.gen_id ?? null,
      role_id: raw.employee.role_id ?? null,
      role_name: raw.employee.role_name ?? null,
      designation: raw.employee.designation ?? null,
      bank_name: raw.employee.bank_name ?? null,
      bank_account_no: raw.employee.bank_account_no ?? null,
      bank_ifsc: raw.employee.bank_ifsc ?? null,
      payment_mode: raw.employee.payment_mode ?? null
    } : null,
    period: raw.period ? {
      month: raw.period.month,
      year: raw.period.year,
      month_name: raw.period.month_name
    } : null,
    attendance_summary: raw.attendance_summary ?? null,
    earnings: raw.earnings ?? null,
    deductions: raw.deductions ?? null,
    net_salary: Number(raw.net_salary ?? 0),
    status: raw.status ?? null,
    payslip_token: raw.payslip_token ?? null,
    pdf_url: raw.pdf_url ?? null,
    ref_fields: {
      bank_name: raw.bank_name ?? raw.employee?.bank_name ?? null,
      bank_account_no: raw.bank_account_no ?? raw.employee?.bank_account_no ?? null,
      bank_ifsc: raw.bank_ifsc ?? raw.employee?.bank_ifsc ?? null,
      payment_mode: raw.payment_mode ?? raw.employee?.payment_mode ?? null
    }
  };
}
async function fetchSelfPayslipFromHrms(req) {
  const user = req.user;
  if (!user) throw new HrmsClientError(401, "Unauthorized");
  const companyId = req.tenantId;
  const selfRecord = await prisma.user.findFirst({
    where: { id: user.id, companyId, deletedAt: null },
    select: {
      id: true,
      name: true,
      phone: true,
      company: { select: { name: true } }
    }
  });
  if (!selfRecord) {
    throw new HrmsClientError(404, "User not found");
  }
  const contact = normalizeContact(selfRecord.phone);
  if (!contact) {
    throw new HrmsClientError(400, "No valid 10-digit mobile number is linked to your profile.");
  }
  const defaults = getCurrentMonthYearIST();
  const rawMonth = Number(req.body?.month ?? req.query?.month ?? defaults.month);
  const rawYear = Number(req.body?.year ?? req.query?.year ?? defaults.year);
  const month = Number.isInteger(rawMonth) && rawMonth >= 1 && rawMonth <= 12 ? rawMonth : defaults.month;
  const year = Number.isInteger(rawYear) && rawYear >= 2e3 && rawYear <= 2100 ? rawYear : defaults.year;
  const upstream = await postHrmsApi("/api/v1/payslip/fetch", {
    contact,
    scope: "self",
    month,
    year
  });
  const rows = Array.isArray(upstream?.data) ? upstream.data : [];
  if (rows.length === 0) {
    return { found: false, payslip: null, month, year };
  }
  const normalized = normalizePayslipItem(rows[0], selfRecord.company?.name);
  return { found: Boolean(normalized), payslip: normalized, month, year };
}
router27.post("/fetch", async (req, res) => {
  try {
    const result = await fetchSelfPayslipFromHrms(req);
    return res.json({ found: result.found, payslip: result.payslip });
  } catch (err) {
    if (err instanceof HrmsClientError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error("[Payslips] Failed to fetch payslip:", err?.message || err);
    return res.status(500).json({ error: "Failed to fetch salary payslip." });
  }
});
router27.post("/download", async (req, res) => {
  try {
    const result = await fetchSelfPayslipFromHrms(req);
    if (!result.found || !result.payslip) {
      return res.status(404).json({ error: "No salary payslip found for the selected period." });
    }
    const pdfUrl = result.payslip.pdf_url;
    if (typeof pdfUrl === "string" && /^https?:\/\//i.test(pdfUrl.trim())) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 15e3);
      try {
        const pdfRes = await fetch(pdfUrl.trim(), { signal: controller.signal });
        if (pdfRes.ok) {
          const arrayBuf = await pdfRes.arrayBuffer();
          const filename = `Payslip_${result.year}_${String(result.month).padStart(2, "0")}.pdf`;
          res.setHeader("Content-Type", "application/pdf");
          res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
          return res.send(Buffer.from(arrayBuf));
        }
      } catch (pdfErr) {
        console.error("[Payslips] Upstream PDF stream failed:", pdfErr?.message || pdfErr);
      } finally {
        clearTimeout(timeoutId);
      }
    }
    return res.json({
      mode: "print_client",
      payslip: result.payslip
    });
  } catch (err) {
    if (err instanceof HrmsClientError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error("[Payslips] Failed to download payslip:", err?.message || err);
    return res.status(500).json({ error: "Failed to download salary payslip." });
  }
});
var payslips_default = router27;

// server/routes/superAdmin.ts
init_prisma();
import { Router as Router28 } from "express";
import { z as z6 } from "zod";

// server/services/companyProvisioner.ts
async function provisionDefaultCompanyRoles(tx, companyId) {
  const adminRole = await tx.role.create({
    data: {
      companyId,
      name: "Company Admin",
      rank: 1,
      isSuperAdmin: false,
      isSystemRole: true,
      isExecutive: true,
      canManageUsers: true,
      bypassPermissions: true,
      autoAddToProjects: true,
      isActive: true
    }
  });
  const projectManagerRole = await tx.role.create({
    data: {
      companyId,
      name: "Project Manager",
      rank: 2,
      isSuperAdmin: false,
      isSystemRole: false,
      isExecutive: false,
      canManageUsers: false,
      bypassPermissions: false,
      autoAddToProjects: false,
      isActive: true
    }
  });
  const teamMemberRole = await tx.role.create({
    data: {
      companyId,
      name: "Team Member",
      rank: 3,
      isSuperAdmin: false,
      isSystemRole: false,
      isExecutive: false,
      canManageUsers: false,
      bypassPermissions: false,
      autoAddToProjects: false,
      isActive: true
    }
  });
  return {
    adminRole,
    roles: [adminRole, projectManagerRole, teamMemberRole]
  };
}

// server/routes/superAdmin.ts
var router28 = Router28();
router28.use(requireSuperAdmin);
var SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
var ALLOWED_COMPANY_STATUSES = ["ACTIVE", "SUSPENDED"];
function parsePositiveIntId(raw) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
var CreateCompanySchema = z6.object({
  name: z6.string().trim().min(2, "Company name must be at least 2 characters").max(120, "Company name max 120 characters"),
  slug: z6.string().trim().toLowerCase().min(2, "Slug must be at least 2 characters").max(80, "Slug max 80 characters").regex(SLUG_REGEX, "Slug must contain only lowercase letters, numbers, and hyphens"),
  contactEmail: z6.string().trim().optional().nullable(),
  contactPhone: z6.string().trim().optional().nullable(),
  address: z6.string().trim().max(500).optional().nullable(),
  maxUsers: z6.number().int().min(1).nullable().optional(),
  employeeCornerEnabled: z6.boolean().optional(),
  adminName: z6.string().trim().min(1, "Admin name is required").max(120),
  adminEmail: z6.string().trim().min(1, "Admin email is required"),
  adminPassword: z6.string().min(1, "Admin password is required"),
  adminPhone: z6.string().trim().optional().nullable()
});
var UpdateCompanySchema = z6.object({
  name: z6.string().trim().min(2).max(120).optional(),
  slug: z6.string().trim().toLowerCase().min(2).max(80).regex(SLUG_REGEX, "Slug must contain only lowercase letters, numbers, and hyphens").optional(),
  contactEmail: z6.string().trim().optional().nullable(),
  contactPhone: z6.string().trim().optional().nullable(),
  address: z6.string().trim().max(500).optional().nullable(),
  logoUrl: z6.string().trim().max(500).optional().nullable(),
  maxUsers: z6.number().int().min(1).nullable().optional(),
  status: z6.enum(ALLOWED_COMPANY_STATUSES).optional(),
  employeeCornerEnabled: z6.boolean().optional()
});
var CreateCompanyAdminSchema = z6.object({
  name: z6.string().trim().min(1, "Name is required").max(120),
  email: z6.string().trim().min(1, "Email is required"),
  password: z6.string().min(1, "Password is required"),
  phone: z6.string().trim().optional().nullable()
});
var ADMIN_SUMMARY_SELECT = {
  id: true,
  name: true,
  email: true,
  isSignupCompleted: true,
  createdAt: true,
  roleDefinition: {
    select: {
      id: true,
      name: true,
      isSystemRole: true
    }
  }
};
router28.get("/companies", async (req, res) => {
  try {
    const search = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const statusParam = typeof req.query.status === "string" ? req.query.status.trim().toUpperCase() : "";
    const rawPage = Number.parseInt(String(req.query.page || "1"), 10);
    const rawLimit = Number.parseInt(String(req.query.limit || "20"), 10);
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1;
    const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 20;
    const skip = (page - 1) * limit;
    const where = {};
    if (statusParam === "ACTIVE" || statusParam === "SUSPENDED") {
      where.status = statusParam;
    }
    if (search) {
      where.OR = [
        { name: { contains: search, mode: "insensitive" } },
        { slug: { contains: search, mode: "insensitive" } },
        { contactEmail: { contains: search, mode: "insensitive" } }
      ];
    }
    const [
      filteredTotal,
      companies,
      totalCompanies,
      activeCompanies,
      suspendedCompanies,
      totalUsers,
      totalProjects
    ] = await Promise.all([
      prisma.company.count({ where }),
      prisma.company.findMany({
        where,
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
        include: {
          _count: {
            select: {
              users: true,
              projects: true,
              roles: true
            }
          }
        }
      }),
      prisma.company.count(),
      prisma.company.count({ where: { status: "ACTIVE" } }),
      prisma.company.count({ where: { status: "SUSPENDED" } }),
      prisma.user.count({ where: { companyId: { not: null }, deletedAt: null } }),
      prisma.project.count()
    ]);
    return res.json({
      items: companies,
      total: filteredTotal,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(filteredTotal / limit)),
      summary: {
        totalCompanies,
        activeCompanies,
        suspendedCompanies,
        totalUsers,
        totalProjects
      }
    });
  } catch (error) {
    console.error("[SuperAdmin] List companies failed:", error);
    return res.status(500).json({ error: "Failed to load companies." });
  }
});
router28.post("/companies", async (req, res) => {
  try {
    const parsed = CreateCompanySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || "Invalid company onboarding payload."
      });
    }
    const data = parsed.data;
    if (data.contactEmail && !isValidEmail(data.contactEmail)) {
      return res.status(400).json({ error: "Invalid company contact email format." });
    }
    if (data.contactPhone && !isValidPhone(data.contactPhone)) {
      return res.status(400).json({ error: "Invalid company contact phone format." });
    }
    if (!isValidEmail(data.adminEmail)) {
      return res.status(400).json({ error: "Invalid admin email format." });
    }
    if (data.adminPhone && !isValidPhone(data.adminPhone)) {
      return res.status(400).json({ error: "Invalid admin phone format." });
    }
    const pwCheck = validatePassword(data.adminPassword);
    if (!pwCheck.isValid) {
      return res.status(400).json({
        error: pwCheck.errors[0] || "Admin password does not meet security requirements.",
        details: pwCheck.errors
      });
    }
    const normalizedAdminEmail = normalizeEmail(data.adminEmail);
    const normalizedAdminPhone = data.adminPhone ? normalizePhone(data.adminPhone) : null;
    const [existingSlug, existingEmail] = await Promise.all([
      prisma.company.findUnique({ where: { slug: data.slug }, select: { id: true } }),
      prisma.user.findUnique({ where: { email: normalizedAdminEmail }, select: { id: true } })
    ]);
    if (existingSlug) {
      return res.status(409).json({ error: "A company with this slug already exists." });
    }
    if (existingEmail) {
      return res.status(409).json({ error: "A user with this admin email already exists." });
    }
    const passwordHash = hashPassword(data.adminPassword);
    const result = await prisma.$transaction(async (tx) => {
      const company = await tx.company.create({
        data: {
          name: data.name,
          slug: data.slug,
          status: "ACTIVE",
          contactEmail: data.contactEmail ? normalizeEmail(data.contactEmail) : null,
          contactPhone: data.contactPhone ? normalizePhone(data.contactPhone) : null,
          address: data.address || null,
          maxUsers: data.maxUsers ?? null,
          employeeCornerEnabled: data.employeeCornerEnabled ?? true
        }
      });
      const { adminRole, roles } = await provisionDefaultCompanyRoles(tx, company.id);
      await ensureCompanyCanonicalPermissions(company.id, tx);
      const admin = await tx.user.create({
        data: {
          companyId: company.id,
          name: data.adminName,
          email: normalizedAdminEmail,
          phone: normalizedAdminPhone,
          password: passwordHash,
          role: adminRole.name,
          roleId: adminRole.id,
          isSignupCompleted: true
        },
        select: ADMIN_SUMMARY_SELECT
      });
      return { company, rolesCount: roles.length, admin };
    });
    return res.status(201).json(result);
  } catch (error) {
    if (error?.code === "P2002") {
      return res.status(409).json({ error: "Company slug or admin email already exists." });
    }
    console.error("[SuperAdmin] Create company failed:", error);
    return res.status(500).json({ error: "Failed to create company." });
  }
});
router28.get("/companies/:companyId", async (req, res) => {
  try {
    const companyId = parsePositiveIntId(req.params.companyId);
    if (companyId === null) {
      return res.status(400).json({ error: "Invalid company ID." });
    }
    const company = await prisma.company.findUnique({
      where: { id: companyId }
    });
    if (!company) {
      return res.status(404).json({ error: "Company not found." });
    }
    const [roles, totalUsers, admins, projectCount] = await Promise.all([
      prisma.role.findMany({
        where: { companyId, isSuperAdmin: false },
        orderBy: [{ rank: "asc" }, { name: "asc" }]
      }),
      prisma.user.count({ where: { companyId, deletedAt: null } }),
      prisma.user.findMany({
        where: {
          companyId,
          deletedAt: null,
          roleDefinition: {
            companyId,
            isSuperAdmin: false,
            canManageUsers: true
          }
        },
        orderBy: { createdAt: "desc" },
        select: ADMIN_SUMMARY_SELECT
      }),
      prisma.project.count({ where: { companyId } })
    ]);
    const counts = {
      users: totalUsers,
      projects: projectCount,
      roles: roles.length
    };
    return res.json({
      company: {
        ...company,
        _count: counts
      },
      _count: counts,
      roles,
      admins,
      projectCount
    });
  } catch (error) {
    console.error("[SuperAdmin] Get company details failed:", error);
    return res.status(500).json({ error: "Failed to load company details." });
  }
});
router28.patch("/companies/:companyId", async (req, res) => {
  try {
    const companyId = parsePositiveIntId(req.params.companyId);
    if (companyId === null) {
      return res.status(400).json({ error: "Invalid company ID." });
    }
    const parsed = UpdateCompanySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || "Invalid company update payload."
      });
    }
    const existing = await prisma.company.findUnique({
      where: { id: companyId }
    });
    if (!existing) {
      return res.status(404).json({ error: "Company not found." });
    }
    const data = parsed.data;
    if (data.contactEmail && !isValidEmail(data.contactEmail)) {
      return res.status(400).json({ error: "Invalid contact email format." });
    }
    if (data.contactPhone && !isValidPhone(data.contactPhone)) {
      return res.status(400).json({ error: "Invalid contact phone format." });
    }
    if (data.slug && data.slug !== existing.slug) {
      const slugConflict = await prisma.company.findUnique({
        where: { slug: data.slug },
        select: { id: true }
      });
      if (slugConflict) {
        return res.status(409).json({ error: "A company with this slug already exists." });
      }
    }
    const updatePayload = {};
    if (data.name !== void 0) updatePayload.name = data.name;
    if (data.slug !== void 0) updatePayload.slug = data.slug;
    if (data.contactEmail !== void 0) {
      updatePayload.contactEmail = data.contactEmail ? normalizeEmail(data.contactEmail) : null;
    }
    if (data.contactPhone !== void 0) {
      updatePayload.contactPhone = data.contactPhone ? normalizePhone(data.contactPhone) : null;
    }
    if (data.address !== void 0) updatePayload.address = data.address || null;
    if (data.logoUrl !== void 0) updatePayload.logoUrl = data.logoUrl || null;
    if (data.maxUsers !== void 0) updatePayload.maxUsers = data.maxUsers;
    if (data.status !== void 0) updatePayload.status = data.status;
    if (data.employeeCornerEnabled !== void 0) {
      updatePayload.employeeCornerEnabled = data.employeeCornerEnabled;
    }
    const updated = await prisma.company.update({
      where: { id: companyId },
      data: updatePayload
    });
    if (data.status === "SUSPENDED" && existing.status !== "SUSPENDED") {
      await removeCompanyPushSubscriptions(companyId);
    }
    if (data.status !== void 0 && data.status !== existing.status || data.employeeCornerEnabled !== void 0) {
      invalidateAuthCacheForCompany(companyId);
    }
    return res.json({ company: updated });
  } catch (error) {
    if (error?.code === "P2002") {
      return res.status(409).json({ error: "A company with this slug already exists." });
    }
    console.error("[SuperAdmin] Update company failed:", error);
    return res.status(500).json({ error: "Failed to update company." });
  }
});
router28.post("/companies/:companyId/admins", async (req, res) => {
  try {
    const companyId = parsePositiveIntId(req.params.companyId);
    if (companyId === null) {
      return res.status(400).json({ error: "Invalid company ID." });
    }
    const parsed = CreateCompanyAdminSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || "Invalid admin payload."
      });
    }
    const company = await prisma.company.findUnique({
      where: { id: companyId },
      select: { id: true }
    });
    if (!company) {
      return res.status(404).json({ error: "Company not found." });
    }
    const adminRole = await prisma.role.findFirst({
      where: {
        companyId,
        isSuperAdmin: false,
        canManageUsers: true,
        isActive: true
      },
      orderBy: { rank: "asc" }
    });
    if (!adminRole) {
      return res.status(400).json({
        error: "No active Company Admin role found for this company."
      });
    }
    const data = parsed.data;
    if (!isValidEmail(data.email)) {
      return res.status(400).json({ error: "Invalid email format." });
    }
    if (data.phone && !isValidPhone(data.phone)) {
      return res.status(400).json({ error: "Invalid phone format." });
    }
    const pwCheck = validatePassword(data.password);
    if (!pwCheck.isValid) {
      return res.status(400).json({
        error: pwCheck.errors[0] || "Password does not meet security requirements.",
        details: pwCheck.errors
      });
    }
    const normalizedEmail = normalizeEmail(data.email);
    const normalizedPhone = data.phone ? normalizePhone(data.phone) : null;
    const existingEmail = await prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true }
    });
    if (existingEmail) {
      return res.status(409).json({ error: "A user with this email already exists." });
    }
    if (normalizedPhone) {
      const existingPhone = await prisma.user.findUnique({
        where: {
          companyId_phone: {
            companyId,
            phone: normalizedPhone
          }
        },
        select: { id: true }
      });
      if (existingPhone) {
        return res.status(409).json({
          error: "A user with this phone number already exists in this company."
        });
      }
    }
    const admin = await prisma.user.create({
      data: {
        companyId,
        name: data.name,
        email: normalizedEmail,
        phone: normalizedPhone,
        password: hashPassword(data.password),
        role: adminRole.name,
        roleId: adminRole.id,
        isSignupCompleted: true
      },
      select: ADMIN_SUMMARY_SELECT
    });
    return res.status(201).json({ admin });
  } catch (error) {
    if (error?.code === "P2002") {
      return res.status(409).json({ error: "A user with this email or phone already exists." });
    }
    console.error("[SuperAdmin] Create company admin failed:", error);
    return res.status(500).json({ error: "Failed to create company admin." });
  }
});
var superAdmin_default = router28;

// server/services/reminderService.ts
init_prisma();
var isProcessing = false;
async function processDueReminders() {
  if (isProcessing) {
    return { processed: 0, emailsSent: 0 };
  }
  isProcessing = true;
  let processed = 0;
  let emailsSent = 0;
  try {
    const now = /* @__PURE__ */ new Date();
    const dueReminders = await prisma.reminder.findMany({
      where: {
        remindAt: { lte: now },
        triggeredAt: null,
        user: {
          deletedAt: null,
          company: { status: "ACTIVE" }
        }
      },
      take: 20,
      orderBy: { remindAt: "asc" },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            deletedAt: true,
            companyId: true,
            company: { select: { status: true } }
          }
        }
      }
    });
    for (const r of dueReminders) {
      if (!r.user || r.user.deletedAt !== null || r.user.company?.status !== "ACTIVE") {
        continue;
      }
      const claimed = await prisma.reminder.updateMany({
        where: { id: r.id, triggeredAt: null },
        data: { triggeredAt: /* @__PURE__ */ new Date() }
      });
      if (claimed.count !== 1) continue;
      processed++;
      if (r.user?.email && r.remindAt) {
        const sent = await sendReminderEmail({
          to: r.user.email,
          userName: r.user.name,
          title: r.title,
          description: r.description,
          remindAt: r.remindAt
        });
        if (sent) {
          await prisma.reminder.update({
            where: { id: r.id },
            data: { emailSentAt: /* @__PURE__ */ new Date() }
          });
          emailsSent++;
        }
      }
      try {
        emitToUser(r.userId, "reminder:due", {
          id: r.id,
          title: r.title,
          description: r.description,
          remindAt: r.remindAt
        });
      } catch (socketErr) {
        console.error("[ReminderService] Socket emit failed:", socketErr);
      }
    }
    return { processed, emailsSent };
  } finally {
    isProcessing = false;
  }
}

// server.ts
dotenv2.config({ path: path6.join(process.cwd(), "backend", ".env") });
dotenv2.config({ path: path6.join(process.cwd(), ".env") });
dotenv2.config();
var app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }
  })
);
var httpServer = http.createServer(app);
initSocket(httpServer);
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (isAllowedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Not allowed by CORS"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Cookie"]
  })
);
app.use("/api", (req, res, next) => {
  const method = req.method.toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    return next();
  }
  const cookieHeader = req.headers.cookie || "";
  const hasSessionCookie = /(?:^|;\s*)ff_session=/.test(cookieHeader) || /(?:^|;\s*)ff_user_id=/.test(cookieHeader);
  if (!hasSessionCookie) {
    return next();
  }
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : "";
  let candidateOrigin = originHeader;
  if (!candidateOrigin && typeof req.headers.referer === "string") {
    try {
      candidateOrigin = new URL(req.headers.referer).origin;
    } catch {
      candidateOrigin = "";
    }
  }
  if (!candidateOrigin || !isAllowedOrigin(candidateOrigin)) {
    return res.status(403).json({ error: "Forbidden: Cross-origin request blocked." });
  }
  return next();
});
app.use("/api", globalApiLimiter);
app.use((req, res, next) => {
  if (req.url.startsWith("/socket.io") && !res.headersSent) {
    const ioInstance = getIO();
    if (ioInstance) {
      ioInstance.engine.handleRequest(req, res);
      return;
    }
  }
  next();
});
app.use(express.json({ limit: "1mb" }));
app.get("/", (req, res) => {
  res.json({
    service: "Fern & Foley \u2014 Projects API",
    status: "ok",
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  });
});
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    service: "Fern & Foley \u2014 Projects API",
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  });
});
app.use(authenticate);
app.use("/api/auth", auth_default);
app.use("/api/super-admin", superAdmin_default);
app.post("/api/internal/process-reminders", async (req, res) => {
  const secret = process.env.CRON_SECRET;
  const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  const expectedHeader = secret ? `Bearer ${secret}` : "";
  const isAuthorized = Boolean(secret) && authHeader.length > 0 && crypto7.timingSafeEqual(
    crypto7.createHash("sha256").update(authHeader).digest(),
    crypto7.createHash("sha256").update(expectedHeader).digest()
  );
  if (!isAuthorized) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const result = await processDueReminders();
    return res.json(result);
  } catch (error) {
    console.error("[Internal] process-reminders failed:", error);
    return res.status(500).json({ error: "Failed to process reminders" });
  }
});
app.use("/api/projects", requireTenantContext, projects_default);
app.use("/api", requireTenantContext, phases_default);
app.use("/api/tasks", requireTenantContext, tasks_default);
app.post("/api/quality-checks/:id/toggle", requireTenantContext, (req, res, next) => {
  req.url = `/quality-checks/${req.params.id}/toggle`;
  tasks_default(req, res, next);
});
app.use("/api/issues", requireTenantContext, issues_default);
app.use("/api/risks", requireTenantContext, risks_default);
app.use("/api/milestones", requireTenantContext, milestones_default);
app.use("/api/alerts", requireTenantContext, alerts_default);
app.use("/api/workload", requireTenantContext, workload_default);
app.use("/api/calendar", requireTenantContext, calendar_default);
app.use("/api/users", requireTenantContext, users_default);
app.use("/api/roles", requireTenantContext, roles_default);
app.use("/api/permissions", requireTenantContext, permissions_default);
app.use("/api/notifications", requireTenantContext, notifications_default);
app.use("/api/push", requireTenantContext, push_default);
app.use("/api/calls", requireTenantContext, calls_default);
app.use("/api", requireTenantContext, chat_default);
app.use("/api/approvals", requireTenantContext, approvals_default);
app.use("/api/projects", requireTenantContext, baselines_default);
app.use("/api/projects", requireTenantContext, changelog_default);
app.use("/api/projects", requireTenantContext, budget_default);
app.use("/api/portfolio", requireTenantContext, portfolio_default);
app.use("/api", requireTenantContext, documents_default);
app.use("/api/leave", requireTenantContext, leave_default);
app.use("/api/employee-corner", requireTenantContext, requireEmployeeCornerEnabled, employeeCorner_default);
app.use("/api/attendance", requireTenantContext, attendance_default);
app.use("/api/payslips", requireTenantContext, payslips_default);
app.use((err, _req, res, _next) => {
  console.error("[Server Error]:", err);
  if (err?.message === "Not allowed by CORS") {
    return res.status(403).json({ error: "Forbidden: Origin not allowed by CORS policy." });
  }
  if (err instanceof multer6.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ error: "Uploaded file exceeds the maximum allowed size limit." });
    }
    return res.status(400).json({ error: err.message });
  }
  if (err?.type === "entity.parse.failed" || err instanceof SyntaxError && "body" in err) {
    return res.status(400).json({ error: "Invalid JSON request payload." });
  }
  const isProd = process.env.NODE_ENV === "production";
  return res.status(err?.status || 500).json({
    error: isProd ? "Internal server error" : err?.message || "Internal server error"
  });
});
if (!process.env.VERCEL && process.env.NODE_ENV !== "test") {
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 5e3;
  let reminderPoller = null;
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(
      `
  \u279C API Server running on: http://localhost:${PORT}
`
    );
    if (process.env.ENABLE_REMINDER_POLLER !== "false") {
      reminderPoller = setInterval(() => {
        processDueReminders().catch(console.error);
      }, 3e4);
    }
  });
  const stopPoller = () => {
    if (reminderPoller) {
      clearInterval(reminderPoller);
      reminderPoller = null;
    }
  };
  process.on("SIGINT", stopPoller);
  process.on("SIGTERM", stopPoller);
}
var server_default = app;
export {
  app,
  server_default as default,
  httpServer
};
//# sourceMappingURL=index.js.map
