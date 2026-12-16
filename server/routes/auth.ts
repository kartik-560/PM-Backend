import { Router, Response } from "express";
import { prisma } from "../../lib/prisma.js";
import { removeUserPushSubscriptions } from "../services/pushService.js";
import {
  AuthRequest,
  requireAuth,
  invalidateAuthUserCache,
  normalizeEmail,
  normalizePhone,
  isValidEmail,
  isValidPhone,
  validatePassword,
  hashPassword,
  verifyPassword,
  parseIdentifier,
} from "../auth.js";
import {
  generateOtp,
  getOtpExpiration,
  hashOtp,
  verifyOtp,
  parseVerificationChallenge,
  createVerificationChallenge,
  consumeVerificationChallenge,
  recordFailedAttempt,
  checkResendCooldown,
  MAX_VERIFICATION_ATTEMPTS,
  MAX_RESEND_COUNT,
  RESEND_COOLDOWN_SECONDS,
} from "../services/otpService.js";
import {
  sendVerificationOtpEmail,
  sendPasswordResetOtpEmail,
} from "../services/emailService.js";
import {
  LEGACY_SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_MAX_AGE_SECONDS,
  signSessionToken,
} from "../utils/sessionToken.js";
import { authLoginLimiter, otpResetLimiter } from "../utils/rateLimiters.js";

const router = Router();

function getCookieFlags() {
  const isProd = process.env.NODE_ENV === "production" || !!process.env.VERCEL;
  return {
    httpOnly: true,
    secure: isProd,
    sameSite: (isProd ? "none" : "lax") as "none" | "lax",
    path: "/",
  };
}

function setSessionCookie(res: Response, token: string) {
  const flags = getCookieFlags();
  res.cookie(SESSION_COOKIE_NAME, token, {
    ...flags,
    maxAge: SESSION_MAX_AGE_SECONDS * 1000,
  });
  // Clear legacy unsigned cookie if present
  res.clearCookie(LEGACY_SESSION_COOKIE_NAME, flags);
}

function clearSessionCookies(res: Response) {
  const flags = getCookieFlags();
  res.clearCookie(SESSION_COOKIE_NAME, flags);
  res.clearCookie(LEGACY_SESSION_COOKIE_NAME, flags);
}

const OTP_COOLDOWN_MS = RESEND_COOLDOWN_SECONDS * 1000;
const otpCooldownMap = new Map<string, number>();

function checkInMemoryOtpCooldown(key: string): { allowed: boolean; remainingSeconds: number } {
  const now = Date.now();
  const expiresAt = otpCooldownMap.get(key);
  if (expiresAt && expiresAt > now) {
    return {
      allowed: false,
      remainingSeconds: Math.max(1, Math.ceil((expiresAt - now) / 1000)),
    };
  }
  return { allowed: true, remainingSeconds: 0 };
}

function recordInMemoryOtpCooldown(key: string) {
  otpCooldownMap.set(key, Date.now() + OTP_COOLDOWN_MS);
  if (otpCooldownMap.size > 5000) {
    const now = Date.now();
    for (const [k, exp] of otpCooldownMap.entries()) {
      if (exp <= now) otpCooldownMap.delete(k);
    }
  }
}

// GET /api/auth/me — Retrieve authenticated user profile and directory
router.get("/me", async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: "Not authenticated" });
    }

    // Only return active users in the same company who have completed signup
    const [allUsers, pushSubscriptionCount] = await Promise.all([
      req.user.companyId
        ? (prisma.user as any).findMany({
            where: {
              companyId: req.user.companyId,
              isSignupCompleted: true,
              deletedAt: null,
            },
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              department: true,
              avatarUrl: true,
            },
            orderBy: { name: "asc" },
          })
        : Promise.resolve([]),
      !req.user.isSuperAdmin && req.user.companyId
        ? prisma.pushSubscription.count({
            where: {
              companyId: req.user.companyId,
              userId: req.user.id,
            },
          })
        : Promise.resolve(0),
    ]);

    res.json({
      token: signSessionToken(req.user.id),
      currentUser: {
        ...req.user,
        desktopPushEnabled: pushSubscriptionCount > 0,
      },
      isSuperAdmin: req.user.isSuperAdmin,
      companyId: req.user.companyId,
      company: req.user.company,
      directory: allUsers,
    });
  } catch (error: any) {
    console.error("Error fetching current user:", error);
    res.status(500).json({ error: "Failed to retrieve session" });
  }
});

