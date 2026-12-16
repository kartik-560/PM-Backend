import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { emitToProject, emitToUser, isUserOnline } from '../socket.js';
import { createNotification } from '../services/notificationService.js';
import { getUserHierarchyContext, canViewProject } from '../services/authorizationService.js';
import { requireTenantContext } from '../middleware/tenant.js';
import { encryptChatText, decryptChatText } from '../utils/chatCrypto.js';

function decryptMessageBody<T extends { body: string }>(msg: T): T {
  return { ...msg, body: decryptChatText(msg.body) };
}

const router = Router();
router.use(requireTenantContext);

// Helper to verify user can access project chat within the same tenant
export async function canAccessProjectChat(userId: string, _userRole: string, projectId: string, companyId?: number): Promise<boolean> {
  if (companyId) {
    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { id: true },
    });
    if (!project) return false;
  }
  const ctx = await getUserHierarchyContext(userId);
  return canViewProject(ctx, projectId);
}

// Helper to get all project members
async function getProjectMembersList(projectId: string, companyId?: number) {
  const project = await prisma.project.findFirst({
    where: companyId ? { id: projectId, companyId } : { id: projectId },
    include: {
      owner: { select: { id: true, name: true, role: true, avatarUrl: true, department: true, email: true } },
      memberships: {
        include: {
          user: { select: { id: true, name: true, role: true, avatarUrl: true, department: true, email: true } },
        },
      },
    },
  });

  const membersMap = new Map<string, any>();
  if (project?.owner) membersMap.set(project.owner.id, project.owner);
  project?.memberships?.forEach((m) => membersMap.set(m.user.id, m.user));
  return {
    project,
    members: Array.from(membersMap.values()),
  };
}

export type ReceiptStatus = 'sent' | 'delivered' | 'read';

export interface ReceiptMeta {
  receiptStatus: ReceiptStatus;
  deliveredCount: number;
  readCount: number;
  totalRecipients: number;
}

type ReadStateRow = {
  userId: string;
  conversationId: string | null;
  lastDeliveredAt: Date | null;
  lastReadAt: Date;
};

export function computeMessageReceipt(params: {
  authorId: string;
  sentAt: Date;
  participantIds: string[];
  readStates: ReadStateRow[];
}): ReceiptMeta {
  const { authorId, sentAt, participantIds, readStates } = params;
  const recipients = participantIds.filter((id) => id !== authorId);
  if (recipients.length === 0) {
    return { receiptStatus: 'sent', deliveredCount: 0, readCount: 0, totalRecipients: 0 };
  }

  const byUser = new Map<string, ReadStateRow>();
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
  const receiptStatus: ReceiptStatus =
    readCount >= totalRecipients
      ? 'read'
      : deliveredCount >= totalRecipients
        ? 'delivered'
        : 'sent';

  return { receiptStatus, deliveredCount, readCount, totalRecipients };
}

export async function getConversationParticipantIds(
  conversation: { id: string; projectId: string; type: string; user1Id: string | null; user2Id: string | null },
  companyId?: number
): Promise<string[]> {
  if (conversation.type === 'DIRECT') {
    return [conversation.user1Id, conversation.user2Id].filter((id): id is string => Boolean(id));
  }
  const { members } = await getProjectMembersList(conversation.projectId, companyId);
  return members.map((m) => m.id);
}

export function emitReceiptUpdateToConversation(params: {
  conversation: { id: string; projectId: string; type: string; user1Id: string | null; user2Id: string | null };
  userId: string;
  deliveredAt?: Date | null;
  readAt?: Date | null;
}) {
  const { conversation, userId, deliveredAt, readAt } = params;
  const payload = {
    conversationId: conversation.id,
    projectId: conversation.projectId,
    userId,
    deliveredAt: deliveredAt ? deliveredAt.toISOString() : undefined,
    readAt: readAt ? readAt.toISOString() : undefined,
  };

  if (conversation.type === 'GROUP') {
    emitToProject(conversation.projectId, 'chat:receipt:update', payload);
  } else {
    if (conversation.user1Id) emitToUser(conversation.user1Id, 'chat:receipt:update', payload);
    if (conversation.user2Id) emitToUser(conversation.user2Id, 'chat:receipt:update', payload);
  }
}

