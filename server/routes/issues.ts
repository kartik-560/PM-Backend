import { Router, Response } from 'express';
import multer from 'multer';
import { prisma } from '../../lib/prisma.js';
import { AuthRequest, requireAuth } from '../auth.js';
import { IssueCreateSchema, IssueUpdateSchema } from '../../lib/validators.js';
import {
  getUserHierarchyContext,
  canViewProject,
  canManageIssue,
  buildTaskVisibilityWhere,
} from '../services/authorizationService.js';
import { createNotification } from '../services/notificationService.js';
import { sendIssueWorkflowEmail } from '../services/emailService.js';
import {
  validateEvidenceFile,
  storeEvidenceAttachment,
  cleanupEvidenceFiles,
  getFromS3,
  MAX_EVIDENCE_FILE_SIZE_BYTES,
  MAX_EVIDENCE_ATTACHMENTS,
} from '../services/evidenceService.js';
import {
  deleteFromS3,
  destroyCloudinaryVideo,
  getCloudinarySigningConfig,
  signCloudinaryUpload,
} from '../services/s3Service.js';
import { requireTenantContext } from '../middleware/tenant.js';
import { fileUploadLimiter } from '../utils/rateLimiters.js';
import { buildIssuesWorkbook } from '../services/issueExportService.js';

const router = Router();
router.use(requireTenantContext);

async function validateIssueSubProjectAndAssignee(
  companyId: number,
  projectId: string,
  projectOwnerId: string,
  subProjectId?: string | null,
  assigneeId?: string | null
): Promise<{ error?: string; subProjectName?: string | null }> {
  let subProjectName: string | null = null;

  if (subProjectId) {
    const sp = await prisma.subProject.findFirst({
      where: { id: subProjectId, projectId, project: { companyId } },
      select: { id: true, name: true },
    });
    if (!sp) {
      return { error: 'Selected sub-project does not belong to this project.' };
    }
    subProjectName = sp.name;
  }

  if (assigneeId) {
    const targetUser = await prisma.user.findFirst({
      where: { id: assigneeId, companyId },
      select: { id: true, deletedAt: true },
    });
    if (!targetUser || targetUser.deletedAt !== null) {
      return { error: 'Issue assignee must be an active member of this project.' };
    }

    if (assigneeId !== projectOwnerId) {
      const membership = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId, userId: assigneeId } },
        select: { id: true },
      });
      if (!membership) {
        return { error: 'Issue assignee must be an active member of this project.' };
      }
    }
  }

  return { subProjectName };
}

const SERVERLESS_MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || Math.floor(4.5 * 1024 * 1024);

function safeIssueErrorMessage(error: any, fallback: string): string {
  return process.env.NODE_ENV === 'production' ? fallback : error?.message || fallback;
}

async function logIssueActivity(params: {
  companyId: number;
  issueId: string;
  actorId: string;
  action: string;
  fromValue?: string | null;
  toValue?: string | null;
  summary: string;
}): Promise<void> {
  try {
    await prisma.issueActivityLog.create({
      data: {
        companyId: params.companyId,
        issueId: params.issueId,
        actorId: params.actorId,
        action: params.action,
        fromValue: params.fromValue ?? null,
        toValue: params.toValue ?? null,
        summary: params.summary,
      },
    });
  } catch (err) {
    console.error('[Issues] Failed to write IssueActivityLog:', err);
  }
}

// Configure multer memory storage for evidence attachments
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: Math.min(MAX_EVIDENCE_FILE_SIZE_BYTES, SERVERLESS_MAX_UPLOAD_BYTES),
    files: MAX_EVIDENCE_ATTACHMENTS,
  },
});

const MAX_PROOF_VIDEOS = 2;
const MAX_PROOF_VIDEO_SIZE_BYTES = 20 * 1024 * 1024;
const ALLOWED_VIDEO_MIME_TYPES = new Set(['video/mp4', 'video/webm', 'video/quicktime']);

interface IncomingVideoPayload {
  publicId: string;
  secureUrl: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
}

function parseIncomingVideos(
  raw: unknown,
  companyId: number,
  cloudName: string
): { videos: IncomingVideoPayload[]; error?: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { videos: [] };
  }
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { videos: [], error: 'Invalid videos payload format.' };
    }
  }
  if (!Array.isArray(parsed)) {
    return { videos: [], error: 'Videos payload must be an array.' };
  }
  if (parsed.length > MAX_PROOF_VIDEOS) {
    return { videos: [], error: `Maximum ${MAX_PROOF_VIDEOS} proof videos are allowed per issue.` };
  }

  const videos: IncomingVideoPayload[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') {
      return { videos: [], error: 'Invalid video attachment metadata.' };
    }
    const { publicId, secureUrl, fileName, fileSize, mimeType } = item as Record<string, unknown>;
    if (
      typeof publicId !== 'string' ||
      typeof secureUrl !== 'string' ||
      typeof fileName !== 'string' ||
      typeof mimeType !== 'string' ||
      typeof fileSize !== 'number'
    ) {
      return { videos: [], error: 'Incomplete video attachment metadata.' };
    }
    if (!ALLOWED_VIDEO_MIME_TYPES.has(mimeType.toLowerCase())) {
      return { videos: [], error: 'Only MP4, WEBM, and MOV (QuickTime) videos are allowed.' };
    }
    if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_PROOF_VIDEO_SIZE_BYTES) {
      return { videos: [], error: 'Each proof video must be 20 MB or smaller.' };
    }
    if (!publicId.startsWith(`issues/${companyId}/`)) {
      return { videos: [], error: 'Invalid video storage key for this workspace.' };
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(secureUrl);
    } catch {
      return { videos: [], error: 'Invalid video secureUrl.' };
    }
    if (
      parsedUrl.protocol !== 'https:' ||
      parsedUrl.hostname !== 'res.cloudinary.com' ||
      !cloudName ||
      !parsedUrl.pathname.startsWith(`/${cloudName}/video/upload/`)
    ) {
      return { videos: [], error: 'Video URL must be a valid Cloudinary upload URL for this workspace.' };
    }

    videos.push({
      publicId,
      secureUrl,
      fileName: fileName.slice(0, 255),
      fileSize: Math.round(fileSize),
      mimeType: mimeType.toLowerCase(),
    });
  }

  return { videos };
}

