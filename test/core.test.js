import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeHar,
  diffEntries,
  exportRepro,
  formatMarkdownSummary,
  searchEntries,
  toAiEntryDetail,
} from '../src/core/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoHarPath = path.resolve(__dirname, '../examples/demo-checkout-bug.har');
const demoHarRaw = fs.readFileSync(demoHarPath, 'utf8');

test('核心解析与静态噪音折叠：默认折叠成功图片，保留所有 API/预检与 GraphQL 操作名', () => {
  const report = analyzeHar(demoHarRaw);
  assert.equal(report.meta.totalRawEntries, 10);
  assert.equal(report.meta.staticSummary.collapsedCount, 1);
  assert.equal(report.meta.keptEntries, 9);

  const gqlEntry = report.entries.find((e) => e.pathname === '/graphql');
  assert.ok(gqlEntry, '应保留 GraphQL 请求');
  assert.equal(gqlEntry.graphqlOp?.name, 'CreatePaymentIntent');
  assert.equal(gqlEntry.graphqlOp?.type, 'mutation');
  assert.equal(gqlEntry.displayPath, '/graphql · mutation CreatePaymentIntent');
});

test('失败静态资源不会被折叠（例如 404 JS/PNG 必须保留）', () => {
  const har = {
    log: {
      version: '1.2',
      entries: [
        {
          startedDateTime: '2026-12-29T04:00:00.000Z',
          time: 30,
          _resourceType: 'image',
          request: { method: 'GET', url: 'https://cdn.example.com/missing.png', headers: [] },
          response: { status: 404, statusText: 'Not Found', headers: [], content: { mimeType: 'image/png', size: 0 } },
          timings: { wait: 30 },
        },
      ],
    },
  };
  const report = analyzeHar(har);
  assert.equal(report.meta.staticSummary.collapsedCount, 0);
  assert.equal(report.meta.keptEntries, 1);
  assert.equal(report.entries[0].status, 404);
});

test('一致化脱敏引擎：零原文泄露 + JWT 过期元数据保留 + Cookie 属性保留', () => {
  const report = analyzeHar(demoHarRaw);
  const serialized = JSON.stringify(report);

  // 确认所有敏感原文均未泄露
  for (const forbidden of [
    'DemoPass_987654',
    'alice.demo@example.com',
    '13800138000',
    'demo_session_secret_abc123',
    'sk-demoSecretTokenValue1234567890',
    'demo_query_key_999',
    'demoSignatureValue01',
    'demoSignatureExpired',
  ]) {
    assert.ok(!serialized.includes(forbidden), `不应泄露敏感原文: ${forbidden}`);
  }

  assert.ok(report.redaction.totalHits >= 8);

  // 同一 Cookie 值在 Set-Cookie 与后续 Cookie 中映射到同一一致化指纹
  const loginEntry = report.entries[0];
  const okCheckout = report.entries[1];
  const setCookieHeader = loginEntry.resHeaders.find((h) => h.name.toLowerCase() === 'set-cookie');
  const reqCookieHeader = okCheckout.reqHeaders.find((h) => h.name.toLowerCase() === 'cookie');
  assert.ok(setCookieHeader.value.includes('HttpOnly'));
  assert.ok(setCookieHeader.value.includes('SameSite=None'));
  const m1 = setCookieHeader.value.match(/sid=(<COOKIE#\d+>)/);
  const m2 = reqCookieHeader.value.match(/sid=(<COOKIE#\d+>)/);
  assert.ok(m1 && m2 && m1[1] === m2[1], '相同 Cookie 应保持一致指纹编号');

  // 失败结账请求携带的 JWT 应解析出 expired=true
  const failedCheckout = report.entries[2];
  assert.equal(failedCheckout.status, 401);
  assert.ok(failedCheckout.jwtMetas.some((j) => j.expired === true));
});

test('0-Token 确定性病灶检测：覆盖鉴权/Cookie、伪200、慢TTFB、CORS、请求风暴', () => {
  const report = analyzeHar(demoHarRaw);
  const types = new Set(report.diagnosis.findings.map((f) => f.type));

  assert.ok(types.has('auth_cookie_issue'), '应检出鉴权/JWT过期/Set-Cookie 问题');
  assert.ok(types.has('pseudo_200_error'), '应检出伪 200 业务报错');
  assert.ok(types.has('slow_request'), '应检出慢接口 TTFB');
  assert.ok(types.has('cors_failure'), '应检出 OPTIONS CORS 预检失败');
  assert.ok(types.has('request_storm'), '应检出 3 次重复请求风暴');
  assert.ok(report.diagnosis.healthScore < 60);
  assert.ok(report.diagnosis.firstDomino, '应识别疑似根因起点');
  assert.ok(Array.isArray(report.diagnosis.topBlame) && report.diagnosis.topBlame.length >= 2, '应输出责任侧归因分布');

  const md = formatMarkdownSummary(report, 'Demo 体检');
  assert.ok(md.includes('健康评分'));
  assert.ok(md.includes('疑似根因起点'));
  assert.ok(md.includes('疑似责任侧分布'));
});

test('双请求 Diff：精准识别成功与失败结账的 JWT、Cookie 与入参差异', () => {
  const report = analyzeHar(demoHarRaw);
  const okCheckout = report.entries[1]; // e2
  const failedCheckout = report.entries[2]; // e3
  const diff = diffEntries(okCheckout, failedCheckout);

  assert.equal(diff.meta.statusChanged, true);
  assert.ok(diff.cookieDiff.removed.some((c) => c.key === 'sid'), '应识别出 sid Cookie 丢失');
  assert.ok(
    diff.reqHeaderDiff.changed.some((h) => h.key === 'authorization'),
    '应识别出 Authorization JWT 变化'
  );
  assert.ok(
    diff.reqBodyDiff.changes.some((c) => c.path === 'qty' && c.before === 1 && c.after === 2),
    '应识别出 JSON 请求体 qty 变更'
  );
});

test('搜索与 4 种脱敏复现代码导出（curl / fetch / playwright / msw）', () => {
  const report = analyzeHar(demoHarRaw);
  const corsHits = searchEntries(report, { issueType: 'cors_failure' });
  assert.equal(corsHits.length, 1);
  assert.equal(corsHits[0].method, 'OPTIONS');

  const target = report.entries[2]; // e3 (401)
  const detail = toAiEntryDetail(target);
  assert.equal(detail.id, 'e3');

  for (const fmt of ['curl', 'fetch', 'playwright', 'msw']) {
    const out = exportRepro(target, fmt);
    assert.equal(out.format, fmt);
    assert.ok(out.code.length > 40);
    assert.ok(!out.code.includes('demoSignatureExpired'), `${fmt} 导出不得包含真实 JWT`);
    assert.ok(!out.code.includes('demo_query_key_999'), `${fmt} 导出不得包含真实 query key`);
  }
});