// POST /api/auth/login — Authenticate user via Email or Mobile Phone and Password
router.post("/login", authLoginLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const { identifier, email, phone, password } = req.body || {};

    if (typeof password !== "string" || password.length === 0) {
      return res.status(401).json({ error: "Invalid credentials." });
    }

    let user: any = null;

    if (identifier && typeof identifier === "string") {
      const parsed = parseIdentifier(identifier);
      if (parsed.type === "email") {
        user = await prisma.user.findUnique({
          where: { email: parsed.value },
          include: { roleDefinition: true, company: true },
        });
      } else {
        const candidates = await prisma.user.findMany({
          where: { phone: parsed.value, deletedAt: null },
          include: { roleDefinition: true, company: true },
        });
        user =
          candidates.find((c) => typeof c.password === "string" && verifyPassword(password, c.password)) ||
          candidates[0] ||
          null;
      }
    } else if (email && typeof email === "string") {
      user = await prisma.user.findUnique({
        where: { email: normalizeEmail(email) },
        include: { roleDefinition: true, company: true },
      });
    } else if (phone && typeof phone === "string") {
      const candidates = await prisma.user.findMany({
        where: { phone: normalizePhone(phone), deletedAt: null },
        include: { roleDefinition: true, company: true },
      });
      user =
        candidates.find((c) => typeof c.password === "string" && verifyPassword(password, c.password)) ||
        candidates[0] ||
        null;
    }

    const storedHash = user ? (user as any).password : null;
    if (!user || !storedHash || typeof storedHash !== "string") {
      return res.status(401).json({ error: "Invalid credentials." });
    }

    const isValid = verifyPassword(password, storedHash);
    if (!isValid) {
      return res.status(401).json({ error: "Invalid credentials." });
    }

    if (
      ((user as any).deletedAt !== null && (user as any).deletedAt !== undefined) ||
      !(user as any).isSignupCompleted
    ) {
      return res.status(403).json({
        error: "Account is not active. Please complete signup or contact your administrator.",
      });
    }

    const isSuperAdmin = Boolean(user.roleDefinition?.isSuperAdmin);
    if (!isSuperAdmin && (!user.companyId || !user.company)) {
      return res.status(403).json({
        error: "Account is not linked to an active company.",
      });
    }
    if (!isSuperAdmin && user.company.status !== "ACTIVE") {
      return res.status(403).json({
        error: "Your company account is suspended. Contact platform support.",
      });
    }

    const companyPayload = user.company
      ? {
          id: user.company.id,
          name: user.company.name,
          slug: user.company.slug,
          status: user.company.status,
          logoUrl: user.company.logoUrl ?? null,
          employeeCornerEnabled: Boolean(user.company.employeeCornerEnabled),
        }
      : null;

    const token = signSessionToken(user.id);
    setSessionCookie(res, token);

    res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: (user as any).phone,
        role: user.roleDefinition?.name || user.role,
        department: user.department,
        avatarUrl: user.avatarUrl,
        isSuperAdmin,
        companyId: user.companyId ?? null,
        company: companyPayload,
      },
    });
  } catch (error: any) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Authentication failed" });
  }
});

// -------------------------------------------------------------
// PRE-REGISTRATION CANDIDATE RESOLUTION & VALIDATION HELPER
// -------------------------------------------------------------
function isMatchingPhone(p1?: string | null, p2?: string | null): boolean {
  if (!p1 || !p2) return false;
  const d1 = p1.replace(/\D/g, "");
  const d2 = p2.replace(/\D/g, "");
  if (!d1 || !d2) return false;
  if (d1 === d2) return true;
  if (d1.length >= 10 && d2.length >= 10 && d1.slice(-10) === d2.slice(-10))
    return true;
  return false;
}

/**
 * Resolves a user record for the HR/CEO pre-registration verification flow.
 * - Confirms that the candidate was pre-registered by HR/CEO.
 * - Matches phone number if provided or on record.
 * - Blocks already completed signups.
 */
async function resolvePreRegisteredCandidate(reqBody: any) {
  const { email, phone, identifier } = reqBody || {};

  let candidateEmail = "";
  let candidatePhone =
    phone && typeof phone === "string" ? normalizePhone(phone) : null;

  if (email && typeof email === "string" && isValidEmail(email)) {
    candidateEmail = normalizeEmail(email);
  } else if (identifier && typeof identifier === "string") {
    const parsed = parseIdentifier(identifier);
    if (parsed.type === "email") {
      candidateEmail = normalizeEmail(parsed.value);
    } else {
      candidatePhone = normalizePhone(parsed.value);
    }
  }

  if (!candidateEmail && !candidatePhone) {
    return {
      errorStatus: 400,
      errorMessage:
        "A valid email address or registered mobile number is required.",
      user: null,
    };
  }

  let user: any = null;
  if (candidateEmail) {
    user = await prisma.user.findUnique({
      where: { email: candidateEmail },
      include: { company: true, roleDefinition: true },
    });
  } else if (candidatePhone) {
    const matches = await prisma.user.findMany({
      where: { phone: candidatePhone, deletedAt: null },
      include: { company: true, roleDefinition: true },
    });
    if (matches.length > 1) {
      return {
        errorStatus: 400,
        errorMessage:
          "Multiple accounts match this phone number. Please use your work email address instead.",
        user: null,
      };
    }
    user = matches[0] || null;
  }

  const uniformUnavailableMsg =
    "Registration is not available for the provided details. Please contact your company administrator or sign in if you already have an account.";

  if (!user || (user.deletedAt !== null && user.deletedAt !== undefined)) {
    return {
      errorStatus: 403,
      errorMessage: uniformUnavailableMsg,
      user: null,
    };
  }

  if (candidatePhone) {
    const prePhone = user.phone ? normalizePhone(user.phone) : null;
    if (prePhone && !isMatchingPhone(prePhone, candidatePhone)) {
      return {
        errorStatus: 403,
        errorMessage: uniformUnavailableMsg,
        user: null,
      };
    }
  }

  if (!user.roleDefinition?.isSuperAdmin && user.company?.status !== "ACTIVE") {
    return {
      errorStatus: 403,
      errorMessage: uniformUnavailableMsg,
      user: null,
    };
  }

  if (user.isSignupCompleted) {
    return {
      errorStatus: 403,
      errorMessage: uniformUnavailableMsg,
      user: null,
    };
  }

  return { errorStatus: null, errorMessage: null, user };
}

// -------------------------------------------------------------
// SEND / RESEND VERIFICATION OTP
// -------------------------------------------------------------
/**
 * Dispatches or resends an identity verification OTP to the candidate's email address.
 * 1. Obtains the email address strictly from the trusted server-side user record (user.email).
 * 2. Confirms eligibility and pre-registration status.
 * 3. Enforces a 60-second cooldown between requests.
 * 4. Enforces maximum resend limits (MAX_RESEND_COUNT = 5).
 * 5. Invalidates the previous active code.
 * 6. Prevents resending after successful email verification.
 * 7. Atomically records the verification challenge.
 * 8. Rolls back challenge if email delivery fails.
 */
