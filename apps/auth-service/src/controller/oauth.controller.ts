import { ValidationError } from '@packages/error-handler';
import prisma from '@packages/libs/prisma';
import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import {
  clearOAuthBindCookie,
  OAUTH_STATE_BIND_COOKIE,
  setOAuthBindCookie,
  setPortalAuthCookies,
} from '../utils/cookies/setCookies';
import {
  buildGoogleAuthorizationUrl,
  buildPortalErrorRedirectUrl,
  buildPortalRedirectUrl,
  consumeOAuthState,
  createOAuthState,
  getGoogleOAuthConfig,
  isOAuthPortal,
  OAuthFlowError,
  type OAuthPortal,
  validateReturnTo,
  type VerifiedGoogleProfile,
  verifyBrowserBindToken,
  verifyGoogleCodeAndIdToken,
} from '../utils/google-oauth';

type ResolvedAccount =
  | {
      portal: 'client';
      id: string;
    }
  | {
      portal: 'vendor';
      id: string;
      onboardingStatus: 'PENDING_PROFILE' | 'ACTIVE';
    };

function isUniqueConstraintError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'P2002',
  );
}

function getQueryString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function setNoStoreHeaders(res: Response) {
  res.set('Cache-Control', 'no-store');
  res.set('Pragma', 'no-cache');
}

async function resolveClientAccount(
  profile: VerifiedGoogleProfile,
): Promise<ResolvedAccount> {
  const existingLink = await prisma.oauth_accounts.findUnique({
    where: {
      provider_providerAccountId_portal: {
        provider: 'GOOGLE',
        providerAccountId: profile.sub,
        portal: 'CLIENT',
      },
    },
    include: { user: true },
  });

  if (existingLink?.user) {
    const updates: Promise<unknown>[] = [];
    if (existingLink.providerEmail !== profile.email) {
      updates.push(
        prisma.oauth_accounts.update({
          where: { id: existingLink.id },
          data: { providerEmail: profile.email },
        }),
      );
    }
    const userPatch: { emailVerified?: boolean; avatarUrl?: string } = {};
    if (!existingLink.user.emailVerified) {
      userPatch.emailVerified = true;
    }
    if (!existingLink.user.avatarUrl && profile.avatarUrl) {
      userPatch.avatarUrl = profile.avatarUrl;
    }
    if (Object.keys(userPatch).length > 0) {
      updates.push(
        prisma.users.update({
          where: { id: existingLink.user.id },
          data: userPatch,
        }),
      );
    }
    if (updates.length > 0) {
      await Promise.all(updates);
    }
    return { portal: 'client', id: existingLink.user.id };
  }

  const existingUser = await prisma.users.findUnique({
    where: { email: profile.email },
  });

  if (existingUser) {
    await prisma.oauth_accounts.create({
      data: {
        provider: 'GOOGLE',
        providerAccountId: profile.sub,
        portal: 'CLIENT',
        providerEmail: profile.email,
        userId: existingUser.id,
      },
    });

    const userPatch: { emailVerified?: boolean; avatarUrl?: string } = {};
    if (!existingUser.emailVerified) {
      userPatch.emailVerified = true;
    }
    if (!existingUser.avatarUrl && profile.avatarUrl) {
      userPatch.avatarUrl = profile.avatarUrl;
    }
    if (Object.keys(userPatch).length > 0) {
      await prisma.users.update({
        where: { id: existingUser.id },
        data: userPatch,
      });
    }

    return { portal: 'client', id: existingUser.id };
  }

  const createdUser = await prisma.users.create({
    data: {
      name: profile.name,
      email: profile.email,
      emailVerified: true,
      password: null,
      avatarUrl: profile.avatarUrl,
      following: [],
      oauthAccounts: {
        create: {
          provider: 'GOOGLE',
          providerAccountId: profile.sub,
          portal: 'CLIENT',
          providerEmail: profile.email,
        },
      },
    },
  });

  return { portal: 'client', id: createdUser.id };
}

async function resolveVendorAccount(
  profile: VerifiedGoogleProfile,
): Promise<ResolvedAccount> {
  const existingLink = await prisma.oauth_accounts.findUnique({
    where: {
      provider_providerAccountId_portal: {
        provider: 'GOOGLE',
        providerAccountId: profile.sub,
        portal: 'VENDOR',
      },
    },
    include: { seller: true },
  });

  if (existingLink?.seller) {
    const updates: Promise<unknown>[] = [];
    if (existingLink.providerEmail !== profile.email) {
      updates.push(
        prisma.oauth_accounts.update({
          where: { id: existingLink.id },
          data: { providerEmail: profile.email },
        }),
      );
    }
    const sellerPatch: { emailVerified?: boolean; avatarUrl?: string } = {};
    if (!existingLink.seller.emailVerified) {
      sellerPatch.emailVerified = true;
    }
    if (!existingLink.seller.avatarUrl && profile.avatarUrl) {
      sellerPatch.avatarUrl = profile.avatarUrl;
    }
    if (Object.keys(sellerPatch).length > 0) {
      updates.push(
        prisma.sellers.update({
          where: { id: existingLink.seller.id },
          data: sellerPatch,
        }),
      );
    }
    if (updates.length > 0) {
      await Promise.all(updates);
    }
    return {
      portal: 'vendor',
      id: existingLink.seller.id,
      onboardingStatus: existingLink.seller.onboardingStatus,
    };
  }

  const existingSeller = await prisma.sellers.findUnique({
    where: { email: profile.email },
  });

  if (existingSeller) {
    await prisma.oauth_accounts.create({
      data: {
        provider: 'GOOGLE',
        providerAccountId: profile.sub,
        portal: 'VENDOR',
        providerEmail: profile.email,
        sellerId: existingSeller.id,
      },
    });

    const sellerPatch: { emailVerified?: boolean; avatarUrl?: string } = {};
    if (!existingSeller.emailVerified) {
      sellerPatch.emailVerified = true;
    }
    if (!existingSeller.avatarUrl && profile.avatarUrl) {
      sellerPatch.avatarUrl = profile.avatarUrl;
    }
    if (Object.keys(sellerPatch).length > 0) {
      await prisma.sellers.update({
        where: { id: existingSeller.id },
        data: sellerPatch,
      });
    }

    return {
      portal: 'vendor',
      id: existingSeller.id,
      onboardingStatus: existingSeller.onboardingStatus,
    };
  }

  const createdSeller = await prisma.sellers.create({
    data: {
      name: profile.name,
      email: profile.email,
      emailVerified: true,
      password: null,
      onboardingStatus: 'PENDING_PROFILE',
      avatarUrl: profile.avatarUrl,
      oauthAccounts: {
        create: {
          provider: 'GOOGLE',
          providerAccountId: profile.sub,
          portal: 'VENDOR',
          providerEmail: profile.email,
        },
      },
    },
  });

  return {
    portal: 'vendor',
    id: createdSeller.id,
    onboardingStatus: createdSeller.onboardingStatus,
  };
}

