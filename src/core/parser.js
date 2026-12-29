/**
 * HAR 1.2 容错解析、静态资源降噪与正文压缩引擎（零依赖）
 *
 * 兼容 Chrome / Edge / Firefox / Charles / Fiddler / Proxyman 导出的 HAR：
 * - 自动处理 timings 中的 -1 / 缺失字段
 * - 自动解析 postData.text 与 postData.params（表单）
 * - 默认折叠成功的静态资源（图片/字体/CSS/JS/音视频），但绝不折叠失败静态资源
 * - 全量报文在入库时即时脱敏与智能压缩，不把超大二进制与明文凭据塞给模型
 */

import { RedactionRegistry } from './redactor.js';

const STATIC_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|svg|bmp|tiff|woff2?|ttf|otf|eot|css|map|mp4|webm|mp3|wav|ogg|m4a|wasm|js|mjs|cjs)(?:$|\?)/i;

const STATIC_MIME_RE =
  /^(?:image\/|font\/|audio\/|video\/|text\/css|text\/javascript|application\/(?:javascript|x-javascript|font-|vnd\.ms-fontobject|octet-stream|wasm))/i;

const TEXT_MIME_RE =
  /(?:json|xml|text\/|javascript|x-www-form-urlencoded|graphql|event-stream|problem\+json)/i;

function safeNonNeg(val) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
}

function normalizeTimings(rawTimings, rawTotalTime) {
  const t = rawTimings && typeof rawTimings === 'object' ? rawTimings : {};
  const blocked = safeNonNeg(t.blocked);
  const dns = safeNonNeg(t.dns);
  const connect = safeNonNeg(t.connect);
  const ssl = safeNonNeg(t.ssl);
  const send = safeNonNeg(t.send);
  const wait = safeNonNeg(t.wait); // TTFB
  const receive = safeNonNeg(t.receive);
  const sum = Math.round((blocked + dns + connect + send + wait + receive) * 100) / 100;
  const total = safeNonNeg(rawTotalTime) || sum;
  return { blocked, dns, connect, ssl, send, wait, receive, total };
}

function headerListToMap(headers) {
  const map = {};
  for (const h of headers) {
    const key = String(h.name || '').toLowerCase();
    if (!key) continue;
    if (key in map) {
      map[key] = Array.isArray(map[key]) ? [...map[key], h.value] : [map[key], h.value];
    } else {
      map[key] = h.value;
    }
  }
  return map;
}

function classifyEntry(rawEntry, reqMethod, pathname, responseMime) {
  const method = String(reqMethod || 'GET').toUpperCase();
  if (method === 'OPTIONS') return 'preflight';

  const rt = String(rawEntry._resourceType || '').toLowerCase();
  if (rt === 'xhr' || rt === 'fetch') return 'api';
  if (rt === 'websocket') return 'websocket';
  if (rt === 'document') return 'document';
  if (['image', 'font', 'stylesheet', 'script', 'media', 'manifest'].includes(rt)) return 'static';

  const mime = String(responseMime || '').toLowerCase();
  if (mime.includes('json') || mime.includes('graphql') || mime.includes('event-stream')) return 'api';
  if (mime.includes('text/html')) return 'document';
  if (STATIC_MIME_RE.test(mime) || STATIC_EXT_RE.test(pathname || '')) return 'static';

  if (method !== 'GET' && method !== 'HEAD') return 'api';
  return 'api';
}

/**
 * 将 JSON 值做结构压缩，避免大数组/超长字符串爆掉上下文
 */
export function compactJson(value, { maxArrayItems = 3, maxStringChars = 400, maxDepth = 6 } = {}, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (value.length > maxStringChars) {
      const looksBase64 = /^[A-Za-z0-9+/=_-]{200,}$/.test(value.slice(0, 220));
      if (looksBase64) {
        return `<BASE64_OMITTED len=${value.length}>`;
      }
      return `${value.slice(0, maxStringChars)}... <TRUNCATED totalChars=${value.length}>`;
    }
    return value;
  }
  if (typeof value !== 'object') return value;
  if (depth >= maxDepth) {
    return Array.isArray(value) ? `[Array(${value.length})]` : `{Object(${Object.keys(value).length} keys)}`;
  }

  if (Array.isArray(value)) {
    const sliced = value.slice(0, maxArrayItems).map((item) =>
      compactJson(item, { maxArrayItems, maxStringChars, maxDepth }, depth + 1)
    );
    if (value.length > maxArrayItems) {
      sliced.push(`<... ${value.length - maxArrayItems} more items, total=${value.length}>`);
    }
    return sliced;
  }

  const keys = Object.keys(value);
  const maxKeys = 40;
  const out = {};
  for (const k of keys.slice(0, maxKeys)) {
    out[k] = compactJson(value[k], { maxArrayItems, maxStringChars, maxDepth }, depth + 1);
  }
  if (keys.length > maxKeys) {
    out.__omittedKeys = `${keys.length - maxKeys} more keys`;
  }
  return out;
}