export async function upsertDeliveryWatermark(params: {
  projectId: string;
  conversationId: string;
  userId: string;
  now?: Date;
}) {
  const { projectId, conversationId, userId, now = new Date() } = params;
  await prisma.chatReadState.upsert({
    where: { projectId_userId_conversationId: { projectId, userId, conversationId } },
    update: { lastDeliveredAt: now },
    create: {
      projectId,
      userId,
      conversationId,
      lastDeliveredAt: now,
      lastReadAt: new Date(0),
    },
  });
  return now;
}

const undeliveredSyncInFlight = new Set<string>();
const lastUndeliveredSyncAt = new Map<string, number>();
const UNDELIVERED_SYNC_COOLDOWN_MS = 15_000;

export async function markAllUndeliveredForUser(userId: string, companyId?: number | null) {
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
      where: ctx.isExecutive
        ? { companyId }
        : { companyId, id: { in: ctx.authorizedProjectIds } },
      select: { id: true },
    });
    const projectIds = projects.map((p) => p.id);
    if (projectIds.length === 0) return;

    const conversations = await prisma.chatConversation.findMany({
      where: {
        projectId: { in: projectIds },
        OR: [{ type: 'GROUP' }, { user1Id: userId }, { user2Id: userId }],
      },
      select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true },
    });
    if (conversations.length === 0) return;

    const convIds = conversations.map((c) => c.id);
    const [existingStates, latestByConv] = await Promise.all([
      prisma.chatReadState.findMany({
        where: { userId, projectId: { in: projectIds } },
      }),
      prisma.chatMessage.groupBy({
        by: ['conversationId'],
        where: {
          conversationId: { in: convIds },
          authorId: { not: userId },
          NOT: { deletedForUserIds: { has: userId } },
        },
        _max: { sentAt: true },
      }),
    ]);

    const stateMap = new Map(existingStates.map((rs) => [rs.conversationId || rs.projectId, rs]));
    const latestMap = new Map<string, Date>();
    for (const row of latestByConv) {
      if (row.conversationId && row._max.sentAt) {
        latestMap.set(row.conversationId, row._max.sentAt);
      }
    }

    const now = new Date();
    const convsToUpdate = conversations.filter((conv) => {
      const latestSentAt = latestMap.get(conv.id);
      if (!latestSentAt) return false;
      const rs = stateMap.get(conv.id) || stateMap.get(conv.projectId);
      const effectiveDelivered =
        rs?.lastDeliveredAt ??
        (rs?.lastReadAt && rs.lastReadAt.getTime() > 0 ? rs.lastReadAt : new Date(0));
      return latestSentAt > effectiveDelivered;
    });

    if (convsToUpdate.length === 0) return;

    await Promise.all(
      convsToUpdate.map(async (conv) => {
        await upsertDeliveryWatermark({
          projectId: conv.projectId,
          conversationId: conv.id,
          userId,
          now,
        });
        emitReceiptUpdateToConversation({
          conversation: conv,
          userId,
          deliveredAt: now,
        });
      })
    );
  } catch (err) {
    console.error('[Chat] Failed to mark undelivered messages on connect:', err);
  } finally {
    undeliveredSyncInFlight.delete(userId);
  }
}

// Helper to get or create default group conversation for a project
async function getOrCreateGroupConversation(projectId: string) {
  let group = await prisma.chatConversation.findFirst({
    where: { projectId, type: 'GROUP' },
  });
  if (!group) {
    group = await prisma.chatConversation.create({
      data: { projectId, type: 'GROUP' },
    });
  }
  return group;
}

// Helper to get or create direct conversation between two project members
async function getOrCreateDirectConversation(projectId: string, userAId: string, userBId: string) {
  const [user1Id, user2Id] = [userAId, userBId].sort();
  let conversation = await prisma.chatConversation.findFirst({
    where: { projectId, type: 'DIRECT', user1Id, user2Id },
    include: {
      user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
      user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
    },
  });
  if (!conversation) {
    conversation = await prisma.chatConversation.create({
      data: { projectId, type: 'DIRECT', user1Id, user2Id },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
      },
    });
  }
  return conversation;
}

