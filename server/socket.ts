import { Server as SocketIOServer, Socket } from 'socket.io';
import type { Server as HTTPServer } from 'http';
import { prisma } from '../lib/prisma.js';
import {
  canAccessProjectChat,
  emitReceiptUpdateToConversation,
  getConversationParticipantIds,
  markAllUndeliveredForUser,
  upsertDeliveryWatermark,
} from './routes/chat.js';
import { extractSessionTokenFromCookies, verifySessionToken } from './utils/sessionToken.js';
import { isAllowedOrigin } from './utils/origins.js';

let io: SocketIOServer | null = null;

// Ephemeral in-memory map: socket.id -> Map<conversationId, { projectId }>
const activeTypingBySocket = new Map<string, Map<string, { projectId: string }>>();

export function isUserOnline(userId: string): boolean {
  if (!io || !userId) return false;
  const room = io.sockets.adapter.rooms.get(`user:${userId}`);
  return Boolean(room && room.size > 0);
}

// Helper to verify a signed session token and attach the active user to the socket
async function authenticateSocketToken(socket: Socket, token: string | null | undefined): Promise<boolean> {
  const verified = verifySessionToken(token);
  if (!verified?.userId) {
    return false;
  }

  try {
    const user = await (prisma.user as any).findFirst({
      where: {
        id: verified.userId,
        deletedAt: null,
        isSignupCompleted: true,
      },
      select: { id: true, name: true, email: true, role: true, companyId: true },
    });

    if (user) {
      socket.data.userId = user.id;
      socket.data.user = user;
      return true;
    }
  } catch (err) {
    console.error('[Socket] User lookup error:', err);
  }
  return false;
}

