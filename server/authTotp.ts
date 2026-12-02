import express from 'express';
import type { Request, Response } from 'express';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import QRCode from 'qrcode';
import { generateSecret, generateURI, verify as verifyTotpToken } from 'otplib';
import {
  initializeApp,
  getApps,
  getApp,
  cert,
  applicationDefault,
  type App,
} from 'firebase-admin/app';
import { getAuth, type UserRecord, type DecodedIdToken } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function cleanEnvSecret(value?: string): string {
  if (!value) return '';
  return value.trim().replace(/^["']|["']$/g, '');
}

// ---------------------------------------------------------------------------
// Config & Placeholder Detection
// ---------------------------------------------------------------------------
function readFirebaseAppletConfig(): { projectId?: string; firestoreDatabaseId?: string } {
  try {
    const configPath = path.resolve(__dirname, '../firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    }
  } catch {
    // ignore
  }
  return {};
}

function isPlaceholderValue(val: string): boolean {
  if (!val) return true;
  const lower = val.toLowerCase();
  return (
    lower.includes('your-') ||
    lower.includes('my_') ||
    lower.includes('your_') ||
    lower.includes('change-this') ||
    lower.includes('placeholder') ||
    lower.includes('firebase-adminsdk-xx') ||
    lower.includes('...')
  );
}

function isValidPemPrivateKey(pk: string): boolean {
  if (!pk || isPlaceholderValue(pk)) return false;
  return (
    pk.includes('-----BEGIN PRIVATE KEY-----') &&
    pk.includes('-----END PRIVATE KEY-----') &&
    pk.length > 500
  );
}

// ---------------------------------------------------------------------------
// Interfaces & Dependency Injection Port (Zero Bypass in Default Prod Port)
// ---------------------------------------------------------------------------
export interface TotpCredentialRecord {
  uid: string;
  email: string;
  encryptedSecret: string;
  lastAcceptedTimeStep: number | null;
  recoveryCodeHashes: string[];
  failedAttempts: number;
  lockedUntil: number | null;
  enabled: boolean;
  migratedFromLegacy: boolean;
  enrolledAt: string;
  updatedAt: string;
}

export interface PendingEnrollmentRecord {
  enrollmentId: string;
  uid: string;
  email: string;
  encryptedSecret: string;
  attempts: number;
  expiresAt: number;
  isReenroll: boolean;
  isLegacyMigration: boolean;
  fullName?: string;
  age?: number;
  isMinor?: boolean;
  guardianEmail?: string;
  guardianConsentGiven?: boolean;
}

export interface AuthUserSummary {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName?: string;
  providerIds: string[];
}

export interface AdminCapabilityStatus {
  firebaseAdminInitialized: boolean;
  customTokenReady: boolean;
  totpEncryptionReady: boolean;
  legacyMigrationEmailReady: boolean;
  credentialSource: 'service_account' | 'application_default' | 'unconfigured';
  blockerMessage: string | null;
}

export interface AuthBackendPort {
  getCapabilityStatus(): Promise<AdminCapabilityStatus>;
  verifyIdToken(idToken: string): Promise<DecodedIdToken>;
  getUserByUid(uid: string): Promise<AuthUserSummary | null>;
  getUserByEmail(email: string): Promise<AuthUserSummary | null>;
  createCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string>;
  setEmailVerified(uid: string): Promise<void>;
  getCredential(uid: string): Promise<TotpCredentialRecord | null>;
  saveCredential(record: TotpCredentialRecord): Promise<void>;
  runLoginUpdateTransaction(
    uid: string,
    updater: (current: TotpCredentialRecord | null) => Promise<{
      allow: boolean;
      nextRecord?: TotpCredentialRecord;
      errorStatus?: number;
      errorMessage?: string;
    }>
  ): Promise<{ allow: boolean; errorStatus?: number; errorMessage?: string }>;
  getPendingEnrollment(uid: string): Promise<PendingEnrollmentRecord | null>;
  savePendingEnrollment(record: PendingEnrollmentRecord): Promise<void>;
  deletePendingEnrollment(uid: string): Promise<void>;
  sendMigrationOtpEmail?(toEmail: string, code: string): Promise<{ success: boolean; error?: string }>;
}

// ---------------------------------------------------------------------------
// Separate Encryption Key Management (Strictly Separate from SESSION_SECRET)
// ---------------------------------------------------------------------------
export interface EncryptionKeyResult {
  ready: boolean;
  keyBytes: Buffer | null;
  error: string | null;
}

export function resolveTotpEncryptionKey(
  rawTotpKey = cleanEnvSecret(process.env.TOTP_ENCRYPTION_KEY),
  rawSessionSecret = cleanEnvSecret(process.env.SESSION_SECRET)
): EncryptionKeyResult {
  if (!rawTotpKey || isPlaceholderValue(rawTotpKey)) {
    return {
      ready: false,
      keyBytes: null,
      error:
        'TOTP_ENCRYPTION_KEY is missing or still a placeholder in .env. Generate a 32-byte hex key (separate from SESSION_SECRET) to protect enrolled Authenticator secrets.',
    };
  }

  if (rawSessionSecret && rawTotpKey === rawSessionSecret) {
    return {
      ready: false,
      keyBytes: null,
      error:
        'Security requirement violated: TOTP_ENCRYPTION_KEY must be distinct from SESSION_SECRET.',
    };
  }

  if (/^[0-9a-fA-F]{64}$/.test(rawTotpKey)) {
    return {
      ready: true,
      keyBytes: Buffer.from(rawTotpKey, 'hex'),
      error: null,
    };
  }

  if (rawTotpKey.length < 32) {
    return {
      ready: false,
      keyBytes: null,
      error: 'TOTP_ENCRYPTION_KEY must be at least 32 characters (64 hex chars recommended).',
    };
  }

  const derived = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(rawTotpKey, 'utf8'),
      Buffer.from('spashta-totp-aes256gcm-v1', 'utf8'),
      Buffer.from('totp-credential-at-rest', 'utf8'),
      32
    )
  );
  return { ready: true, keyBytes: derived, error: null };
}

export function encryptTotpSecret(uid: string, plaintextSecret: string, keyBytes: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBytes, iv);
  cipher.setAAD(Buffer.from(`spashta-uid:${uid}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintextSecret, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptTotpSecret(uid: string, payload: string, keyBytes: Buffer): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Malformed encrypted TOTP payload');
  }
  const iv = Buffer.from(parts[1], 'hex');
  const tag = Buffer.from(parts[2], 'hex');
  const ciphertext = Buffer.from(parts[3], 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBytes, iv);
  decipher.setAAD(Buffer.from(`spashta-uid:${uid}`, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Cryptographic Recovery Code Helpers
// ---------------------------------------------------------------------------
const RECOVERY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i++) {
    let raw = '';
    for (let j = 0; j < 12; j++) {
      raw += RECOVERY_ALPHABET[crypto.randomInt(0, RECOVERY_ALPHABET.length)];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`);
  }
  return codes;
}

