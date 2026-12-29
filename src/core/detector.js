/**
 * 0-Token 确定性八类网络病灶检测引擎（零依赖）
 *
 * 在不消耗任何模型 Token 的前提下，自动揪出以下 8 类常见前后端网络故障：
 * 1. http_error        — 4xx/5xx 与 status=0 网络断连/取消/证书错误
 * 2. pseudo_200_error  — HTTP 200 但业务 JSON 返回非成功码（伪 200 报错）
 * 3. cors_failure      — OPTIONS 预检失败、缺少 ACAO、Credentials 与 * 冲突
 * 4. auth_cookie_issue — 401/403、JWT 已过期、Set-Cookie 因属性限制未被后续请求携带
 * 5. request_storm     — 短时间窗口内重复发出相同请求 >= 3 次（useEffect 死循环 / 重试雪崩）
 * 6. slow_request      — 慢请求与瓶颈归因（DNS/TLS vs 后端 TTFB vs 大包下载）
 * 7. redirect_issue    — 重定向链异常、HTTPS->HTTP 降级、POST 遇 301/302
 * 8. race_condition    — 同一资源的并发写请求重叠或 GET 后发先至乱序风险
 */

const OK_BIZ_CODES = new Set(['0', '200', '201', '204', 'ok', 'success', 'succeeded', 'true']);
const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const SEV_WEIGHT = { critical: 14, warning: 6, info: 2 };
const SEV_ORDER = { critical: 0, warning: 1, info: 2 };

function headerVal(map, key) {
  const v = map?.[key];
  if (Array.isArray(v)) return v.join(', ');
  return v === undefined || v === null ? '' : String(v);
}

function detectPseudo200(entry) {
  if (entry.status < 200 || entry.status >= 300) return null;
  const json = entry.resBody?.rawRedactedJson || entry.resBody?.json;
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;

  if (json.success === false || json.ok === false) {
    const msg = json.message || json.msg || json.error || json.errMsg || '';
    return `HTTP 200 但业务返回失败 (success/ok=false${msg ? `, msg=${String(msg).slice(0, 80)}` : ''})`;
  }

  if (json.error && (typeof json.error === 'string' || (typeof json.error === 'object' && Object.keys(json.error).length > 0))) {
    const errText = typeof json.error === 'string' ? json.error : json.error.message || json.error.code || 'error object';
    return `HTTP 200 但响应包含业务 error 字段 (${String(errText).slice(0, 80)})`;
  }

  if (Array.isArray(json.errors) && json.errors.length > 0) {
    const first = json.errors[0]?.message || String(json.errors[0]);
    return `HTTP 200 但 GraphQL/接口返回 ${json.errors.length} 条 errors (${String(first).slice(0, 80)})`;
  }

  for (const key of ['code', 'errcode', 'errCode', 'errno', 'ret', 'retCode', 'statusCode']) {
    if (!(key in json)) continue;
    const val = json[key];
    if (val === null || val === undefined || typeof val === 'object') continue;
    const norm = String(val).trim().toLowerCase();
    if (!norm || OK_BIZ_CODES.has(norm)) continue;
    // 排除明显的业务数据字段（例如国家码 CN / 语言码 zh）
    if (key === 'code' && /^[a-z]{2}(-[a-z]{2})?$/i.test(norm) && !('message' in json || 'msg' in json || 'errMsg' in json)) {
      continue;
    }
    const msg = json.message || json.msg || json.errMsg || json.errmsg || '';
    return `HTTP 200 但业务状态码异常 (${key}=${val}${msg ? `, msg=${String(msg).slice(0, 80)}` : ''})`;
  }

  return null;
}

function classifySlowBottleneck(timings, size) {
  const { dns, connect, ssl, wait, receive, total } = timings;
  const networkSetup = dns + connect + ssl;
  if (wait >= 800 && wait >= total * 0.5) {
    return `主要瓶颈在后端处理/数据库 TTFB（wait=${wait}ms，占总耗时 ${Math.round((wait / Math.max(total, 1)) * 100)}%）`;
  }
  if (receive >= 500 && (receive >= total * 0.4 || size >= 512 * 1024)) {
    return `主要瓶颈在响应下载/包体过大（receive=${receive}ms，大小 ${(size / 1024).toFixed(1)} KB）`;
  }
  if (networkSetup >= 500 && networkSetup >= total * 0.4) {
    return `主要瓶颈在建连/DNS/TLS 握手（dns+connect+ssl=${Math.round(networkSetup)}ms）`;
  }
  return `总耗时偏高（total=${total}ms，wait=${wait}ms，receive=${receive}ms）`;
}

