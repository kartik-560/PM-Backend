import { Router, Response } from 'express';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';

const router = Router();
router.use(requireTenantContext);

// GET /api/notifications/unread-count - Lightweight unread badge counter
router.get('/unread-count', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const unreadCount = await prisma.notification.count({
      where: { companyId: req.tenantId!, userId, isRead: false },
    });
    res.json({ unreadCount });
  } catch (error) {
    console.error('Failed to get notification unread count:', error);
    res.status(500).json({ error: 'Failed to retrieve notification count' });
  }
});

// GET /api/notifications
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const { page, limit, unreadOnly } = req.query;

    const where: any = { companyId: req.tenantId!, userId };
    if (unreadOnly === 'true' || unreadOnly === '1') {
      where.isRead = false;
    }

    const isPaginated = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;

    const [notifications, total, unreadCount] = await Promise.all([
      prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take,
        skip,
      }),
      prisma.notification.count({ where }),
      prisma.notification.count({
        where: { companyId: req.tenantId!, userId, isRead: false },
      }),
    ]);

    res.setHeader('X-Total-Count', String(total));

    if (isPaginated) {
      const totalPages = Math.ceil(total / take) || 1;
      return res.json({
        notifications,
        unreadCount,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages,
        },
      });
    }

    res.json({ notifications, unreadCount });
  } catch (error) {
    console.error('Failed to get notifications:', error);
    res.status(500).json({ error: 'Failed to retrieve notifications' });
  }
});

// POST /api/notifications/:id/read
router.post('/:id/read', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user!.id;

    const notification = await prisma.notification.findFirst({
      where: { id, companyId: req.tenantId!, userId },
    });

    if (!notification) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    const updated = await prisma.notification.update({
      where: { id },
      data: { isRead: true },
    });

    const unreadCount = await prisma.notification.count({
      where: { companyId: req.tenantId!, userId, isRead: false },
    });

    res.json({ notification: updated, unreadCount });
  } catch (error) {
    console.error('Failed to mark notification read:', error);
    res.status(500).json({ error: 'Failed to update notification' });
  }
});

// POST /api/notifications/read-all
router.post('/read-all', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;

    await prisma.notification.updateMany({
      where: { companyId: req.tenantId!, userId, isRead: false },
      data: { isRead: true },
    });

    res.json({ success: true, unreadCount: 0 });
  } catch (error) {
    console.error('Failed to mark all read:', error);
    res.status(500).json({ error: 'Failed to update notifications' });
  }
});

// POST /api/notifications/bulk-delete - Delete multiple selected notifications for current user
router.post('/bulk-delete', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user!.id;
    const rawIds = req.body?.ids;
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return res.status(400).json({ error: 'ids array is required' });
    }
    const ids = Array.from(
      new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
    ).slice(0, 100);

    if (ids.length === 0) {
      return res.status(400).json({ error: 'No valid notification IDs provided' });
    }

    const result = await prisma.notification.deleteMany({
      where: {
        id: { in: ids },
        companyId: req.tenantId!,
        userId,
      },
    });

    const unreadCount = await prisma.notification.count({
      where: { companyId: req.tenantId!, userId, isRead: false },
    });

    res.json({ success: true, deletedCount: result.count, unreadCount });
  } catch (error) {
    console.error('Failed to bulk delete notifications:', error);
    res.status(500).json({ error: 'Failed to delete selected notifications' });
  }
});

// DELETE /api/notifications/:id
router.delete('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id } = req.params;
    const userId = req.user!.id;

    const notification = await prisma.notification.findFirst({
      where: { id, companyId: req.tenantId!, userId },
    });

    if (!notification) {
      return res.status(404).json({ error: 'Notification not found' });
    }

    await prisma.notification.delete({
      where: { id },
    });

    const unreadCount = await prisma.notification.count({
      where: { companyId: req.tenantId!, userId, isRead: false },
    });

    res.json({ success: true, unreadCount });
  } catch (error) {
    console.error('Failed to delete notification:', error);
    res.status(500).json({ error: 'Failed to delete notification' });
  }
});

export default router;
