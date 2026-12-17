import { Router, Response } from 'express';
import multer from 'multer';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import {
  validateFileType,
  uploadToS3,
  getFromS3,
  deleteFromS3,
  MAX_FILE_SIZE_BYTES,
} from '../services/s3Service.js';
import { getUserHierarchyContext, canViewProject } from '../services/authorizationService.js';
import { fileUploadLimiter } from '../utils/rateLimiters.js';
import { requireTenantContext } from '../middleware/tenant.js';

const router = Router();
router.use(requireTenantContext);
const SERVERLESS_MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || Math.floor(4.5 * 1024 * 1024);

function safeErrorMessage(error: any, fallback: string): string {
  return process.env.NODE_ENV === 'production' ? fallback : error?.message || fallback;
}

function normalizeFolderName(raw: unknown): { value: string | null; error?: string } {
  if (raw === null || raw === undefined) {
    return { value: null };
  }
  const cleaned = String(raw).trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    return { value: null };
  }
  if (/[/\\]/.test(cleaned)) {
    return { value: null, error: 'Folder name cannot contain "/" or "\\".' };
  }
  if (cleaned.length > 60) {
    return { value: null, error: 'Folder name must be 60 characters or fewer.' };
  }
  return { value: cleaned };
}

async function resolveCanonicalFolderName(
  companyId: number,
  projectId: string,
  folderName: string
): Promise<string> {
  const groups = await prisma.document.groupBy({
    by: ['folder'],
    where: { companyId, projectId, folder: { not: null } },
  });
  const lower = folderName.toLowerCase();
  const match = groups.find((g) => g.folder && g.folder.toLowerCase() === lower);
  return match?.folder || folderName;
}

// Configure multer memory storage
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: SERVERLESS_MAX_UPLOAD_BYTES,
  },
});

// Helper to check user access to project documents within the same tenant
async function canAccessDocuments(userId: string, companyId: number, projectId: string): Promise<{ exists: boolean; allowed: boolean }> {
  const project = await prisma.project.findFirst({
    where: { id: projectId, companyId },
    select: { ownerId: true },
  });
  if (!project) return { exists: false, allowed: false };

  const ctx = await getUserHierarchyContext(userId);
  if (ctx.isExecutive) return { exists: true, allowed: true };
  if (canViewProject(ctx, projectId)) return { exists: true, allowed: true };
  if (project.ownerId === userId) return { exists: true, allowed: true };

  const membership = await prisma.projectMembership.findUnique({
    where: { projectId_userId: { projectId, userId } },
  });
  if (membership) return { exists: true, allowed: true };

  // Also allow if they have an assigned task in this project
  const hasTask = await prisma.task.findFirst({
    where: { companyId, assigneeId: userId, phase: { projectId } },
  });
  return { exists: true, allowed: !!hasTask };
}

// GET /api/projects/:id/documents — List all documents with versions for a project
router.get('/projects/:id/documents', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: projectId } = req.params;
    const user = req.user!;
    const companyId = req.tenantId!;
    const { search, page, limit } = req.query;

    const access = await canAccessDocuments(user.id, companyId, projectId);
    if (!access.exists) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (!access.allowed) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot access its documents.' });
    }

    const where: any = { companyId, projectId };
    if (search && typeof search === 'string' && search.trim()) {
      const term = search.trim();
      where.OR = [
        { title: { contains: term, mode: 'insensitive' } },
        { description: { contains: term, mode: 'insensitive' } },
      ];
    }

    const isPaginated = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const take = limit ? Math.min(Math.max(1, parseInt(String(limit), 10) || 50), 200) : 50;
    const skip = (pageNum - 1) * take;

    const selectProjection = {
      id: true,
      projectId: true,
      title: true,
      description: true,
      folder: true,
      fileType: true,
      currentVersion: true,
      uploadedBy: true,
      createdAt: true,
      updatedAt: true,
      uploader: { select: { id: true, name: true, role: true } },
      versions: {
        orderBy: { version: 'desc' as const },
        select: {
          id: true,
          version: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          uploadedBy: true,
          comment: true,
          uploadedAt: true,
          uploader: { select: { id: true, name: true } },
        },
      },
    };

    if (isPaginated) {
      const [total, documents] = await Promise.all([
        prisma.document.count({ where }),
        prisma.document.findMany({
          where,
          orderBy: { updatedAt: 'desc' },
          select: selectProjection,
          skip,
          take,
        }),
      ]);

      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader('X-Total-Count', String(total));
      return res.json({
        documents,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages,
        },
      });
    }

    const documents = await prisma.document.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      select: selectProjection,
      take: 500,
    });

    res.setHeader('X-Total-Count', String(documents.length));
    res.json(documents);
  } catch (error) {
    console.error('Failed to get documents:', error);
    res.status(500).json({ error: 'Failed to retrieve documents' });
  }
});

