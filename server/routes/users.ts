import { Router, Response } from 'express';
import multer from 'multer';
import path from 'path';
import ExcelJS from 'exceljs';
import { prisma } from '../../lib/prisma.js';
import { removeUserPushSubscriptions } from '../services/pushService.js';
import {
  AuthRequest,
  requireAuth,
  requireCanManageUsers,
  requirePermission,
  normalizeEmail,
  normalizePhone,
  isValidEmail,
  isValidPhone,
  invalidateAuthUserCache,
} from '../auth.js';
import {
  canManageTargetRank,
  canAddTargetRank,
  canAccessUserManagement,
  hasPermission,
  isUnrestrictedUser,
  getTargetUserPermissions,
  addUserToAllExistingProjects,
} from '../services/permissionService.js';
import {
  getUserHierarchyContext,
  getVisibleDirectoryUserIds,
  clearUserHierarchyCache,
} from '../services/authorizationService.js';
import { sendPreRegistrationEmail, resolvePortalUrl } from '../services/emailService.js';
import {
  BulkImportError,
  MAX_BULK_IMPORT_FILE_BYTES,
  parseAndValidateBulkUsers,
} from '../utils/bulkUserImport.js';
import { inviteBulkLimiter } from '../utils/rateLimiters.js';
import { requireTenantContext } from '../middleware/tenant.js';

const router = Router();
router.use(requireTenantContext);

class SeatLimitError extends Error {
  status: number;
  constructor(message: string) {
    super(message);
    this.status = 403;
  }
}

async function assertCompanySeatCapacity(
  tx: any,
  companyId: number,
  slotsNeeded: number
): Promise<{ maxUsers: number | null; activeCount: number }> {
  const locked = await tx.$queryRaw<Array<{ id: string; maxUsers: number | null }>>`
    SELECT id, "maxUsers" FROM "Company" WHERE id = ${companyId} FOR UPDATE
  `;
  const companyRow = locked?.[0];
  const activeCount = await tx.user.count({
    where: { companyId, deletedAt: null },
  });
  const maxUsers = companyRow?.maxUsers ?? null;
  if (maxUsers !== null && maxUsers !== undefined && activeCount + slotsNeeded > maxUsers) {
    throw new SeatLimitError(`Seat limit reached (${maxUsers} users max for your company).`);
  }
  return { maxUsers, activeCount };
}

function sanitizeSpreadsheetCell(val: string): string {
  const str = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}

function sanitizeUser<T extends Record<string, any>>(user: T): Omit<
  T,
  'password' | 'resetToken' | 'resetTokenExpiry' | 'verificationCode' | 'verificationExpiry'
> {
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

const bulkUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BULK_IMPORT_FILE_BYTES },
});
const ALLOWED_BULK_EXTENSIONS = new Set(['.xlsx', '.csv']);

/**
 * GET /api/users/summary
 * Returns fast high-level user metrics without loading all user rows.
 * Accessible to executive and management roles.
 */
router.get('/summary', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const hasMgmtAccess = await canAccessUserManagement(user);

    if (!ctx.isExecutive && ctx.roleRank > 2 && !hasMgmtAccess) {
      return res.status(403).json({ error: 'Forbidden: Insufficient privileges to view user summary metrics.' });
    }

    const companyId = req.tenantId!;
    const [totalUsers, activeUsers, pendingUsers, deletedUsers, departmentGroups, companyRecord] = await Promise.all([
      prisma.user.count({ where: { companyId, deletedAt: null } }),
      prisma.user.count({ where: { companyId, isSignupCompleted: true, deletedAt: null } }),
      prisma.user.count({ where: { companyId, isSignupCompleted: false, deletedAt: null } }),
      prisma.user.count({ where: { companyId, deletedAt: { not: null } } }),
      prisma.user.groupBy({
        by: ['department'],
        where: { companyId, deletedAt: null },
        _count: { id: true },
      }),
      prisma.company.findUnique({
        where: { id: companyId },
        select: { maxUsers: true },
      }),
    ]);

    const maxSeats = companyRecord?.maxUsers ?? null;
    const seatCapacity = {
      used: totalUsers,
      max: maxSeats,
      remaining: maxSeats !== null ? Math.max(0, maxSeats - totalUsers) : null,
    };

    res.json({
      totalUsers,
      activeUsers,
      pendingUsers,
      deletedUsers,
      maxUsers: maxSeats,
      seatCapacity,
      departmentCounts: departmentGroups.map((d) => ({
        department: d.department || 'Unassigned',
        count: d._count.id,
      })),
    });
  } catch (error: any) {
    console.error('Failed to get user summary metrics:', error);
    res.status(500).json({ error: 'Failed to retrieve user summary metrics' });
  }
});