const handleSendOrResendVerificationOtp = async (
  req: AuthRequest,
  res: Response,
  options: { isResend?: boolean } = {},
) => {
  try {
    const { errorStatus, errorMessage, user } =
      await resolvePreRegisteredCandidate(req.body);
    if (!user || errorStatus) {
      return res.status(errorStatus || 403).json({ error: errorMessage });
    }

    const previousChallenge = parseVerificationChallenge(
      (user as any).verificationCode,
    );

    // Requirement 5: Prevent resending after successful verification
    if (previousChallenge?.isEmailVerified) {
      return res.status(400).json({
        error:
          "This email address has already been verified. Please proceed to complete your registration.",
        isEmailVerified: true,
      });
    }

    // Requirement 5: Apply a 60-second cooldown (in-memory + DB)
    const memCooldownKey = `verify:${user.id}`;
    const memCooldown = checkInMemoryOtpCooldown(memCooldownKey);
    if (!memCooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${memCooldown.remainingSeconds} second${memCooldown.remainingSeconds === 1 ? "" : "s"} before requesting a new verification code.`,
        remainingSeconds: memCooldown.remainingSeconds,
      });
    }

    const cooldown = checkResendCooldown(previousChallenge);
    if (!cooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${cooldown.remainingSeconds} second${cooldown.remainingSeconds === 1 ? "" : "s"} before requesting a new verification code.`,
        remainingSeconds: cooldown.remainingSeconds,
      });
    }

    // Requirement 5: Enforce resend limits on the backend
    if (
      previousChallenge &&
      previousChallenge.resendCount >= MAX_RESEND_COUNT
    ) {
      return res.status(429).json({
        error:
          "Maximum verification code requests exceeded. Please contact HR/CEO administration or try again later.",
      });
    }

    // Invalidate previous active code & generate cryptographically secure 6-digit OTP
    const code = generateOtp();
    const { serialized, expiry } = createVerificationChallenge({
      code,
      userId: user.id,
      purpose: "ACCOUNT_VERIFICATION",
      previous: previousChallenge,
    });

    // Atomic transaction to record new verification challenge
    await prisma.$transaction(async (tx) => {
      await (tx.user as any).update({
        where: { id: user.id },
        data: {
          verificationCode: serialized,
          verificationExpiry: expiry,
        },
      });
    });

    // Requirement 2: Deliver email strictly to the trusted server-side user record (user.email)
    try {
      await sendVerificationOtpEmail({
        to: user.email, // Trusted server-side record
        name: user.name,
        otp: code,
      });
    } catch (deliveryError: any) {
      console.error("Email delivery error in send-code:", deliveryError);
      // Revert challenge state atomically upon delivery failure so candidate is not penalized
      await prisma.$transaction(async (tx) => {
        await (tx.user as any).update({
          where: { id: user.id },
          data: {
            verificationCode: (user as any).verificationCode || null,
            verificationExpiry: (user as any).verificationExpiry || null,
          },
        });
      });
      return res.status(502).json({
        error:
          "Failed to deliver verification email. Please check your email configuration or contact your administrator.",
      });
    }

    recordInMemoryOtpCooldown(`verify:${user.id}`);

    return res.status(200).json({
      success: true,
      message: options.isResend
        ? "A new 6-digit verification code has been dispatched to your registered email address."
        : "A 6-digit verification code has been dispatched to your registered email address.",
      cooldownSeconds: RESEND_COOLDOWN_SECONDS,
    });
  } catch (error: any) {
    console.error("Error generating verification code:", error);
    return res
      .status(500)
      .json({ error: "Failed to process verification code request" });
  }
};

// -------------------------------------------------------------
// VERIFY OTP HANDLER
// -------------------------------------------------------------
/**
 * Verifies submitted OTP for candidate email verification.
 * 1. Validates code format (6 digits).
 * 2. Uses atomic database transaction to prevent concurrent race condition bypasses.
 * 3. Checks cryptographic hash and 5-minute expiration.
 * 4. Enforces maximum failed attempts (MAX_VERIFICATION_ATTEMPTS = 5) and locks out code upon excess failures.
 * 5. Prevents OTP reuse by marking codeHash: null once verified.
 * 6. Updates isEmailVerified: true while strictly preserving isSignupCompleted: false.
 * 7. Returns safe response without exposing secrets or OTP hashes.
 */
