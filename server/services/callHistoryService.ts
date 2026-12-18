import { prisma } from '../../lib/prisma.js';

export async function cleanupZombieCallsOnStartup(): Promise<void> {
  try {
    const stuckCalls = await prisma.callLog.findMany({
      where: {
        status: { in: ['RINGING', 'ACTIVE'] },
      },
      select: {
        id: true,
        connectedAt: true,
      },
    });

    if (stuckCalls.length === 0) return;

    const now = new Date();
    const stuckIds = stuckCalls.map((c) => c.id);

    await prisma.$transaction(async (tx) => {
      for (const call of stuckCalls) {
        const durationSec = call.connectedAt
          ? Math.max(0, Math.round((now.getTime() - call.connectedAt.getTime()) / 1000))
          : 0;
        await tx.callLog.update({
          where: { id: call.id },
          data: {
            status: 'INTERRUPTED',
            endedAt: now,
            durationSec,
          },
        });
      }

      await tx.callParticipant.updateMany({
        where: {
          callId: { in: stuckIds },
          outcome: 'RINGING',
        },
        data: {
          outcome: 'INTERRUPTED',
          leftAt: now,
        },
      });
    });

    console.log(`[CallHistory] Cleaned up ${stuckCalls.length} interrupted call(s) on startup.`);
  } catch (err) {
    console.error('[CallHistory] Startup zombie cleanup failed:', err);
  }
}

export async function recordCallInitiated(params: {
  callId: string;
  companyId: number;
  channelName: string;
  type: 'direct' | 'group';
  groupName?: string;
  callerId: string;
  targets: Array<{ userId: string; isBusy: boolean }>;
  immediateBusy?: boolean;
}): Promise<void> {
  try {
    const now = new Date();
    const isImmediateBusy = Boolean(params.immediateBusy);

    await prisma.$transaction(async (tx) => {
      await tx.callLog.create({
        data: {
          id: params.callId,
          companyId: Number(params.companyId),
          channelName: params.channelName,
          type: params.type === 'group' ? 'GROUP' : 'DIRECT',
          groupName: params.groupName ?? null,
          status: isImmediateBusy ? 'BUSY' : 'RINGING',
          initiatorId: params.callerId,
          startedAt: now,
          endedAt: isImmediateBusy ? now : null,
          durationSec: 0,
        },
      });

      const participantRows = [
        {
          callId: params.callId,
          companyId: Number(params.companyId),
          userId: params.callerId,
          invitedById: null,
          direction: 'OUTGOING',
          outcome: isImmediateBusy ? 'BUSY' : 'RINGING',
          invitedAt: now,
        },
        ...params.targets.map((t) => ({
          callId: params.callId,
          companyId: Number(params.companyId),
          userId: t.userId,
          invitedById: params.callerId,
          direction: 'INCOMING',
          outcome: t.isBusy ? 'BUSY' : 'RINGING',
          invitedAt: now,
        })),
      ];

      await tx.callParticipant.createMany({
        data: participantRows,
        skipDuplicates: true,
      });
    });
  } catch (err) {
    console.error('[CallHistory] recordCallInitiated failed:', err);
  }
}

export async function recordCallAccepted(params: {
  callId: string;
  userId: string;
  initiatorId: string;
}): Promise<void> {
  try {
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.callParticipant.updateMany({
        where: { callId: params.callId, userId: params.userId },
        data: {
          outcome: 'ANSWERED',
          joinedAt: now,
          leftAt: null,
        },
      });

      const existing = await tx.callLog.findUnique({
        where: { id: params.callId },
        select: { connectedAt: true },
      });

      if (existing && !existing.connectedAt) {
        await tx.callLog.update({
          where: { id: params.callId },
          data: {
            status: 'ACTIVE',
            connectedAt: now,
          },
        });

        await tx.callParticipant.updateMany({
          where: { callId: params.callId, userId: params.initiatorId },
          data: {
            outcome: 'ANSWERED',
            joinedAt: now,
          },
        });
      }
    });
  } catch (err) {
    console.error('[CallHistory] recordCallAccepted failed:', err);
  }
}

