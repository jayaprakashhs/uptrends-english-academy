import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { handleApiRequest } from '../worker-api';
import {
  ADMIN_PASSWORD_RECOVERY_URL,
  hasPasswordRecoveryUrlError,
  isPasswordRecoveryUrl,
  matchesPasswordRecoverySession,
  requestPasswordRecovery,
  updatePasswordWithConfirmation,
  type PasswordRecoveryAuth,
  type PasswordUpdateAuth,
} from '../password-recovery';

const SUPER_ADMIN_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TARGET_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('self-service recovery uses Supabase Auth and the fixed redirect for all account roles', async () => {
  const sentRequests: Array<{ email: string; redirectTo: string }> = [];
  const client: PasswordRecoveryAuth = {
    auth: {
      resetPasswordForEmail: async (email, options) => {
        sentRequests.push({ email, redirectTo: options.redirectTo });
        return { error: null };
      },
    },
  };

  for (const [role, email] of [
    ['staff', 'staff@example.test'],
    ['admin', 'admin@example.test'],
    ['super_admin', 'super-admin@example.test'],
  ]) {
    await requestPasswordRecovery(client, email);
    assert.deepEqual(sentRequests.at(-1), {
      email,
      redirectTo: ADMIN_PASSWORD_RECOVERY_URL,
    }, `${role} should use the same self-service flow`);
  }
  assert.equal(ADMIN_PASSWORD_RECOVERY_URL, 'https://admin.uptrendsenglishacademy.in/admin/reset-password');
});

test('password update validates confirmation and updates only through Supabase Auth', async () => {
  const updates: Array<{ password: string }> = [];
  const client: PasswordUpdateAuth = {
    auth: {
      updateUser: async (attributes) => {
        updates.push(attributes);
        return { error: null };
      },
    },
  };

  await updatePasswordWithConfirmation(client, 'A strong password 123', 'A strong password 123');
  assert.deepEqual(updates, [{ password: 'A strong password 123' }]);
  await assert.rejects(
    updatePasswordWithConfirmation(client, 'A strong password 123', 'A different password'),
    /passwords do not match/i,
  );
  await assert.rejects(
    updatePasswordWithConfirmation(client, 'short', 'short'),
    /at least 12 characters/i,
  );
  assert.equal(updates.length, 1, 'invalid submissions must not call updateUser');
});

test('recovery page recognizes recovery callbacks and gracefully rejects errored links', () => {
  assert.equal(isPasswordRecoveryUrl('https://admin.uptrendsenglishacademy.in/admin/reset-password#access_token=token&type=recovery'), true);
  assert.equal(isPasswordRecoveryUrl('https://admin.uptrendsenglishacademy.in/admin/reset-password?code=pkce-code'), false);
  assert.equal(matchesPasswordRecoverySession('https://admin.uptrendsenglishacademy.in/admin/reset-password#access_token=token&type=recovery', 'token'), true);
  assert.equal(matchesPasswordRecoverySession('https://admin.uptrendsenglishacademy.in/admin/reset-password#access_token=other&type=recovery', 'token'), false);
  assert.equal(hasPasswordRecoveryUrlError('https://admin.uptrendsenglishacademy.in/admin/reset-password#error=access_denied&error_code=otp_expired'), true);
  assert.equal(hasPasswordRecoveryUrlError('https://admin.uptrendsenglishacademy.in/admin/reset-password'), false);
});

