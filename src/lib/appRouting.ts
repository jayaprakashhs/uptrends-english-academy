export const ADMIN_HOSTNAME = 'admin.uptrendsenglishacademy.in';
export const ADMIN_LOGIN_PATH = '/admin/login';
export const ADMIN_PORTAL_PATH = '/admin';
export const ADMIN_PASSWORD_RESET_PATH = '/admin/reset-password';

export type AdminPage = 'admin-login' | 'admin-portal' | 'password-reset';

export const isAdminHostname = (hostname: string): boolean =>
  hostname.toLowerCase() === ADMIN_HOSTNAME;

export const getAdminPageFromPath = (pathname: string): AdminPage => {
  const normalizedPath = pathname.replace(/\/+$/, '') || '/';
  if (normalizedPath === ADMIN_PASSWORD_RESET_PATH) return 'password-reset';
  return normalizedPath === ADMIN_PORTAL_PATH || normalizedPath === `${ADMIN_PORTAL_PATH}/dashboard`
    ? 'admin-portal'
    : 'admin-login';
};

export const getInitialPage = (hostname: string, pathname: string): string =>
  isAdminHostname(hostname) ? getAdminPageFromPath(pathname) : 'home';

export const getAdminPathForPage = (page: AdminPage): string =>
  page === 'admin-portal'
    ? ADMIN_PORTAL_PATH
    : page === 'password-reset'
      ? ADMIN_PASSWORD_RESET_PATH
      : ADMIN_LOGIN_PATH;