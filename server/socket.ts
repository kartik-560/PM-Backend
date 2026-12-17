import crypto from 'crypto';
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
import { buildTenantChannelName, deriveAgoraUid } from './utils/agoraCalls.js';
import { sendPushToUser } from './services/pushService.js';

let io: SocketIOServer | null = null;

// Ephemeral in-memory map: socket.id -> Map<conversationId, { projectId }>
const activeTypingBySocket = new Map<string, Map<string, { projectId: string }>>();

interface CallParticipantInfo {
  id: string;
  name: string;
  uid: number;
}

interface CallSession {
  callId: string;
  companyId: number;
  conversationId: string;
  projectId: string;
  type: 'direct' | 'group';
  channelName: string;
  callerId: string;
  callerName: string;
  groupName?: string;
  targetUserIds: string[];
  joinedUserIds: Set<string>;
  participantInfo: Map<string, CallParticipantInfo>;
  timeoutHandle?: NodeJS.Timeout;
  createdAt: number;
}

const activeCalls = new Map<string, CallSession>();
const busyUsers = new Map<string, string>(); // userId -> callId

function cleanupCallSession(callId: string) {
  const session = activeCalls.get(callId);
  if (!session) return;
  if (session.timeoutHandle) {
    clearTimeout(session.timeoutHandle);
    session.timeoutHandle = undefined;
  }
  for (const uid of session.joinedUserIds) {
    if (busyUsers.get(uid) === callId) {
      busyUsers.delete(uid);
    }
  }
  if (busyUsers.get(session.callerId) === callId) {
    busyUsers.delete(session.callerId);
  }
  activeCalls.delete(callId);
}

