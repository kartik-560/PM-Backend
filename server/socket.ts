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
import {
  cleanupZombieCallsOnStartup,
  recordCallAccepted,
  recordCallEndOrLeave,
  recordCallInitiated,
  recordCallMemberAdded,
  recordCallMissedTimeout,
  recordCallRejected,
} from './services/callHistoryService.js';

let io: SocketIOServer | null = null;

// Ephemeral in-memory map: socket.id -> Map<conversationId, { projectId }>
const activeTypingBySocket = new Map<string, Map<string, { projectId: string }>>();

interface CallParticipantInfo {
  id: string;
  name: string;
  uid: number;
  joinedAt: number;
}

interface InvitedUserState {
  id: string;
  name: string;
  invitedAt: number;
  timeoutHandle?: NodeJS.Timeout;
}

export interface CallSession {
  callId: string;
  companyId: number;
  conversationId: string;
  projectId: string;
  type: 'direct' | 'group';
  channelName: string;
  hostId: string;
  callerId: string;
  callerName: string;
  label: string;
  groupName?: string;
  participants: Map<string, CallParticipantInfo>;
  invitedUsers: Map<string, InvitedUserState>;
  createdAt: number;
  connectedAt?: number;
}

const MAX_CALL_PARTICIPANTS = 8;
const activeCalls = new Map<string, CallSession>();
const busyUsers = new Map<string, string>(); // userId -> callId

export function isUserBusyInCall(userId: string): boolean {
  return Boolean(userId && busyUsers.has(userId));
}

export function getAuthorizedCallSession(
  callId: string,
  userId: string,
  companyId: number
): CallSession | null {
  const session = activeCalls.get(callId);
  if (!session || Number(session.companyId) !== Number(companyId)) return null;
  if (!session.participants.has(userId) && !session.invitedUsers.has(userId)) {
    return null;
  }
  return session;
}

function getParticipantsSnapshot(session: CallSession) {
  return Array.from(session.participants.values()).map((p) => ({
    id: p.id,
    name: p.name,
    uid: p.uid,
  }));
}

function getRingingSnapshot(session: CallSession) {
  return Array.from(session.invitedUsers.values()).map((inv) => ({
    id: inv.id,
    name: inv.name,
  }));
}

function broadcastParticipantsUpdated(session: CallSession) {
  const payload = {
    callId: session.callId,
    conversationId: session.conversationId,
    type: session.type,
    participants: getParticipantsSnapshot(session),
    ringing: getRingingSnapshot(session),
  };
  for (const uid of session.participants.keys()) {
    emitToUser(uid, 'call:participants-updated', payload);
  }
}

