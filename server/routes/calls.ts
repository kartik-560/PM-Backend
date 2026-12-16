import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { canAccessProjectChat } from './chat.js';
import { mintAgoraVoiceToken } from '../utils/agoraCalls.js';

const router = Router();

const CallTokenSchema = z.object({
  conversationId: z.string().trim().min(1, 'conversationId is required'),
  type: z.enum(['direct', 'group']).optional(),
});

// POST /api/calls/token - Mint a 30-minute Agora RTC voice token for an authorized chat conversation
router.post('/token', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const companyId = req.tenantId!;

    const parsed = CallTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid request' });
    }

    const { conversationId } = parsed.data;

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
