import React, { useEffect, useState } from 'react';
import { BrandLogoIcon } from './icons/BrandLogoIcon';
import { UserPlusIcon } from './icons/UserPlusIcon';
import { EyeIcon } from './icons/EyeIcon';
import { EyeSlashIcon } from './icons/EyeSlashIcon';
import { XMarkIcon } from './icons/XMarkIcon';
import { validateSignupPassword } from '../utils/passwordPolicy';
import {
  SupportInquiryModal,
  type SubmitSupportInquiryPayload,
  type SubmitSupportInquiryResult,
} from './SupportInquiryModal';

type LoginMode = 'signin' | 'signup' | 'activate-pin' | 'forgot-request' | 'forgot-reset' | 'setup-admin';

interface LoginViewProps {
  onLogin: (usernameOrEmail: string, password: string) => Promise<{
    success: boolean;
    message?: string;
    requiresActivationPin?: boolean;
    username?: string;
    challengeToken?: string;
  }> | {
    success: boolean;
    message?: string;
    requiresActivationPin?: boolean;
    username?: string;
    challengeToken?: string;
  };
  onSignUp?: (username: string, email: string, password: string) => Promise<{ success: boolean; message: string }>;
  onActivateWithPin?: (
    usernameOrEmail: string,
    pin: string,
    challengeToken?: string
  ) => Promise<{ success: boolean; signedIn?: boolean; message: string }>;
  onRequestPasswordReset?: (usernameOrEmail: string) => Promise<{ success: boolean; message: string }>;
  onConfirmPasswordReset?: (params: {
    usernameOrEmail: string;
    pin: string;
    newPassword: string;
  }) => Promise<{ success: boolean; message: string }>;
  needsAdminSetup?: boolean;
  onSetupAdmin?: (params: { email: string; password: string }) => Promise<{ success: boolean; message?: string }>;
  activationNotice?: { type: 'success' | 'error'; message: string } | null;
  onDismissActivationNotice?: () => void;
  supportEmail?: string;
  onSubmitSupportInquiry?: (payload: SubmitSupportInquiryPayload) => Promise<SubmitSupportInquiryResult>;
}

