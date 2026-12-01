import type { CookieOptions, Response } from 'express';

export type CookiePortal = 'client' | 'vendor';

export const ACCESS_TOKEN_MAX_AGE_MS = 15 * 60 * 1000;
export const REFRESH_TOKEN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const OAUTH_STATE_BIND_COOKIE = 'oauth_state_bind';
export const OAUTH_STATE_BIND_MAX_AGE_MS = 5 * 60 * 1000;
export const OAUTH_CALLBACK_COOKIE_PATH = '/api/auth/google/callback';

const PORTAL_COOKIE_NAMES: Record<
  CookiePortal,
  { access: string; refresh: string }
> = {
  client: {
    access: 'access_token',
    refresh: 'refresh_token',
  },
  vendor: {
    access: 'seller_access_token',
    refresh: 'seller_refresh_token',
  },
};

function resolveCookieSecure(): boolean {
  const raw = process.env.COOKIE_SECURE?.trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return process.env.NODE_ENV === 'production';
}

function resolveCookieSameSite(secure: boolean): 'lax' | 'strict' | 'none' {
  const raw = process.env.COOKIE_SAME_SITE?.trim().toLowerCase();
  if (raw === 'lax' || raw === 'strict' || raw === 'none') {
    return raw;
  }
  return secure ? 'none' : 'lax';
}

export function getAuthCookieOptions(maxAge?: number): CookieOptions {
  const secure = resolveCookieSecure();
  const sameSite = resolveCookieSameSite(secure);
  const options: CookieOptions = {
    httpOnly: true,
    secure,
    sameSite,
    path: '/',
  };
  if (maxAge !== undefined) {
    options.maxAge = maxAge;
  }
  return options;
}

export const setCookie = (
  res: Response,
  name: string,
  value: string,
  maxAge = REFRESH_TOKEN_MAX_AGE_MS,
) => {
  res.cookie(name, value, getAuthCookieOptions(maxAge));
};

export const setPortalAccessCookie = (
  res: Response,
  portal: CookiePortal,
  accessToken: string,
) => {
  const { access } = PORTAL_COOKIE_NAMES[portal];
  res.cookie(access, accessToken, getAuthCookieOptions(ACCESS_TOKEN_MAX_AGE_MS));
};

export const setPortalAuthCookies = (
  res: Response,
  portal: CookiePortal,
  accessToken: string,
  refreshToken: string,
) => {
  const { access, refresh } = PORTAL_COOKIE_NAMES[portal];
  res.cookie(access, accessToken, getAuthCookieOptions(ACCESS_TOKEN_MAX_AGE_MS));
  res.cookie(
    refresh,
    refreshToken,
    getAuthCookieOptions(REFRESH_TOKEN_MAX_AGE_MS),
  );
};

export const clearPortalAuthCookies = (
  res: Response,
  portal: CookiePortal,
) => {
  const { access, refresh } = PORTAL_COOKIE_NAMES[portal];
  const options = getAuthCookieOptions();
  res.clearCookie(access, options);
  res.clearCookie(refresh, options);
};

function getOAuthBindCookieOptions(maxAge?: number): CookieOptions {
  const options: CookieOptions = {
    httpOnly: true,
    secure: resolveCookieSecure(),
    sameSite: 'lax',
    path: OAUTH_CALLBACK_COOKIE_PATH,
  };
  if (maxAge !== undefined) {
    options.maxAge = maxAge;
  }
  return options;
}

export const setOAuthBindCookie = (res: Response, token: string) => {
  res.cookie(
    OAUTH_STATE_BIND_COOKIE,
    token,
    getOAuthBindCookieOptions(OAUTH_STATE_BIND_MAX_AGE_MS),
  );
};

export const clearOAuthBindCookie = (res: Response) => {
  res.clearCookie(OAUTH_STATE_BIND_COOKIE, getOAuthBindCookieOptions());
};