function getAllInvolvedUserIds(session: CallSession): string[] {
  return Array.from(new Set([session.callerId, ...session.targetUserIds, ...session.joinedUserIds]));
}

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

        // Re-emit any still-ringing incoming call to this newly connected socket (cold-launch / reconnect sync)
        for (const session of activeCalls.values()) {
          if (
            session.companyId === authenticatedUser.companyId &&
            session.targetUserIds.includes(authenticatedUserId) &&
            !session.joinedUserIds.has(authenticatedUserId)
          ) {
            const callerInfo = session.participantInfo.get(session.callerId) || {
              id: session.callerId,
              name: 'Caller',
              uid: 0,
            };
            socket.emit('call:incoming', {
              callId: session.callId,
              conversationId: session.conversationId,
              projectId: session.projectId,
              type: session.type,
              channelName: session.channelName,
              caller: { id: callerInfo.id, name: callerInfo.name },
              groupName: session.groupName,
            });
          }
        }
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

    // ── Voice Call Signaling (In-Memory Ephemeral State) ───────────────────
    const handleUserLeaveOrEndCall = (userId: string, callId: string, reason: 'ended' | 'disconnected' = 'ended') => {
      const session = activeCalls.get(callId);
      if (!session) return;

      session.joinedUserIds.delete(userId);
      session.participantInfo.delete(userId);
      if (busyUsers.get(userId) === callId) {
        busyUsers.delete(userId);
      }

      const shouldTerminate =
        session.type === 'direct' ||
        session.joinedUserIds.size <= 1;

      if (shouldTerminate) {
        const involved = getAllInvolvedUserIds(session);
        cleanupCallSession(callId);
        for (const uid of involved) {
          emitToUser(uid, 'call:ended', {
            callId,
            conversationId: session.conversationId,
            reason,
            endedBy: userId,
          });
        }
      } else {
        const remainingParticipants = Array.from(session.participantInfo.values());
        for (const uid of session.joinedUserIds) {
          emitToUser(uid, 'call:participant:left', {
            callId,
            conversationId: session.conversationId,
            userId,
            participants: remainingParticipants,
          });
        }
      }
    };

    socket.on(
      'call:initiate',
      async (
        payload: { conversationId?: string; type?: 'direct' | 'group' },
        callback?: (res: any) => void
      ) => {
        try {
          if (!authenticatedUser?.id || !authenticatedUser.companyId || !payload?.conversationId) {
            callback?.({ error: 'Invalid call request' });
            return;
          }

          if (busyUsers.has(authenticatedUser.id)) {
            callback?.({ error: 'You are already in an active call.' });
            return;
          }

          const resolved = await resolveAuthorizedConversation(payload.conversationId);
          if (!resolved) {
            callback?.({ error: 'Conversation not found or access denied.' });
            return;
          }

          const { conv, otherParticipantIds } = resolved;
          const callType: 'direct' | 'group' = conv.type === 'DIRECT' ? 'direct' : 'group';

          if (callType === 'direct') {
            const targetId = otherParticipantIds[0];
            if (!targetId) {
              callback?.({ error: 'Recipient not found.' });
              return;
            }
            if (busyUsers.has(targetId)) {
              socket.emit('call:busy', { conversationId: conv.id, targetUserId: targetId });
              callback?.({ error: 'User is busy on another call.', busy: true });
              return;
            }
            if (!isUserOnline(targetId)) {
              const pushSubCount = await prisma.pushSubscription.count({
                where: { companyId: authenticatedUser.companyId, userId: targetId },
              });
              if (pushSubCount === 0) {
                socket.emit('call:unavailable', {
                  conversationId: conv.id,
                  message: 'User is currently offline.',
                });
                callback?.({ error: 'User is currently offline.', offline: true });
                return;
              }
            }
          } else if (otherParticipantIds.length === 0) {
            socket.emit('call:unavailable', {
              conversationId: conv.id,
              message: 'No other members available in this group.',
            });
            callback?.({ error: 'No other members available in this group.' });
            return;
          }

          let groupName: string | undefined;
          if (callType === 'group') {
            const proj = await prisma.project.findUnique({
              where: { id: conv.projectId },
              select: { name: true },
            });
            groupName = proj?.name || 'Group Discussion';
          }

          const callId = crypto.randomUUID();
          const channelName = buildTenantChannelName(authenticatedUser.companyId, conv.id);
          const callerInfo: CallParticipantInfo = {
            id: authenticatedUser.id,
            name: authenticatedUser.name || 'Team Member',
            uid: deriveAgoraUid(authenticatedUser.id),
          };

          const session: CallSession = {
            callId,
            companyId: authenticatedUser.companyId,
            conversationId: conv.id,
            projectId: conv.projectId,
            type: callType,
            channelName,
            callerId: authenticatedUser.id,
            callerName: callerInfo.name,
            groupName,
            targetUserIds: otherParticipantIds,
            joinedUserIds: new Set([authenticatedUser.id]),
            participantInfo: new Map([[authenticatedUser.id, callerInfo]]),
            createdAt: Date.now(),
          };

          // Auto-timeout unanswered calls after 50 seconds to allow cold-booted PWAs to connect
          session.timeoutHandle = setTimeout(() => {
            const live = activeCalls.get(callId);
            if (!live) return;
            if (live.joinedUserIds.size <= 1) {
              const involved = getAllInvolvedUserIds(live);
              cleanupCallSession(callId);
              for (const uid of involved) {
                emitToUser(uid, 'call:missed', {
                  callId,
                  conversationId: live.conversationId,
                });
              }
            }
          }, 50_000);

          activeCalls.set(callId, session);
          busyUsers.set(authenticatedUser.id, callId);

          const participants = Array.from(session.participantInfo.values());
          socket.emit('call:started', {
            callId,
            conversationId: conv.id,
            projectId: conv.projectId,
            type: callType,
            channelName,
            groupName,
            participants,
          });
          callback?.({
            ok: true,
            callId,
            channelName,
            type: callType,
            groupName,
            participants,
          });

          for (const targetId of otherParticipantIds) {
            emitToUser(targetId, 'call:incoming', {
              callId,
              conversationId: conv.id,
              projectId: conv.projectId,
              type: callType,
              channelName,
              caller: { id: callerInfo.id, name: callerInfo.name },
              groupName,
            });

            const pushParams = new URLSearchParams({
              incomingCallId: callId,
              conversationId: conv.id,
              callType,
              callerName: callerInfo.name,
            });
            if (groupName) {
              pushParams.set('groupName', groupName);
            }

            void sendPushToUser({
              companyId: authenticatedUser.companyId,
              userId: targetId,
              title:
                callType === 'group'
                  ? `Incoming Group Call (${groupName || 'Chat'})`
                  : `Incoming Call from ${callerInfo.name}`,
              body:
                callType === 'group'
                  ? `${callerInfo.name} started a voice call`
                  : 'Tap to answer voice call',
              url: `/dashboard?${pushParams.toString()}`,
              tag: `call-${callId}`,
              ttlSeconds: 50,
              urgency: 'high',
              data: {
                type: 'INCOMING_CALL',
                callId,
                conversationId: conv.id,
                projectId: conv.projectId,
                callType,
                callerId: callerInfo.id,
                callerName: callerInfo.name,
                groupName: groupName || null,
              },
            });
          }
        } catch (err) {
          console.error('[Socket] call:initiate error:', err);
          callback?.({ error: 'Failed to initiate call' });
        }
      }
    );

    socket.on('call:check', (payload: { callId?: string }, callback?: (res: any) => void) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !authenticatedUser.companyId || !callId) {
          return callback?.({ active: false });
        }
        const session = activeCalls.get(callId);
        if (
          !session ||
          session.companyId !== authenticatedUser.companyId ||
          !session.targetUserIds.includes(authenticatedUser.id) ||
          session.joinedUserIds.has(authenticatedUser.id)
        ) {
          return callback?.({ active: false });
        }
        const callerInfo = session.participantInfo.get(session.callerId) || {
          id: session.callerId,
          name: 'Caller',
          uid: 0,
        };
        return callback?.({
          active: true,
          call: {
            callId: session.callId,
            conversationId: session.conversationId,
            projectId: session.projectId,
            type: session.type,
            channelName: session.channelName,
            caller: { id: callerInfo.id, name: callerInfo.name },
            groupName: session.groupName,
          },
        });
      } catch (err) {
        console.error('[Socket] call:check error:', err);
        return callback?.({ active: false });
      }
    });

    socket.on('call:accept', async (payload: { callId?: string }, callback?: (res: any) => void) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !authenticatedUser.companyId || !callId) {
          callback?.({ error: 'Invalid call accept payload' });
          return;
        }

        const session = activeCalls.get(callId);
        if (!session || session.companyId !== authenticatedUser.companyId) {
          callback?.({ error: 'Call has ended or is no longer available.' });
          return;
        }

        if (!session.targetUserIds.includes(authenticatedUser.id)) {
          callback?.({ error: 'You are not invited to this call.' });
          return;
        }

        if (session.timeoutHandle) {
          clearTimeout(session.timeoutHandle);
          session.timeoutHandle = undefined;
        }

        const accepterInfo: CallParticipantInfo = {
          id: authenticatedUser.id,
          name: authenticatedUser.name || 'Team Member',
          uid: deriveAgoraUid(authenticatedUser.id),
        };
        session.joinedUserIds.add(authenticatedUser.id);
        session.participantInfo.set(authenticatedUser.id, accepterInfo);
        busyUsers.set(authenticatedUser.id, callId);

        const participants = Array.from(session.participantInfo.values());

        // Stop ringing on accepter's other open tabs
        emitToUser(authenticatedUser.id, 'call:handled', {
          callId,
          action: 'accepted',
        });

        // Notify caller and all joined participants
        for (const uid of session.joinedUserIds) {
          emitToUser(uid, 'call:accepted', {
            callId,
            conversationId: session.conversationId,
            acceptedBy: accepterInfo,
            participants,
          });
        }

        callback?.({
          ok: true,
          callId,
          conversationId: session.conversationId,
          projectId: session.projectId,
          type: session.type,
          channelName: session.channelName,
          groupName: session.groupName,
          participants,
        });
      } catch (err) {
        console.error('[Socket] call:accept error:', err);
        callback?.({ error: 'Failed to accept call' });
      }
    });

    socket.on('call:reject', (payload: { callId?: string }) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !callId) return;
        const session = activeCalls.get(callId);
        if (!session || session.companyId !== authenticatedUser.companyId) return;

        emitToUser(authenticatedUser.id, 'call:handled', {
          callId,
          action: 'rejected',
        });

        if (session.type === 'direct' && session.joinedUserIds.size <= 1) {
          cleanupCallSession(callId);
          emitToUser(session.callerId, 'call:rejected', {
            callId,
            conversationId: session.conversationId,
            rejectedBy: {
              id: authenticatedUser.id,
              name: authenticatedUser.name || 'Team Member',
            },
          });
        }
      } catch (err) {
        console.error('[Socket] call:reject error:', err);
      }
    });

    socket.on('call:cancel', (payload: { callId?: string }) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !callId) return;
        const session = activeCalls.get(callId);
        if (!session || session.callerId !== authenticatedUser.id) return;

        const involved = getAllInvolvedUserIds(session);
        cleanupCallSession(callId);
        for (const uid of involved) {
          emitToUser(uid, 'call:ended', {
            callId,
            conversationId: session.conversationId,
            reason: 'cancelled',
            endedBy: authenticatedUser.id,
          });
        }
      } catch (err) {
        console.error('[Socket] call:cancel error:', err);
      }
    });

    socket.on('call:end', (payload: { callId?: string }) => {
      try {
        const callId = payload?.callId;
        if (!authenticatedUser?.id || !callId) return;
        handleUserLeaveOrEndCall(authenticatedUser.id, callId, 'ended');
      } catch (err) {
        console.error('[Socket] call:end error:', err);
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

      if (authenticatedUserId) {
        const userRoom = io?.sockets.adapter.rooms.get(`user:${authenticatedUserId}`);
        const remaining = userRoom ? userRoom.size : 0;
        if (remaining === 0) {
          const activeCallId = busyUsers.get(authenticatedUserId);
          if (activeCallId) {
            handleUserLeaveOrEndCall(authenticatedUserId, activeCallId, 'disconnected');
          }
        }
      }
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