/**
 * GET /api/users
 * Returns active users scoped by dynamic hierarchy and authorized project memberships.
 * Supports search, department filter, role filter, dynamic sorting, and server pagination.
 */
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);

    // Get list of user IDs visible within current user's authorized scope
    const visibleIds = await getVisibleDirectoryUserIds(ctx);

    const {
      search,
      department,
      roleId,
      page,
      limit,
      sortBy = 'name',
      sortOrder = 'asc',
    } = req.query;

    const where: any = {
      companyId: req.tenantId!,
      id: { in: visibleIds },
      isSignupCompleted: true,
      deletedAt: null,
    };

    if (search && typeof search === 'string' && search.trim()) {
      const term = search.trim();
      where.OR = [
        { name: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } },
        { department: { contains: term, mode: 'insensitive' } },
      ];
    }

    if (department && typeof department === 'string' && department !== 'ALL') {
      where.department = department;
    }

    if (roleId && typeof roleId === 'string' && roleId !== 'ALL') {
      where.roleId = roleId;
    }

    const isPaginated = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;

    const now = new Date();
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
        select: { id: true, name: true, rank: true, isExecutive: true },
      },
      manager: {
        select: { id: true, name: true, role: true },
      },
      leaveRequests: {
        where: {
          status: 'Approved',
          startDate: { lte: now },
          endDate: { gte: now },
        },
        select: { id: true },
      },
    };

    const formatUser = (u: any) => ({
      ...u,
      isOnLeave: Array.isArray(u.leaveRequests) && u.leaveRequests.length > 0,
      leaveRequests: undefined,
    });

    const validSortFields = ['name', 'email', 'department', 'role'];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : 'name';
    const order = String(sortOrder).toLowerCase() === 'desc' ? 'desc' : 'asc';
    const orderBy = [{ [field]: order }];

    if (isPaginated) {
      const [total, users] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.findMany({
          where,
          select: selectProjection,
          orderBy,
          skip,
          take,
        }),
      ]);

      const formattedUsers = users.map(formatUser);
      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader('X-Total-Count', String(total));
      return res.json({
        users: formattedUsers,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages,
        },
      });
    }

    const users = await prisma.user.findMany({
      where,
      select: selectProjection,
      orderBy: [{ role: 'asc' }, { name: 'asc' }],
      take: 500,
    });

    const formattedUsers = users.map(formatUser);
    res.setHeader('X-Total-Count', String(formattedUsers.length));
    res.json(formattedUsers);
  } catch (error: any) {
    console.error('Failed to fetch users:', error);
    res.status(500).json({ error: 'Failed to retrieve users' });
  }
});

/**
 * GET /api/users/management
 * Returns all users in the system within caller's hierarchy scope.
 * Restricted to users with 'add_user' permission.
 * Supports search, status filter, role filter, dynamic sorting, and server-side pagination.
 */
router.get('/management', requireAuth, requirePermission('add_user'), async (req: AuthRequest, res: Response) => {
  try {
    const {
      search,
      status,
      roleId,
      department,
      page,
      limit,
      sortBy = 'name',
      sortOrder = 'asc',
    } = req.query;

    const callerRank = req.user!.roleRank;
    const allowSameRank = await hasPermission(req.user!, 'add_same_rank_user');
    const hierarchyFilter = isUnrestrictedUser(req.user)
      ? {
          OR: [
            { roleDefinition: { rank: { gte: callerRank } } },
            { roleDefinition: null },
          ],
        }
      : {
          roleDefinition: {
            rank: allowSameRank ? { gte: callerRank } : { gt: callerRank },
            bypassPermissions: false,
          },
        };

    const companyId = req.tenantId!;
    const hierarchyWhere: any = {
      AND: [{ companyId }, hierarchyFilter],
    };

    const isDeletedView = status === 'deleted';
    const where: any = {
      AND: [{ companyId }, hierarchyFilter, isDeletedView ? { deletedAt: { not: null } } : { deletedAt: null }],
    };

    if (status === 'pending') {
      where.AND.push({ isSignupCompleted: false });
    } else if (status === 'completed') {
      where.AND.push({ isSignupCompleted: true });
    }

    if (search && typeof search === 'string' && search.trim()) {
      const term = search.trim();
      where.AND.push({
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { email: { contains: term, mode: 'insensitive' } },
          { phone: { contains: term } },
          { department: { contains: term, mode: 'insensitive' } },
          { role: { contains: term, mode: 'insensitive' } },
        ],
      });
    }

    if (roleId && typeof roleId === 'string' && roleId !== 'ALL') {
      where.AND.push({ roleId });
    }

    if (department && typeof department === 'string' && department !== 'ALL') {
      where.AND.push({ department });
    }

    const isPaginated = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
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
        select: { id: true, name: true, rank: true, isExecutive: true },
      },
      manager: {
        select: { id: true, name: true, role: true },
      },
      deletedBy: {
        select: { id: true, name: true },
      },
    };

    const validSortFields = ['name', 'email', 'department', 'role', 'createdAt', 'isSignupCompleted', 'deletedAt'];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : 'name';
    const order = String(sortOrder).toLowerCase() === 'desc' ? 'desc' : 'asc';
    const orderBy = isDeletedView
      ? [{ deletedAt: 'desc' as const }]
      : [{ isSignupCompleted: 'asc' as const }, { [field]: order }];

    if (isPaginated) {
      const [total, pendingCount, completedCount, deletedCount, users] = await Promise.all([
        prisma.user.count({ where }),
        prisma.user.count({
          where: {
            AND: [...hierarchyWhere.AND, { isSignupCompleted: false, deletedAt: null }],
          },
        }),
        prisma.user.count({
          where: {
            AND: [...hierarchyWhere.AND, { isSignupCompleted: true, deletedAt: null }],
          },
        }),
        prisma.user.count({
          where: {
            AND: [...hierarchyWhere.AND, { deletedAt: { not: null } }],
          },
        }),
        prisma.user.findMany({
          where,
          select: selectProjection,
          orderBy,
          skip,
          take,
        }),
      ]);

      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader('X-Total-Count', String(total));
      return res.json({
        users,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages,
        },
        summary: {
          total: pendingCount + completedCount,
          pending: pendingCount,
          completed: completedCount,
          deleted: deletedCount,
        },
      });
    }

    const users = await prisma.user.findMany({
      where,
      select: selectProjection,
      orderBy: isDeletedView ? [{ deletedAt: 'desc' }] : [{ isSignupCompleted: 'asc' }, { name: 'asc' }],
      take: 500,
    });

    res.setHeader('X-Total-Count', String(users.length));
    res.json(users);
  } catch (error: any) {
    console.error('Failed to fetch user directory for management:', error);
    res.status(500).json({ error: 'Failed to retrieve user directory' });
  }
});