function parseAndRedactBody(rawText, mimeType, encoding, registry, refMs, { maxChars = 4000 } = {}) {
  if (rawText === undefined || rawText === null || rawText === '') {
    return { kind: 'empty', size: 0, text: '', json: null, truncated: false };
  }

  let text = String(rawText);
  const originalBytes = Buffer.byteLength(text, 'utf8');

  if (String(encoding || '').toLowerCase() === 'base64') {
    if (!TEXT_MIME_RE.test(String(mimeType || ''))) {
      return {
        kind: 'binary',
        size: originalBytes,
        text: `<BINARY_BASE64 mime=${mimeType || 'unknown'} bytes=${originalBytes}>`,
        json: null,
        truncated: true,
      };
    }
    try {
      text = Buffer.from(text, 'base64').toString('utf8');
    } catch {
      return {
        kind: 'binary',
        size: originalBytes,
        text: `<BINARY_UNDECODABLE bytes=${originalBytes}>`,
        json: null,
        truncated: true,
      };
    }
  }

  const mime = String(mimeType || '').toLowerCase();
  const trimmed = text.trim();
  const looksJson =
    mime.includes('json') ||
    (trimmed.length > 0 && ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))));

  if (looksJson) {
    try {
      const parsed = JSON.parse(trimmed);
      const redactedJson = registry.redactJsonValue(parsed, refMs);
      const compacted = compactJson(redactedJson);
      const serialized = JSON.stringify(compacted, null, 2);
      const truncated = serialized.length > maxChars || serialized.includes('<TRUNCATED') || serialized.includes('more items');
      return {
        kind: 'json',
        size: originalBytes,
        text: serialized.length > maxChars ? `${serialized.slice(0, maxChars)}\n... <TRUNCATED>` : serialized,
        json: compacted,
        rawRedactedJson: redactedJson,
        truncated,
      };
    } catch {
      // 落回纯文本脱敏
    }
  }

  if (mime.includes('x-www-form-urlencoded')) {
    try {
      const params = new URLSearchParams(text);
      const obj = {};
      for (const [k, v] of params.entries()) {
        obj[k] = v;
      }
      const redactedObj = registry.redactJsonValue(obj, refMs);
      const compacted = compactJson(redactedObj);
      return {
        kind: 'form',
        size: originalBytes,
        text: JSON.stringify(compacted, null, 2),
        json: compacted,
        rawRedactedJson: redactedObj,
        truncated: false,
      };
    } catch {
      // 落回纯文本
    }
  }

  if (!TEXT_MIME_RE.test(mime) && mime && !mime.includes('html') && originalBytes > 2048) {
    return {
      kind: 'binary',
      size: originalBytes,
      text: `<NON_TEXT_BODY mime=${mime} bytes=${originalBytes}>`,
      json: null,
      truncated: true,
    };
  }

  const redactedText = registry.redactFreeText(text.slice(0, maxChars * 2), refMs).text;
  const truncated = redactedText.length > maxChars || text.length > maxChars * 2;
  return {
    kind: 'text',
    size: originalBytes,
    text: truncated ? `${redactedText.slice(0, maxChars)}... <TRUNCATED totalBytes=${originalBytes}>` : redactedText,
    json: null,
    truncated,
  };
}

function parseSetCookieAttributes(rawSetCookieHeader) {
  const parts = String(rawSetCookieHeader || '').split(';').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const eq = parts[0].indexOf('=');
  if (eq <= 0) return null;
  const name = parts[0].slice(0, eq).trim();
  const attrs = { name, secure: false, httpOnly: false, sameSite: null, domain: null, path: null };
  for (const attr of parts.slice(1)) {
    const aEq = attr.indexOf('=');
    const k = (aEq === -1 ? attr : attr.slice(0, aEq)).trim().toLowerCase();
    const v = aEq === -1 ? '' : attr.slice(aEq + 1).trim();
    if (k === 'secure') attrs.secure = true;
    else if (k === 'httponly') attrs.httpOnly = true;
    else if (k === 'samesite') attrs.sameSite = v.toLowerCase();
    else if (k === 'domain') attrs.domain = v.toLowerCase();
    else if (k === 'path') attrs.path = v;
  }
  return attrs;
}

