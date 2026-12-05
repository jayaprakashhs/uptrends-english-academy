export const ADMIN_PASSWORD_RECOVERY_URL =
  'https://admin.uptrendsenglishacademy.in/admin/reset-password';

export const MIN_PASSWORD_LENGTH = 12;

export interface PasswordRecoveryAuth {
  auth: {
    resetPasswordForEmail(
      email: string,
      options: { redirectTo: string },
    ): Promise<{ error: Error | null }>;
  };
}

export interface PasswordUpdateAuth {
  auth: {
    updateUser(attributes: { password: string }): Promise<{ error: Error | null }>;
  };
}

export const requestPasswordRecovery = async (
  client: PasswordRecoveryAuth | null,
  email: string,
): Promise<void> => {
  if (!client) throw new Error('Supabase is not configured.');

  const { error } = await client.auth.resetPasswordForEmail(email, {
    redirectTo: ADMIN_PASSWORD_RECOVERY_URL,
  });
  if (error) throw error;
};

export const getPasswordUpdateValidationError = (
  password: string,
  confirmation: string,
): string | null => {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Use a password with at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password !== confirmation) return 'The passwords do not match.';
  return null;
};

export const updatePasswordWithConfirmation = async (
  client: PasswordUpdateAuth | null,
  password: string,
  confirmation: string,
): Promise<void> => {
  const validationError = getPasswordUpdateValidationError(password, confirmation);
  if (validationError) throw new Error(validationError);
  if (!client) throw new Error('Supabase is not configured.');

  const { error } = await client.auth.updateUser({ password });
  if (error) throw error;
};

const getRecoveryUrlParams = (url: URL): URLSearchParams[] => [
  url.searchParams,
  new URLSearchParams(url.hash.slice(1)),
];

export const isPasswordRecoveryUrl = (href: string): boolean => {
  const url = new URL(href);
  return getRecoveryUrlParams(url).some((params) => params.get('type') === 'recovery');
};

export const matchesPasswordRecoverySession = (
  href: string,
  sessionAccessToken: string,
): boolean => {
  const url = new URL(href);
  return getRecoveryUrlParams(url).some((params) =>
    params.get('type') === 'recovery' &&
    params.get('access_token') === sessionAccessToken,
  );
};

export const hasPasswordRecoveryUrlError = (href: string): boolean => {
  const url = new URL(href);
  return getRecoveryUrlParams(url).some((params) =>
    params.has('error') || params.has('error_code') || params.has('error_description'),
  );
};