/**
 * 对解析后的 HAR 运行 8 类确定性诊断
 */
export function diagnoseHar(parsed, options = {}) {
  const {
    slowThresholdMs = 1500,
    ttfbThresholdMs = 1000,
    stormWindowMs = 3000,
    stormMinCount = 3,
  } = options;

  const entries = parsed.entries || [];
  const findings = [];
  const findingIndex = new Map();

  function addFinding(finding) {
    const id = `f${findings.length + 1}`;
    const full = { id, ...finding };
    findings.push(full);
    for (const entryId of full.entryIds || []) {
      const list = findingIndex.get(entryId) || [];
      list.push(full.type);
      findingIndex.set(entryId, list);
    }
  }

  // 用于跨请求诊断的追踪表
  const recentRequests = new Map(); // signature -> entries[]
  const setCookieHistory = []; // { entryId, host, secure, sameSite, name, offsetMs }
  const reportedStormKeys = new Set();

  for (const e of entries) {
    // 1. HTTP / 网络错误
    if (e.status === 0) {
      addFinding({
        type: 'http_error',
        severity: 'critical',
        title: `网络请求未获得响应 (status=0) ${e.method} ${e.pathname}`,
        detail: e.failureReason
          ? `请求失败：${e.failureReason}`
          : '状态码为 0，常见原因：被浏览器取消、CORS 预检阻断、TLS 证书错误或服务端直接断开连接。',
        entryIds: [e.id],
        suspectSide: 'network_or_cors',
      });
    } else if (e.status >= 500) {
      addFinding({
        type: 'http_error',
        severity: 'critical',
        title: `服务端 ${e.status} 错误：${e.method} ${e.pathname}`,
        detail: `返回 HTTP ${e.status} ${e.statusText}，耗时 ${e.timings.total}ms。`,
        entryIds: [e.id],
        suspectSide: 'backend',
      });
    } else if (e.status >= 400 && e.method !== 'OPTIONS') {
      const isAuth = e.status === 401 || e.status === 403;
      addFinding({
        type: isAuth ? 'auth_cookie_issue' : 'http_error',
        severity: e.status === 401 || e.status === 403 || e.status === 400 ? 'critical' : 'warning',
        title: `${isAuth ? '鉴权失败' : '客户端错误'} (${e.status})：${e.method} ${e.pathname}`,
        detail: `返回 HTTP ${e.status} ${e.statusText}。${isAuth ? '请重点检查 Authorization/JWT 过期状态与 Cookie 是否携带。' : ''}`,
        entryIds: [e.id],
        suspectSide: isAuth ? 'auth_or_frontend' : 'frontend_or_contract',
      });
    }

    // 2. 伪 200 业务报错
    const pseudoMsg = detectPseudo200(e);
    if (pseudoMsg) {
      addFinding({
        type: 'pseudo_200_error',
        severity: 'critical',
        title: `伪 200 业务报错：${e.method} ${e.pathname}`,
        detail: pseudoMsg,
        entryIds: [e.id],
        suspectSide: 'backend_or_contract',
      });
    }

    // 3. CORS 与预检失败
    const reqOrigin = headerVal(e.reqHeaderMap, 'origin');
    const acao = headerVal(e.resHeaderMap, 'access-control-allow-origin');
    const acac = headerVal(e.resHeaderMap, 'access-control-allow-credentials').toLowerCase();

    if (e.method === 'OPTIONS' && (e.status === 0 || e.status >= 400 || !acao)) {
      addFinding({
        type: 'cors_failure',
        severity: 'critical',
        title: `CORS 预检 (OPTIONS) 异常：${e.pathname}`,
        detail: `OPTIONS 返回 ${e.status}，响应头 Access-Control-Allow-Origin=${acao || '(缺失)'}。`,
        entryIds: [e.id],
        suspectSide: 'backend_cors',
      });
    } else if (reqOrigin && e.origin && reqOrigin !== e.origin && e.category === 'api') {
      if (!acao && e.status > 0) {
        addFinding({
          type: 'cors_failure',
          severity: 'warning',
          title: `跨域请求缺少 ACAO 响应头：${e.method} ${e.pathname}`,
          detail: `请求 Origin=${reqOrigin} 与目标 ${e.origin} 不同源，但响应未返回 Access-Control-Allow-Origin。`,
          entryIds: [e.id],
          suspectSide: 'backend_cors',
        });
      } else if (acac === 'true' && acao === '*') {
        addFinding({
          type: 'cors_failure',
          severity: 'critical',
          title: `CORS 配置冲突 (Credentials + *)：${e.method} ${e.pathname}`,
          detail: '响应同时返回 Access-Control-Allow-Credentials: true 与 Access-Control-Allow-Origin: *，浏览器会直接拦截。',
          entryIds: [e.id],
          suspectSide: 'backend_cors',
        });
      }
    }

    // 4. JWT 过期 & Set-Cookie 丢失追踪
    for (const jm of e.jwtMetas || []) {
      if (jm.expired === true && jm.location.startsWith('request.')) {
        addFinding({
          type: 'auth_cookie_issue',
          severity: 'critical',
          title: `请求携带已过期 JWT：${e.method} ${e.pathname}`,
          detail: `${jm.location} 中的 JWT 已于 ${jm.exp} 过期（早于该请求发出时刻）。`,
          entryIds: [e.id],
          suspectSide: 'frontend_auth',
        });
      }
    }

    // 记录历史 Set-Cookie
    for (const sc of e.setCookies || []) {
      setCookieHistory.push({
        entryId: e.id,
        host: e.host,
        name: sc.name,
        secure: sc.secure,
        sameSite: sc.sameSite,
        domain: sc.domain,
        isHttp: e.url.startsWith('http://'),
      });
      if (sc.sameSite === 'none' && !sc.secure) {
        addFinding({
          type: 'auth_cookie_issue',
          severity: 'critical',
          title: `Set-Cookie 配置无效 (SameSite=None 缺少 Secure)：${sc.name}`,
          detail: `接口 ${e.pathname} 下发的 Cookie "${sc.name}" 设置了 SameSite=None 但未带 Secure，现代浏览器会直接拒收。`,
          entryIds: [e.id],
          suspectSide: 'backend_auth',
        });
      } else if (sc.secure && e.url.startsWith('http://')) {
        addFinding({
          type: 'auth_cookie_issue',
          severity: 'warning',
          title: `HTTP 明文环境下发 Secure Cookie：${sc.name}`,
          detail: `接口 ${e.pathname} 在 http:// 下设置了 Secure Cookie "${sc.name}"，非 localhost 场景会被浏览器丢弃。`,
          entryIds: [e.id],
          suspectSide: 'backend_auth',
        });
      }
    }

    // 检查先前下发给同 host 的 Cookie 是否在后续 401/403 API 请求中丢失
    if ((e.status === 401 || e.status === 403) && setCookieHistory.length > 0) {
      const sentNames = new Set((e.reqCookies || []).map((c) => c.name));
      const missing = setCookieHistory.filter((sc) => sc.host === e.host && !sentNames.has(sc.name));
      if (missing.length > 0) {
        const sample = missing[missing.length - 1];
        addFinding({
          type: 'auth_cookie_issue',
          severity: 'warning',
          title: `后续鉴权请求未携带此前下发的 Cookie "${sample.name}"`,
          detail: `此前 ${sample.entryId} 下发了 ${sample.name}（SameSite=${sample.sameSite || 'default'}, Secure=${sample.secure}），但在 ${e.id} (${e.status}) 中未携带，可能是跨域 credentials 或 SameSite 策略导致。`,
          entryIds: [sample.entryId, e.id],
          suspectSide: 'frontend_or_cors',
        });
      }
    }

    // 5. 慢请求与瓶颈拆解
    if (e.timings.total >= slowThresholdMs || e.timings.wait >= ttfbThresholdMs) {
      addFinding({
        type: 'slow_request',
        severity: e.timings.total >= slowThresholdMs * 2 ? 'warning' : 'info',
        title: `慢接口 (${Math.round(e.timings.total)}ms)：${e.method} ${e.pathname}`,
        detail: classifySlowBottleneck(e.timings, e.size),
        entryIds: [e.id],
        suspectSide: e.timings.wait >= e.timings.total * 0.5 ? 'backend' : 'network_or_payload',
      });
    }

    // 6. 重定向异常
    if (e.status >= 300 && e.status < 400 && e.redirectURL) {
      if (e.url.startsWith('https://') && e.redirectURL.startsWith('http://')) {
        addFinding({
          type: 'redirect_issue',
          severity: 'warning',
          title: `HTTPS 降级重定向到 HTTP：${e.method} ${e.pathname}`,
          detail: `响应 ${e.status} 将 HTTPS 请求重定向至明文 HTTP (${e.redirectURL})，可能触发混合内容拦截或丢失 Authorization 头。`,
          entryIds: [e.id],
          suspectSide: 'backend_gateway',
        });
      }
      if (e.method === 'POST' && (e.status === 301 || e.status === 302)) {
        addFinding({
          type: 'redirect_issue',
          severity: 'warning',
          title: `POST 遭遇 ${e.status} 重定向：${e.pathname}`,
          detail: `浏览器收到 ${e.status} 后通常会把 POST 转为 GET 并丢弃请求体，建议改用 307/308 或直接请求目标地址。`,
          entryIds: [e.id],
          suspectSide: 'backend_gateway',
        });
      }
    }

    // 7. 重复请求风暴追踪（包含 GraphQL operationName，避免不同 GraphQL 查询被误合并）
    if (e.category === 'api') {
      const gqlTag = e.graphqlOp ? `#${e.graphqlOp.type}:${e.graphqlOp.name}` : '';
      const sig = `${e.method} ${e.host}${e.pathname}${gqlTag}?${e.query.map((q) => `${q.name}=${q.value}`).join('&')}`;
      const bucket = recentRequests.get(sig) || [];
      bucket.push(e);
      recentRequests.set(sig, bucket);
    }
  }

  // 结算重复请求风暴
  for (const [sig, list] of recentRequests.entries()) {
    if (list.length < stormMinCount) continue;
    // 滑动窗口检测 stormWindowMs 内触发 >= stormMinCount 次
    let left = 0;
    for (let right = 0; right < list.length; right += 1) {
      while (list[right].startMs - list[left].startMs > stormWindowMs) {
        left += 1;
      }
      const spanCount = right - left + 1;
      if (spanCount >= stormMinCount && !reportedStormKeys.has(sig)) {
        reportedStormKeys.add(sig);
        const burst = list.slice(left, right + 1);
        const spanMs = Math.round(burst[burst.length - 1].startMs - burst[0].startMs);
        addFinding({
          type: 'request_storm',
          severity: spanCount >= 5 ? 'critical' : 'warning',
          title: `重复请求风暴 (${spanCount} 次 / ${spanMs}ms)：${burst[0].method} ${burst[0].pathname}`,
          detail: `在 ${spanMs}ms 内连续发出了 ${spanCount} 次完全相同的请求，常见原因：React useEffect 依赖死循环、按钮缺少防抖、或失败重试未设退避上限。`,
          entryIds: burst.map((b) => b.id),
          suspectSide: 'frontend',
        });
        break;
      }
    }
  }

  // 8. 并发写竞争 / GET 乱序返回风险
  const byEndpoint = new Map();
  for (const e of entries) {
    if (e.category !== 'api') continue;
    const gqlTag = e.graphqlOp ? `#${e.graphqlOp.type}:${e.graphqlOp.name}` : '';
    const key = `${e.method} ${e.host}${e.pathname}${gqlTag}`;
    const arr = byEndpoint.get(key) || [];
    arr.push(e);
    byEndpoint.set(key, arr);
  }
  for (const [, arr] of byEndpoint.entries()) {
    if (arr.length < 2) continue;
    for (let i = 0; i < arr.length - 1; i += 1) {
      const a = arr[i];
      const b = arr[i + 1];
      const aEnd = a.startMs + a.timings.total;
      const bEnd = b.startMs + b.timings.total;
      const overlaps = b.startMs < aEnd;
      if (!overlaps) continue;

      if (WRITE_METHODS.has(a.method)) {
        addFinding({
          type: 'race_condition',
          severity: 'warning',
          title: `并发写请求重叠：${a.method} ${a.pathname}`,
          detail: `${a.id} 尚未完成时 ${b.id} 已并发发出同一写接口，可能造成重复提交或脏覆盖。`,
          entryIds: [a.id, b.id],
          suspectSide: 'frontend_or_backend',
        });
        break;
      } else if (a.method === 'GET' && bEnd < aEnd - 20) {
        addFinding({
          type: 'race_condition',
          severity: 'info',
          title: `GET 后发先至乱序风险：${a.pathname}`,
          detail: `${b.id} 比 ${a.id} 更晚发出但更早返回（相差 ${Math.round(aEnd - bEnd)}ms），若前端未做 AbortController 或序号校验，旧响应可能覆盖新状态。`,
          entryIds: [a.id, b.id],
          suspectSide: 'frontend',
        });
        break;
      }
    }
  }

  // 将病灶标签回填到对应条目
  for (const e of entries) {
    e.issues = [...new Set(findingIndex.get(e.id) || [])];
  }

  // 排序并计算健康分与「第一张多米诺骨牌」疑似根因起点
  findings.sort((a, b) => (SEV_ORDER[a.severity] ?? 9) - (SEV_ORDER[b.severity] ?? 9));

  let penalty = 0;
  const countsBySeverity = { critical: 0, warning: 0, info: 0 };
  const countsByType = {};
  const attribution = {
    backend: 0,
    frontend: 0,
    gateway_cors: 0,
    auth: 0,
    network: 0,
  };

  for (const f of findings) {
    countsBySeverity[f.severity] = (countsBySeverity[f.severity] || 0) + 1;
    countsByType[f.type] = (countsByType[f.type] || 0) + 1;
    penalty += SEV_WEIGHT[f.severity] || 2;

    const side = String(f.suspectSide || '');
    if (side.includes('cors') || side.includes('gateway')) attribution.gateway_cors += 1;
    else if (side.includes('auth')) attribution.auth += 1;
    else if (side.startsWith('backend')) attribution.backend += 1;
    else if (side.startsWith('frontend')) attribution.frontend += 1;
    else attribution.network += 1;
  }
  const healthScore = Math.max(0, Math.min(100, 100 - Math.min(penalty, 100)));

  const attributionLabels = [
    ['backend', '后端服务/接口'],
    ['auth', '鉴权/Cookie 策略'],
    ['gateway_cors', '网关/CORS 配置'],
    ['frontend', '前端调用/状态管理'],
    ['network', '网络链路/包体'],
  ];
  const topBlame = attributionLabels
    .map(([key, label]) => ({ key, label, count: attribution[key] }))
    .filter((item) => item.count > 0)
    .sort((a, b) => b.count - a.count);

  // 寻找时间轴上最早出现的 critical/warning 病灶作为疑似第一触发点
  const entryById = new Map(entries.map((e) => [e.id, e]));
  let firstDomino = null;
  for (const f of findings) {
    if (f.severity === 'info') continue;
    const firstEntry = entryById.get(f.entryIds?.[0]);
    if (!firstEntry) continue;
    if (!firstDomino || firstEntry.startMs < firstDomino.startMs) {
      firstDomino = {
        findingId: f.id,
        entryId: firstEntry.id,
        offsetMs: firstEntry.offsetMs,
        startMs: firstEntry.startMs,
        type: f.type,
        title: f.title,
        suspectSide: f.suspectSide,
      };
    }
  }
  if (firstDomino) {
    delete firstDomino.startMs;
  }

  return {
    healthScore,
    countsBySeverity,
    countsByType,
    attribution,
    topBlame,
    firstDomino,
    findings,
  };
}
