import { Hono } from 'hono';
import {
  jsonResponse,
  errorResponse,
  hashPassword,
  verifyPassword,
  needsPasswordUpgrade,
  upgradePasswordHash,
  validateSession,
  deleteSession,
  cleanupExpiredSessions,
  verifyJwtTokenAndActiveState
} from '../utils/auth';
import { generateJWT, getJWTSecret } from '../utils/jwt';

const app = new Hono();

/**
 * POST /api/v1/auth/signin - 用户登录
 * 参考 Memos: POST /api/v1/auth/signin
 */
app.post('/signin', async (c) => {
  try {
    const db = c.env.DB;
    const body = await c.req.json();

    if (!body.username || !body.password) {
      return errorResponse('Username and password are required', 400);
    }

    // 清理过期会话
    await cleanupExpiredSessions(db);

    // 查找用户
    const stmt = db.prepare(`
      SELECT id, username, nickname, password_hash, email, is_admin, role, row_status
      FROM users
      WHERE username = ?
    `);

    const user = await stmt.bind(body.username).first();

    if (!user) {
      return errorResponse('Invalid username or password', 401);
    }

    // 验证密码
    const isValidPassword = await verifyPassword(body.password, user.password_hash);

    if (!isValidPassword) {
      return errorResponse('Invalid username or password', 401);
    }

    // 检查密码是否需要升级（从旧的 SHA-256 升级到 PBKDF2）
    if (needsPasswordUpgrade(user.password_hash)) {
      console.log(`Upgrading password hash for user ${user.username}`);
      const newHash = await hashPassword(body.password);
      await upgradePasswordHash(db, user.id, newHash);
    }

    // 转换角色字符串为枚举数字 (1=HOST, 2=ADMIN, 3=USER)
    const roleMap = { 'host': 1, 'admin': 2, 'user': 3 };
    const roleValue = roleMap[user.role] || 3;

    // 生成 JWT Token
    const jwtSecret = getJWTSecret(c.env);
    const token = await generateJWT({
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      email: user.email || '',
      role: roleValue
    }, jwtSecret);

    return jsonResponse({
      success: true,
      message: 'Login successful',
      user: {
        id: user.id,
        name: `users/${user.username}`,
        username: user.username,
        nickname: user.nickname,
        email: user.email || '',
        avatarUrl: '',
        role: roleValue,
        rowStatus: user.row_status || 0
      },
      token: token
    });
  } catch (error) {
    console.error('Error during signin:', error);
    return errorResponse('Login failed', 500);
  }
});

/**
 * POST /api/v1/auth/signup - 用户注册
 * 参考 Memos: POST /api/v1/auth/signup
 */
app.post('/signup', async (c) => {
  try {
    const db = c.env.DB;
    const body = await c.req.json();

    if (!body.username || !body.nickname || !body.password) {
      return errorResponse('Username, nickname and password are required', 400);
    }

    // 检查密码长度
    if (body.password.length < 6) {
      return errorResponse('Password must be at least 6 characters long', 400);
    }

    // 检查是否是第一个用户
    const userCountStmt = db.prepare('SELECT COUNT(*) as count FROM users');
    const userCount = await userCountStmt.first();
    const isFirstUser = userCount.count === 0;

    // 如果不是第一个用户，检查注册是否开放
    if (!isFirstUser) {
      const settingStmt = db.prepare("SELECT value FROM settings WHERE key = 'allow_registration'");
      const setting = await settingStmt.first();
      if (setting && setting.value === 'false') {
        return errorResponse('Registration is currently disabled', 403);
      }
    }

    // 检查用户名是否已存在
    const existingUserStmt = db.prepare('SELECT id FROM users WHERE username = ?');
    const existingUser = await existingUserStmt.bind(body.username).first();

    if (existingUser) {
      return errorResponse('Username already exists', 400);
    }

    // 密码哈希
    const hashedPassword = await hashPassword(body.password);

    // 确定用户角色：第一个用户为 host，其他为 user
    const userRole = isFirstUser ? 'host' : 'user';

    const stmt = db.prepare(`
      INSERT INTO users (username, nickname, password_hash, email, is_admin, role)
      VALUES (?, ?, ?, ?, ?, ?)
    `);

    const result = await stmt.bind(
      body.username,
      body.nickname,
      hashedPassword,
      body.email || null,
      isFirstUser ? 1 : 0,
      userRole
    ).run();

    // 转换角色字符串为枚举数字
    const roleMap = { 'host': 1, 'admin': 2, 'user': 3 };
    const roleValue = roleMap[userRole] || 3;

    // 生成 JWT Token（自动登录）
    const jwtSecret = getJWTSecret(c.env);
    const token = await generateJWT({
      id: result.meta.last_row_id,
      username: body.username,
      nickname: body.nickname,
      email: body.email || '',
      role: roleValue
    }, jwtSecret);

    return jsonResponse({
      success: true,
      message: isFirstUser ? 'First user created as host' : 'User created successfully',
      user: {
        id: result.meta.last_row_id,
        name: `users/${body.username}`,
        username: body.username,
        nickname: body.nickname,
        email: body.email || '',
        avatarUrl: '',
        role: roleValue,
        rowStatus: 0  // 新创建的用户默认 rowStatus 为 0
      },
      token: token
    }, 201);
  } catch (error) {
    console.error('Error during signup:', error);
    return errorResponse('Registration failed', 500);
  }
});