// POST /api/issues/video-upload-signature - Mint short-lived Cloudinary signature for direct browser video upload
router.post('/video-upload-signature', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const { projectId, fileSize, mimeType } = req.body || {};

    if (!projectId || typeof projectId !== 'string') {
      return res.status(400).json({ error: 'projectId is required.' });
    }
    if (typeof mimeType !== 'string' || !ALLOWED_VIDEO_MIME_TYPES.has(mimeType.toLowerCase())) {
      return res.status(400).json({ error: 'Only MP4, WEBM, and MOV (QuickTime) videos are allowed.' });
    }
    if (
      typeof fileSize !== 'number' ||
      !Number.isFinite(fileSize) ||
      fileSize <= 0 ||
      fileSize > MAX_PROOF_VIDEO_SIZE_BYTES
    ) {
      return res.status(400).json({ error: 'Video file size must be between 1 byte and 20 MB.' });
    }

    const project = await prisma.project.findFirst({
      where: { id: projectId, companyId },
      select: { id: true },
    });
    if (!project) {
      return res.status(404).json({ error: 'Project not found.' });
    }

    const ctx = await getUserHierarchyContext(req.user!.id);
    if (!canViewProject(ctx, project.id)) {
      return res.status(403).json({ error: 'Forbidden: You do not have access to this project.' });
    }

    const cfg = getCloudinarySigningConfig();
    if (!cfg) {
      return res.status(503).json({ error: 'Video storage (Cloudinary) is not configured on the server.' });
    }

    const timestamp = Math.round(Date.now() / 1000);
    const folder = `issues/${companyId}/${project.id}/videos`;
    const signature = signCloudinaryUpload({ timestamp, folder });
    if (!signature) {
      return res.status(503).json({ error: 'Failed to generate upload signature.' });
    }

    return res.json({
      signature,
      timestamp,
      folder,
      cloudName: cfg.cloudName,
      apiKey: cfg.apiKey,
    });
  } catch (error: any) {
    console.error('[Issues] Failed to sign video upload:', error);
    return res.status(500).json({ error: 'Failed to generate video upload signature.' });
  }
});

// DELETE /api/issues/video-upload-temp - Clean up an orphaned pre-uploaded video before issue submission
router.delete('/video-upload-temp', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const companyId = req.tenantId!;
    const { publicId } = req.body || {};
    if (typeof publicId !== 'string' || !publicId.startsWith(`issues/${companyId}/`)) {
      return res.status(400).json({ error: 'Invalid publicId for this workspace.' });
    }

    const existing = await prisma.issueAttachment.findFirst({
      where: {
        issue: { companyId },
        s3Key: { contains: publicId },
      },
      select: { id: true },
    });
    if (existing) {
      return res.status(400).json({ error: 'Cannot delete a video already attached to an issue.' });
    }

    await destroyCloudinaryVideo(publicId);
    return res.json({ ok: true });
  } catch (error: any) {
    console.error('[Issues] Failed to delete temp video:', error);
    return res.status(500).json({ error: 'Failed to delete temporary video.' });
  }
});

// GET /api/issues/summary - Fast aggregation of issue metrics across authorized projects
router.get('/summary', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const { projectId } = req.query;
    const where: any = { companyId: req.tenantId! };

    if (projectId && projectId !== 'ALL') {
      const pId = String(projectId);
      if (!canViewProject(ctx, pId)) {
        return res.status(403).json({ error: 'You do not have access to issues for this project.' });
      }
      where.projectId = pId;
    } else {
      if (!ctx.isExecutive) {
        where.projectId = { in: ctx.authorizedProjectIds };
      }
    }

    const [stateGroups, severityGroups, total] = await Promise.all([
      prisma.issue.groupBy({
        by: ['state'],
        where,
        _count: { id: true },
      }),
      prisma.issue.groupBy({
        by: ['severity'],
        where,
        _count: { id: true },
      }),
      prisma.issue.count({ where }),
    ]);

    const stateCounts: Record<string, number> = {};
    stateGroups.forEach((g) => {
      stateCounts[g.state] = g._count.id;
    });

    const severityCounts: Record<string, number> = {
      Minor: 0,
      Major: 0,
      Critical: 0,
    };
    severityGroups.forEach((g) => {
      severityCounts[g.severity] = g._count.id;
    });

    const closedCount = stateCounts['Closed'] || 0;
    const openCount = total - closedCount;

    res.json({
      total,
      openCount,
      closedCount,
      byState: stateCounts,
      bySeverity: severityCounts,
      criticalCount: severityCounts['Critical'] || 0,
      majorCount: severityCounts['Major'] || 0,
      minorCount: severityCounts['Minor'] || 0,
    });
  } catch (error: any) {
    console.error('Failed to get issues summary:', error);
    res.status(500).json({ error: 'Failed to retrieve issues summary' });
  }
});

function buildIssueFilterWhere(
  companyId: number,
  ctx: Awaited<ReturnType<typeof getUserHierarchyContext>>,
  query: AuthRequest['query'],
  userId: string
): { error?: string; status?: number; where?: any } {
  const { projectId, subProjectId, assigneeId, assignedToMe, reportedById, severity, state, search, fromDate, toDate } = query;
  const where: any = { companyId };

  if (projectId && projectId !== 'ALL') {
    const pId = String(projectId);
    if (!canViewProject(ctx, pId)) {
      return { error: 'You do not have access to issues for this project.', status: 403 };
    }
    where.projectId = pId;
  } else if (!ctx.isExecutive) {
    where.projectId = { in: ctx.authorizedProjectIds };
  }

  if (severity && severity !== 'ALL') {
    where.severity = String(severity);
  }

  if (subProjectId && subProjectId !== 'ALL') {
    const sub = String(subProjectId);
    if (sub === 'main' || sub === 'MAIN') {
      where.subProjectId = null;
    } else {
      where.subProjectId = sub;
    }
  }

  if (reportedById && reportedById !== 'ALL') {
    where.raisedBy = String(reportedById);
  }

  if (assignedToMe === 'true') {
    where.assigneeId = userId;
  } else if (assigneeId && assigneeId !== 'ALL') {
    where.assigneeId = String(assigneeId);
  }

  if (state && state !== 'ALL') {
    const s = String(state);
    if (s === 'OPEN' || s === 'Open') {
      where.state = { not: 'Closed' };
    } else if (s === 'OPEN_ONLY') {
      where.state = 'Open';
    } else if (s === 'PENDING_VERIFICATION' || s === 'Pending Verification') {
      where.state = 'Pending Verification';
    } else if (s === 'CLOSED' || s === 'Closed') {
      where.state = 'Closed';
    } else {
      where.state = s;
    }
  }

  const createdAtFilter: { gte?: Date; lte?: Date } = {};
  if (typeof fromDate === 'string' && fromDate.trim()) {
    const parsedFrom = new Date(fromDate.trim());
    if (!Number.isNaN(parsedFrom.getTime())) {
      createdAtFilter.gte = parsedFrom;
    }
  }
  if (typeof toDate === 'string' && toDate.trim()) {
    const parsedTo = new Date(toDate.trim());
    if (!Number.isNaN(parsedTo.getTime())) {
      createdAtFilter.lte = parsedTo;
    }
  }
  if (createdAtFilter.gte || createdAtFilter.lte) {
    where.createdAt = createdAtFilter;
  }

  if (search && typeof search === 'string' && search.trim()) {
    const term = search.trim();
    where.OR = [
      { title: { contains: term, mode: 'insensitive' } },
      { detail: { contains: term, mode: 'insensitive' } },
      { project: { name: { contains: term, mode: 'insensitive' } } },
    ];
  }

  return { where };
}

