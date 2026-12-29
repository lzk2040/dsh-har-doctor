/**
 * 双请求结构化 Diff 引擎（零依赖）
 *
 * 专治「为什么刚才成功、现在失败」「本地能通、测试环境挂了」：
 * 对比两条脱敏后的 HAR 条目：
 * - 元信息差异（Method / Status / 耗时 / URL）
 * - Query 参数差异
 * - 关键 Header & Cookie 一致化指纹差异（直观看出 Token 或 Cookie 是否变化/丢失）
 * - Request JSON / Response JSON 递归字段级差异
 */

const NOISY_HEADERS = new Set([
  'date',
  'content-length',
  'etag',
  'last-modified',
  'age',
  'x-powered-by',
  'cf-ray',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
]);

function diffMap(mapA, mapB, { ignoreKeys = new Set() } = {}) {
  const keys = new Set([...Object.keys(mapA || {}), ...Object.keys(mapB || {})]);
  const added = [];
  const removed = [];
  const changed = [];

  for (const key of [...keys].sort()) {
    if (ignoreKeys.has(key)) continue;
    const hasA = Object.prototype.hasOwnProperty.call(mapA || {}, key);
    const hasB = Object.prototype.hasOwnProperty.call(mapB || {}, key);
    const valA = hasA ? mapA[key] : undefined;
    const valB = hasB ? mapB[key] : undefined;

    if (!hasA && hasB) {
      added.push({ key, after: valB });
    } else if (hasA && !hasB) {
      removed.push({ key, before: valA });
    } else if (JSON.stringify(valA) !== JSON.stringify(valB)) {
      changed.push({ key, before: valA, after: valB });
    }
  }
  return { added, removed, changed, hasDiff: added.length + removed.length + changed.length > 0 };
}

function diffJsonRecursive(a, b, prefix = '', out = [], maxDiffs = 40, depth = 0) {
  if (out.length >= maxDiffs) return out;
  if (depth > 8) {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      out.push({ path: prefix || '$', kind: 'changed', before: a, after: b });
    }
    return out;
  }

  if (a === b) return out;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
    out.push({ path: prefix || '$', kind: 'changed', before: a, after: b });
    return out;
  }

  if (Array.isArray(a)) {
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < Math.min(len, 10); i += 1) {
      if (out.length >= maxDiffs) break;
      const p = `${prefix}[${i}]`;
      if (i >= a.length) out.push({ path: p, kind: 'added', after: b[i] });
      else if (i >= b.length) out.push({ path: p, kind: 'removed', before: a[i] });
      else diffJsonRecursive(a[i], b[i], p, out, maxDiffs, depth + 1);
    }
    if (a.length !== b.length && out.length < maxDiffs) {
      out.push({ path: `${prefix}.length`, kind: 'changed', before: a.length, after: b.length });
    }
    return out;
  }

  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of [...keys].sort()) {
    if (out.length >= maxDiffs) break;
    const p = prefix ? `${prefix}.${k}` : k;
    const hasA = Object.prototype.hasOwnProperty.call(a, k);
    const hasB = Object.prototype.hasOwnProperty.call(b, k);
    if (!hasA) out.push({ path: p, kind: 'added', after: b[k] });
    else if (!hasB) out.push({ path: p, kind: 'removed', before: a[k] });
    else diffJsonRecursive(a[k], b[k], p, out, maxDiffs, depth + 1);
  }
  return out;
}

function queryToMap(queryList) {
  const m = {};
  for (const q of queryList || []) {
    if (!q?.name) continue;
    m[q.name] = q.name in m ? [].concat(m[q.name], q.value) : q.value;
  }
  return m;
}

function cookiesToMap(cookieList) {
  const m = {};
  for (const c of cookieList || []) {
    if (!c?.name) continue;
    m[c.name] = c.fingerprint;
  }
  return m;
}

/**
 * 对比两条已解析的 HAR 请求条目
 */