export function initSocket(httpServer: HTTPServer): SocketIOServer {
  io = new SocketIOServer(httpServer, {
    cors: {
      origin: (origin, callback) => {
        if (!origin || isAllowedOrigin(origin)) {
          return callback(null, true);
        }
        return callback(new Error('Not allowed by CORS'));
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
    pingInterval: 25000,
    pingTimeout: 20000,
    transports: ['websocket', 'polling'],
    allowEIO3: true,
  });

  // Fail-closed Socket Authentication Middleware
  io.use(async (socket: Socket, next) => {
    try {
      let token: string | null = null;

      if (typeof socket.handshake.auth?.token === 'string' && socket.handshake.auth.token.trim()) {
        token = socket.handshake.auth.token.trim();
      } else {
        const authHeader = socket.handshake.headers.authorization;
        if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
          token = authHeader.substring(7).trim();
        } else if (typeof socket.handshake.headers.cookie === 'string') {
          token = extractSessionTokenFromCookies(socket.handshake.headers.cookie);
        }
      }

      const isAuthenticated = await authenticateSocketToken(socket, token);
      if (!isAuthenticated) {
        return next(new Error('Unauthorized'));
      }

      return next();
    } catch (err) {
      console.error('[Socket] Authentication middleware error:', err);
      return next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket: Socket) => {
    // Join authenticated user's private room for direct notifications
    const authenticatedUserId = socket.data?.userId as string | undefined;
    const authenticatedUser = socket.data?.user as
      | { id: string; name: string; role: string; companyId?: number | null }
      | undefined;

    if (authenticatedUserId) {
      socket.join(`user:${authenticatedUserId}`);
      if (authenticatedUser?.companyId) {
        void markAllUndeliveredForUser(authenticatedUserId, authenticatedUser.companyId);
      }
    }

    const resolveAuthorizedConversation = async (conversationId?: string) => {
      if (!conversationId || typeof conversationId !== 'string' || !authenticatedUser?.id || !authenticatedUser.companyId) {
        return null;
      }
      const conv = await prisma.chatConversation.findFirst({
        where: { id: conversationId, project: { companyId: authenticatedUser.companyId } },
        select: { id: true, projectId: true, type: true, user1Id: true, user2Id: true },
      });
      if (!conv) return null;

      if (conv.type === 'DIRECT') {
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

    const handleTypingEvent = async (conversationId: string | undefined, isTyping: boolean) => {
      try {
        if (!authenticatedUser?.id || !conversationId) return;
        const resolved = await resolveAuthorizedConversation(conversationId);
        if (!resolved) return;

        const { conv, otherParticipantIds } = resolved;
        let socketMap = activeTypingBySocket.get(socket.id);
        if (isTyping) {
          if (!socketMap) {
            socketMap = new Map();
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
          userName: authenticatedUser.name || 'Team Member',
          isTyping,
        };

        for (const recipientId of otherParticipantIds) {
          emitToUser(recipientId, 'chat:typing:update', updatePayload);
        }
      } catch (err) {
        console.error('[Socket] Typing event error:', err);
      }
    };

    // Join Project Room with membership check (uses socket.data.userId exclusively)
    socket.on('join:project', async (data: string | { projectId: string }, callback?: (res: any) => void) => {
      try {
        const projectId = typeof data === 'string' ? data : data?.projectId;

        if (!projectId || typeof projectId !== 'string') {
          if (callback) callback({ error: 'Project ID is required' });
          return;
        }

        const user = socket.data?.user;
        const userId = socket.data?.userId as string | undefined;

        if (!userId || !user?.id) {
          if (callback) callback({ error: 'Unauthorized: Authentication required' });
          return;
        }

        // Check permission using unified canAccessProjectChat
        const hasAccess = await canAccessProjectChat(userId, user.role, projectId);
        if (!hasAccess) {
          console.warn(`[Socket] Access denied: User ${user.name} (${userId}) cannot access project ${projectId}`);
          if (callback) callback({ error: 'Unauthorized to join project room' });
          return;
        }

        socket.join(`project:${projectId}`);
        console.log(`[Socket] User ${user.name} (${userId}) successfully joined project:${projectId}`);
        if (callback) callback({ success: true, room: `project:${projectId}` });
      } catch (err) {
        console.error('[Socket] Failed to join project room:', err);
        if (callback) callback({ error: 'Failed to join room' });
      }
    });

    // Leave Project Room
    socket.on('leave:project', (data: string | { projectId: string }) => {
      const projectId = typeof data === 'string' ? data : data?.projectId;
      if (projectId && typeof projectId === 'string') {
        socket.leave(`project:${projectId}`);
      }
    });

    // Ephemeral WhatsApp-style Typing Indicators (Direct + Group)
    socket.on('chat:typing:start', (payload: { conversationId?: string }) => {
      void handleTypingEvent(payload?.conversationId, true);
    });

    socket.on('chat:typing:stop', (payload: { conversationId?: string }) => {
      void handleTypingEvent(payload?.conversationId, false);
    });

    // Backward-compatible aliases
    socket.on('typing:start', (payload: { conversationId?: string }) => {
      void handleTypingEvent(payload?.conversationId, true);
    });

    socket.on('typing:stop', (payload: { conversationId?: string }) => {
      void handleTypingEvent(payload?.conversationId, false);
    });

    // Delivery acknowledgment from recipient socket
    socket.on('chat:message:delivered', async (payload: { conversationId?: string }) => {
      try {
        if (!authenticatedUser?.id || !payload?.conversationId) return;
        const resolved = await resolveAuthorizedConversation(payload.conversationId);
        if (!resolved) return;

        const now = await upsertDeliveryWatermark({
          projectId: resolved.conv.projectId,
          conversationId: resolved.conv.id,
          userId: authenticatedUser.id,
        });

        emitReceiptUpdateToConversation({
          conversation: resolved.conv,
          userId: authenticatedUser.id,
          deliveredAt: now,
        });
      } catch (err) {
        console.error('[Socket] chat:message:delivered error:', err);
      }
    });

    // Read receipt from recipient socket
    socket.on('chat:messages:read', async (payload: { conversationId?: string }) => {
      try {
        if (!authenticatedUser?.id || !payload?.conversationId) return;
        const resolved = await resolveAuthorizedConversation(payload.conversationId);
        if (!resolved) return;

        const now = new Date();
        await prisma.chatReadState.upsert({
          where: {
            projectId_userId_conversationId: {
              projectId: resolved.conv.projectId,
              userId: authenticatedUser.id,
              conversationId: resolved.conv.id,
            },
          },
          update: { lastDeliveredAt: now, lastReadAt: now },
          create: {
            projectId: resolved.conv.projectId,
            userId: authenticatedUser.id,
            conversationId: resolved.conv.id,
            lastDeliveredAt: now,
            lastReadAt: now,
          },
        });

        emitReceiptUpdateToConversation({
          conversation: resolved.conv,
          userId: authenticatedUser.id,
          deliveredAt: now,
          readAt: now,
        });
      } catch (err) {
        console.error('[Socket] chat:messages:read error:', err);
      }
    });

    socket.on('disconnect', () => {
      const tracked = activeTypingBySocket.get(socket.id);
      if (tracked && tracked.size > 0) {
        for (const [convId] of tracked.entries()) {
          void handleTypingEvent(convId, false);
        }
      }
      activeTypingBySocket.delete(socket.id);
    });
  });

  return io;
}

export function getIO(): SocketIOServer | null {
  return io;
}

export function emitToUser(userId: string, event: string, data: any) {
  if (io) {
    io.to(`user:${userId}`).emit(event, data);
  }
}

export function emitToProject(projectId: string, event: string, data: any) {
  if (io) {
    const room = `project:${projectId}`;
    const socketsInRoom = io.sockets.adapter.rooms.get(room);
    const count = socketsInRoom ? socketsInRoom.size : 0;
    console.log(`[Socket] emitToProject -> room: ${room}, event: ${event}, subscribers: ${count}`);
    io.to(room).emit(event, data);
  } else {
    console.warn('[Socket] emitToProject called before io is initialized');
  }
}
