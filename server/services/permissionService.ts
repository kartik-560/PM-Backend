import { prisma } from "../../lib/prisma.js";

export class PermissionServiceError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "PermissionServiceError";
    this.status = status;
  }
}

// Invalidator hook to avoid circular dependency with auth.ts
let authCacheInvalidator: ((userId: string) => void) | null = null;

export function registerAuthCacheInvalidator(
  fn: (userId: string) => void,
): void {
  authCacheInvalidator = fn;
}

export function invalidateUserAuthCache(userId: string): void {
  if (authCacheInvalidator && userId) {
    authCacheInvalidator(userId);
  }
}

/**
 * Safely parses permission JSON map from database
 */
export function parsePermissionMap(raw: unknown): Record<string, boolean> {
  if (!raw) return {};
  let parsed: unknown = raw;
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
  const result: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    if (typeof value === "boolean") {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Determines whether user has unrestricted administrative access via bypassPermissions flag
 */
export function isUnrestrictedUser(
  user: { bypassPermissions?: boolean | null } | null | undefined,
): boolean {
  return Boolean(user?.bypassPermissions);
}

export const CANONICAL_PERMISSIONS = [
  {
    key: "add_project",
    name: "Add Project",
    description: "Can create new projects in the workspace",
  },
  {
    key: "add_user",
    name: "Add User / Pre-Register",
    description: "Can pre-register and manage workspace users",
  },
  {
    key: "add_project_member",
    name: "Add Project Members",
    description: "Can add active users to projects they belong to",
  },
  {
    key: "assign_general_tasks",
    name: "Assign General Tasks to Others",
    description:
      "Allows creating and assigning standalone general tasks to any company member. Enabled by default for CEO & CTO.",
  },
  {
    key: "add_same_rank_user",
    name: "Add Same-Rank Users",
    description:
      "Allows pre-registering and bulk-importing new users at your own role rank (add-only; cannot edit, delete, change roles, or modify permissions of same-rank users).",
  },
  {
    key: "manage_company_reminders",
    name: "Manage Company Reminders",
    description:
      "Allows creating, editing, pausing, and testing scheduled broadcast reminders for company members.",
  },
] as const;

export function canManageCompanyReminders(
  user: {
    isSuperAdmin?: boolean | null;
    bypassPermissions?: boolean | null;
    roleRank?: number | null;
    rank?: number | null;
    permissions?: string[] | null;
    roleDefinition?: {
      rank?: number | null;
      isSuperAdmin?: boolean | null;
      bypassPermissions?: boolean | null;
    } | null;
  } | null | undefined,
  resolvedPermissions?: Record<string, boolean> | null,
): boolean {
  if (!user) return false;
  if (
    Boolean(
      user.isSuperAdmin ||
        user.bypassPermissions ||
        user.roleDefinition?.isSuperAdmin ||
        user.roleDefinition?.bypassPermissions,
    )
  ) {
    return true;
  }
  const rank =
    typeof user.roleRank === "number"
      ? user.roleRank
      : typeof user.rank === "number"
        ? user.rank
        : typeof user.roleDefinition?.rank === "number"
          ? user.roleDefinition.rank
          : 99;
  if (rank <= 2) return true;
  if (resolvedPermissions && typeof resolvedPermissions.manage_company_reminders === "boolean") {
    return resolvedPermissions.manage_company_reminders;
  }
  return Boolean(
    Array.isArray(user.permissions) &&
      user.permissions.includes("manage_company_reminders"),
  );
}

export function resolveCanAssignGeneralTasks(
  user: {
    role?: string | null;
    isSuperAdmin?: boolean | null;
    isExecutive?: boolean | null;
    bypassPermissions?: boolean | null;
    permissions?: string[] | null;
    roleDefinition?: {
      name?: string | null;
      isSuperAdmin?: boolean | null;
      isExecutive?: boolean | null;
      bypassPermissions?: boolean | null;
    } | null;
  } | null | undefined,
  permissionMap?: Record<string, boolean> | null,
): boolean {
  if (!user) return false;
  if (
    Boolean(
      user.isSuperAdmin ||
        user.bypassPermissions ||
        user.roleDefinition?.isSuperAdmin ||
        user.roleDefinition?.bypassPermissions,
    )
  ) {
    return true;
  }
  if (
    permissionMap &&
    typeof permissionMap.assign_general_tasks === "boolean"
  ) {
    return permissionMap.assign_general_tasks;
  }
  if (
    Array.isArray(user.permissions) &&
    user.permissions.includes("assign_general_tasks")
  ) {
    return true;
  }
  const roleName = String(user.role || user.roleDefinition?.name || "")
    .trim()
    .toLowerCase();
  return Boolean(
    user.isExecutive ||
      user.roleDefinition?.isExecutive ||
      roleName === "ceo" ||
      roleName === "cto",
  );
}

export function isExecutiveTaskAdmin(
  user: {
    role?: string | null;
    isSuperAdmin?: boolean | null;
    isExecutive?: boolean | null;
    bypassPermissions?: boolean | null;
    roleDefinition?: {
      name?: string | null;
      isSuperAdmin?: boolean | null;
      isExecutive?: boolean | null;
      bypassPermissions?: boolean | null;
    } | null;
  } | null | undefined,
): boolean {
  if (!user) return false;
  const roleName = String(user.role || user.roleDefinition?.name || "")
    .trim()
    .toLowerCase();
  return Boolean(
    user.isSuperAdmin ||
      user.bypassPermissions ||
      user.isExecutive ||
      user.roleDefinition?.isSuperAdmin ||
      user.roleDefinition?.bypassPermissions ||
      user.roleDefinition?.isExecutive ||
      roleName === "ceo",
  );
}

const INTERNAL_ASSET_CONFIG_KEYS = ["letter_signature_key", "letter_stamp_key"];
const syncedCompanyPermissions = new Set<number>();

export async function ensureCompanyCanonicalPermissions(
  companyId: number,
  dbClient: Pick<typeof prisma, "configuration"> = prisma,
): Promise<void> {
  if (!companyId) return;
  if (dbClient === prisma && syncedCompanyPermissions.has(companyId)) return;
  try {
    for (const perm of CANONICAL_PERMISSIONS) {
      await dbClient.configuration.upsert({
        where: { companyId_key: { companyId, key: perm.key } },
        update: {},
        create: { companyId, key: perm.key, name: perm.name },
      });
    }
    if (dbClient === prisma) {
      syncedCompanyPermissions.add(companyId);
    }
  } catch (err) {
    console.warn(
      "[PermissionService] Failed to ensure canonical permissions for company:",
      companyId,
      err,
    );
  }
}

/**
 * Retrieves all company-scoped configuration permission rows ordered by creation date
 */
export async function getConfigurations(
  companyId?: number,
): Promise<Array<{ id: string; name: string; key: string; createdAt: Date }>> {
  if (!companyId) return [];
  await ensureCompanyCanonicalPermissions(companyId);
  return prisma.configuration.findMany({
    where: {
      companyId,
      key: { notIn: INTERNAL_ASSET_CONFIG_KEYS },
    },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      key: true,
      createdAt: true,
    },
  });
}

/**
 * Creates a new company-scoped configuration entry (restricted to unrestricted users)
 */
export async function createConfiguration(
  actor: any,
  data: { name: string; key: string },
  companyId: number,
): Promise<{ id: string; name: string; key: string; createdAt: Date }> {
  if (!isUnrestrictedUser(actor)) {
    throw new PermissionServiceError(
      403,
      "Restricted to top-level executive role",
    );
  }

  if (!companyId) {
    throw new PermissionServiceError(400, "Company context is required");
  }

  const name = String(data?.name || "").trim();
  if (!name || name.length > 100) {
    throw new PermissionServiceError(
      400,
      "Configuration name is required (max 100 characters)",
    );
  }

  const rawKey = String(data?.key || "")
    .trim()
    .toLowerCase();
  const keyRegex = /^[a-z][a-z0-9_]{1,63}$/;
  if (!keyRegex.test(rawKey)) {
    throw new PermissionServiceError(
      400,
      "Invalid configuration key format. Must be 2-64 lowercase alphanumeric characters or underscores, starting with a letter.",
    );
  }

  const existing = await prisma.configuration.findFirst({
    where: {
      companyId,
      key: rawKey,
    },
  });
  if (existing) {
    throw new PermissionServiceError(409, "Configuration key already exists");
  }

  const created = await prisma.configuration.create({
    data: {
      companyId,
      name,
      key: rawKey,
    },
    select: {
      id: true,
      name: true,
      key: true,
      createdAt: true,
    },
  });

  return created;
}

/**
 * Retrieves active permission keys for a given user that exist in configuration
 */
export async function getUserPermissionKeys(userId: string): Promise<string[]> {
  if (!userId) return [];
  const [userRow, permissionRow] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: {
        companyId: true,
        role: true,
        roleDefinition: {
          select: {
            name: true,
            rank: true,
            isExecutive: true,
            isSuperAdmin: true,
            bypassPermissions: true,
          },
        },
      },
    }),
    prisma.permission.findUnique({
      where: { userId },
      select: { permissions: true },
    }),
  ]);

  if (!userRow?.companyId) return [];
  await ensureCompanyCanonicalPermissions(userRow.companyId);

  const configRows = await prisma.configuration.findMany({
    where: {
      companyId: userRow.companyId,
      key: { notIn: INTERNAL_ASSET_CONFIG_KEYS },
    },
    select: { key: true },
  });

  const map = parsePermissionMap(permissionRow?.permissions);
  const validKeySet = new Set(configRows.map((c) => c.key));

  const keys = Object.keys(map).filter(
    (key) => validKeySet.has(key) && map[key] === true,
  );

  if (
    validKeySet.has("assign_general_tasks") &&
    map.assign_general_tasks === undefined &&
    resolveCanAssignGeneralTasks(userRow, map)
  ) {
    keys.push("assign_general_tasks");
  }

  if (
    validKeySet.has("add_same_rank_user") &&
    map.add_same_rank_user === undefined &&
    Boolean(
      userRow.roleDefinition?.isSuperAdmin ||
        userRow.roleDefinition?.bypassPermissions ||
        (typeof userRow.roleDefinition?.rank === "number" &&
          userRow.roleDefinition.rank <= 1),
    )
  ) {
    keys.push("add_same_rank_user");
  }

  if (
    validKeySet.has("manage_company_reminders") &&
    map.manage_company_reminders === undefined &&
    canManageCompanyReminders(userRow, map)
  ) {
    keys.push("manage_company_reminders");
  }

  return keys;
}

