import React, { useState } from 'react';
import { Logo } from '../components/Logo';
import { supabase, isSupabaseConfigured } from '../lib/supabase';
import { findAdminProfile } from '../lib/adminAuth';
import type { AdminProfile } from '../types';
import { ShieldCheck, Lock, Mail, AlertCircle, ArrowLeft, ArrowRight, HelpCircle } from 'lucide-react';
import { RequiredMark } from '../components/RequiredMark';
import { requestPasswordRecovery } from '../../password-recovery';

interface AdminLoginProps {
  onLoginSuccess: (userProfile: AdminProfile) => void;
  sessionRestoreError?: string | null;
}

export const AdminLogin: React.FC<AdminLoginProps> = ({ onLoginSuccess, sessionRestoreError }) => {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showConfigHelp, setShowConfigHelp] = useState(false);
  const [showForgotPassword, setShowForgotPassword] = useState(false);
  const [recoveryRequestSent, setRecoveryRequestSent] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!email.trim() || !password.trim()) {
      setError('Please provide your admin email and password.');
      return;
    }

    setLoading(true);

    try {
      if (isSupabaseConfigured && supabase) {
        // Authenticate via Supabase Auth
        const { data, error: authError } = await supabase.auth.signInWithPassword({
          email,
          password,
        });

        if (authError) {
          throw new Error(authError.message);
        }

        if (!data.user || !data.session?.access_token) {
          throw new Error('Authentication did not return a valid admin session.');
        }

        const result = await findAdminProfile(data.user.id, data.session.access_token);
        if (result.status !== 'active') {
          const { error: signOutError } = await supabase.auth.signOut();
          sessionStorage.removeItem('uptrends_access_token');
          if (signOutError) throw signOutError;
          throw new Error(
            result.status === 'missing'
              ? 'User authentication successful, but no authorized admin profile was found in public.admin_profiles. Please run the provisioning SQL migration in Supabase SQL Editor.'
              : 'This admin account has been deactivated. Contact Super Admin.',
          );
        }

        sessionStorage.setItem('uptrends_access_token', data.session.access_token);
        onLoginSuccess(result.profile);
        return;
      } else {
        throw new Error(
          'Admin login is unavailable because Supabase is not configured. Please contact the site administrator.'
        );
      }
    } catch (err: any) {
      setError(err.message || 'Authentication failed. Please check your credentials.');
    } finally {
      setLoading(false);
    }
  };

  const handlePasswordRecovery = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setRecoveryRequestSent(false);
    setLoading(true);

    try {
      await requestPasswordRecovery(supabase, email.trim());
      setRecoveryRequestSent(true);
    } catch {
      setError('We could not request password recovery. Check the email format and try again later.');
    } finally {
      setLoading(false);
    }
  };

  const returnToLogin = () => {
    setError(null);
    setRecoveryRequestSent(false);
    setShowForgotPassword(false);
  };

  return (
    <div className="relative isolate flex min-h-[80vh] items-center justify-center overflow-hidden bg-[#fff8ef] py-12 px-4 sm:px-6 lg:px-8">
      <span aria-hidden="true" className="pointer-events-none absolute -left-12 top-24 h-40 w-40 rounded-full bg-sky-100/80" />
      <span aria-hidden="true" className="pointer-events-none absolute -right-10 bottom-8 h-52 w-52 rounded-full bg-orange-50/90" />
      <div className="relative z-10 max-w-md w-full">
        <a
          href="https://uptrendsenglishacademy.in"
          target="_blank"
          rel="noopener noreferrer"
          className="mb-3 inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-orange-500"
        >
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Academy Website
        </a>
        <div className="w-full bg-white rounded-3xl border border-slate-200/80 shadow-2xl overflow-hidden">
        {/* Header Banner */}
        <div className="bg-slate-900 p-8 text-center text-white relative">
          <div className="flex justify-center mb-4">
            <Logo variant="white" size="md" />
          </div>
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-800 text-orange-400 text-xs font-bold uppercase tracking-wider mb-2">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Authorized Personnel Only</span>
          </div>
          <h2 className="text-xl font-extrabold text-white">Academy Admin Portal</h2>
          <p className="text-xs text-slate-400 mt-1">
            Sign in to review applications, manage programs, and monitor email notifications.
          </p>
        </div>

        {showForgotPassword ? (
          <form onSubmit={handlePasswordRecovery} className="p-8 space-y-6">
            <div>
              <h3 className="text-lg font-extrabold text-slate-900">Reset your password</h3>
              <p className="mt-1 text-sm leading-relaxed text-slate-600">
                Enter your registered email address. If an account exists, we will send a password recovery link.
              </p>
            </div>

            {!isSupabaseConfigured && (
              <div role="alert" className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-800">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>Password recovery is unavailable because Supabase is not configured.</span>
              </div>
            )}

            {error && (
              <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-xs text-rose-700">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {recoveryRequestSent && (
              <div role="status" aria-live="polite" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-sm text-emerald-800">
                If an account exists for that email, a password recovery email has been requested. Check your inbox.
              </div>
            )}

            <div>
              <label className="mb-1 block text-xs font-bold uppercase tracking-wider text-slate-700">
                Registered Email Address <RequiredMark />
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-3 h-4 w-4 text-slate-400" />
                <input
                  type="email"
                  required
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@example.com"
                  className="w-full rounded-xl border border-slate-300 py-2.5 pl-10 pr-4 text-sm focus:outline-hidden focus:ring-2 focus:ring-orange-500"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={loading || !isSupabaseConfigured}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-orange-600 px-4 py-3.5 text-sm font-bold text-white shadow-md transition-all hover:bg-orange-500 disabled:opacity-50"
            >
              {loading ? 'Sending recovery request…' : 'Send password recovery email'}
            </button>
            <button
              type="button"
              onClick={returnToLogin}
              className="w-full rounded-xl px-4 py-2 text-sm font-semibold text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900"
            >
              Back to Admin Login
            </button>
          </form>
        ) : (
        /* Login Form */
        <form onSubmit={handleLogin} className="p-8 space-y-6">
          {!isSupabaseConfigured && (
            <div role="alert" className="p-3.5 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2 text-amber-800 text-xs">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Admin login is unavailable because Supabase is not configured. Set <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code> in the local environment; keep service-role and R2 secrets server-side.
              </span>
            </div>
          )}

          {(error || sessionRestoreError) && (
            <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-rose-700 text-xs">
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error || sessionRestoreError}</span>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
              Admin Email Address <RequiredMark />
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="uptrendsinstitute@gmail.com"
                className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-hidden focus:ring-2 focus:ring-orange-500"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">
              Password <RequiredMark />
            </label>
            <div className="relative">
              <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••••••"
                className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-slate-300 text-sm focus:outline-hidden focus:ring-2 focus:ring-orange-500"
              />
            </div>
          </div>

          <div className="-mt-3 text-right">
            <button
              type="button"
              onClick={() => {
                setError(null);
                setRecoveryRequestSent(false);
                setShowForgotPassword(true);
              }}
              className="text-xs font-semibold text-orange-700 underline-offset-2 hover:underline"
            >
              Forgot Password?
            </button>
          </div>

          <button
            type="submit"
            disabled={loading || !isSupabaseConfigured}
            className="w-full py-3.5 px-4 rounded-xl bg-orange-600 hover:bg-orange-500 text-white font-bold text-sm shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
          >
            {loading ? (
              <span>Authenticating...</span>
            ) : (
              <>
                <span>Sign In to Admin Portal</span>
                <ArrowRight className="w-4 h-4" />
              </>
            )}
          </button>

          <div className="pt-2 text-center">
            <button
              type="button"
              onClick={() => setShowConfigHelp(!showConfigHelp)}
              className="text-xs text-slate-400 hover:text-slate-600 inline-flex items-center gap-1"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              <span>How are admins provisioned?</span>
            </button>
          </div>

          {showConfigHelp && (
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-xl text-[11px] text-slate-600 space-y-2">
              <p className="font-bold text-slate-800">Admin Provisioning Security Policy:</p>
              <p>
                In compliance with security rules, public self-registration is strictly disabled. New staff or admins must be invited via the Supabase Auth Dashboard and granted a role in the <code>admin_profiles</code> database table.
              </p>
              <p>
                See <code>/supabase/README.md</code> for exact SQL steps.
              </p>
            </div>
          )}

        </form>
        )}
      </div>
      </div>
    </div>
  );
};