// GET /api/projects/:id/chat/conversations — Get project group chat & direct conversations list
router.get('/projects/:id/chat/conversations', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user!;

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot access this chat.' });
    }

    const { project, members } = await getProjectMembersList(projectId, req.tenantId!);
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    // 1. Group conversation
    const group = await getOrCreateGroupConversation(projectId);

    // All read states in this project (for unread counts + receipt calculation)
    const allProjectReadStates = await prisma.chatReadState.findMany({
      where: { projectId },
    });
    const myReadStateMap = new Map(
      allProjectReadStates
        .filter((rs) => rs.userId === user.id)
        .map((rs) => [rs.conversationId || group.id, rs.lastReadAt])
    );
    const groupMemberIds = members.map((m) => m.id);
    const groupReadStates = allProjectReadStates.filter(
      (rs) => rs.conversationId === group.id || rs.conversationId === null
    );

    const groupLastRead = myReadStateMap.get(group.id) || new Date(0);
    const [groupUnreadCount, groupLastMessageRaw] = await Promise.all([
      prisma.chatMessage.count({
        where: {
          OR: [
            { conversationId: group.id },
            { projectId, conversationId: null },
          ],
          authorId: { not: user.id },
          sentAt: { gt: groupLastRead },
          NOT: { deletedForUserIds: { has: user.id } },
        },
      }),
      prisma.chatMessage.findFirst({
        where: {
          OR: [
            { conversationId: group.id },
            { projectId, conversationId: null },
          ],
          NOT: { deletedForUserIds: { has: user.id } },
        },
        orderBy: { sentAt: 'desc' },
        include: { author: { select: { id: true, name: true } } },
      }),
    ]);

    const groupLastMessage = groupLastMessageRaw
      ? {
          ...decryptMessageBody(groupLastMessageRaw),
          ...computeMessageReceipt({
            authorId: groupLastMessageRaw.authorId,
            sentAt: groupLastMessageRaw.sentAt,
            participantIds: groupMemberIds,
            readStates: groupReadStates,
          }),
        }
      : null;

    // 2. Direct conversations where user is a participant
    const directConvs = await prisma.chatConversation.findMany({
      where: {
        projectId,
        type: 'DIRECT',
        OR: [{ user1Id: user.id }, { user2Id: user.id }],
      },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
      },
      orderBy: { updatedAt: 'desc' },
    });

    const directConversationsWithMeta = await Promise.all(
      directConvs.map(async (conv) => {
        const otherUser = conv.user1Id === user.id ? conv.user2 : conv.user1;
        const lastRead = myReadStateMap.get(conv.id) || new Date(0);
        const [unreadCount, lastMessageRaw] = await Promise.all([
          prisma.chatMessage.count({
            where: {
              conversationId: conv.id,
              authorId: { not: user.id },
              sentAt: { gt: lastRead },
              NOT: { deletedForUserIds: { has: user.id } },
            },
          }),
          prisma.chatMessage.findFirst({
            where: {
              conversationId: conv.id,
              NOT: { deletedForUserIds: { has: user.id } },
            },
            orderBy: { sentAt: 'desc' },
            include: { author: { select: { id: true, name: true } } },
          }),
        ]);

        const convReadStates = allProjectReadStates.filter((rs) => rs.conversationId === conv.id);
        const convParticipants = [conv.user1Id, conv.user2Id].filter((id): id is string => Boolean(id));
        const lastMessage = lastMessageRaw
          ? {
              ...decryptMessageBody(lastMessageRaw),
              ...computeMessageReceipt({
                authorId: lastMessageRaw.authorId,
                sentAt: lastMessageRaw.sentAt,
                participantIds: convParticipants,
                readStates: convReadStates,
              }),
            }
          : null;

        return {
          id: conv.id,
          projectId: conv.projectId,
          type: conv.type,
          otherUser,
          unreadCount,
          lastMessage,
          updatedAt: conv.updatedAt,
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
        updatedAt: group.updatedAt,
      },
      directConversations: directConversationsWithMeta,
      members,
    });
  } catch (error) {
    console.error('Failed to get chat conversations:', error);
    res.status(500).json({ error: 'Failed to retrieve conversations' });
  }
});