export function diffEntries(entryA, entryB) {
  if (!entryA || !entryB) {
    throw new Error('diffEntries 需要提供两条有效的 HAR 请求条目');
  }

  const meta = {
    entryA: { id: entryA.id, method: entryA.method, status: entryA.status, url: entryA.url, totalMs: entryA.timings.total },
    entryB: { id: entryB.id, method: entryB.method, status: entryB.status, url: entryB.url, totalMs: entryB.timings.total },
    statusChanged: entryA.status !== entryB.status,
    methodChanged: entryA.method !== entryB.method,
    pathnameChanged: entryA.pathname !== entryB.pathname,
    durationDeltaMs: Math.round((entryB.timings.total - entryA.timings.total) * 100) / 100,
  };

  const queryDiff = diffMap(queryToMap(entryA.query), queryToMap(entryB.query));
  const cookieDiff = diffMap(cookiesToMap(entryA.reqCookies), cookiesToMap(entryB.reqCookies));
  const reqHeaderDiff = diffMap(entryA.reqHeaderMap, entryB.reqHeaderMap, { ignoreKeys: new Set([...NOISY_HEADERS, 'cookie']) });
  const resHeaderDiff = diffMap(entryA.resHeaderMap, entryB.resHeaderMap, { ignoreKeys: NOISY_HEADERS });

  let reqBodyDiff = null;
  if (entryA.reqBody?.json && entryB.reqBody?.json) {
    reqBodyDiff = { kind: 'json', changes: diffJsonRecursive(entryA.reqBody.json, entryB.reqBody.json) };
  } else if ((entryA.reqBody?.text || '') !== (entryB.reqBody?.text || '')) {
    reqBodyDiff = {
      kind: 'text',
      before: (entryA.reqBody?.text || '').slice(0, 600),
      after: (entryB.reqBody?.text || '').slice(0, 600),
    };
  }

  let resBodyDiff = null;
  if (entryA.resBody?.json && entryB.resBody?.json) {
    resBodyDiff = { kind: 'json', changes: diffJsonRecursive(entryA.resBody.json, entryB.resBody.json) };
  } else if ((entryA.resBody?.text || '') !== (entryB.resBody?.text || '')) {
    resBodyDiff = {
      kind: 'text',
      before: (entryA.resBody?.text || '').slice(0, 600),
      after: (entryB.resBody?.text || '').slice(0, 600),
    };
  }

  // 自动提炼 1~5 条人眼可读的核心差异摘要
  const highlights = [];
  if (meta.statusChanged) highlights.push(`状态码变化：${entryA.status} -> ${entryB.status}`);
  if (cookieDiff.hasDiff) {
    highlights.push(
      `Cookie 差异：+${cookieDiff.added.length} / -${cookieDiff.removed.length} / ~${cookieDiff.changed.length}`
    );
  }
  const authChange = reqHeaderDiff.changed.find((c) => c.key === 'authorization') ||
    reqHeaderDiff.removed.find((c) => c.key === 'authorization') ||
    reqHeaderDiff.added.find((c) => c.key === 'authorization');
  if (authChange) {
    highlights.push(`Authorization 发生变化（${authChange.before || '(无)'} -> ${authChange.after || '(无)'}）`);
  }
  if (queryDiff.hasDiff) {
    highlights.push(`Query 参数差异：+${queryDiff.added.length} / -${queryDiff.removed.length} / ~${queryDiff.changed.length}`);
  }
  if (reqBodyDiff?.kind === 'json' && reqBodyDiff.changes.length) {
    highlights.push(`请求 JSON 有 ${reqBodyDiff.changes.length} 处字段差异`);
  }
  if (resBodyDiff?.kind === 'json' && resBodyDiff.changes.length) {
    highlights.push(`响应 JSON 有 ${resBodyDiff.changes.length} 处字段差异`);
  }

  return {
    meta,
    highlights,
    queryDiff,
    cookieDiff,
    reqHeaderDiff,
    resHeaderDiff,
    reqBodyDiff,
    resBodyDiff,
  };
}