export const LoginView: React.FC<LoginViewProps> = ({
  onLogin,
  onSignUp,
  onActivateWithPin,
  onRequestPasswordReset,
  onConfirmPasswordReset,
  needsAdminSetup = false,
  onSetupAdmin,
  activationNotice,
  onDismissActivationNotice,
  supportEmail = 'support@smartattend.plus',
  onSubmitSupportInquiry,
}) => {
  const [mode, setMode] = useState<LoginMode>(() => (needsAdminSetup ? 'setup-admin' : 'signin'));
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
  const [showSupportModal, setShowSupportModal] = useState(false);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [activationPin, setActivationPin] = useState('');
  const [challengeToken, setChallengeToken] = useState('');
  const [resetPin, setResetPin] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [resendCooldown, setResendCooldown] = useState(0);
  const [showUsername, setShowUsername] = useState(true);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [successMsg, setSuccessMsg] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  const isSignUp = mode === 'signup';
  const isActivatePin = mode === 'activate-pin';
  const isForgotRequest = mode === 'forgot-request';
  const isForgotReset = mode === 'forgot-reset';
  const isSetupAdmin = mode === 'setup-admin';
  const isForgotMode = isForgotRequest || isForgotReset;

  useEffect(() => {
    if (needsAdminSetup && mode === 'signin') {
      setMode('setup-admin');
      setUsername('admin');
      setError('');
    } else if (!needsAdminSetup && mode === 'setup-admin') {
      setMode('signin');
    }
  }, [needsAdminSetup, mode]);

  useEffect(() => {
    if (resendCooldown <= 0) return;
    const timer = window.setInterval(() => {
      setResendCooldown((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resendCooldown]);

  useEffect(() => {
    if (!showPrivacyModal) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setShowPrivacyModal(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showPrivacyModal]);

  const switchMode = (nextMode: LoginMode) => {
    setMode(nextMode);
    setError('');
    setSuccessMsg('');
    if (nextMode !== 'activate-pin') {
      setActivationPin('');
      setChallengeToken('');
    }
    if (nextMode !== 'forgot-reset') {
      setResetPin('');
      setConfirmPassword('');
    }
    if (nextMode === 'forgot-request' || nextMode === 'forgot-reset') {
      setPassword('');
    }
  };

  const handleResendResetPin = async () => {
    if (isSubmitting || resendCooldown > 0 || !onRequestPasswordReset) return;
    const cleanLookup = username.trim();
    if (!cleanLookup) {
      setError('Please enter your User Name or Email address.');
      return;
    }
    setError('');
    setSuccessMsg('');
    setIsSubmitting(true);
    try {
      const result = await onRequestPasswordReset(cleanLookup);
      if (result.success) {
        setResendCooldown(60);
        setSuccessMsg(result.message);
      } else {
        setError(result.message || 'Unable to resend reset PIN.');
      }
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setError('');
    setSuccessMsg('');
    if (onDismissActivationNotice) onDismissActivationNotice();

    if (isSignUp) {
      const cleanUser = username.trim();
      const cleanEmail = email.trim();
      if (!cleanUser || !cleanEmail || !password.trim()) {
        setError('Please enter User Name, Email Address, and Password.');
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        setError('Please enter a valid email address.');
        return;
      }
      const passwordCheck = validateSignupPassword(password);
      if (!passwordCheck.valid) {
        setError(passwordCheck.errorMessage || 'Password does not meet security requirements.');
        return;
      }
      if (onSignUp) {
        setIsSubmitting(true);
        try {
          const result = await onSignUp(cleanUser, cleanEmail, password);
          if (result.success) {
            setSuccessMsg(result.message);
            setMode('signin');
            setPassword('');
          } else {
            setError(result.message || 'Registration failed.');
          }
        } finally {
          setIsSubmitting(false);
        }
      }
    } else if (isActivatePin) {
      const cleanLookup = username.trim();
      const cleanPin = activationPin.replace(/\D/g, '').slice(0, 6);
      if (!cleanLookup || cleanPin.length !== 6) {
        setError('Enter the 6-digit Activation PIN emailed to you.');
        return;
      }
      if (onActivateWithPin) {
        setIsSubmitting(true);
        try {
          const result = await onActivateWithPin(cleanLookup, cleanPin, challengeToken || undefined);
          if (result.success) {
            if (!result.signedIn) {
              setSuccessMsg(result.message);
              setActivationPin('');
              setChallengeToken('');
              setMode('signin');
            }
          } else {
            setError(result.message || 'Invalid Activation PIN.');
          }
        } finally {
          setIsSubmitting(false);
        }
      }
    } else if (isForgotRequest) {
      const cleanLookup = username.trim();
      if (!cleanLookup) {
        setError('Please enter your User Name or Email address.');
        return;
      }
      if (onRequestPasswordReset) {
        setIsSubmitting(true);
        try {
          const result = await onRequestPasswordReset(cleanLookup);
          if (result.success) {
            setResetPin('');
            setPassword('');
            setConfirmPassword('');
            setResendCooldown(60);
            setMode('forgot-reset');
            setSuccessMsg(result.message);
          } else {
            setError(result.message || 'Unable to process password reset request.');
          }
        } finally {
          setIsSubmitting(false);
        }
      }
    } else if (isSetupAdmin) {
      const cleanEmail = email.trim();
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        setError('Please enter a valid administrator email address (or leave it blank).');
        return;
      }
      const passwordCheck = validateSignupPassword(password);
      if (!passwordCheck.valid) {
        setError(passwordCheck.errorMessage || 'Admin password does not meet security requirements.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Confirm Password does not match.');
        return;
      }
      if (onSetupAdmin) {
        setIsSubmitting(true);
        try {
          const result = await onSetupAdmin({ email: cleanEmail, password });
          if (!result.success) {
            setError(result.message || 'Could not initialize administrator account.');
          }
        } finally {
          setIsSubmitting(false);
        }
      }
    } else if (isForgotReset) {
      const cleanLookup = username.trim();
      const cleanPin = resetPin.replace(/\D/g, '').slice(0, 6);
      if (!cleanLookup || cleanPin.length !== 6) {
        setError('Enter your User Name or Email and the 6-digit Reset PIN.');
        return;
      }
      const passwordCheck = validateSignupPassword(password);
      if (!passwordCheck.valid) {
        setError(passwordCheck.errorMessage || 'New password does not meet security requirements.');
        return;
      }
      if (password !== confirmPassword) {
        setError('Confirm Password does not match your new password.');
        return;
      }
      if (onConfirmPasswordReset) {
        setIsSubmitting(true);
        try {
          const result = await onConfirmPasswordReset({
            usernameOrEmail: cleanLookup,
            pin: cleanPin,
            newPassword: password,
          });
          if (result.success) {
            setResetPin('');
            setPassword('');
            setConfirmPassword('');
            setResendCooldown(0);
            setMode('signin');
            setSuccessMsg(result.message);
          } else {
            setError(result.message || 'Could not reset password.');
          }
        } finally {
          setIsSubmitting(false);
        }
      }
    } else {
      setIsSubmitting(true);
      try {
        const result = await onLogin(username.trim(), password);
        if (!result.success) {
          if (result.requiresActivationPin) {
            if (result.username) setUsername(result.username);
            setChallengeToken(result.challengeToken || '');
            setMode('activate-pin');
            setSuccessMsg(result.message || 'Enter the 6-digit Activation PIN emailed to you.');
            setPassword('');
          } else {
            setError(result.message || 'Invalid User Name or Password.');
            setPassword('');
          }
        }
      } finally {
        setIsSubmitting(false);
      }
    }
  };

  const renderPasswordPolicyChecklist = (value: string) => {
    const { checks } = validateSignupPassword(value);
    const rules = [
      { ok: checks.minLength, label: '8+ characters' },
      { ok: checks.uppercase, label: 'Uppercase (A-Z)' },
      { ok: checks.lowercase, label: 'Lowercase (a-z)' },
      { ok: checks.number, label: 'Number (0-9)' },
      { ok: checks.symbol, label: 'Symbol (!@#$...)' },
    ];
    return (
      <div className="mt-2.5 grid grid-cols-2 gap-1.5 bg-gray-50 border border-gray-200 rounded-xl p-2.5">
        {rules.map((rule) => (
          <div
            key={rule.label}
            className={`flex items-center gap-1.5 text-[11px] font-semibold ${
              rule.ok ? 'text-emerald-700' : 'text-gray-600'
            }`}
          >
            <svg
              viewBox="0 0 16 16"
              fill="none"
              className={`w-3.5 h-3.5 shrink-0 ${rule.ok ? 'text-emerald-600' : 'text-gray-400'}`}
              aria-hidden="true"
            >
              {rule.ok ? (
                <path
                  d="M3.5 8.5L6.5 11.5L12.5 4.5"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              ) : (
                <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.6" />
              )}
            </svg>
            <span>{rule.label}</span>
          </div>
        ))}
      </div>
    );
  };

  const passwordMismatch = (isForgotReset || isSetupAdmin) && confirmPassword.length > 0 && password !== confirmPassword;

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-100 p-3 sm:p-4">
      <div className="bg-white p-6 sm:p-8 rounded-3xl shadow-xl w-full max-w-md border border-gray-200 animate-in fade-in zoom-in duration-300">
        <div className="flex flex-col items-center mb-6 text-center">
          <div
            className="flex items-center justify-center w-16 h-16 rounded-2xl shadow-lg mb-4 bg-gradient-to-br from-brand-primary to-brand-secondary text-white shadow-brand-primary/20"
            aria-hidden="true"
          >
            {isSignUp ? <UserPlusIcon className="w-9 h-9" /> : <BrandLogoIcon className="w-9 h-9" />}
          </div>
          <h1 className="text-2xl font-black text-gray-900 tracking-tight leading-none">
            {isSetupAdmin
              ? 'First-Run Admin Setup'
              : isSignUp
                ? 'Create Account'
                : isActivatePin
                  ? 'Activate Account'
                  : isForgotMode
                    ? 'Reset Password'
                    : 'Smart Attendance'}
          </h1>
          <p className="text-[11px] text-gray-500 font-bold uppercase tracking-[0.2em] mt-2">
            {isSetupAdmin
              ? 'Initialize Administrator Credentials'
              : isForgotMode
                ? 'Account Password Recovery'
                : 'Smart QR Attendance System'}
          </p>
        </div>

        {activationNotice && (
          <div
            className={`mb-5 p-3.5 rounded-2xl text-xs font-bold text-center border ${
              activationNotice.type === 'success'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : 'bg-red-50 text-red-700 border-red-200'
            }`}
            role="alert"
          >
            {activationNotice.message}
          </div>
        )}

        {!isForgotMode && !isActivatePin && !isSetupAdmin && (
          <div className="flex bg-gray-100 p-1.5 rounded-2xl mb-6">
            <button
              type="button"
              onClick={() => switchMode('signin')}
              className={`flex-1 py-2.5 text-xs font-bold rounded-xl transition-all ${mode === 'signin' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-900'}`}
            >
              Sign In
            </button>
            <button
              type="button"
              onClick={() => switchMode('signup')}
              className={`flex-1 py-2.5 text-xs font-bold rounded-xl transition-all ${mode === 'signup' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-900'}`}
            >
              Sign Up
            </button>
          </div>
        )}

        {isSetupAdmin && (
          <p className="mb-4 text-xs text-amber-900 leading-relaxed bg-amber-50 border border-amber-200 rounded-xl p-3 font-medium">
            No administrator password has been configured yet. Create a strong password for the built-in <strong>admin</strong> account to lock down this workspace.
          </p>
        )}

        {isForgotRequest && (
          <p className="mb-4 text-xs text-gray-600 leading-relaxed bg-gray-50 border border-gray-200 rounded-xl p-3">
            Enter your User Name or Email address to receive a 6-digit reset PIN (valid for 15 minutes). Admin resets use the Admin Notification Email from Settings when no personal email is set.
          </p>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          {!isSetupAdmin && (
            <div>
              <label htmlFor="login-username" className="block text-xs font-bold text-gray-600 uppercase tracking-wide mb-1.5 ml-1">
                {isSignUp ? 'User Name' : 'User Name or Email'}
              </label>
              <div className="relative">
                <input
                  id="login-username"
                  type={showUsername ? 'text' : 'password'}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  readOnly={isActivatePin}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  className={`block w-full border-2 border-gray-200 rounded-xl px-4 py-3 pr-12 outline-none focus:border-brand-primary transition-colors text-gray-900 font-bold placeholder-gray-300 text-sm ${isActivatePin ? 'bg-gray-50 text-gray-600 cursor-default' : ''}`}
                  placeholder={isSignUp ? 'Your Name' : 'Username or Email'}
                  autoFocus={!isActivatePin && !isForgotReset}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowUsername(!showUsername)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 focus:outline-none p-1"
                  title={showUsername ? 'Hide User Name' : 'Show User Name'}
                >
                  {showUsername ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />}
                </button>
              </div>
            </div>
          )}

          {(isSignUp || isSetupAdmin) && (
            <div>
              <label htmlFor="login-email" className="block text-xs font-bold text-gray-600 uppercase tracking-wide mb-1.5 ml-1">
                {isSetupAdmin ? 'Admin Recovery Email (Optional)' : 'Email Address'}
              </label>
              <input
                id="login-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="block w-full border-2 border-gray-200 rounded-xl px-4 py-3 outline-none focus:border-brand-primary transition-colors text-gray-900 font-bold placeholder-gray-300 text-sm"
                placeholder={isSetupAdmin ? 'admin@university.edu (optional)' : 'lecturer@university.edu'}
                required={isSignUp}
              />
            </div>
          )}

          {isActivatePin && (
            <div>
              <label htmlFor="activation-pin" className="block text-xs font-bold text-gray-600 uppercase tracking-wide mb-1.5 ml-1">
                6-Digit Activation PIN (from Email)
              </label>
              <input
                id="activation-pin"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={activationPin}
                onChange={(e) => setActivationPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                autoFocus
                className="block w-full border-2 border-indigo-200 bg-indigo-50/40 rounded-xl px-4 py-3 outline-none focus:border-brand-primary transition-colors text-gray-900 font-mono text-center text-2xl font-black tracking-[0.35em] placeholder-gray-300 tabular-nums"
                placeholder="••••••"
                required
              />
            </div>
          )}

          {isForgotReset && (
            <>
              <div>
                <label htmlFor="reset-pin" className="block text-xs font-bold text-gray-600 uppercase tracking-wide mb-1.5 ml-1">
                  6-Digit Reset PIN (from Email)
                </label>
                <input
                  id="reset-pin"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                  value={resetPin}
                  onChange={(e) => setResetPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  autoFocus
                  className="block w-full border-2 border-indigo-200 bg-indigo-50/40 rounded-xl px-4 py-3 outline-none focus:border-brand-primary transition-colors text-gray-900 font-mono text-center text-2xl font-black tracking-[0.35em] placeholder-gray-300 tabular-nums"
                  placeholder="••••••"
                  required
                />
              </div>

              <div>
                <label htmlFor="reset-new-password" className="block text-xs font-bold text-gray-600 uppercase tracking-wide mb-1.5 ml-1">
                  New Password
                </label>
                <div className="relative">
                  <input
                    id="reset-new-password"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="new-password"
                    minLength={8}
                    className="block w-full border-2 border-gray-200 rounded-xl px-4 py-3 pr-12 outline-none focus:border-brand-primary transition-colors text-gray-900 font-bold placeholder-gray-300 text-sm"
                    placeholder="Min 8 chars, upper, lower, number & symbol"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 focus:outline-none p-1"
                    title={showPassword ? 'Hide New Password' : 'Show New Password'}
                  >
                    {showPassword ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />}
                  </button>
                </div>
                {renderPasswordPolicyChecklist(password)}
              </div>

              <div>
                <label htmlFor="reset-confirm-password" className="block text-xs font-bold text-gray-600 uppercase tracking-wide mb-1.5 ml-1">
                  Confirm New Password
                </label>
                <div className="relative">
                  <input
                    id="reset-confirm-password"
                    type={showConfirmPassword ? 'text' : 'password'}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    autoComplete="new-password"
                    minLength={8}
                    className={`block w-full border-2 rounded-xl px-4 py-3 pr-12 outline-none transition-colors text-gray-900 font-bold placeholder-gray-300 text-sm ${
                      passwordMismatch ? 'border-red-300 focus:border-red-500' : 'border-gray-200 focus:border-brand-primary'
                    }`}
                    placeholder="Re-enter new password"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 focus:outline-none p-1"
                    title={showConfirmPassword ? 'Hide Confirm Password' : 'Show Confirm Password'}
                  >
                    {showConfirmPassword ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />}
                  </button>
                </div>
                {passwordMismatch && (
                  <p className="mt-1.5 ml-1 text-[11px] font-semibold text-red-600">
                    Passwords do not match.
                  </p>
                )}
              </div>
            </>
          )}

          {!isActivatePin && !isForgotMode && (
            <div>
              <div className="flex items-center justify-between mb-1.5 px-1">
                <label htmlFor="login-password" className="block text-xs font-bold text-gray-600 uppercase tracking-wide">
                  {isSetupAdmin ? 'Admin Password' : 'Password'}
                </label>
                {mode === 'signin' && (
                  <button
                    type="button"
                    onClick={() => switchMode('forgot-request')}
                    className="text-xs font-bold text-brand-primary hover:text-brand-secondary transition-colors focus:outline-none focus:underline"
                  >
                    Forgot Password?
                  </button>
                )}
              </div>
              <div className="relative">
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete={isSignUp || isSetupAdmin ? 'new-password' : 'current-password'}
                  minLength={isSignUp || isSetupAdmin ? 8 : undefined}
                  className="block w-full border-2 border-gray-200 rounded-xl px-4 py-3 pr-12 outline-none focus:border-brand-primary transition-colors text-gray-900 font-bold placeholder-gray-300 text-sm"
                  placeholder={isSignUp || isSetupAdmin ? 'Min 8 chars, upper, lower, number & symbol' : 'Password'}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 focus:outline-none p-1"
                  title={showPassword ? 'Hide Password' : 'Show Password'}
                >
                  {showPassword ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />}
                </button>
              </div>
              {(isSignUp || isSetupAdmin) && renderPasswordPolicyChecklist(password)}
            </div>
          )}

          {isSetupAdmin && (
            <div>
              <label htmlFor="setup-confirm-password" className="block text-xs font-bold text-gray-600 uppercase tracking-wide mb-1.5 ml-1">
                Confirm Admin Password
              </label>
              <div className="relative">
                <input
                  id="setup-confirm-password"
                  type={showConfirmPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  minLength={8}
                  className={`block w-full border-2 rounded-xl px-4 py-3 pr-12 outline-none transition-colors text-gray-900 font-bold placeholder-gray-300 text-sm ${
                    passwordMismatch ? 'border-red-300 focus:border-red-500' : 'border-gray-200 focus:border-brand-primary'
                  }`}
                  placeholder="Re-enter admin password"
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 focus:outline-none p-1"
                  title={showConfirmPassword ? 'Hide Confirm Password' : 'Show Confirm Password'}
                >
                  {showConfirmPassword ? <EyeSlashIcon className="w-5 h-5" /> : <EyeIcon className="w-5 h-5" />}
                </button>
              </div>
              {passwordMismatch && (
                <p className="mt-1.5 ml-1 text-[11px] font-semibold text-red-600">
                  Passwords do not match.
                </p>
              )}
            </div>
          )}

          {error && (
            <div className="bg-red-50 text-red-700 text-xs font-bold p-3 rounded-xl text-center border border-red-200" role="alert">
              {error}
            </div>
          )}

          {successMsg && (
            <div className="bg-emerald-50 text-emerald-700 text-xs font-bold p-3 rounded-xl text-center border border-emerald-200 leading-relaxed" role="alert">
              {successMsg}
            </div>
          )}

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full text-white font-bold py-3.5 rounded-xl shadow-lg active:scale-[0.98] transition-all focus:ring-4 focus:outline-none text-sm uppercase tracking-wider disabled:opacity-60 bg-brand-primary shadow-brand-primary/20 hover:bg-brand-secondary focus:ring-brand-primary/50"
          >
            {isSubmitting
              ? isSetupAdmin
                ? 'Initializing Admin...'
                : isSignUp
                  ? 'Creating Account...'
                  : isActivatePin
                    ? 'Activating Account...'
                    : isForgotRequest
                      ? 'Sending Reset PIN...'
                      : isForgotReset
                        ? 'Updating Password...'
                        : 'Signing In...'
              : isSetupAdmin
                ? 'Initialize Admin Account'
                : isSignUp
                  ? 'SIGN UP'
                  : isActivatePin
                    ? 'Complete Activation'
                    : isForgotRequest
                      ? 'Send 6-Digit Reset PIN'
                      : isForgotReset
                        ? 'Update Password'
                        : 'Login to Dashboard'}
          </button>

          {isForgotReset && (
            <div className="flex items-center justify-between pt-1 px-1">
              <button
                type="button"
                onClick={handleResendResetPin}
                disabled={isSubmitting || resendCooldown > 0}
                className="text-xs font-bold text-brand-primary hover:text-brand-secondary disabled:text-gray-400 disabled:cursor-not-allowed transition-colors tabular-nums"
              >
                {resendCooldown > 0 ? `Resend PIN (${resendCooldown}s)` : 'Resend Reset PIN'}
              </button>
              <button
                type="button"
                onClick={() => switchMode('signin')}
                className="text-xs font-bold text-gray-500 hover:text-gray-800 transition-colors"
              >
                Back to Sign In
              </button>
            </div>
          )}

          {(isActivatePin || isForgotRequest) && (
            <div className="pt-1 text-center">
              <button
                type="button"
                onClick={() => switchMode('signin')}
                className="text-xs font-bold text-gray-500 hover:text-gray-800 transition-colors"
              >
                Back to Sign In
              </button>
            </div>
          )}
        </form>

        <div className="mt-5 pt-4 border-t border-gray-100 flex items-center justify-center gap-3 text-[11px] font-medium text-gray-500">
          <button
            type="button"
            onClick={() => setShowPrivacyModal(true)}
            className="hover:text-gray-800 transition-colors focus:outline-none focus:underline"
          >
            Privacy &amp; Policy
          </button>
          <span className="text-gray-300" aria-hidden="true">&middot;</span>
          <button
            type="button"
            onClick={() => setShowSupportModal(true)}
            className="hover:text-gray-800 transition-colors focus:outline-none focus:underline"
          >
            Support &amp; Inquiries
          </button>
        </div>
      </div>

      {showPrivacyModal && (
        <div
          className="fixed inset-0 bg-black/70 backdrop-blur-md z-[150] flex items-center justify-center p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="privacy-policy-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowPrivacyModal(false);
          }}
        >
          <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl p-5 sm:p-7 relative flex flex-col max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3 mb-4">
              <div>
                <h2
                  id="privacy-policy-modal-title"
                  className="text-lg sm:text-xl font-bold text-gray-900 tracking-tight"
                >
                  Privacy &amp; Policy
                </h2>
                <p className="text-xs font-medium text-gray-500 mt-0.5">
                  How Smart QR Attendance handles institutional account and check-in data
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowPrivacyModal(false)}
                aria-label="Close Privacy & Policy modal"
                className="w-9 h-9 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-500 hover:text-gray-800 flex items-center justify-center shrink-0 transition-colors"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3.5 text-xs text-gray-600 leading-relaxed">
              <div className="bg-gray-50 border border-gray-100 rounded-2xl p-3.5">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-800 mb-1">
                  1. Attendance &amp; Account Information
                </h3>
                <p>
                  We store only the details required to verify class attendance and manage courses, including your name, student or staff ID, institutional email address, course enrollment, and check-in timestamps.
                </p>
              </div>

              <div className="bg-gray-50 border border-gray-100 rounded-2xl p-3.5">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-800 mb-1">
                  2. QR Verification &amp; Optional Location Checks
                </h3>
                <p>
                  Rotating QR tokens and browser device identifiers prevent duplicate or proxy check-ins. When campus geofencing is enabled by a lecturer, location coordinates are verified only at the moment of check-in and are not continuously tracked.
                </p>
              </div>

              <div className="bg-gray-50 border border-gray-100 rounded-2xl p-3.5">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-800 mb-1">
                  3. Security, Sessions &amp; Access
                </h3>
                <p>
                  Authenticated sessions use protected HTTP-only cookies and encrypted transit. Course records are accessible only to authorized administrators, assigned course owners, and approved co-lecturers.
                </p>
              </div>

              <div className="bg-gray-50 border border-gray-100 rounded-2xl p-3.5">
                <h3 className="text-[11px] font-bold uppercase tracking-wider text-gray-800 mb-1">
                  4. Questions &amp; Data Requests
                </h3>
                <p>
                  If you have questions about attendance records, account activation, or data removal, please contact the system administrator through{' '}
                  <button
                    type="button"
                    onClick={() => {
                      setShowPrivacyModal(false);
                      setShowSupportModal(true);
                    }}
                    className="font-bold text-brand-primary hover:underline"
                  >
                    Support &amp; Inquiries
                  </button>
                  .
                </p>
              </div>
            </div>

            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setShowPrivacyModal(false)}
                className="px-5 py-2.5 rounded-xl bg-gray-900 hover:bg-black text-white text-xs font-bold uppercase tracking-wider transition-all"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      <SupportInquiryModal
        isOpen={showSupportModal}
        onClose={() => setShowSupportModal(false)}
        defaultRole="lecturer"
        defaultName={username.trim()}
        defaultContact={email.trim()}
        supportEmail={supportEmail}
        onSubmitInquiry={onSubmitSupportInquiry}
      />
    </div>
  );
};