function extractGraphqlOperation(reqBody, queryList) {
  const json = reqBody?.rawRedactedJson || reqBody?.json;
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    if (typeof json.operationName === 'string' && json.operationName.trim()) {
      const q = typeof json.query === 'string' ? json.query : '';
      const opType = /^\s*(mutation|subscription)\b/i.test(q) ? q.match(/^\s*(mutation|subscription)/i)[1].toLowerCase() : 'query';
      return { name: json.operationName.trim(), type: opType };
    }
    if (typeof json.query === 'string') {
      const m = json.query.match(/^\s*(query|mutation|subscription)\s+([A-Za-z0-9_]+)/i);
      if (m) return { type: m[1].toLowerCase(), name: m[2] };
    }
  }
  const opParam = (queryList || []).find((q) => q.name === 'operationName' && q.value);
  if (opParam) return { type: 'query', name: String(opParam.value).trim() };
  return null;
}

/**
 * 解析 HAR JSON 字符串或对象，返回已脱敏、已降噪的结构化快照
 */
export function parseHar(input, options = {}) {
  const {
    maxEntries = 5000,
    maxBodyChars = 4000,
    includeStaticSuccess = false,
  } = options;

  let doc = input;
  if (typeof input === 'string') {
    const cleaned = input.replace(/^\uFEFF/, '').trim();
    if (!cleaned) {
      throw new Error('HAR 内容为空');
    }
    try {
      doc = JSON.parse(cleaned);
    } catch (err) {
      throw new Error(`无法解析 HAR JSON：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!doc || typeof doc !== 'object') {
    throw new Error('无效的 HAR 对象');
  }

  const log = doc.log && typeof doc.log === 'object' ? doc.log : doc;
  const rawEntries = Array.isArray(log.entries) ? log.entries : null;
  if (!rawEntries) {
    throw new Error('无效的 HAR 结构：缺少 log.entries 数组');
  }

  const registry = new RedactionRegistry();
  const totalRawEntries = rawEntries.length;
  const limitedRawEntries = rawEntries.slice(0, maxEntries);

  const staticSummary = {
    collapsedCount: 0,
    totalBytes: 0,
    byMime: {},
  };

  const entries = [];
  const domains = new Map();
  let minStartMs = Infinity;
  let maxEndMs = 0;

  for (let i = 0; i < limitedRawEntries.length; i += 1) {
    const raw = limitedRawEntries[i];
    if (!raw || typeof raw !== 'object') continue;

    const req = raw.request && typeof raw.request === 'object' ? raw.request : {};
    const res = raw.response && typeof raw.response === 'object' ? raw.response : {};
    const startedDateTime = typeof raw.startedDateTime === 'string' ? raw.startedDateTime : '';
    const parsedMs = startedDateTime ? Date.parse(startedDateTime) : NaN;
    const startMs = Number.isFinite(parsedMs) ? parsedMs : i * 10;

    const method = String(req.method || 'GET').toUpperCase();
    const status = Number.isFinite(Number(res.status)) ? Number(res.status) : 0;
    const statusText = String(res.statusText || '');
    const timings = normalizeTimings(raw.timings, raw.time);

    if (startMs < minStartMs) minStartMs = startMs;
    if (startMs + timings.total > maxEndMs) maxEndMs = startMs + timings.total;

    const resMime = String(res.content?.mimeType || '');
    const urlInfo = registry.redactUrl(req.url || '', startMs);
    const category = classifyEntry(raw, method, urlInfo.pathname, resMime);

    const resSize =
      safeNonNeg(res.content?.size) ||
      safeNonNeg(res.bodySize) ||
      (typeof res.content?.text === 'string' ? Buffer.byteLength(res.content.text, 'utf8') : 0);

    // 默认折叠成功的静态资源（状态码 200-399）；失败的静态资源（0 / >=400）强制保留
    const isFailed = status === 0 || status >= 400;
    if (!includeStaticSuccess && category === 'static' && !isFailed) {
      staticSummary.collapsedCount += 1;
      staticSummary.totalBytes += resSize;
      const shortMime = (resMime.split(';')[0] || 'other').trim() || 'other';
      staticSummary.byMime[shortMime] = (staticSummary.byMime[shortMime] || 0) + 1;
      continue;
    }

    // 脱敏请求头
    const reqHeaders = [];
    const reqCookies = [];
    const jwtMetas = [];
    for (const h of Array.isArray(req.headers) ? req.headers : []) {
      if (!h || !h.name) continue;
      const r = registry.redactHeader(h.name, h.value, startMs);
      reqHeaders.push({ name: String(h.name), value: r.value, redacted: r.redacted });
      if (r.cookies.length) reqCookies.push(...r.cookies);
      if (r.jwtMeta) jwtMetas.push({ location: `request.header.${h.name}`, ...r.jwtMeta });
    }

    // 脱敏响应头 & 提取 Set-Cookie 诊断属性（不含值）
    const resHeaders = [];
    const setCookies = [];
    for (const h of Array.isArray(res.headers) ? res.headers : []) {
      if (!h || !h.name) continue;
      const lower = String(h.name).toLowerCase();
      if (lower === 'set-cookie') {
        const meta = parseSetCookieAttributes(h.value);
        if (meta) setCookies.push(meta);
      }
      const r = registry.redactHeader(h.name, h.value, startMs);
      resHeaders.push({ name: String(h.name), value: r.value, redacted: r.redacted });
      if (r.jwtMeta) jwtMetas.push({ location: `response.header.${h.name}`, ...r.jwtMeta });
    }

    // 处理请求体
    let reqBodyText = req.postData?.text;
    const reqMime = String(req.postData?.mimeType || headerListToMap(reqHeaders)['content-type'] || '');
    if ((reqBodyText === undefined || reqBodyText === '') && Array.isArray(req.postData?.params) && req.postData.params.length) {
      const obj = {};
      for (const p of req.postData.params) {
        if (p?.name) obj[p.name] = p.value ?? '';
      }
      reqBodyText = JSON.stringify(obj);
    }
    const reqBody = parseAndRedactBody(reqBodyText, reqMime, null, registry, startMs, { maxChars: maxBodyChars });

    // 处理响应体
    const resBody = parseAndRedactBody(res.content?.text, resMime, res.content?.encoding, registry, startMs, {
      maxChars: maxBodyChars,
    });

    const reqHeaderMap = headerListToMap(reqHeaders);
    const resHeaderMap = headerListToMap(resHeaders);

    const traceId =
      reqHeaderMap['x-request-id'] ||
      resHeaderMap['x-request-id'] ||
      reqHeaderMap['x-trace-id'] ||
      resHeaderMap['x-trace-id'] ||
      reqHeaderMap['traceparent'] ||
      resHeaderMap['traceparent'] ||
      reqHeaderMap['x-correlation-id'] ||
      resHeaderMap['x-correlation-id'] ||
      null;

    const graphqlOp = extractGraphqlOperation(reqBody, urlInfo.query);
    const displayPath = graphqlOp ? `${urlInfo.pathname} · ${graphqlOp.type} ${graphqlOp.name}` : urlInfo.pathname;

    if (urlInfo.host) {
      domains.set(urlInfo.host, (domains.get(urlInfo.host) || 0) + 1);
    }

    entries.push({
      id: `e${entries.length + 1}`,
      rawIndex: i,
      startedDateTime: startedDateTime || null,
      startMs,
      offsetMs: 0, // 二次扫描计算
      method,
      url: urlInfo.url,
      origin: urlInfo.origin,
      host: urlInfo.host,
      pathname: urlInfo.pathname,
      displayPath,
      graphqlOp,
      query: urlInfo.query,
      category,
      status,
      statusText,
      httpVersion: String(res.httpVersion || req.httpVersion || ''),
      timings,
      size: resSize,
      reqMime,
      resMime,
      reqHeaders,
      resHeaders,
      reqHeaderMap,
      resHeaderMap,
      reqCookies,
      setCookies,
      jwtMetas,
      reqBody,
      resBody,
      redirectURL: res.redirectURL ? registry.redactUrl(res.redirectURL, startMs).url : '',
      traceId: Array.isArray(traceId) ? traceId[0] : traceId,
      serverIPAddress: typeof raw.serverIPAddress === 'string' ? raw.serverIPAddress : '',
      failureReason: typeof res._error === 'string' ? res._error : '',
      issues: [], // 由 detector 填充
    });
  }

  const baseMs = Number.isFinite(minStartMs) ? minStartMs : 0;
  for (const e of entries) {
    e.offsetMs = Math.max(0, Math.round((e.startMs - baseMs) * 100) / 100);
  }

  const durationMs = maxEndMs >= baseMs ? Math.round((maxEndMs - baseMs) * 100) / 100 : 0;

  return {
    meta: {
      creator: log.creator?.name ? `${log.creator.name}${log.creator.version ? ' ' + log.creator.version : ''}` : 'unknown',
      harVersion: String(log.version || '1.2'),
      totalRawEntries,
      truncatedEntries: totalRawEntries > maxEntries ? totalRawEntries - maxEntries : 0,
      keptEntries: entries.length,
      staticSummary,
      durationMs,
      startedAt: Number.isFinite(minStartMs) && minStartMs > 1e11 ? new Date(minStartMs).toISOString() : null,
      domains: [...domains.entries()]
        .map(([host, count]) => ({ host, count }))
        .sort((a, b) => b.count - a.count),
    },
    redaction: registry.getStats(),
    entries,
  };
}
