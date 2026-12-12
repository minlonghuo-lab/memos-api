import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { generateJWT } from '../src/server/utils/jwt.js';

const jwtSecret = 'unit-test-memos-jwt-secret-do-not-use-in-prod';
let mf, db, syncCalls, bundledServer;

before(async () => {
  syncCalls = [];
  const indexBundle = await build({
    entryPoints: ['src/server/index.js'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
  });
  bundledServer = await import(`data:text/javascript;base64,${Buffer.from(indexBundle.outputFiles[0].text).toString('base64')}`);

  const memosBundle = await build({
    entryPoints: ['src/server/worker.js'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    external: ['cloudflare:workers'],
  });

  const callerScript = `
    export default {
      async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === '/__direct_entrypoint_fetch') {
          return env.MEMOS_OWNER.fetch(request);
        }
        const rawUid = request.headers.get('x-test-owner-uid');
        const uid = rawUid === 'NaN' ? Number.NaN : Number(rawUid || '1');
        const forwardHeaders = new Headers(request.headers);
        forwardHeaders.delete('x-test-owner-uid');
        const hasBody = !['GET', 'HEAD'].includes(request.method) && request.body !== null;
        const forwardReq = new Request('https://shuoshuo.ssaw.top' + url.pathname + url.search, {
          method: request.method,
          headers: forwardHeaders,
          ...(hasBody ? { body: request.body, duplex: 'half' } : {}),
        });
        return env.MEMOS_OWNER.handleOwnerRequest(uid, forwardReq);
      }
    };
  `;

  const syncReceiverScript = `
    let count = 0;
    let bodies = [];
    export default {
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/__counts') {
          return Response.json({ count, bodies });
        }
        if (url.pathname === '/__reset') {
          count = 0;
          bodies = [];
          return Response.json({ ok: true });
        }
        count += 1;
        bodies.push(await request.text());
        return Response.json({ ok: true });
      }
    };
  `;

  mf = new Miniflare({
    workers: [
      {
        name: 'caller-gateway',
        modules: true,
        script: callerScript,
        compatibilityDate: '2025-05-01',
        compatibilityFlags: ['nodejs_compat'],
        serviceBindings: {
          MEMOS_OWNER: { name: 'memos-api', entrypoint: 'MemosOwnerEntrypoint' },
        },
      },
      {
        name: 'memos-api',
        modules: true,
        script: memosBundle.outputFiles[0].text,
        compatibilityDate: '2025-05-01',
        compatibilityFlags: ['nodejs_compat'],
        d1Databases: { DB: 'memos-test-db' },
        r2Buckets: { BUCKET: 'memos-test-bucket' },
        serviceBindings: {
          ASSETS: async () => new Response('spa-fallback', { status: 200 }),
        },
        bindings: {
          JWT_SECRET: jwtSecret,
          TIMEZONE: 'Asia/Shanghai',
          MEMOS_INTERNAL_OWNER_ENABLED: 'true',
        },
      },
      {
        name: 'sync-receiver',
        modules: true,
        script: syncReceiverScript,
        compatibilityDate: '2025-05-01',
      },
    ],
  });

  db = await mf.getD1Database('DB', 'memos-api');
  const schema = (await readFile('schema.sql', 'utf8')).replace(/--[^\n]*/g, '');
  await db.batch(schema.split(';').map(s => s.trim()).filter(Boolean).map(s => db.prepare(s)));

  // Seed owner id=1 with legacy host + row_status=1 (ARCHIVED) matching live production Epochwl,
  // user id=2 as another regular user, and user id=3 as an archived regular user.
  await db.batch([
    db.prepare(`
      INSERT INTO users (id, username, nickname, password_hash, email, is_admin, role, row_status)
      VALUES
        (1, 'Epochwl', 'Wenlong', 'hash1', 'owner@example.com', 1, 'host', 1),
        (2, 'other', 'Other User', 'hash2', 'other@example.com', 0, 'user', 0),
        (3, 'archived_user', 'Archived', 'hash3', 'arch@example.com', 0, 'user', 1)
    `),
    db.prepare(`
      INSERT INTO api_tokens (id, user_id, name, token, is_active)
      VALUES (1, 1, 'MoeMemos-Hex', ?, 1)
    `).bind('a'.repeat(64)),
    db.prepare(`
      INSERT INTO memos (id, creator_id, content, visibility, row_status, created_ts, updated_ts, display_ts)
      VALUES
        (200, 2, 'Other private secret memo', 'PRIVATE', 'NORMAL', 1700000000, 1700000000, 1700000000),
        (201, 2, 'Other public memo', 'PUBLIC', 'NORMAL', 1700000000, 1700000000, 1700000000)
    `),
    db.prepare(`
      INSERT INTO resources (id, creator_id, filename, filepath, type, size, created_ts)
      VALUES (200, 2, 'other.txt', '2_other.txt', 'text/plain', 5, 1700000000)
    `),
    db.prepare('INSERT INTO memo_resources (memo_id, resource_id) VALUES (201, 200)'),
    db.prepare("INSERT INTO tags (id, name) VALUES (200, 'legacy shared tag')"),
    db.prepare('INSERT INTO memo_tags (memo_id, tag_id) VALUES (201, 200)'),
    db.prepare("UPDATE users SET avatar_url = 'https://example.com/avatar.png' WHERE id = 1"),
  ]);
});

after(async () => {
  await mf?.dispose();
});

const callViaGateway = (path, init = {}) =>
  mf.dispatchFetch(`http://caller.local${path}`, init);

test('MemosOwnerEntrypoint enforces allowlist, rejects direct fetch and header spoofing, and preserves legacy host+archived owner', async () => {
  const directFetch = await callViaGateway('/__direct_entrypoint_fetch');
  assert.equal(directFetch.status, 403);

  const meRes = await callViaGateway('/api/v1/user/me');
  assert.equal(meRes.status, 200);
  assert.equal(meRes.headers.get('cache-control'), 'private, no-store');
  const me = await meRes.json();
  assert.equal(me.id, 1);
  assert.equal(me.username, 'Epochwl');
  assert.equal(me.role, 'HOST');
  assert.equal(me.rowStatus, 'ARCHIVED');

  // Archived non-host user must be rejected on internal entrypoint.
  const archivedRes = await callViaGateway('/api/v1/user/me', {
    headers: { 'x-test-owner-uid': '3' },
  });
  assert.equal(archivedRes.status, 403);

  // Non-existent user must be rejected.
  const missingRes = await callViaGateway('/api/v1/user/me', {
    headers: { 'x-test-owner-uid': '9999' },
  });
  assert.equal(missingRes.status, 403);

  // Disallowed administrative / token / external-link endpoints must be rejected with 403.
  for (const [method, path] of [
    ['GET', '/api/v1/settings'],
    ['POST', '/api/v1/system/setting'],
    ['GET', '/api/v1/idp'],
    ['GET', '/api/v1/user/Epochwl/access-tokens'],
    ['POST', '/api/v1/user/Epochwl/access-tokens'],
    ['POST', '/api/v1/resource'],
    ['GET', '/api/v1/webhook'],
    ['POST', '/api/v1/auth/signin'],
  ]) {
    const res = await callViaGateway(path, { method });
    assert.equal(res.status, 403, `${method} ${path} should be rejected`);
  }

  // creatorId mismatch must be rejected.
  const mismatch = await callViaGateway('/api/v1/memo?creatorId=2&rowStatus=NORMAL');
  assert.equal(mismatch.status, 403);
  const conflictingFilters = await callViaGateway('/api/v1/memo?creatorId=1&creatorId=2');
  assert.equal(conflictingFilters.status, 403);

  // Public HTTP Worker must never accept spoofed internal headers without real credentials.
  const memosPublicWorker = await mf.getWorker('memos-api');
  const spoofed = await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/user/me', {
    headers: {
      'X-Memos-Owner-Id': '1',
      'X-Internal-User-Id': '1',
      'X-Forwarded-User': 'Epochwl',
    },
  });
  assert.equal(spoofed.status, 401);
});

