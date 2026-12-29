/**
 * 一致化双视图脱敏引擎（零依赖）
 *
 * 核心原则：
 * 1. 同一份 HAR 中，相同敏感原文永远映射为同一个占位符编号（如 <JWT#1>、<COOKIE#2>），
 *    从而在零泄露的前提下保留跨请求关联性（例如对比两次请求是否携带同一 Token/Cookie）。
 * 2. JWT 自动提取非敏感诊断元数据（alg、exp、相对抓包时刻是否过期），不保留签名与用户原文。
 * 3. Cookie / Set-Cookie 保留键名与安全属性（HttpOnly / Secure / SameSite / Domain / Path），
 *    仅脱敏值部分，便于诊断跨域与鉴权丢失问题。
 */

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'apikey',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-csrf-token',
  'x-xsrf-token',
  'csrf-token',
  'x-session-token',
  'x-session-id',
  'x-secret',
  'x-signature',
  'x-amz-security-token',
  'x-goog-api-key',
  'private-token',
]);

const SENSITIVE_FIELD_RE =
  /(^|[_.-])(pass(word|wd)?|pwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|private[_-]?key|client[_-]?secret|session[_-]?id|auth(orization)?|credential|cookie|csrf|xsrf|signature|sig|phone|mobile|tel|email|id[_-]?card|identity|ssn|bank[_-]?card|card[_-]?no|cvv)($|[_.-])/i;

const COOKIE_ATTR_NAMES = new Set([
  'path',
  'domain',
  'expires',
  'max-age',
  'samesite',
  'secure',
  'httponly',
  'partitioned',
  'priority',
]);