const handleVerifyOtp = async (req: AuthRequest, res: Response) => {
  try {
    const { code } = req.body || {};

    if (!code || typeof code !== "string") {
      return res
        .status(400)
        .json({ error: "A 6-digit verification code is required." });
    }

    const cleanCode = code.trim();
    if (!/^\d{6}$/.test(cleanCode)) {
      return res
        .status(400)
        .json({ error: "Verification code must be exactly 6 digits." });
    }

    const { errorStatus, errorMessage, user } =
      await resolvePreRegisteredCandidate(req.body);
    if (!user || errorStatus) {
      return res.status(errorStatus || 403).json({ error: errorMessage });
    }

    // Atomic transaction for concurrency safety
    const outcome = await prisma.$transaction(async (tx) => {
      const freshUser = await (tx.user as any).findUnique({
        where: { id: user.id },
        select: {
          id: true,
          email: true,
          verificationCode: true,
          verificationExpiry: true,
          isSignupCompleted: true,
        },
      });

      if (!freshUser) {
        return { status: 404, data: { error: "User record not found." } };
      }

      if (freshUser.isSignupCompleted) {
        return {
          status: 400,
          data: {
            error:
              "An account with this email address has already completed registration. Please sign in instead.",
          },
        };
      }

      const challenge = parseVerificationChallenge(freshUser.verificationCode);

      // Idempotency: if already verified, acknowledge success
      if (challenge?.isEmailVerified) {
        return {
          status: 200,
          data: {
            success: true,
            message: "Email address has already been verified.",
            isEmailVerified: true,
          },
        };
      }

      // Check if challenge exists and has an active code hash
      if (!challenge || !challenge.codeHash) {
        return {
          status: 400,
          data: {
            error:
              "No active verification code found. Please request a new verification code.",
          },
        };
      }

      // Check expiration
      if (
        freshUser.verificationExpiry &&
        new Date() > new Date(freshUser.verificationExpiry)
      ) {
        return {
          status: 400,
          data: {
            error: "Verification code has expired. Please request a new code.",
          },
        };
      }

      // Check if attempts already reached maximum
      if (challenge.attempts >= challenge.maxAttempts) {
        return {
          status: 429,
          data: {
            error:
              "Maximum verification attempts exceeded. Please request a new verification code.",
            isLocked: true,
          },
        };
      }

      // Timing-safe cryptographic OTP verification
      const isValid = verifyOtp(
        cleanCode,
        challenge.codeHash,
        freshUser.id,
        "ACCOUNT_VERIFICATION",
      );

      if (!isValid) {
        const { serialized, isLocked, remainingAttempts } =
          recordFailedAttempt(challenge);

        await (tx.user as any).update({
          where: { id: freshUser.id },
          data: {
            verificationCode: serialized,
            verificationExpiry: isLocked
              ? new Date(0)
              : freshUser.verificationExpiry,
          },
        });

        return {
          status: 400,
          data: {
            error: isLocked
              ? "Maximum verification attempts exceeded. Please request a new verification code."
              : `Invalid verification code. ${remainingAttempts} attempt${remainingAttempts === 1 ? "" : "s"} remaining.`,
            remainingAttempts,
            isLocked,
          },
        };
      }

      // OTP Verification Succeeded!
      // Consume challenge: clears codeHash (preventing reuse), sets isEmailVerified: true
      // Notice: isSignupCompleted is deliberately NOT touched (Requirement 7)
      const { serialized: consumedSerialized } =
        consumeVerificationChallenge(challenge);

      await (tx.user as any).update({
        where: { id: freshUser.id },
        data: {
          verificationCode: consumedSerialized,
          verificationExpiry: null,
        },
      });

      return {
        status: 200,
        data: {
          success: true,
          message: "Email address verified successfully.",
          isEmailVerified: true,
        },
      };
    });

    return res.status(outcome.status).json(outcome.data);
  } catch (error: any) {
    console.error("Error verifying OTP code:", error);
    return res.status(500).json({ error: "Failed to verify code" });
  }
};

// -------------------------------------------------------------
// COMPLETE SIGNUP HANDLER
// -------------------------------------------------------------
/**
 * Completes user signup by setting their password.
 * Accepts either:
 *  - An account whose email was already verified via handleVerifyOtp (isEmailVerified === true)
 *  - Or valid inline code verification during this request.
 * Sets isSignupCompleted to true ONLY here, maintaining strict separation of flags.
 */