function cleanupCallSession(callId: string) {
  const session = activeCalls.get(callId);
  if (!session) return;
  for (const inv of session.invitedUsers.values()) {
    if (inv.timeoutHandle) {
      clearTimeout(inv.timeoutHandle);
      inv.timeoutHandle = undefined;
    }
  }
  session.invitedUsers.clear();
  for (const uid of session.participants.keys()) {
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
  return Array.from(
    new Set([session.callerId, ...session.participants.keys(), ...session.invitedUsers.keys()])
  );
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

  void cleanupZombieCallsOnStartup();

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
        const nowTs = Date.now();
        for (const session of activeCalls.values()) {
          const inv = session.invitedUsers.get(authenticatedUserId);
          if (
            session.companyId === authenticatedUser.companyId &&
            inv &&
            nowTs - inv.invitedAt < 50_000 &&
            !session.participants.has(authenticatedUserId)
          ) {
            const callerInfo = session.participants.get(session.callerId) || {
              id: session.callerId,
              name: session.callerName || 'Caller',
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
              participants: getParticipantsSnapshot(session),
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
    const scheduleInviteeTimeout = (session: CallSession, targetId: string) => {
      const inv = session.invitedUsers.get(targetId);
      if (!inv) return;
      if (inv.timeoutHandle) {
        clearTimeout(inv.timeoutHandle);
      }
      inv.timeoutHandle = setTimeout(() => {
        const live = activeCalls.get(session.callId);
        if (!live) return;
        const stillInvited = live.invitedUsers.get(targetId);
        if (!stillInvited) return;

        live.invitedUsers.delete(targetId);
        emitToUser(targetId, 'call:missed', {
          callId: live.callId,
          conversationId: live.conversationId,
        });

        const shouldTerminate = live.participants.size <= 1 && live.invitedUsers.size === 0;
        void recordCallMissedTimeout({
          callId: live.callId,
          targetUserId: targetId,
          finalizeMissed: shouldTerminate && !live.connectedAt,
        });

        // Only terminate the call if the host/caller is alone with no remaining invitees
        if (shouldTerminate) {
          const involved = getAllInvolvedUserIds(live);
          cleanupCallSession(live.callId);
          for (const uid of involved) {
            if (uid !== targetId) {
              emitToUser(uid, 'call:missed', {
                callId: live.callId,
                conversationId: live.conversationId,
              });
            }
          }
        } else {
          broadcastParticipantsUpdated(live);
        }
      }, 50_000);
    };

    const dispatchIncomingAlert = (
      session: CallSession,
      targetId: string,
      opts?: { addedBy?: string }
    ) => {
      const callerInfo = session.participants.get(session.callerId) || {
        id: session.callerId,
        name: session.callerName,
      };

      emitToUser(targetId, 'call:incoming', {
        callId: session.callId,
        conversationId: session.conversationId,
        projectId: session.projectId,
        type: session.type,
        channelName: session.channelName,
        caller: { id: callerInfo.id, name: callerInfo.name },
        groupName: session.groupName,
        addedBy: opts?.addedBy,
        participants: getParticipantsSnapshot(session),
      });

      const pushParams = new URLSearchParams({
        incomingCallId: session.callId,
        conversationId: session.conversationId,
        callType: session.type,
        callerName: opts?.addedBy || callerInfo.name,
      });
      if (session.groupName) {
        pushParams.set('groupName', session.groupName);
      }

      void sendPushToUser({
        companyId: session.companyId,
        userId: targetId,
        title:
          session.type === 'group'
            ? `Incoming Group Call (${session.groupName || 'Team Call'})`
            : `Incoming Call from ${callerInfo.name}`,
        body: opts?.addedBy
          ? `${opts.addedBy} invited you to join the call`
          : session.type === 'group'
            ? `${callerInfo.name} started a voice call`
            : 'Tap to answer voice call',
        url: `/dashboard?${pushParams.toString()}`,
        tag: `call-${session.callId}`,
        ttlSeconds: 50,
        urgency: 'high',
        data: {
          type: 'INCOMING_CALL',
          callId: session.callId,
          conversationId: session.conversationId,
          projectId: session.projectId,
          callType: session.type,
          callerId: callerInfo.id,
          callerName: opts?.addedBy || callerInfo.name,
          groupName: session.groupName || null,
        },
      });
    };

    const handleUserLeaveOrEndCall = (
      userId: string,
      callId: string,
      reason: 'ended' | 'disconnected' = 'ended'
    ) => {
      const session = activeCalls.get(callId);
      if (!session) return;

      const wasConnected = Boolean(session.connectedAt);
      const fallbackConnectedAtMs = session.connectedAt;

      session.participants.delete(userId);
      if (busyUsers.get(userId) === callId) {
        busyUsers.delete(userId);
      }

      const shouldTerminate =
        session.participants.size === 0 ||
        (session.participants.size === 1 && session.invitedUsers.size === 0);

      void recordCallEndOrLeave({
        callId,
        userId,
        terminated: shouldTerminate,
        wasConnected,
        cancelledByCaller: !wasConnected && userId === session.callerId,
        fallbackConnectedAtMs,
      });

      if (shouldTerminate) {
        const involved = getAllInvolvedUserIds(session);
        const wasConnected = Boolean(session.connectedAt);
        const fallbackConnectedAtMs = session.connectedAt;
        cleanupCallSession(callId);
        void recordCallEndOrLeave({
          callId,
          userId: authenticatedUser.id,
          terminated: true,
          wasConnected,
          cancelledByCaller: !wasConnected,
          fallbackConnectedAtMs,
        });
        for (const uid of involved) {
          emitToUser(uid, 'call:ended', {
            callId,
            conversationId: session.conversationId,
            reason,
            endedBy: userId,
          });
        }
      } else {
        const remainingParticipants = getParticipantsSnapshot(session);
        for (const uid of session.participants.keys()) {
          emitToUser(uid, 'call:participant:left', {
            callId,
            conversationId: session.conversationId,
            userId,
            participants: remainingParticipants,
          });
        }
        broadcastParticipantsUpdated(session);
      }
    };

    socket.on(
      'call:initiate',
      async (
        payload: {
          conversationId?: string;
          type?: 'direct' | 'group';
          targetUserIds?: string[];
          groupName?: string;
        },
        callback?: (res: any) => void
      ) => {
        try {
          if (!authenticatedUser?.id || !authenticatedUser.companyId) {
            callback?.({ error: 'Invalid call request' });
            return;
          }

          if (busyUsers.has(authenticatedUser.id)) {
            callback?.({ error: 'You are already in an active call.' });
            return;
          }

          const callId = crypto.randomUUID();
          const callerInfo: CallParticipantInfo = {
            id: authenticatedUser.id,
            name: authenticatedUser.name || 'Team Member',
            uid: deriveAgoraUid(authenticatedUser.id),
            joinedAt: Date.now(),
          };

          // Path A: Company-wide call via targetUserIds
          if (Array.isArray(payload?.targetUserIds) && payload.targetUserIds.length > 0) {
            const uniqueTargets = Array.from(
              new Set(
                payload.targetUserIds
                  .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
                  .filter((id) => id !== authenticatedUser.id)
              )
            );

            if (uniqueTargets.length === 0) {
              callback?.({ error: 'Select at least one team member to call.' });
              return;
            }
            if (uniqueTargets.length >= MAX_CALL_PARTICIPANTS) {
              callback?.({ error: `Maximum ${MAX_CALL_PARTICIPANTS} participants allowed per call.` });
              return;
            }

            const targetUsers = await prisma.user.findMany({
              where: {
                id: { in: uniqueTargets },
                companyId: authenticatedUser.companyId,
                deletedAt: null,
              },
              select: { id: true, name: true },
            });

            if (targetUsers.length === 0) {
              callback?.({ error: 'No valid team members found in your company.' });
              return;
            }

            const availableTargets: Array<{ id: string; name: string }> = [];
            const busySkippedNames: string[] = [];
            for (const u of targetUsers) {
              if (busyUsers.has(u.id)) {
                busySkippedNames.push(u.name);
              } else {
                availableTargets.push(u);
              }
            }

            if (availableTargets.length === 0) {
              if (targetUsers.length === 1) {
                void recordCallInitiated({
                  callId,
                  companyId: authenticatedUser.companyId,
                  channelName: buildTenantChannelName(authenticatedUser.companyId, callId),
                  type: 'direct',
                  callerId: authenticatedUser.id,
                  targets: [{ userId: targetUsers[0].id, isBusy: true }],
                  immediateBusy: true,
                });
                socket.emit('call:busy', { conversationId: '', targetUserId: targetUsers[0].id });
                callback?.({ error: `${targetUsers[0].name} is busy on another call.`, busy: true });
              } else {
                callback?.({ error: 'All selected members are currently on another call.', busy: true });
              }
              return;
            }

            const callType: 'direct' | 'group' =
              availableTargets.length === 1 && !payload.groupName?.trim() ? 'direct' : 'group';
            const cleanGroupName = payload.groupName?.trim()
              ? payload.groupName.trim().slice(0, 80)
              : callType === 'group'
                ? `${callerInfo.name.split(' ')[0]}'s Group Call`
                : undefined;
            const channelName = buildTenantChannelName(authenticatedUser.companyId, callId);

            const session: CallSession = {
              callId,
              companyId: authenticatedUser.companyId,
              conversationId: '',
              projectId: '',
              type: callType,
              channelName,
              hostId: authenticatedUser.id,
              callerId: authenticatedUser.id,
              callerName: callerInfo.name,
              label: cleanGroupName || availableTargets[0].name,
              groupName: cleanGroupName,
              participants: new Map([[authenticatedUser.id, callerInfo]]),
              invitedUsers: new Map(
                availableTargets.map((u) => [u.id, { id: u.id, name: u.name, invitedAt: Date.now() }])
              ),
              createdAt: Date.now(),
            };

            activeCalls.set(callId, session);
            busyUsers.set(authenticatedUser.id, callId);

            void recordCallInitiated({
              callId,
              companyId: authenticatedUser.companyId,
              channelName,
              type: callType,
              groupName: cleanGroupName,
              callerId: authenticatedUser.id,
              targets: targetUsers.map((u) => ({
                userId: u.id,
                isBusy: busyUsers.has(u.id),
              })),
            });

            for (const target of availableTargets) {
              scheduleInviteeTimeout(session, target.id);
              dispatchIncomingAlert(session, target.id);
            }

            const participants = getParticipantsSnapshot(session);
            const ringing = getRingingSnapshot(session);
            socket.emit('call:started', {
              callId,
              conversationId: '',
              projectId: '',
              type: callType,
              channelName,
              groupName: cleanGroupName,
              participants,
              ringing,
            });
            callback?.({
              ok: true,
              callId,
              channelName,
              type: callType,
              groupName: cleanGroupName,
              participants,
              ringing,
              skippedBusyNames: busySkippedNames,
            });
            return;
          }

          // Path B: Existing Chat-Header call via conversationId
          if (!payload?.conversationId) {
            callback?.({ error: 'Invalid call request' });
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
              void recordCallInitiated({
                callId,
                companyId: authenticatedUser.companyId,
                channelName: buildTenantChannelName(authenticatedUser.companyId, conv.id),
                type: 'direct',
                callerId: authenticatedUser.id,
                targets: [{ userId: targetId, isBusy: true }],
                immediateBusy: true,
              });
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

          const cappedTargets = otherParticipantIds
            .filter((uid) => !busyUsers.has(uid))
            .slice(0, MAX_CALL_PARTICIPANTS - 1);

          if (cappedTargets.length === 0) {
            callback?.({ error: 'All members in this conversation are currently on another call.', busy: true });
            return;
          }

          const targetUsers = await prisma.user.findMany({
            where: { id: { in: cappedTargets }, companyId: authenticatedUser.companyId, deletedAt: null },
            select: { id: true, name: true },
          });

          const channelName = buildTenantChannelName(authenticatedUser.companyId, conv.id);
          const session: CallSession = {
            callId,
            companyId: authenticatedUser.companyId,
            conversationId: conv.id,
            projectId: conv.projectId,
            type: callType,
            channelName,
            hostId: authenticatedUser.id,
            callerId: authenticatedUser.id,
            callerName: callerInfo.name,
            label: groupName || targetUsers[0]?.name || 'Voice Call',
            groupName,
            participants: new Map([[authenticatedUser.id, callerInfo]]),
            invitedUsers: new Map(
              targetUsers.map((u) => [u.id, { id: u.id, name: u.name, invitedAt: Date.now() }])
            ),
            createdAt: Date.now(),
          };

          activeCalls.set(callId, session);
          busyUsers.set(authenticatedUser.id, callId);

          void recordCallInitiated({
            callId,
            companyId: authenticatedUser.companyId,
            channelName,
            type: callType,
            groupName,
            callerId: authenticatedUser.id,
            targets: otherParticipantIds.slice(0, MAX_CALL_PARTICIPANTS - 1).map((uid) => ({
              userId: uid,
              isBusy: busyUsers.has(uid),
            })),
          });

          for (const target of targetUsers) {
            scheduleInviteeTimeout(session, target.id);
            dispatchIncomingAlert(session, target.id);
          }

          const participants = getParticipantsSnapshot(session);
          const ringing = getRingingSnapshot(session);
          socket.emit('call:started', {
            callId,
            conversationId: conv.id,
            projectId: conv.projectId,
            type: callType,
            channelName,
            groupName,
            participants,
            ringing,
          });
          callback?.({
            ok: true,
            callId,
            channelName,
            type: callType,
            groupName,
            participants,
            ringing,
          });
        } catch (err) {
          console.error('[Socket] call:initiate error:', err);
          callback?.({ error: 'Failed to initiate call' });
        }
      }
    );

    socket.on(
      'call:add-member',
      async (
        payload: { callId?: string; targetUserId?: string },
        callback?: (res: any) => void
      ) => {
        try {
          const callId = payload?.callId;
          const targetUserId = payload?.targetUserId;
          if (!authenticatedUser?.id || !authenticatedUser.companyId || !callId || !targetUserId) {
            callback?.({ error: 'Invalid invite payload.' });
            return;
          }

          const session = activeCalls.get(callId);
          if (!session || session.companyId !== authenticatedUser.companyId) {
            callback?.({ error: 'Call is no longer active.' });
            return;
          }

          if (!session.participants.has(authenticatedUser.id)) {
            callback?.({ error: 'Only active call participants can add members.' });
            return;
          }

          if (session.participants.has(targetUserId) || session.invitedUsers.has(targetUserId)) {
            callback?.({ ok: true, alreadyInCall: true });
            return;
          }

          if (session.participants.size + session.invitedUsers.size >= MAX_CALL_PARTICIPANTS) {
            const msg = `Maximum ${MAX_CALL_PARTICIPANTS} participants reached for this call.`;
            socket.emit('call:add-member-failed', { callId, targetUserId, message: msg });
            callback?.({ error: msg });
            return;
          }

          const targetUser = await prisma.user.findFirst({
            where: {
              id: targetUserId,
              companyId: authenticatedUser.companyId,
              deletedAt: null,
            },
            select: { id: true, name: true },
          });
          if (!targetUser) {
            callback?.({ error: 'Team member not found.' });
            return;
          }

          if (busyUsers.has(targetUser.id)) {
            const msg = `${targetUser.name} is currently on another call.`;
            socket.emit('call:add-member-failed', { callId, targetUserId, message: msg });
            callback?.({ error: msg });
            return;
          }

          if (session.type === 'direct') {
            session.type = 'group';
            if (!session.groupName) {
              session.groupName = `${session.callerName.split(' ')[0]}'s Group Call`;
            }
          }

          session.invitedUsers.set(targetUser.id, {
            id: targetUser.id,
            name: targetUser.name,
            invitedAt: Date.now(),
          });
          void recordCallMemberAdded({
            callId,
            companyId: session.companyId,
            targetUserId: targetUser.id,
            inviterId: authenticatedUser.id,
            groupName: session.groupName,
          });
          scheduleInviteeTimeout(session, targetUser.id);
          dispatchIncomingAlert(session, targetUser.id, {
            addedBy: authenticatedUser.name || 'Team Member',
          });
          broadcastParticipantsUpdated(session);

          callback?.({
            ok: true,
            participants: getParticipantsSnapshot(session),
            ringing: getRingingSnapshot(session),
          });
        } catch (err) {
          console.error('[Socket] call:add-member error:', err);
          callback?.({ error: 'Failed to add member to call.' });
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
        const inv = session?.invitedUsers.get(authenticatedUser.id);
        if (
          !session ||
          session.companyId !== authenticatedUser.companyId ||
          !inv ||
          Date.now() - inv.invitedAt >= 50_000 ||
          session.participants.has(authenticatedUser.id)
        ) {
          return callback?.({ active: false });
        }
        const callerInfo = session.participants.get(session.callerId) || {
          id: session.callerId,
          name: session.callerName || 'Caller',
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
            participants: getParticipantsSnapshot(session),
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

        const isInvited = session.invitedUsers.has(authenticatedUser.id);
        const alreadyJoined = session.participants.has(authenticatedUser.id);
        if (!isInvited && !alreadyJoined) {
          callback?.({ error: 'You are not invited to this call.' });
          return;
        }

        const existingInvite = session.invitedUsers.get(authenticatedUser.id);
        if (existingInvite?.timeoutHandle) {
          clearTimeout(existingInvite.timeoutHandle);
        }
        session.invitedUsers.delete(authenticatedUser.id);

        const accepterInfo: CallParticipantInfo = {
          id: authenticatedUser.id,
          name: authenticatedUser.name || 'Team Member',
          uid: deriveAgoraUid(authenticatedUser.id),
          joinedAt: Date.now(),
        };
        session.participants.set(authenticatedUser.id, accepterInfo);
        busyUsers.set(authenticatedUser.id, callId);
        if (!session.connectedAt) {
          session.connectedAt = Date.now();
        }
        void recordCallAccepted({
          callId,
          userId: authenticatedUser.id,
          initiatorId: session.callerId,
        });

        const participants = getParticipantsSnapshot(session);
        const ringing = getRingingSnapshot(session);

        // Stop ringing on accepter's other open tabs
        emitToUser(authenticatedUser.id, 'call:handled', {
          callId,
          action: 'accepted',
        });

        // Notify caller and all joined participants
        for (const uid of session.participants.keys()) {
          emitToUser(uid, 'call:accepted', {
            callId,
            conversationId: session.conversationId,
            acceptedBy: { id: accepterInfo.id, name: accepterInfo.name, uid: accepterInfo.uid },
            participants,
            ringing,
          });
        }
        broadcastParticipantsUpdated(session);

        callback?.({
          ok: true,
          callId,
          conversationId: session.conversationId,
          projectId: session.projectId,
          type: session.type,
          channelName: session.channelName,
          groupName: session.groupName,
          participants,
          ringing,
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

        const inv = session.invitedUsers.get(authenticatedUser.id);
        if (inv?.timeoutHandle) {
          clearTimeout(inv.timeoutHandle);
        }
        session.invitedUsers.delete(authenticatedUser.id);

        emitToUser(authenticatedUser.id, 'call:handled', {
          callId,
          action: 'rejected',
        });

        const shouldTerminate = session.participants.size + session.invitedUsers.size <= 1;
        void recordCallRejected({
          callId,
          userId: authenticatedUser.id,
          finalizeDeclined: shouldTerminate && !session.connectedAt,
        });

        if (shouldTerminate) {
          const involved = getAllInvolvedUserIds(session);
          cleanupCallSession(callId);
          for (const uid of involved) {
            emitToUser(uid, 'call:rejected', {
              callId,
              conversationId: session.conversationId,
              rejectedBy: {
                id: authenticatedUser.id,
                name: authenticatedUser.name || 'Team Member',
              },
            });
          }
        } else {
          broadcastParticipantsUpdated(session);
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
        const wasConnected = Boolean(session.connectedAt);
        const fallbackConnectedAtMs = session.connectedAt;
        cleanupCallSession(callId);
        void recordCallEndOrLeave({
          callId,
          userId: authenticatedUser.id,
          terminated: true,
          wasConnected,
          cancelledByCaller: !wasConnected,
          fallbackConnectedAtMs,
        });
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