// GET /api/projects/:id/chat/conversations/:conversationId/messages — Conversation message history
router.get('/projects/:id/chat/conversations/:conversationId/messages', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId, conversationId } = req.params;
    const user = req.user!;

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot access this chat.' });
    }

    const conversation = await prisma.chatConversation.findFirst({
      where: { id: conversationId, project: { companyId: req.tenantId! } },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
      },
    });

    if (!conversation || conversation.projectId !== projectId) {
      return res.status(404).json({ error: 'Conversation not found in this project' });
    }

    // Direct conversation privacy: strictly enforce participant membership
    if (conversation.type === 'DIRECT') {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: 'You do not have permission to view this private direct conversation.' });
      }
    }

    const messages = await prisma.chatMessage.findMany({
      where: {
        OR: [
          { conversationId },
          conversation.type === 'GROUP' ? { projectId, conversationId: null } : { conversationId },
        ],
        NOT: { deletedForUserIds: { has: user.id } },
      },
      orderBy: { sentAt: 'asc' },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true },
        },
      },
    });

    const { project, members } = await getProjectMembersList(projectId, req.tenantId!);

    // Update read & delivery state automatically for the viewer
    const now = new Date();
    await prisma.chatReadState.upsert({
      where: {
        projectId_userId_conversationId: { projectId, userId: user.id, conversationId },
      },
      update: { lastDeliveredAt: now, lastReadAt: now },
      create: { projectId, userId: user.id, conversationId, lastDeliveredAt: now, lastReadAt: now },
    });

    emitReceiptUpdateToConversation({
      conversation,
      userId: user.id,
      deliveredAt: now,
      readAt: now,
    });

    const convReadStates = await prisma.chatReadState.findMany({
      where: {
        projectId,
        OR: [
          { conversationId },
          conversation.type === 'GROUP' ? { conversationId: null } : { conversationId },
        ],
      },
    });
    const participantIds =
      conversation.type === 'DIRECT'
        ? [conversation.user1Id, conversation.user2Id].filter((id): id is string => Boolean(id))
        : members.map((m) => m.id);

    const messagesWithReceipts = messages.map((m) => ({
      ...decryptMessageBody(m),
      ...computeMessageReceipt({
        authorId: m.authorId,
        sentAt: m.sentAt,
        participantIds,
        readStates: convReadStates,
      }),
    }));

    const otherUser =
      conversation.type === 'DIRECT'
        ? conversation.user1Id === user.id
          ? conversation.user2
          : conversation.user1
        : null;

    res.json({
      conversation: {
        ...conversation,
        otherUser,
      },
      messages: messagesWithReceipts,
      members,
      project: { id: project?.id, name: project?.name },
    });
  } catch (error) {
    console.error('Failed to get conversation messages:', error);
    res.status(500).json({ error: 'Failed to retrieve conversation messages' });
  }
});