const managementRequest = async (options: {
  actorRole: 'staff' | 'admin' | 'super_admin';
  actorActive?: boolean;
  targetRole: 'staff' | 'admin' | 'super_admin';
  targetActive?: boolean;
  recoveryFailure?: boolean;
  targetId?: string;
  targetProfileMissing?: boolean;
  authUserMissing?: boolean;
  authUserId?: string;
}) => {
  const originalFetch = globalThis.fetch;
  const recoveryRequests: Array<{ email: string; redirectTo: string | null }> = [];
  let profileWrites = 0;
  let supabaseRequests = 0;
  const registeredEmail = 'auth-registered@example.test';

  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== 'project.example') throw new Error(`Unexpected request: ${url.hostname}${url.pathname}`);
    supabaseRequests += 1;

    if (url.pathname === '/auth/v1/user') {
      return Response.json({ id: SUPER_ADMIN_ID, email: 'requester@example.test' });
    }
    if (url.pathname === '/rest/v1/admin_profiles') {
      if (request.method === 'PATCH') {
        profileWrites += 1;
        throw new Error('Password recovery must not modify profile records.');
      }
      const profileId = url.searchParams.get('id');
      if (profileId === `eq.${SUPER_ADMIN_ID}`) {
        return Response.json({
          id: SUPER_ADMIN_ID,
          full_name: 'Requester',
          role: options.actorRole,
          is_active: options.actorActive ?? true,
        });
      }
      if (profileId === `eq.${TARGET_ID}`) {
        if (options.targetProfileMissing) return Response.json(null);
        return Response.json({
          id: TARGET_ID,
          role: options.targetRole,
          is_active: options.targetActive ?? false,
          email: 'profile-mapping@example.test',
        });
      }
    }
    if (url.pathname === `/auth/v1/admin/users/${TARGET_ID}`) {
      if (options.authUserMissing) {
        return Response.json({ message: 'User not found', code: 'user_not_found' }, { status: 404 });
      }
      return Response.json({ id: options.authUserId || TARGET_ID, email: registeredEmail });
    }
    if (url.pathname === '/auth/v1/recover') {
      const body = await request.json() as { email: string };
      recoveryRequests.push({ email: body.email, redirectTo: url.searchParams.get('redirect_to') });
      return options.recoveryFailure
        ? Response.json({ message: 'Email rate limit exceeded', code: 'over_email_send_rate_limit' }, { status: 429 })
        : Response.json({});
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  };

  try {
    const response = await handleApiRequest(new Request(
      `https://academy.example/api/admin/profiles/${encodeURIComponent(options.targetId || TARGET_ID)}/password-recovery`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test-super-admin-token' },
      },
    ), {
      SUPABASE_URL: 'https://project.example',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    });

    return {
      response,
      body: await response.json() as Record<string, unknown>,
      recoveryRequests,
      profileWrites,
      registeredEmail,
      supabaseRequests,
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
};

test('active Super Admin can request recovery for Staff and Admin using each linked Auth email', async () => {
  for (const targetRole of ['staff', 'admin'] as const) {
    const result = await managementRequest({
      actorRole: 'super_admin',
      targetRole,
      targetActive: false,
    });
    assert.equal(result.response.status, 200);
    assert.deepEqual(result.body, { success: true });
    assert.deepEqual(result.recoveryRequests, [{
      email: result.registeredEmail,
      redirectTo: ADMIN_PASSWORD_RECOVERY_URL,
    }]);
    assert.equal(result.profileWrites, 0, 'roles and activation status remain unchanged');
  }
});

