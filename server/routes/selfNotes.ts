import { Router, Response } from 'express';
import { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { requireTenantContext } from '../middleware/tenant.js';
import {
  decryptSelfNoteText,
  encryptSelfNoteText,
  SelfNoteCryptoConfigError,
  SelfNoteDecryptError,
} from '../utils/selfNoteCrypto.js';

const router = Router();
router.use(requireTenantContext);
router.use(requireAuth);

// Strict no-store cache headers on all /api/self-notes responses
router.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.setHeader('Pragma', 'no-cache');
  next();
});

const CreateSelfNoteSchema = z.object({
  title: z.string().max(200, 'Title must be 200 characters or less').optional().default(''),
  content: z.string().max(20000, 'Content must be 20,000 characters or less').optional().default(''),
  isPinned: z.boolean().optional().default(false),
});

const UpdateSelfNoteSchema = z.object({
  title: z.string().max(200, 'Title must be 200 characters or less').optional(),
  content: z.string().max(20000, 'Content must be 20,000 characters or less').optional(),
  isPinned: z.boolean().optional(),
});

function handleSelfNoteError(res: Response, route: string, userId: string, err: unknown) {
  if (err instanceof SelfNoteCryptoConfigError) {
    console.error('[SelfNotes]', { route, errorCode: 'CRYPTO_NOT_CONFIGURED', userId });
    return res.status(500).json({ error: 'Note encryption is not configured' });
  }
  if (err instanceof SelfNoteDecryptError) {
    console.error('[SelfNotes]', { route, errorCode: 'DECRYPT_FAILED', userId });
    return res.status(500).json({ error: 'Failed to decrypt note' });
  }
  const code = typeof (err as any)?.code === 'string' ? (err as any).code : 'INTERNAL_ERROR';
  console.error('[SelfNotes]', { route, errorCode: code, userId });
  return res.status(500).json({ error: 'Failed to process note request' });
}

function toDecryptedDto(
  row: {
    id: string;
    title: string;
    content: string;
    isPinned: boolean;
    createdAt: Date;
    updatedAt: Date;
  },
  companyId: number,
  userId: string
) {
  return {
    id: row.id,
    title: decryptSelfNoteText(row.title, companyId, userId),
    content: decryptSelfNoteText(row.content, companyId, userId),
    isPinned: row.isPinned,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

// GET /api/self-notes
router.get('/', async (req: AuthRequest, res: Response) => {
  const companyId = req.tenantId!;
  const userId = req.user!.id;

  try {
    const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 100) : '';

    const rows = await prisma.selfNote.findMany({
      where: { companyId, userId },
      orderBy: [{ isPinned: 'desc' }, { updatedAt: 'desc' }],
      select: {
        id: true,
        title: true,
        content: true,
        isPinned: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    const decrypted = rows.map((row) => toDecryptedDto(row, companyId, userId));

    if (!rawSearch) {
      return res.json(decrypted);
    }

    const q = rawSearch.toLowerCase();
    const filtered = decrypted.filter(
      (n) => n.title.toLowerCase().includes(q) || n.content.toLowerCase().includes(q)
    );
    return res.json(filtered);
  } catch (err) {
    return handleSelfNoteError(res, 'GET /api/self-notes', userId, err);
  }
});

// POST /api/self-notes
router.post('/', async (req: AuthRequest, res: Response) => {
  const companyId = req.tenantId!;
  const userId = req.user!.id;

  try {
    const parsed = CreateSelfNoteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid note payload' });
    }

    const { title, content, isPinned } = parsed.data;
    if (!title.trim() && !content.trim()) {
      return res.status(400).json({ error: 'Note title or content cannot be empty' });
    }

    const encryptedTitle = encryptSelfNoteText(title, companyId, userId);
    const encryptedContent = encryptSelfNoteText(content, companyId, userId);

    const created = await prisma.selfNote.create({
      data: {
        companyId,
        userId,
        title: encryptedTitle,
        content: encryptedContent,
        isPinned,
      },
      select: {
        id: true,
        title: true,
        content: true,
        isPinned: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return res.status(201).json(toDecryptedDto(created, companyId, userId));
  } catch (err) {
    return handleSelfNoteError(res, 'POST /api/self-notes', userId, err);
  }
});

// PATCH /api/self-notes/:id
router.patch('/:id', async (req: AuthRequest, res: Response) => {
  const companyId = req.tenantId!;
  const userId = req.user!.id;

  try {
    const existing = await prisma.selfNote.findFirst({
      where: { id: req.params.id, companyId, userId },
      select: { id: true },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Note not found' });
    }

    const parsed = UpdateSelfNoteSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid note payload' });
    }

    const updateData: { title?: string; content?: string; isPinned?: boolean } = {};
    if (parsed.data.title !== undefined) {
      updateData.title = encryptSelfNoteText(parsed.data.title, companyId, userId);
    }
    if (parsed.data.content !== undefined) {
      updateData.content = encryptSelfNoteText(parsed.data.content, companyId, userId);
    }
    if (parsed.data.isPinned !== undefined) {
      updateData.isPinned = parsed.data.isPinned;
    }

    const updated = await prisma.selfNote.update({
      where: { id: existing.id },
      data: updateData,
      select: {
        id: true,
        title: true,
        content: true,
        isPinned: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return res.json(toDecryptedDto(updated, companyId, userId));
  } catch (err) {
    return handleSelfNoteError(res, 'PATCH /api/self-notes/:id', userId, err);
  }
});

// DELETE /api/self-notes/:id
router.delete('/:id', async (req: AuthRequest, res: Response) => {
  const companyId = req.tenantId!;
  const userId = req.user!.id;

  try {
    const deleted = await prisma.selfNote.deleteMany({
      where: { id: req.params.id, companyId, userId },
    });
    if (deleted.count === 0) {
      return res.status(404).json({ error: 'Note not found' });
    }
    return res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    return handleSelfNoteError(res, 'DELETE /api/self-notes/:id', userId, err);
  }
});

export default router;
