import { prisma } from '../../lib/prisma.js';
import { emitToUser } from '../socket.js';
import { sendPushToUser } from './pushService.js';

export type NotificationType =
  | 'chat_mention'
  | 'chat_direct'
  | 'task_assignment'
  | 'self_task_created'
  | 'task_blocked'
  | 'quality_check_assignment'
  | 'approval_awaiting'
  | 'approval_decision'
  | 'critical_issue'
  | 'issue_assignment'
  | 'project_ownership_transfer'
  | 'high_risk'
  | 'budget_warning'
  | 'company_reminder';

export interface CreateNotificationParams {
  companyId?: number;
  userId: string;
  projectId?: string;
  title: string;
  message: string;
  type: NotificationType;
  linkUrl?: string;
  isPush?: boolean;
}

// Types that are strictly marked as push notifications per business rules
const PUSH_NOTIFICATION_TYPES = new Set([
  'chat_mention',
  'chat_direct',
  'task_assignment',
  'approval_awaiting',
  'approval_decision',
  'critical_issue',
  'issue_assignment',
  'project_ownership_transfer',
  'company_reminder',
]);

export async function createNotification(params: CreateNotificationParams) {
  const isPush = params.isPush !== undefined
    ? params.isPush
    : PUSH_NOTIFICATION_TYPES.has(params.type);

  try {
    let resolvedCompanyId = params.companyId;
    if (!resolvedCompanyId) {
      const targetUser = await prisma.user.findUnique({
        where: { id: params.userId },
        select: { companyId: true },
      });
      resolvedCompanyId = targetUser?.companyId ?? undefined;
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
        isPush,
      },
    });

    // Real-time broadcast to user's private socket room
    emitToUser(params.userId, 'notification:new', notification);

    // Background Web Push delivery (non-blocking; ignores missing VAPID or unsubscribed users)
    if (isPush) {
      void sendPushToUser({
        companyId: resolvedCompanyId,
        userId: params.userId,
        title: params.title,
        body: params.message,
        url: params.linkUrl || '/dashboard',
        tag: `${params.type}:${notification.id}`,
      });
    }

    return notification;
  } catch (error) {
    console.error('Failed to create notification:', error);
    return null;
  }
}
