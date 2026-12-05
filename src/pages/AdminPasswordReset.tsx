import React, { useEffect, useRef, useState } from 'react';
import type { Session } from '@supabase/supabase-js';
import { AlertCircle, ArrowLeft, Eye, EyeOff, Lock, ShieldCheck } from 'lucide-react';
import { Logo } from '../components/Logo';
import { supabase } from '../lib/supabase';
import { ADMIN_LOGIN_PATH } from '../lib/appRouting';
import {
  getPasswordUpdateValidationError,
  hasPasswordRecoveryUrlError,
  matchesPasswordRecoverySession,
  MIN_PASSWORD_LENGTH,
  updatePasswordWithConfirmation,
} from '../../password-recovery';

type RecoveryStatus = 'verifying' | 'ready' | 'invalid' | 'success';

export const AdminPasswordReset: React.FC = () => {
  const [status, setStatus] = useState<RecoveryStatus>('verifying');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmation, setShowConfirmation] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recoveryValidated = useRef(false);

  useEffect(() => {
    const auth = supabase;
    if (!auth || hasPasswordRecoveryUrlError(window.location.href)) {
      setStatus('invalid');
      return;
    }

    let active = true;
    let recoveryEventSeen = false;
    let verificationAttempt = 0;

    const verifySession = async (session: Session | null, isRecovery: boolean) => {
      const attempt = ++verificationAttempt;
      if (!session || !isRecovery) {
        if (active && attempt === verificationAttempt) setStatus('invalid');
        return;
      }

      try {
        const { data, error: userError } = await auth.auth.getUser(session.access_token);
        if (!active || attempt !== verificationAttempt) return;
        if (userError || !data.user) {
          setStatus('invalid');
          return;
        }
        recoveryValidated.current = true;
        setStatus('ready');
      } catch {
        if (active && attempt === verificationAttempt) setStatus('invalid');
      }
    };

    const { data: authListener } = auth.auth.onAuthStateChange((event, session) => {
      if (event !== 'PASSWORD_RECOVERY') return;
      recoveryEventSeen = true;
      window.setTimeout(() => {
        void verifySession(session, true);
      }, 0);
    });

    void auth.auth.getSession().then(({ data, error: sessionError }) => {
      if (sessionError) {
        if (active) setStatus('invalid');
        return;
      }
      const sessionMatchesRecoveryLink = data.session
        ? matchesPasswordRecoverySession(window.location.href, data.session.access_token)
        : false;
      void verifySession(data.session, recoveryEventSeen || sessionMatchesRecoveryLink);
    }).catch(() => {
      if (active) setStatus('invalid');
    });

    return () => {
      active = false;
      authListener.subscription.unsubscribe();
    };
  }, []);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    if (!recoveryValidated.current || status !== 'ready') {
      setStatus('invalid');
      return;
    }

    const validationError = getPasswordUpdateValidationError(password, confirmation);
    if (validationError) {
      setError(validationError);
      return;
    }

    setSubmitting(true);
    try {
      await updatePasswordWithConfirmation(supabase, password, confirmation);
      setPassword('');
      setConfirmation('');
      setStatus('success');
    } catch (updateError) {
      setError(updateError instanceof Error ? updateError.message : 'Unable to update your password. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const returnToLogin = (event: React.MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    window.history.replaceState(null, '', ADMIN_LOGIN_PATH);
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  return (
    <main className="relative isolate flex min-h-screen items-center justify-center overflow-hidden bg-[#fff8ef] px-4 py-10 sm:px-6">
      <span aria-hidden="true" className="pointer-events-none absolute -left-12 top-24 h-40 w-40 rounded-full bg-sky-100/80" />
      <span aria-hidden="true" className="pointer-events-none absolute -right-10 bottom-8 h-52 w-52 rounded-full bg-orange-50/90" />
      <section className="relative z-10 w-full max-w-md overflow-hidden rounded-3xl border border-slate-200/80 bg-white shadow-2xl">
        <header className="relative bg-slate-900 p-8 text-center text-white">
          <div className="mb-4 flex justify-center">
            <Logo variant="white" size="md" />
          </div>
          <div className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-slate-800 px-3 py-1 text-xs font-bold uppercase tracking-wider text-orange-400">
            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
            Secure account recovery
          </div>
          <h1 className="text-xl font-extrabold">Set a New Password</h1>
          <p className="mt-1 text-xs text-slate-400">Uptrend&apos;s English Academy Admin Portal</p>
        </header>

        <div className="space-y-6 p-6 sm:p-8">
          {status === 'verifying' && (
            <p role="status" className="text-center text-sm font-medium text-slate-600">
              Verifying your password recovery link…
            </p>
          )}

          {status === 'invalid' && (
            <div className="space-y-5">
              <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-800">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>This password recovery link is invalid, expired, or has already been used. Request a new link from Admin Login.</span>
              </div>
              <a
                href={ADMIN_LOGIN_PATH}
                onClick={returnToLogin}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-orange-600 px-4 py-3 text-sm font-bold text-white transition-colors hover:bg-orange-500"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                Back to Admin Login
              </a>
            </div>
          )}

          {status === 'success' && (
            <div className="space-y-5">
              <p role="status" aria-live="polite" className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-800">
                Your password has been updated successfully.
              </p>
              <a
                href={ADMIN_LOGIN_PATH}
                onClick={returnToLogin}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-orange-600 px-4 py-3 text-sm font-bold text-white transition-colors hover:bg-orange-500"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden="true" />
                Back to Admin Login
              </a>
            </div>
          )}

          {status === 'ready' && (
            <form onSubmit={handleSubmit} className="space-y-5">
              {error && (
                <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-800">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}

              <div>
                <label htmlFor="new-password" className="mb-1 block text-xs font-bold uppercase tracking-wider text-slate-700">
                  New Password
                </label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-3 h-4 w-4 text-slate-400" aria-hidden="true" />
                  <input
                    id="new-password"
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    minLength={MIN_PASSWORD_LENGTH}
                    required
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="w-full rounded-xl border border-slate-300 py-2.5 pl-10 pr-12 text-sm focus:outline-hidden focus:ring-2 focus:ring-orange-500"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? 'Hide new password' : 'Show new password'}
                    onClick={() => setShowPassword((visible) => !visible)}
                    className="absolute right-3 top-2.5 rounded p-1 text-slate-500 hover:text-slate-900"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                <p className="mt-1 text-[11px] text-slate-500">Use at least {MIN_PASSWORD_LENGTH} characters.</p>
              </div>

              <div>
                <label htmlFor="confirm-new-password" className="mb-1 block text-xs font-bold uppercase tracking-wider text-slate-700">
                  Confirm New Password
                </label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-3 h-4 w-4 text-slate-400" aria-hidden="true" />
                  <input
                    id="confirm-new-password"
                    type={showConfirmation ? 'text' : 'password'}
                    autoComplete="new-password"
                    minLength={MIN_PASSWORD_LENGTH}
                    required
                    value={confirmation}
                    onChange={(event) => setConfirmation(event.target.value)}
                    className="w-full rounded-xl border border-slate-300 py-2.5 pl-10 pr-12 text-sm focus:outline-hidden focus:ring-2 focus:ring-orange-500"
                  />
                  <button
                    type="button"
                    aria-label={showConfirmation ? 'Hide confirmation password' : 'Show confirmation password'}
                    onClick={() => setShowConfirmation((visible) => !visible)}
                    className="absolute right-3 top-2.5 rounded p-1 text-slate-500 hover:text-slate-900"
                  >
                    {showConfirmation ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full rounded-xl bg-orange-600 px-4 py-3.5 text-sm font-bold text-white shadow-md transition-colors hover:bg-orange-500 disabled:cursor-wait disabled:opacity-50"
              >
                {submitting ? 'Updating password…' : 'Update Password'}
              </button>
            </form>
          )}
        </div>
      </section>
    </main>
  );
};