// POST /api/projects/:id/chat/conversations/:conversationId/messages — Post message to conversation
router.post('/projects/:id/chat/conversations/:conversationId/messages', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId, conversationId } = req.params;
    const { body } = req.body;
    const user = req.user!;

    if (!body || typeof body !== 'string' || body.trim().length === 0) {
      return res.status(400).json({ error: 'Message body cannot be empty' });
    }

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot send messages.' });
    }

    const conversation = await prisma.chatConversation.findFirst({
      where: { id: conversationId, project: { companyId: req.tenantId! } },
      include: {
        user1: { select: { id: true, name: true, role: true, avatarUrl: true } },
        user2: { select: { id: true, name: true, role: true, avatarUrl: true } },
        project: { select: { id: true, name: true } },
      },
    });

    if (!conversation || conversation.projectId !== projectId) {
      return res.status(404).json({ error: 'Conversation not found in this project' });
    }

    // Direct message privacy check
    if (conversation.type === 'DIRECT') {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: 'You cannot send messages in this private direct conversation.' });
      }
    }

    const { members } = await getProjectMembersList(projectId, req.tenantId!);

    // Collect all candidates for @mentions
    const candidateUsers = new Map<string, { id: string; name: string }>();
    members.forEach((m) => {
      candidateUsers.set(m.name.toLowerCase(), { id: m.id, name: m.name });
    });

    // Detect @mentions in body
    const mentionedUserIds: string[] = [];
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

    // Create message in database (encrypted)
    const message = await prisma.chatMessage.create({
      data: {
        projectId,
        conversationId,
        authorId: user.id,
        body: encryptedBody,
        mentions: JSON.stringify(mentionedUserIds),
      },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true },
        },
      },
    });

    // Touch conversation updatedAt
    await prisma.chatConversation.update({
      where: { id: conversationId },
      data: { updatedAt: new Date() },
    });

    // Update author's read & delivery state to now
    const now = new Date();
    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId } },
      update: { lastDeliveredAt: now, lastReadAt: now },
      create: { projectId, userId: user.id, conversationId, lastDeliveredAt: now, lastReadAt: now },
    });

    const participantIds =
      conversation.type === 'DIRECT'
        ? [conversation.user1Id, conversation.user2Id].filter((id): id is string => Boolean(id))
        : members.map((m) => m.id);
    const otherParticipants = participantIds.filter((id) => id !== user.id);
    const onlineRecipients = otherParticipants.filter((id) => isUserOnline(id));

    for (const rid of onlineRecipients) {
      await upsertDeliveryWatermark({ projectId, conversationId, userId: rid, now });
    }

    const totalRecipients = otherParticipants.length;
    const deliveredCount = onlineRecipients.length;
    const receiptStatus: ReceiptStatus =
      totalRecipients > 0 && deliveredCount >= totalRecipients ? 'delivered' : 'sent';

    const payload = {
      ...message,
      body: plaintextBody,
      conversationId,
      conversationType: conversation.type,
      receiptStatus,
      deliveredCount,
      readCount: 0,
      totalRecipients,
    };

    if (conversation.type === 'GROUP') {
      // Broadcast to project room for group chat
      emitToProject(projectId, 'chat:message', payload);

      // Send notifications to mentioned users (except sender)
      for (const mentionedId of mentionedUserIds) {
        if (mentionedId !== user.id) {
          await createNotification({
            companyId: req.tenantId!,
            userId: mentionedId,
            projectId,
            title: `Mentioned in ${conversation.project.name}`,
            message: `${user.name}: "${body.length > 80 ? body.substring(0, 80) + '...' : body}"`,
            type: 'chat_mention',
            linkUrl: `/projects/${projectId}?tab=chat`,
            isPush: true,
          });
        }
      }
    } else {
      // DIRECT conversation: ISOLATED emit to sender and recipient ONLY
      const recipientId = conversation.user1Id === user.id ? conversation.user2Id! : conversation.user1Id!;
      emitToUser(recipientId, 'chat:message', payload);
      emitToUser(user.id, 'chat:message', payload);

      // Send private notification to recipient
      await createNotification({
        companyId: req.tenantId!,
        userId: recipientId,
        projectId,
        title: `Direct message from ${user.name} (${conversation.project.name})`,
        message: body.length > 80 ? body.substring(0, 80) + '...' : body,
        type: 'chat_direct',
        linkUrl: `/projects/${projectId}?tab=chat&conversationId=${conversationId}`,
        isPush: true,
      });
    }

    res.status(201).json(payload);
  } catch (error) {
    console.error('Failed to post message:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// POST /api/projects/:id/chat/direct — Start or open a direct conversation with a project member
router.post('/projects/:id/chat/direct', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId } = req.params;
    const { recipientId } = req.body;
    const user = req.user!;

    if (!recipientId || typeof recipientId !== 'string') {
      return res.status(400).json({ error: 'Recipient ID is required' });
    }

    if (recipientId === user.id) {
      return res.status(400).json({ error: 'Cannot start a direct message conversation with yourself' });
    }

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not authorized for this project' });
    }

    // Verify recipient user existence and access within same company
    const recipientUser = await prisma.user.findFirst({
      where: { id: recipientId, companyId: req.tenantId!, deletedAt: null },
      select: { id: true, name: true, role: true, avatarUrl: true, department: true },
    });
    if (!recipientUser) {
      return res.status(404).json({ error: 'Target member not found' });
    }

    const recipientHasAccess = await canAccessProjectChat(recipientId, recipientUser.role, projectId, req.tenantId!);
    if (!recipientHasAccess) {
      return res.status(403).json({ error: 'Target member does not have access to this project' });
    }

    const conversation = await getOrCreateDirectConversation(projectId, user.id, recipientId);
    const otherUser = conversation.user1Id === user.id ? conversation.user2 : conversation.user1;

    res.json({
      conversation: {
        id: conversation.id,
        projectId: conversation.projectId,
        type: conversation.type,
        updatedAt: conversation.updatedAt,
      },
      otherUser,
    });
  } catch (error) {
    console.error('Failed to create or get direct conversation:', error);
    res.status(500).json({ error: 'Failed to initiate direct conversation' });
  }
});

