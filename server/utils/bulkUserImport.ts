import ExcelJS from 'exceljs';
import { Readable } from 'stream';
import { prisma } from '../../lib/prisma.js';
import { isValidEmail, isValidPhone, normalizeEmail } from '../auth.js';
import { hasPermission, isUnrestrictedUser } from '../services/permissionService.js';

export const MAX_BULK_IMPORT_ROWS = 200;
export const MAX_BULK_IMPORT_FILE_BYTES = 2 * 1024 * 1024;

export class BulkImportError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'BulkImportError';
    this.status = status;
  }
}

export interface ValidatedBulkUserRow {
  rowNumber: number;
  name: string;
  email: string;
  phone: string;
  role: string;
  department: string;
  managerEmail: string;
  status: 'valid' | 'invalid';
  errors: string[];
  resolved?: {
    roleId: string;
    roleName: string;
    autoAddToProjects: boolean;
    managerId: string | null;
  };
}

function extractExcelJsCellString(val: ExcelJS.CellValue): string {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return '';
    return val.toLocaleString('fullwide', { useGrouping: false });
  }
  if (typeof val === 'string' || typeof val === 'boolean') {
    return String(val).trim();
  }
  if (val instanceof Date) {
    return val.toISOString();
  }
  if (typeof val === 'object') {
    if ('richText' in val && Array.isArray((val as any).richText)) {
      return (val as any).richText.map((part: any) => String(part?.text ?? '')).join('').trim();
    }
    if ('text' in val && (val as any).text !== undefined) {
      const inner = (val as any).text;
      if (typeof inner === 'object' && inner !== null && 'richText' in inner) {
        return extractExcelJsCellString(inner);
      }
      return String(inner).trim();
    }
    if ('hyperlink' in val && (val as any).hyperlink !== undefined) {
      return String((val as any).hyperlink).trim();
    }
    if ('result' in val) {
      return extractExcelJsCellString((val as any).result as ExcelJS.CellValue);
    }
  }
  return String(val).trim();
}

function isLegacyXlsBuffer(buffer: Buffer): boolean {
  return (
    buffer.length >= 8 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0 &&
    buffer[4] === 0xa1 &&
    buffer[5] === 0xb1 &&
    buffer[6] === 0x1a &&
    buffer[7] === 0xe1
  );
}

function isZipXlsxBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