export async function resolveGoogleAccount(
  portal: OAuthPortal,
  profile: VerifiedGoogleProfile,
): Promise<ResolvedAccount> {
  const resolve =
    portal === 'vendor' ? resolveVendorAccount : resolveClientAccount;

  try {
    return await resolve(profile);
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      return await resolve(profile);
    }
    throw error;
  }
}

export const startGoogleAuth = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  setNoStoreHeaders(res);

  const portal = getQueryString(req.query.portal);
  if (!isOAuthPortal(portal)) {
    return next(new ValidationError('Invalid authentication portal'));
  }

  const config = getGoogleOAuthConfig();
  if (!config) {
    console.warn('[Google OAuth] Missing GOOGLE_CLIENT_ID/SECRET/CALLBACK_URL');
    return res.redirect(
      302,
      buildPortalErrorRedirectUrl(portal, 'oauth_unavailable'),
    );
  }

  const returnTo = validateReturnTo(getQueryString(req.query.returnTo));

  try {
    const { state, codeChallenge, nonce, browserBindToken } =
      await createOAuthState(portal, returnTo);

    setOAuthBindCookie(res, browserBindToken);
    return res.redirect(
      302,
      buildGoogleAuthorizationUrl(config, { state, codeChallenge, nonce }),
    );
  } catch (error) {
    const errorCode =
      error instanceof OAuthFlowError ? error.code : 'oauth_unavailable';
    console.error('[Google OAuth] Unable to start OAuth flow:', errorCode);
    return res.redirect(302, buildPortalErrorRedirectUrl(portal, errorCode));
  }
};

export const googleAuthCallback = async (req: Request, res: Response) => {
  setNoStoreHeaders(res);
  clearOAuthBindCookie(res);

  const state = getQueryString(req.query.state);
  const code = getQueryString(req.query.code);
  const providerError = getQueryString(req.query.error);

  let portal: OAuthPortal = 'client';

  try {
    const record = state ? await consumeOAuthState(state) : null;
    if (record) {
      portal = record.portal;
    }

    if (providerError) {
      const errorCode =
        providerError === 'access_denied' ? 'oauth_cancelled' : 'oauth_failed';
      return res.redirect(302, buildPortalErrorRedirectUrl(portal, errorCode));
    }

    if (!record) {
      return res.redirect(
        302,
        buildPortalErrorRedirectUrl(portal, 'oauth_state_invalid'),
      );
    }

    if (!code) {
      return res.redirect(
        302,
        buildPortalErrorRedirectUrl(portal, 'oauth_failed'),
      );
    }

    const incomingBindToken = req.cookies?.[OAUTH_STATE_BIND_COOKIE];
    if (!verifyBrowserBindToken(incomingBindToken, record.bindHash)) {
      return res.redirect(
        302,
        buildPortalErrorRedirectUrl(portal, 'oauth_state_invalid'),
      );
    }

    const profile = await verifyGoogleCodeAndIdToken({
      code,
      codeVerifier: record.codeVerifier,
      expectedNonce: record.nonce,
    });

    const accessSecret = process.env.JWT_ACCESS_TOKEN_SECRET;
    const refreshSecret = process.env.JWT_REFRESH_TOKEN_SECRET;
    if (!accessSecret || !refreshSecret) {
      throw new OAuthFlowError(
        'oauth_unavailable',
        'JWT secrets are not configured',
      );
    }

    const account = await resolveGoogleAccount(record.portal, profile);
    const role = account.portal === 'vendor' ? 'seller' : 'user';

    const accessToken = jwt.sign({ id: account.id, role }, accessSecret, {
      expiresIn: '15m',
    });
    const refreshToken = jwt.sign({ id: account.id, role }, refreshSecret, {
      expiresIn: '7d',
    });

    setPortalAuthCookies(res, account.portal, accessToken, refreshToken);

    const targetPath =
      account.portal === 'vendor' &&
      account.onboardingStatus === 'PENDING_PROFILE'
        ? '/onboarding'
        : record.returnTo;

    return res.redirect(302, buildPortalRedirectUrl(account.portal, targetPath));
  } catch (error) {
    const errorCode =
      error instanceof OAuthFlowError ? error.code : 'oauth_failed';
    console.error('[Google OAuth] Callback failed:', errorCode);
    return res.redirect(302, buildPortalErrorRedirectUrl(portal, errorCode));
  }
};