test('iOS memo lifecycle, tags, organizer pin, ownership isolation, and single publicFeed notification work over RPC', async () => {
  // Create private memo via RPC
  const createRes = await callViaGateway('/api/v1/memo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: '今天测试统一登录 #iOS #架构',
      visibility: 'PRIVATE',
      resourceIdList: [],
    }),
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.headers.get('cache-control'), 'private, no-store');
  const created = await createRes.json();
  assert.equal(created.creatorId, 1);
  assert.equal(created.visibility, 'PRIVATE');
  assert.equal(created.rowStatus, 'NORMAL');

  // Public anonymous request cannot see owner's private memo
  const memosPublicWorker = await mf.getWorker('memos-api');
  const anonList = await (await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/memo?rowStatus=NORMAL')).json();
  assert.equal(anonList.some(m => m.id === created.id), false);

  // Owner cannot read user 2's private memo via RPC
  const otherMemo = await callViaGateway('/api/v1/memo/200');
  assert.equal(otherMemo.status, 403);

  // The mobile principal stays scoped to one account even when its web role is host.
  const ownList = await callViaGateway('/api/v1/memo?limit=30');
  assert.equal(ownList.status, 200);
  assert.deepEqual((await ownList.json()).map(m => m.id), [created.id]);
  assert.equal((await callViaGateway('/api/v1/memo/201')).status, 403);
  assert.equal((await callViaGateway('/api/v1/memo/201', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: 'Alternate text' }),
  })).status, 403);
  assert.equal((await callViaGateway('/api/v1/memo/201/organizer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  })).status, 403);
  assert.equal((await callViaGateway('/api/v1/memo/201', { method: 'DELETE' })).status, 403);
  assert.equal((await callViaGateway('/api/v1/resource/200/file')).status, 404);
  assert.equal((await callViaGateway('/api/v1/resource/200', { method: 'DELETE' })).status, 403);
  const otherPublic = await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/memo/201');
  assert.equal(otherPublic.status, 200);
  assert.equal((await otherPublic.json()).content, 'Other public memo');

  // List normal memos (paged & full sync)
  const paged = await (await callViaGateway('/api/v1/memo?creatorId=1&rowStatus=NORMAL&limit=30&offset=0')).json();
  assert.equal(paged.length, 1);
  assert.equal(paged[0].id, created.id);

  const fullSync = await (await callViaGateway('/api/v1/memo?creatorId=1&rowStatus=NORMAL')).json();
  assert.equal(fullSync.length, 1);

  // Tags list, create, delete
  const tags1 = await (await callViaGateway('/api/v1/tag')).json();
  assert.ok(tags1.includes('iOS'));
  assert.equal((await callViaGateway('/api/v1/tag', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '随笔' }),
  })).status, 200);
  assert.equal((await callViaGateway('/api/v1/tag/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '随笔' }),
  })).status, 200);
  assert.equal((await callViaGateway('/api/v1/tag/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'legacy shared tag' }),
  })).status, 409);

  // Organizer pin & PATCH archive
  const pinnedRes = await callViaGateway(`/api/v1/memo/${created.id}/organizer`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pinned: true }),
  });
  assert.equal(pinnedRes.status, 200);
  assert.equal((await pinnedRes.json()).pinned, true);

  const unarchivedDeleteRes = await callViaGateway(`/api/v1/memo/${created.id}`, { method: 'DELETE' });
  assert.equal(unarchivedDeleteRes.status, 409);
  const archiveRes = await callViaGateway(`/api/v1/memo/${created.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rowStatus: 'ARCHIVED' }),
  });
  assert.equal(archiveRes.status, 200);
  assert.equal((await archiveRes.json()).rowStatus, 'ARCHIVED');

  const delRes = await callViaGateway(`/api/v1/memo/${created.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.deepEqual(await delRes.json(), { message: 'Memo permanently deleted' });

  // Verify single notifyPublicFeed invocation and redacted empty payload via direct internal handler
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init) => {
      syncCalls.push({ url: String(url), body: init?.body, auth: init?.headers?.Authorization });
      return new Response('{}', { status: 200 });
    };
    const pending = [];
    const res = await bundledServer.handleInternalOwnerRequest(
      {
        DB: db,
        PUBLIC_FEED_SYNC_URL: 'https://shuoshuo.huowenlong.com/shuoshuo-sync',
        PUBLIC_FEED_SYNC_TOKEN: 'sync-secret',
      },
      { waitUntil(p) { pending.push(p); } },
      1,
      new Request('https://shuoshuo.ssaw.top/api/v1/memo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: 'Private secret body must never go to mirror', visibility: 'PRIVATE' }),
      })
    );
    assert.equal(res.status, 200);
    await Promise.all(pending);
    assert.equal(syncCalls.length, 1);
    assert.equal(syncCalls[0].body, '{}');
    assert.equal(syncCalls[0].auth, 'Bearer sync-secret');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('32 MiB multipart upload, Range/If-Range/HEAD/416 streaming, externalLink rejection, and resource deletion work over RPC', async () => {
  // Reject externalLink form uploads on internal entrypoint
  const extForm = new FormData();
  extForm.set('externalLink', 'https://evil.example/payload.png');
  const extEncoded = new Request('http://caller.local/api/v1/resource/blob', {
    method: 'POST',
    body: extForm,
  });
  const extRes = await callViaGateway('/api/v1/resource/blob', {
    method: 'POST',
    headers: extEncoded.headers,
    body: extEncoded.body,
    duplex: 'half',
  });
  assert.equal(extRes.status, 400);

  // Stream a full 32 MiB binary file across the Service Binding RPC boundary
  const size32MiB = 32 * 1024 * 1024;
  const payload = new Uint8Array(size32MiB);
  payload.set([0xde, 0xad, 0xbe, 0xef], 0);
  payload.set([0xca, 0xfe, 0xba, 0xbe], size32MiB - 4);

  const form = new FormData();
  form.set('file', new Blob([payload], { type: 'video/mp4' }), '测试视频-32MB.mp4');
  const uploadReq = new Request('http://caller.local/api/v1/resource/blob', {
    method: 'POST',
    body: form,
  });
  const uploadRes = await callViaGateway('/api/v1/resource/blob', {
    method: 'POST',
    headers: uploadReq.headers,
    body: uploadReq.body,
    duplex: 'half',
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = await uploadRes.json();
  assert.equal(uploaded.size, size32MiB);
  assert.equal(uploaded.creatorId, 1);
  assert.equal(uploaded.filename, '测试视频-32MB.mp4');
  assert.equal(uploaded.type, 'video/mp4');

  const listRes = await callViaGateway('/api/v1/resource');
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()).find(resource => resource.id === uploaded.id);
  assert.equal(listed.creatorId, 1);

  // HEAD request
  const headRes = await callViaGateway(`/api/v1/resource/${uploaded.id}/file`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('content-length'), String(size32MiB));
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(headRes.headers.get('cache-control'), 'private, no-store');
  const etag = headRes.headers.get('etag');
  assert.ok(etag);

  // Range tail read (206)
  const rangeRes = await callViaGateway(`/api/v1/resource/${uploaded.id}/file`, {
    headers: { Range: `bytes=${size32MiB - 4}-${size32MiB - 1}`, 'If-Range': etag },
  });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes ${size32MiB - 4}-${size32MiB - 1}/${size32MiB}`);
  assert.equal(rangeRes.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual([...new Uint8Array(await rangeRes.arrayBuffer())], [0xca, 0xfe, 0xba, 0xbe]);

  // Out-of-bounds range (416)
  const badRange = await callViaGateway(`/api/v1/resource/${uploaded.id}/file`, {
    headers: { Range: `bytes=${size32MiB + 10}-${size32MiB + 20}` },
  });
  assert.equal(badRange.status, 416);

  const memoRes = await callViaGateway('/api/v1/memo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ visibility: 'PRIVATE', resourceIdList: [uploaded.id] }),
  });
  assert.equal(memoRes.status, 200);
  const memo = await memoRes.json();
  const attachedDelete = await callViaGateway(`/api/v1/resource/${uploaded.id}`, { method: 'DELETE' });
  assert.equal(attachedDelete.status, 409);
  const detached = await callViaGateway(`/api/v1/memo/${memo.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ resourceIdList: [] }),
  });
  assert.equal(detached.status, 200);
  assert.deepEqual((await detached.json()).resourceList, []);

  // Delete resource returns literal JSON boolean true as required by LBMemosClient.m
  const delRes = await callViaGateway(`/api/v1/resource/${uploaded.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(await delRes.json(), true);
});

test('Internal entrypoint fails closed on D1 outage (503) and respects MEMOS_INTERNAL_OWNER_ENABLED=false', async () => {
  const disabledRes = await bundledServer.handleInternalOwnerRequest(
    { DB: db, MEMOS_INTERNAL_OWNER_ENABLED: 'false' },
    null,
    1,
    new Request('https://shuoshuo.ssaw.top/api/v1/user/me')
  );
  assert.equal(disabledRes.status, 503);

  const brokenDb = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              throw new Error('D1 primary unavailable');
            },
          };
        },
      };
    },
  };
  const dbErrorRes = await bundledServer.handleInternalOwnerRequest(
    { DB: brokenDb },
    null,
    1,
    new Request('https://shuoshuo.ssaw.top/api/v1/user/me')
  );
  assert.equal(dbErrorRes.status, 503);
});

test('Revoking JWT api_tokens immediately returns 401 without rotating JWT_SECRET while preserving MoeMemos & session JWTs', async () => {
  const memosPublicWorker = await mf.getWorker('memos-api');
  const sessionJwt = await generateJWT({ id: 1, username: 'Epochwl', role: 1 }, jwtSecret);

  // Mint a personal access token (JWT stored in api_tokens)
  const createTokRes = await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/user/Epochwl/access-tokens', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sessionJwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ description: 'Legacy iOS Token' }),
  });
  assert.equal(createTokRes.status, 201);
  const { accessToken } = await createTokRes.json();
  assert.ok(accessToken.startsWith('eyJ'));
  const secondTokenRes = await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/user/Epochwl/access-tokens', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${sessionJwt}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ description: 'Legacy iOS Token' }),
  });
  assert.equal(secondTokenRes.status, 201);
  const { accessToken: secondToken } = await secondTokenRes.json();
  assert.notEqual(secondToken, accessToken);
  assert.ok(JSON.parse(Buffer.from(secondToken.split('.')[1], 'base64url')).jti);

  // Active access token works on both /memo and /auth/status
  assert.equal((await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/memo?creatorId=1&rowStatus=NORMAL', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })).status, 200);
  const activeStatus = await (await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/auth/status', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })).json();
  assert.equal(activeStatus.authenticated, true);
  assert.equal(activeStatus.user.avatarUrl, 'https://example.com/avatar.png');

  // Revoke only that personal access token (sets api_tokens.is_active = 0)
  const revokeRes = await memosPublicWorker.fetch(
    `https://shuoshuo.ssaw.top/api/v1/user/Epochwl/access-tokens/${encodeURIComponent(accessToken)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${sessionJwt}` },
    }
  );
  assert.equal(revokeRes.status, 200);

  // Revoked JWT access token is immediately rejected (401 & authenticated: false)
  assert.equal((await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/memo?creatorId=1&rowStatus=NORMAL', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })).status, 401);
  const revokedStatus = await (await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/auth/status', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })).json();
  assert.equal(revokedStatus.authenticated, false);
  assert.equal((await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/user/me', {
    headers: { Authorization: `Bearer ${secondToken}` },
  })).status, 200);

  // Existing session JWT and MoeMemos hex token remain completely unaffected!
  assert.equal((await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/user/me', {
    headers: { Authorization: `Bearer ${sessionJwt}` },
  })).status, 200);
  assert.equal((await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/user/me', {
    headers: { Authorization: `Bearer ${'a'.repeat(64)}` },
  })).status, 200);
});