// GET /api/issues - List issues across projects or by project
router.get('/', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);
    const {
      page,
      limit,
      sortBy = 'raisedAt',
      sortOrder = 'desc',
    } = req.query;

    const filterResult = buildIssueFilterWhere(req.tenantId!, ctx, req.query, user.id);
    if (filterResult.error) {
      return res.status(filterResult.status || 403).json({ error: filterResult.error });
    }
    const where = filterResult.where;

    const selectProjection = {
      id: true,
      projectId: true,
      subProjectId: true,
      taskId: true,
      title: true,
      severity: true,
      detail: true,
      stepsToReproduce: true,
      state: true,
      ownerId: true,
      assigneeId: true,
      raisedBy: true,
      raisedAt: true,
      closedAt: true,
      reopenComment: true,
      createdAt: true,
      updatedAt: true,
      project: { select: { id: true, name: true, ownerId: true } },
      subProject: { select: { id: true, name: true, type: true } },
      task: { select: { id: true, title: true } },
      owner: { select: { id: true, name: true, avatarUrl: true } },
      assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
      raiser: { select: { id: true, name: true, avatarUrl: true } },
      attachments: {
        select: {
          id: true,
          fileName: true,
          fileSize: true,
          mimeType: true,
          fileType: true,
          createdAt: true,
        },
      },
    };

    const isPaginated = page !== undefined || limit !== undefined;
    const pageNum = Math.max(1, parseInt(String(page || '1'), 10) || 1);
    const take = limit ? Math.max(1, Math.min(100, parseInt(String(limit), 10) || 50)) : 50;
    const skip = (pageNum - 1) * take;

    const validSortFields = ['raisedAt', 'severity', 'state', 'title'];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : 'raisedAt';
    const order = String(sortOrder).toLowerCase() === 'asc' ? 'asc' : 'desc';
    const orderBy = [{ [field]: order }];

    if (isPaginated) {
      const [total, issues] = await Promise.all([
        prisma.issue.count({ where }),
        prisma.issue.findMany({
          where,
          select: selectProjection,
          orderBy,
          skip,
          take,
        }),
      ]);

      const totalPages = Math.ceil(total / take) || 1;
      res.setHeader('X-Total-Count', String(total));
      return res.json({
        issues,
        pagination: {
          total,
          page: pageNum,
          limit: take,
          totalPages,
        },
      });
    }

    const issues = await prisma.issue.findMany({
      where,
      select: selectProjection,
      orderBy: { raisedAt: 'desc' },
    });

    res.setHeader('X-Total-Count', String(issues.length));
    res.json(issues);
  } catch (error: any) {
    console.error('Failed to fetch issues:', error);
    res.status(500).json({ error: 'Failed to fetch issues' });
  }
});

