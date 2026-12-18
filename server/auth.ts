import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { prisma } from '../lib/prisma.js';
import {
  getUserPermissionKeys,
  hasPermission,
  isExecutiveTaskAdmin,
  isUnrestrictedUser,
  registerAuthCacheInvalidator,
  resolveCanAssignGeneralTasks,
} from './services/permissionService.js';
import { extractSessionTokenFromCookies, verifySessionToken } from './utils/sessionToken.js';

export interface AuthenticatedCompany {
  id: number;
  name: string;
  slug: string;
  status: string;
  logoUrl: string | null;
  employeeCornerEnabled: boolean;
}

export interface AuthenticatedUser {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: string;
  roleId?: string | null;
  roleRank: number;
  isSuperAdmin: boolean;
  isExecutive: boolean;
  canManageUsers: boolean;
  bypassPermissions: boolean;
  permissions: string[];
  canAssignGeneralTasks: boolean;
  canManageAllGeneralTasks: boolean;
  companyId: number | null;
  company: AuthenticatedCompany | null;
  managerId?: string | null;
  department: string | null;
  avatarUrl: string | null;
  isSignupCompleted?: boolean;
  createdAt?: Date | string;
  updatedAt?: Date | string;
}

export interface AuthRequest extends Request {
  user?: AuthenticatedUser;
}

/**
 * Normalizes email address: trimmed, lowercase.
 */
export function normalizeEmail(email: string): string {
  return String(email || '').trim().toLowerCase();
}

/**
 * Validates email format.
 */
export function isValidEmail(email: string): boolean {
  const clean = normalizeEmail(email);
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}

/**
 * Normalizes phone number: strips non-digits except optional leading '+'.
 */
export function normalizePhone(phone: string): string {
  const trimmed = String(phone || '').trim();
  const hasPlus = trimmed.startsWith('+');
  const digitsOnly = trimmed.replace(/\D/g, '');
  return hasPlus ? `+${digitsOnly}` : digitsOnly;
}

/**
 * Validates phone format: 7 to 15 digits.
 */
export function isValidPhone(phone: string): boolean {
  const clean = normalizePhone(phone);
  const digits = clean.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15;
}

export interface PasswordValidationDetails {
  hasMinLength: boolean;
  hasUppercase: boolean;
  hasLowercase: boolean;
  hasNumber: boolean;
  hasSpecialChar: boolean;
}

export interface PasswordValidationResult {
  isValid: boolean;
  errors: string[];
  details: PasswordValidationDetails;
}

/**
 * Validates a password against strong enterprise security rules:
 * 1. Minimum length of 12 characters.
 * 2. At least one uppercase letter (A-Z).
 * 3. At least one lowercase letter (a-z).
 * 4. At least one numeric digit (0-9).
 * 5. At least one special character (!@#$%^&*()_+-= etc.).
 */
export function validatePassword(password: unknown): PasswordValidationResult {
  if (typeof password !== 'string') {
    return {
      isValid: false,
      errors: ['Password must be a valid string.'],
      details: {
        hasMinLength: false,
        hasUppercase: false,
        hasLowercase: false,
        hasNumber: false,
        hasSpecialChar: false,
      },
    };
  }

  const hasMinLength = password.length >= 12 && password.toLowerCase() !== 'password123!';
  const hasUppercase = /[A-Z]/.test(password);
  const hasLowercase = /[a-z]/.test(password);
  const hasNumber = /\d/.test(password);
  const hasSpecialChar = /[^A-Za-z0-9]/.test(password);

  const errors: string[] = [];
  if (!hasMinLength) errors.push('Password must be at least 12 characters in length.');
  if (!hasUppercase) errors.push('Password must contain at least one uppercase letter (A-Z).');
  if (!hasLowercase) errors.push('Password must contain at least one lowercase letter (a-z).');
  if (!hasNumber) errors.push('Password must contain at least one numeric digit (0-9).');
  if (!hasSpecialChar) errors.push('Password must contain at least one special character.');

  return {
    isValid: errors.length === 0,
    errors,
    details: {
      hasMinLength,
      hasUppercase,
      hasLowercase,
      hasNumber,
      hasSpecialChar,
    },
  };
}