/**
 * POST /api/users/pre-register
 * Pre-registers a user's details with configurable role and reporting manager.
 * Restricted to users with 'add_user' permission.
 */
router.post('/pre-register', requireAuth, requirePermission('add_user'), async (req: AuthRequest, res: Response) => {
  try {
    const { name, email, phone, role, roleId, department, managerId, portalUrl: clientPortalUrl } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({ error: 'Full name is required (minimum 2 characters).' });
    }

    if (!email || typeof email !== 'string' || !isValidEmail(email)) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }

    if (!phone || typeof phone !== 'string' || !isValidPhone(phone)) {
      return res.status(400).json({ error: 'A valid phone number is required (7–15 digits).' });
    }

    const companyId = req.tenantId!;
    const cleanEmail = normalizeEmail(email);
    const cleanPhone = phone.replace(/\D/g, '');

    // Check duplicate email (globally unique)
    const existingEmail = await prisma.user.findUnique({
      where: { email: cleanEmail },
    });
    if (existingEmail) {
      if (existingEmail.companyId === companyId && existingEmail.deletedAt !== null) {
        return res.status(409).json({
          error: 'A deleted user with this email/phone already exists. Restore the account from the Deleted Users tab instead.',
        });
      }
      return res.status(400).json({ error: 'An account with this email address already exists.' });
    }

    // Check duplicate phone within company
    const existingPhone = await prisma.user.findUnique({
      where: { companyId_phone: { companyId, phone: cleanPhone } },
    });
    if (existingPhone) {
      if (existingPhone.deletedAt !== null) {
        return res.status(409).json({
          error: 'A deleted user with this email/phone already exists. Restore the account from the Deleted Users tab instead.',
        });
      }
      return res.status(400).json({ error: 'An account with this phone number already exists.' });
    }

    // Resolve Role dynamically from company-scoped Role model
    let targetRole = null;
    if (roleId) {
      targetRole = await prisma.role.findFirst({
        where: { id: String(roleId), companyId, isSuperAdmin: false },
      });
    } else if (role) {
      targetRole = await prisma.role.findFirst({
        where: { name: String(role), companyId, isSuperAdmin: false },
      });
    }

    if (!targetRole || !targetRole.isActive) {
      return res.status(400).json({ error: 'Selected role is invalid or inactive.' });
    }

    // Enforce hierarchy rank check (respects add_same_rank_user for add-only pre-registration)
    const allowedToAdd = await canAddTargetRank(req.user!, targetRole.rank);
    if (
      !allowedToAdd ||
      (!isUnrestrictedUser(req.user) && targetRole.bypassPermissions)
    ) {
      return res.status(403).json({ error: 'Cannot assign a role at or above your hierarchy level' });
    }

    const assignedRoleName = targetRole.name;
    const assignedRoleId = targetRole.id;

    // Validate reporting manager if provided (must belong to same company)
    let assignedManagerId: string | null = null;
    if (managerId) {
      const managerUser = await prisma.user.findFirst({
        where: { id: String(managerId), companyId, deletedAt: null },
        include: { roleDefinition: true },
      });
      if (!managerUser) {
        return res.status(400).json({ error: 'Selected reporting manager does not belong to this company.' });
      }
      const mgrRank = managerUser.roleDefinition?.rank ?? 3;
      if (mgrRank >= targetRole.rank) {
        return res.status(400).json({
          error: 'Forbidden: A reporting manager must have a higher hierarchy level (lower rank) than the user being assigned.',
        });
      }
      assignedManagerId = managerUser.id;
    }

    let preRegistered: any;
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
            department: department ? String(department).trim() : 'Operations',
            avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name.trim())}`,
            isSignupCompleted: false,
          },
          include: {
            roleDefinition: true,
            manager: { select: { id: true, name: true, role: true } },
          },
        });
      });
    } catch (txErr: any) {
      if (txErr instanceof SeatLimitError) {
        return res.status(txErr.status).json({ error: txErr.message });
      }
      throw txErr;
    }

    if (targetRole.autoAddToProjects === true) {
      await addUserToAllExistingProjects(preRegistered.id, companyId);
    }

    // Send email with portal link and pre-registered account details
    try {
      const portalUrl = resolvePortalUrl(req, clientPortalUrl);
      await sendPreRegistrationEmail({
        to: preRegistered.email,
        name: preRegistered.name,
        phone: preRegistered.phone,
        role: preRegistered.role,
        department: preRegistered.department,
        portalUrl,
      });
    } catch (emailErr: any) {
      console.error('[PreRegister] Failed to send activation invitation email:', emailErr.message || emailErr);
    }

    res.status(201).json({
      message: 'User successfully pre-registered with organizational role and reporting manager.',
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
        createdAt: preRegistered.createdAt,
      },
    });
  } catch (error: any) {
    console.error('Pre-registration error:', error);
    res.status(500).json({ error: 'Failed to pre-register user' });
  }
});

/**
 * GET /api/users/bulk-template
 * Generates and downloads an .xlsx template with assignable roles for bulk pre-registration.
 */
router.get('/bulk-template', requireAuth, requirePermission('add_user'), async (req: AuthRequest, res: Response) => {
  try {
    const activeRoles = await prisma.role.findMany({
      where: { companyId: req.tenantId!, isSuperAdmin: false, isActive: true },
      orderBy: { rank: 'asc' },
    });

    const assignableRoles = activeRoles.filter(
      (r) =>
        canManageTargetRank(req.user!, r.rank) &&
        (isUnrestrictedUser(req.user) || !r.bypassPermissions)
    );

    const exampleRoleName = sanitizeSpreadsheetCell(
      assignableRoles[assignableRoles.length - 1]?.name || assignableRoles[0]?.name || 'Employee'
    );

    const wb = new ExcelJS.Workbook();
    const usersSheet = wb.addWorksheet('Users');
    usersSheet.addRow(['name', 'email', 'phone', 'role', 'department', 'managerEmail']);
    usersSheet.addRow([
      'Example User (replace or delete)',
      'example.user@company.com',
      '9876543210',
      exampleRoleName,
      'Operations',
      '',
    ]);

    const rolesSheet = wb.addWorksheet('Assignable Roles');
    rolesSheet.addRow(['role', 'rank']);
    for (const r of assignableRoles) {
      rolesSheet.addRow([sanitizeSpreadsheetCell(r.name), r.rank]);
    }

    const rawBuffer = await wb.xlsx.writeBuffer();
    const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="bulk-users-template.xlsx"'
    );
    res.send(buffer);
  } catch (error: any) {
    console.error('Bulk template generation error:', error);
    res.status(500).json({ error: 'Failed to generate bulk user template' });
  }
});

/**
 * POST /api/users/bulk-pre-register
 * Parses and validates .xlsx/.csv spreadsheet, supports dryRun preview and batched invite emails.
 */
router.post('/bulk-pre-register', requireAuth, inviteBulkLimiter, requirePermission('add_user'), async (req: AuthRequest, res: Response) => {
  try {
    await new Promise<void>((resolve, reject) => {
      bulkUpload.single('file')(req, res, (err: any) => {
        if (err) return reject(err);
        resolve();
      });
    });

    if (!req.file) {
      return res.status(400).json({ error: 'Spreadsheet file is required (field name: "file").' });
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    if (ext === '.xls') {
      return res.status(400).json({
        error: 'Legacy .xls format is not supported for security reasons. Please save the file as .xlsx or .csv and re-upload.',
      });
    }
    if (!ALLOWED_BULK_EXTENSIONS.has(ext)) {
      return res.status(400).json({
        error: 'Invalid file format. Only .xlsx and .csv files are supported.',
      });
    }

    const dryRun =
      req.body?.dryRun === true ||
      req.body?.dryRun === 'true' ||
      req.query?.dryRun === 'true';
    const sendEmails =
      req.body?.sendEmails === true ||
      req.body?.sendEmails === 'true' ||
      req.query?.sendEmails === 'true';
    const portalUrl = resolvePortalUrl(req, req.body?.portalUrl);

    const parsed = await parseAndValidateBulkUsers(req.file.buffer, req.user!, ext);

    if (dryRun) {
      return res.status(200).json({
        dryRun: true,
        totalRows: parsed.totalRows,
        validCount: parsed.validCount,
        invalidCount: parsed.invalidCount,
        rows: parsed.rows.map(({ resolved, ...rest }) => rest),
      });
    }

    const createdUsers: Array<{
      id: string;
      name: string;
      email: string;
      phone: string;
      role: string;
      department: string;
    }> = [];
    const results: Array<{
      rowNumber: number;
      name: string;
      email: string;
      phone: string;
      role: string;
      department: string;
      managerEmail: string;
      status: 'created' | 'failed';
      errors: string[];
    }> = [];

    const companyId = req.tenantId!;
    const { maxUsers, remainingSeats: initialRemaining } = await prisma.$transaction(async (tx) => {
      const { maxUsers: cap, activeCount } = await assertCompanySeatCapacity(tx, companyId, 0);
      return {
        maxUsers: cap,
        remainingSeats: cap !== null && cap !== undefined ? Math.max(0, cap - activeCount) : Infinity,
      };
    });
    let remainingSeats = initialRemaining;

    for (const row of parsed.rows) {
      if (row.status === 'invalid' || !row.resolved) {
        results.push({
          rowNumber: row.rowNumber,
          name: row.name,
          email: row.email,
          phone: row.phone,
          role: row.role,
          department: row.department,
          managerEmail: row.managerEmail,
          status: 'failed',
          errors: row.errors,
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
          status: 'failed',
          errors: [`Company seat limit (${maxUsers}) reached`],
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
              role: row.resolved!.roleName,
              roleId: row.resolved!.roleId,
              managerId: row.resolved!.managerId,
              department: row.department,
              avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(row.name)}`,
              isSignupCompleted: false,
            },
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
          department: created.department || 'Operations',
        });

        results.push({
          rowNumber: row.rowNumber,
          name: created.name,
          email: created.email,
          phone: created.phone || row.phone,
          role: created.role,
          department: created.department || 'Operations',
          managerEmail: row.managerEmail,
          status: 'created',
          errors: [],
        });
      } catch (createErr: any) {
        results.push({
          rowNumber: row.rowNumber,
          name: row.name,
          email: row.email,
          phone: row.phone,
          role: row.role,
          department: row.department,
          managerEmail: row.managerEmail,
          status: 'failed',
          errors: [createErr?.code === 'P2002' ? 'Email/phone already registered' : 'Failed to create user'],
        });
      }
    }

    let emailsSent = 0;
    let emailsFailed = 0;
    let emailsSkippedReason: string | null = null;

    if (sendEmails && createdUsers.length > 0) {
      if (createdUsers.length > 15) {
        emailsSkippedReason =
          'Skipped automatic emails for >15 users to prevent timeout. Use Resend Invite on pending users.';
      } else {
        const BATCH_SIZE = 3;
        for (let i = 0; i < createdUsers.length; i += BATCH_SIZE) {
          const batch = createdUsers.slice(i, i + BATCH_SIZE);
          const outcomes = await Promise.allSettled(
            batch.map((u) =>
              sendPreRegistrationEmail({
                to: u.email,
                name: u.name,
                phone: u.phone,
                role: u.role,
                department: u.department,
                portalUrl,
              })
            )
          );
          for (const outcome of outcomes) {
            if (outcome.status === 'fulfilled' && outcome.value?.delivered) {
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
      results,
    });
  } catch (error: any) {
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Spreadsheet file size must not exceed 2 MB.' });
      }
      return res.status(400).json({ error: error.message });
    }
    if (error instanceof BulkImportError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('Bulk pre-registration error:', error);
    res.status(500).json({ error: 'Failed to process bulk user pre-registration' });
  }
});

