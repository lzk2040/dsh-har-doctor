/**
 * 脱敏复现脚本导出引擎（零依赖）
 *
 * 所有导出均严格基于脱敏后的请求数据，绝不输出真实 Cookie / Token / 密钥。
 * 支持格式：
 * - curl       — 脱敏 cURL 命令（占位符一目了然，需手动填入本地凭据后执行）
 * - fetch      — 浏览器/Node 20+ 原生 fetch 复现片段
 * - playwright — Playwright APIRequestContext 复现测试用例
 * - msw        — MSW v2 Mock Handler，可直接放入前端项目离线复现后端返回
 */

const SKIP_REPRO_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'accept-encoding',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'user-agent',
  'origin',
  'referer',
]);

function shellQuote(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

function cleanHeaders(entry) {
  const out = {};
  for (const h of entry.reqHeaders || []) {
    const k = String(h.name || '');
    const lower = k.toLowerCase();
    if (!k || k.startsWith(':') || SKIP_REPRO_HEADERS.has(lower)) continue;
    out[k] = h.value;
  }
  return out;
}

export function exportCurl(entry) {
  const lines = [
    '# 已自动脱敏（占位符如 <JWT#1> / <COOKIE#1> 请按需替换为本地测试凭据后再执行）',
    `curl -X ${entry.method} ${shellQuote(entry.url)} \\`,
  ];
  const headers = cleanHeaders(entry);
  for (const [k, v] of Object.entries(headers)) {
    lines.push(`  -H ${shellQuote(`${k}: ${v}`)} \\`);
  }
  if (entry.reqBody && entry.reqBody.kind !== 'empty' && entry.reqBody.text) {
    lines.push(`  --data-raw ${shellQuote(entry.reqBody.text)} \\`);
  }
  // 去掉末尾反斜杠
  const last = lines[lines.length - 1];
  lines[lines.length - 1] = last.replace(/\s*\\$/, '');
  return lines.join('\n');
}

export function exportFetch(entry) {
  const headers = cleanHeaders(entry);
  const opts = {
    method: entry.method,
    headers,
  };
  if (entry.reqBody && entry.reqBody.kind !== 'empty' && entry.reqBody.text) {
    opts.body = entry.reqBody.kind === 'json' && entry.reqBody.json ? '__JSON_BODY__' : entry.reqBody.text;
  }
  let optsStr = JSON.stringify(opts, null, 2);
  if (opts.body === '__JSON_BODY__') {
    optsStr = optsStr.replace('"__JSON_BODY__"', `JSON.stringify(${JSON.stringify(entry.reqBody.json, null, 2)})`);
  }
  return [
    '// 已自动脱敏：请将 <JWT#...> / <COOKIE#...> 替换为测试环境凭据后运行',
    `const response = await fetch(${JSON.stringify(entry.url)}, ${optsStr});`,
    'console.log(response.status, await response.text());',
  ].join('\n');
}

export function exportPlaywright(entry) {
  const headers = cleanHeaders(entry);
  const bodyPart =
    entry.reqBody && entry.reqBody.kind === 'json' && entry.reqBody.json
      ? `    data: ${JSON.stringify(entry.reqBody.json, null, 4)},\n`
      : entry.reqBody && entry.reqBody.text
        ? `    data: ${JSON.stringify(entry.reqBody.text)},\n`
        : '';

  return [
    "import { test, expect } from '@playwright/test';",
    '',
    `// 从 HAR 条目 ${entry.id} (${entry.method} ${entry.pathname}) 生成的脱敏复现测试`,
    `test('repro ${entry.id}: ${entry.method} ${entry.pathname}', async ({ request }) => {`,
    `  const res = await request.fetch(${JSON.stringify(entry.url)}, {`,
    `    method: ${JSON.stringify(entry.method)},`,
    `    headers: ${JSON.stringify(headers, null, 4)},`,
    bodyPart + '  });',
    `  // 抓包现场返回状态码为 ${entry.status}`,
    `  expect(res.status()).toBe(${entry.status || 200});`,
    '});',
  ].join('\n');
}

export function exportMsw(entry) {
  const method = String(entry.method || 'GET').toLowerCase();
  const supported = ['get', 'post', 'put', 'patch', 'delete', 'options', 'head'].includes(method) ? method : 'all';
  const status = entry.status > 0 ? entry.status : 500;
  const matcher = entry.pathname ? `*${entry.pathname}` : entry.url;

  const isJson = entry.resBody?.kind === 'json' && entry.resBody.json !== null;
  const responseExpr = isJson
    ? `HttpResponse.json(${JSON.stringify(entry.resBody.json, null, 4)}, { status: ${status} })`
    : `new HttpResponse(${JSON.stringify(entry.resBody?.text || '')}, { status: ${status} })`;

  return [
    "import { http, HttpResponse } from 'msw';",
    '',
    `// 从 HAR 条目 ${entry.id} 自动生成的脱敏 Mock（原状态码 ${entry.status}）`,
    'export const handlers = [',
    `  http.${supported}(${JSON.stringify(matcher)}, () => {`,
    `    return ${responseExpr};`,
    '  }),',
    '];',
  ].join('\n');
}

export function exportRepro(entry, format = 'curl') {
  if (!entry) throw new Error('未找到对应的 HAR 请求条目');
  const fmt = String(format || 'curl').toLowerCase();
  if (fmt === 'curl') return { format: 'curl', language: 'bash', code: exportCurl(entry) };
  if (fmt === 'fetch') return { format: 'fetch', language: 'javascript', code: exportFetch(entry) };
  if (fmt === 'playwright') return { format: 'playwright', language: 'typescript', code: exportPlaywright(entry) };
  if (fmt === 'msw') return { format: 'msw', language: 'typescript', code: exportMsw(entry) };
  throw new Error(`不支持的导出格式: ${format}（支持 curl / fetch / playwright / msw）`);
}
