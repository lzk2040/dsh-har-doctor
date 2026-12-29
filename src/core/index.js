/**
 * dsh-har-doctor 核心门面导出（零依赖）
 */

import { parseHar, compactJson } from './parser.js';
import { diagnoseHar } from './detector.js';
import { diffEntries } from './differ.js';
import { exportRepro, exportCurl, exportFetch, exportPlaywright, exportMsw } from './exporter.js';
import { RedactionRegistry, inspectJwtMeta, isSensitiveHeaderName } from './redactor.js';

/**
 * 一站式解析 + 脱敏 + 病灶诊断
 */
export function analyzeHar(input, options = {}) {
  const parsed = parseHar(input, options);
  const diagnosis = diagnoseHar(parsed, options);
  return {
    meta: parsed.meta,
    redaction: parsed.redaction,
    diagnosis,
    entries: parsed.entries,
  };
}

/**
 * 生成适合返回给模型或 UI 列表的精简条目摘要（不含大请求体/响应体）
 */
export function toEntrySummary(e) {
  return {
    id: e.id,
    method: e.method,
    status: e.status,
    statusText: e.statusText,
    host: e.host,
    pathname: e.pathname,
    displayPath: e.displayPath || e.pathname,
    graphqlOp: e.graphqlOp || null,
    url: e.url,
    category: e.category,
    offsetMs: e.offsetMs,
    totalMs: e.timings.total,
    ttfbMs: e.timings.wait,
    size: e.size,
    resMime: e.resMime,
    traceId: e.traceId,
    issues: e.issues,
  };
}

/**
 * 生成发给 AI 的高信噪比单条详情视图（强制脱敏 + 压缩）
 */
export function toAiEntryDetail(e) {
  return {
    id: e.id,
    startedDateTime: e.startedDateTime,
    offsetMs: e.offsetMs,
    method: e.method,
    url: e.url,
    status: e.status,
    statusText: e.statusText,
    category: e.category,
    traceId: e.traceId,
    issues: e.issues,
    timings: e.timings,
    size: e.size,
    jwtMetas: e.jwtMetas,
    setCookies: e.setCookies,
    request: {
      query: e.query,
      headers: e.reqHeaders.map((h) => ({ name: h.name, value: h.value })),
      cookies: e.reqCookies,
      mimeType: e.reqMime,
      bodyKind: e.reqBody.kind,
      bodySize: e.reqBody.size,
      bodyTruncated: e.reqBody.truncated,
      body: e.reqBody.json ?? e.reqBody.text,
    },
    response: {
      headers: e.resHeaders.map((h) => ({ name: h.name, value: h.value })),
      redirectURL: e.redirectURL || undefined,
      failureReason: e.failureReason || undefined,
      mimeType: e.resMime,
      bodyKind: e.resBody.kind,
      bodySize: e.resBody.size,
      bodyTruncated: e.resBody.truncated,
      body: e.resBody.json ?? e.resBody.text,
    },
  };
}

/**
 * 按条件检索 HAR 条目
 */
export function searchEntries(report, query = {}) {
  const {
    urlPattern,
    method,
    statusMin,
    statusMax,
    issueType,
    onlyErrors = false,
    minMs,
    text,
    limit = 30,
  } = query;

  let re = null;
  if (urlPattern) {
    try {
      re = new RegExp(urlPattern, 'i');
    } catch {
      re = null;
    }
  }
  const needle = text ? String(text).toLowerCase() : '';
  const wantMethod = method ? String(method).toUpperCase() : '';

  const matched = [];
  for (const e of report.entries || []) {
    if (wantMethod && e.method !== wantMethod) continue;
    if (typeof statusMin === 'number' && e.status < statusMin) continue;
    if (typeof statusMax === 'number' && e.status > statusMax) continue;
    if (onlyErrors && !(e.status === 0 || e.status >= 400 || (e.issues && e.issues.length > 0))) continue;
    if (issueType && !(e.issues || []).includes(issueType)) continue;
    if (typeof minMs === 'number' && e.timings.total < minMs) continue;
    if (urlPattern) {
      const hit = re ? re.test(e.url) : e.url.toLowerCase().includes(String(urlPattern).toLowerCase());
      if (!hit) continue;
    }
    if (needle) {
      const hay = `${e.url}\n${e.reqBody?.text || ''}\n${e.resBody?.text || ''}\n${e.traceId || ''}`.toLowerCase();
      if (!hay.includes(needle)) continue;
    }
    matched.push(toEntrySummary(e));
    if (matched.length >= Math.min(Math.max(Number(limit) || 30, 1), 100)) break;
  }

  return matched;
}

/**
 * 生成发给 AI 或人类分享的精简 Markdown 体检报告（脱敏）
 */
export function formatMarkdownSummary(report, label = 'HAR 体检报告') {
  const { meta, redaction, diagnosis } = report;
  const lines = [
    `# ${label}`,
    '',
    `- **健康评分**：${diagnosis.healthScore} / 100`,
    `- **总请求数**：${meta.totalRawEntries}（保留核心请求 ${meta.keptEntries} 条，已自动折叠成功静态资源 ${meta.staticSummary.collapsedCount} 条）`,
    `- **隐私脱敏**：已自动一致化脱敏 ${redaction.totalHits} 处敏感字段（${redaction.uniqueSecrets} 个独立指纹）`,
    `- **病灶统计**：严重 ${diagnosis.countsBySeverity.critical} · 警告 ${diagnosis.countsBySeverity.warning} · 提示 ${diagnosis.countsBySeverity.info}`,
  ];

  if (diagnosis.firstDomino) {
    lines.push(
      `- **疑似根因起点（第一张多米诺骨牌）**：\`${diagnosis.firstDomino.entryId}\` (+${diagnosis.firstDomino.offsetMs}ms) — ${diagnosis.firstDomino.title}`
    );
  }
  if (diagnosis.topBlame && diagnosis.topBlame.length > 0) {
    lines.push(
      `- **疑似责任侧分布**：${diagnosis.topBlame.map((b) => `${b.label} (${b.count})`).join(' · ')}`
    );
  }

  if (diagnosis.findings.length > 0) {
    lines.push('', '## 检出的关键病灶', '');
    for (const f of diagnosis.findings.slice(0, 15)) {
      const badge = f.severity === 'critical' ? '[严重]' : f.severity === 'warning' ? '[警告]' : '[提示]';
      lines.push(`- ${badge} **${f.title}**（条目: ${f.entryIds.map((id) => `\`${id}\``).join(', ')}）`);
      lines.push(`  - ${f.detail}`);
    }
  } else {
    lines.push('', '未检出明显异常病灶。');
  }

  return lines.join('\n');
}

export {
  parseHar,
  compactJson,
  diagnoseHar,
  diffEntries,
  exportRepro,
  exportCurl,
  exportFetch,
  exportPlaywright,
  exportMsw,
  RedactionRegistry,
  inspectJwtMeta,
  isSensitiveHeaderName,
};