test('Staff, Admin, inactive Super Admins, and unauthenticated callers cannot send recovery for another account', async () => {
  for (const actorRole of ['staff', 'admin'] as const) {
    const result = await managementRequest({ actorRole, targetRole: 'staff' });
    assert.equal(result.response.status, 403, `${actorRole} must be forbidden`);
    assert.equal(result.recoveryRequests.length, 0);
  }

  const inactiveSuperAdmin = await managementRequest({
    actorRole: 'super_admin',
    actorActive: false,
    targetRole: 'admin',
  });
  assert.equal(inactiveSuperAdmin.response.status, 403);
  assert.equal(inactiveSuperAdmin.recoveryRequests.length, 0);

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Unauthenticated requests must not access Supabase.');
  };
  try {
    const response = await handleApiRequest(new Request(
      `https://academy.example/api/admin/profiles/${TARGET_ID}/password-recovery`,
      { method: 'POST' },
    ), {
      SUPABASE_URL: 'https://project.example',
      SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
    });
    assert.equal(response.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Super Admin cannot use the management endpoint to target another Super Admin', async () => {
  const result = await managementRequest({
    actorRole: 'super_admin',
    targetRole: 'super_admin',
  });
  assert.equal(result.response.status, 400);
  assert.equal(result.recoveryRequests.length, 0);
  assert.equal(result.profileWrites, 0);
});

test('missing target profiles fail without looking up an Auth user or sending recovery', async () => {
  const result = await managementRequest({
    actorRole: 'super_admin',
    targetRole: 'staff',
    targetProfileMissing: true,
  });
  assert.equal(result.response.status, 404);
  assert.equal(result.recoveryRequests.length, 0);
});

test('malformed target profile IDs fail before any Supabase request', async () => {
  const result = await managementRequest({
    actorRole: 'super_admin',
    targetRole: 'staff',
    targetId: 'not-a-uuid',
  });
  assert.equal(result.response.status, 400);
  assert.equal(result.recoveryRequests.length, 0);
  assert.equal(result.supabaseRequests, 0);
});

test('missing linked Auth users fail safely without sending recovery', async () => {
  const result = await managementRequest({
    actorRole: 'super_admin',
    targetRole: 'admin',
    authUserMissing: true,
  });
  assert.equal(result.response.status, 502);
  assert.match(String(result.body.error), /registered authentication email/i);
  assert.equal(result.recoveryRequests.length, 0);
});

test('mismatched Auth user IDs fail safely without sending recovery', async () => {
  const result = await managementRequest({
    actorRole: 'super_admin',
    targetRole: 'staff',
    authUserId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  });
  assert.equal(result.response.status, 502);
  assert.match(String(result.body.error), /registered authentication email/i);
  assert.equal(result.recoveryRequests.length, 0);
});

test('management recovery surfaces delivery errors without returning recovery credentials', async () => {
  const result = await managementRequest({
    actorRole: 'super_admin',
    targetRole: 'staff',
    recoveryFailure: true,
  });
  assert.equal(result.response.status, 502);
  assert.match(String(result.body.error), /rate limit/i);
  assert.equal(JSON.stringify(result.body).includes('access_token'), false);
});

test('recovery forms expose the required controls and management confirmation behavior', () => {
  const login = readFileSync(new URL('../src/pages/AdminLogin.tsx', import.meta.url), 'utf8');
  const reset = readFileSync(new URL('../src/pages/AdminPasswordReset.tsx', import.meta.url), 'utf8');
  const portal = readFileSync(new URL('../src/pages/AdminPortal.tsx', import.meta.url), 'utf8');

  assert.match(login, /Forgot Password\?/);
  assert.match(login, /Registered Email Address/);
  assert.match(reset, /New Password/);
  assert.match(reset, /Confirm New Password/);
  assert.match(reset, /PASSWORD_RECOVERY/);
  assert.match(reset, /auth\.getUser\(session\.access_token\)/);
  assert.match(reset, /updatePasswordWithConfirmation/);
  assert.match(reset, /Show new password/);
  assert.match(reset, /Show confirmation password/);
  assert.match(portal, /Send a password recovery email to the user/);
  assert.match(portal, /Send password recovery/);
  assert.match(portal, /passwordRecoverySubmittingRef\.current\) return/);
  assert.match(portal, /password-recovery/);
});

test('Express local development routes profile password recovery through the shared Worker handler', () => {
  const server = readFileSync(new URL('../server.ts', import.meta.url), 'utf8');
  const workerDispatchRoutes = server.match(/app\.all\(\s*\[([\s\S]*?)\],\s*dispatchWorkerApi,\s*\)/);

  assert.ok(workerDispatchRoutes, 'Expected the Express Worker API dispatch route list.');
  assert.match(workerDispatchRoutes[1], /'\/api\/admin\/profiles\/:id\/password-recovery'/);
});
