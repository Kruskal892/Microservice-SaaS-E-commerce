import redis from '@packages/libs/redis';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import crypto from 'node:crypto';

export type OAuthPortal = 'client' | 'vendor';

export type OAuthErrorCode =
  | 'oauth_cancelled'
  | 'oauth_state_invalid'
  | 'email_unverified'
  | 'oauth_unavailable'
  | 'oauth_failed';

export type OAuthStateRecord = {
  portal: OAuthPortal;
  returnTo: string;
  codeVerifier: string;
  nonce: string;
  bindHash: string;
  createdAt: number;
};

export type VerifiedGoogleProfile = {
  sub: string;
  email: string;
  name: string;
  avatarUrl: string | null;
};

export type GoogleOAuthConfig = {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
};

export const OAUTH_STATE_TTL_SECONDS = 300;
const OAUTH_STATE_PREFIX = 'oauth:state:';
const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_TIMEOUT_MS = 8_000;
const VALID_GOOGLE_ISSUERS = new Set([
  'https://accounts.google.com',
  'accounts.google.com',
]);

const CONSUME_STATE_LUA = `
local val = redis.call('GET', KEYS[1])
if not val then return nil end
redis.call('DEL', KEYS[1])
return val
`;

export class OAuthFlowError extends Error {
  public readonly code: OAuthErrorCode;

  constructor(code: OAuthErrorCode, message: string) {
    super(message);
    this.name = 'OAuthFlowError';
    this.code = code;
  }
}

export function isOAuthPortal(value: unknown): value is OAuthPortal {
  return value === 'client' || value === 'vendor';
}

export function getGoogleOAuthConfig(): GoogleOAuthConfig | null {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const callbackUrl = process.env.GOOGLE_CALLBACK_URL?.trim();

  if (!clientId || !clientSecret || !callbackUrl) {
    return null;
  }

  return { clientId, clientSecret, callbackUrl };
}

export function getPortalOrigin(portal: OAuthPortal): string {
  const raw =
    portal === 'vendor'
      ? process.env.VENDOR_APP_URL?.trim() || 'http://localhost:3001'
      : process.env.CLIENT_APP_URL?.trim() || 'http://localhost:3000';
  return raw.replace(/\/+$/, '');
}

function hasUnsafePathChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

export function validateReturnTo(raw: unknown): string {
  if (typeof raw !== 'string') return '/';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return '/';
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  if (hasUnsafePathChar(trimmed)) return '/';

  try {
    const parsed = new URL(trimmed, 'http://localhost');
    if (parsed.origin !== 'http://localhost') return '/';
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return '/';
  }
}

export function buildPortalRedirectUrl(
  portal: OAuthPortal,
  path: string,
): string {
  return `${getPortalOrigin(portal)}${validateReturnTo(path)}`;
}