/**
 * POST /api/users/:id/resend-invite
 * Resends the pre-registration activation email to a pending user.
 */
router.post('/:id/resend-invite', requireAuth, inviteBulkLimiter, requirePermission('add_user'), async (req: AuthRequest, res: Response) => {
  try {
    const targetUser = await prisma.user.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (targetUser.deletedAt !== null) {
      return res.status(400).json({ error: 'Cannot send invite to a deleted user.' });
    }
    if (targetUser.isSignupCompleted) {
      return res.status(400).json({ error: 'User has already completed signup.' });
    }

    const targetRoleRank = targetUser.roleDefinition?.rank ?? 3;

    if (!canManageTargetRank(req.user!, targetRoleRank)) {
      return res.status(403).json({ error: 'Cannot resend invite for a user at or above your hierarchy level' });
    }

    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        verificationCode: null,
        verificationExpiry: null,
      },
    });

    const portalUrl = resolvePortalUrl(req, req.body?.portalUrl);
    await sendPreRegistrationEmail({
      to: targetUser.email,
      name: targetUser.name,
      phone: targetUser.phone || '',
      role: targetUser.role,
      department: targetUser.department || 'Operations',
      portalUrl,
    });

    res.status(200).json({ message: 'Invitation email resent and verification limit reset successfully.' });
  } catch (error: any) {
    console.error('Resend invite error:', error);
    res.status(500).json({ error: 'Failed to resend invitation email' });
  }
});