// POST /api/projects/:id/documents — Upload new document (v1)
router.post(
  '/projects/:id/documents',
  requireAuth,
  fileUploadLimiter,
  upload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      const { id: projectId } = req.params;
      const user = req.user!;
      const file = req.file;
      const { title, description, comment, folder: rawFolder } = req.body;

      const companyId = req.tenantId!;
      const access = await canAccessDocuments(user.id, companyId, projectId);
      if (!access.exists) {
        return res.status(404).json({ error: 'Project not found' });
      }
      if (!access.allowed) {
        return res.status(403).json({ error: 'You are not a member of this project and cannot upload documents.' });
      }

      const folderParsed = normalizeFolderName(rawFolder);
      if (folderParsed.error) {
        return res.status(400).json({ error: folderParsed.error });
      }
      const canonicalFolder = folderParsed.value
        ? await resolveCanonicalFolderName(companyId, projectId, folderParsed.value)
        : null;

      if (!file) {
        return res.status(400).json({ error: 'A file must be provided for upload.' });
      }

      // Check max size
      if (file.size > MAX_FILE_SIZE_BYTES) {
        return res.status(400).json({ error: 'File exceeds the maximum allowed size of 10 MB.' });
      }

      // Validate file extension and magic bytes
      const validation = validateFileType(file.originalname, file.buffer);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      const docTitle = title?.trim() || file.originalname;
      const s3Key = `tenants/${companyId}/documents/${projectId}/${Date.now()}_v1_${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

      // Upload binary to S3 storage
      const s3Result = await uploadToS3({
        key: s3Key,
        body: file.buffer,
        contentType: validation.canonicalMimeType,
      });

      // Create Document & DocumentVersion (v1)
      const document = await prisma.document.create({
        data: {
          companyId,
          projectId,
          title: docTitle,
          description: description?.trim() || null,
          folder: canonicalFolder,
          fileType: validation.extension,
          currentVersion: 1,
          uploadedBy: user.id,
          versions: {
            create: {
              version: 1,
              fileName: file.originalname,
              fileSize: file.size,
              mimeType: validation.canonicalMimeType,
              s3Key: s3Result.s3Key,
              s3Bucket: s3Result.s3Bucket,
              uploadedBy: user.id,
              comment: comment?.trim() || 'Initial version',
            },
          },
        },
        include: {
          uploader: { select: { id: true, name: true, role: true } },
          versions: {
            include: {
              uploader: { select: { id: true, name: true } },
            },
          },
        },
      });

      res.status(201).json(document);
    } catch (error: any) {
      console.error('Failed to upload document:', error);
      res.status(500).json({ error: safeErrorMessage(error, 'Failed to upload document') });
    }
  }
);

// GET /api/projects/:projectId/document-folders — List distinct folders with document counts
router.get('/projects/:projectId/document-folders', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { projectId } = req.params;
    const user = req.user!;
    const companyId = req.tenantId!;

    const access = await canAccessDocuments(user.id, companyId, projectId);
    if (!access.exists) {
      return res.status(404).json({ error: 'Project not found' });
    }
    if (!access.allowed) {
      return res.status(403).json({ error: 'You are not a member of this project and cannot access its documents.' });
    }

    const groups = await prisma.document.groupBy({
      by: ['folder'],
      where: { companyId, projectId, folder: { not: null } },
      _count: { id: true },
    });

    const folders = groups
      .filter((g): g is typeof g & { folder: string } => Boolean(g.folder))
      .map((g) => ({
        name: g.folder,
        count: g._count.id,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    res.json({ folders });
  } catch (error) {
    console.error('Failed to get document folders:', error);
    res.status(500).json({ error: 'Failed to retrieve document folders' });
  }
});

// PATCH /api/projects/:projectId/documents/:documentId/folder — Move document to a folder (or null)
router.patch(
  '/projects/:projectId/documents/:documentId/folder',
  requireAuth,
  async (req: AuthRequest, res: Response) => {
    try {
      const { projectId, documentId } = req.params;
      const user = req.user!;
      const companyId = req.tenantId!;

      const access = await canAccessDocuments(user.id, companyId, projectId);
      if (!access.exists) {
        return res.status(404).json({ error: 'Project not found' });
      }
      if (!access.allowed) {
        return res.status(403).json({ error: 'You are not a member of this project and cannot modify its documents.' });
      }

      const parsed = normalizeFolderName(req.body?.folder);
      if (parsed.error) {
        return res.status(400).json({ error: parsed.error });
      }

      const doc = await prisma.document.findFirst({
        where: { id: documentId, companyId, projectId },
        select: { id: true },
      });
      if (!doc) {
        return res.status(404).json({ error: 'Document not found in this project.' });
      }

      const canonicalFolder = parsed.value
        ? await resolveCanonicalFolderName(companyId, projectId, parsed.value)
        : null;

      const updated = await prisma.document.update({
        where: { id: documentId },
        data: { folder: canonicalFolder },
        select: { id: true, projectId: true, folder: true, updatedAt: true },
      });

      res.json({ document: updated });
    } catch (error) {
      console.error('Failed to move document folder:', error);
      res.status(500).json({ error: 'Failed to move document to folder' });
    }
  }
);

// PATCH /api/projects/:projectId/document-folders/rename — Rename a folder across all its documents
router.patch(
  '/projects/:projectId/document-folders/rename',
  requireAuth,
  async (req: AuthRequest, res: Response) => {
    try {
      const { projectId } = req.params;
      const user = req.user!;
      const companyId = req.tenantId!;

      const access = await canAccessDocuments(user.id, companyId, projectId);
      if (!access.exists) {
        return res.status(404).json({ error: 'Project not found' });
      }
      if (!access.allowed) {
        return res.status(403).json({ error: 'You are not a member of this project and cannot rename folders.' });
      }

      const fromName = typeof req.body?.fromName === 'string' ? req.body.fromName.trim() : '';
      if (!fromName) {
        return res.status(400).json({ error: 'Original folder name is required.' });
      }

      const toParsed = normalizeFolderName(req.body?.toName);
      if (toParsed.error || !toParsed.value) {
        return res.status(400).json({ error: toParsed.error || 'New folder name cannot be empty.' });
      }

      const existingGroups = await prisma.document.groupBy({
        by: ['folder'],
        where: { companyId, projectId, folder: { not: null } },
      });

      const conflict = existingGroups.find(
        (g) =>
          g.folder &&
          g.folder.toLowerCase() === toParsed.value!.toLowerCase() &&
          g.folder.toLowerCase() !== fromName.toLowerCase()
      );
      if (conflict?.folder) {
        return res.status(409).json({ error: `A folder named "${conflict.folder}" already exists.` });
      }

      const result = await prisma.document.updateMany({
        where: { companyId, projectId, folder: fromName },
        data: { folder: toParsed.value },
      });

      res.json({
        fromName,
        toName: toParsed.value,
        updatedCount: result.count,
      });
    } catch (error) {
      console.error('Failed to rename document folder:', error);
      res.status(500).json({ error: 'Failed to rename document folder' });
    }
  }
);

// DELETE /api/projects/:projectId/document-folders — Unassign folder (moves docs to General / Uncategorized)
router.delete(
  '/projects/:projectId/document-folders',
  requireAuth,
  async (req: AuthRequest, res: Response) => {
    try {
      const { projectId } = req.params;
      const user = req.user!;
      const companyId = req.tenantId!;

      const access = await canAccessDocuments(user.id, companyId, projectId);
      if (!access.exists) {
        return res.status(404).json({ error: 'Project not found' });
      }
      if (!access.allowed) {
        return res.status(403).json({ error: 'You are not a member of this project and cannot delete folders.' });
      }

      const rawName = req.body?.name ?? req.query?.name;
      const name = typeof rawName === 'string' ? rawName.trim() : '';
      if (!name) {
        return res.status(400).json({ error: 'Folder name is required.' });
      }

      const result = await prisma.document.updateMany({
        where: { companyId, projectId, folder: name },
        data: { folder: null },
      });

      res.json({
        name,
        movedToUncategorizedCount: result.count,
      });
    } catch (error) {
      console.error('Failed to delete document folder:', error);
      res.status(500).json({ error: 'Failed to delete document folder' });
    }
  }
);

// POST /api/documents/:id/versions — Upload a new revision version (v2, v3...)
router.post(
  '/documents/:id/versions',
  requireAuth,
  fileUploadLimiter,
  upload.single('file'),
  async (req: AuthRequest, res: Response) => {
    try {
      const { id: documentId } = req.params;
      const user = req.user!;
      const file = req.file;
      const { comment } = req.body;

      const companyId = req.tenantId!;
      const doc = await prisma.document.findFirst({
        where: { id: documentId, companyId },
        include: { versions: { orderBy: { version: 'desc' }, take: 1 } },
      });

      if (!doc) {
        return res.status(404).json({ error: 'Document not found' });
      }

      const access = await canAccessDocuments(user.id, companyId, doc.projectId);
      if (!access.allowed) {
        return res.status(403).json({ error: 'You are not a member of this project and cannot add new versions.' });
      }

      if (!file) {
        return res.status(400).json({ error: 'A file must be provided for the new version.' });
      }

      if (file.size > MAX_FILE_SIZE_BYTES) {
        return res.status(400).json({ error: 'File exceeds the maximum allowed size of 10 MB.' });
      }

      const validation = validateFileType(file.originalname, file.buffer);
      if (!validation.valid) {
        return res.status(400).json({ error: validation.error });
      }

      const nextVersion = doc.currentVersion + 1;
      const s3Key = `tenants/${companyId}/documents/${doc.projectId}/${Date.now()}_v${nextVersion}_${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`;

      const s3Result = await uploadToS3({
        key: s3Key,
        body: file.buffer,
        contentType: validation.canonicalMimeType,
      });

      const newVersionRecord = await prisma.documentVersion.create({
        data: {
          documentId,
          version: nextVersion,
          fileName: file.originalname,
          fileSize: file.size,
          mimeType: validation.canonicalMimeType,
          s3Key: s3Result.s3Key,
          s3Bucket: s3Result.s3Bucket,
          uploadedBy: user.id,
          comment: comment?.trim() || `Revision v${nextVersion}`,
        },
      });

      await prisma.document.update({
        where: { id: documentId },
        data: {
          currentVersion: nextVersion,
          fileType: validation.extension,
        },
      });

      res.status(201).json(newVersionRecord);
    } catch (error: any) {
      console.error('Failed to upload new document version:', error);
      res.status(500).json({ error: safeErrorMessage(error, 'Failed to upload version') });
    }
  }
);

// GET /api/documents/:id/download — Download file content (current or specific old version)
router.get('/documents/:id/download', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: documentId } = req.params;
    const versionParam = req.query.version as string;
    const user = req.user!;

    const companyId = req.tenantId!;
    const doc = await prisma.document.findFirst({
      where: { id: documentId, companyId },
      include: {
        versions: true,
      },
    });

    if (!doc) {
      return res.status(404).json({ error: 'Document not found' });
    }

    const access = await canAccessDocuments(user.id, companyId, doc.projectId);
    if (!access.allowed) {
      return res.status(403).json({ error: 'Unauthorized to download this document.' });
    }

    const versionNum = versionParam ? Number(versionParam) : doc.currentVersion;
    const versionRecord = doc.versions.find((v) => v.version === versionNum);

    if (!versionRecord) {
      return res.status(404).json({ error: `Version ${versionNum} not found for this document.` });
    }

    const s3Data = await getFromS3(versionRecord.s3Key);

    const SAFE_INLINE_MIMES = new Set(['application/pdf', 'image/png', 'image/jpeg']);
    const SAFE_CANONICAL_MIMES = new Set([
      'application/pdf',
      'image/png',
      'image/jpeg',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/acad',
    ]);
    const storedMime = (versionRecord.mimeType || '').toLowerCase().trim();
    const safeContentType = SAFE_CANONICAL_MIMES.has(storedMime) ? storedMime : 'application/octet-stream';
    const allowInline = req.query.inline === 'true' && SAFE_INLINE_MIMES.has(safeContentType);
    const disposition = allowInline ? 'inline' : 'attachment';

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', safeContentType);
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${encodeURIComponent(versionRecord.fileName)}"`
    );
    res.send(s3Data.buffer);
  } catch (error) {
    console.error('Failed to download document:', error);
    res.status(500).json({ error: 'Failed to retrieve document binary from storage' });
  }
});