// 常见高危凭据与 PII 文本模式
const INLINE_SECRET_PATTERNS = [
  { kind: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g },
  { kind: 'APIKEY', re: /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g },
  { kind: 'EMAIL', re: /\b[A-Za-z0-9._%+-]{2,}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { kind: 'PHONE', re: /(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g },
  { kind: 'IDCARD', re: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g },
];

function decodeBase64UrlJson(segment) {
  try {
    const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (padded.length % 4)) % 4;
    const raw = Buffer.from(padded + '='.repeat(padLen), 'base64').toString('utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析 JWT 的非敏感诊断元信息（绝不输出 sub/email/name/签名等原文）
 */
export function inspectJwtMeta(token, referenceTimeMs) {
  if (typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  if (!parts[0].startsWith('eyJ')) return null;

  const header = decodeBase64UrlJson(parts[0]);
  const payload = decodeBase64UrlJson(parts[1]);
  if (!header || !payload) return null;

  const meta = {};
  if (typeof header.alg === 'string' && header.alg.length <= 24) {
    meta.alg = header.alg;
  }
  if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
    const expMs = payload.exp * 1000;
    meta.exp = new Date(expMs).toISOString();
    const ref = Number.isFinite(referenceTimeMs) ? referenceTimeMs : Date.now();
    meta.expired = expMs < ref;
  }
  if (typeof payload.nbf === 'number' && Number.isFinite(payload.nbf)) {
    const nbfMs = payload.nbf * 1000;
    const ref = Number.isFinite(referenceTimeMs) ? referenceTimeMs : Date.now();
    if (nbfMs > ref) meta.notYetValid = true;
  }
  return meta;
}

export class RedactionRegistry {
  constructor() {
    this._maps = new Map();
    this._counts = new Map();
    this._hitsByKind = new Map();
    this._totalHits = 0;
  }

  _tokenFor(kind, rawValue, suffix = '') {
    const normalized = String(rawValue ?? '');
    if (!normalized) return '';
    if (!this._maps.has(kind)) {
      this._maps.set(kind, new Map());
      this._counts.set(kind, 0);
    }
    const kindMap = this._maps.get(kind);
    let idx = kindMap.get(normalized);
    if (!idx) {
      idx = (this._counts.get(kind) || 0) + 1;
      this._counts.set(kind, idx);
      kindMap.set(normalized, idx);
    }
    this._totalHits += 1;
    this._hitsByKind.set(kind, (this._hitsByKind.get(kind) || 0) + 1);
    return suffix ? `<${kind}#${idx} ${suffix}>` : `<${kind}#${idx}>`;
  }

  redactJwt(rawToken, referenceTimeMs) {
    const meta = inspectJwtMeta(rawToken, referenceTimeMs);
    if (!meta) {
      return { token: this._tokenFor('TOKEN', rawToken), jwtMeta: null };
    }
    const tags = [];
    if (meta.alg) tags.push(`alg=${meta.alg}`);
    if (typeof meta.expired === 'boolean') tags.push(`expired=${meta.expired}`);
    if (meta.exp) tags.push(`exp=${meta.exp}`);
    if (meta.notYetValid) tags.push('notYetValid=true');
    const token = this._tokenFor('JWT', rawToken, tags.join(' '));
    return { token, jwtMeta: meta };
  }

  redactSecret(kind, rawValue) {
    return this._tokenFor(kind, rawValue);
  }

  redactCookieHeader(value, { isSetCookie = false } = {}) {
    const text = String(value ?? '');
    if (!text.trim()) return { redacted: '', cookies: [] };

    const parts = text.split(';');
    const out = [];
    const cookies = [];

    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i].trim();
      if (!part) continue;
      const eq = part.indexOf('=');
      if (eq === -1) {
        // 如 HttpOnly, Secure
        out.push(part);
        continue;
      }
      const k = part.slice(0, eq).trim();
      const v = part.slice(eq + 1).trim();
      const lowerK = k.toLowerCase();

      if (isSetCookie && i > 0 && COOKIE_ATTR_NAMES.has(lowerK)) {
        out.push(`${k}=${v}`);
        continue;
      }
      const placeholder = this._tokenFor('COOKIE', `${k}=${v}`);
      out.push(`${k}=${placeholder}`);
      cookies.push({ name: k, fingerprint: placeholder });
    }

    return { redacted: out.join('; '), cookies };
  }

  redactHeader(name, value, referenceTimeMs) {
    const lower = String(name || '').toLowerCase();
    const raw = String(value ?? '');

    if (lower === 'cookie') {
      const { redacted, cookies } = this.redactCookieHeader(raw, { isSetCookie: false });
      return { value: redacted, redacted: true, cookies, jwtMeta: null };
    }
    if (lower === 'set-cookie') {
      const { redacted, cookies } = this.redactCookieHeader(raw, { isSetCookie: true });
      return { value: redacted, redacted: true, cookies, jwtMeta: null };
    }
    if (lower === 'authorization' || lower === 'proxy-authorization') {
      const m = raw.match(/^\s*([A-Za-z0-9_-]+)\s+(.+)$/);
      if (m) {
        const scheme = m[1];
        const cred = m[2].trim();
        if (scheme.toLowerCase() === 'bearer' && cred.split('.').length === 3 && cred.startsWith('eyJ')) {
          const { token, jwtMeta } = this.redactJwt(cred, referenceTimeMs);
          return { value: `${scheme} ${token}`, redacted: true, cookies: [], jwtMeta };
        }
        const kind = scheme.toLowerCase() === 'basic' ? 'BASIC_AUTH' : 'AUTH';
        return { value: `${scheme} ${this._tokenFor(kind, cred)}`, redacted: true, cookies: [], jwtMeta: null };
      }
      return { value: this._tokenFor('AUTH', raw), redacted: true, cookies: [], jwtMeta: null };
    }
    if (SENSITIVE_HEADER_NAMES.has(lower)) {
      return { value: this._tokenFor('HEADER_SECRET', raw), redacted: true, cookies: [], jwtMeta: null };
    }

    const scanned = this.redactFreeText(raw, referenceTimeMs);
    return { value: scanned.text, redacted: scanned.changed, cookies: [], jwtMeta: scanned.jwtMeta };
  }

  redactUrl(rawUrl, referenceTimeMs) {
    const text = String(rawUrl ?? '');
    try {
      const u = new URL(text);
      let changed = false;
      if (u.username || u.password) {
        if (u.username) u.username = this._tokenFor('URL_USER', u.username);
        if (u.password) u.password = this._tokenFor('URL_PASS', u.password);
        changed = true;
      }
      const queryOut = [];
      for (const [k, v] of u.searchParams.entries()) {
        if (SENSITIVE_FIELD_RE.test(k) && v) {
          const rv = v.startsWith('eyJ') && v.split('.').length === 3
            ? this.redactJwt(v, referenceTimeMs).token
            : this._tokenFor('QUERY_SECRET', v);
          queryOut.push([k, rv]);
          changed = true;
        } else {
          const scanned = this.redactFreeText(v, referenceTimeMs);
          if (scanned.changed) changed = true;
          queryOut.push([k, scanned.text]);
        }
      }
      if (changed) {
        const qs = queryOut.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
        const base = `${u.protocol}//${u.host}${u.pathname}`;
        return {
          url: qs ? `${base}?${qs}${u.hash}` : `${base}${u.hash}`,
          origin: u.origin,
          host: u.host,
          pathname: u.pathname,
          query: queryOut.map(([name, value]) => ({ name, value })),
          redacted: true,
        };
      }
      return {
        url: u.href,
        origin: u.origin,
        host: u.host,
        pathname: u.pathname,
        query: queryOut.map(([name, value]) => ({ name, value })),
        redacted: false,
      };
    } catch {
      const scanned = this.redactFreeText(text, referenceTimeMs);
      return {
        url: scanned.text,
        origin: '',
        host: '',
        pathname: scanned.text,
        query: [],
        redacted: scanned.changed,
      };
    }
  }

  redactFreeText(text, referenceTimeMs) {
    if (typeof text !== 'string' || !text) {
      return { text: String(text ?? ''), changed: false, jwtMeta: null };
    }
    let current = text;
    let changed = false;
    let firstJwtMeta = null;

    for (const { kind, re } of INLINE_SECRET_PATTERNS) {
      re.lastIndex = 0;
      current = current.replace(re, (match) => {
        changed = true;
        if (kind === 'JWT') {
          const { token, jwtMeta } = this.redactJwt(match, referenceTimeMs);
          if (!firstJwtMeta && jwtMeta) firstJwtMeta = jwtMeta;
          return token;
        }
        return this._tokenFor(kind, match);
      });
    }
    return { text: current, changed, jwtMeta: firstJwtMeta };
  }

  redactJsonValue(value, referenceTimeMs, depth = 0) {
    if (depth > 20 || value === null || value === undefined) return value;
    if (typeof value === 'string') {
      return this.redactFreeText(value, referenceTimeMs).text;
    }
    if (typeof value !== 'object') return value;

    if (Array.isArray(value)) {
      return value.map((item) => this.redactJsonValue(item, referenceTimeMs, depth + 1));
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_FIELD_RE.test(k) && (typeof v === 'string' || typeof v === 'number')) {
        const str = String(v);
        if (!str) {
          out[k] = v;
        } else if (str.startsWith('eyJ') && str.split('.').length === 3) {
          out[k] = this.redactJwt(str, referenceTimeMs).token;
        } else {
          out[k] = this._tokenFor('FIELD_SECRET', str);
        }
      } else {
        out[k] = this.redactJsonValue(v, referenceTimeMs, depth + 1);
      }
    }
    return out;
  }

  getStats() {
    const byKind = {};
    for (const [kind, hits] of this._hitsByKind.entries()) {
      byKind[kind] = {
        hits,
        unique: this._counts.get(kind) || 0,
      };
    }
    return {
      totalHits: this._totalHits,
      uniqueSecrets: [...this._counts.values()].reduce((a, b) => a + b, 0),
      byKind,
    };
  }
}

export function isSensitiveHeaderName(name) {
  return SENSITIVE_HEADER_NAMES.has(String(name || '').toLowerCase());
}