/**
 * POST /api/users/:id/reset-otp-limit
 * Resets the signup email verification OTP request/attempt limit for a pending user.
 */
router.post('/:id/reset-otp-limit', requireAuth, inviteBulkLimiter, requirePermission('add_user'), async (req: AuthRequest, res: Response) => {
  try {
    const targetUser = await prisma.user.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (targetUser.deletedAt !== null) {
      return res.status(400).json({ error: 'Cannot reset verification limit for a deleted user.' });
    }
    if (targetUser.isSignupCompleted) {
      return res.status(400).json({ error: 'User has already completed signup.' });
    }

    const targetRoleRank = targetUser.roleDefinition?.rank ?? 3;
    const callerUnrestricted = isUnrestrictedUser(req.user);

    if (
      !canManageTargetRank(req.user!, targetRoleRank) ||
      (!callerUnrestricted && (targetUser.roleDefinition?.bypassPermissions || targetUser.roleDefinition?.isExecutive))
    ) {
      return res.status(403).json({ error: 'Cannot reset verification limit for a user at or above your hierarchy level.' });
    }

    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        verificationCode: null,
        verificationExpiry: null,
      },
    });

    res.status(200).json({ message: 'Verification OTP limit reset successfully.' });
  } catch (error: any) {
    console.error('Reset OTP limit error:', error);
    res.status(500).json({ error: 'Failed to reset verification OTP limit' });
  }
});

/**
 * PATCH /api/users/:id/manager
 * Updates a user's reporting manager in the hierarchy.
 * Restricted to executive / user managers.
 */