/**
 * POST /api/v1/auth/signout - 用户登出
 * 参考 Memos: POST /api/v1/auth/signout
 */
app.post('/signout', async (c) => {
  try {
    const db = c.env.DB;
    const authHeader = c.req.header('Authorization');
    const token = authHeader?.replace('Bearer ', '') ||
                  c.req.header('X-Token') ||
                  c.req.query('token');

    if (token && /^[0-9a-f]{64}$/.test(token)) {
      await deleteSession(db, token);
    }

    return jsonResponse({
      success: true,
      message: 'Logout successful'
    });
  } catch (error) {
    console.error('Error during signout:', error);
    return errorResponse('Logout failed', 500);
  }
});

/**
 * GET /api/v1/auth/status - 获取认证状态
 * 参考 Memos v2: POST /api/v2/auth/status
 */
app.get('/status', async (c) => {
  try {
    const db = c.env.DB;
    const authHeader = c.req.header('Authorization');
    const token = authHeader?.replace('Bearer ', '') ||
                  c.req.header('X-Token') ||
                  c.req.query('token');

    if (!token || !db) {
      return jsonResponse({
        authenticated: false,
        user: null
      });
    }

    let dbUser = null;
    if (token.startsWith('eyJ')) {
      dbUser = await verifyJwtTokenAndActiveState(db, token, c.env);
    } else if (/^[0-9a-f]{64}$/.test(token)) {
      const sessionUser = await validateSession(db, token);
      if (sessionUser) {
        dbUser = await db.prepare(`
          SELECT id, username, nickname, email, avatar_url, is_admin, role, row_status
          FROM users WHERE id = ?
        `).bind(sessionUser.id).first();
      } else {
        const now = Math.floor(Date.now() / 1000);
        const tokenUser = await db.prepare(`
          SELECT u.id, u.username, u.nickname, u.email, u.avatar_url, u.is_admin, u.role, u.row_status, at.expires_ts
          FROM api_tokens at
          JOIN users u ON at.user_id = u.id
          WHERE at.token = ? AND at.is_active = 1
        `).bind(token).first();
        if (tokenUser && (!tokenUser.expires_ts || Number(tokenUser.expires_ts) >= now)) {
          dbUser = tokenUser;
        }
      }
    }

    if (!dbUser) {
      return jsonResponse({
        authenticated: false,
        user: null
      });
    }

    const roleMap = { 'host': 1, 'admin': 2, 'user': 3 };
    const roleValue = roleMap[dbUser.role] || 3;

    return jsonResponse({
      authenticated: true,
      user: {
        id: dbUser.id,
        name: `users/${dbUser.username}`,
        username: dbUser.username,
        nickname: dbUser.nickname,
        email: dbUser.email || '',
        avatarUrl: dbUser.avatarUrl || dbUser.avatar_url || '',
        role: roleValue,
        rowStatus: dbUser.row_status ?? dbUser.rowStatus ?? 0
      }
    });
  } catch (error) {
    console.error('Error checking auth status');
    return jsonResponse({
      authenticated: false,
      user: null
    });
  }
});

function extractStableProviderSubject(type, userInfo, config, userInfoUrl = '') {
  if (!userInfo || typeof userInfo !== 'object') return null;
  const customField = config?.fieldMapping?.subject || config?.subjectField;
  let candidate;
  if (customField) {
    candidate = userInfo[customField];
  } else if (type === 'github' || type === 'gitlab' || String(userInfoUrl).includes('api.github.com')) {
    candidate = userInfo.id;
  } else {
    candidate = userInfo.sub ?? userInfo.id;
  }
  if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate > 0) {
    return String(candidate);
  }
  if (typeof candidate === 'string') {
    const trimmed = candidate.trim();
    if (trimmed.length > 0 && trimmed.length <= 256) return trimmed;
  }
  return null;
}