/**
 * Evaluates whether a user has a specific permission key
 */
export async function hasPermission(user: any, key: string): Promise<boolean> {
  if (!user) return false;
  if (isUnrestrictedUser(user) || user.isSuperAdmin || user.roleRank <= 1) {
    return true;
  }
  if (Array.isArray(user.permissions)) {
    return user.permissions.includes(key);
  }
  if (user.id) {
    const keys = await getUserPermissionKeys(user.id);
    return keys.includes(key);
  }
  return false;
}

/**
 * Evaluates whether an actor can add (pre-register / bulk-import) a user at targetRank.
 * Respects `add_same_rank_user` (add-only) without granting edit/delete/permission access.
 */
export async function canAddTargetRank(
  actor: any,
  targetRank: number,
): Promise<boolean> {
  if (!actor) return false;
  if (isUnrestrictedUser(actor) || actor.isSuperAdmin || actor.roleRank <= 1) {
    return true;
  }
  const hasSameRank = await hasPermission(actor, "add_same_rank_user");
  if (hasSameRank) {
    return targetRank >= actor.roleRank;
  }
  return targetRank > actor.roleRank;
}

/**
 * Single consistent delegation check:
 * Actor can grant/revoke permission key `key` if they are unrestricted/rank 1 OR hold `key`.
 */