router.patch('/:id/manager', requireAuth, requireCanManageUsers, async (req: AuthRequest, res: Response) => {
  try {
    const targetUserId = req.params.id;
    const { managerId } = req.body;

    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if ((targetUser as any).deletedAt !== null && (targetUser as any).deletedAt !== undefined) {
      return res.status(400).json({ error: 'Cannot modify reporting manager for a deleted user.' });
    }

    const targetRank = targetUser.roleDefinition?.rank ?? 3;
    const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);
    if (
      !canManageTargetRank(req.user!, targetRank) ||
      (!isUnrestrictedUser(req.user) && (targetBypass || targetUser.roleDefinition?.isExecutive))
    ) {
      return res.status(403).json({
        error: 'Forbidden: Insufficient hierarchy privileges to modify this user’s reporting manager.',
      });
    }

    if (managerId === null || managerId === '') {
      const updated = await prisma.user.update({
        where: { id: targetUserId },
        data: { managerId: null },
        include: {
          manager: { select: { id: true, name: true, role: true } },
          roleDefinition: true,
        },
      });
      return res.json({ message: 'Reporting manager removed.', user: sanitizeUser(updated) });
    }

    if (managerId === targetUserId) {
      return res.status(400).json({ error: 'A user cannot report to themselves.' });
    }

    const managerUser = await prisma.user.findFirst({
      where: { id: String(managerId), companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!managerUser) {
      return res.status(404).json({ error: 'Designated manager does not exist in this company.' });
    }

    if ((managerUser as any).deletedAt !== null && (managerUser as any).deletedAt !== undefined) {
      return res.status(400).json({ error: 'Cannot assign a deleted user as reporting manager.' });
    }

    const mgrRank = managerUser.roleDefinition?.rank ?? 3;
    if (mgrRank >= targetRank) {
      return res.status(400).json({
        error: 'Forbidden: A reporting manager must have a higher hierarchy level (lower rank) than the user being assigned.',
      });
    }

    // Circular hierarchy protection: check if targetUser is an ancestor of managerUser
    let currentCheckId: string | null = managerUser.managerId;
    const visited = new Set<string>([managerUser.id]);
    while (currentCheckId) {
      if (currentCheckId === targetUserId) {
        return res.status(400).json({
          error: 'Circular reporting relationship detected: the designated manager already reports to this user.',
        });
      }
      visited.add(currentCheckId);
      const nextMgr = await prisma.user.findFirst({
        where: { id: currentCheckId, companyId: req.tenantId! },
        select: { managerId: true },
      });
      currentCheckId = nextMgr?.managerId || null;
      if (currentCheckId && visited.has(currentCheckId)) break;
    }

    const updated = await prisma.user.update({
      where: { id: targetUserId },
      data: { managerId: String(managerId) },
      include: {
        manager: { select: { id: true, name: true, role: true } },
        roleDefinition: true,
      },
    });

    res.json({ message: 'Reporting manager updated successfully.', user: sanitizeUser(updated) });
  } catch (error: any) {
    console.error('Failed to update reporting manager:', error);
    res.status(500).json({ error: 'Failed to update reporting manager' });
  }
});

/**
 * PATCH /api/users/:id/role
 * Assigns a configured organizational role to a user.
 * Restricted to executive / user managers.
 */
router.patch('/:id/role', requireAuth, requireCanManageUsers, async (req: AuthRequest, res: Response) => {
  try {
    const targetUserId = req.params.id;
    const { roleId, role } = req.body;

    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (targetUser.id === req.user!.id) {
      return res.status(403).json({ error: 'Forbidden: You cannot modify your own role.' });
    }

    if ((targetUser as any).deletedAt !== null && (targetUser as any).deletedAt !== undefined) {
      return res.status(400).json({ error: 'Cannot change role for a deleted user.' });
    }

    const targetCurrentRank = targetUser.roleDefinition?.rank ?? 3;
    const callerUnrestricted = isUnrestrictedUser(req.user);

    if (
      !canManageTargetRank(req.user!, targetCurrentRank) ||
      (!callerUnrestricted && (targetUser.roleDefinition?.bypassPermissions || targetUser.roleDefinition?.isExecutive))
    ) {
      return res.status(403).json({ error: 'Forbidden: Insufficient hierarchy privileges to modify this user’s role.' });
    }

    let targetRole = null;
    if (roleId) {
      targetRole = await prisma.role.findFirst({
        where: { id: String(roleId), companyId: req.tenantId!, isSuperAdmin: false },
      });
    } else if (role) {
      targetRole = await prisma.role.findFirst({
        where: { name: String(role), companyId: req.tenantId!, isSuperAdmin: false },
      });
    }

    if (!targetRole) {
      return res.status(400).json({ error: 'Valid role definition is required.' });
    }

    if (!canManageTargetRank(req.user!, targetRole.rank)) {
      return res.status(403).json({ error: 'Forbidden: Cannot assign a role at or above your own hierarchy rank.' });
    }

    if (!callerUnrestricted && (targetRole.bypassPermissions || targetRole.isExecutive)) {
      return res.status(403).json({ error: 'Forbidden: Only unrestricted administrators can assign executive or permission-bypass roles.' });
    }

    const updated = await prisma.user.update({
      where: { id: targetUserId },
      data: {
        roleId: targetRole.id,
        role: targetRole.name,
      },
      include: {
        roleDefinition: true,
        manager: { select: { id: true, name: true, role: true } },
      },
    });

    invalidateAuthUserCache(updated.id);
    clearUserHierarchyCache(updated.id);

    if (targetRole.autoAddToProjects === true) {
      await addUserToAllExistingProjects(updated.id, req.tenantId!);
    }

    res.json({ message: `Role updated to "${targetRole.name}".`, user: sanitizeUser(updated) });
  } catch (error: any) {
    console.error('Failed to update user role:', error);
    res.status(500).json({ error: 'Failed to update user role' });
  }
});

/**
 * GET /api/users/profile
 * Retrieves the authenticated user's profile with full account details.
 */
router.get('/profile', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
    }

    const user = await prisma.user.findFirst({
      where: { id: userId, companyId: req.tenantId! },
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
          select: { id: true, name: true, rank: true, isExecutive: true },
        },
        manager: {
          select: { id: true, name: true, role: true },
        },
      },
    });

    if (!user) {
      return res.status(404).json({ error: 'User profile not found.' });
    }

    res.json({ user });
  } catch (error: any) {
    console.error('Failed to retrieve user profile:', error);
    res.status(500).json({ error: 'Failed to retrieve profile.' });
  }
});