// GET /api/issues/export - Export filtered issues & attachment links to .xlsx (placed before /:id)
router.get('/export', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const ctx = await getUserHierarchyContext(user.id);

    const filterResult = buildIssueFilterWhere(req.tenantId!, ctx, req.query, user.id);
    if (filterResult.error) {
      return res.status(filterResult.status || 403).json({ error: filterResult.error });
    }

    const exportWhere: any = { ...filterResult.where };
    const rawIds = req.query.ids;
    if (typeof rawIds === 'string' && rawIds.trim()) {
      const parsedIds = Array.from(
        new Set(
          rawIds
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean)
        )
      ).slice(0, 5000);
      if (parsedIds.length > 0) {
        exportWhere.id = { in: parsedIds };
      }
    }

    const { sortBy = 'raisedAt', sortOrder = 'desc' } = req.query;
    const validSortFields = ['raisedAt', 'severity', 'state', 'title'];
    const field = validSortFields.includes(String(sortBy)) ? String(sortBy) : 'raisedAt';
    const order = String(sortOrder).toLowerCase() === 'asc' ? 'asc' : 'desc';

    const issues = await prisma.issue.findMany({
      where: exportWhere,
      select: {
        id: true,
        title: true,
        detail: true,
        stepsToReproduce: true,
        state: true,
        severity: true,
        raisedAt: true,
        closedAt: true,
        reopenComment: true,
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        raiser: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            mimeType: true,
            fileType: true,
          },
          orderBy: { createdAt: 'asc' },
        },
      },
      orderBy: [{ [field]: order }],
      take: 5000,
    });

    const baseUrl =
      process.env.PUBLIC_API_URL ||
      process.env.BACKEND_URL ||
      `${req.protocol}://${req.get('host')}`;

    const workbook = await buildIssuesWorkbook(issues, baseUrl);
    const dateStamp = new Date().toISOString().slice(0, 10);

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="issues-export-${dateStamp}.xlsx"`
    );

    await workbook.xlsx.write(res);
    res.end();
  } catch (error: any) {
    console.error('Failed to export issues to Excel:', error);
    if (!res.headersSent) {
      res.status(500).json({ error: 'Failed to export issues to Excel' });
    }
  }
});

// POST /api/issues - Raise issue with steps to reproduce and evidence attachments
router.post('/', requireAuth, fileUploadLimiter, upload.array('evidence', MAX_EVIDENCE_ATTACHMENTS), async (req: AuthRequest, res: Response) => {
  const uploadedS3Keys: string[] = [];

  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const validation = IssueCreateSchema.safeParse(req.body);
    if (!validation.success) {
      const firstIssue = validation.error.issues[0];
      const field = firstIssue?.path?.[0] ? `${String(firstIssue.path[0])}: ` : '';
      return res.status(400).json({
        error: `${field}${firstIssue?.message || 'Invalid input'}`,
        details: validation.error.format(),
      });
    }

    const companyId = req.tenantId!;
    const project = await prisma.project.findFirst({
      where: { id: validation.data.projectId, companyId },
    });

    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!canViewProject(ctx, project.id)) {
      return res.status(403).json({ error: 'Forbidden: You must have access to the project to raise an issue.' });
    }

    const refCheck = await validateIssueSubProjectAndAssignee(
      companyId,
      project.id,
      project.ownerId,
      validation.data.subProjectId,
      validation.data.assigneeId
    );
    if (refCheck.error) {
      return res.status(400).json({ error: refCheck.error });
    }

    if (validation.data.taskId) {
      const targetTask = await prisma.task.findFirst({
        where: { id: validation.data.taskId, ...buildTaskVisibilityWhere(companyId, user.id), phase: { projectId: project.id } },
        select: { id: true },
      });
      if (!targetTask) {
        return res.status(400).json({ error: 'Selected task does not belong to this project.' });
      }
    }

    // Process and validate evidence files if present (strict max 5 images)
    const files = (req.files as Express.Multer.File[]) || [];
    if (files.length > MAX_EVIDENCE_ATTACHMENTS) {
      return res.status(400).json({ error: 'Maximum 5 proof images are allowed per issue.' });
    }

    const validatedFilesData: Array<{
      file: Express.Multer.File;
      validation: ReturnType<typeof validateEvidenceFile>;
    }> = [];

    for (const file of files) {
      if (!file.mimetype || !file.mimetype.startsWith('image/')) {
        return res.status(400).json({ error: 'Only image files are allowed for proof uploads.' });
      }
      const fileValidation = validateEvidenceFile(file);
      if (!fileValidation.valid || fileValidation.fileType !== 'IMAGE') {
        return res.status(400).json({
          error: fileValidation.error || 'Only image files (PNG, JPG, JPEG, WEBP) are allowed for proof uploads.',
        });
      }
      validatedFilesData.push({ file, validation: fileValidation });
    }

    // Parse & validate pre-uploaded proof videos if present (max 2 videos, max 20 MB each)
    const cloudinaryCfg = getCloudinarySigningConfig();
    const videoParse = parseIncomingVideos(
      req.body?.videos,
      companyId,
      cloudinaryCfg?.cloudName || ''
    );
    if (videoParse.error) {
      return res.status(400).json({ error: videoParse.error });
    }

    // Upload files to storage (S3 / local fallback)
    const attachmentsToCreate: Array<{
      fileName: string;
      fileSize: number;
      mimeType: string;
      fileType: string;
      s3Key: string;
      s3Bucket: string;
    }> = [];

    for (const v of videoParse.videos) {
      attachmentsToCreate.push({
        fileName: v.fileName,
        fileSize: v.fileSize,
        mimeType: v.mimeType,
        fileType: 'VIDEO',
        s3Key: v.secureUrl,
        s3Bucket: 'cloudinary',
      });
    }

    for (const item of validatedFilesData) {
      const uploadResult = await storeEvidenceAttachment({
        tenantId: companyId,
        projectId: project.id,
        file: item.file,
        validation: item.validation,
      });

      uploadedS3Keys.push(uploadResult.s3Key);
      attachmentsToCreate.push({
        fileName: item.file.originalname,
        fileSize: item.file.size,
        mimeType: item.validation.mimeType,
        fileType: item.validation.fileType,
        s3Key: uploadResult.s3Key,
        s3Bucket: uploadResult.s3Bucket,
      });
    }

    // Persist Issue and attachments transactionally
    const issue = await prisma.issue.create({
      data: {
        companyId,
        projectId: validation.data.projectId,
        subProjectId: validation.data.subProjectId ?? null,
        assigneeId: validation.data.assigneeId ?? null,
        taskId: validation.data.taskId || null,
        title: validation.data.title,
        severity: validation.data.severity,
        detail: validation.data.detail,
        stepsToReproduce: validation.data.stepsToReproduce,
        state: 'Open', // Rule: issue starts Open
        ownerId: project.ownerId,
        raisedBy: user.id,
        attachments: {
          create: attachmentsToCreate,
        },
      },
      include: {
        project: { select: { id: true, name: true, ownerId: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true, avatarUrl: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true, avatarUrl: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true,
          },
        },
      },
    });

    await logIssueActivity({
      companyId,
      issueId: issue.id,
      actorId: user.id,
      action: 'CREATED',
      summary: `Raised issue "${issue.title}"`,
    });

    if (issue.assignee) {
      await logIssueActivity({
        companyId,
        issueId: issue.id,
        actorId: user.id,
        action: 'ASSIGNEE_CHANGED',
        fromValue: 'Unassigned',
        toValue: issue.assignee.name,
        summary: `Assigned to ${issue.assignee.name}`,
      });
    }

    if (attachmentsToCreate.length > 0) {
      await logIssueActivity({
        companyId,
        issueId: issue.id,
        actorId: user.id,
        action: 'ATTACHMENT_ADDED',
        toValue: `${attachmentsToCreate.length} image${attachmentsToCreate.length === 1 ? '' : 's'}`,
        summary: `Uploaded ${attachmentsToCreate.length} proof image${attachmentsToCreate.length === 1 ? '' : 's'}`,
      });
    }

    if (issue.assigneeId && issue.assigneeId !== user.id) {
      const subLabel = issue.subProject?.name ? ` [${issue.subProject.name}]` : '';
      await createNotification({
        companyId,
        userId: issue.assigneeId,
        projectId: project.id,
        title: 'Issue Assigned',
        message: `${user.name} assigned you to "${issue.title}" on ${project.name}${subLabel}`,
        type: 'issue_assignment',
        linkUrl: `/issues?issue=${issue.id}`,
      });
    }

    // Rule: Critical issues must generate the appropriate notification event
    if (issue.severity === 'Critical') {
      const executives = await prisma.user.findMany({
        where: {
          companyId,
          deletedAt: null,
          roleDefinition: { isExecutive: true, isActive: true, isSuperAdmin: false },
        },
      });
      for (const exec of executives) {
        await prisma.notification.create({
          data: {
            companyId,
            userId: exec.id,
            projectId: project.id,
            title: 'CRITICAL ISSUE RAISED',
            message: `${project.name}: "${issue.title}" raised by ${user.name}`,
            type: 'CRITICAL_ISSUE',
            linkUrl: `/issues?issue=${issue.id}`,
          },
        });
      }

      // Also notify Project Owner if different from raiser
      if (project.ownerId !== user.id) {
        await prisma.notification.create({
          data: {
            companyId,
            userId: project.ownerId,
            projectId: project.id,
            title: 'Critical Issue on Your Project',
            message: `"${issue.title}" raised on ${project.name}`,
            type: 'CRITICAL_ISSUE',
            linkUrl: `/issues?issue=${issue.id}`,
          },
        });
      }
    }

    res.status(201).json(issue);
  } catch (error: any) {
    // If persistence fails, clean up any files that were stored to avoid orphaned assets
    if (uploadedS3Keys.length > 0) {
      await cleanupEvidenceFiles(uploadedS3Keys);
    }
    console.error('Failed to raise issue:', error);
    res.status(500).json({ error: safeIssueErrorMessage(error, 'Failed to raise issue') });
  }
});

// GET /api/issues/:id - Single issue detail
router.get('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: {
        project: true,
        subProject: { select: { id: true, name: true, type: true } },
        task: true,
        owner: { select: { id: true, name: true, email: true, avatarUrl: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true, email: true, avatarUrl: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true,
          },
        },
        activityLogs: {
          orderBy: { createdAt: 'desc' },
          include: {
            actor: { select: { id: true, name: true, email: true, avatarUrl: true } },
          },
        },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive && !ctx.bypassPermissions) {
      const isOwner = issue.project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: issue.projectId, userId: user.id } },
      });
      const isRaiser = issue.raisedBy === user.id;
      const isIssueOwner = issue.ownerId === user.id;
      const isAssignee = issue.assigneeId === user.id;

      if (!isOwner && !isMember && !isRaiser && !isIssueOwner && !isAssignee) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to view this issue.' });
      }
    }

    res.json(issue);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to retrieve issue' });
  }
});

// GET /api/issues/:id/attachments/:attachmentId - Download or stream evidence file
router.get('/:id/attachments/:attachmentId', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const { id: issueId, attachmentId } = req.params;
    const download = req.query.download === 'true' || req.query.download === '1';

    const issue = await prisma.issue.findFirst({
      where: { id: issueId, companyId: req.tenantId! },
      include: {
        project: { select: { id: true, ownerId: true } },
        attachments: { where: { id: attachmentId } },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const attachment = issue.attachments[0];
    if (!attachment) {
      return res.status(404).json({ error: 'Attachment not found for this issue' });
    }

    // Access authorization check
    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive && !ctx.bypassPermissions) {
      const isOwner = issue.project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: issue.projectId, userId: user.id } },
      });
      const isRaiser = issue.raisedBy === user.id;
      const isIssueOwner = issue.ownerId === user.id;

      if (!isOwner && !isMember && !isRaiser && !isIssueOwner) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to view evidence for this issue.' });
      }
    }

    // Redirect Cloudinary videos for native Range streaming (avoids buffering 20 MB in serverless memory)
    if (
      !download &&
      attachment.s3Bucket === 'cloudinary' &&
      (attachment.fileType === 'VIDEO' || attachment.mimeType.startsWith('video/')) &&
      attachment.s3Key.startsWith('https://')
    ) {
      return res.redirect(attachment.s3Key);
    }

    const s3Data = await getFromS3(attachment.s3Key);

    res.setHeader('Content-Type', attachment.mimeType || 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    const disposition = download ? 'attachment' : 'inline';
    res.setHeader(
      'Content-Disposition',
      `${disposition}; filename="${encodeURIComponent(attachment.fileName)}"`
    );

    res.send(s3Data.buffer);
  } catch (error: any) {
    console.error('Failed to retrieve issue attachment:', error);
    res.status(500).json({ error: 'Failed to retrieve evidence file from storage' });
  }
});

// PATCH /api/issues/:id - Update issue
router.patch('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageIssue(ctx, issue)) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to update this issue.' });
    }

    const validation = IssueUpdateSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({ error: validation.error.issues[0]?.message || 'Invalid input' });
    }

    const refCheck = await validateIssueSubProjectAndAssignee(
      req.tenantId!,
      issue.projectId,
      issue.project.ownerId,
      validation.data.subProjectId,
      validation.data.assigneeId
    );
    if (refCheck.error) {
      return res.status(400).json({ error: refCheck.error });
    }

    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: validation.data,
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } },
        attachments: {
          select: {
            id: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true,
          },
        },
      },
    });

    if (validation.data.state && validation.data.state !== issue.state) {
      await logIssueActivity({
        companyId: req.tenantId!,
        issueId: updated.id,
        actorId: user.id,
        action: 'STATUS_CHANGED',
        fromValue: issue.state,
        toValue: updated.state,
        summary: `Changed status from ${issue.state} to ${updated.state}`,
      });
    }

    if (
      validation.data.assigneeId !== undefined &&
      validation.data.assigneeId !== issue.assigneeId
    ) {
      const fromName = issue.assignee?.name || 'Unassigned';
      const toName = updated.assignee?.name || 'Unassigned';
      await logIssueActivity({
        companyId: req.tenantId!,
        issueId: updated.id,
        actorId: user.id,
        action: 'ASSIGNEE_CHANGED',
        fromValue: fromName,
        toValue: toName,
        summary:
          toName === 'Unassigned'
            ? `Unassigned from ${fromName}`
            : `Reassigned from ${fromName} to ${toName}`,
      });
    }

    if (validation.data.severity && validation.data.severity !== issue.severity) {
      await logIssueActivity({
        companyId: req.tenantId!,
        issueId: updated.id,
        actorId: user.id,
        action: 'SEVERITY_CHANGED',
        fromValue: issue.severity,
        toValue: updated.severity,
        summary: `Changed severity from ${issue.severity} to ${updated.severity}`,
      });
    }

    const detailsChanged =
      (validation.data.title !== undefined && validation.data.title !== issue.title) ||
      (validation.data.detail !== undefined && validation.data.detail !== issue.detail) ||
      (validation.data.stepsToReproduce !== undefined &&
        (validation.data.stepsToReproduce ?? null) !== (issue.stepsToReproduce ?? null));

    if (detailsChanged) {
      await logIssueActivity({
        companyId: req.tenantId!,
        issueId: updated.id,
        actorId: user.id,
        action: 'UPDATED',
        summary: 'Updated issue details',
      });
    }

    if (
      validation.data.assigneeId &&
      validation.data.assigneeId !== issue.assigneeId &&
      validation.data.assigneeId !== user.id
    ) {
      const subLabel = updated.subProject?.name ? ` [${updated.subProject.name}]` : '';
      await createNotification({
        companyId: req.tenantId!,
        userId: validation.data.assigneeId,
        projectId: issue.projectId,
        title: 'Issue Assigned',
        message: `${user.name} assigned you to "${updated.title}" on ${updated.project.name}${subLabel}`,
        type: 'issue_assignment',
        linkUrl: `/issues?issue=${updated.id}`,
      });
    }

    res.json(updated);
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to update issue' });
  }
});

// POST /api/issues/:id/mark-resolved - Assignee / PM / Admin marks issue resolved (Pending Verification)
router.post('/:id/mark-resolved', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const { resolutionNote } = req.body || {};
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: {
        project: true,
        raiser: { select: { id: true, name: true, email: true } },
        assignee: { select: { id: true, name: true, email: true } },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isAssignee = issue.assigneeId === user.id;
    const isManagerOrAdmin = canManageIssue(ctx, issue);
    if (!isAssignee && !isManagerOrAdmin) {
      return res.status(403).json({
        error: 'Forbidden: Only the Assignee, Project Manager, or Admin can mark this issue resolved.',
      });
    }

    const trimmedNote = typeof resolutionNote === 'string' && resolutionNote.trim() ? resolutionNote.trim() : null;
    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: 'Pending Verification',
        resolutionNote: trimmedNote,
      },
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } },
      },
    });

    if (issue.raisedBy && issue.raisedBy !== user.id) {
      void createNotification({
        companyId: req.tenantId!,
        userId: issue.raisedBy,
        projectId: issue.projectId,
        title: 'Issue Marked Resolved — Please Verify',
        message: `${user.name} marked "${issue.title}" as resolved. Please verify and close the issue.`,
        type: 'issue_assignment',
        linkUrl: `/projects/${issue.projectId}?tab=issues`,
        isPush: true,
      }).catch((err) => {
        console.error('[Issues] Mark-resolved notification failed:', err);
      });

      if (issue.raiser?.email) {
        void sendIssueWorkflowEmail({
          to: issue.raiser.email,
          recipientName: issue.raiser.name,
          actorName: user.name,
          projectName: issue.project.name,
          projectId: issue.projectId,
          issueTitle: issue.title,
          severity: issue.severity,
          action: 'MARK_RESOLVED',
          note: trimmedNote,
        });
      }
    }

    await logIssueActivity({
      companyId: req.tenantId!,
      issueId: updated.id,
      actorId: user.id,
      action: 'STATUS_CHANGED',
      fromValue: issue.state,
      toValue: 'Pending Verification',
      summary: 'Marked issue as Pending Verification',
    });

    res.json({ message: 'Issue marked resolved and awaiting verification', issue: updated });
  } catch (error: any) {
    console.error('Failed to mark issue resolved:', error);
    res.status(500).json({ error: 'Failed to mark issue resolved' });
  }
});

// POST /api/issues/:id/verify-close - Reporter / PM / Admin verifies resolution and closes issue
router.post('/:id/verify-close', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isReporter = issue.raisedBy === user.id;
    const isManagerOrAdmin = canManageIssue(ctx, issue);
    if (!isReporter && !isManagerOrAdmin) {
      return res.status(403).json({
        error: 'Forbidden: Only the Reporter, Project Manager, or Admin can verify and close this issue.',
      });
    }

    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: 'Closed',
        closedAt: new Date(),
      },
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } },
      },
    });

    if (issue.assigneeId && issue.assigneeId !== user.id) {
      void createNotification({
        companyId: req.tenantId!,
        userId: issue.assigneeId,
        projectId: issue.projectId,
        title: 'Issue Verified & Closed',
        message: `${user.name} verified and closed "${issue.title}".`,
        type: 'issue_assignment',
        linkUrl: `/projects/${issue.projectId}?tab=issues`,
        isPush: true,
      }).catch((err) => {
        console.error('[Issues] Verify-close notification failed:', err);
      });
    }

    await logIssueActivity({
      companyId: req.tenantId!,
      issueId: updated.id,
      actorId: user.id,
      action: 'STATUS_CHANGED',
      fromValue: issue.state,
      toValue: 'Closed',
      summary: 'Verified and closed issue',
    });

    res.json({ message: 'Issue verified and closed', issue: updated });
  } catch (error: any) {
    console.error('Failed to verify and close issue:', error);
    res.status(500).json({ error: 'Failed to verify and close issue' });
  }
});

// POST /api/issues/:id/close - Close issue (Rule: closing requires no comment)
router.post('/:id/close', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!canManageIssue(ctx, issue)) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to close this issue.' });
    }

    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: 'Closed',
        closedAt: new Date(),
      },
    });

    await logIssueActivity({
      companyId: req.tenantId!,
      issueId: updated.id,
      actorId: user.id,
      action: 'STATUS_CHANGED',
      fromValue: issue.state,
      toValue: 'Closed',
      summary: 'Marked issue as Closed',
    });

    res.json({ message: 'Issue closed', issue: updated });
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to close issue' });
  }
});

// POST /api/issues/:id/reopen - Reopen / reassign issue
router.post('/:id/reopen', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const { comment, reason, assigneeId } = req.body || {};
    const note = typeof reason === 'string' && reason.trim()
      ? reason.trim()
      : typeof comment === 'string' && comment.trim()
        ? comment.trim()
        : '';

    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: {
        project: true,
        assignee: { select: { id: true, name: true } },
      },
    });
    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isReporter = issue.raisedBy === user.id;
    if (!isReporter && !canManageIssue(ctx, issue)) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to reopen this issue.' });
    }

    let targetAssigneeId = issue.assigneeId;
    if (typeof assigneeId === 'string' && assigneeId.trim()) {
      const validUser = await prisma.user.findFirst({
        where: { id: assigneeId.trim(), companyId: req.tenantId!, deletedAt: null },
        select: { id: true },
      });
      if (!validUser) {
        return res.status(400).json({ error: 'Selected assignee does not belong to this company.' });
      }
      targetAssigneeId = validUser.id;
    }

    const updated = await prisma.issue.update({
      where: { id: req.params.id },
      data: {
        state: 'Open',
        closedAt: null,
        assigneeId: targetAssigneeId,
        reopenComment: note || issue.reopenComment,
      },
      include: {
        project: { select: { id: true, name: true } },
        subProject: { select: { id: true, name: true, type: true } },
        owner: { select: { id: true, name: true } },
        assignee: { select: { id: true, name: true, email: true, avatarUrl: true } },
        raiser: { select: { id: true, name: true } },
      },
    });

    if (targetAssigneeId && targetAssigneeId !== user.id) {
      void createNotification({
        companyId: req.tenantId!,
        userId: targetAssigneeId,
        projectId: issue.projectId,
        title: 'Issue Still Not Resolved — Reassigned',
        message: `${user.name} reopened "${issue.title}"${note ? `: ${note}` : ' — still not resolved.'}`,
        type: 'issue_assignment',
        linkUrl: `/projects/${issue.projectId}?tab=issues`,
        isPush: true,
      }).catch((err) => {
        console.error('[Issues] Reopen notification failed:', err);
      });

      if (updated.assignee?.email) {
        void sendIssueWorkflowEmail({
          to: updated.assignee.email,
          recipientName: updated.assignee.name,
          actorName: user.name,
          projectName: issue.project.name,
          projectId: issue.projectId,
          issueTitle: issue.title,
          severity: issue.severity,
          action: 'REOPENED',
          note: note || null,
        });
      }
    }

    await logIssueActivity({
      companyId: req.tenantId!,
      issueId: updated.id,
      actorId: user.id,
      action: 'STATUS_CHANGED',
      fromValue: issue.state,
      toValue: 'Open',
      summary: note ? `Reopened issue: ${note}` : 'Reopened issue',
    });

    if (targetAssigneeId !== issue.assigneeId) {
      const prevAssignee = issue.assigneeId
        ? await prisma.user.findUnique({ where: { id: issue.assigneeId }, select: { name: true } })
        : null;
      await logIssueActivity({
        companyId: req.tenantId!,
        issueId: updated.id,
        actorId: user.id,
        action: 'ASSIGNEE_CHANGED',
        fromValue: prevAssignee?.name || 'Unassigned',
        toValue: updated.assignee?.name || 'Unassigned',
        summary: `Reassigned from ${prevAssignee?.name || 'Unassigned'} to ${updated.assignee?.name || 'Unassigned'}`,
      });
    }

    res.json({ message: 'Issue reopened', issue: updated });
  } catch (error: any) {
    console.error('Failed to reopen issue:', error);
    res.status(500).json({ error: 'Failed to reopen issue' });
  }
});

// DELETE /api/issues/:id - Delete issue and all its evidence attachments from Cloudinary/S3 and DB
router.delete('/:id', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId: req.tenantId! },
      include: {
        attachments: true,
        project: { select: { id: true, ownerId: true } },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = issue.project?.ownerId === user.id;
    const isRaiser = issue.raisedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isRaiser || canManageIssue(ctx, issue);

    if (!canDelete) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to delete this issue.' });
    }

    // Delete all attachments from Cloudinary / S3 / local storage
    for (const att of issue.attachments) {
      if (att.s3Key) {
        try {
          await deleteFromS3(att.s3Key);
        } catch (delErr) {
          console.warn(`[issues] Failed to delete Cloudinary evidence file for attachment ${att.id}:`, delErr);
        }
      }
    }

    // Delete issue record from DB (cascades to IssueAttachment)
    await prisma.issue.delete({
      where: { id: issue.id },
    });

    res.json({
      success: true,
      message: `Issue "${issue.title}" and its ${issue.attachments.length} attachment(s) deleted permanently from cloud storage.`,
    });
  } catch (error: any) {
    console.error('Failed to delete issue:', error);
    res.status(500).json({ error: safeIssueErrorMessage(error, 'Failed to delete issue') });
  }
});

// DELETE /api/issues/:id/attachments/:attachmentId - Delete single attachment from Cloudinary/S3 and DB
router.delete('/:id/attachments/:attachmentId', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const { id: issueId, attachmentId } = req.params;

    const issue = await prisma.issue.findFirst({
      where: { id: issueId, companyId: req.tenantId! },
      include: {
        project: { select: { id: true, ownerId: true } },
      },
    });

    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    const isOwner = issue.project?.ownerId === user.id;
    const isRaiser = issue.raisedBy === user.id;
    const canDelete = ctx.isExecutive || isOwner || isRaiser || canManageIssue(ctx, issue);

    if (!canDelete) {
      return res.status(403).json({ error: 'Forbidden: You do not have permission to delete this attachment.' });
    }

    const attachment = await prisma.issueAttachment.findFirst({
      where: { id: attachmentId, issueId, issue: { companyId: req.tenantId! } },
    });

    if (!attachment) {
      return res.status(404).json({ error: 'Attachment not found' });
    }

    // Delete from Cloudinary / S3
    if (attachment.s3Key) {
      await deleteFromS3(attachment.s3Key);
    }

    // Delete from DB
    await prisma.issueAttachment.delete({
      where: { id: attachmentId },
    });

    await logIssueActivity({
      companyId: req.tenantId!,
      issueId,
      actorId: user.id,
      action: 'ATTACHMENT_REMOVED',
      fromValue: attachment.fileName,
      summary: `Removed proof image "${attachment.fileName}"`,
    });

    res.json({
      success: true,
      message: `Attachment "${attachment.fileName}" deleted permanently from cloud storage.`,
    });
  } catch (error: any) {
    console.error('Failed to delete attachment:', error);
    res.status(500).json({ error: safeIssueErrorMessage(error, 'Failed to delete attachment') });
  }
});

// POST /api/issues/:id/attachments - Upload additional proof images to an existing issue (max 5 total)
router.post(
  '/:id/attachments',
  requireAuth,
  fileUploadLimiter,
  upload.array('evidence', MAX_EVIDENCE_ATTACHMENTS),
  async (req: AuthRequest, res: Response) => {
    const uploadedS3Keys: string[] = [];
    try {
      const user = req.user!;
      const companyId = req.tenantId!;
      const issue = await prisma.issue.findFirst({
        where: { id: req.params.id, companyId },
        include: {
          project: { select: { id: true, ownerId: true } },
          attachments: {
            select: { id: true, fileType: true, mimeType: true },
          },
        },
      });

      if (!issue) {
        return res.status(404).json({ error: 'Issue not found' });
      }

      const ctx = await getUserHierarchyContext(user.id);
      if (!canManageIssue(ctx, issue)) {
        return res.status(403).json({
          error: 'Forbidden: You do not have permission to upload attachments to this issue.',
        });
      }

      const files = (req.files as Express.Multer.File[]) || [];
      const cloudinaryCfg = getCloudinarySigningConfig();
      const videoParse = parseIncomingVideos(
        req.body?.videos,
        companyId,
        cloudinaryCfg?.cloudName || ''
      );
      if (videoParse.error) {
        return res.status(400).json({ error: videoParse.error });
      }
      const incomingVideos = videoParse.videos;

      if (files.length === 0 && incomingVideos.length === 0) {
        return res.status(400).json({ error: 'No files or videos provided.' });
      }

      const existingVideoCount = issue.attachments.filter(
        (a) => a.fileType === 'VIDEO' || a.mimeType.startsWith('video/')
      ).length;
      const existingFileCount = issue.attachments.length - existingVideoCount;

      if (existingFileCount + files.length > MAX_EVIDENCE_ATTACHMENTS) {
        return res.status(400).json({
          error: `Maximum ${MAX_EVIDENCE_ATTACHMENTS} proof images/files are allowed per issue.`,
        });
      }
      if (existingVideoCount + incomingVideos.length > MAX_PROOF_VIDEOS) {
        return res.status(400).json({
          error: `Maximum ${MAX_PROOF_VIDEOS} proof videos are allowed per issue.`,
        });
      }

      const validatedFilesData: Array<{
        file: Express.Multer.File;
        validation: ReturnType<typeof validateEvidenceFile>;
      }> = [];

      for (const file of files) {
        if (!file.mimetype || !file.mimetype.startsWith('image/')) {
          return res.status(400).json({ error: 'Only image files are allowed for proof uploads.' });
        }
        const fileValidation = validateEvidenceFile(file);
        if (!fileValidation.valid || fileValidation.fileType !== 'IMAGE') {
          return res.status(400).json({
            error:
              fileValidation.error ||
              'Only image files (PNG, JPG, JPEG, WEBP) are allowed for proof uploads.',
          });
        }
        validatedFilesData.push({ file, validation: fileValidation });
      }

      const createdAttachments = [];
      for (const item of validatedFilesData) {
        const uploadResult = await storeEvidenceAttachment({
          tenantId: companyId,
          projectId: issue.projectId,
          file: item.file,
          validation: item.validation,
        });
        uploadedS3Keys.push(uploadResult.s3Key);

        const created = await prisma.issueAttachment.create({
          data: {
            issueId: issue.id,
            fileName: item.file.originalname,
            fileSize: item.file.size,
            mimeType: item.validation.mimeType,
            fileType: item.validation.fileType,
            s3Key: uploadResult.s3Key,
            s3Bucket: uploadResult.s3Bucket,
          },
          select: {
            id: true,
            issueId: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true,
          },
        });
        createdAttachments.push(created);
      }

      for (const v of incomingVideos) {
        const created = await prisma.issueAttachment.create({
          data: {
            issueId: issue.id,
            fileName: v.fileName,
            fileSize: v.fileSize,
            mimeType: v.mimeType,
            fileType: 'VIDEO',
            s3Key: v.secureUrl,
            s3Bucket: 'cloudinary',
          },
          select: {
            id: true,
            issueId: true,
            fileName: true,
            fileSize: true,
            mimeType: true,
            fileType: true,
            createdAt: true,
          },
        });
        createdAttachments.push(created);
      }

      await logIssueActivity({
        companyId,
        issueId: issue.id,
        actorId: user.id,
        action: 'ATTACHMENT_ADDED',
        toValue: `${createdAttachments.length} attachment${createdAttachments.length === 1 ? '' : 's'}`,
        summary: `Uploaded ${createdAttachments.length} proof attachment${createdAttachments.length === 1 ? '' : 's'}`,
      });

      return res.status(201).json({ attachments: createdAttachments });
    } catch (error: any) {
      if (uploadedS3Keys.length > 0) {
        await cleanupEvidenceFiles(uploadedS3Keys).catch(() => {});
      }
      console.error('Failed to upload issue attachments:', error);
      return res
        .status(500)
        .json({ error: safeIssueErrorMessage(error, 'Failed to upload proof images') });
    }
  }
);

// POST /api/issues/:id/comments - Add a markdown comment to an issue's activity & discussion stream
router.post('/:id/comments', requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const user = req.user!;
    const companyId = req.tenantId!;
    const rawBody = typeof req.body?.comment === 'string' ? req.body.comment.trim() : '';

    if (!rawBody || rawBody.length > 2000) {
      return res.status(400).json({ error: 'Comment must be between 1 and 2000 characters.' });
    }

    const issue = await prisma.issue.findFirst({
      where: { id: req.params.id, companyId },
      include: { project: { select: { id: true, ownerId: true } } },
    });
    if (!issue) {
      return res.status(404).json({ error: 'Issue not found' });
    }

    const ctx = await getUserHierarchyContext(user.id);
    if (!ctx.isExecutive && !ctx.bypassPermissions) {
      const isOwner = issue.project.ownerId === user.id;
      const isMember = await prisma.projectMembership.findUnique({
        where: { projectId_userId: { projectId: issue.projectId, userId: user.id } },
      });
      const isRaiser = issue.raisedBy === user.id;
      const isAssignee = issue.assigneeId === user.id;
      if (!isOwner && !isMember && !isRaiser && !isAssignee) {
        return res.status(403).json({ error: 'Forbidden: You do not have access to comment on this issue.' });
      }
    }

    const created = await prisma.issueActivityLog.create({
      data: {
        companyId,
        issueId: issue.id,
        actorId: user.id,
        action: 'COMMENT',
        summary: rawBody,
      },
      include: {
        actor: { select: { id: true, name: true, email: true, avatarUrl: true } },
      },
    });

    return res.status(201).json(created);
  } catch (error: any) {
    console.error('Failed to post issue comment:', error);
    return res.status(500).json({ error: safeIssueErrorMessage(error, 'Failed to post comment') });
  }
});

export default router;