const handleRegister = async (req: AuthRequest, res: Response) => {
  try {
    const { name, email, phone, password, confirmPassword, code } = req.body;

    if (!email || typeof email !== "string" || !isValidEmail(email)) {
      return res
        .status(400)
        .json({ error: "A valid email address is required." });
    }

    if (!phone || typeof phone !== "string" || !isValidPhone(phone)) {
      return res
        .status(400)
        .json({ error: "A valid phone number is required (7–15 digits)." });
    }

    if (confirmPassword !== undefined && confirmPassword !== password) {
      return res
        .status(400)
        .json({
          error:
            "Passwords do not match. Please ensure both fields are identical.",
        });
    }

    const passwordValidation = validatePassword(password);
    if (!passwordValidation.isValid) {
      return res.status(400).json({
        error:
          passwordValidation.errors[0] ||
          "Password does not meet the security requirements.",
        errors: passwordValidation.errors,
      });
    }

    const cleanEmail = normalizeEmail(email);
    const cleanPhone = phone.replace(/\D/g, "");

    const preRegisteredUser = await prisma.user.findUnique({
      where: { email: cleanEmail },
      include: { company: true, roleDefinition: true },
    });

    const uniformRegisterMsg =
      "Registration is not available for the provided details. Please contact your company administrator or sign in if you already have an account.";

    if (
      !preRegisteredUser ||
      (preRegisteredUser.deletedAt !== null &&
        preRegisteredUser.deletedAt !== undefined)
    ) {
      return res.status(403).json({ error: uniformRegisterMsg });
    }

    const prePhone = preRegisteredUser.phone
      ? normalizePhone(preRegisteredUser.phone)
      : null;
    if (!prePhone || !isMatchingPhone(prePhone, cleanPhone)) {
      return res.status(403).json({ error: uniformRegisterMsg });
    }

    if (
      !preRegisteredUser.roleDefinition?.isSuperAdmin &&
      preRegisteredUser.company?.status !== "ACTIVE"
    ) {
      return res.status(403).json({
        error: "Your company account is suspended. Contact platform support.",
      });
    }

    if (preRegisteredUser.isSignupCompleted) {
      return res.status(403).json({ error: uniformRegisterMsg });
    }

    const challenge = parseVerificationChallenge(
      (preRegisteredUser as any).verificationCode,
    );
    const isAlreadyVerified = challenge?.isEmailVerified === true;

    // If not already verified, verify the submitted code now
    if (!isAlreadyVerified) {
      if (!code || typeof code !== "string") {
        return res.status(400).json({
          error:
            "Email verification is required. Please enter your 6-digit verification code.",
        });
      }

      const cleanCode = code.trim();
      if (!/^\d{6}$/.test(cleanCode)) {
        return res
          .status(400)
          .json({ error: "Verification code must be exactly 6 digits." });
      }

      if (!challenge || !challenge.codeHash) {
        return res.status(400).json({
          error:
            "No active verification code found. Please request a new verification code.",
        });
      }

      const expiry = (preRegisteredUser as any).verificationExpiry;
      if (expiry && new Date() > new Date(expiry)) {
        return res
          .status(400)
          .json({
            error: "Verification code has expired. Please request a new code.",
          });
      }

      if (challenge.attempts >= challenge.maxAttempts) {
        return res.status(429).json({
          error:
            "Maximum verification attempts exceeded. Please request a new verification code.",
        });
      }

      const isValidCode = verifyOtp(
        cleanCode,
        challenge.codeHash,
        preRegisteredUser.id,
        "ACCOUNT_VERIFICATION",
      );

      if (!isValidCode) {
        const { serialized, isLocked, remainingAttempts } =
          recordFailedAttempt(challenge);
        await (prisma.user as any).update({
          where: { id: preRegisteredUser.id },
          data: {
            verificationCode: serialized,
            verificationExpiry: isLocked
              ? new Date(0)
              : (preRegisteredUser as any).verificationExpiry,
          },
        });

        return res.status(400).json({
          error: isLocked
            ? "Maximum verification attempts exceeded. Please request a new verification code."
            : `Invalid verification code. ${remainingAttempts} attempt${remainingAttempts === 1 ? "" : "s"} remaining.`,
          remainingAttempts,
        });
      }
    }

    const passwordHash = hashPassword(password);

    // Complete signup using database transaction
    const updatedUser = await prisma.$transaction(async (tx) => {
      return await (tx.user as any).update({
        where: { id: preRegisteredUser.id },
        data: {
          password: passwordHash,
          isSignupCompleted: true,
          verificationCode: null,
          verificationExpiry: null,
          name:
            name && typeof name === "string" && name.trim().length >= 2
              ? name.trim()
              : preRegisteredUser.name,
          avatarUrl:
            preRegisteredUser.avatarUrl ||
            `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(preRegisteredUser.name)}`,
        },
      });
    });

    const token = signSessionToken(updatedUser.id);
    setSessionCookie(res, token);

    return res.status(200).json({
      message: "Account signup completed successfully.",
      token,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        phone: (updatedUser as any).phone,
        role: updatedUser.role,
        department: updatedUser.department,
        avatarUrl: updatedUser.avatarUrl,
        isSignupCompleted: true,
      },
    });
  } catch (error: any) {
    console.error("Registration completion error:", error);
    return res.status(500).json({ error: "Failed to complete registration" });
  }
};

// -------------------------------------------------------------
// ROUTE REGISTRATIONS
// -------------------------------------------------------------
// Send OTP endpoints
router.post("/register/send-code", otpResetLimiter, (req, res) =>
  handleSendOrResendVerificationOtp(req, res, { isResend: false }),
);
router.post("/otp/send", otpResetLimiter, (req, res) =>
  handleSendOrResendVerificationOtp(req, res, { isResend: false }),
);

// Resend OTP endpoints
router.post("/register/resend-code", otpResetLimiter, (req, res) =>
  handleSendOrResendVerificationOtp(req, res, { isResend: true }),
);
router.post("/otp/resend", otpResetLimiter, (req, res) =>
  handleSendOrResendVerificationOtp(req, res, { isResend: true }),
);

// Verify OTP endpoints
router.post("/register/verify-code", handleVerifyOtp);
router.post("/otp/verify", handleVerifyOtp);

// Candidate verification status check
router.post("/otp/status", async (req: AuthRequest, res: Response) => {
  try {
    const { errorStatus, errorMessage, user } =
      await resolvePreRegisteredCandidate(req.body);
    if (!user || errorStatus) {
      return res.status(errorStatus || 403).json({ error: errorMessage });
    }

    const challenge = parseVerificationChallenge(
      (user as any).verificationCode,
    );
    const cooldown = checkResendCooldown(challenge);

    return res.json({
      isEmailVerified: Boolean(challenge?.isEmailVerified),
      verifiedAt: challenge?.verifiedAt || null,
      canResend: cooldown.allowed,
      cooldownRemainingSeconds: cooldown.remainingSeconds,
    });
  } catch (error: any) {
    return res.status(500).json({ error: "Failed to retrieve OTP status" });
  }
});

// Complete signup endpoints
router.post("/register", handleRegister);
router.post("/signup", handleRegister);