export async function recordCallRejected(params: {
  callId: string;
  userId: string;
  finalizeDeclined: boolean;
}): Promise<void> {
  try {
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.callParticipant.updateMany({
        where: { callId: params.callId, userId: params.userId },
        data: {
          outcome: 'DECLINED',
          leftAt: now,
        },
      });

      if (params.finalizeDeclined) {
        await tx.callLog.update({
          where: { id: params.callId },
          data: {
            status: 'DECLINED',
            endedAt: now,
            durationSec: 0,
          },
        });

        await tx.callParticipant.updateMany({
          where: { callId: params.callId, outcome: 'RINGING' },
          data: {
            outcome: 'DECLINED',
            leftAt: now,
          },
        });
      }
    });
  } catch (err) {
    console.error('[CallHistory] recordCallRejected failed:', err);
  }
}

export async function recordCallMissedTimeout(params: {
  callId: string;
  targetUserId: string;
  finalizeMissed: boolean;
}): Promise<void> {
  try {
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.callParticipant.updateMany({
        where: { callId: params.callId, userId: params.targetUserId, outcome: 'RINGING' },
        data: {
          outcome: 'MISSED',
          leftAt: now,
        },
      });

      if (params.finalizeMissed) {
        await tx.callLog.update({
          where: { id: params.callId },
          data: {
            status: 'MISSED',
            endedAt: now,
            durationSec: 0,
          },
        });

        await tx.callParticipant.updateMany({
          where: { callId: params.callId, outcome: 'RINGING' },
          data: {
            outcome: 'MISSED',
            leftAt: now,
          },
        });
      }
    });
  } catch (err) {
    console.error('[CallHistory] recordCallMissedTimeout failed:', err);
  }
}

export async function recordCallMemberAdded(params: {
  callId: string;
  companyId: number;
  targetUserId: string;
  inviterId: string;
  groupName?: string;
}): Promise<void> {
  try {
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.callLog.update({
        where: { id: params.callId },
        data: {
          type: 'GROUP',
          ...(params.groupName ? { groupName: params.groupName } : {}),
        },
      });

      await tx.callParticipant.upsert({
        where: {
          callId_userId: {
            callId: params.callId,
            userId: params.targetUserId,
          },
        },
        update: {
          direction: 'INCOMING',
          outcome: 'RINGING',
          invitedById: params.inviterId,
          invitedAt: now,
          leftAt: null,
          deletedAt: null,
        },
        create: {
          callId: params.callId,
          companyId: Number(params.companyId),
          userId: params.targetUserId,
          invitedById: params.inviterId,
          direction: 'INCOMING',
          outcome: 'RINGING',
          invitedAt: now,
        },
      });
    });
  } catch (err) {
    console.error('[CallHistory] recordCallMemberAdded failed:', err);
  }
}

export async function recordCallEndOrLeave(params: {
  callId: string;
  userId: string;
  terminated: boolean;
  wasConnected: boolean;
  cancelledByCaller?: boolean;
  fallbackConnectedAtMs?: number;
}): Promise<void> {
  try {
    const now = new Date();
    await prisma.$transaction(async (tx) => {
      await tx.callParticipant.updateMany({
        where: { callId: params.callId, userId: params.userId },
        data: {
          leftAt: now,
          ...(params.cancelledByCaller ? { outcome: 'CANCELLED' } : {}),
        },
      });

      if (!params.terminated) return;

      if (!params.wasConnected) {
        await tx.callLog.update({
          where: { id: params.callId },
          data: {
            status: 'CANCELLED',
            endedAt: now,
            durationSec: 0,
          },
        });

        await tx.callParticipant.updateMany({
          where: { callId: params.callId, outcome: 'RINGING' },
          data: {
            outcome: 'MISSED',
            leftAt: now,
          },
        });
        return;
      }

      const call = await tx.callLog.findUnique({
        where: { id: params.callId },
        select: { connectedAt: true },
      });

      const connectedAtMs =
        call?.connectedAt?.getTime() ?? params.fallbackConnectedAtMs ?? now.getTime();
      const durationSec = Math.max(0, Math.round((now.getTime() - connectedAtMs) / 1000));

      await tx.callLog.update({
        where: { id: params.callId },
        data: {
          status: 'COMPLETED',
          endedAt: now,
          durationSec,
        },
      });

      await tx.callParticipant.updateMany({
        where: { callId: params.callId, outcome: 'RINGING' },
        data: {
          outcome: 'MISSED',
          leftAt: now,
        },
      });
    });
  } catch (err) {
    console.error('[CallHistory] recordCallEndOrLeave failed:', err);
  }
}