export function buildPortalErrorRedirectUrl(
  portal: OAuthPortal,
  errorCode: OAuthErrorCode,
): string {
  const url = new URL('/login', getPortalOrigin(portal));
  url.searchParams.set('auth_error', errorCode);
  return url.toString();
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function oauthStateKey(state: string): string {
  return `${OAUTH_STATE_PREFIX}${sha256Hex(state)}`;
}

export function generatePkcePair(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto
    .createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  return { codeVerifier, codeChallenge };
}

export function verifyBrowserBindToken(
  incomingToken: unknown,
  expectedBindHash: string,
): boolean {
  if (typeof incomingToken !== 'string' || !incomingToken) {
    return false;
  }
  if (!/^[a-f0-9]{64}$/i.test(expectedBindHash)) {
    return false;
  }

  const actualHash = sha256Hex(incomingToken);
  const actualBuffer = Buffer.from(actualHash, 'hex');
  const expectedBuffer = Buffer.from(expectedBindHash, 'hex');
  if (actualBuffer.length !== expectedBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuffer, expectedBuffer);
}

export async function createOAuthState(
  portal: OAuthPortal,
  returnTo: unknown,
): Promise<{
  state: string;
  codeChallenge: string;
  nonce: string;
  browserBindToken: string;
}> {
  if (redis.status !== 'ready') {
    throw new OAuthFlowError('oauth_unavailable', 'Redis is not ready');
  }

  const state = crypto.randomBytes(32).toString('base64url');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const nonce = crypto.randomBytes(16).toString('base64url');
  const browserBindToken = crypto.randomBytes(32).toString('base64url');

  const record: OAuthStateRecord = {
    portal,
    returnTo: validateReturnTo(returnTo),
    codeVerifier,
    nonce,
    bindHash: sha256Hex(browserBindToken),
    createdAt: Date.now(),
  };

  const stored = await redis.set(
    oauthStateKey(state),
    JSON.stringify(record),
    'EX',
    OAUTH_STATE_TTL_SECONDS,
    'NX',
  );

  if (stored !== 'OK') {
    throw new OAuthFlowError(
      'oauth_unavailable',
      'Unable to persist OAuth state',
    );
  }

  return { state, codeChallenge, nonce, browserBindToken };
}

export async function consumeOAuthState(
  state: unknown,
): Promise<OAuthStateRecord | null> {
  if (typeof state !== 'string' || !state.trim() || state.length > 512) {
    return null;
  }
  if (redis.status !== 'ready') {
    throw new OAuthFlowError('oauth_unavailable', 'Redis is not ready');
  }

  const raw = await redis.eval(CONSUME_STATE_LUA, 1, oauthStateKey(state));
  if (typeof raw !== 'string') {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as Partial<OAuthStateRecord>;
    if (
      !isOAuthPortal(parsed.portal) ||
      typeof parsed.returnTo !== 'string' ||
      typeof parsed.codeVerifier !== 'string' ||
      typeof parsed.nonce !== 'string' ||
      typeof parsed.bindHash !== 'string'
    ) {
      return null;
    }

    return {
      portal: parsed.portal,
      returnTo: validateReturnTo(parsed.returnTo),
      codeVerifier: parsed.codeVerifier,
      nonce: parsed.nonce,
      bindHash: parsed.bindHash,
      createdAt:
        typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function buildGoogleAuthorizationUrl(
  config: GoogleOAuthConfig,
  params: {
    state: string;
    codeChallenge: string;
    nonce: string;
  },
): string {
  const url = new URL(GOOGLE_AUTH_ENDPOINT);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.callbackUrl);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', params.state);
  url.searchParams.set('nonce', params.nonce);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new OAuthFlowError('oauth_unavailable', 'Google OAuth request timed out'),
      );
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function verifyGoogleCodeAndIdToken(params: {
  code: string;
  codeVerifier: string;
  expectedNonce: string;
  config?: GoogleOAuthConfig;
}): Promise<VerifiedGoogleProfile> {
  const config = params.config ?? getGoogleOAuthConfig();
  if (!config) {
    throw new OAuthFlowError(
      'oauth_unavailable',
      'Google OAuth is not configured',
    );
  }

  const client = new OAuth2Client(
    config.clientId,
    config.clientSecret,
    config.callbackUrl,
  );

  let idToken: string | null | undefined;
  try {
    const tokenResponse = await withTimeout(
      client.getToken({
        code: params.code,
        codeVerifier: params.codeVerifier,
        redirect_uri: config.callbackUrl,
      }),
      GOOGLE_TOKEN_TIMEOUT_MS,
    );
    idToken = tokenResponse.tokens.id_token;
  } catch (error) {
    if (error instanceof OAuthFlowError) throw error;
    throw new OAuthFlowError(
      'oauth_failed',
      'Failed to exchange Google authorization code',
    );
  }

  if (!idToken) {
    throw new OAuthFlowError(
      'oauth_failed',
      'Google token response did not include an ID token',
    );
  }

  let payload: TokenPayload | undefined;
  try {
    const ticket = await withTimeout(
      client.verifyIdToken({
        idToken,
        audience: config.clientId,
      }),
      GOOGLE_TOKEN_TIMEOUT_MS,
    );
    payload = ticket.getPayload();
  } catch (error) {
    if (error instanceof OAuthFlowError) throw error;
    throw new OAuthFlowError(
      'oauth_failed',
      'Failed to verify Google ID token',
    );
  }

  if (!payload || !payload.iss || !VALID_GOOGLE_ISSUERS.has(payload.iss)) {
    throw new OAuthFlowError('oauth_failed', 'Invalid Google ID token issuer');
  }

  if (!payload.nonce || payload.nonce !== params.expectedNonce) {
    throw new OAuthFlowError(
      'oauth_state_invalid',
      'Google ID token nonce mismatch',
    );
  }

  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    throw new OAuthFlowError('oauth_failed', 'Missing Google subject claim');
  }

  if (typeof payload.email !== 'string' || !payload.email.trim()) {
    throw new OAuthFlowError('oauth_failed', 'Missing Google email claim');
  }

  if (payload.email_verified !== true) {
    throw new OAuthFlowError(
      'email_unverified',
      'Google account email is not verified',
    );
  }

  const email = payload.email.trim().toLowerCase();
  const displayName = (payload.name?.trim() || email.split('@')[0]).slice(
    0,
    100,
  );
  const avatarUrl =
    typeof payload.picture === 'string' && payload.picture.trim()
      ? payload.picture.trim()
      : null;

  return {
    sub: payload.sub,
    email,
    name: displayName,
    avatarUrl,
  };
}