/**
 * Enterprise-grade salted scrypt password hashing
 */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

/**
 * Timing-safe scrypt password verification
 */
export function verifyPassword(password: string, storedHash?: string | null): boolean {
  if (!storedHash) return false;
  try {
    const [salt, key] = storedHash.split(':');
    if (!salt || !key) return false;
    const keyBuffer = Buffer.from(key, 'hex');
    const derivedKey = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(keyBuffer, derivedKey);
  } catch {
    return false;
  }
}

/**
 * Detects whether identifier is an email or mobile phone number
 */
export function parseIdentifier(identifier: string): { type: 'email' | 'phone'; value: string } {
  const raw = String(identifier || '').trim();
  if (raw.includes('@')) {
    return { type: 'email', value: normalizeEmail(raw) };
  }
  return { type: 'phone', value: normalizePhone(raw) };
}

interface CachedUserSession {
  user: AuthenticatedUser;
  expiresAt: number;
}
const authUserCache = new Map<string, CachedUserSession>();

export function clearAuthCache(userId?: string): void {
  if (userId) {
    authUserCache.delete(userId);
  } else {
    authUserCache.clear();
  }
}

export function invalidateUserAuthCache(userId?: string): void {
  clearAuthCache(userId);
}
export const invalidateAuthUserCache = invalidateUserAuthCache;
registerAuthCacheInvalidator(invalidateUserAuthCache);

export function invalidateAuthCacheForCompany(companyId: number): void {
  if (!companyId) return;
  for (const [userId, entry] of authUserCache.entries()) {
    if (entry.user.companyId === companyId) {
      authUserCache.delete(userId);
    }
  }
}

const AUTH_EXEMPT_PATHS = new Set(['/api/auth/login', '/api/auth/logout', '/api/health', '/']);

function checkCompanyAccess(
  req: AuthRequest,
  res: Response,
  authUser: AuthenticatedUser
): boolean {
  if (AUTH_EXEMPT_PATHS.has(req.path)) {
    return true;
  }
  if (authUser.isSuperAdmin) {
    return true;
  }
  if (!authUser.companyId || !authUser.company) {
    res.status(403).json({ error: 'Account is not linked to an active company.' });
    return false;
  }
  if (authUser.company.status !== 'ACTIVE') {
    res.status(403).json({
      error: 'Your company account is suspended. Contact platform support.',
    });
    return false;
  }
  return true;
}

/**
 * Server-side RBAC & Authentication Middleware
 * Extracts cryptographically signed session JWT from Authorization header (Bearer <token>)
 * or HttpOnly cookie (ff_session / ff_user_id). Never accepts raw unsigned userIds.
 */