export async function canDelegatePermissionKey(
  actor: any,
  key: string,
): Promise<boolean> {
  if (!actor) return false;
  if (isUnrestrictedUser(actor) || actor.isSuperAdmin || actor.roleRank <= 1) {
    return true;
  }
  if (key === "assign_general_tasks") {
    return resolveCanAssignGeneralTasks(actor);
  }
  if (key === "manage_company_reminders") {
    return canManageCompanyReminders(actor);
  }
  return hasPermission(actor, key);
}

/**
 * Evaluates whether an actor can manage users with a given hierarchy rank:
 * - Unrestricted users can manage same rank or below (>=)
 * - Standard users can only manage strictly below (>)
 */
export function canManageTargetRank(
  actor: { roleRank: number; bypassPermissions?: boolean },
  targetRank: number,
): boolean {
  if (isUnrestrictedUser(actor)) {
    return targetRank >= actor.roleRank;
  }
  return targetRank > actor.roleRank;
}

/**
 * Evaluates whether an actor has access to user management
 */
export async function canAccessUserManagement(actor: any): Promise<boolean> {
  if (!actor) return false;
  if (isUnrestrictedUser(actor)) return true;
  return hasPermission(actor, "add_user");
}

export interface PermissionItem {
  key: string;
  name: string;
  isEnabled: boolean;
  canToggle: boolean;
}

