import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';
import { PhaseCreateSchema, PhaseRenameSchema } from '../../lib/validators.js';
import { getUserHierarchyContext, canManageProject } from '../services/authorizationService.js';

const router = Router();
router.use(requireTenantContext);

// POST /api/projects/:projectId/phases - Create Phase (Project Owners and Executive)
router.post('/projects/:projectId/phases', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { projectId } = req.params;
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const validation = PhaseCreateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || 'Invalid input' });
    }

    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId: req.tenantId! },
      include: { phases: true },
    });

    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    // Dynamic hierarchy check: Must be project owner or executive
    if (!canManageProject(ctx, project)) {
      return res.status(403).json({ error: 'Forbidden: You can only create phases for projects you own or manage.' });
    }

    // Phase name must be unique within project
    const existing = await prisma.phase.findUnique({
      where: {
        projectId_name: {
          projectId,
          name: validation.data.name,
        },
      },
    });

    if (existing) {
      return res.status(400).json({ error: `Phase with name "${validation.data.name}" already exists in this project.` });
    }

    // Calculate order based on existing phases
    const nextOrder = (project.phases.length || 0) + 1;

    const phase = await prisma.phase.create({
      data: {
        projectId,
        name: validation.data.name,
        plannedStart: new Date(validation.data.plannedStart),
        plannedEnd: new Date(validation.data.plannedEnd),
        order: validation.data.order || nextOrder,
      },
    });

    // If created post-baseline, record ChangeLogEntry
    if (project.baselineId) {
      await prisma.changeLogEntry.create({
        data: {
          projectId,
          entityType: 'PHASE',
          entityId: phase.id,
          action: 'CREATE_POST_BASELINE',
          details: `Phase "${phase.name}" created after baseline was established.`,
          changedBy: user.name,
        },
      });
    }

    res.status(201).json(phase);
  } catch (error: any) {
    console.error('Failed to create phase:', error);
    res.status(500).json({ error: 'Failed to create phase' });
  }
});

// PATCH /api/phases/:id - Rename phase or update planned dates
router.patch('/phases/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const { name, plannedStart, plannedEnd } = req.body;

    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId! } },
      include: { project: true },
    });
    if (!phase) {
      return res.status(404).json({ error: 'Phase not found' });
    }

    // Dynamic hierarchy check: Must be project owner or executive
    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: 'Forbidden: You can only update phases on projects you own or manage.' });
    }

    const updateData: any = {};
    if (name) {
      const renameCheck = PhaseRenameSchema.safeParse({ name });
      if (!renameCheck.success) {
        return res.status(400).json({ error: renameCheck.error.issues[0]?.message || 'Invalid input' });
      }

      // Check unique name in same project
      const duplicate = await prisma.phase.findFirst({
        where: {
          projectId: phase.projectId,
          name,
          id: { not: id },
        },
      });
      if (duplicate) {
        return res.status(400).json({ error: `Another phase is already named "${name}".` });
      }
      updateData.name = name;
    }

    if (plannedStart !== undefined) {
      const parsedStart = new Date(plannedStart);
      if (Number.isNaN(parsedStart.getTime())) {
        return res.status(400).json({ error: 'Invalid planned start date.' });
      }
      updateData.plannedStart = parsedStart;
    }
    if (plannedEnd !== undefined) {
      const parsedEnd = new Date(plannedEnd);
      if (Number.isNaN(parsedEnd.getTime())) {
        return res.status(400).json({ error: 'Invalid planned end date.' });
      }
      updateData.plannedEnd = parsedEnd;
    }

    const effectiveStart = updateData.plannedStart ?? phase.plannedStart;
    const effectiveEnd = updateData.plannedEnd ?? phase.plannedEnd;
    if (effectiveEnd.getTime() < effectiveStart.getTime()) {
      return res.status(400).json({ error: 'End date cannot be earlier than start date.' });
    }

    const updated = await prisma.phase.update({
      where: { id },
      data: updateData,
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Failed to update phase:', error);
    res.status(500).json({ error: 'Failed to update phase' });
  }
});

// POST /api/phases/:id/archive - Archive phase
router.post('/phases/:id/archive', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId! } },
      include: { project: true },
    });
    if (!phase) {
      return res.status(404).json({ error: 'Phase not found' });
    }

    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: 'Forbidden: You can only archive phases on projects you own or manage.' });
    }

    const updated = await prisma.phase.update({
      where: { id },
      data: { isArchived: true },
    });
    res.json({ message: 'Phase archived successfully', phase: updated });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to archive phase' });
  }
});

// POST /api/phases/:id/unarchive - Restore archived phase to active
router.post('/phases/:id/unarchive', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId! } },
      include: { project: true },
    });
    if (!phase) {
      return res.status(404).json({ error: 'Phase not found' });
    }

    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: 'Forbidden: You can only unarchive phases on projects you own or manage.' });
    }

    const updated = await prisma.phase.update({
      where: { id },
      data: { isArchived: false },
    });
    res.json({ message: 'Phase unarchived successfully', phase: updated });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to unarchive phase' });
  }
});

// DELETE /api/phases/:id - Attempting delete when tasks exist
router.delete('/phases/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const phase = await prisma.phase.findFirst({
      where: { id, project: { companyId: req.tenantId! } },
      include: { project: true },
    });
    if (!phase) {
      return res.status(404).json({ error: 'Phase not found' });
    }

    if (!canManageProject(ctx, phase.project)) {
      return res.status(403).json({ error: 'Forbidden: You can only delete phases on projects you own or manage.' });
    }

    const taskCount = await prisma.task.count({
      where: { phaseId: id },
    });

    // BUSINESS RULE: A phase containing tasks cannot be deleted. It can only be renamed or archived.
    if (taskCount > 0) {
      return res.status(400).json({
        error: `A phase containing tasks cannot be deleted (${taskCount} tasks exist). It can only be renamed or archived.`,
      });
    }

    await prisma.phase.delete({ where: { id } });
    res.json({ message: 'Empty phase deleted successfully' });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to delete phase' });
  }
});

export default router;