async function resolveBoundSsoUserId(db, idpId, providerSubject, config, oauth2Config) {
  const directMaps = [oauth2Config?.userBindings, config?.userBindings];
  for (const map of directMaps) {
    if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, providerSubject)) {
      const uid = Number(map[providerSubject]);
      if (Number.isSafeInteger(uid) && uid > 0) return uid;
    }
  }
  const setting = await db.prepare("SELECT value FROM settings WHERE key = 'sso_user_bindings'").first();
  if (setting?.value) {
    try {
      const parsed = JSON.parse(setting.value);
      const compositeKey = `${idpId}:${providerSubject}`;
      const raw = parsed?.[compositeKey] ?? parsed?.[String(idpId)]?.[providerSubject];
      const uid = Number(raw);
      if (Number.isSafeInteger(uid) && uid > 0) return uid;
    } catch {
      // Ignore malformed setting and treat as unbound.
    }
  }
  return null;
}

/**
 * POST /api/v1/auth/signin/sso - SSO登录
 * 参考 Memos: POST /api/v1/auth/signin/sso
 *
 * Body: { identityProviderId, code, redirectUri }
 */
app.post('/signin/sso', async (c) => {
  try {
    const db = c.env.DB;
    const body = await c.req.json();

    if (!body.identityProviderId || !body.code || !body.redirectUri) {
      return errorResponse('identityProviderId, code and redirectUri are required', 400);
    }

    const idp = await db.prepare(`
      SELECT id, name, type, identifier_filter, config
      FROM identity_providers
      WHERE id = ?
    `).bind(body.identityProviderId).first();

    if (!idp) {
      return errorResponse('Identity provider not found', 404);
    }

    let config;
    try {
      config = JSON.parse(idp.config);
    } catch {
      console.error(JSON.stringify({ event: 'sso_config_invalid', idpId: idp.id }));
      return errorResponse('Invalid identity provider configuration', 500);
    }

    const oauth2Config = config.oauth2Config || config;

    let tokenResponse;
    try {
      const tokenUrl = getTokenUrl(idp.type, oauth2Config);
      if (!tokenUrl) {
        return errorResponse('Invalid identity provider token endpoint', 500);
      }

      const tokenParams = new URLSearchParams({
        client_id: oauth2Config.clientId,
        client_secret: oauth2Config.clientSecret,
        code: body.code,
        redirect_uri: body.redirectUri,
        grant_type: 'authorization_code'
      });

      const response = await fetch(tokenUrl, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'Accept': 'application/json'
        },
        body: tokenParams
      });

      if (!response.ok) {
        console.warn(JSON.stringify({ event: 'sso_token_exchange_failed', idpId: idp.id, status: response.status }));
        return errorResponse('Failed to exchange authorization code', 401);
      }

      tokenResponse = await response.json();
      if (!tokenResponse?.access_token || typeof tokenResponse.access_token !== 'string') {
        console.warn(JSON.stringify({ event: 'sso_token_missing', idpId: idp.id }));
        return errorResponse('Failed to exchange authorization code', 401);
      }
    } catch {
      console.error(JSON.stringify({ event: 'sso_token_exchange_error', idpId: idp.id }));
      return errorResponse('Failed to authenticate with identity provider', 500);
    }

    let userInfo;
    const userInfoUrl = getUserInfoUrl(idp.type, oauth2Config);
    try {
      if (!userInfoUrl) {
        return errorResponse('Invalid identity provider userInfo endpoint', 500);
      }

      const userInfoResponse = await fetch(userInfoUrl, {
        redirect: 'manual',
        headers: {
          'Authorization': `Bearer ${tokenResponse.access_token}`,
          'Accept': 'application/json',
          'User-Agent': 'Memos-SSO-Client/1.0'
        }
      });

      if (!userInfoResponse.ok) {
        console.warn(JSON.stringify({ event: 'sso_userinfo_failed', idpId: idp.id, status: userInfoResponse.status }));
        return errorResponse('Failed to verify identity with provider', 401);
      }

      userInfo = await userInfoResponse.json();
    } catch {
      console.error(JSON.stringify({ event: 'sso_userinfo_error', idpId: idp.id }));
      return errorResponse('Failed to verify identity with provider', 500);
    }

    const providerSubject = extractStableProviderSubject(idp.type, userInfo, oauth2Config, userInfoUrl);
    if (!providerSubject) {
      console.warn(JSON.stringify({ event: 'sso_missing_subject', idpId: idp.id }));
      return errorResponse('Verified provider subject ID is required for SSO login', 403);
    }

    const email = getUserEmail(idp.type, userInfo, oauth2Config);
    if (idp.identifier_filter) {
      const allowedDomains = idp.identifier_filter.split(',').map(d => d.trim()).filter(Boolean);
      const emailDomain = typeof email === 'string' && email.includes('@') ? email.split('@')[1] : '';
      if (!emailDomain || !allowedDomains.includes(emailDomain)) {
        return errorResponse('Identity domain is not allowed for this identity provider', 403);
      }
    }

    // Require explicit stable-ID -> existing userId binding; never match by mutable username or auto-create accounts.
    const boundUserId = await resolveBoundSsoUserId(db, idp.id, providerSubject, config, oauth2Config);
    if (!boundUserId) {
      console.warn(JSON.stringify({ event: 'sso_unbound_subject', idpId: idp.id }));
      return errorResponse('SSO identity is not bound to an authorized account', 403);
    }

    const user = await db.prepare(`
      SELECT id, username, nickname, email, avatar_url, is_admin, role, row_status
      FROM users WHERE id = ?
    `).bind(boundUserId).first();

    if (!user || (user.row_status === 1 && user.role !== 'host')) {
      return errorResponse('Bound account is unavailable', 403);
    }

    const roleMap = { 'host': 1, 'admin': 2, 'user': 3 };
    const roleValue = roleMap[user.role] || 3;

    const jwtSecret = getJWTSecret(c.env);
    const token = await generateJWT({
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      email: user.email || '',
      role: roleValue
    }, jwtSecret);

    return jsonResponse({
      success: true,
      message: 'SSO login successful',
      user: {
        id: user.id,
        name: `users/${user.username}`,
        username: user.username,
        nickname: user.nickname,
        email: user.email || '',
        avatarUrl: user.avatar_url || '',
        role: roleValue,
        rowStatus: user.row_status || 0
      },
      token: token
    });
  } catch {
    console.error(JSON.stringify({ event: 'sso_signin_unhandled_error' }));
    return errorResponse('SSO login failed', 500);
  }
});