// DELETE /api/documents/:id — Delete entire document and all its versions from DB and Cloudinary
router.delete('/documents/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: documentId } = req.params;
    const user = req.user!;

    const doc = await prisma.document.findFirst({
      where: { id: documentId, companyId: req.tenantId! },
      include: {
        versions: true,
        project: { select: { id: true, ownerId: true } },
      },
    });

    if (!doc) {
      return res.status(404).json({ error: 'Document not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = doc.project?.ownerId === user.id;
    const isUploader = doc.uploadedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isUploader;

    if (!canDelete) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to delete this document.' });
    }

    // Delete all version files from Cloudinary / S3 / local storage
    for (const version of doc.versions) {
      if (version.s3Key) {
        try {
          await deleteFromS3(version.s3Key);
        } catch (delErr) {
          console.warn(`[documents] Failed to delete Cloudinary file for version ${version.version}:`, delErr);
        }
      }
    }

    // Delete document record from DB (cascades to DocumentVersion)
    await prisma.document.delete({
      where: { id: documentId },
    });

    res.json({
      success: true,
      message: `Document "${doc.title}" and its ${doc.versions.length} version(s) deleted permanently from cloud storage.`,
    });
  } catch (error: any) {
    console.error('Failed to delete document:', error);
    res.status(500).json({ error: safeErrorMessage(error, 'Failed to delete document') });
  }
});