// POST /api/projects/:id/chat/conversations/:conversationId/read — Mark conversation as read
router.post('/projects/:id/chat/conversations/:conversationId/read', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId, conversationId } = req.params;
    const user = req.user!;

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot access this chat.' });
    }

    const conversation = await prisma.chatConversation.findFirst({
      where: { id: conversationId, projectId },
      select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true },
    });
    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found in this project.' });
    }
    if (conversation.type === 'DIRECT' && conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
      return res.status(403).json({ error: 'You do not have permission to access this private direct conversation.' });
    }

    const now = new Date();
    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId } },
      update: { lastDeliveredAt: now, lastReadAt: now },
      create: { projectId, userId: user.id, conversationId, lastDeliveredAt: now, lastReadAt: now },
    });

    emitReceiptUpdateToConversation({
      conversation,
      userId: user.id,
      deliveredAt: now,
      readAt: now,
    });

    res.json({ success: true, deliveredAt: now.toISOString(), readAt: now.toISOString() });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update read state' });
  }
});

// Backward compatibility: GET /api/projects/:id/chat — Default group chat messages
router.get('/projects/:id/chat', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user!;
    const conversationIdQuery = req.query.conversationId as string | undefined;

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot access this chat.' });
    }

    let conversation: any;
    if (conversationIdQuery) {
      conversation = await prisma.chatConversation.findFirst({
        where: { id: conversationIdQuery, project: { companyId: req.tenantId! } },
        include: {
          user1: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
          user2: { select: { id: true, name: true, role: true, avatarUrl: true, department: true } },
        },
      });
      if (!conversation || conversation.projectId !== projectId) {
        return res.status(404).json({ error: 'Conversation not found' });
      }
      if (conversation.type === 'DIRECT' && conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: 'Access denied to this private direct conversation' });
      }
    } else {
      conversation = await getOrCreateGroupConversation(projectId);
    }

    const messages = await prisma.chatMessage.findMany({
      where: {
        OR: [
          { conversationId: conversation.id },
          conversation.type === 'GROUP' ? { projectId, conversationId: null } : { conversationId: conversation.id },
        ],
        NOT: { deletedForUserIds: { has: user.id } },
      },
      orderBy: { sentAt: 'asc' },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true },
        },
      },
    });

    const { project, members } = await getProjectMembersList(projectId, req.tenantId!);

    // Update read state automatically
    await prisma.chatReadState.upsert({
      where: {
        projectId_userId_conversationId: { projectId, userId: user.id, conversationId: conversation.id },
      },
      update: { lastReadAt: new Date() },
      create: { projectId, userId: user.id, conversationId: conversation.id, lastReadAt: new Date() },
    });

    res.json({
      conversationId: conversation.id,
      conversationType: conversation.type,
      messages: messages.map((m) => decryptMessageBody(m)),
      members,
      project: { id: project?.id, name: project?.name },
    });
  } catch (error) {
    console.error('Failed to get chat messages:', error);
    res.status(500).json({ error: 'Failed to retrieve project chat' });
  }
});

