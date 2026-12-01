import redis from '@packages/libs/redis';
import crypto from 'node:crypto';
import {
  buildGoogleAuthorizationUrl,
  consumeOAuthState,
  createOAuthState,
  generatePkcePair,
  OAuthFlowError,
  oauthStateKey,
  sha256Hex,
  validateReturnTo,
  verifyBrowserBindToken,
  verifyGoogleCodeAndIdToken,
} from './google-oauth';

const mockGetToken = jest.fn();
const mockVerifyIdToken = jest.fn();

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    getToken: mockGetToken,
    verifyIdToken: mockVerifyIdToken,
  })),
}));

jest.mock('@packages/libs/redis', () => ({
  __esModule: true,
  default: {
    status: 'ready',
    set: jest.fn(),
    eval: jest.fn(),
  },
}));

const testConfig = {
  clientId: 'test-client-id.apps.googleusercontent.com',
  clientSecret: 'test-client-secret',
  callbackUrl: 'http://localhost:8080/api/auth/google/callback',
};

beforeEach(() => {
  jest.resetAllMocks();
  (redis as { status: string }).status = 'ready';
  jest.mocked(redis.set).mockResolvedValue('OK');
});

test('generatePkcePair computes S256 base64url challenge matching verifier', () => {
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const expected = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  expect(codeChallenge).toBe(expected);
  expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
});

test('validateReturnTo allows safe relative paths and rejects open redirects', () => {
  expect(validateReturnTo('/profile')).toBe('/profile');
  expect(validateReturnTo('/orders?tab=active#latest')).toBe(
    '/orders?tab=active#latest',
  );
  for (const unsafe of [
    undefined,
    null,
    '',
    'https://evil.com',
    '//evil.com',
    '/\\evil.com',
    '/profile\r\nX-Injected: 1',
    'javascript:alert(1)',
  ]) {
    expect(validateReturnTo(unsafe)).toBe('/');
  }
});

test('verifyBrowserBindToken uses constant-time hash comparison', () => {
  const token = 'random-browser-bind-token';
  const hash = sha256Hex(token);
  expect(verifyBrowserBindToken(token, hash)).toBe(true);
  expect(verifyBrowserBindToken('different-token', hash)).toBe(false);
  expect(verifyBrowserBindToken(undefined, hash)).toBe(false);
  expect(verifyBrowserBindToken(token, 'not-a-sha256')).toBe(false);
});

test('createOAuthState stores hashed key with 300s TTL and consumeOAuthState consumes once', async () => {
  const created = await createOAuthState('client', '/profile');
  expect(redis.set).toHaveBeenCalledWith(
    oauthStateKey(created.state),
    expect.any(String),
    'EX',
    300,
    'NX',
  );

  const storedJson = jest.mocked(redis.set).mock.calls[0][1] as string;
  jest.mocked(redis.eval).mockResolvedValueOnce(storedJson).mockResolvedValueOnce(null);

  const first = await consumeOAuthState(created.state);
  expect(first).toMatchObject({
    portal: 'client',
    returnTo: '/profile',
    nonce: created.nonce,
    bindHash: sha256Hex(created.browserBindToken),
  });

  const replay = await consumeOAuthState(created.state);
  expect(replay).toBeNull();
});

test('createOAuthState fails closed when Redis is not ready', async () => {
  (redis as { status: string }).status = 'reconnecting';
  await expect(createOAuthState('client', '/')).rejects.toMatchObject({
    code: 'oauth_unavailable',
  });
});

test('buildGoogleAuthorizationUrl sets PKCE S256, openid scopes, and select_account prompt', () => {
  const url = new URL(
    buildGoogleAuthorizationUrl(testConfig, {
      state: 'state-123',
      codeChallenge: 'challenge-123',
      nonce: 'nonce-123',
    }),
  );
  expect(url.origin + url.pathname).toBe(
    'https://accounts.google.com/o/oauth2/v2/auth',
  );
  expect(url.searchParams.get('client_id')).toBe(testConfig.clientId);
  expect(url.searchParams.get('redirect_uri')).toBe(testConfig.callbackUrl);
  expect(url.searchParams.get('scope')).toBe('openid email profile');
  expect(url.searchParams.get('code_challenge')).toBe('challenge-123');
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('nonce')).toBe('nonce-123');
  expect(url.searchParams.get('prompt')).toBe('select_account');
});

test('verifyGoogleCodeAndIdToken returns normalized profile on valid verified ID token', async () => {
  mockGetToken.mockResolvedValueOnce({ tokens: { id_token: 'valid-id-token' } });
  mockVerifyIdToken.mockResolvedValueOnce({
    getPayload: () => ({
      iss: 'https://accounts.google.com',
      sub: 'google-sub-123',
      email: ' Alex@Gmail.COM ',
      email_verified: true,
      name: ' Alex Smith ',
      picture: 'https://lh3.googleusercontent.com/avatar',
      nonce: 'expected-nonce',
    }),
  });

  const profile = await verifyGoogleCodeAndIdToken({
    code: 'auth-code',
    codeVerifier: 'verifier',
    expectedNonce: 'expected-nonce',
    config: testConfig,
  });

  expect(profile).toEqual({
    sub: 'google-sub-123',
    email: 'alex@gmail.com',
    name: 'Alex Smith',
    avatarUrl: 'https://lh3.googleusercontent.com/avatar',
  });
});

test('verifyGoogleCodeAndIdToken rejects unverified emails and nonce mismatches', async () => {
  mockGetToken.mockResolvedValueOnce({ tokens: { id_token: 'id-token-1' } });
  mockVerifyIdToken.mockResolvedValueOnce({
    getPayload: () => ({
      iss: 'https://accounts.google.com',
      sub: 'google-sub-123',
      email: 'alex@gmail.com',
      email_verified: false,
      nonce: 'expected-nonce',
    }),
  });

  await expect(
    verifyGoogleCodeAndIdToken({
      code: 'auth-code',
      codeVerifier: 'verifier',
      expectedNonce: 'expected-nonce',
      config: testConfig,
    }),
  ).rejects.toThrow(OAuthFlowError);

  mockGetToken.mockResolvedValueOnce({ tokens: { id_token: 'id-token-2' } });
  mockVerifyIdToken.mockResolvedValueOnce({
    getPayload: () => ({
      iss: 'https://accounts.google.com',
      sub: 'google-sub-123',
      email: 'alex@gmail.com',
      email_verified: true,
      nonce: 'wrong-nonce',
    }),
  });

  await expect(
    verifyGoogleCodeAndIdToken({
      code: 'auth-code',
      codeVerifier: 'verifier',
      expectedNonce: 'expected-nonce',
      config: testConfig,
    }),
  ).rejects.toMatchObject({ code: 'oauth_state_invalid' });
});