// POST /api/auth/forgot-password — Request password reset code via Email or Mobile
router.post("/forgot-password", otpResetLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const { identifier } = req.body || {};
    if (!identifier || typeof identifier !== "string") {
      return res
        .status(400)
        .json({ error: "Email address or mobile phone number is required." });
    }

    const parsed = parseIdentifier(identifier);
    const cooldownKey = `reset:${parsed.type}:${parsed.value}`;
    const cooldown = checkInMemoryOtpCooldown(cooldownKey);
    if (!cooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${cooldown.remainingSeconds} second${cooldown.remainingSeconds === 1 ? "" : "s"} before requesting a new recovery code.`,
        remainingSeconds: cooldown.remainingSeconds,
      });
    }

    let user: any = null;

    if (parsed.type === "email") {
      user = await prisma.user.findUnique({
        where: { email: parsed.value },
        include: { company: true, roleDefinition: true },
      });
    } else {
      const matches = await prisma.user.findMany({
        where: { phone: parsed.value, deletedAt: null },
        include: { company: true, roleDefinition: true },
      });
      if (matches.length > 1) {
        return res.status(400).json({
          error:
            "Multiple accounts match this phone number. Please use your email address instead.",
        });
      }
      user = matches[0] || null;
    }

    // Prevent account enumeration: return uniform success message if account not found, deleted, suspended, or incomplete
    if (
      !user ||
      !user.isSignupCompleted ||
      (user.deletedAt !== null && user.deletedAt !== undefined) ||
      (!user.roleDefinition?.isSuperAdmin && user.company?.status !== "ACTIVE")
    ) {
      recordInMemoryOtpCooldown(cooldownKey);
      return res.json({
        success: true,
        message:
          "If an account matches your details, a 6-digit recovery code has been sent.",
      });
    }

    const code = generateOtp();
    const { serialized, expiry } = createVerificationChallenge({
      code,
      userId: user.id,
      purpose: "PASSWORD_RESET",
    });

    await (prisma.user as any).update({
      where: { id: user.id },
      data: {
        resetToken: serialized,
        resetTokenExpiry: expiry,
      },
    });

    try {
      await sendPasswordResetOtpEmail({
        to: user.email,
        name: user.name,
        otp: code,
      });
    } catch (deliveryError: any) {
      console.error("Password reset email delivery error:", deliveryError);
      await (prisma.user as any).update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null,
        },
      });
      return res.status(502).json({
        error:
          "Failed to deliver password recovery email. Please check your email configuration and try again.",
      });
    }

    recordInMemoryOtpCooldown(cooldownKey);

    res.json({
      success: true,
      message:
        "If an account matches your details, a 6-digit recovery code has been sent.",
    });
  } catch (error: any) {
    console.error("Forgot password error:", error);
    res
      .status(500)
      .json({ error: "Failed to process password recovery request" });
  }
});

// POST /api/auth/reset-password — Complete password reset with verification code
router.post("/reset-password", otpResetLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const { identifier, code, newPassword, confirmPassword } = req.body || {};

    if (!identifier || typeof identifier !== "string") {
      return res
        .status(400)
        .json({ error: "Email address or mobile phone number is required." });
    }

    if (!code || typeof code !== "string") {
      return res
        .status(400)
        .json({ error: "6-digit recovery code is required." });
    }

    if (confirmPassword !== undefined && confirmPassword !== newPassword) {
      return res
        .status(400)
        .json({
          error:
            "Passwords do not match. Please ensure both fields are identical.",
        });
    }

    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({
        error:
          passwordValidation.errors[0] ||
          "Password does not meet the security requirements.",
        errors: passwordValidation.errors,
      });
    }

    const parsed = parseIdentifier(identifier);
    let user: any = null;

    if (parsed.type === "email") {
      user = await prisma.user.findUnique({
        where: { email: parsed.value },
        include: { company: true, roleDefinition: true },
      });
    } else {
      const matches = await prisma.user.findMany({
        where: { phone: parsed.value, deletedAt: null },
        include: { company: true, roleDefinition: true },
      });
      if (matches.length > 1) {
        return res.status(400).json({
          error:
            "Multiple accounts match this phone number. Please use your email address instead.",
        });
      }
      user = matches[0] || null;
    }

    if (
      !user ||
      (user.deletedAt !== null && user.deletedAt !== undefined) ||
      (!user.roleDefinition?.isSuperAdmin && user.company?.status !== "ACTIVE")
    ) {
      return res
        .status(400)
        .json({ error: "Invalid recovery code or account details." });
    }

    const storedToken = (user as any).resetToken;
    const tokenExpiry = (user as any).resetTokenExpiry;

    if (!storedToken) {
      return res
        .status(400)
        .json({ error: "Invalid recovery code or account details." });
    }

    if (tokenExpiry && new Date() > new Date(tokenExpiry)) {
      return res
        .status(400)
        .json({
          error: "Recovery code has expired. Please request a new code.",
        });
    }

    const challenge = parseVerificationChallenge(storedToken);
    const codeHashToCheck = challenge ? challenge.codeHash : storedToken;

    if (challenge && challenge.attempts >= MAX_VERIFICATION_ATTEMPTS) {
      await (prisma.user as any).update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null,
        },
      });
      return res.status(429).json({
        error: "Too many invalid attempts. Please request a new reset code.",
      });
    }

    const isValidToken = verifyOtp(
      String(code).trim(),
      codeHashToCheck,
      user.id,
      "PASSWORD_RESET",
    );

    if (!isValidToken) {
      if (challenge) {
        const { serialized, isLocked } = recordFailedAttempt(challenge);
        await (prisma.user as any).update({
          where: { id: user.id },
          data: {
            resetToken: isLocked ? null : serialized,
            resetTokenExpiry: isLocked ? null : tokenExpiry,
          },
        });
        if (isLocked) {
          return res.status(429).json({
            error: "Too many invalid attempts. Please request a new reset code.",
          });
        }
      }
      return res
        .status(400)
        .json({ error: "Invalid recovery code. Please check and try again." });
    }

    const passwordHash = hashPassword(newPassword);

    await (prisma.user as any).update({
      where: { id: user.id },
      data: {
        password: passwordHash,
        resetToken: null,
        resetTokenExpiry: null,
      },
    });

    res.json({
      success: true,
      message:
        "Your password has been reset successfully. You can now sign in with your new password.",
    });
  } catch (error: any) {
    console.error("Reset password error:", error);
    res.status(500).json({ error: "Failed to reset password" });
  }
});

// POST /api/auth/change-password/send-otp — Send 6-digit email OTP to authenticated user before password change
router.post("/change-password/send-otp", requireAuth, otpResetLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || (user as any).deletedAt !== null) {
      return res.status(404).json({ error: "Account not found." });
    }

    const cooldownKey = `pw-change:${user.id}`;
    const cooldown = checkInMemoryOtpCooldown(cooldownKey);
    if (!cooldown.allowed) {
      return res.status(429).json({
        error: `Please wait ${cooldown.remainingSeconds} seconds before requesting another verification code.`,
        remainingSeconds: cooldown.remainingSeconds,
      });
    }

    const code = generateOtp();
    const { serialized, expiry } = createVerificationChallenge({
      code,
      userId: user.id,
      purpose: "PASSWORD_RESET",
    });

    await (prisma.user as any).update({
      where: { id: user.id },
      data: {
        resetToken: serialized,
        resetTokenExpiry: expiry,
      },
    });

    try {
      await sendPasswordResetOtpEmail({
        to: user.email,
        name: user.name,
        otp: code,
      });
    } catch (deliveryError: any) {
      console.error("Change password OTP email delivery error:", deliveryError);
      await (prisma.user as any).update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null,
        },
      });
      return res.status(502).json({
        error: "Failed to deliver verification email. Please check your email configuration and try again.",
      });
    }

    recordInMemoryOtpCooldown(cooldownKey);

    return res.json({
      success: true,
      message: "A 6-digit verification code has been sent to your email.",
    });
  } catch (error: any) {
    console.error("Change password send-otp error:", error);
    return res.status(500).json({ error: "Failed to send verification code." });
  }
});

// POST /api/auth/change-password — Verify 6-digit email OTP and update authenticated user's password
router.post("/change-password", requireAuth, otpResetLimiter, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ error: "Unauthorized: Authentication required." });
    }

    const { code, newPassword, confirmPassword } = req.body || {};

    if (!code || typeof code !== "string" || !/^\d{6}$/.test(code.trim())) {
      return res.status(400).json({ error: "Please enter a valid 6-digit verification code." });
    }

    if (!newPassword || typeof newPassword !== "string") {
      return res.status(400).json({ error: "New password is required." });
    }

    if (confirmPassword !== undefined && confirmPassword !== newPassword) {
      return res.status(400).json({
        error: "Passwords do not match. Please ensure both fields are identical.",
      });
    }

    const passwordValidation = validatePassword(newPassword);
    if (!passwordValidation.isValid) {
      return res.status(400).json({
        error: passwordValidation.errors[0] || "Password does not meet the security requirements.",
        errors: passwordValidation.errors,
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || (user as any).deletedAt !== null) {
      return res.status(404).json({ error: "Account not found." });
    }

    const storedToken = (user as any).resetToken;
    const tokenExpiry = (user as any).resetTokenExpiry;

    if (!storedToken) {
      return res.status(400).json({ error: "No active verification code found. Please request a new code." });
    }

    if (tokenExpiry && new Date() > new Date(tokenExpiry)) {
      return res.status(400).json({ error: "Verification code has expired. Please request a new code." });
    }

    const challenge = parseVerificationChallenge(storedToken);
    const codeHashToCheck = challenge ? challenge.codeHash : storedToken;

    if (challenge && challenge.attempts >= MAX_VERIFICATION_ATTEMPTS) {
      await (prisma.user as any).update({
        where: { id: user.id },
        data: {
          resetToken: null,
          resetTokenExpiry: null,
        },
      });
      return res.status(429).json({
        error: "Too many invalid attempts. Please request a new verification code.",
      });
    }

    const isValidToken = verifyOtp(
      code.trim(),
      codeHashToCheck,
      user.id,
      "PASSWORD_RESET"
    );

    if (!isValidToken) {
      if (challenge) {
        const { serialized, isLocked } = recordFailedAttempt(challenge);
        await (prisma.user as any).update({
          where: { id: user.id },
          data: {
            resetToken: isLocked ? null : serialized,
            resetTokenExpiry: isLocked ? null : tokenExpiry,
          },
        });
        if (isLocked) {
          return res.status(429).json({
            error: "Too many invalid attempts. Please request a new verification code.",
          });
        }
      }
      return res.status(400).json({ error: "Invalid verification code. Please check and try again." });
    }

    const passwordHash = hashPassword(newPassword);

    await (prisma.user as any).update({
      where: { id: user.id },
      data: {
        password: passwordHash,
        resetToken: null,
        resetTokenExpiry: null,
      },
    });

    return res.json({
      success: true,
      message: "Your password has been updated successfully.",
    });
  } catch (error: any) {
    console.error("Change password error:", error);
    return res.status(500).json({ error: "Failed to update password." });
  }
});

// POST /api/auth/logout — Destroy session and clear cookie
router.post("/logout", async (req: AuthRequest, res: Response) => {
  const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint.trim() : "";
  if (req.user?.id && req.user?.companyId && endpoint) {
    await removeUserPushSubscriptions({
      companyId: req.user.companyId,
      userId: req.user.id,
      endpoint,
    });
  }
  clearSessionCookies(res);
  res.json({ success: true, message: "Logged out successfully" });
});

/**
 * GET /api/auth/profile
 * Alias endpoint for authenticated profile retrieval.
 */
router.get("/profile", requireAuth, async (req: AuthRequest, res: Response) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res
        .status(401)
        .json({ error: "Unauthorized: Authentication required." });
    }

    const user = await (prisma.user as any).findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        department: true,
        avatarUrl: true,
        isSignupCompleted: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({ error: "User profile not found." });
    }

    res.json({ user });
  } catch (error: any) {
    console.error("Failed to retrieve user profile:", error);
    res.status(500).json({ error: "Failed to retrieve profile." });
  }
});

/**
 * PATCH /api/auth/profile
 * Alias endpoint for authenticated profile updates.
 */
router.patch(
  "/profile",
  requireAuth,
  async (req: AuthRequest, res: Response) => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res
          .status(401)
          .json({ error: "Unauthorized: Authentication required." });
      }

      const currentUser = await (prisma.user as any).findUnique({
        where: { id: userId },
      });

      if (!currentUser) {
        return res.status(404).json({ error: "User account not found." });
      }

      const {
        name,
        department,
        role,
        email,
        phone,
        password,
        resetToken,
        isSignupCompleted,
      } = req.body || {};

      if (role !== undefined && role !== currentUser.role) {
        return res.status(403).json({
          error:
            "Forbidden: User role cannot be modified. Roles are managed strictly by executive leadership.",
        });
      }

      if (
        password !== undefined ||
        resetToken !== undefined ||
        isSignupCompleted !== undefined
      ) {
        return res.status(400).json({
          error:
            "Modifying security credentials or signup status via profile updates is forbidden.",
        });
      }

      let newEmail: string | undefined;
      if (email !== undefined) {
        if (typeof email !== "string") {
          return res
            .status(400)
            .json({ error: "Email must be a valid text string." });
        }
        const cleanEmail = normalizeEmail(email);
        if (!isValidEmail(cleanEmail)) {
          return res
            .status(400)
            .json({ error: "Please enter a valid email address." });
        }
        if (cleanEmail !== currentUser.email) {
          const existingEmail = await prisma.user.findFirst({
            where: {
              email: cleanEmail,
              NOT: { id: userId },
            },
          });
          if (existingEmail) {
            return res
              .status(400)
              .json({
                error: "An account with this email address already exists.",
              });
          }
          newEmail = cleanEmail;
        }
      }

      let newPhone: string | undefined;
      if (phone !== undefined) {
        if (typeof phone !== "string") {
          return res
            .status(400)
            .json({ error: "Mobile phone must be a valid text string." });
        }
        const rawPhone = phone.trim();
        if (rawPhone) {
          const cleanPhone = normalizePhone(rawPhone);
          if (!isValidPhone(cleanPhone)) {
            return res
              .status(400)
              .json({
                error:
                  "Please enter a valid mobile phone number (7–15 digits).",
              });
          }
          const currentPhone = currentUser.phone
            ? normalizePhone(currentUser.phone)
            : "";
          if (cleanPhone !== currentPhone) {
            const existingPhone = await (prisma.user as any).findFirst({
              where: {
                phone: cleanPhone,
                NOT: { id: userId },
              },
            });
            if (existingPhone) {
              return res
                .status(400)
                .json({
                  error: "An account with this phone number already exists.",
                });
            }
            newPhone = cleanPhone;
          }
        } else if (currentUser.phone) {
          newPhone = null as any;
        }
      }

      let newName: string | undefined;
      if (name !== undefined) {
        if (typeof name !== "string") {
          return res
            .status(400)
            .json({ error: "Full name must be a valid text string." });
        }
        const trimmedName = name.trim();
        if (trimmedName.length < 2 || trimmedName.length > 100) {
          return res
            .status(400)
            .json({
              error:
                "Full name must be between 2 and 100 characters in length.",
            });
        }
        if (/[<>{}]/.test(trimmedName)) {
          return res
            .status(400)
            .json({ error: "Full name contains invalid characters." });
        }
        if (trimmedName !== currentUser.name) {
          newName = trimmedName;
        }
      }

      let newDept: string | undefined;
      if (department !== undefined) {
        if (typeof department !== "string") {
          return res
            .status(400)
            .json({ error: "Department must be a valid text string." });
        }
        const trimmedDept = department.trim();
        if (currentUser.isExecutive) {
          if (trimmedDept.length < 2 || trimmedDept.length > 100) {
            return res
              .status(400)
              .json({
                error:
                  "Department must be between 2 and 100 characters in length.",
              });
          }
          if (/[<>{}]/.test(trimmedDept)) {
            return res
              .status(400)
              .json({ error: "Department contains invalid characters." });
          }
          if (trimmedDept !== (currentUser.department || "")) {
            newDept = trimmedDept;
          }
        } else {
          if (trimmedDept !== (currentUser.department || "")) {
            return res.status(403).json({
              error:
                "Forbidden: Department assignments are managed by executive management.",
            });
          }
        }
      }

      if (
        newName === undefined &&
        newEmail === undefined &&
        newPhone === undefined &&
        newDept === undefined
      ) {
        return res.json({
          message: "No changes were detected in your profile.",
          user: {
            id: currentUser.id,
            name: currentUser.name,
            email: currentUser.email,
            phone: currentUser.phone,
            role: currentUser.role,
            department: currentUser.department,
            avatarUrl: currentUser.avatarUrl,
            isSignupCompleted: currentUser.isSignupCompleted,
            createdAt: currentUser.createdAt,
            updatedAt: currentUser.updatedAt,
          },
        });
      }

      const updateData: any = {};
      if (newName) {
        updateData.name = newName;
        updateData.avatarUrl = `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(newName)}`;
      }
      if (newEmail) {
        updateData.email = newEmail;
      }
      if (newPhone !== undefined) {
        updateData.phone = newPhone;
      }
      if (newDept !== undefined) {
        updateData.department = newDept;
      }

      const updatedUser = await (prisma.user as any).update({
        where: { id: userId },
        data: updateData,
        select: {
          id: true,
          name: true,
          email: true,
          phone: true,
          role: true,
          department: true,
          avatarUrl: true,
          isSignupCompleted: true,
          createdAt: true,
          updatedAt: true,
        },
      });

      invalidateAuthUserCache(userId);

      res.json({
        message: "Profile updated successfully.",
        user: updatedUser,
      });
    } catch (error: any) {
      console.error("Failed to update user profile:", error);
      res.status(500).json({ error: "Failed to update profile." });
    }
  },
);

export default router;
