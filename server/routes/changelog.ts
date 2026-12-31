import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';
import { getUserHierarchyContext, canViewProject } from '../services/authorizationService.js';

const router = Router();
router.use(requireTenantContext);

// GET /api/projects/:id/changelog — Audit & Change Log for a project
router.get('/:id/changelog', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user!;

    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId! },
      select: { id: true },
    });
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);

    if (!canViewProject(ctx, projectId)) {
      return res.status(403).json({ error: 'You do not have access to view this project change log.' });
    }

    const logs = await prisma.changeLogEntry.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
    });

    // Also include status override logs for comprehensive timeline audit
    const statusLogs = await prisma.statusOverrideLog.findMany({
      where: { projectId },
      orderBy: { createdAt: 'desc' },
      include: { user: { select: { id: true, name: true, role: true, avatarUrl: true } } },
    });

    // Hydrate actor identities from User table so raw CUIDs are never shown as primary names
    const actorIds = Array.from(
      new Set(
        logs
          .map((l) => l.actorId)
          .filter((id): id is string => Boolean(id && id.trim().length > 0))
      )
    );
    const actors =
      actorIds.length > 0
        ? await prisma.user.findMany({
            where: { id: { in: actorIds }, companyId: req.tenantId! },
            select: { id: true, name: true, role: true, avatarUrl: true },
          })
        : [];
    const actorMap = new Map(actors.map((u) => [u.id, u]));

    const hydratedLogs = logs.map((l) => {
      const actor = l.actorId ? actorMap.get(l.actorId) : undefined;
      const fallbackName = l.changedBy && l.changedBy !== l.actorId ? l.changedBy : null;
      const actorName =
        actor?.name ||
        fallbackName ||
        (l.actorId ? `Unknown User (ID: ${l.actorId.slice(0, 8)}…)` : 'System');
      return {
        ...l,
        actorName,
        actorRole: actor?.role || null,
        actorAvatarUrl: actor?.avatarUrl || null,
      };
    });

    const mappedStatusLogs = statusLogs.map((s) => ({
      id: s.id,
      projectId: s.projectId,
      what: 'Status Override',
      fromValue: s.fromStatus,
      toValue: s.toStatus,
      actorId: s.overriddenBy,
      actorName: s.user?.name || `Unknown User (ID: ${s.overriddenBy.slice(0, 8)}…)`,
      actorRole: s.user?.role || null,
      actorAvatarUrl: s.user?.avatarUrl || null,
      entityType: 'STATUS_OVERRIDE',
      entityId: s.projectId,
      action: 'STATUS_OVERRIDE',
      details: s.reason,
      changedBy: s.user?.name || null,
      createdAt: s.createdAt,
    }));

    const unifiedLogs = [...hydratedLogs, ...mappedStatusLogs].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );

    res.json(unifiedLogs);
  } catch (error) {
    console.error('Failed to get changelog:', error);
    res.status(500).json({ error: 'Failed to retrieve change logs' });
  }
});

export default router;
