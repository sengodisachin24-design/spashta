import React, { useState, useEffect } from 'react';
import {
  Sparkles,
  Mail,
  User,
  Calendar,
  Shield,
  ArrowRight,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  Info,
  LogIn,
  UserPlus,
  KeyRound,
  QrCode,
  Copy,
  Download,
  Lock,
  Smartphone,
  ArrowLeft,
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { SpashtaMascot } from '../components/mascot/SpashtaMascot';

type AuthStep =
  | 'details'
  | 'verify_email'
  | 'totp_enroll'
  | 'recovery_codes'
  | 'recovery_code_login'
  | 'lost_device_recovery'
  | 'legacy_migration';

interface AuthServerStatus {
  ready: boolean;
  firebaseAdminInitialized?: boolean;
  customTokenReady?: boolean;
  totpEncryptionReady?: boolean;
  legacyMigrationEmailReady?: boolean;
  blockerMessage?: string | null;
}

interface PendingSessionHandoff {
  customToken: string;
  profileSeed?: {
    fullName?: string;
    email?: string;
    age?: number;
    isMinor?: boolean;
    guardianEmail?: string;
    guardianConsentGiven?: boolean;
    isEmailVerified?: boolean;
  };
}

export const WelcomePage: React.FC = () => {
  const {
    user,
    navigateTo,
    setAuthFlowLocked,
    signUpWithEmailPassword,
    resendEmailVerificationLink,
    refreshAndCheckEmailVerified,
    signInWithPasswordForRecovery,
    sendRecoveryPasswordReset,
    signInWithGoogleForMigration,
    signInWithMigrationToken,
    completeTotpSession,
  } = useApp();

  // Tab: 'login' (default for returning users) or 'signup'
  const [authTab, setAuthTab] = useState<'login' | 'signup'>('login');
  const [step, setStep] = useState<AuthStep>('details');

  // Server capability readiness
  const [serverStatus, setServerStatus] = useState<AuthServerStatus | null>(null);

  // Registration & Login fields
  const [fullName, setFullName] = useState('');
  const [age, setAge] = useState<number | ''>(21);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');

  // Minor safety fields
  const isMinor = typeof age === 'number' && age < 18;
  const [guardianEmail, setGuardianEmail] = useState('');
  const [guardianConsentGiven, setGuardianConsentGiven] = useState(false);

  // TOTP verification state (normal login & enrollment confirm)
  const [totpCode, setTotpCode] = useState('');
  const [recoveryCodeInput, setRecoveryCodeInput] = useState('');

  // Short-lived Enrollment QR Session state (kept strictly in memory, never localStorage)
  const [enrollmentId, setEnrollmentId] = useState<string | null>(null);
  const [qrCodeDataUrl, setQrCodeDataUrl] = useState<string | null>(null);
  const [manualEntryKey, setManualEntryKey] = useState<string | null>(null);
  const [showManualKey, setShowManualKey] = useState(false);
  const [enrollSecondsLeft, setEnrollSecondsLeft] = useState(0);
  const [activeIdToken, setActiveIdToken] = useState<string | null>(null);
  const [isReenrollFlow, setIsReenrollFlow] = useState(false);
  const [isLegacyMigrationFlow, setIsLegacyMigrationFlow] = useState(false);

  // Recovery codes confirmation
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [savedCodesConfirmed, setSavedCodesConfirmed] = useState(false);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [pendingSession, setPendingSession] = useState<PendingSessionHandoff | null>(null);

  // Legacy Email OTP migration sub-state
  const [migrationEmail, setMigrationEmail] = useState('');
  const [migrationOtpCode, setMigrationOtpCode] = useState('');
  const [migrationOtpSent, setMigrationOtpSent] = useState(false);

  // UI feedback
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [successMessage, setSuccessMessage] = useState('');

  useEffect(() => {
    fetch('/api/auth/status')
      .then((res) => res.json())
      .then((data) => setServerStatus(data))
      .catch(() => setServerStatus(null));
  }, []);

  useEffect(() => {
    if (enrollSecondsLeft > 0 && step === 'totp_enroll') {
      const t = setTimeout(() => setEnrollSecondsLeft((s) => s - 1), 1000);
      return () => clearTimeout(t);
    }
  }, [enrollSecondsLeft, step]);

  async function safeParseResponse(res: Response) {
    const text = await res.text();
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return { error: `Server returned status ${res.status}. Please try again.` };
    }
  }

  const clearFeedback = () => {
    setErrorMessage('');
    setSuccessMessage('');
  };

  const resetToMainAuth = () => {
    setAuthFlowLocked(false);
    setStep('details');
    setTotpCode('');
    setRecoveryCodeInput('');
    setEnrollmentId(null);
    setQrCodeDataUrl(null);
    setManualEntryKey(null);
    setShowManualKey(false);
    setActiveIdToken(null);
    setRecoveryCodes([]);
    setSavedCodesConfirmed(false);
    setPendingSession(null);
    setIsReenrollFlow(false);
    setIsLegacyMigrationFlow(false);
    setMigrationOtpSent(false);
    setMigrationOtpCode('');
    clearFeedback();
  };

  // Start authenticated TOTP enrollment ceremony on backend
  const startTotpEnrollmentCeremony = async (
    idToken: string,
    opts: { reenroll?: boolean; isLegacyMigration?: boolean; emailOverride?: string } = {}
  ) => {
    setIsLoading(true);
    clearFeedback();
    try {
      const res = await fetch('/api/auth/totp/enroll/start', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          reenroll: Boolean(opts.reenroll),
          isLegacyMigration: Boolean(opts.isLegacyMigration),
          fullName: fullName.trim() || undefined,
          age: typeof age === 'number' ? age : undefined,
          guardianEmail: isMinor ? guardianEmail.trim() : undefined,
          guardianConsentGiven: isMinor ? guardianConsentGiven : false,
        }),
      });

      const data = await safeParseResponse(res);
      setIsLoading(false);

      if (!res.ok) {
        setErrorMessage(data.error || 'Could not start Microsoft Authenticator enrollment.');
        return false;
      }

      if (opts.emailOverride) setEmail(opts.emailOverride);
      setActiveIdToken(idToken);
      setEnrollmentId(data.enrollmentId);
      setQrCodeDataUrl(data.qrCodeDataUrl);
      setManualEntryKey(data.manualEntryKey);
      setEnrollSecondsLeft(data.expiresInSeconds || 600);
      setIsReenrollFlow(Boolean(opts.reenroll));
      setIsLegacyMigrationFlow(Boolean(opts.isLegacyMigration));
      setTotpCode('');
      setStep('totp_enroll');
      return true;
    } catch {
      setIsLoading(false);
      setErrorMessage('Could not connect to server to generate your Authenticator QR code.');
      return false;
    }
  };

  // DAILY LOGIN: Email + 6-digit Microsoft Authenticator TOTP Code
  const handleTotpLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();

    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = totpCode.trim().replace(/\s+/g, '');

    if (!cleanEmail || !cleanEmail.includes('@')) {
      setErrorMessage('Please enter your registered email address.');
      return;
    }
    if (!/^\d{6}$/.test(cleanCode)) {
      setErrorMessage('Open Microsoft Authenticator and enter your current six-digit code.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/totp/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail, code: cleanCode }),
      });

      const data = await safeParseResponse(res);
      if (!res.ok) {
        setIsLoading(false);
        setErrorMessage(data.error || 'Invalid email or Authenticator code.');
        return;
      }

      await completeTotpSession(data.customToken);
      setIsLoading(false);
    } catch (err) {
      setIsLoading(false);
      setErrorMessage(err instanceof Error ? err.message : 'Unable to complete Authenticator login.');
    }
  };

  // SIGN UP STEP 1: Email + Password + Profile -> Firebase Email Verification Link
  const handleSignupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();

    const cleanEmail = email.trim().toLowerCase();
    if (!fullName.trim()) {
      setErrorMessage('Please enter your full name.');
      return;
    }
    if (!age || age < 10 || age > 115) {
      setErrorMessage('Please enter a valid age (10 or above).');
      return;
    }
    if (isMinor) {
      if (!guardianEmail || !guardianEmail.includes('@')) {
        setErrorMessage('Please provide a parent or legal guardian email address.');
        return;
      }
      if (guardianEmail.trim().toLowerCase() === cleanEmail) {
        setErrorMessage('Guardian email must be different from your own email.');
        return;
      }
      if (!guardianConsentGiven) {
        setErrorMessage('Please acknowledge parent/guardian consent & supervision before continuing.');
        return;
      }
    }
    if (!cleanEmail || !cleanEmail.includes('@') || !cleanEmail.includes('.')) {
      setErrorMessage('Please enter a valid email address.');
      return;
    }
    if (password.length < 8) {
      setErrorMessage('Please choose a password of at least 8 characters for account verification & recovery.');
      return;
    }
    if (password !== confirmPassword) {
      setErrorMessage('Passwords do not match.');
      return;
    }

    setIsLoading(true);
    try {
      await signUpWithEmailPassword(cleanEmail, password, fullName.trim());
      setIsLoading(false);
      setSuccessMessage(`A verification link was sent to ${cleanEmail}. Click it in your inbox, then continue below.`);
      setStep('verify_email');
    } catch (err: any) {
      setIsLoading(false);
      const msg = err?.code || err?.message || String(err);
      if (String(msg).includes('email-already-in-use')) {
        setErrorMessage(
          'An account with this email already exists. If it already uses Microsoft Authenticator, switch to Log In. If you created it recently and need to finish email verification/setup, use "Forgot or Resume Setup" under Log In.'
        );
      } else if (String(msg).includes('weak-password')) {
        setErrorMessage('Please choose a stronger password (minimum 8 characters with letters and numbers).');
      } else {
        setErrorMessage(`Registration failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  // SIGN UP STEP 2: Check Firebase email_verified and launch QR enrollment
  const handleConfirmEmailVerified = async () => {
    clearFeedback();
    setIsLoading(true);
    try {
      const status = await refreshAndCheckEmailVerified();
      if (!status.emailVerified || !status.idToken) {
        setIsLoading(false);
        setErrorMessage(
          'Your email is not verified yet. Please click the verification link sent to your inbox (check spam if needed), then click this button again.'
        );
        return;
      }

      await startTotpEnrollmentCeremony(status.idToken, {
        reenroll: false,
        isLegacyMigration: false,
      });
    } catch (err) {
      setIsLoading(false);
      setErrorMessage(err instanceof Error ? err.message : 'Unable to check verification status.');
    }
  };

  // SIGN UP / MIGRATION / RE-ENROLL STEP 3: Confirm first 6-digit Microsoft Authenticator code
  const handleVerifySetupCode = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();

    const cleanCode = totpCode.trim().replace(/\s+/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
      setErrorMessage('Enter the 6-digit code displayed in Microsoft Authenticator after scanning the QR code.');
      return;
    }
    if (!activeIdToken) {
      setErrorMessage('Enrollment session expired. Please restart setup.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/totp/enroll/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeIdToken}`,
        },
        body: JSON.stringify({
          enrollmentId,
          code: cleanCode,
        }),
      });

      const data = await safeParseResponse(res);
      setIsLoading(false);

      if (!res.ok) {
        setErrorMessage(data.error || 'Could not verify setup code. Please check the active code.');
        return;
      }

      // Clear sensitive QR state from UI immediately and present one-time recovery codes
      setQrCodeDataUrl(null);
      setManualEntryKey(null);
      setTotpCode('');
      setRecoveryCodes(Array.isArray(data.recoveryCodes) ? data.recoveryCodes : []);
      setSavedCodesConfirmed(false);
      setPendingSession({
        customToken: data.customToken,
        profileSeed: {
          fullName: data.profileSeed?.fullName || fullName.trim() || 'Traveler',
          email: data.email || email.trim().toLowerCase(),
          age: data.profileSeed?.age ?? (typeof age === 'number' ? age : 21),
          isMinor: data.profileSeed?.isMinor ?? isMinor,
          guardianEmail: data.profileSeed?.guardianEmail || (isMinor ? guardianEmail.trim() : undefined),
          guardianConsentGiven: data.profileSeed?.guardianConsentGiven ?? guardianConsentGiven,
          isEmailVerified: true,
        },
      });
      setSuccessMessage('Microsoft Authenticator verified! Save your one-time recovery codes before entering.');
      setStep('recovery_codes');
    } catch {
      setIsLoading(false);
      setErrorMessage('Network error while confirming Authenticator setup.');
    }
  };

  // STEP 4: User confirms recovery codes saved -> establish Firebase session
  const handleFinishWithSavedRecoveryCodes = async () => {
    clearFeedback();
    if (!savedCodesConfirmed) {
      setErrorMessage('Please confirm that you have safely saved your recovery codes.');
      return;
    }
    if (!pendingSession?.customToken) {
      setErrorMessage('Authentication session unavailable. Ensure Firebase Admin service credentials are configured.');
      return;
    }

    setIsLoading(true);
    try {
      await completeTotpSession(pendingSession.customToken, pendingSession.profileSeed);
      setRecoveryCodes([]);
      setPendingSession(null);
      setIsLoading(false);
    } catch (err) {
      setIsLoading(false);
      setErrorMessage(err instanceof Error ? err.message : 'Unable to establish authenticated session.');
    }
  };

  const handleCopyRecoveryCodes = async () => {
    if (recoveryCodes.length === 0) return;
    try {
      await navigator.clipboard.writeText(recoveryCodes.join('\n'));
      setCopiedCodes(true);
      setTimeout(() => setCopiedCodes(false), 2500);
    } catch {
      // ignore clipboard restriction
    }
  };

  const handleDownloadRecoveryCodes = () => {
    const content = [
      'SPASHTA — One-Time Recovery Codes',
      `Account: ${email}`,
      `Generated: ${new Date().toISOString()}`,
      '',
      'Store these codes safely offline. Each code can be used ONCE if you lose access to Microsoft Authenticator:',
      '',
      ...recoveryCodes.map((c, idx) => `${idx + 1}. ${c}`),
    ].join('\n');

    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'SPASHTA-Recovery-Codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  // RECOVERY PATH A: Single-Use Recovery Code Login
  const handleRecoveryCodeLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setErrorMessage('Please enter your registered email address.');
      return;
    }
    if (recoveryCodeInput.trim().length < 8) {
      setErrorMessage('Please enter a valid one-time recovery code.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/totp/recover-with-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: cleanEmail,
          recoveryCode: recoveryCodeInput.trim(),
        }),
      });

      const data = await safeParseResponse(res);
      if (!res.ok) {
        setIsLoading(false);
        setErrorMessage(data.error || 'Invalid email or recovery code.');
        return;
      }

      await completeTotpSession(data.customToken);
      setIsLoading(false);
    } catch (err) {
      setIsLoading(false);
      setErrorMessage(err instanceof Error ? err.message : 'Unable to recover account.');
    }
  };

  // RECOVERY PATH B: Verified Email + Password Lost-Device Re-enrollment
  const handleLostDevicePasswordVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();

    const cleanEmail = email.trim().toLowerCase();
    if (!cleanEmail || !password) {
      setErrorMessage('Enter both your registered email and password.');
      return;
    }

    setIsLoading(true);
    try {
      const authResult = await signInWithPasswordForRecovery(cleanEmail, password);
      if (!authResult.emailVerified) {
        setIsLoading(false);
        setErrorMessage('Your email is not verified yet. Please click the verification link in your inbox first.');
        setStep('verify_email');
        return;
      }

      await startTotpEnrollmentCeremony(authResult.idToken, {
        reenroll: true,
        isLegacyMigration: false,
        emailOverride: cleanEmail,
      });
    } catch (err: any) {
      setIsLoading(false);
      setErrorMessage(
        err?.message?.includes('invalid-credential') || err?.code === 'auth/invalid-credential'
          ? 'Incorrect email or password. Use "Send Password Reset Link" if you need to reset via your inbox.'
          : err instanceof Error
          ? err.message
          : 'Unable to verify credentials.'
      );
    }
  };

  // LEGACY MIGRATION PATH A: Google Sign-In Verification inside dedicated migration wizard
  const handleLegacyGoogleMigration = async () => {
    clearFeedback();
    setIsLoading(true);
    try {
      const outcome = await signInWithGoogleForMigration();
      const checkRes = await fetch('/api/auth/migration/google-verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${outcome.idToken}`,
        },
      });
      const checkData = await safeParseResponse(checkRes);

      if (!checkRes.ok) {
        setIsLoading(false);
        setAuthFlowLocked(false);
        setErrorMessage(checkData.error || 'Account cannot use Google migration.');
        return;
      }

      setFullName(outcome.displayName || 'Traveler');
      await startTotpEnrollmentCeremony(outcome.idToken, {
        reenroll: false,
        isLegacyMigration: true,
        emailOverride: outcome.email,
      });
    } catch (err) {
      setIsLoading(false);
      setAuthFlowLocked(false);
      setErrorMessage(err instanceof Error ? err.message : 'Google migration verification cancelled.');
    }
  };

  // LEGACY MIGRATION PATH B: Existing Email OTP Users (only if un-migrated)
  const handleSendLegacyMigrationOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();
    const cleanEmail = migrationEmail.trim().toLowerCase();
    if (!cleanEmail || !cleanEmail.includes('@')) {
      setErrorMessage('Enter your existing SPASHTA account email address.');
      return;
    }

    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/migration/otp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: cleanEmail }),
      });
      const data = await safeParseResponse(res);
      setIsLoading(false);
      if (!res.ok) {
        setErrorMessage(data.error || 'Could not start migration verification.');
        return;
      }
      setMigrationOtpSent(true);
      setSuccessMessage('One-time migration code sent to your email.');
    } catch {
      setIsLoading(false);
      setErrorMessage('Unable to reach migration server.');
    }
  };

  const handleVerifyLegacyMigrationOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    clearFeedback();
    setIsLoading(true);
    try {
      const res = await fetch('/api/auth/migration/otp/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: migrationEmail.trim().toLowerCase(),
          code: migrationOtpCode.trim(),
        }),
      });
      const data = await safeParseResponse(res);
      if (!res.ok) {
        setIsLoading(false);
        setErrorMessage(data.error || 'Invalid migration verification code.');
        return;
      }

      // Temporarily authenticate into existing Firebase UID strictly under migration lock to enroll TOTP
      const idToken = await signInWithMigrationToken(data.customToken);

      await startTotpEnrollmentCeremony(idToken, {
        reenroll: false,
        isLegacyMigration: true,
        emailOverride: migrationEmail.trim().toLowerCase(),
      });
    } catch {
      setIsLoading(false);
      setAuthFlowLocked(false);
      setErrorMessage('Could not verify migration code.');
    }
  };

  const formatTimer = (secs: number) => {
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-[#FFFDF9] via-[#FFF0D9]/50 to-[#EDF4FF] text-[#292B42] flex flex-col justify-center items-center p-4 sm:p-6 md:p-10 relative overflow-hidden selection:bg-[#FFE39A] selection:text-[#292B42]">
      {/* Background Ambience */}
      <div className="absolute inset-0 pointer-events-none select-none z-0">
        <div className="absolute top-10 left-12 w-64 h-64 bg-[#FFE39A]/35 rounded-full blur-3xl pointer-events-none animate-pulse-glow" />
        <div className="absolute top-28 right-16 w-80 h-80 bg-[#C9B8F2]/25 rounded-full blur-3xl pointer-events-none animate-float-slow" />
        <div className="absolute bottom-16 left-1/3 w-96 h-96 bg-[#A9D8F5]/30 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute top-12 left-1/4 text-2xl animate-float-slow opacity-60">✨</div>
        <div className="absolute top-36 right-1/4 text-xl animate-drift opacity-60">⭐</div>
        <div className="absolute bottom-24 right-1/3 text-2xl animate-pulse-glow opacity-50">✨</div>
      </div>

      {/* Main Storybook Card */}
      <div className="w-full max-w-xl bg-white/95 backdrop-blur-2xl border-2 border-[#FFE39A] rounded-3xl p-6 sm:p-10 shadow-[0_20px_60px_rgba(41,43,66,0.08)] relative z-10">
        {/* Brand Crest & Mascot */}
        <div className="text-center mb-6">
          <SpashtaMascot
            mood="welcoming"
            size="lg"
            showSpeechBubble={true}
            speechText={
              step === 'totp_enroll'
                ? 'Scan the QR code in Microsoft Authenticator to protect your sanctuary!'
                : authTab === 'login'
                ? "Welcome back! Open Microsoft Authenticator and enter your 6-digit code."
                : "Welcome! I'm Spashy. Let's secure your sanctuary together."
            }
          />
          <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-[#FFE39A] border border-[#F5C754] text-[#7A5B0B] text-xs font-black uppercase tracking-wider mt-3 shadow-sm">
            <Sparkles className="w-3.5 h-3.5 text-[#F5C754]" />
            <span>Personal Clarity Sanctuary</span>
          </div>
          <h1 className="text-3xl sm:text-4xl font-black font-display text-[#292B42] mt-2 tracking-tight">
            Welcome to <span className="text-[#966E0C]">SPASHTA</span>
          </h1>
          <p className="text-[#525672] text-sm sm:text-base mt-1.5 font-medium max-w-md mx-auto leading-relaxed">
            "A little clarity. A world of possibilities."
          </p>
        </div>

        {/* Existing active user quick return banner */}
        {user && (
          <div className="mb-6 p-4 rounded-2xl bg-[#FFF0D9] border-2 border-[#FFE39A] flex items-center justify-between shadow-sm">
            <div>
              <div className="text-xs text-[#7A5B0B] font-semibold">Welcome back, traveler</div>
              <div className="text-sm font-black text-[#292B42]">{user.fullName}</div>
            </div>
            <button
              onClick={() => navigateTo('dashboard')}
              className="px-4 py-2 bg-gradient-to-r from-[#FFE39A] to-[#F5C754] text-[#292B42] rounded-xl text-xs font-black hover:scale-105 transition shadow-md cursor-pointer border border-[#F5C754]"
            >
              Resume Journey →
            </button>
          </div>
        )}

        {/* Server Firebase Admin / Encryption Readiness Notice (Never Bypasses) */}
        {serverStatus && serverStatus.ready === false && (
          <div className="mb-6 p-4 rounded-2xl bg-amber-50 border-2 border-amber-300 text-amber-950 text-xs space-y-1.5 shadow-sm">
            <div className="flex items-center gap-2 font-black uppercase tracking-wider text-amber-800">
              <AlertCircle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Backend Firebase Admin Configuration Required</span>
            </div>
            <p className="leading-relaxed font-medium text-amber-900">
              {serverStatus.blockerMessage ||
                'Add valid FIREBASE_CLIENT_EMAIL, FIREBASE_PRIVATE_KEY, and TOTP_ENCRYPTION_KEY to .env before Authenticator sessions can be issued.'}
            </p>
          </div>
        )}

        {/* Feedback Alerts */}
        {errorMessage && (
          <div className="mb-6 p-4 rounded-2xl bg-rose-50 border-2 border-rose-300 text-rose-900 text-xs sm:text-sm flex items-start gap-2.5 shadow-sm">
            <AlertCircle className="w-5 h-5 shrink-0 text-rose-600 mt-0.5" />
            <span className="font-semibold leading-relaxed">{errorMessage}</span>
          </div>
        )}

        {successMessage && (
          <div className="mb-6 p-4 rounded-2xl bg-emerald-50 border-2 border-emerald-300 text-emerald-900 text-xs sm:text-sm flex items-start gap-2.5 shadow-sm">
            <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-600 mt-0.5" />
            <span className="font-semibold leading-relaxed">{successMessage}</span>
          </div>
        )}

        {/* MAIN STEP: LOG IN OR REGISTER */}
        {step === 'details' && (
          <div className="space-y-5">
            {/* Login / Sign Up Switch */}
            <div className="grid grid-cols-2 bg-[#FFF0D9] p-1.5 rounded-2xl border-2 border-[#FFE39A] gap-1 shadow-inner">
              <button
                type="button"
                onClick={() => {
                  setAuthTab('login');
                  clearFeedback();
                }}
                className={`py-2.5 px-4 rounded-xl text-xs font-black transition flex items-center justify-center gap-2 cursor-pointer ${
                  authTab === 'login'
                    ? 'bg-white text-[#292B42] shadow-sm border border-[#FFE39A]'
                    : 'text-[#525672] hover:text-[#292B42]'
                }`}
              >
                <LogIn className="w-4 h-4 text-[#7A5B0B]" />
                <span>Log In</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setAuthTab('signup');
                  clearFeedback();
                }}
                className={`py-2.5 px-4 rounded-xl text-xs font-black transition flex items-center justify-center gap-2 cursor-pointer ${
                  authTab === 'signup'
                    ? 'bg-white text-[#292B42] shadow-sm border border-[#FFE39A]'
                    : 'text-[#525672] hover:text-[#292B42]'
                }`}
              >
                <UserPlus className="w-4 h-4 text-[#7A5B0B]" />
                <span>Register</span>
              </button>
            </div>

            {/* EXISTING USER LOGIN — MICROSOFT AUTHENTICATOR ONLY */}
            {authTab === 'login' && (
              <form onSubmit={handleTotpLogin} className="space-y-4">
                <div className="p-3.5 rounded-2xl bg-[#FFFDF9] border border-[#FFE39A] flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-[#FFF0D9] border border-[#FFE39A] flex items-center justify-center shrink-0">
                    <Smartphone className="w-5 h-5 text-[#7A5B0B]" />
                  </div>
                  <p className="text-xs text-[#525672] font-medium leading-snug">
                    Open <strong className="text-[#292B42]">Microsoft Authenticator</strong> on your phone and enter your current 6-digit verification code.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                    Registered Email
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-[#7A5B0B] absolute left-3.5 top-3.5" />
                    <input
                      type="email"
                      required
                      placeholder="your.email@example.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="w-full pl-10 pr-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] placeholder-[#8C90A8] text-sm focus:outline-none focus:ring-2 focus:ring-[#FFE39A] font-medium"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                    6-Digit Authenticator Code
                  </label>
                  <input
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    required
                    maxLength={6}
                    placeholder="• • • • • •"
                    value={totpCode}
                    onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                    className="w-full py-3.5 text-center tracking-[0.5em] font-mono text-xl font-black bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] focus:outline-none focus:border-[#F5C754] shadow-inner"
                  />
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-[#FFE39A] via-[#FFD770] to-[#F5C754] text-[#292B42] font-black text-sm tracking-wide shadow-md hover:shadow-xl hover:scale-102 active:scale-98 transition flex items-center justify-center gap-2 cursor-pointer border border-[#F5C754]"
                >
                  {isLoading ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <span>Verify and Log In</span>
                      <ArrowRight className="w-4 h-4 stroke-[3]" />
                    </>
                  )}
                </button>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 text-xs text-[#525672] font-semibold">
                  <button
                    type="button"
                    onClick={() => {
                      clearFeedback();
                      setStep('recovery_code_login');
                    }}
                    className="text-[#7A5B0B] hover:underline cursor-pointer flex items-center gap-1"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>Use Recovery Code</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      clearFeedback();
                      setStep('lost_device_recovery');
                    }}
                    className="text-[#525672] hover:text-[#292B42] hover:underline cursor-pointer"
                  >
                    Lost phone / Re-enroll device?
                  </button>
                </div>
              </form>
            )}

            {/* NEW USER REGISTRATION — EMAIL + PASSWORD + VERIFICATION -> AUTHENTICATOR */}
            {authTab === 'signup' && (
              <form onSubmit={handleSignupSubmit} className="space-y-4">
                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                    Full Name
                  </label>
                  <div className="relative">
                    <User className="w-4 h-4 text-[#7A5B0B] absolute left-3.5 top-3.5" />
                    <input
                      type="text"
                      required
                      placeholder="e.g. Jyothika"
                      value={fullName}
                      onChange={(e) => setFullName(e.target.value)}
                      className="w-full pl-10 pr-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] placeholder-[#8C90A8] text-sm focus:outline-none focus:ring-2 focus:ring-[#FFE39A] font-medium"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                    Age
                  </label>
                  <div className="relative">
                    <Calendar className="w-4 h-4 text-[#7A5B0B] absolute left-3.5 top-3.5" />
                    <input
                      type="number"
                      min="10"
                      max="115"
                      required
                      value={age}
                      onChange={(e) => setAge(e.target.value === '' ? '' : parseInt(e.target.value, 10))}
                      className="w-full pl-10 pr-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] text-sm focus:outline-none focus:ring-2 focus:ring-[#FFE39A] font-medium"
                    />
                  </div>
                </div>

                {isMinor && (
                  <div className="p-4 rounded-2xl bg-[#FFF0D9] border-2 border-[#FFE39A] space-y-3 animate-fadeIn">
                    <div className="flex items-center gap-2 text-[#7A5B0B] font-black text-xs uppercase tracking-wider">
                      <Shield className="w-4 h-4 text-[#F5C754]" />
                      Minor Safety &amp; Guardian Consent
                    </div>
                    <p className="text-xs text-[#525672] leading-relaxed font-medium">
                      SPASHTA protects under-18 travelers with wholesome reflection rules. Soulmate Mode is strictly disabled.
                    </p>
                    <div>
                      <label className="block text-[11px] font-bold text-[#292B42] mb-1">
                        Parent or Legal Guardian Email
                      </label>
                      <input
                        type="email"
                        required
                        placeholder="parent@domain.com"
                        value={guardianEmail}
                        onChange={(e) => setGuardianEmail(e.target.value)}
                        className="w-full px-3.5 py-2.5 bg-white border-2 border-[#FFE39A] rounded-xl text-[#292B42] text-xs focus:ring-2 focus:ring-[#FFE39A]"
                      />
                    </div>
                    <label className="flex items-start gap-2.5 text-xs text-[#525672] cursor-pointer pt-1 font-medium">
                      <input
                        type="checkbox"
                        checked={guardianConsentGiven}
                        onChange={(e) => setGuardianConsentGiven(e.target.checked)}
                        className="mt-0.5 rounded accent-[#F5C754] w-4 h-4"
                      />
                      <span>
                        I confirm my parent or legal guardian approves my registration and Authenticator setup.
                      </span>
                    </label>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                    Email Address
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-[#7A5B0B] absolute left-3.5 top-3.5" />
                    <input
                      type="email"
                      required
                      placeholder="your.email@example.com"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      className="w-full pl-10 pr-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] placeholder-[#8C90A8] text-sm focus:outline-none focus:ring-2 focus:ring-[#FFE39A] font-medium"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                      Account Password
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-[#7A5B0B] absolute left-3.5 top-3.5" />
                      <input
                        type="password"
                        required
                        minLength={8}
                        placeholder="Min 8 chars"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="w-full pl-10 pr-3 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] text-sm focus:outline-none focus:ring-2 focus:ring-[#FFE39A]"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                      Confirm Password
                    </label>
                    <div className="relative">
                      <Lock className="w-4 h-4 text-[#7A5B0B] absolute left-3.5 top-3.5" />
                      <input
                        type="password"
                        required
                        minLength={8}
                        placeholder="Repeat password"
                        value={confirmPassword}
                        onChange={(e) => setConfirmPassword(e.target.value)}
                        className="w-full pl-10 pr-3 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] text-sm focus:outline-none focus:ring-2 focus:ring-[#FFE39A]"
                      />
                    </div>
                  </div>
                </div>

                <p className="text-[11px] text-[#525672] font-medium leading-relaxed">
                  Used strictly to verify email ownership during setup and recovery. Daily logins use Microsoft Authenticator.
                </p>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-[#FFE39A] via-[#FFD770] to-[#F5C754] text-[#292B42] font-black text-sm tracking-wide shadow-md hover:shadow-xl hover:scale-102 active:scale-98 transition flex items-center justify-center gap-2 cursor-pointer border border-[#F5C754]"
                >
                  {isLoading ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <span>Register &amp; Verify Email</span>
                      <ArrowRight className="w-4 h-4 stroke-[3]" />
                    </>
                  )}
                </button>
              </form>
            )}

            {/* Discrete One-Time Legacy Migration Link */}
            <div className="pt-3 border-t border-[#FFE39A]/80 text-center">
              <button
                type="button"
                onClick={() => {
                  clearFeedback();
                  setStep('legacy_migration');
                }}
                className="text-[11px] font-bold text-[#7A5B0B] hover:underline cursor-pointer"
              >
                Existing Google or Email OTP user? Complete one-time Authenticator upgrade →
              </button>
            </div>
          </div>
        )}

        {/* STEP 2 (NEW USER): VERIFY FIREBASE EMAIL LINK */}
        {step === 'verify_email' && (
          <div className="space-y-5 text-center animate-fadeIn">
            <div className="w-14 h-14 bg-[#FFF0D9] border-2 border-[#FFE39A] rounded-3xl mx-auto flex items-center justify-center">
              <Mail className="w-7 h-7 text-[#7A5B0B]" />
            </div>
            <div>
              <h2 className="text-xl font-black font-display text-[#292B42]">Verify Your Email Ownership</h2>
              <p className="text-xs text-[#525672] mt-1.5 max-w-sm mx-auto leading-relaxed font-medium">
                We sent a verification link to <strong className="text-[#292B42]">{email}</strong>. Open your inbox, click the link, then press the button below to generate your Microsoft Authenticator QR code.
              </p>
            </div>

            <button
              type="button"
              onClick={handleConfirmEmailVerified}
              disabled={isLoading}
              className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-[#FFE39A] to-[#F5C754] text-[#292B42] font-black text-sm shadow-md hover:scale-102 transition flex items-center justify-center gap-2 cursor-pointer border border-[#F5C754]"
            >
              {isLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : "I've Verified My Email — Set Up Authenticator →"}
            </button>

            <div className="flex items-center justify-between text-xs pt-2 border-t border-[#FFE39A]">
              <button
                type="button"
                onClick={resetToMainAuth}
                className="text-[#525672] hover:text-[#292B42] underline font-bold cursor-pointer"
              >
                Back
              </button>
              <button
                type="button"
                disabled={isLoading}
                onClick={async () => {
                  clearFeedback();
                  try {
                    await resendEmailVerificationLink();
                    setSuccessMessage('Verification link re-sent to your email inbox.');
                  } catch (e: any) {
                    setErrorMessage(e?.message || 'Please wait a moment before requesting another link.');
                  }
                }}
                className="text-[#7A5B0B] font-black hover:underline cursor-pointer"
              >
                Re-send verification link
              </button>
            </div>
          </div>
        )}

        {/* STEP 3: MICROSOFT AUTHENTICATOR QR ENROLLMENT */}
        {step === 'totp_enroll' && (
          <div className="space-y-5 animate-fadeIn">
            <div className="text-center">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-[#FFF0D9] border border-[#FFE39A] text-[11px] font-black text-[#7A5B0B] mb-2">
                <QrCode className="w-3.5 h-3.5" />
                <span>
                  {isLegacyMigrationFlow
                    ? 'Upgrade to Microsoft Authenticator'
                    : isReenrollFlow
                    ? 'Re-link Microsoft Authenticator'
                    : 'Set Up Microsoft Authenticator'}
                </span>
                {enrollSecondsLeft > 0 && (
                  <span className="ml-1 text-[#292B42]">• Expires in {formatTimer(enrollSecondsLeft)}</span>
                )}
              </div>
              <h2 className="text-xl font-black font-display text-[#292B42]">Scan With Microsoft Authenticator</h2>
              <p className="text-xs text-[#525672] mt-1 font-medium leading-relaxed">
                Open <strong>Microsoft Authenticator</strong> → Tap <strong>+ (Add account)</strong> → Choose{' '}
                <strong>Other account (Google, Facebook, etc.)</strong> → Scan this QR code.
              </p>
            </div>

            {qrCodeDataUrl && (
              <div className="flex flex-col items-center">
                <div className="p-4 bg-white border-2 border-[#FFE39A] rounded-3xl shadow-md">
                  <img
                    src={qrCodeDataUrl}
                    alt="Microsoft Authenticator Setup QR Code"
                    className="w-48 h-48 rounded-xl"
                  />
                </div>
                {manualEntryKey && (
                  <div className="mt-2 text-center">
                    <button
                      type="button"
                      onClick={() => setShowManualKey((s) => !s)}
                      className="text-[11px] font-bold text-[#7A5B0B] hover:underline cursor-pointer"
                    >
                      {showManualKey ? 'Hide manual setup key' : "Can't scan camera QR? Show manual setup key"}
                    </button>
                    {showManualKey && (
                      <div className="mt-1.5 px-3 py-1.5 rounded-xl bg-[#FFF9EE] border border-[#FFE39A] font-mono text-[11px] font-bold text-[#292B42] select-all">
                        {manualEntryKey}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <form onSubmit={handleVerifySetupCode} className="space-y-4">
              <div>
                <label className="block text-center text-xs font-black uppercase tracking-wider text-[#292B42] mb-2">
                  Enter Current 6-Digit Setup Code
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                  maxLength={6}
                  placeholder="• • • • • •"
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, ''))}
                  className="w-full py-3.5 text-center tracking-[0.5em] font-mono text-2xl font-black bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-[#292B42] focus:outline-none focus:border-[#F5C754] shadow-inner"
                />
              </div>

              <button
                type="submit"
                disabled={isLoading || totpCode.length !== 6}
                className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-[#FFE39A] via-[#FFD770] to-[#F5C754] text-[#292B42] font-black text-sm tracking-wide shadow-md hover:scale-102 disabled:opacity-40 transition flex items-center justify-center gap-2 cursor-pointer border border-[#F5C754]"
              >
                {isLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : 'Verify Setup Code & Activate'}
              </button>

              <div className="text-center">
                <button
                  type="button"
                  onClick={async () => {
                    if (activeIdToken) {
                      await fetch('/api/auth/totp/enroll/cancel', {
                        method: 'POST',
                        headers: { Authorization: `Bearer ${activeIdToken}` },
                      }).catch(() => {});
                    }
                    resetToMainAuth();
                  }}
                  className="text-xs text-[#525672] hover:text-[#292B42] underline font-bold cursor-pointer"
                >
                  Cancel Enrollment
                </button>
              </div>
            </form>
          </div>
        )}

        {/* STEP 4: MANDATORY ONE-TIME RECOVERY CODES */}
        {step === 'recovery_codes' && (
          <div className="space-y-5 animate-fadeIn">
            <div className="text-center">
              <div className="w-12 h-12 bg-[#FFF0D9] border-2 border-[#FFE39A] rounded-2xl mx-auto flex items-center justify-center mb-2">
                <KeyRound className="w-6 h-6 text-[#7A5B0B]" />
              </div>
              <h2 className="text-xl font-black font-display text-[#292B42]">Save Your Recovery Codes</h2>
              <p className="text-xs text-[#525672] mt-1 font-medium leading-relaxed">
                Each code works <strong>once</strong> to recover access if you lose your phone. They will not be shown again.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 p-4 rounded-2xl bg-[#FFFDF9] border-2 border-[#FFE39A] font-mono text-xs font-black text-[#292B42] text-center">
              {recoveryCodes.map((code, i) => (
                <div key={i} className="py-1.5 px-2 rounded-lg bg-[#FFF0D9]/60 border border-[#FFE39A]/80">
                  {code}
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={handleCopyRecoveryCodes}
                className="py-2.5 px-3 rounded-xl bg-white hover:bg-[#FFF9EE] border-2 border-[#FFE39A] text-xs font-black text-[#292B42] flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Copy className="w-3.5 h-3.5 text-[#7A5B0B]" />
                <span>{copiedCodes ? 'Copied!' : 'Copy Codes'}</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadRecoveryCodes}
                className="py-2.5 px-3 rounded-xl bg-white hover:bg-[#FFF9EE] border-2 border-[#FFE39A] text-xs font-black text-[#292B42] flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-[#7A5B0B]" />
                <span>Download .TXT</span>
              </button>
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-2xl bg-[#FFF0D9]/70 border border-[#FFE39A] text-xs text-[#292B42] font-semibold cursor-pointer">
              <input
                type="checkbox"
                checked={savedCodesConfirmed}
                onChange={(e) => setSavedCodesConfirmed(e.target.checked)}
                className="mt-0.5 rounded accent-[#F5C754] w-4 h-4 shrink-0"
              />
              <span>I have stored these recovery codes securely and understand each code is single-use.</span>
            </label>

            <button
              type="button"
              disabled={isLoading || !savedCodesConfirmed}
              onClick={handleFinishWithSavedRecoveryCodes}
              className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-[#FFE39A] via-[#FFD770] to-[#F5C754] text-[#292B42] font-black text-sm shadow-md hover:scale-102 disabled:opacity-40 transition flex items-center justify-center gap-2 cursor-pointer border border-[#F5C754]"
            >
              {isLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : 'Confirm & Enter Sanctuary →'}
            </button>
          </div>
        )}

        {/* RECOVERY CODE LOGIN */}
        {step === 'recovery_code_login' && (
          <form onSubmit={handleRecoveryCodeLogin} className="space-y-4 animate-fadeIn">
            <button
              type="button"
              onClick={resetToMainAuth}
              className="text-xs font-bold text-[#7A5B0B] hover:underline flex items-center gap-1 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back to Authenticator Login
            </button>

            <div>
              <h2 className="text-xl font-black font-display text-[#292B42]">Log In With Recovery Code</h2>
              <p className="text-xs text-[#525672] mt-1 font-medium">
                Enter your registered email and one unused 12-character recovery code.
              </p>
            </div>

            <div>
              <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                Registered Email
              </label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="your.email@example.com"
                className="w-full px-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-[#FFE39A]"
              />
            </div>

            <div>
              <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                One-Time Recovery Code
              </label>
              <input
                type="text"
                required
                value={recoveryCodeInput}
                onChange={(e) => setRecoveryCodeInput(e.target.value.toUpperCase())}
                placeholder="XXXX-XXXX-XXXX"
                className="w-full px-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl font-mono text-base font-black text-center tracking-wider focus:outline-none focus:border-[#F5C754]"
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-[#FFE39A] to-[#F5C754] text-[#292B42] font-black text-sm shadow-md hover:scale-102 transition flex items-center justify-center gap-2 cursor-pointer border border-[#F5C754]"
            >
              {isLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : 'Verify Recovery Code & Log In'}
            </button>
          </form>
        )}

        {/* LOST DEVICE RECOVERY (Verified Email + Password -> Re-enroll QR) */}
        {step === 'lost_device_recovery' && (
          <form onSubmit={handleLostDevicePasswordVerify} className="space-y-4 animate-fadeIn">
            <button
              type="button"
              onClick={resetToMainAuth}
              className="text-xs font-bold text-[#7A5B0B] hover:underline flex items-center gap-1 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back to Authenticator Login
            </button>

            <div>
              <h2 className="text-xl font-black font-display text-[#292B42]">Lost Authenticator Device Recovery</h2>
              <p className="text-xs text-[#525672] mt-1 font-medium leading-relaxed">
                Prove ownership using your verified email and account password (or reset your password via Firebase email link) to link a new Microsoft Authenticator device.
              </p>
            </div>

            <div>
              <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                Registered Email
              </label>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="your.email@example.com"
                className="w-full px-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-sm font-medium"
              />
            </div>

            <div>
              <label className="block text-xs font-black uppercase tracking-wider text-[#292B42] mb-1.5">
                Account Password
              </label>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Enter your password"
                className="w-full px-4 py-3 bg-[#FFFDF9] border-2 border-[#FFE39A] rounded-2xl text-sm font-medium"
              />
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full py-3.5 px-6 rounded-2xl bg-gradient-to-r from-[#FFE39A] to-[#F5C754] text-[#292B42] font-black text-sm shadow-md hover:scale-102 transition flex items-center justify-center gap-2 cursor-pointer border border-[#F5C754]"
            >
              {isLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : 'Verify Ownership & Re-link Authenticator'}
            </button>

            <div className="text-center pt-1">
              <button
                type="button"
                disabled={isLoading}
                onClick={async () => {
                  clearFeedback();
                  if (!email.trim().includes('@')) {
                    setErrorMessage('Enter your registered email first to receive a password reset link.');
                    return;
                  }
                  try {
                    await sendRecoveryPasswordReset(email.trim());
                    setSuccessMessage('Password reset email requested. Check your inbox (if an email/password account exists).');
                  } catch (e: any) {
                    setErrorMessage(e?.message || 'Unable to send reset email.');
                  }
                }}
                className="text-xs font-bold text-[#7A5B0B] hover:underline cursor-pointer"
              >
                Forgot password? Send Firebase email reset link
              </button>
            </div>
          </form>
        )}

        {/* TEMPORARY SAFE MIGRATION FOR EXISTING GOOGLE / EMAIL OTP USERS */}
        {step === 'legacy_migration' && (
          <div className="space-y-5 animate-fadeIn">
            <button
              type="button"
              onClick={resetToMainAuth}
              className="text-xs font-bold text-[#7A5B0B] hover:underline flex items-center gap-1 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" /> Back to Authenticator Login
            </button>

            <div>
              <h2 className="text-xl font-black font-display text-[#292B42]">
                Upgrade Existing Account to Microsoft Authenticator
              </h2>
              <p className="text-xs text-[#525672] mt-1 font-medium leading-relaxed">
                This one-time upgrade verifies ownership of your existing SPASHTA account while preserving your Firebase UID, Clarity Bricks, mood history, and My City. Once upgraded, legacy login methods are disabled for your account.
              </p>
            </div>

            {/* Existing Google Users */}
            <div className="p-4 rounded-2xl bg-[#FFFDF9] border-2 border-[#FFE39A] space-y-3">
              <div className="text-xs font-black uppercase tracking-wider text-[#292B42]">
                Option 1: Existing Google Sign-In Account
              </div>
              <button
                type="button"
                disabled={isLoading}
                onClick={handleLegacyGoogleMigration}
                className="w-full py-3 px-4 rounded-xl bg-white hover:bg-[#FFF9EE] border-2 border-[#FFE39A] text-xs font-black text-[#292B42] flex items-center justify-center gap-2 cursor-pointer"
              >
                {isLoading ? <RefreshCw className="w-4 h-4 animate-spin" /> : <span>Verify Google Account &amp; Enroll Authenticator</span>}
              </button>
            </div>

            {/* Existing Email OTP Users */}
            <div className="p-4 rounded-2xl bg-[#FFFDF9] border-2 border-[#FFE39A] space-y-3">
              <div className="text-xs font-black uppercase tracking-wider text-[#292B42]">
                Option 2: Existing Email OTP Account
              </div>
              {!migrationOtpSent ? (
                <form onSubmit={handleSendLegacyMigrationOtp} className="space-y-2.5">
                  <input
                    type="email"
                    required
                    value={migrationEmail}
                    onChange={(e) => setMigrationEmail(e.target.value)}
                    placeholder="Existing registered email"
                    className="w-full px-3.5 py-2.5 bg-white border-2 border-[#FFE39A] rounded-xl text-xs font-medium"
                  />
                  <button
                    type="submit"
                    disabled={isLoading}
                    className="w-full py-2.5 px-4 rounded-xl bg-[#FFF0D9] hover:bg-[#FFE39A] border border-[#F5C754] text-xs font-black text-[#292B42] cursor-pointer"
                  >
                    Send One-Time Migration Code
                  </button>
                </form>
              ) : (
                <form onSubmit={handleVerifyLegacyMigrationOtp} className="space-y-2.5">
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={6}
                    required
                    value={migrationOtpCode}
                    onChange={(e) => setMigrationOtpCode(e.target.value.replace(/\D/g, ''))}
                    placeholder="6-digit migration code"
                    className="w-full py-2.5 text-center font-mono text-lg font-black bg-white border-2 border-[#FFE39A] rounded-xl"
                  />
                  <button
                    type="submit"
                    disabled={isLoading || migrationOtpCode.length !== 6}
                    className="w-full py-2.5 px-4 rounded-xl bg-gradient-to-r from-[#FFE39A] to-[#F5C754] border border-[#F5C754] text-xs font-black text-[#292B42] cursor-pointer"
                  >
                    Verify &amp; Proceed to Authenticator QR Setup
                  </button>
                </form>
              )}
            </div>
          </div>
        )}

        {/* Disclaimer Notice */}
        <div className="mt-8 pt-6 border-t border-[#FFE39A] text-center">
          <div className="inline-flex items-center gap-1.5 text-[11px] text-[#525672] font-medium">
            <Info className="w-3.5 h-3.5 text-[#F5C754]" />
            <span>Notice: SPASHTA is a mindful clarity companion, not a replacement for clinical therapy.</span>
          </div>
        </div>
      </div>
    </div>
  );
};