// Backward compatibility: POST /api/projects/:id/chat — Send message
router.post('/projects/:id/chat', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId } = req.params;
    const { body, conversationId: explicitConvId } = req.body;
    const user = req.user!;

    if (!body || typeof body !== 'string' || body.trim().length === 0) {
      return res.status(400).json({ error: 'Message body cannot be empty' });
    }

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot send messages.' });
    }

    let conversation: any;
    if (explicitConvId) {
      conversation = await prisma.chatConversation.findFirst({
        where: { id: explicitConvId, project: { companyId: req.tenantId! } },
        include: { project: { select: { id: true, name: true } } },
      });
      if (!conversation || conversation.projectId !== projectId) {
        return res.status(404).json({ error: 'Conversation not found' });
      }
      if (conversation.type === 'DIRECT' && conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: 'Access denied to direct conversation' });
      }
    } else {
      conversation = await getOrCreateGroupConversation(projectId);
    }

    const { project, members } = await getProjectMembersList(projectId, req.tenantId!);
    if (!project) return res.status(404).json({ error: 'Project not found' });

    // Collect candidates for @mentions
    const candidateUsers = new Map<string, { id: string; name: string }>();
    members.forEach((m) => {
      candidateUsers.set(m.name.toLowerCase(), { id: m.id, name: m.name });
    });

    const mentionedUserIds: string[] = [];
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
        mentions: JSON.stringify(mentionedUserIds),
      },
      include: {
        author: {
          select: { id: true, name: true, role: true, avatarUrl: true, department: true },
        },
      },
    });

    await prisma.chatConversation.update({
      where: { id: conversation.id },
      data: { updatedAt: new Date() },
    });

    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId: conversation.id } },
      update: { lastDeliveredAt: new Date(), lastReadAt: new Date() },
      create: { projectId, userId: user.id, conversationId: conversation.id, lastDeliveredAt: new Date(), lastReadAt: new Date() },
    });

    const payload = {
      ...message,
      body: plaintextBody,
      conversationId: conversation.id,
      conversationType: conversation.type,
    };

    if (conversation.type === 'GROUP') {
      emitToProject(projectId, 'chat:message', payload);

      for (const mentionedId of mentionedUserIds) {
        if (mentionedId !== user.id) {
          await createNotification({
            companyId: req.tenantId!,
            userId: mentionedId,
            projectId,
            title: `Mentioned in ${project.name}`,
            message: `${user.name}: "${body.length > 80 ? body.substring(0, 80) + '...' : body}"`,
            type: 'chat_mention',
            linkUrl: `/projects/${projectId}?tab=chat`,
            isPush: true,
          });
        }
      }
    } else {
      const recipientId = conversation.user1Id === user.id ? conversation.user2Id! : conversation.user1Id!;
      emitToUser(recipientId, 'chat:message', payload);
      emitToUser(user.id, 'chat:message', payload);

      await createNotification({
        companyId: req.tenantId!,
        userId: recipientId,
        projectId,
        title: `Direct message from ${user.name} (${project.name})`,
        message: body.length > 80 ? body.substring(0, 80) + '...' : body,
        type: 'chat_direct',
        linkUrl: `/projects/${projectId}?tab=chat&conversationId=${conversation.id}`,
        isPush: true,
      });
    }

    res.status(201).json(payload);
  } catch (error) {
    console.error('Failed to post message:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// Backward compatibility: POST /api/projects/:id/chat/read — Mark group chat as read
router.post('/projects/:id/chat/read', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user!;

    const hasAccess = await canAccessProjectChat(user.id, user.role, projectId, req.tenantId!);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot access this chat.' });
    }

    const group = await getOrCreateGroupConversation(projectId);

    await prisma.chatReadState.upsert({
      where: { projectId_userId_conversationId: { projectId, userId: user.id, conversationId: group.id } },
      update: { lastReadAt: new Date() },
      create: { projectId, userId: user.id, conversationId: group.id, lastReadAt: new Date() },
    });

    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update read state' });
  }
});

// GET /api/chat/unread-counts — Get unread count map for current user across projects & conversations
router.get('/chat/unread-counts', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);

    const projects = await prisma.project.findMany({
      where: ctx.isExecutive
        ? { companyId: req.tenantId! }
        : { companyId: req.tenantId!, id: { in: ctx.authorizedProjectIds } },
      select: { id: true },
    });

    const projectIds = projects.map((p) => p.id);

    const readStates = await prisma.chatReadState.findMany({
      where: { userId: user.id },
    });
    const readStateMap = new Map(readStates.map((rs) => [rs.conversationId || rs.projectId, rs.lastReadAt]));

    const conversations = await prisma.chatConversation.findMany({
      where: {
        projectId: { in: projectIds },
        OR: [
          { type: 'GROUP' },
          { user1Id: user.id },
          { user2Id: user.id },
        ],
      },
      select: { id: true, projectId: true, type: true },
    });

    const unreadCounts: Record<string, number> = {};
    const unreadByConversation: Record<string, number> = {};

    for (const conv of conversations) {
      const lastRead = readStateMap.get(conv.id) || readStateMap.get(conv.projectId) || new Date(0);
      const count = await prisma.chatMessage.count({
        where: {
          conversationId: conv.id,
          sentAt: { gt: lastRead },
          authorId: { not: user.id },
          NOT: { deletedForUserIds: { has: user.id } },
        },
      });
      if (count > 0) {
        unreadCounts[conv.projectId] = (unreadCounts[conv.projectId] || 0) + count;
        unreadByConversation[conv.id] = count;
      }
    }

    res.json({ unreadCounts, unreadByConversation });
  } catch (error) {
    console.error('Failed to get chat unread counts:', error);
    res.status(500).json({ error: 'Failed to get unread counts' });
  }
});