/**
 * PATCH /api/users/profile
 * Updates permitted profile fields for the authenticated user.
 */
const handleProfileUpdate = async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
    }

    const currentUser = await prisma.user.findFirst({
      where: { id: userId, companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!currentUser) {
      return res.status(404).json({ error: 'User account not found.' });
    }

    const { name, department, role, email, phone, password, resetToken, isSignupCompleted } = req.body || {};

    // 1. Guard against self role modifications
    if (role !== undefined && role !== currentUser.role) {
      return res.status(403).json({
        error: 'Forbidden: User role cannot be self-modified. Roles are managed by organizational administration.',
      });
    }

    // 2. Guard against security/system status fields
    if (password !== undefined || resetToken !== undefined || isSignupCompleted !== undefined) {
      return res.status(400).json({
        error: 'Modifying security credentials or signup status via profile updates is forbidden.',
      });
    }

    // 3. Validate and check Email Address
    let newEmail: string | undefined;
    if (email !== undefined) {
      if (typeof email !== 'string') {
        return res.status(400).json({ error: 'Email must be a valid text string.' });
      }
      const cleanEmail = normalizeEmail(email);
      if (!isValidEmail(cleanEmail)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (cleanEmail !== currentUser.email) {
        const existingEmail = await prisma.user.findFirst({
          where: {
            email: cleanEmail,
            NOT: { id: userId },
          },
        });
        if (existingEmail) {
          return res.status(400).json({ error: 'An account with this email address already exists.' });
        }
        newEmail = cleanEmail;
      }
    }

    // 4. Validate and check Mobile Phone
    let newPhone: string | undefined;
    if (phone !== undefined) {
      if (typeof phone !== 'string') {
        return res.status(400).json({ error: 'Mobile phone must be a valid text string.' });
      }
      const rawPhone = phone.trim();
      if (rawPhone) {
        const cleanPhone = normalizePhone(rawPhone);
        if (!isValidPhone(cleanPhone)) {
          return res.status(400).json({ error: 'Please enter a valid mobile phone number (7–15 digits).' });
        }
        const currentPhone = currentUser.phone ? normalizePhone(currentUser.phone) : '';
        if (cleanPhone !== currentPhone) {
          const existingPhone = await prisma.user.findFirst({
            where: {
              companyId: req.tenantId!,
              phone: cleanPhone,
              NOT: { id: userId },
            },
          });
          if (existingPhone) {
            return res.status(400).json({ error: 'An account with this phone number already exists.' });
          }
          newPhone = cleanPhone;
        }
      } else if (currentUser.phone) {
        newPhone = null as any;
      }
    }

    // 5. Validate Name
    let newName: string | undefined;
    if (name !== undefined) {
      if (typeof name !== 'string') {
        return res.status(400).json({ error: 'Full name must be a valid text string.' });
      }
      const trimmedName = name.trim();
      if (trimmedName.length < 2 || trimmedName.length > 100) {
        return res.status(400).json({ error: 'Full name must be between 2 and 100 characters in length.' });
      }
      if (/[<>{}]/.test(trimmedName)) {
        return res.status(400).json({ error: 'Full name contains invalid characters.' });
      }
      if (trimmedName !== currentUser.name) {
        newName = trimmedName;
      }
    }

    // 6. Validate Department
    let newDept: string | undefined;
    if (department !== undefined) {
      if (typeof department !== 'string') {
        return res.status(400).json({ error: 'Department must be a valid text string.' });
      }
      const trimmedDept = department.trim();
      const isExecutive = Boolean(currentUser.roleDefinition?.isExecutive);
      if (isExecutive) {
        if (trimmedDept.length < 2 || trimmedDept.length > 100) {
          return res.status(400).json({ error: 'Department must be between 2 and 100 characters in length.' });
        }
        if (/[<>{}]/.test(trimmedDept)) {
          return res.status(400).json({ error: 'Department contains invalid characters.' });
        }
        if (trimmedDept !== (currentUser.department || '')) {
          newDept = trimmedDept;
        }
      } else {
        if (trimmedDept !== (currentUser.department || '')) {
          return res.status(403).json({
            error: 'Forbidden: Department assignments are managed by organizational administration.',
          });
        }
      }
    }

    if (newName === undefined && newEmail === undefined && newPhone === undefined && newDept === undefined) {
      return res.json({
        message: 'No changes were detected in your profile.',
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
          updatedAt: currentUser.updatedAt,
        },
      });
    }

    const updateData: any = {};
    if (newName) {
      updateData.name = newName;
      updateData.avatarUrl = `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(newName)}`;
    }
    if (newEmail) {
      updateData.email = newEmail;
    }
    if (newPhone !== undefined) {
      updateData.phone = newPhone;
    }
    if (newDept !== undefined) {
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
          select: { id: true, name: true, rank: true, isExecutive: true },
        },
      },
    });

    invalidateAuthUserCache(userId);

    res.json({
      message: 'Profile updated successfully.',
      user: updatedUser,
    });
  } catch (error: any) {
    console.error('Failed to update user profile:', error);
    res.status(500).json({ error: 'Failed to update profile.' });
  }
};

router.patch('/profile', requireAuth, handleProfileUpdate);
router.put('/profile', requireAuth, handleProfileUpdate);

/**
 * GET /api/users/:id
 * Retrieves sanitized user details with hierarchy authorization and permissions.
 * Restricted to users with 'add_user' permission.
 * Placed after all static /api/users/* routes to prevent route collisions.
 */