test('Hardened SSO requires explicit stable-ID binding, rejects username spoofing, and scrubs sensitive logs', async () => {
  const oauth2Config = {
    clientId: 'gh-client-id',
    clientSecret: 'super-secret-gh-client-secret',
    authUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userInfoUrl: 'https://api.github.com/user',
    scopes: ['user'],
  };
  await db.prepare(`
    INSERT INTO identity_providers (id, name, type, identifier_filter, config)
    VALUES (?, 'GitHub SSO', 'OAUTH2', '', ?)
  `).bind(
    10,
    JSON.stringify({
      oauth2Config,
      userBindings: { '256956007': 1 },
    })
  ).run();

  const memosPublicWorker = await mf.getWorker('memos-api');
  const publicProviders = await (await memosPublicWorker.fetch('https://shuoshuo.ssaw.top/api/v1/idp/public')).json();
  const publicConfig = publicProviders.find(provider => provider.id === 10).config;
  assert.equal(publicConfig.userBindings, undefined);
  assert.equal(publicConfig.oauth2Config.clientSecret, '');
  assert.equal(publicConfig.oauth2Config.authUrl, oauth2Config.authUrl);

  const sessionJwt = await generateJWT({ id: 1, username: 'Epochwl', role: 1 }, jwtSecret);
  const headers = { Authorization: `Bearer ${sessionJwt}`, 'Content-Type': 'application/json' };
  const idpUrl = 'https://shuoshuo.ssaw.top/api/v1/idp/10';
  const readRes = await memosPublicWorker.fetch(idpUrl, { headers });
  assert.equal(readRes.status, 200);
  const { config: editableConfig } = await readRes.json();
  assert.equal(editableConfig.oauth2Config.clientSecret, '');
  const patchRes = await memosPublicWorker.fetch(idpUrl, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({
      name: 'Renamed GitHub SSO',
      config: { oauth2Config: editableConfig.oauth2Config },
    }),
  });
  assert.equal(patchRes.status, 200);

  const capturedLogs = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origErr = console.error;
  const origFetch = globalThis.fetch;

  let mockGithubUser = { id: 999999999, login: 'Epochwl', email: 'impostor-secret@example.com' };

  try {
    console.log = (...args) => capturedLogs.push(args.join(' '));
    console.warn = (...args) => capturedLogs.push(args.join(' '));
    console.error = (...args) => capturedLogs.push(args.join(' '));
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('login/oauth/access_token')) {
        assert.equal(options.body.get('client_secret'), oauth2Config.clientSecret);
        return Response.json({ access_token: 'gho_sensitive_oauth_token_value' });
      }
      if (String(url).includes('api.github.com/user')) {
        return Response.json(mockGithubUser);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    // Unbound GitHub numeric ID must be rejected (403) even when login === 'Epochwl'
    const appModule = bundledServer.default;
    const impostorRes = await appModule.fetch(
      new Request('https://shuoshuo.ssaw.top/api/v1/auth/signin/sso', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identityProviderId: 10,
          code: 'oauth_secret_code_12345',
          redirectUri: 'https://shuoshuo.ssaw.top/auth/callback',
        }),
      }),
      { DB: db, JWT_SECRET: jwtSecret },
      { waitUntil() {} }
    );
    assert.equal(impostorRes.status, 403);

    // Explicitly bound GitHub numeric ID 256956007 succeeds even if GitHub login was renamed
    mockGithubUser = { id: 256956007, login: 'renamed-handle', email: 'private-owner-mail@example.com' };
    const ownerRes = await appModule.fetch(
      new Request('https://shuoshuo.ssaw.top/api/v1/auth/signin/sso', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identityProviderId: 10,
          code: 'oauth_secret_code_67890',
          redirectUri: 'https://shuoshuo.ssaw.top/auth/callback',
        }),
      }),
      { DB: db, JWT_SECRET: jwtSecret },
      { waitUntil() {} }
    );
    assert.equal(ownerRes.status, 200);
    const ownerData = await ownerRes.json();
    assert.equal(ownerData.user.id, 1);
    assert.equal(ownerData.user.username, 'Epochwl');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origErr;
    globalThis.fetch = origFetch;
  }

  const allLogText = capturedLogs.join('\n');
  for (const secretValue of [
    'oauth_secret_code_12345',
    'oauth_secret_code_67890',
    'gho_sensitive_oauth_token_value',
    'super-secret-gh-client-secret',
    'impostor-secret@example.com',
    'private-owner-mail@example.com',
  ]) {
    assert.equal(allLogText.includes(secretValue), false, `Logs leaked ${secretValue}`);
  }
});