// Helper functions for OAuth2 providers
function getTokenUrl(type, config) {
  // 对于 OAUTH2 类型，直接使用config中的tokenUrl
  if (type === 'OAUTH2') {
    return config.tokenUrl;
  }

  const urls = {
    'google': 'https://oauth2.googleapis.com/token',
    'github': 'https://github.com/login/oauth/access_token',
    'gitlab': `${config.instanceUrl || 'https://gitlab.com'}/oauth/token`,
    'oidc': config.tokenUrl
  };
  return urls[type] || config.tokenUrl;
}

function getUserInfoUrl(type, config) {
  // 对于 OAUTH2 类型，直接使用config中的userInfoUrl
  if (type === 'OAUTH2') {
    return config.userInfoUrl;
  }

  const urls = {
    'google': 'https://www.googleapis.com/oauth2/v2/userinfo',
    'github': 'https://api.github.com/user',
    'gitlab': `${config.instanceUrl || 'https://gitlab.com'}/api/v4/user`,
    'oidc': config.userInfoUrl
  };
  return urls[type] || config.userInfoUrl;
}

function getUserEmail(type, userInfo, config) {
  // 优先使用fieldMapping中配置的email字段
  if (config.fieldMapping && config.fieldMapping.email) {
    return userInfo[config.fieldMapping.email];
  }

  // 对于 OAUTH2 类型，默认使用 email 字段
  if (type === 'OAUTH2') {
    return userInfo.email;
  }

  // 回退到默认逻辑
  if (type === 'google') return userInfo.email;
  if (type === 'github') return userInfo.email;
  if (type === 'gitlab') return userInfo.email;
  return userInfo.email; // OIDC standard
}

function getUserUsername(type, userInfo, config) {
  // 优先使用fieldMapping中配置的identifier字段
  if (config.fieldMapping && config.fieldMapping.identifier) {
    return userInfo[config.fieldMapping.identifier];
  }

  // 对于 OAUTH2 类型，尝试多种可能的字段
  if (type === 'OAUTH2') {
    return userInfo.login || userInfo.username || userInfo.preferred_username || userInfo.email?.split('@')[0];
  }

  // 回退到默认逻辑
  if (type === 'google') return userInfo.email?.split('@')[0];
  if (type === 'github') return userInfo.login;
  if (type === 'gitlab') return userInfo.username;
  return userInfo.preferred_username || userInfo.email?.split('@')[0];
}

function getUserNickname(type, userInfo, config) {
  // 优先使用fieldMapping中配置的displayName字段
  if (config.fieldMapping && config.fieldMapping.displayName) {
    return userInfo[config.fieldMapping.displayName];
  }

  // 对于 OAUTH2 类型，尝试多种可能的字段
  if (type === 'OAUTH2') {
    return userInfo.name || userInfo.display_name || userInfo.nickname || userInfo.login || userInfo.username;
  }

  // 回退到默认逻辑
  if (type === 'google') return userInfo.name;
  if (type === 'github') return userInfo.name || userInfo.login;
  if (type === 'gitlab') return userInfo.name;
  return userInfo.name || userInfo.preferred_username;
}

export default app;
