/**
 * DSH 宿主官方路由准入 + 本地回环/Origin/CSRF 纵深防御（fail-closed）
 */

export const ROUTE_PREFIX = '/api/dsh-har-doctor';
export const WRITE_INTENT_HEADER = 'x-dsh-har-doctor-intent';
export const WRITE_INTENT_VALUE = 'write';

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function admissionFacts(req) {
  const host = req?.headers?.host || 'localhost';
  const scheme = req?.socket?.encrypted === true ? 'https' : 'http';
  let url;
  try {
    url = new URL(req?.url || '/', `${scheme}://${host}`).href;
  } catch {
    url = `${scheme}://localhost/`;
  }
  return {
    method: req?.method || 'GET',
    headers: req?.headers || {},
    socket: req?.socket,
    url,
  };
}

/**
 * 接入 DSH 宿主官方 connection.admit() 路由准入（兼容旧版 connection.requestRejection）
 */
export function evaluateHostAdmission(gateCtx, req) {
  let connection;
  try {
    connection = typeof gateCtx?.get === 'function' ? gateCtx.get('connection') : gateCtx?.connection;
  } catch {
    return { ok: false, status: 403, reason: 'Forbidden: DSH route admission context unavailable' };
  }

  if (!connection) {
    return { ok: true, skipped: true };
  }

  try {
    if (typeof connection.admit === 'function') {
      const answer = connection.admit(admissionFacts(req));
      if (typeof answer?.rejection === 'number') {
        return {
          ok: false,
          status: answer.rejection,
          reason: `Forbidden: DSH route admission rejected (${answer.rejection})`,
        };
      }
      if (answer === undefined) {
        return { ok: false, status: 403, reason: 'Forbidden: DSH route admission denied' };
      }
      return { ok: true };
    }

    if (typeof connection.requestRejection === 'function') {
      const rejection = connection.requestRejection(req);
      if (typeof rejection === 'number') {
        return {
          ok: false,
          status: rejection,
          reason: `Forbidden: DSH route admission rejected (${rejection})`,
        };
      }
      return { ok: true };
    }
  } catch {
    return { ok: false, status: 403, reason: 'Forbidden: DSH route admission error' };
  }

  return { ok: true };
}

/**
 * 同源、回环地址与防 CSRF 自定义写意图头校验
 */
export function isAuthorizedRequest(req, { requireWriteIntent = false } = {}) {
  const remoteAddress = req?.socket?.remoteAddress || '';
  if (remoteAddress && !LOOPBACK_ADDRS.has(remoteAddress)) {
    return { ok: false, status: 403, reason: 'Forbidden: non-loopback client' };
  }

  const secFetchSite = String(req?.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (secFetchSite === 'cross-site') {
    return { ok: false, status: 403, reason: 'Forbidden: cross-site request blocked' };
  }

  const origin = req?.headers?.origin;
  if (origin && origin !== 'null') {
    try {
      const parsed = new URL(origin);
      const isLocalOrigin =
        parsed.protocol === 'dsh-app:' ||
        parsed.hostname === 'localhost' ||
        parsed.hostname === '127.0.0.1' ||
        parsed.hostname === '[::1]';
      if (!isLocalOrigin) {
        return { ok: false, status: 403, reason: 'Forbidden: untrusted origin' };
      }
    } catch {
      return { ok: false, status: 403, reason: 'Forbidden: invalid origin header' };
    }
  }

  if (requireWriteIntent) {
    const intent = String(req?.headers?.[WRITE_INTENT_HEADER] || '').toLowerCase();
    if (intent !== WRITE_INTENT_VALUE) {
      return { ok: false, status: 403, reason: 'Forbidden: missing write intent header' };
    }
  }

  return { ok: true };
}
