import { prisma } from '../../lib/prisma.js';
import { emitToUser } from '../socket.js';
import { sendPushToUser } from './pushService.js';

export type CompanyReminderScheduleType = 'DAILY' | 'WEEKLY';

export interface CompanyReminderScheduleInput {
  scheduleType: string;
  timeOfDay: string;
  daysOfWeek: string;
  timezone: string;
}

const TIME_OF_DAY_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const GRACE_WINDOW_MS = 30 * 60 * 1000;
const PUSH_CHUNK_SIZE = 10;

export function isValidTimezone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function parseDaysOfWeek(daysOfWeek: string): number[] {
  const parts = String(daysOfWeek || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 6)) {
    return [];
  }
  return Array.from(new Set(nums)).sort((a, b) => a - b);
}

export function validateCompanyReminderSchedule(
  input: Partial<CompanyReminderScheduleInput>
): { valid: true; normalized: CompanyReminderScheduleInput } | { valid: false; error: string } {
  const scheduleType = String(input.scheduleType || 'WEEKLY').toUpperCase();
  if (scheduleType !== 'DAILY' && scheduleType !== 'WEEKLY') {
    return { valid: false, error: 'scheduleType must be DAILY or WEEKLY' };
  }

  const timeOfDay = String(input.timeOfDay || '').trim();
  if (!TIME_OF_DAY_RE.test(timeOfDay)) {
    return { valid: false, error: 'timeOfDay must be in 24h HH:mm format (00:00–23:59)' };
  }

  const timezone = String(input.timezone || 'Asia/Kolkata').trim() || 'Asia/Kolkata';
  if (!isValidTimezone(timezone)) {
    return { valid: false, error: `Invalid IANA timezone: ${timezone}` };
  }

  const rawDays = scheduleType === 'DAILY' ? '0,1,2,3,4,5,6' : String(input.daysOfWeek || '').trim();
  const parsedDays = parseDaysOfWeek(rawDays);
  if (parsedDays.length === 0) {
    return { valid: false, error: 'daysOfWeek must contain at least one valid weekday (0–6)' };
  }

  return {
    valid: true,
    normalized: {
      scheduleType,
      timeOfDay,
      daysOfWeek: parsedDays.join(','),
      timezone,
    },
  };
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 (Sun) .. 6 (Sat)
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getZonedParts(date: Date, timezone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  });
  const parts = fmt.formatToParts(date);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value;
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
    weekday: WEEKDAY_MAP[map.weekday] ?? 0,
  };
}

/**
 * Converts a wall-clock date/time in `timezone` into a UTC Date.
 * Uses two-pass offset refinement to handle DST transitions cleanly.
 */
function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string
): Date {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const pass1 = getZonedParts(new Date(utcGuess), timezone);
  const asUtc1 = Date.UTC(pass1.year, pass1.month - 1, pass1.day, pass1.hour, pass1.minute, 0, 0);
  const offset1 = asUtc1 - utcGuess;
  const candidate1 = utcGuess - offset1;

  const pass2 = getZonedParts(new Date(candidate1), timezone);
  const asUtc2 = Date.UTC(pass2.year, pass2.month - 1, pass2.day, pass2.hour, pass2.minute, 0, 0);
  const offset2 = asUtc2 - candidate1;
  return new Date(utcGuess - offset2);
}

export function formatLocalRunKey(date: Date, timezone: string, timeOfDay: string): string {
  const tz = isValidTimezone(timezone) ? timezone : 'Asia/Kolkata';
  const parts = getZonedParts(date, tz);
  const y = String(parts.year).padStart(4, '0');
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  return `${y}-${m}-${d}T${timeOfDay}`;
}

export function computeNextRunAt(
  input: CompanyReminderScheduleInput,
  fromDate: Date = new Date()
): Date {
  const tz = isValidTimezone(input.timezone) ? input.timezone : 'Asia/Kolkata';
  const match = TIME_OF_DAY_RE.exec(input.timeOfDay);
  const targetHour = match ? Number(match[1]) : 9;
  const targetMinute = match ? Number(match[2]) : 0;

  const allowedDays =
    input.scheduleType === 'DAILY'
      ? [0, 1, 2, 3, 4, 5, 6]
      : parseDaysOfWeek(input.daysOfWeek);
  const daySet = new Set(allowedDays.length > 0 ? allowedDays : [1, 2, 3, 4, 5, 6]);

  const localNow = getZonedParts(fromDate, tz);
  const baseCalendarUtc = Date.UTC(localNow.year, localNow.month - 1, localNow.day);

  for (let offsetDays = 0; offsetDays <= 14; offsetDays++) {
    const candidateDay = new Date(baseCalendarUtc + offsetDays * 86_400_000);
    const weekday = candidateDay.getUTCDay();
    if (!daySet.has(weekday)) continue;

    const candidateUtc = zonedWallClockToUtc(
      candidateDay.getUTCFullYear(),
      candidateDay.getUTCMonth() + 1,
      candidateDay.getUTCDate(),
      targetHour,
      targetMinute,
      tz
    );

    if (candidateUtc.getTime() > fromDate.getTime()) {
      return candidateUtc;
    }
  }

  // Fallback: 24h from now
  return new Date(fromDate.getTime() + 86_400_000);
}