export function normalizeRecoveryCode(code: string): string {
  return code.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function hashRecoveryCode(uid: string, code: string, keyBytes: Buffer): string {
  const normalized = normalizeRecoveryCode(code);
  return crypto
    .createHmac('sha256', keyBytes)
    .update(`${uid}:recovery:${normalized}`)
    .digest('hex');
}

export function verifyAndConsumeRecoveryHash(
  uid: string,
  candidateCode: string,
  hashes: string[],
  keyBytes: Buffer
): { matched: boolean; remainingHashes: string[] } {
  const candidateHash = Buffer.from(hashRecoveryCode(uid, candidateCode, keyBytes), 'hex');
  let matchedIndex = -1;

  for (let i = 0; i < hashes.length; i++) {
    const storedBuf = Buffer.from(hashes[i], 'hex');
    if (storedBuf.length === candidateHash.length && crypto.timingSafeEqual(storedBuf, candidateHash)) {
      matchedIndex = i;
    }
  }

  if (matchedIndex === -1) {
    return { matched: false, remainingHashes: hashes };
  }

  const remainingHashes = hashes.filter((_, idx) => idx !== matchedIndex);
  return { matched: true, remainingHashes };
}

// ---------------------------------------------------------------------------
// Production Firebase Admin Backend Port (Strictly No Bypass)
// ---------------------------------------------------------------------------
let cachedAdminApp: App | null = null;
let cachedCredentialSource: 'service_account' | 'application_default' | 'unconfigured' = 'unconfigured';
let cachedInitError: string | null = null;

function mapFirebaseUser(u: UserRecord): AuthUserSummary {
  return {
    uid: u.uid,
    email: (u.email || '').toLowerCase(),
    emailVerified: !!u.emailVerified,
    displayName: u.displayName || undefined,
    providerIds: (u.providerData || []).map((p) => p.providerId),
  };
}

export function initProductionFirebaseAdmin(): {
  app: App | null;
  db: Firestore | null;
  source: 'service_account' | 'application_default' | 'unconfigured';
  error: string | null;
} {
  const appletCfg = readFirebaseAppletConfig();
  const projectId =
    cleanEnvSecret(process.env.FIREBASE_PROJECT_ID) || appletCfg.projectId || 'utility-team-hlvvl';
  const databaseId =
    cleanEnvSecret(process.env.FIREBASE_DATABASE_ID) || appletCfg.firestoreDatabaseId || '(default)';

  if (cachedAdminApp) {
    try {
      const db =
        databaseId && databaseId !== '(default)'
          ? getFirestore(cachedAdminApp, databaseId)
          : getFirestore(cachedAdminApp);
      return { app: cachedAdminApp, db, source: cachedCredentialSource, error: null };
    } catch (err) {
      return {
        app: cachedAdminApp,
        db: null,
        source: cachedCredentialSource,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const existingApps = getApps();
  if (existingApps.length > 0 && cachedCredentialSource !== 'unconfigured') {
    cachedAdminApp = getApp();
    const db =
      databaseId && databaseId !== '(default)'
        ? getFirestore(cachedAdminApp, databaseId)
        : getFirestore(cachedAdminApp);
    return { app: cachedAdminApp, db, source: cachedCredentialSource, error: null };
  }

  const clientEmail = cleanEnvSecret(process.env.FIREBASE_CLIENT_EMAIL);
  const rawPk = cleanEnvSecret(process.env.FIREBASE_PRIVATE_KEY);
  const privateKey = rawPk ? rawPk.replace(/\\n/g, '\n') : '';

  const hasValidServiceAccount =
    !!clientEmail && !isPlaceholderValue(clientEmail) && isValidPemPrivateKey(privateKey);

  if (hasValidServiceAccount) {
    try {
      cachedAdminApp =
        existingApps.length > 0
          ? getApp()
          : initializeApp({
              credential: cert({
                projectId,
                clientEmail,
                privateKey,
              }),
              projectId,
            });
      cachedCredentialSource = 'service_account';
      cachedInitError = null;
      const db =
        databaseId && databaseId !== '(default)'
          ? getFirestore(cachedAdminApp, databaseId)
          : getFirestore(cachedAdminApp);
      console.log(`[FIREBASE ADMIN] Initialized via Service Account for project ${projectId}`);
      return { app: cachedAdminApp, db, source: 'service_account', error: null };
    } catch (err) {
      cachedInitError = err instanceof Error ? err.message : String(err);
      console.warn('[FIREBASE ADMIN] Service account initialization failed:', cachedInitError);
      return { app: null, db: null, source: 'unconfigured', error: cachedInitError };
    }
  }

  // Check for Google Cloud host or explicit GOOGLE_APPLICATION_CREDENTIALS ADC
  const hasAdcHint = Boolean(
    cleanEnvSecret(process.env.GOOGLE_APPLICATION_CREDENTIALS) ||
      process.env.K_SERVICE ||
      process.env.GAE_APPLICATION ||
      process.env.CLOUD_RUN_JOB
  );

  if (hasAdcHint) {
    try {
      cachedAdminApp =
        existingApps.length > 0
          ? getApp()
          : initializeApp({
              credential: applicationDefault(),
              projectId,
            });
      cachedCredentialSource = 'application_default';
      cachedInitError = null;
      const db =
        databaseId && databaseId !== '(default)'
          ? getFirestore(cachedAdminApp, databaseId)
          : getFirestore(cachedAdminApp);
      console.log(`[FIREBASE ADMIN] Initialized via Application Default Credentials (${projectId})`);
      return { app: cachedAdminApp, db, source: 'application_default', error: null };
    } catch (err) {
      cachedInitError = err instanceof Error ? err.message : String(err);
      console.warn('[FIREBASE ADMIN] ADC initialization failed:', cachedInitError);
      return { app: null, db: null, source: 'unconfigured', error: cachedInitError };
    }
  }

  cachedCredentialSource = 'unconfigured';
  cachedInitError =
    'Firebase Admin service account credentials are missing or placeholder in .env (FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY).';
  return { app: null, db: null, source: 'unconfigured', error: cachedInitError };
}

export class ProductionFirebaseAuthPort implements AuthBackendPort {
  private customTokenProbe: { checkedAt: number; ok: boolean; error: string | null } | null = null;
  // Ephemeral migration OTP store strictly for legacy un-migrated accounts (never exposed to browser)
  private legacyMigrationOtps = new Map<
    string,
    { codeHash: string; uid: string; expiresAt: number; resendAvailableAt: number; attempts: number }
  >();

  private requireAdmin(): { app: App; db: Firestore } {
    const { app, db, error } = initProductionFirebaseAdmin();
    if (!app || !db) {
      throw new Error(
        error ||
          'Firebase Admin SDK is not configured. Add FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY to .env.'
      );
    }
    return { app, db };
  }

  async getCapabilityStatus(): Promise<AdminCapabilityStatus> {
    const { app, source, error } = initProductionFirebaseAdmin();
    const enc = resolveTotpEncryptionKey();
    const legacyEmailReady = isMigrationSmtpConfigured();

    if (!app) {
      return {
        firebaseAdminInitialized: false,
        customTokenReady: false,
        totpEncryptionReady: enc.ready,
        legacyMigrationEmailReady: legacyEmailReady,
        credentialSource: source,
        blockerMessage:
          error ||
          'Firebase Admin credentials (FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY) are required to issue Authenticator login sessions.',
      };
    }

    const now = Date.now();
    if (!this.customTokenProbe || now - this.customTokenProbe.checkedAt > 60000) {
      try {
        await getAuth(app).createCustomToken('__spashta_probe__', { probe: true });
        this.customTokenProbe = { checkedAt: now, ok: true, error: null };
      } catch (probeErr) {
        const msg = probeErr instanceof Error ? probeErr.message : String(probeErr);
        this.customTokenProbe = {
          checkedAt: now,
          ok: false,
          error: `Firebase custom-token signing unavailable (${msg}).`,
        };
      }
    }

    const blocker = !this.customTokenProbe.ok
      ? this.customTokenProbe.error
      : !enc.ready
      ? enc.error
      : null;

    return {
      firebaseAdminInitialized: true,
      customTokenReady: this.customTokenProbe.ok,
      totpEncryptionReady: enc.ready,
      legacyMigrationEmailReady: legacyEmailReady,
      credentialSource: source,
      blockerMessage: blocker,
    };
  }

  async verifyIdToken(idToken: string): Promise<DecodedIdToken> {
    const { app } = this.requireAdmin();
    return getAuth(app).verifyIdToken(idToken, true);
  }

  async getUserByUid(uid: string): Promise<AuthUserSummary | null> {
    const { app } = this.requireAdmin();
    try {
      const record = await getAuth(app).getUser(uid);
      return mapFirebaseUser(record);
    } catch (err: any) {
      if (err?.code === 'auth/user-not-found') return null;
      throw err;
    }
  }

  async getUserByEmail(email: string): Promise<AuthUserSummary | null> {
    const { app } = this.requireAdmin();
    try {
      const record = await getAuth(app).getUserByEmail(email.trim().toLowerCase());
      return mapFirebaseUser(record);
    } catch (err: any) {
      if (err?.code === 'auth/user-not-found') return null;
      throw err;
    }
  }

  async createCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string> {
    const { app } = this.requireAdmin();
    return getAuth(app).createCustomToken(uid, claims);
  }

  async setEmailVerified(uid: string): Promise<void> {
    const { app } = this.requireAdmin();
    await getAuth(app).updateUser(uid, { emailVerified: true });
  }

  async getCredential(uid: string): Promise<TotpCredentialRecord | null> {
    const { db } = this.requireAdmin();
    const snap = await db.collection('auth_totp_credentials').doc(uid).get();
    if (!snap.exists) return null;
    return snap.data() as TotpCredentialRecord;
  }

  async saveCredential(record: TotpCredentialRecord): Promise<void> {
    const { db } = this.requireAdmin();
    await db.collection('auth_totp_credentials').doc(record.uid).set(record);
  }

  async runLoginUpdateTransaction(
    uid: string,
    updater: (current: TotpCredentialRecord | null) => Promise<{
      allow: boolean;
      nextRecord?: TotpCredentialRecord;
      errorStatus?: number;
      errorMessage?: string;
    }>
  ): Promise<{ allow: boolean; errorStatus?: number; errorMessage?: string }> {
    const { db } = this.requireAdmin();
    const docRef = db.collection('auth_totp_credentials').doc(uid);

    return db.runTransaction(async (tx) => {
      const snap = await tx.get(docRef);
      const current = snap.exists ? (snap.data() as TotpCredentialRecord) : null;
      const decision = await updater(current);
      if (decision.nextRecord) {
        tx.set(docRef, decision.nextRecord);
      }
      return {
        allow: decision.allow,
        errorStatus: decision.errorStatus,
        errorMessage: decision.errorMessage,
      };
    });
  }

  async getPendingEnrollment(uid: string): Promise<PendingEnrollmentRecord | null> {
    const { db } = this.requireAdmin();
    const snap = await db.collection('auth_pending_enrollments').doc(uid).get();
    if (!snap.exists) return null;
    return snap.data() as PendingEnrollmentRecord;
  }

  async savePendingEnrollment(record: PendingEnrollmentRecord): Promise<void> {
    const { db } = this.requireAdmin();
    await db.collection('auth_pending_enrollments').doc(record.uid).set(record);
  }

  async deletePendingEnrollment(uid: string): Promise<void> {
    const { db } = this.requireAdmin();
    await db.collection('auth_pending_enrollments').doc(uid).delete();
  }

  async sendMigrationOtpEmail(toEmail: string, code: string): Promise<{ success: boolean; error?: string }> {
    const smtpUser = cleanEnvSecret(process.env.SMTP_USER);
    const smtpPass = cleanEnvSecret(process.env.SMTP_PASS).replace(/\s+/g, '');
    if (!isMigrationSmtpConfigured()) {
      return {
        success: false,
        error:
          'Legacy Email OTP migration requires SMTP_USER and SMTP_PASS (Gmail App Password) configured in .env, or use Google Sign-In migration if your account is Google-linked.',
      };
    }

    try {
      const host = cleanEnvSecret(process.env.SMTP_HOST) || 'smtp.gmail.com';
      const port = Number(process.env.SMTP_PORT || 465);
      const transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user: smtpUser, pass: smtpPass },
        connectionTimeout: 15000,
      });

      const from = cleanEnvSecret(process.env.EMAIL_FROM) || `"SPASHTA" <${smtpUser}>`;
      await transporter.sendMail({
        from,
        to: toEmail,
        subject: `${code} — SPASHTA One-Time Account Migration Code`,
        text: `Your one-time SPASHTA account migration verification code is: ${code}. It expires in 5 minutes. After verifying, you will upgrade your account to Microsoft Authenticator.`,
      });
      return { success: true };
    } catch (err) {
      return {
        success: false,
        error: `Failed to send migration email: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  public getLegacyOtpMap() {
    return this.legacyMigrationOtps;
  }
}

function isMigrationSmtpConfigured(): boolean {
  const smtpUser = cleanEnvSecret(process.env.SMTP_USER);
  const smtpPass = cleanEnvSecret(process.env.SMTP_PASS).replace(/\s+/g, '');
  if (!smtpUser || !smtpPass) return false;
  if (isPlaceholderValue(smtpUser) || isPlaceholderValue(smtpPass)) return false;
  if (/^x+(_x+)*$/i.test(smtpPass)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Rate Limiting & Account Throttle Helpers
// ---------------------------------------------------------------------------
interface RateWindow {
  count: number;
  resetAt: number;
  lockedUntil?: number;
}

function extractClientIp(req: Request): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.ip || 'unknown';
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}

/**
 * Verifies a 6-digit Microsoft Authenticator TOTP code using standard SHA-1 / 30s settings
 * with restrained ±30s clock skew tolerance and returns the accepted timeStep for replay tracking.
 */
async function verifyStandardTotp(
  secret: string,
  token: string,
  nowSec: number,
  afterTimeStep?: number | null
): Promise<{ valid: boolean; acceptedTimeStep: number | null }> {
  const result = await verifyTotpToken({
    secret,
    token,
    algorithm: 'sha1',
    digits: 6,
    period: 30,
    epoch: nowSec,
    epochTolerance: 30,
    ...(typeof afterTimeStep === 'number' ? { afterTimeStep } : {}),
  });

  if (!result.valid) {
    return { valid: false, acceptedTimeStep: null };
  }

  const acceptedTimeStep =
    'timeStep' in result && typeof (result as any).timeStep === 'number'
      ? Number((result as any).timeStep)
      : 'epoch' in result && typeof (result as any).epoch === 'number'
      ? Math.floor(Number((result as any).epoch) / 30)
      : Math.floor(nowSec / 30) + result.delta;

  return { valid: true, acceptedTimeStep };
}

// ---------------------------------------------------------------------------
// Router Factory
// ---------------------------------------------------------------------------
export interface TotpRouterOptions {
  port?: AuthBackendPort;
  getEncryptionKey?: () => EncryptionKeyResult;
  now?: () => number;
}

export function createTotpAuthRouter(options: TotpRouterOptions = {}): express.Router {
  const router = express.Router();
  const port = options.port || new ProductionFirebaseAuthPort();
  const getEncKey = options.getEncryptionKey || (() => resolveTotpEncryptionKey());
  const nowFn = options.now || (() => Date.now());

  const ipLimiter = new Map<string, RateWindow>();
  const nonExistentAccountFailures = new Map<string, RateWindow>();
  const legacyOtpStore = new Map<
    string,
    { codeHash: string; uid: string; email: string; expiresAt: number; resendAvailableAt: number; attempts: number }
  >();

  function checkIpLimit(ip: string, maxRequests = 30, bucket = 'auth'): boolean {
    const now = nowFn();
    const key = `${bucket}:${ip}`;
    const rec = ipLimiter.get(key);
    if (!rec || rec.resetAt < now) {
      ipLimiter.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
      return true;
    }
    if (rec.count >= maxRequests) return false;
    rec.count += 1;
    return true;
  }

  function checkPhantomAccountLock(email: string): boolean {
    const now = nowFn();
    const rec = nonExistentAccountFailures.get(email);
    if (!rec) return false;
    if (rec.lockedUntil && rec.lockedUntil > now) return true;
    if (rec.resetAt < now) nonExistentAccountFailures.delete(email);
    return false;
  }

  function recordPhantomAccountFailure(email: string): boolean {
    const now = nowFn();
    const rec = nonExistentAccountFailures.get(email);
    if (!rec || rec.resetAt < now) {
      nonExistentAccountFailures.set(email, { count: 1, resetAt: now + 15 * 60 * 1000 });
      return false;
    }
    rec.count += 1;
    if (rec.count >= 5) {
      rec.lockedUntil = now + 15 * 60 * 1000;
      return true;
    }
    return false;
  }

  async function ensureSystemReady(res: Response): Promise<{ keyBytes: Buffer } | null> {
    const status = await port.getCapabilityStatus();
    if (!status.firebaseAdminInitialized || !status.customTokenReady) {
      res.status(503).json({
        error:
          status.blockerMessage ||
          'Firebase Admin SDK credentials are missing or invalid. Authenticator login cannot issue secure Firebase sessions until configured.',
        adminUnconfigured: true,
        status,
      });
      return null;
    }

    const enc = getEncKey();
    if (!enc.ready || !enc.keyBytes) {
      res.status(503).json({
        error: enc.error || 'TOTP_ENCRYPTION_KEY is not configured securely on the server.',
        encryptionUnconfigured: true,
      });
      return null;
    }

    return { keyBytes: enc.keyBytes };
  }

  // GET /api/auth/status — Safe public server readiness probe (never exposes secrets)
  router.get('/status', async (_req: Request, res: Response) => {
    try {
      const status = await port.getCapabilityStatus();
      const enc = getEncKey();
      return res.json({
        ready: status.firebaseAdminInitialized && status.customTokenReady && enc.ready,
        firebaseAdminInitialized: status.firebaseAdminInitialized,
        customTokenReady: status.customTokenReady,
        totpEncryptionReady: enc.ready,
        legacyMigrationEmailReady: status.legacyMigrationEmailReady,
        credentialSource: status.credentialSource,
        blockerMessage: !status.customTokenReady
          ? status.blockerMessage
          : !enc.ready
          ? enc.error
          : null,
      });
    } catch (err) {
      return res.status(500).json({
        ready: false,
        error: err instanceof Error ? err.message : 'Unable to evaluate auth readiness.',
      });
    }
  });

  // GET /api/auth/session-status — Requires Firebase Bearer ID token
  router.get('/session-status', async (req: Request, res: Response) => {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required.' });
    }

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    try {
      const decoded = await port.verifyIdToken(token);
      const user = await port.getUserByUid(decoded.uid);
      if (!user) {
        return res.status(404).json({ error: 'Account record not found.' });
      }
      const cred = await port.getCredential(decoded.uid);
      return res.json({
        uid: user.uid,
        email: user.email,
        emailVerified: user.emailVerified,
        totpEnabled: Boolean(cred?.enabled),
        migratedFromLegacy: Boolean(cred?.migratedFromLegacy),
        recoveryCodesRemaining: cred?.recoveryCodeHashes?.length || 0,
        providerIds: user.providerIds,
      });
    } catch {
      return res.status(401).json({ error: 'Invalid or expired authentication session.' });
    }
  });

  // POST /api/auth/totp/enroll/start
  // Requires authenticated Firebase session (Bearer ID token) AND verified email_verified === true
  router.post('/totp/enroll/start', async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    if (!checkIpLimit(ip)) {
      return res.status(429).json({ error: 'Too many requests. Please try again in 15 minutes.' });
    }

    const bearer = extractBearerToken(req);
    if (!bearer) {
      return res.status(401).json({ error: 'Authenticated identity session is required to enroll Authenticator.' });
    }

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    try {
      const decoded = await port.verifyIdToken(bearer);
      const user = await port.getUserByUid(decoded.uid);
      if (!user || !user.email) {
        return res.status(404).json({ error: 'Firebase user record not found.' });
      }

      if (!decoded.email_verified || !user.emailVerified) {
        return res.status(403).json({
          error: 'Please verify your email address by clicking the link sent to your inbox before enrolling Microsoft Authenticator.',
          emailVerificationRequired: true,
        });
      }

      const existingCred = await port.getCredential(user.uid);
      const isReenroll = Boolean(req.body?.reenroll);
      const isLegacyMigration = Boolean(req.body?.isLegacyMigration);

      if (existingCred?.enabled && !isReenroll) {
        return res.status(409).json({
          error: 'Microsoft Authenticator is already active for this account.',
          alreadyEnrolled: true,
        });
      }

      // Re-enrollment requires an existing authenticated Firebase session where caller either used
      // a recovery code or just verified their current Authenticator code / password
      if (existingCred?.enabled && isReenroll) {
        const authMethod = decoded.auth_method as string | undefined;
        const currentTotpCode = typeof req.body?.currentTotpCode === 'string' ? req.body.currentTotpCode.trim() : '';

        let authorizedReenroll = authMethod === 'recovery_code' || decoded.firebase?.sign_in_provider === 'password';
        if (!authorizedReenroll && /^\d{6}$/.test(currentTotpCode)) {
          const currentSecret = decryptTotpSecret(user.uid, existingCred.encryptedSecret, ready.keyBytes);
          const check = await verifyStandardTotp(currentSecret, currentTotpCode, Math.floor(nowFn() / 1000));
          authorizedReenroll = check.valid;
        }

        if (!authorizedReenroll) {
          return res.status(403).json({
            error: 'Please verify your current Authenticator code or sign in with password/recovery code to re-enroll a new device.',
          });
        }
      }

      const secret = generateSecret();
      const otpauthUri = generateURI({
        issuer: 'SPASHTA',
        label: user.email,
        secret,
        algorithm: 'sha1',
        digits: 6,
        period: 30,
      });
      const qrCodeDataUrl = await QRCode.toDataURL(otpauthUri, {
        width: 240,
        margin: 2,
        color: { dark: '#292B42', light: '#FFFFFF' },
      });

      const enrollmentId = crypto.randomBytes(16).toString('hex');
      const encryptedSecret = encryptTotpSecret(user.uid, secret, ready.keyBytes);
      const expiresAt = nowFn() + 10 * 60 * 1000; // 10-minute short-lived enrollment window

      const ageNum = typeof req.body?.age === 'number' ? req.body.age : undefined;
      await port.savePendingEnrollment({
        enrollmentId,
        uid: user.uid,
        email: user.email,
        encryptedSecret,
        attempts: 0,
        expiresAt,
        isReenroll,
        isLegacyMigration: isLegacyMigration && !existingCred?.enabled,
        fullName: typeof req.body?.fullName === 'string' ? req.body.fullName.trim().slice(0, 100) : user.displayName,
        age: ageNum,
        isMinor: typeof ageNum === 'number' && ageNum < 18,
        guardianEmail: typeof req.body?.guardianEmail === 'string' ? req.body.guardianEmail.trim().slice(0, 200) : undefined,
        guardianConsentGiven: Boolean(req.body?.guardianConsentGiven),
      });

      console.log(`[SPASHTA TOTP] Started authenticated enrollment session for uid=${user.uid.slice(0, 8)}...`);

      return res.json({
        success: true,
        enrollmentId,
        expiresInSeconds: 600,
        issuer: 'SPASHTA',
        accountLabel: user.email,
        qrCodeDataUrl,
        otpauthUri,
        manualEntryKey: secret,
      });
    } catch (err) {
      console.warn('[SPASHTA TOTP] enroll/start failed:', err instanceof Error ? err.message : 'error');
      return res.status(401).json({ error: 'Unable to start Authenticator enrollment. Please verify your session.' });
    }
  });

  // POST /api/auth/totp/enroll/cancel
  router.post('/totp/enroll/cancel', async (req: Request, res: Response) => {
    const bearer = extractBearerToken(req);
    if (!bearer) return res.status(401).json({ error: 'Authentication required.' });

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    try {
      const decoded = await port.verifyIdToken(bearer);
      await port.deletePendingEnrollment(decoded.uid);
      return res.json({ success: true });
    } catch {
      return res.status(401).json({ error: 'Invalid session.' });
    }
  });

  // POST /api/auth/totp/enroll/verify
  // Verifies first 6-digit Microsoft Authenticator code, activates TOTP at rest, returns one-time recovery codes
  router.post('/totp/enroll/verify', async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    if (!checkIpLimit(ip)) {
      return res.status(429).json({ error: 'Too many verification attempts. Please try again later.' });
    }

    const bearer = extractBearerToken(req);
    if (!bearer) {
      return res.status(401).json({ error: 'Authenticated identity session is required.' });
    }

    const code = typeof req.body?.code === 'string' ? req.body.code.trim().replace(/\s+/g, '') : '';
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Enter the exact 6-digit code shown in Microsoft Authenticator.' });
    }

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    try {
      const decoded = await port.verifyIdToken(bearer);
      const user = await port.getUserByUid(decoded.uid);
      if (!user || !decoded.email_verified || !user.emailVerified) {
        return res.status(403).json({ error: 'Email verification must be completed first.' });
      }

      const pending = await port.getPendingEnrollment(user.uid);
      if (!pending) {
        return res.status(400).json({ error: 'No active enrollment session found. Please restart Authenticator setup.' });
      }

      const now = nowFn();
      if (pending.expiresAt < now) {
        await port.deletePendingEnrollment(user.uid);
        return res.status(400).json({ error: 'This enrollment QR session has expired. Please generate a new QR code.' });
      }

      if (pending.enrollmentId !== req.body?.enrollmentId && req.body?.enrollmentId) {
        return res.status(400).json({ error: 'Enrollment session mismatch. Please refresh and try again.' });
      }

      const plaintextSecret = decryptTotpSecret(user.uid, pending.encryptedSecret, ready.keyBytes);
      const result = await verifyStandardTotp(plaintextSecret, code, Math.floor(now / 1000));

      if (!result.valid || result.acceptedTimeStep === null) {
        pending.attempts += 1;
        if (pending.attempts >= 5) {
          await port.deletePendingEnrollment(user.uid);
          return res.status(429).json({
            error: 'Too many incorrect Authenticator codes. This setup session was cancelled for security; please start a new QR setup.',
          });
        }
        await port.savePendingEnrollment(pending);
        return res.status(400).json({
          error: 'Incorrect 6-digit code. Make sure your phone clock is synced and enter the active code in Microsoft Authenticator.',
          remainingAttempts: 5 - pending.attempts,
        });
      }

      // Generate one-time recovery codes and store only keyed hashes
      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryCodeHashes = recoveryCodes.map((rc) => hashRecoveryCode(user.uid, rc, ready.keyBytes));
      const isoNow = new Date(now).toISOString();

      await port.saveCredential({
        uid: user.uid,
        email: user.email,
        encryptedSecret: pending.encryptedSecret,
        lastAcceptedTimeStep: result.acceptedTimeStep,
        recoveryCodeHashes,
        failedAttempts: 0,
        lockedUntil: null,
        enabled: true,
        migratedFromLegacy: pending.isLegacyMigration,
        enrolledAt: isoNow,
        updatedAt: isoNow,
      });

      await port.deletePendingEnrollment(user.uid);

      const customToken = await port.createCustomToken(user.uid, {
        email_verified: true,
        auth_method: 'totp_enrolled',
      });

      console.log(`[SPASHTA TOTP] Activated Authenticator for uid=${user.uid.slice(0, 8)}...`);

      return res.json({
        success: true,
        uid: user.uid,
        email: user.email,
        customToken,
        recoveryCodes,
        migratedFromLegacy: pending.isLegacyMigration,
        profileSeed: {
          fullName: pending.fullName || user.displayName || 'Traveler',
          age: pending.age,
          isMinor: pending.isMinor,
          guardianEmail: pending.guardianEmail,
          guardianConsentGiven: pending.guardianConsentGiven,
        },
      });
    } catch (err) {
      console.warn('[SPASHTA TOTP] enroll/verify error:', err instanceof Error ? err.message : 'error');
      return res.status(500).json({ error: 'Unable to complete Authenticator activation.' });
    }
  });

  // POST /api/auth/totp/login
  // Daily Login: registered email + current 6-digit Microsoft Authenticator code -> Firebase custom token
  router.post('/totp/login', async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    if (!checkIpLimit(ip)) {
      return res.status(429).json({
        error: 'Too many login attempts from this network. Please wait 15 minutes and try again.',
      });
    }

    const emailRaw = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim().replace(/\s+/g, '') : '';

    if (!emailRaw || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
      return res.status(400).json({ error: 'Please enter a valid registered email address.' });
    }
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Open Microsoft Authenticator and enter your current 6-digit code.' });
    }

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    const genericInvalidMsg =
      'Invalid email or Authenticator code. Please verify your email and current 6-digit code, or use a recovery code.';

    try {
      if (checkPhantomAccountLock(emailRaw)) {
        return res.status(429).json({
          error: 'Too many failed attempts for this account. Login is temporarily locked for 15 minutes.',
        });
      }

      const user = await port.getUserByEmail(emailRaw);
      if (!user) {
        const locked = recordPhantomAccountFailure(emailRaw);
        return res.status(locked ? 429 : 401).json({
          error: locked
            ? 'Too many failed attempts for this account. Login is temporarily locked for 15 minutes.'
            : genericInvalidMsg,
        });
      }

      const now = nowFn();
      const nowSec = Math.floor(now / 1000);

      const txResult = await port.runLoginUpdateTransaction(user.uid, async (cred) => {
        if (!cred || !cred.enabled) {
          const locked = recordPhantomAccountFailure(emailRaw);
          return {
            allow: false,
            errorStatus: locked ? 429 : 401,
            errorMessage: locked
              ? 'Too many failed attempts for this account. Login is temporarily locked for 15 minutes.'
              : genericInvalidMsg,
          };
        }

        if (cred.lockedUntil && cred.lockedUntil > now) {
          return {
            allow: false,
            errorStatus: 429,
            errorMessage: 'Too many failed attempts for this account. Login is temporarily locked for 15 minutes.',
          };
        }

        const secret = decryptTotpSecret(user.uid, cred.encryptedSecret, ready.keyBytes);
        const currentStep = Math.floor(nowSec / 30);

        // Replay protection guard: if lastAcceptedTimeStep is already at or beyond max tolerance step, block replay
        if (typeof cred.lastAcceptedTimeStep === 'number' && cred.lastAcceptedTimeStep >= currentStep + 1) {
          return {
            allow: false,
            errorStatus: 401,
            errorMessage: 'This Authenticator code was already used. Wait for the next 6-digit code.',
          };
        }

        const verifyRes = await verifyStandardTotp(
          secret,
          code,
          nowSec,
          cred.lastAcceptedTimeStep
        );

        if (!verifyRes.valid || verifyRes.acceptedTimeStep === null) {
          const nextFailures = (cred.failedAttempts || 0) + 1;
          const lockedUntil = nextFailures >= 5 ? now + 15 * 60 * 1000 : null;
          return {
            allow: false,
            nextRecord: {
              ...cred,
              failedAttempts: nextFailures,
              lockedUntil,
              updatedAt: new Date(now).toISOString(),
            },
            errorStatus: lockedUntil ? 429 : 401,
            errorMessage: lockedUntil
              ? 'Too many incorrect codes. Account login temporarily locked for 15 minutes — you may also wait or use a saved recovery code later.'
              : genericInvalidMsg,
          };
        }

        return {
          allow: true,
          nextRecord: {
            ...cred,
            lastAcceptedTimeStep: verifyRes.acceptedTimeStep,
            failedAttempts: 0,
            lockedUntil: null,
            updatedAt: new Date(now).toISOString(),
          },
        };
      });

      if (!txResult.allow) {
        return res.status(txResult.errorStatus || 401).json({
          error: txResult.errorMessage || genericInvalidMsg,
        });
      }

      const customToken = await port.createCustomToken(user.uid, {
        email_verified: true,
        auth_method: 'totp',
      });

      console.log(`[SPASHTA TOTP] Verified login for uid=${user.uid.slice(0, 8)}...`);

      return res.json({
        success: true,
        uid: user.uid,
        email: user.email,
        customToken,
      });
    } catch (err) {
      console.warn('[SPASHTA TOTP] login error:', err instanceof Error ? err.message : 'error');
      return res.status(500).json({ error: 'Unable to verify Authenticator code right now.' });
    }
  });

  // POST /api/auth/totp/recover-with-code
  // Consumes one-time recovery code -> establishes authenticated session so user can enter or re-enroll Authenticator
  router.post('/totp/recover-with-code', async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    if (!checkIpLimit(ip)) {
      return res.status(429).json({ error: 'Too many recovery attempts. Please wait 15 minutes.' });
    }

    const emailRaw = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const recoveryCode = typeof req.body?.recoveryCode === 'string' ? req.body.recoveryCode : '';

    if (!emailRaw || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
      return res.status(400).json({ error: 'Please enter a valid registered email address.' });
    }
    if (normalizeRecoveryCode(recoveryCode).length < 8) {
      return res.status(400).json({ error: 'Please enter a valid recovery code.' });
    }

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    const genericMsg = 'Invalid email or recovery code.';

    try {
      if (checkPhantomAccountLock(emailRaw)) {
        return res.status(429).json({ error: 'Recovery attempts temporarily locked for 15 minutes.' });
      }

      const user = await port.getUserByEmail(emailRaw);
      if (!user) {
        const locked = recordPhantomAccountFailure(emailRaw);
        return res.status(locked ? 429 : 401).json({
          error: locked ? 'Recovery attempts temporarily locked for 15 minutes.' : genericMsg,
        });
      }

      const now = nowFn();
      let remainingCount = 0;

      const txResult = await port.runLoginUpdateTransaction(user.uid, async (cred) => {
        if (!cred || !cred.enabled) {
          recordPhantomAccountFailure(emailRaw);
          return { allow: false, errorStatus: 401, errorMessage: genericMsg };
        }
        if (cred.lockedUntil && cred.lockedUntil > now) {
          return {
            allow: false,
            errorStatus: 429,
            errorMessage: 'Account temporarily locked due to repeated failures. Wait 15 minutes.',
          };
        }

        const check = verifyAndConsumeRecoveryHash(
          user.uid,
          recoveryCode,
          cred.recoveryCodeHashes || [],
          ready.keyBytes
        );

        if (!check.matched) {
          const nextFailures = (cred.failedAttempts || 0) + 1;
          const lockedUntil = nextFailures >= 5 ? now + 15 * 60 * 1000 : null;
          return {
            allow: false,
            nextRecord: {
              ...cred,
              failedAttempts: nextFailures,
              lockedUntil,
              updatedAt: new Date(now).toISOString(),
            },
            errorStatus: lockedUntil ? 429 : 401,
            errorMessage: lockedUntil
              ? 'Too many invalid recovery codes. Temporarily locked for 15 minutes.'
              : genericMsg,
          };
        }

        remainingCount = check.remainingHashes.length;
        return {
          allow: true,
          nextRecord: {
            ...cred,
            recoveryCodeHashes: check.remainingHashes,
            failedAttempts: 0,
            lockedUntil: null,
            updatedAt: new Date(now).toISOString(),
          },
        };
      });

      if (!txResult.allow) {
        return res.status(txResult.errorStatus || 401).json({
          error: txResult.errorMessage || genericMsg,
        });
      }

      const customToken = await port.createCustomToken(user.uid, {
        email_verified: true,
        auth_method: 'recovery_code',
      });

      console.log(`[SPASHTA RECOVERY] Single-use recovery code accepted for uid=${user.uid.slice(0, 8)}...`);

      return res.json({
        success: true,
        uid: user.uid,
        email: user.email,
        customToken,
        recoveryCodesRemaining: remainingCount,
      });
    } catch (err) {
      console.warn('[SPASHTA RECOVERY] error:', err instanceof Error ? err.message : 'error');
      return res.status(500).json({ error: 'Unable to verify recovery code.' });
    }
  });

  // POST /api/auth/totp/recovery-codes/regenerate — Authenticated user regenerates recovery codes
  router.post('/totp/recovery-codes/regenerate', async (req: Request, res: Response) => {
    const bearer = extractBearerToken(req);
    if (!bearer) return res.status(401).json({ error: 'Authentication required.' });

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    try {
      const decoded = await port.verifyIdToken(bearer);
      const cred = await port.getCredential(decoded.uid);
      if (!cred || !cred.enabled) {
        return res.status(400).json({ error: 'Microsoft Authenticator must be enrolled first.' });
      }

      const totpCode = typeof req.body?.code === 'string' ? req.body.code.trim().replace(/\s+/g, '') : '';
      if (!/^\d{6}$/.test(totpCode)) {
        return res.status(400).json({ error: 'Enter your current 6-digit Authenticator code to regenerate recovery codes.' });
      }

      const secret = decryptTotpSecret(decoded.uid, cred.encryptedSecret, ready.keyBytes);
      const verifyRes = await verifyStandardTotp(secret, totpCode, Math.floor(nowFn() / 1000));
      if (!verifyRes.valid) {
        return res.status(401).json({ error: 'Incorrect 6-digit Authenticator code.' });
      }

      const newCodes = generateRecoveryCodes(8);
      const newHashes = newCodes.map((c) => hashRecoveryCode(decoded.uid, c, ready.keyBytes));
      await port.saveCredential({
        ...cred,
        recoveryCodeHashes: newHashes,
        updatedAt: new Date(nowFn()).toISOString(),
      });

      return res.json({ success: true, recoveryCodes: newCodes });
    } catch {
      return res.status(401).json({ error: 'Unable to regenerate recovery codes.' });
    }
  });

  // -------------------------------------------------------------------------
  // TEMPORARY LEGACY MIGRATION ENDPOINTS (Strictly for Existing Un-Migrated Users)
  // Once migrated to Microsoft Authenticator, legacy sign-in for that UID is blocked.
  // -------------------------------------------------------------------------

  // POST /api/auth/migration/google-verify — Authenticated with Google Firebase ID token
  router.post('/migration/google-verify', async (req: Request, res: Response) => {
    const bearer = extractBearerToken(req);
    if (!bearer) return res.status(401).json({ error: 'Google verification token is required.' });

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    try {
      const decoded = await port.verifyIdToken(bearer);
      if (decoded.firebase?.sign_in_provider !== 'google.com' || !decoded.email_verified) {
        return res.status(403).json({
          error: 'Google migration requires a verified Google sign-in token.',
        });
      }

      const existingCred = await port.getCredential(decoded.uid);
      if (existingCred?.enabled) {
        return res.status(403).json({
          error: 'This account has already migrated to Microsoft Authenticator. Please use normal Authenticator login.',
          alreadyMigrated: true,
        });
      }

      return res.json({
        success: true,
        uid: decoded.uid,
        email: decoded.email,
        eligibleForMigration: true,
      });
    } catch {
      return res.status(401).json({ error: 'Invalid Google session for migration.' });
    }
  });

  // POST /api/auth/migration/otp/send — ONLY for existing un-migrated Email OTP users
  router.post('/migration/otp/send', async (req: Request, res: Response) => {
    const ip = extractClientIp(req);
    if (!checkIpLimit(ip, 10, 'mig_otp')) {
      return res.status(429).json({ error: 'Too many migration requests. Please wait 15 minutes.' });
    }

    const emailRaw = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!emailRaw || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailRaw)) {
      return res.status(400).json({ error: 'Please enter your existing registered email address.' });
    }

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    if (!port.sendMigrationOtpEmail) {
      return res.status(503).json({ error: 'Legacy Email OTP migration is not enabled on this server.' });
    }

    try {
      const user = await port.getUserByEmail(emailRaw);
      const cred = user ? await port.getCredential(user.uid) : null;

      // Only existing un-migrated accounts may request a temporary migration OTP
      if (!user || cred?.enabled) {
        return res.status(400).json({
          error:
            'No un-migrated legacy account was found for that email, or it has already upgraded to Microsoft Authenticator.',
        });
      }

      const now = nowFn();
      const existingOtp = legacyOtpStore.get(emailRaw);
      if (existingOtp && existingOtp.resendAvailableAt > now) {
        const waitSeconds = Math.ceil((existingOtp.resendAvailableAt - now) / 1000);
        return res.status(429).json({
          error: `Please wait ${waitSeconds} seconds before requesting another migration code.`,
          waitSeconds,
        });
      }

      const code = crypto.randomInt(100000, 1000000).toString();
      const sent = await port.sendMigrationOtpEmail(emailRaw, code);
      if (!sent.success) {
        return res.status(503).json({ error: sent.error || 'Could not send migration email.' });
      }

      const codeHash = crypto
        .createHmac('sha256', ready.keyBytes)
        .update(`${user.uid}:migotp:${code}`)
        .digest('hex');

      legacyOtpStore.set(emailRaw, {
        codeHash,
        uid: user.uid,
        email: emailRaw,
        expiresAt: now + 5 * 60 * 1000,
        resendAvailableAt: now + 60 * 1000,
        attempts: 0,
      });

      return res.json({
        success: true,
        message: 'One-time migration verification code sent to your email.',
      });
    } catch {
      return res.status(500).json({ error: 'Unable to initiate legacy account migration.' });
    }
  });

  // POST /api/auth/migration/otp/verify — Issues custom token ONLY so existing user can enroll TOTP
  router.post('/migration/otp/verify', async (req: Request, res: Response) => {
    const emailRaw = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';

    if (!emailRaw || !/^\d{6}$/.test(code)) {
      return res.status(400).json({ error: 'Valid email and 6-digit migration code are required.' });
    }

    const ready = await ensureSystemReady(res);
    if (!ready) return;

    const record = legacyOtpStore.get(emailRaw);
    const now = nowFn();
    if (!record || record.expiresAt < now) {
      if (record) legacyOtpStore.delete(emailRaw);
      return res.status(400).json({ error: 'No active or valid migration code found.' });
    }

    const providedHash = Buffer.from(
      crypto.createHmac('sha256', ready.keyBytes).update(`${record.uid}:migotp:${code}`).digest('hex'),
      'hex'
    );
    const expectedHash = Buffer.from(record.codeHash, 'hex');

    const match =
      providedHash.length === expectedHash.length && crypto.timingSafeEqual(providedHash, expectedHash);
    if (!match) {
      record.attempts += 1;
      if (record.attempts >= 5) {
        legacyOtpStore.delete(emailRaw);
        return res.status(429).json({ error: 'Too many invalid attempts. Request a new migration code.' });
      }
      return res.status(400).json({ error: 'Incorrect migration verification code.' });
    }

    legacyOtpStore.delete(emailRaw);

    const cred = await port.getCredential(record.uid);
    if (cred?.enabled) {
      return res.status(403).json({
        error: 'Account already migrated to Microsoft Authenticator.',
        alreadyMigrated: true,
      });
    }

    await port.setEmailVerified(record.uid);
    const customToken = await port.createCustomToken(record.uid, {
      email_verified: true,
      auth_method: 'legacy_migration',
    });

    return res.json({
      success: true,
      uid: record.uid,
      email: record.email,
      customToken,
    });
  });

  return router;
}
