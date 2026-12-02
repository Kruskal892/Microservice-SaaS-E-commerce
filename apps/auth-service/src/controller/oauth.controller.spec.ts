import { ValidationError } from '@packages/error-handler';
import prisma from '@packages/libs/prisma';
import type { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { googleAuthCallback, startGoogleAuth } from './oauth.controller';
import {
  consumeOAuthState,
  createOAuthState,
  OAuthFlowError,
  sha256Hex,
  verifyGoogleCodeAndIdToken,
} from '../utils/google-oauth';

jest.mock('@packages/libs/redis', () => ({
  __esModule: true,
  default: {
    status: 'ready',
    set: jest.fn(),
    eval: jest.fn(),
  },
}));

jest.mock('@packages/libs/prisma', () => ({
  __esModule: true,
  default: {
    oauth_accounts: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    users: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    sellers: {
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
  },
}));

jest.mock('../utils/google-oauth', () => {
  const actual = jest.requireActual('../utils/google-oauth');
  return {
    ...actual,
    createOAuthState: jest.fn(),
    consumeOAuthState: jest.fn(),
    verifyGoogleCodeAndIdToken: jest.fn(),
  };
});

function createResponse() {
  const res = {
    set: jest.fn(),
    cookie: jest.fn(),
    clearCookie: jest.fn(),
    redirect: jest.fn(),
  };
  res.set.mockReturnValue(res);
  return res;
}

const originalEnv = { ...process.env };

beforeEach(() => {
  jest.resetAllMocks();
  process.env.GOOGLE_CLIENT_ID = 'client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'client-secret';
  process.env.GOOGLE_CALLBACK_URL =
    'http://localhost:8080/api/auth/google/callback';
  process.env.CLIENT_APP_URL = 'http://localhost:3000';
  process.env.VENDOR_APP_URL = 'http://localhost:3001';
  process.env.JWT_ACCESS_TOKEN_SECRET = 'test-access-secret';
  process.env.JWT_REFRESH_TOKEN_SECRET = 'test-refresh-secret';
  process.env.COOKIE_SECURE = 'false';
  process.env.COOKIE_SAME_SITE = 'lax';
});

afterAll(() => {
  process.env = originalEnv;
});

test('startGoogleAuth rejects invalid portal with ValidationError', async () => {
  const res = createResponse();
  const next = jest.fn();

  await startGoogleAuth(
    { query: { portal: 'admin' } } as unknown as Request,
    res as unknown as Response,
    next,
  );

  expect(next).toHaveBeenCalledWith(expect.any(ValidationError));
  expect(res.redirect).not.toHaveBeenCalled();
});

test('startGoogleAuth sets oauth_state_bind cookie and redirects to Google', async () => {
  jest.mocked(createOAuthState).mockResolvedValueOnce({
    state: 'state-token',
    codeChallenge: 'pkce-challenge',
    nonce: 'oidc-nonce',
    browserBindToken: 'bind-token',
  });
  const res = createResponse();
  const next = jest.fn();

  await startGoogleAuth(
    { query: { portal: 'client', returnTo: '/profile' } } as unknown as Request,
    res as unknown as Response,
    next,
  );

  expect(next).not.toHaveBeenCalled();
  expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(res.cookie).toHaveBeenCalledWith(
    'oauth_state_bind',
    'bind-token',
    expect.objectContaining({
      httpOnly: true,
      sameSite: 'lax',
      path: '/api/auth/google/callback',
    }),
  );
  expect(res.redirect).toHaveBeenCalledWith(
    302,
    expect.stringContaining('https://accounts.google.com/o/oauth2/v2/auth'),
  );
});

test('googleAuthCallback clears bind cookie and redirects with oauth_cancelled on access_denied', async () => {
  jest.mocked(consumeOAuthState).mockResolvedValueOnce({
    portal: 'client',
    returnTo: '/',
    codeVerifier: 'verifier',
    nonce: 'nonce',
    bindHash: sha256Hex('bind-token'),
    createdAt: Date.now(),
  });
  const res = createResponse();

  await googleAuthCallback(
    {
      query: { error: 'access_denied', state: 'state-1' },
      cookies: { oauth_state_bind: 'bind-token' },
    } as unknown as Request,
    res as unknown as Response,
  );

  expect(res.clearCookie).toHaveBeenCalledWith(
    'oauth_state_bind',
    expect.objectContaining({ path: '/api/auth/google/callback' }),
  );
  expect(res.redirect).toHaveBeenCalledWith(
    302,
    'http://localhost:3000/login?auth_error=oauth_cancelled',
  );
  expect(res.cookie).not.toHaveBeenCalled();
});

test('googleAuthCallback rejects missing or mismatched oauth_state_bind cookie', async () => {
  jest.mocked(consumeOAuthState).mockResolvedValueOnce({
    portal: 'client',
    returnTo: '/',
    codeVerifier: 'verifier',
    nonce: 'nonce',
    bindHash: sha256Hex('expected-bind-token'),
    createdAt: Date.now(),
  });
  const res = createResponse();

  await googleAuthCallback(
    {
      query: { code: 'google-code', state: 'state-1' },
      cookies: { oauth_state_bind: 'attacker-bind-token' },
    } as unknown as Request,
    res as unknown as Response,
  );

  expect(res.redirect).toHaveBeenCalledWith(
    302,
    'http://localhost:3000/login?auth_error=oauth_state_invalid',
  );
  expect(verifyGoogleCodeAndIdToken).not.toHaveBeenCalled();
});

test('googleAuthCallback provisions new client user, sets isolated cookies, and redirects', async () => {
  const bindToken = 'valid-bind-token';
  jest.mocked(consumeOAuthState).mockResolvedValueOnce({
    portal: 'client',
    returnTo: '/profile',
    codeVerifier: 'verifier',
    nonce: 'nonce-1',
    bindHash: sha256Hex(bindToken),
    createdAt: Date.now(),
  });
  jest.mocked(verifyGoogleCodeAndIdToken).mockResolvedValueOnce({
    sub: 'google-sub-1',
    email: 'alex@gmail.com',
    name: 'Alex Smith',
    avatarUrl: 'https://lh3.googleusercontent.com/photo',
  });
  jest.mocked(prisma.oauth_accounts.findUnique).mockResolvedValueOnce(null);
  jest.mocked(prisma.users.findUnique).mockResolvedValueOnce(null);
  jest.mocked(prisma.users.create).mockResolvedValueOnce({
    id: 'user-123',
    name: 'Alex Smith',
    email: 'alex@gmail.com',
    emailVerified: true,
    password: null,
    avatarUrl: 'https://lh3.googleusercontent.com/photo',
    following: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const res = createResponse();
  await googleAuthCallback(
    {
      query: { code: 'google-code', state: 'state-1' },
      cookies: { oauth_state_bind: bindToken },
    } as unknown as Request,
    res as unknown as Response,
  );

  expect(prisma.users.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      email: 'alex@gmail.com',
      emailVerified: true,
      password: null,
    }),
  });
  expect(res.cookie).toHaveBeenCalledWith(
    'access_token',
    expect.any(String),
    expect.objectContaining({ httpOnly: true, sameSite: 'lax', secure: false }),
  );
  expect(res.cookie).toHaveBeenCalledWith(
    'refresh_token',
    expect.any(String),
    expect.objectContaining({ httpOnly: true, sameSite: 'lax', secure: false }),
  );

  const accessToken = res.cookie.mock.calls[0][1] as string;
  expect(jwt.verify(accessToken, 'test-access-secret')).toMatchObject({
    id: 'user-123',
    role: 'user',
  });
  expect(res.redirect).toHaveBeenCalledWith(
    302,
    'http://localhost:3000/profile',
  );
});

test('googleAuthCallback auto-links existing client email without overwriting password', async () => {
  const bindToken = 'valid-bind-token';
  jest.mocked(consumeOAuthState).mockResolvedValueOnce({
    portal: 'client',
    returnTo: '/',
    codeVerifier: 'verifier',
    nonce: 'nonce-1',
    bindHash: sha256Hex(bindToken),
    createdAt: Date.now(),
  });
  jest.mocked(verifyGoogleCodeAndIdToken).mockResolvedValueOnce({
    sub: 'google-sub-2',
    email: 'existing@gmail.com',
    name: 'Existing User',
    avatarUrl: 'https://lh3.googleusercontent.com/photo2',
  });
  jest.mocked(prisma.oauth_accounts.findUnique).mockResolvedValueOnce(null);
  jest.mocked(prisma.users.findUnique).mockResolvedValueOnce({
    id: 'existing-user-id',
    name: 'Existing User',
    email: 'existing@gmail.com',
    emailVerified: false,
    password: 'bcrypt-password-hash',
    avatarUrl: null,
    following: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  const res = createResponse();
  await googleAuthCallback(
    {
      query: { code: 'google-code', state: 'state-2' },
      cookies: { oauth_state_bind: bindToken },
    } as unknown as Request,
    res as unknown as Response,
  );

  expect(prisma.oauth_accounts.create).toHaveBeenCalledWith({
    data: {
      provider: 'GOOGLE',
      providerAccountId: 'google-sub-2',
      portal: 'CLIENT',
      providerEmail: 'existing@gmail.com',
      userId: 'existing-user-id',
    },
  });
  expect(prisma.users.update).toHaveBeenCalledWith({
    where: { id: 'existing-user-id' },
    data: {
      emailVerified: true,
      avatarUrl: 'https://lh3.googleusercontent.com/photo2',
    },
  });
  expect(prisma.users.create).not.toHaveBeenCalled();
  expect(res.redirect).toHaveBeenCalledWith(302, 'http://localhost:3000/');
});

test('googleAuthCallback redirects with email_unverified when Google email is unverified', async () => {
  const bindToken = 'valid-bind-token';
  jest.mocked(consumeOAuthState).mockResolvedValueOnce({
    portal: 'client',
    returnTo: '/',
    codeVerifier: 'verifier',
    nonce: 'nonce-1',
    bindHash: sha256Hex(bindToken),
    createdAt: Date.now(),
  });
  jest
    .mocked(verifyGoogleCodeAndIdToken)
    .mockRejectedValueOnce(
      new OAuthFlowError('email_unverified', 'Email not verified'),
    );

  const res = createResponse();
  await googleAuthCallback(
    {
      query: { code: 'google-code', state: 'state-3' },
      cookies: { oauth_state_bind: bindToken },
    } as unknown as Request,
    res as unknown as Response,
  );

  expect(res.redirect).toHaveBeenCalledWith(
    302,
    'http://localhost:3000/login?auth_error=email_unverified',
  );
  expect(res.cookie).not.toHaveBeenCalled();
});
