import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { canAccessProjectChat } from './chat.js';
import { mintAgoraVoiceToken, mintAgoraVoiceTokenForChannel } from '../utils/agoraCalls.js';
import { getAuthorizedCallSession, isUserBusyInCall, isUserOnline } from '../socket.js';

const router = Router();

const CallTokenSchema = z
  .object({
    callId: z.string().trim().min(1).optional(),
    conversationId: z.string().trim().min(1).optional(),
    type: z.enum(['direct', 'group']).optional(),
  })
  .refine((data) => Boolean(data.callId || data.conversationId), {
    message: 'callId or conversationId is required',
  });

// GET /api/calls/directory - List active company members with live presence & server-side pagination
router.get('/directory', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const companyId = req.tenantId!;

    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const presenceFilter = req.query.presence === 'online' ? 'online' : 'all';
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const requestedPage = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const requestedLimit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '10'), 10) || 10));

    const where: any = {
      companyId,
      deletedAt: null,
      id: { not: user.id },
    };

    if (rawSearch) {
      where.OR = [
        { name: { contains: rawSearch, mode: 'insensitive' } },
        { email: { contains: rawSearch, mode: 'insensitive' } },
        { role: { contains: rawSearch, mode: 'insensitive' } },
        { department: { contains: rawSearch, mode: 'insensitive' } },
        { roleDefinition: { is: { name: { contains: rawSearch, mode: 'insensitive' } } } },
      ];
    }

    const users = await prisma.user.findMany({
      where,
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        department: true,
        avatarUrl: true,
        roleDefinition: {
          select: { name: true },
        },
      },
      orderBy: { name: 'asc' },
    });

    const mapped = users.map((u) => {
      const presence: 'online' | 'in_call' | 'offline' = isUserBusyInCall(u.id)
        ? 'in_call'
        : isUserOnline(u.id)
          ? 'online'
          : 'offline';

      return {
        id: u.id,
        name: u.name,
        email: u.email || null,
        role: u.roleDefinition?.name || u.role || 'Member',
        department: u.department || null,
        avatarUrl: u.avatarUrl || null,
        presence,
      };
    });

    const totalAll = mapped.length;
    const onlineCount = mapped.filter((m) => m.presence === 'online').length;
    const filtered = presenceFilter === 'online' ? mapped.filter((m) => m.presence === 'online') : mapped;

    if (!hasPagination) {
      return res.json({
        members: filtered,
        pagination: {
          total: filtered.length,
          totalAll,
          onlineCount,
          page: 1,
          limit: filtered.length || 10,
          totalPages: 1,
        },
      });
    }

    const totalPages = Math.max(1, Math.ceil(filtered.length / requestedLimit));
    const safePage = Math.min(requestedPage, totalPages);
    const start = (safePage - 1) * requestedLimit;
    const members = filtered.slice(start, start + requestedLimit);

    return res.json({
      members,
      pagination: {
        total: filtered.length,
        totalAll,
        onlineCount,
        page: safePage,
        limit: requestedLimit,
        totalPages,
      },
    });
  } catch (error) {
    console.error('[Calls] Failed to load company call directory:', error);
    return res.status(500).json({ error: 'Failed to load company call directory' });
  }
});

// POST /api/calls/token - Mint a 30-minute Agora RTC voice token for an authorized call or conversation
router.post('/token', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const companyId = req.tenantId!;

    const parsed = CallTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid request' });
    }

    const { callId, conversationId } = parsed.data;

    if (callId) {
      const session = getAuthorizedCallSession(callId, user.id, companyId);
      if (!session) {
        return res.status(403).json({
          error: 'Forbidden: Call is no longer active or you are not an authorized participant.',
        });
      }

      const minted = mintAgoraVoiceTokenForChannel(session.channelName, user.id);
      if (!minted) {
        return res.status(503).json({
          error: 'Voice calling is not configured on the server (missing AGORA_APP_ID or AGORA_APP_CERTIFICATE).',
        });
      }

      return res.json(minted);
    }

    if (!conversationId) {
      return res.status(400).json({ error: 'callId or conversationId is required' });
    }

    const conversation = await prisma.chatConversation.findFirst({
      where: {
        id: conversationId,
        project: { companyId },
      },
      select: {
        id: true,
        projectId: true,
        type: true,
        user1Id: true,
        user2Id: true,
      },
    });

    if (!conversation) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    if (conversation.type === 'DIRECT') {
      if (conversation.user1Id !== user.id && conversation.user2Id !== user.id) {
        return res.status(403).json({ error: 'Forbidden: You are not a participant of this conversation.' });
      }
    } else {
      const hasAccess = await canAccessProjectChat(user.id, user.role, conversation.projectId, companyId);
      if (!hasAccess) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to this group chat.' });
      }
    }

    const minted = mintAgoraVoiceToken(companyId, conversation.id, user.id);
    if (!minted) {
      return res.status(503).json({
        error: 'Voice calling is not configured on the server (missing AGORA_APP_ID or AGORA_APP_CERTIFICATE).',
      });
    }

    return res.json(minted);
  } catch (error) {
    console.error('[Calls] Failed to mint Agora token:', error);
    return res.status(500).json({ error: 'Failed to generate voice call token' });
  }
});

export default router;