// DELETE /api/chat/messages/:messageId & POST /api/chat/messages/:messageId/delete
async function handleDeleteChatMessage(req: AuthRequest, res: Response) {
  try {
    const { messageId } = req.params;
    const rawScope = req.body?.scope ?? req.query?.scope;
    const scope = rawScope === 'me' || rawScope === 'permanent' ? rawScope : null;
    const user = req.user!;

    if (!scope) {
      return res.status(400).json({ error: 'Invalid delete scope. Expected "me" or "permanent".' });
    }

    const message = await prisma.chatMessage.findFirst({
      where: {
        id: messageId,
        project: { companyId: req.tenantId! },
      },
      include: {
        conversation: {
          select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true },
        },
      },
    });

    if (!message) {
      return res.status(404).json({ error: 'Message not found' });
    }

    const conversation =
      message.conversation || (await getOrCreateGroupConversation(message.projectId));

    // Verify participant & tenant access
    if (conversation.type === 'DIRECT') {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: 'You are not a participant in this conversation.' });
      }
    } else {
      const hasAccess = await canAccessProjectChat(user.id, user.role, message.projectId, req.tenantId!);
      if (!hasAccess) {
        return res.status(403).json({ error: 'You are not a member of this project and cannot modify this chat.' });
      }
    }

    const fetchLatestVisible = async (forUserId?: string) => {
      const latest = await prisma.chatMessage.findFirst({
        where: {
          OR: [
            { conversationId: conversation.id },
            conversation.type === 'GROUP'
              ? { projectId: message.projectId, conversationId: null }
              : { conversationId: conversation.id },
          ],
          ...(forUserId ? { NOT: { deletedForUserIds: { has: forUserId } } } : {}),
        },
        orderBy: { sentAt: 'desc' },
        include: { author: { select: { id: true, name: true } } },
      });
      return latest ? decryptMessageBody(latest) : null;
    };

    if (scope === 'me') {
      const nextDeletedFor = Array.from(new Set([...(message.deletedForUserIds || []), user.id]));
      await prisma.chatMessage.update({
        where: { id: messageId },
        data: { deletedForUserIds: nextDeletedFor },
      });

      const newLastMessage = await fetchLatestVisible(user.id);
      const eventPayload = {
        conversationId: conversation.id,
        projectId: message.projectId,
        messageId,
        scope: 'me' as const,
        newLastMessage,
      };
      emitToUser(user.id, 'chat:message:deleted', eventPayload);
      return res.json({ success: true, ...eventPayload });
    }

    // scope === 'permanent': strictly sender-only
    if (message.authorId !== user.id) {
      return res.status(403).json({ error: 'Only the sender can permanently delete a message.' });
    }

    await prisma.chatMessage.delete({
      where: { id: messageId },
    });

    const newLastMessage = await fetchLatestVisible();
    const eventPayload = {
      conversationId: conversation.id,
      projectId: message.projectId,
      messageId,
      scope: 'permanent' as const,
      newLastMessage,
    };

    if (conversation.type === 'GROUP') {
      emitToProject(message.projectId, 'chat:message:deleted', eventPayload);
    } else {
      if (conversation.user1Id) emitToUser(conversation.user1Id, 'chat:message:deleted', eventPayload);
      if (conversation.user2Id) emitToUser(conversation.user2Id, 'chat:message:deleted', eventPayload);
    }

    return res.json({ success: true, ...eventPayload });
  } catch (error) {
    console.error('[Chat] Failed to delete message:', error);
    return res.status(500).json({ error: 'Failed to delete message' });
  }
}

router.delete('/chat/messages/:messageId', requireAuth, handleDeleteChatMessage);
router.post('/chat/messages/:messageId/delete', requireAuth, handleDeleteChatMessage);

export default router;
