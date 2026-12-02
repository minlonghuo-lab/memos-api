import { errorResponse } from './auth.js';

export const TRUSTED_INTERNAL_USER = Symbol('memos.trustedInternalUser');
export const INTERNAL_OWNER_REQUEST = Symbol('memos.internalOwnerRequest');

const POSITIVE_ID = /^[1-9]\d{0,15}$/;

/**
 * Strictly allowlists only the Memos v1 endpoints and HTTP methods required by longBlog-iOS.
 * Excludes system settings, identity providers, access-token management, auth endpoints,
 * webhooks, and arbitrary JSON externalLink resource creation.
 */
export function isAllowedOwnerRoute(method, pathname) {
  if (pathname === '/api/v1/user/me') {
    return method === 'GET';
  }
  if (pathname === '/api/v1/memo') {
    return method === 'GET' || method === 'POST';
  }
  const memoMatch = /^\/api\/v1\/memo\/([^/]+)(?:\/(organizer))?$/.exec(pathname);
  if (memoMatch) {
    const [, id, sub] = memoMatch;
    if (!POSITIVE_ID.test(id)) return false;
    if (sub === 'organizer') return method === 'POST';
    return method === 'GET' || method === 'PATCH' || method === 'DELETE';
  }
  if (pathname === '/api/v1/tag') {
    return method === 'GET' || method === 'POST';
  }
  if (pathname === '/api/v1/tag/delete') {
    return method === 'POST';
  }
  if (pathname === '/api/v1/resource') {
    return method === 'GET';
  }
  if (pathname === '/api/v1/resource/blob') {
    return method === 'POST';
  }
  const resourceMatch = /^\/api\/v1\/resource\/([^/]+)(?:\/(file))?$/.exec(pathname);
  if (resourceMatch) {
    const [, id, sub] = resourceMatch;
    if (!POSITIVE_ID.test(id)) return false;
    if (sub === 'file') return method === 'GET' || method === 'HEAD';
    return method === 'DELETE';
  }
  return false;
}

function primaryDb(db) {
  return typeof db?.withSession === 'function' ? db.withSession('first-primary') : db;
}

export async function resolveInternalOwnerUser(db, memosUserId) {
  if (!Number.isSafeInteger(memosUserId) || memosUserId <= 0) {
    return { error: errorResponse('Invalid internal Memos user ID', 403) };
  }
  if (!db) {
    return { error: errorResponse('Database binding unavailable', 503) };
  }
  let dbUser;
  try {
    const sessionDb = primaryDb(db);
    dbUser = await sessionDb.prepare(`
      SELECT id, username, nickname, email, avatar_url, is_admin, role, row_status
      FROM users
      WHERE id = ?
    `).bind(memosUserId).first();
  } catch (err) {
    console.error(JSON.stringify({
      message: 'internal_owner_user_lookup_failed',
      error: err instanceof Error ? err.message : 'db_error',
    }));
    return { error: errorResponse('Failed to verify Memos user', 503) };
  }
  if (!dbUser) {
    return { error: errorResponse('Bound Memos user not found', 403) };
  }
  const role = dbUser.role || (dbUser.is_admin ? 'admin' : 'user');
  // Preserve compatibility with legacy host accounts while refusing archived non-host accounts.
  if (dbUser.row_status === 1 && role !== 'host') {
    return { error: errorResponse('Bound Memos user is archived', 403) };
  }
  return {
    user: {
      id: dbUser.id,
      username: dbUser.username,
      nickname: dbUser.nickname,
      email: dbUser.email || '',
      avatarUrl: dbUser.avatar_url || '',
      isAdmin: Boolean(dbUser.is_admin) || ['host', 'admin'].includes(role),
      is_admin: Boolean(dbUser.is_admin) || ['host', 'admin'].includes(role),
      role,
    },
  };
}

export function buildSanitizedOwnerRequest(request, user) {
  if (!(request instanceof Request)) {
    return { error: errorResponse('Invalid internal request', 400) };
  }
  const method = request.method.toUpperCase();
  let incomingUrl;
  try {
    incomingUrl = new URL(request.url);
  } catch {
    return { error: errorResponse('Invalid internal request URL', 400) };
  }

  if (!isAllowedOwnerRoute(method, incomingUrl.pathname)) {
    return { error: errorResponse('Endpoint not permitted on internal owner entrypoint', 403) };
  }

  const creatorId = incomingUrl.searchParams.get('creatorId');
  if (creatorId !== null && creatorId !== String(user.id)) {
    return { error: errorResponse('creatorId must match bound owner account', 403) };
  }
  const creatorUsername = incomingUrl.searchParams.get('creatorUsername');
  if (creatorUsername !== null && creatorUsername !== user.username) {
    return { error: errorResponse('creatorUsername must match bound owner account', 403) };
  }
  const tagUserId = incomingUrl.searchParams.get('userId');
  if (tagUserId !== null && tagUserId !== String(user.id) && tagUserId !== user.username) {
    return { error: errorResponse('userId must match bound owner account', 403) };
  }

  incomingUrl.searchParams.delete('token');

  const headers = new Headers();
  const allowedHeaderNames = [
    'content-type',
    'content-length',
    'accept',
    'range',
    'if-range',
    'if-none-match',
    'cache-control',
  ];
  for (const name of allowedHeaderNames) {
    const val = request.headers.get(name);
    if (val !== null) headers.set(name, val);
  }

  const hasBody = !['GET', 'HEAD'].includes(method) && request.body !== null;
  const init = {
    method,
    headers,
    redirect: 'manual',
    ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
  };
  return { request: new Request(incomingUrl.toString(), init) };
}

export async function dispatchInternalOwnerRequest(app, env, ctx, memosUserId, request) {
  if (String(env?.MEMOS_INTERNAL_OWNER_ENABLED ?? 'true').toLowerCase() === 'false') {
    return errorResponse('Internal Memos owner entrypoint is disabled', 503);
  }
  const { user, error: userError } = await resolveInternalOwnerUser(env?.DB, memosUserId);
  if (userError) return userError;

  const { request: cleanRequest, error: reqError } = buildSanitizedOwnerRequest(request, user);
  if (reqError) return reqError;

  const internalEnv = {
    ...env,
    [TRUSTED_INTERNAL_USER]: user,
    [INTERNAL_OWNER_REQUEST]: true,
  };
  const execCtx = ctx && typeof ctx.waitUntil === 'function'
    ? ctx
    : { waitUntil() {}, passThroughOnException() {} };
  const response = await app.fetch(cleanRequest, internalEnv, execCtx);
  const outHeaders = new Headers(response.headers);
  outHeaders.set('Cache-Control', 'private, no-store');
  outHeaders.set('CDN-Cache-Control', 'no-store');
  outHeaders.set('Cloudflare-CDN-Cache-Control', 'no-store');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: outHeaders,
  });
}