export interface TargetUserPermissionsResponse {
  targetUserId: string;
  isUnrestricted: boolean;
  permissions: PermissionItem[];
}

/**
 * Fetches target user permissions and computes toggle ability for actor
 */
export async function getTargetUserPermissions(
  actor: any,
  targetUserId: string,
): Promise<TargetUserPermissionsResponse> {
  const hasUserMgmtAccess = await canAccessUserManagement(actor);
  if (!hasUserMgmtAccess) {
    throw new PermissionServiceError(
      403,
      "Forbidden: Insufficient permissions to view or manage users",
    );
  }

  const targetUser = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: { roleDefinition: true },
  });
  if (
    !targetUser ||
    !actor?.companyId ||
    targetUser.companyId !== actor.companyId ||
    targetUser.deletedAt !== null
  ) {
    throw new PermissionServiceError(404, "Target user not found");
  }

  const targetRank = targetUser.roleDefinition?.rank ?? 4;
  const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);

  if (!canManageTargetRank(actor, targetRank)) {
    throw new PermissionServiceError(
      403,
      "Forbidden: You cannot view or manage permissions of users at or above your hierarchy rank",
    );
  }

  await ensureCompanyCanonicalPermissions(targetUser.companyId);

  const [configs, targetPermissionRow] = await Promise.all([
    prisma.configuration.findMany({
      where: {
        companyId: targetUser.companyId,
        key: { notIn: INTERNAL_ASSET_CONFIG_KEYS },
      },
      orderBy: { createdAt: "asc" },
      select: { key: true, name: true },
    }),
    prisma.permission.findUnique({
      where: { userId: targetUserId },
      select: { permissions: true },
    }),
  ]);

  const map = parsePermissionMap(targetPermissionRow?.permissions);

  const permissions: PermissionItem[] = await Promise.all(
    configs.map(async (config) => {
      const isEnabled = targetBypass
        ? true
        : config.key === "assign_general_tasks"
          ? resolveCanAssignGeneralTasks(targetUser, map)
          : config.key === "add_same_rank_user"
            ? typeof map.add_same_rank_user === "boolean"
              ? map.add_same_rank_user
              : targetRank <= 1
            : config.key === "manage_company_reminders"
              ? canManageCompanyReminders(targetUser, map)
              : Boolean(map[config.key]);
      const actorHasKey = await canDelegatePermissionKey(actor, config.key);
      const canToggle =
        !targetBypass && actor.id !== targetUserId && actorHasKey;
      return {
        key: config.key,
        name: config.name,
        isEnabled,
        canToggle,
      };
    }),
  );

  return {
    targetUserId,
    isUnrestricted: targetBypass,
    permissions,
  };
}

/**
 * Updates target user permissions with anti-escalation and hierarchy rank checks
 */