test('owner sync revisions follow committed writes, including non-head edits and attachments', async () => {
  const migration = await readFile('migrations/003_owner_memo_revisions.sql', 'utf8');
  const statements = migration.replace(/--[^\n]*/g, '').split(/;\s*(?=CREATE|$)/).map(s => s.trim()).filter(Boolean);
  for (let pass = 0; pass < 2; pass++) await db.batch(statements.map(sql => db.prepare(sql)));
  const path = '/api/v1/memo?rowStatus=NORMAL';
  const probe = async (uid = '1') => {
    const res = await callViaGateway(path + '&ownerSync=revision&limit=1', {headers:{'x-test-owner-uid':uid}});
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    const data = await res.json();
    assert.deepEqual(Object.keys(data).sort(), ['ARCHIVED','NORMAL','creatorId']);
    assert.equal(data.creatorId, Number(uid));
    return data;
  };
  const other = await probe('2');
  let before = await probe();
  const mutate = async (sql, changed) => {
    await db.prepare(sql).run();
    const after = await probe();
    for (const state of ['NORMAL','ARCHIVED']) {
      assert.equal(after[state] !== before[state], changed.includes(state), sql);
    }
    before = after;
  };
  await mutate("INSERT INTO memos (id, creator_id, content, pinned) VALUES (80001,1,'top',1),(80002,1,'older',0)", ['NORMAL']);
  await mutate("UPDATE memos SET content='same timestamp' WHERE id=80002", ['NORMAL']);
  await mutate("UPDATE memos SET pinned=0 WHERE id=80001", ['NORMAL']);
  await mutate("INSERT INTO resources (id,creator_id,filename,filepath,type,size) VALUES (80003,1,'b','b','text/plain',1)", []);
  await mutate('INSERT OR IGNORE INTO memo_resources VALUES (80002,80003)', ['NORMAL']);
  await mutate("UPDATE resources SET filename='a' WHERE id=80003", ['NORMAL']);
  await mutate('DELETE FROM memo_resources WHERE memo_id=80002', ['NORMAL']);
  await mutate("INSERT INTO tags (id,name,creator_id) VALUES (80004,'fixture',1)", []);
  await mutate('INSERT INTO memo_tags VALUES (80002,80004)', ['NORMAL']);
  await mutate('DELETE FROM memo_tags WHERE memo_id=80002', ['NORMAL']);
  await assert.rejects(db.batch([db.prepare("UPDATE memos SET content='rollback' WHERE id=80002"),db.prepare('INSERT INTO memos (id) VALUES (80002)')]));
  assert.deepEqual(await probe(),before);
  const full = await (await callViaGateway(path+'&ownerSync=snapshot')).json();
  assert.equal(full.revision, before.NORMAL);
  assert.equal(full.rowStatus,'NORMAL');
  assert.equal(full.creatorId,1);
  assert.deepEqual(full.memos,await (await callViaGateway(path)).json());
  assert.equal((await callViaGateway(path+'&ownerSync=snapshot&limit=1')).status,400);
  await mutate("UPDATE memos SET row_status='ARCHIVED' WHERE id=80002", ['NORMAL','ARCHIVED']);
  await mutate("UPDATE memos SET row_status='NORMAL' WHERE id=80002", ['NORMAL','ARCHIVED']);
  await mutate('DELETE FROM memos WHERE id=80002', ['NORMAL']);
  assert.deepEqual(await probe('2'),other);
  const pub = await mf.getWorker('memos-api');
  const publicRows = await (await pub.fetch('https://shuoshuo.ssaw.top'+path+'&ownerSync=revision&limit=1')).json();
  assert.ok(Array.isArray(publicRows));
});