export async function resolveBroadcastRecipients(reminder: {
  companyId: number;
  targetScope: string;
  targetRoleIds: string[];
}): Promise<Array<{ id: string }>> {
  const whereClause: any = {
    companyId: reminder.companyId,
    deletedAt: null,
  };

  if (reminder.targetScope === 'ROLES') {
    if (!reminder.targetRoleIds || reminder.targetRoleIds.length === 0) {
      return [];
    }
    whereClause.roleId = { in: reminder.targetRoleIds };
  }

  return prisma.user.findMany({
    where: whereClause,
    select: { id: true },
  });
}

let isProcessingCompanyReminders = false;

export async function processDueCompanyReminders(): Promise<{
  processed: number;
  sent: number;
  skippedLate: number;
  failed: number;
}> {
  if (isProcessingCompanyReminders) {
    return { processed: 0, sent: 0, skippedLate: 0, failed: 0 };
  }

  isProcessingCompanyReminders = true;
  let processed = 0;
  let sent = 0;
  let skippedLate = 0;
  let failed = 0;

  try {
    const now = new Date();
    const dueRules = await prisma.companyReminder.findMany({
      where: {
        isActive: true,
        nextRunAt: { lte: now },
        company: { status: 'ACTIVE' },
      },
      orderBy: { nextRunAt: 'asc' },
      take: 25,
    });

    for (const reminder of dueRules) {
      if (!reminder.nextRunAt) continue;

      const runKey = formatLocalRunKey(reminder.nextRunAt, reminder.timezone, reminder.timeOfDay);
      const isLate = now.getTime() - reminder.nextRunAt.getTime() > GRACE_WINDOW_MS;
      const followingRunAt = computeNextRunAt(
        {
          scheduleType: reminder.scheduleType,
          timeOfDay: reminder.timeOfDay,
          daysOfWeek: reminder.daysOfWeek,
          timezone: reminder.timezone,
        },
        now
      );

      // Atomic claim prevents double-blasts across concurrent instances/deploys
      const claimed = await prisma.companyReminder.updateMany({
        where: {
          id: reminder.id,
          isActive: true,
          OR: [{ lastRunKey: null }, { NOT: { lastRunKey: runKey } }],
        },
        data: {
          lastRunKey: runKey,
          lastRunAt: now,
          nextRunAt: followingRunAt,
          lastRunStatus: isLate ? 'SKIPPED_LATE' : 'SENT',
        },
      });

      if (claimed.count === 0) continue;
      processed += 1;

      if (isLate) {
        skippedLate += 1;
        continue;
      }

      try {
        const recipients = await resolveBroadcastRecipients(reminder);
        if (recipients.length > 0) {
          await prisma.notification.createMany({
            data: recipients.map((u) => ({
              companyId: reminder.companyId,
              userId: u.id,
              title: reminder.title,
              message: reminder.message,
              type: 'company_reminder',
              linkUrl: '/calendar',
              isPush: true,
            })),
          });

          const triggeredPayload = {
            id: reminder.id,
            title: reminder.title,
            message: reminder.message,
            triggeredAt: now.toISOString(),
          };
          const notifPayload = {
            type: 'company_reminder',
            title: reminder.title,
            message: reminder.message,
            linkUrl: '/calendar',
            createdAt: now.toISOString(),
          };

          for (const u of recipients) {
            try {
              emitToUser(u.id, 'company-reminder:triggered', triggeredPayload);
              emitToUser(u.id, 'notification:new', notifPayload);
            } catch {
              // Ignore per-socket emit errors
            }
          }

          for (let i = 0; i < recipients.length; i += PUSH_CHUNK_SIZE) {
            const chunk = recipients.slice(i, i + PUSH_CHUNK_SIZE);
            await Promise.allSettled(
              chunk.map((u) =>
                sendPushToUser({
                  companyId: reminder.companyId,
                  userId: u.id,
                  title: reminder.title,
                  body: reminder.message,
                  url: '/calendar',
                  tag: `company-reminder-${reminder.id}-${runKey}`,
                })
              )
            );
          }
        }
        sent += 1;
      } catch (err: any) {
        failed += 1;
        console.error('[CompanyReminderService] Delivery failed:', {
          reminderId: reminder.id,
          companyId: reminder.companyId,
          code: err?.code || 'DELIVERY_ERROR',
        });
        await prisma.companyReminder
          .updateMany({
            where: { id: reminder.id, companyId: reminder.companyId },
            data: { lastRunStatus: 'FAILED' },
          })
          .catch(() => {});
      }
    }

    return { processed, sent, skippedLate, failed };
  } finally {
    isProcessingCompanyReminders = false;
  }
}