router.get('/:id', requireAuth, requirePermission('add_user'), async (req: AuthRequest, res: Response) => {
  try {
    const targetUserId = req.params.id;

    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId! },
      include: {
        roleDefinition: true,
        manager: {
          select: { id: true, name: true, email: true, role: true },
        },
      },
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if ((targetUser as any).deletedAt !== null && (targetUser as any).deletedAt !== undefined) {
      return res.status(400).json({ error: 'Cannot change role for a deleted user.' });
    }

    const targetRoleRank = targetUser.roleDefinition?.rank ?? 4;
    const targetBypassPermissions = Boolean(targetUser.roleDefinition?.bypassPermissions);

    // Enforce hierarchy check
    if (
      !canManageTargetRank(req.user!, targetRoleRank) ||
      (!isUnrestrictedUser(req.user) && targetBypassPermissions)
    ) {
      return res.status(403).json({
        error: 'Forbidden: You cannot view user details of users at or above your hierarchy level',
      });
    }

    // Retrieve target user permissions
    const permissionState = await getTargetUserPermissions(req.user, targetUser.id);

    const userDetail = {
      id: targetUser.id,
      name: targetUser.name,
      email: targetUser.email,
      phone: (targetUser as any).phone || null,
      role: targetUser.role,
      roleId: targetUser.roleId,
      roleRank: targetRoleRank,
      department: targetUser.department,
      managerId: targetUser.managerId,
      manager: targetUser.manager,
      isSignupCompleted: (targetUser as any).isSignupCompleted ?? true,
      createdAt: targetUser.createdAt,
      updatedAt: targetUser.updatedAt,
      isUnrestricted: targetBypassPermissions,
      permissionState,
    };

    res.json(userDetail);
  } catch (error: any) {
    console.error('Failed to retrieve user details:', error);
    res.status(500).json({ error: 'Failed to retrieve user details' });
  }
});

/**
 * DELETE /api/users/:id
 * Soft-deletes a user account while preserving historical tasks, projects, and audit records.
 * Restricted to executive / user managers with sufficient hierarchy rank.
 */
router.delete('/:id', requireAuth, requireCanManageUsers, async (req: AuthRequest, res: Response) => {
  try {
    const targetUserId = req.params.id;
    if (targetUserId === req.user!.id) {
      return res.status(400).json({ error: 'You cannot delete your own account.' });
    }

    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (targetUser.deletedAt !== null) {
      return res.status(400).json({ error: 'User is already deleted.' });
    }

    const targetRank = targetUser.roleDefinition?.rank ?? 3;
    const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);

    if (
      !canManageTargetRank(req.user!, targetRank) ||
      (!isUnrestrictedUser(req.user) && targetBypass)
    ) {
      return res.status(403).json({ error: 'Forbidden: Insufficient hierarchy privileges to delete this user.' });
    }

    const deletedAt = new Date();
    await prisma.user.update({
      where: { id: targetUser.id },
      data: {
        deletedAt,
        deletedById: req.user!.id,
      },
    });

    invalidateAuthUserCache(targetUser.id);
    clearUserHierarchyCache(targetUser.id);
    await removeUserPushSubscriptions({
      companyId: req.tenantId!,
      userId: targetUser.id,
    });

    res.json({
      message: 'User soft-deleted successfully',
      id: targetUser.id,
      deletedAt,
    });
  } catch (error: any) {
    console.error('Failed to soft-delete user:', error);
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

/**
 * PATCH /api/users/:id/restore
 * Restores a soft-deleted user account and re-enables login/API access.
 * Restricted to executive / user managers with sufficient hierarchy rank.
 */
router.patch('/:id/restore', requireAuth, requireCanManageUsers, async (req: AuthRequest, res: Response) => {
  try {
    const targetUserId = req.params.id;

    const targetUser = await prisma.user.findFirst({
      where: { id: targetUserId, companyId: req.tenantId! },
      include: { roleDefinition: true },
    });

    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (targetUser.deletedAt === null) {
      return res.status(400).json({ error: 'User is not deleted.' });
    }

    const targetRank = targetUser.roleDefinition?.rank ?? 3;
    const targetBypass = Boolean(targetUser.roleDefinition?.bypassPermissions);

    if (
      !canManageTargetRank(req.user!, targetRank) ||
      (!isUnrestrictedUser(req.user) && targetBypass)
    ) {
      return res.status(403).json({ error: 'Forbidden: Insufficient hierarchy privileges to restore this user.' });
    }

    let updatedUser: any;
    try {
      updatedUser = await prisma.$transaction(async (tx) => {
        await assertCompanySeatCapacity(tx, req.tenantId!, 1);
        return tx.user.update({
          where: { id: targetUser.id },
          data: {
            deletedAt: null,
            deletedById: null,
          },
          include: {
            roleDefinition: true,
            manager: { select: { id: true, name: true, role: true } },
          },
        });
      });
    } catch (txErr: any) {
      if (txErr instanceof SeatLimitError) {
        return res.status(txErr.status).json({ error: txErr.message });
      }
      throw txErr;
    }

    invalidateAuthUserCache(targetUser.id);
    clearUserHierarchyCache(targetUser.id);
    await removeUserPushSubscriptions({
      companyId: req.tenantId!,
      userId: targetUser.id,
    });

    res.json({
      message: 'User restored successfully',
      user: sanitizeUser(updatedUser),
    });
  } catch (error: any) {
    console.error('Failed to restore user:', error);
    res.status(500).json({ error: 'Failed to restore user' });
  }
});

export default router;