export async function updateUserPermissions(
  actor: any,
  targetUserId: string,
  rawUpdates: Array<{ key: string; isEnabled: boolean }>,
): Promise<TargetUserPermissionsResponse> {
  if (!Array.isArray(rawUpdates) || rawUpdates.length === 0) {
    throw new PermissionServiceError(400, "No permission updates provided");
  }

  if (actor.id === targetUserId) {
    throw new PermissionServiceError(
      403,
      "Forbidden: You cannot modify your own permissions",
    );
  }

  const hasUserMgmtAccess = await canAccessUserManagement(actor);
  if (!hasUserMgmtAccess) {
    throw new PermissionServiceError(
      403,
      "Forbidden: Insufficient permissions to manage users",
    );
  }

  const targetUser = await prisma.user.findUnique({
    where: { id: targetUserId },
    include: { roleDefinition: true },
  });
  if (
    !targetUser ||
    !actor?.companyId ||
    targetUser.companyId !== actor.companyId ||
    targetUser.deletedAt !== null
  ) {
    throw new PermissionServiceError(404, "Target user not found");
  }

  const targetRank = targetUser.roleDefinition?.rank ?? 4;
  const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);

  if (targetBypass) {
    throw new PermissionServiceError(
      403,
      "Forbidden: Permissions cannot be modified for unrestricted users",
    );
  }

  if (!canManageTargetRank(actor, targetRank)) {
    throw new PermissionServiceError(
      403,
      "Forbidden: You cannot modify permissions of users at or above your hierarchy rank",
    );
  }

  // Validate all keys exist in company configuration
  await ensureCompanyCanonicalPermissions(targetUser.companyId);
  const validConfigs = await prisma.configuration.findMany({
    where: {
      companyId: targetUser.companyId,
      key: { notIn: INTERNAL_ASSET_CONFIG_KEYS },
    },
    select: { key: true },
  });
  const validKeySet = new Set(validConfigs.map((c) => c.key));

  for (const update of rawUpdates) {
    if (!validKeySet.has(update.key)) {
      throw new PermissionServiceError(
        400,
        `Unknown configuration key: "${update.key}"`,
      );
    }
  }

  // Anti-escalation check: Actor must possess every permission they attempt to grant or revoke
  if (!isUnrestrictedUser(actor) && !actor.isSuperAdmin && actor.roleRank > 1) {
    for (const update of rawUpdates) {
      const actorHasKey = await canDelegatePermissionKey(actor, update.key);
      if (!actorHasKey) {
        throw new PermissionServiceError(
          403,
          `Forbidden: Cannot assign or revoke permission "${update.key}" which you do not possess`,
        );
      }
    }
  }

  // Perform atomic read-merge-write inside transaction
  await prisma.$transaction(async (tx) => {
    const existingRow = await tx.permission.findUnique({
      where: { userId: targetUserId },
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
        updatedById: actor.id,
      },
      update: {
        permissions: currentMap,
        updatedById: actor.id,
      },
    });
  });

  // Invalidate cache for the target user
  invalidateUserAuthCache(targetUserId);

  // Return refreshed state
  return getTargetUserPermissions(actor, targetUserId);
}

/**
 * Query all User IDs where roleDefinition: { is: { autoAddToProjects: true, isActive: true } }
 * and insert ProjectMembership rows with role 'Member' using skipDuplicates: true.
 */
export async function addAutoJoinRoleUsersToProject(
  tx: any,
  projectId: string,
  companyId?: number,
): Promise<void> {
  if (!projectId) return;

  let resolvedCompanyId = companyId;
  if (!resolvedCompanyId) {
    const project = await tx.project.findUnique({
      where: { id: projectId },
      select: { companyId: true },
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
          isActive: true,
        },
      },
    },
    select: { id: true },
  });

  if (users.length > 0) {
    await tx.projectMembership.createMany({
      data: users.map((u: { id: string }) => ({
        projectId,
        userId: u.id,
        role: "Member",
      })),
      skipDuplicates: true,
    });
  }
}

/**
 * Query all Project IDs in the user's company and insert ProjectMembership rows with role 'Member'
 * for the specified user using skipDuplicates: true.
 */
export async function addUserToAllExistingProjects(
  userId: string,
  companyId?: number,
): Promise<void> {
  if (!userId) return;

  let resolvedCompanyId = companyId;
  if (!resolvedCompanyId) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { companyId: true },
    });
    resolvedCompanyId = user?.companyId ?? undefined;
  }
  if (!resolvedCompanyId) return;

  const projects = await prisma.project.findMany({
    where: { companyId: resolvedCompanyId },
    select: { id: true },
  });

  if (projects.length > 0) {
    await prisma.projectMembership.createMany({
      data: projects.map((p) => ({
        projectId: p.id,
        userId,
        role: "Member",
      })),
      skipDuplicates: true,
    });
  }
}