export async function authenticate(req: AuthRequest, res: Response, next: NextFunction) {
  let token: string | null = null;

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.substring(7).trim();
  } else if (req.headers.cookie) {
    token = extractSessionTokenFromCookies(req.headers.cookie);
  }

  const verified = verifySessionToken(token);
  const userId = verified?.userId;

  if (!userId) {
    req.user = undefined;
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
      include: { roleDefinition: true, company: true },
    });

    if (user) {
      if ((user as any).deletedAt !== null && (user as any).deletedAt !== undefined) {
        authUserCache.delete(user.id);
        req.user = undefined;
        return next();
      }
      const roleDef = user.roleDefinition;
      const isSuperAdmin = Boolean(roleDef?.isSuperAdmin);
      const roleName = roleDef?.name || user.role;
      const roleRank =
        roleDef?.rank ??
        (isSuperAdmin ? 0 : 3);
      const isExecutive = roleDef?.isExecutive ?? false;
      const canManageUsers = roleDef?.canManageUsers ?? false;
      const bypassPermissions = roleDef?.bypassPermissions ?? false;
      const permissions =
        isSuperAdmin || bypassPermissions ? [] : await getUserPermissionKeys(user.id);

      const company: AuthenticatedCompany | null = user.company
        ? {
            id: user.company.id,
            name: user.company.name,
            slug: user.company.slug,
            status: user.company.status,
            logoUrl: user.company.logoUrl ?? null,
            employeeCornerEnabled: Boolean(user.company.employeeCornerEnabled),
          }
        : null;

      const authUser: AuthenticatedUser = {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: (user as any).phone || null,
        role: roleName,
        roleId: user.roleId || roleDef?.id || null,
        roleRank,
        isSuperAdmin,
        isExecutive,
        canManageUsers,
        bypassPermissions,
        permissions,
        canAssignGeneralTasks: resolveCanAssignGeneralTasks({
          role: roleName,
          isSuperAdmin,
          isExecutive,
          bypassPermissions,
          permissions,
        }),
        canManageAllGeneralTasks: isExecutiveTaskAdmin({
          role: roleName,
          isSuperAdmin,
          isExecutive,
          bypassPermissions,
        }),
        companyId: user.companyId ?? null,
        company,
        managerId: user.managerId || null,
        department: user.department,
        avatarUrl: user.avatarUrl,
        isSignupCompleted: (user as any).isSignupCompleted ?? true,
        createdAt: user.createdAt,
        updatedAt: user.updatedAt,
      };

      if (!checkCompanyAccess(req, res, authUser)) {
        return;
      }

      authUserCache.set(user.id, { user: authUser, expiresAt: Date.now() + 30_000 });
      req.user = authUser;
    } else {
      req.user = undefined;
    }
    next();
  } catch (error) {
    console.error('Authentication middleware error:', error);
    req.user = undefined;
    next();
  }
}

/**
 * Enforce Authentication
 */
export function requireAuth(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }
  next();
}

/**
 * Enforce Hierarchy Authorization: Manager rank or Executive
 */
export function requireCTOOrCEO(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }

  // Hierarchy check: Executive or role rank <= 2
  if (!req.user.isExecutive && !req.user.bypassPermissions && req.user.roleRank > 2) {
    return res.status(403).json({
      error: 'Forbidden: This action requires manager or executive hierarchy authorization.',
    });
  }

  next();
}

// Retain requireOwnerOrCEO alias for full compatibility
export const requireOwnerOrCEO = requireCTOOrCEO;

/**
 * Enforce Hierarchy Authorization: Top-Level Executive
 */
export function requireExecutive(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }

  // Hierarchy check: Executive capability or Rank 1
  if (!req.user.isExecutive && !req.user.bypassPermissions && req.user.roleRank !== 1) {
    return res.status(403).json({
      error: 'Forbidden: This action requires executive administrative authority.',
    });
  }

  next();
}

// Retain requireCEO alias for full compatibility
export const requireCEO = requireExecutive;

/**
 * Enforce Hierarchy Authorization: User & Role Management Capability
 */
export function requireCanManageUsers(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }

  if (!req.user.canManageUsers && !req.user.isExecutive && !req.user.bypassPermissions) {
    return res.status(403).json({
      error: 'Forbidden: You do not have permission to manage users or organizational roles.',
    });
  }

  next();
}

/**
 * Enforce Specific Permission Key
 */
export function requirePermission(key: string) {
  return async (req: AuthRequest, res: Response, next: NextFunction) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
    }

    const allowed = await hasPermission(req.user, key);
    if (!allowed) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }

    next();
  };
}

/**
 * Enforce Unrestricted Access (e.g. top-level executive role with bypassPermissions)
 */
export function requireUnrestricted(req: AuthRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized: Authentication required.' });
  }

  if (!isUnrestrictedUser(req.user)) {
    return res.status(403).json({ error: 'Restricted to top-level executive role' });
  }

  next();
}