export async function parseAndValidateBulkUsers(
  buffer: Buffer,
  actor: any,
  fileExt?: string
): Promise<{
  totalRows: number;
  validCount: number;
  invalidCount: number;
  rows: ValidatedBulkUserRow[];
}> {
  const normalizedExt = (fileExt || '').toLowerCase();
  if (normalizedExt === '.xls' || isLegacyXlsBuffer(buffer)) {
    throw new BulkImportError(
      400,
      'Legacy .xls format is not supported for security reasons. Please save the file as .xlsx or .csv and re-upload.'
    );
  }

  const workbook = new ExcelJS.Workbook();
  try {
    if (normalizedExt === '.csv' || (!normalizedExt && !isZipXlsxBuffer(buffer))) {
      await workbook.csv.read(Readable.from(buffer));
    } else {
      await workbook.xlsx.load(buffer as any);
    }
  } catch {
    throw new BulkImportError(400, 'Unable to read spreadsheet file. Please upload a valid .xlsx or .csv file.');
  }

  const sheet = workbook.worksheets[0];
  if (!sheet) {
    throw new BulkImportError(400, 'Uploaded spreadsheet contains no worksheets.');
  }

  if (sheet.rowCount === 0) {
    throw new BulkImportError(400, 'Uploaded spreadsheet is empty.');
  }

  const headerExcelRow = sheet.getRow(1);
  const headerValues: string[] = [];
  const maxHeaderCol = Math.max(headerExcelRow.cellCount, headerExcelRow.actualCellCount, 1);
  for (let c = 1; c <= maxHeaderCol; c++) {
    headerValues.push(extractExcelJsCellString(headerExcelRow.getCell(c).value).toLowerCase());
  }

  if (headerValues.every((h) => h === '')) {
    throw new BulkImportError(400, 'Uploaded spreadsheet is empty.');
  }

  // 1-based column indices in ExcelJS
  const colIndex = {
    name: headerValues.indexOf('name') + 1,
    email: headerValues.indexOf('email') + 1,
    phone: headerValues.indexOf('phone') + 1,
    role: headerValues.indexOf('role') + 1,
    department: headerValues.indexOf('department') + 1,
    managerEmail:
      headerValues.findIndex((h) => h === 'manageremail' || h === 'manager_email' || h === 'manager email') + 1,
  };

  const missingHeaders: string[] = [];
  if (colIndex.name === 0) missingHeaders.push('name');
  if (colIndex.email === 0) missingHeaders.push('email');
  if (colIndex.phone === 0) missingHeaders.push('phone');
  if (colIndex.role === 0) missingHeaders.push('role');

  if (missingHeaders.length > 0) {
    throw new BulkImportError(
      400,
      `Missing required columns: ${missingHeaders.join(', ')}.`
    );
  }

  // Extract non-empty data rows with 1-based sheet row numbers
  const parsedRows: Array<{
    rowNumber: number;
    name: string;
    rawEmail: string;
    normalizedEmail: string;
    rawPhone: string;
    cleanPhone: string;
    rawRole: string;
    department: string;
    rawManagerEmail: string;
    normalizedManagerEmail: string;
  }> = [];

  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber === 1) return;

    const name = colIndex.name > 0 ? extractExcelJsCellString(row.getCell(colIndex.name).value) : '';
    const rawEmail = colIndex.email > 0 ? extractExcelJsCellString(row.getCell(colIndex.email).value) : '';
    const rawPhone = colIndex.phone > 0 ? extractExcelJsCellString(row.getCell(colIndex.phone).value) : '';
    const rawRole = colIndex.role > 0 ? extractExcelJsCellString(row.getCell(colIndex.role).value) : '';
    const rawDept = colIndex.department > 0 ? extractExcelJsCellString(row.getCell(colIndex.department).value) : '';
    const rawManagerEmail =
      colIndex.managerEmail > 0 ? extractExcelJsCellString(row.getCell(colIndex.managerEmail).value) : '';

    if (!name && !rawEmail && !rawPhone && !rawRole && !rawDept && !rawManagerEmail) {
      return;
    }

    parsedRows.push({
      rowNumber,
      name,
      rawEmail,
      normalizedEmail: rawEmail ? normalizeEmail(rawEmail) : '',
      rawPhone,
      cleanPhone: rawPhone.replace(/\D/g, ''),
      rawRole,
      department: rawDept || 'Operations',
      rawManagerEmail,
      normalizedManagerEmail: rawManagerEmail ? normalizeEmail(rawManagerEmail) : '',
    });
  });

  if (parsedRows.length === 0) {
    throw new BulkImportError(400, 'Uploaded spreadsheet has 0 data rows.');
  }

  if (parsedRows.length > MAX_BULK_IMPORT_ROWS) {
    throw new BulkImportError(
      400,
      `Uploaded spreadsheet exceeds the maximum of ${MAX_BULK_IMPORT_ROWS} data rows (found ${parsedRows.length}).`
    );
  }

  // Batched DB lookups (no N+1 queries)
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
    throw new BulkImportError(403, 'Tenant company context is required for bulk import.');
  }

  const [existingUsers, activeRoles, managerUsers] = await Promise.all([
    candidateEmails.length > 0 || candidatePhones.length > 0
      ? prisma.user.findMany({
          where: {
            OR: [
              ...(candidateEmails.length > 0 ? [{ email: { in: candidateEmails } }] : []),
              ...(candidatePhones.length > 0 ? [{ companyId, phone: { in: candidatePhones } }] : []),
            ],
          },
          select: { id: true, email: true, phone: true, deletedAt: true },
        })
      : Promise.resolve([]),
    prisma.role.findMany({
      where: { companyId, isSuperAdmin: false, isActive: true },
      orderBy: { rank: 'asc' },
    }),
    candidateManagerEmails.length > 0
      ? prisma.user.findMany({
          where: {
            companyId,
            email: { in: candidateManagerEmails },
            deletedAt: null,
          },
          include: { roleDefinition: true },
        })
      : Promise.resolve([]),
  ]);

  const dbByEmail = new Map<string, { id: string; deletedAt: Date | null }>();
  const dbByPhone = new Map<string, { id: string; deletedAt: Date | null }>();
  for (const u of existingUsers) {
    if (u.email) dbByEmail.set(normalizeEmail(u.email), { id: u.id, deletedAt: u.deletedAt });
    if (u.phone) dbByPhone.set(u.phone, { id: u.id, deletedAt: u.deletedAt });
  }

  const roleByName = new Map<string, (typeof activeRoles)[number]>();
  const roleById = new Map<string, (typeof activeRoles)[number]>();
  for (const r of activeRoles) {
    roleByName.set(r.name.trim().toLowerCase(), r);
    roleById.set(r.id, r);
  }

  const managerByEmail = new Map<string, (typeof managerUsers)[number]>();
  for (const m of managerUsers) {
    if (m.email) managerByEmail.set(normalizeEmail(m.email), m);
  }

  const seenEmails = new Map<string, number>();
  const seenPhones = new Map<string, number>();

  const allowSameRank =
    isUnrestrictedUser(actor) ||
    actor.isSuperAdmin ||
    actor.roleRank <= 1 ||
    (await hasPermission(actor, 'add_same_rank_user'));

  const validatedRows: ValidatedBulkUserRow[] = parsedRows.map((row) => {
    const errors: string[] = [];

    if (!row.name || row.name.length < 2) {
      errors.push('Full name is required (minimum 2 characters).');
    }

    const emailValid = Boolean(row.rawEmail && isValidEmail(row.rawEmail));
    if (!emailValid) {
      errors.push('A valid email address is required.');
    }

    const phoneValid = Boolean(row.cleanPhone && isValidPhone(row.cleanPhone));
    if (!phoneValid) {
      errors.push('A valid phone number is required (7–15 digits).');
    }

    // Intra-file duplicates
    if (emailValid) {
      const firstRow = seenEmails.get(row.normalizedEmail);
      if (firstRow !== undefined) {
        errors.push(`Duplicate email in uploaded file (row ${firstRow})`);
      } else {
        seenEmails.set(row.normalizedEmail, row.rowNumber);
      }
    }

    if (phoneValid) {
      const firstRow = seenPhones.get(row.cleanPhone);
      if (firstRow !== undefined) {
        errors.push(`Duplicate phone in uploaded file (row ${firstRow})`);
      } else {
        seenPhones.set(row.cleanPhone, row.rowNumber);
      }
    }

    // DB collision checks
    const emailMatch = emailValid ? dbByEmail.get(row.normalizedEmail) : undefined;
    const phoneMatch = phoneValid ? dbByPhone.get(row.cleanPhone) : undefined;
    const deletedCollision =
      (emailMatch && emailMatch.deletedAt !== null) ||
      (phoneMatch && phoneMatch.deletedAt !== null);
    const activeCollision =
      (emailMatch && emailMatch.deletedAt === null) ||
      (phoneMatch && phoneMatch.deletedAt === null);

    if (deletedCollision) {
      errors.push('Deleted user exists — restore from the Deleted Users tab instead');
    } else if (activeCollision) {
      errors.push('Email/phone already registered');
    }

    // Role & hierarchy check
    const targetRole = row.rawRole
      ? roleByName.get(row.rawRole.toLowerCase()) || roleById.get(row.rawRole)
      : undefined;

    if (!targetRole) {
      errors.push('Selected role is invalid or inactive.');
    } else if (
      !(isUnrestrictedUser(actor) || actor.isSuperAdmin || actor.roleRank <= 1
        ? targetRole.rank >= actor.roleRank
        : allowSameRank
          ? targetRole.rank >= actor.roleRank
          : targetRole.rank > actor.roleRank) ||
      (!isUnrestrictedUser(actor) && targetRole.bypassPermissions)
    ) {
      errors.push('Cannot assign a role at or above your hierarchy level.');
    }

    // Manager resolution
    let resolvedManagerId: string | null = null;
    if (row.rawManagerEmail) {
      const mgr = isValidEmail(row.rawManagerEmail)
        ? managerByEmail.get(row.normalizedManagerEmail)
        : undefined;
      if (!mgr) {
        errors.push('Manager email not found or inactive');
      } else {
        const mgrRank =
          mgr.roleDefinition?.rank ??
          (mgr.role === 'CEO' || mgr.role === 'HR' ? 1 : mgr.role === 'CTO' ? 2 : 3);
        if (targetRole && mgrRank >= targetRole.rank) {
          errors.push('Reporting manager must have a higher hierarchy level (lower rank) than the assigned role.');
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
      status: isValid ? 'valid' : 'invalid',
      errors,
      ...(isValid && targetRole
        ? {
            resolved: {
              roleId: targetRole.id,
              roleName: targetRole.name,
              autoAddToProjects: Boolean(targetRole.autoAddToProjects),
              managerId: resolvedManagerId,
            },
          }
        : {}),
    };
  });

  const validCount = validatedRows.filter((r) => r.status === 'valid').length;
  return {
    totalRows: validatedRows.length,
    validCount,
    invalidCount: validatedRows.length - validCount,
    rows: validatedRows,
  };
}