// DELETE /api/documents/:id/versions/:version — Delete specific version from DB and Cloudinary
router.delete('/documents/:id/versions/:version', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const { id: documentId, version: versionStr } = req.params;
    const versionNum = parseInt(versionStr, 10);
    const user = req.user!;

    if (isNaN(versionNum)) {
      return res.status(400).json({ error: 'Invalid version number' });
    }

    const doc = await prisma.document.findFirst({
      where: { id: documentId, companyId: req.tenantId! },
      include: {
        versions: { orderBy: { version: 'desc' } },
        project: { select: { id: true, ownerId: true } },
      },
    });

    if (!doc) {
      return res.status(404).json({ error: 'Document not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = doc.project?.ownerId === user.id;
    const isUploader = doc.uploadedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isUploader;

    if (!canDelete) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to delete this version.' });
    }

    const targetVersion = doc.versions.find((v) => v.version === versionNum);
    if (!targetVersion) {
      return res.status(404).json({ error: `Version ${versionNum} not found` });
    }

    // If this is the only remaining version, delete the whole document
    if (doc.versions.length <= 1) {
      if (targetVersion.s3Key) {
        await deleteFromS3(targetVersion.s3Key);
      }
      await prisma.document.delete({ where: { id: documentId } });
      return res.json({
        success: true,
        message: 'Document and its only version deleted permanently from cloud storage.',
        documentDeleted: true,
      });
    }

    // Delete the file from Cloudinary / S3 / local
    if (targetVersion.s3Key) {
      await deleteFromS3(targetVersion.s3Key);
    }

    // Delete the version record
    await prisma.documentVersion.delete({
      where: { id: targetVersion.id },
    });

    // If the deleted version was currentVersion, update document to point to highest remaining version
    if (doc.currentVersion === versionNum) {
      const remainingVersions = doc.versions.filter((v) => v.version !== versionNum);
      const highestRemaining = remainingVersions[0];
      await prisma.document.update({
        where: { id: documentId },
        data: {
          currentVersion: highestRemaining.version,
          fileType: highestRemaining.fileName.split('.').pop()?.toUpperCase() || doc.fileType,
        },
      });
    }

    res.json({
      success: true,
      message: `Version ${versionNum} deleted permanently from cloud storage.`,
      documentDeleted: false,
    });
  } catch (error: any) {
    console.error('Failed to delete document version:', error);
    res.status(500).json({ error: safeErrorMessage(error, 'Failed to delete document version') });
  }
});

export default router;
