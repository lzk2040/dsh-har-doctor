import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HarStore,
  ROUTE_PREFIX,
  WRITE_INTENT_HEADER,
  WRITE_INTENT_VALUE,
  createHarTools,
  handleHarDoctorRequest,
} from '../src/host/index.js';
import { runCli } from '../src/cli/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const demoHarPath = path.resolve(__dirname, '../examples/demo-checkout-bug.har');
const demoHarRaw = fs.readFileSync(demoHarPath, 'utf8');

function createMockRes() {
  const headers = {};
  let body = '';
  return {
    statusCode: 200,
    headers,
    setHeader(k, v) {
      headers[k.toLowerCase()] = v;
    },
    end(chunk) {
      body += chunk || '';
    },
    json() {
      return JSON.parse(body);
    },
  };
}

function createMockReq({ method = 'GET', url = `${ROUTE_PREFIX}/list`, headers = {}, body, remoteAddress = '127.0.0.1' } = {}) {
  return {
    method,
    url,
    headers: { host: '127.0.0.1:3000', ...headers },
    body,
    socket: { remoteAddress, encrypted: false },
  };
}

test('宿主路由准入：connection.admit 拒绝、非回环、跨站与缺写意图头均拦截', async () => {
  const store = new HarStore();

  // 1. DSH 官方 connection.admit 拒绝
  const rejectGate = {
    get: (k) => (k === 'connection' ? { admit: () => ({ rejection: 401 }) } : undefined),
  };
  const res1 = createMockRes();
  await handleHarDoctorRequest({}, createMockReq(), res1, { store, gateCtx: rejectGate });
  assert.equal(res1.statusCode, 401);
  assert.equal(res1.json().ok, false);

  // 2. 非回环地址拒绝
  const res2 = createMockRes();
  await handleHarDoctorRequest({}, createMockReq({ remoteAddress: '192.168.1.55' }), res2, { store });
  assert.equal(res2.statusCode, 403);

  // 3. cross-site 请求拒绝
  const res3 = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({ headers: { 'sec-fetch-site': 'cross-site' } }),
    res3,
    { store }
  );
  assert.equal(res3.statusCode, 403);

  // 4. POST 缺少防 CSRF 写意图头拒绝
  const res4 = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({ method: 'POST', url: `${ROUTE_PREFIX}/analyze`, body: { content: demoHarRaw } }),
    res4,
    { store }
  );
  assert.equal(res4.statusCode, 403);
});

test('宿主 HTTP 路由全流程：上传分析 -> 列表 -> 单条 -> Diff -> 导出 -> 删除', async () => {
  const store = new HarStore();
  const allowGate = {
    get: (k) => (k === 'connection' ? { admit: () => ({ admitted: true }) } : undefined),
  };

  // POST /analyze
  const resAnalyze = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({
      method: 'POST',
      url: `${ROUTE_PREFIX}/analyze`,
      headers: { [WRITE_INTENT_HEADER]: WRITE_INTENT_VALUE },
      body: { name: 'demo.har', content: demoHarRaw },
    }),
    resAnalyze,
    { store, gateCtx: allowGate }
  );
  assert.equal(resAnalyze.statusCode, 200);
  const analyzed = resAnalyze.json();
  assert.equal(analyzed.ok, true);
  const harId = analyzed.data.id;

  // GET /entry
  const resEntry = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({ url: `${ROUTE_PREFIX}/entry?id=${harId}&entryId=e3` }),
    resEntry,
    { store, gateCtx: allowGate }
  );
  assert.equal(resEntry.statusCode, 200);
  assert.equal(resEntry.json().entry.status, 401);

  // GET /diff
  const resDiff = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({ url: `${ROUTE_PREFIX}/diff?id=${harId}&a=e2&b=e3` }),
    resDiff,
    { store, gateCtx: allowGate }
  );
  assert.equal(resDiff.statusCode, 200);
  assert.equal(resDiff.json().diff.meta.statusChanged, true);

  // GET /export
  const resExport = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({ url: `${ROUTE_PREFIX}/export?id=${harId}&entryId=e3&format=msw` }),
    resExport,
    { store, gateCtx: allowGate }
  );
  assert.equal(resExport.statusCode, 200);
  assert.ok(resExport.json().exported.code.includes('HttpResponse.json'));

  // POST /delete
  const resDel = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({
      method: 'POST',
      url: `${ROUTE_PREFIX}/delete`,
      headers: { [WRITE_INTENT_HEADER]: WRITE_INTENT_VALUE },
      body: { id: harId },
    }),
    resDel,
    { store, gateCtx: allowGate }
  );
  assert.equal(resDel.json().deleted, true);
});

test('5 个渐进式 Agent 工具端到端调用验证', async () => {
  const store = new HarStore();
  const tools = await createHarTools(store);
  assert.equal(tools.length, 5);
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

  const summary = await byName.har_summary.execute({ file_path: demoHarPath });
  assert.ok(summary.harId);
  assert.ok(summary.findings.length >= 5);

  const searched = await byName.har_search.execute({ har_id: summary.harId, only_errors: true });
  assert.ok(searched.matchCount >= 4);

  const inspected = await byName.har_inspect.execute({ har_id: summary.harId, entry_id: 'e3' });
  assert.equal(inspected.entry.status, 401);

  const diffed = await byName.har_diff.execute({ har_id: summary.harId, entry_a: 'e2', entry_b: 'e3' });
  assert.ok(diffed.diff.highlights.length >= 3);

  const repro = await byName.har_export_repro.execute({ har_id: summary.harId, entry_id: 'e3', format: 'playwright' });
  assert.ok(repro.code.includes('@playwright/test'));
});

test('工作区 .har 自动发现路由验证', async () => {
  const store = new HarStore();
  const projectRoot = path.resolve(__dirname, '..');
  const res = createMockRes();
  await handleHarDoctorRequest(
    {},
    createMockReq({ url: `${ROUTE_PREFIX}/workspace-hars` }),
    res,
    { store, workspaceDir: projectRoot }
  );
  assert.equal(res.statusCode, 200);
  const payload = res.json();
  assert.equal(payload.ok, true);
  assert.ok(payload.files.some((f) => f.name === 'demo-checkout-bug.har'));
});

test('离线 CLI 执行验证', () => {
  const logs = [];
  const orig = console.log;
  console.log = (...a) => logs.push(a.join(' '));
  try {
    const code = runCli(['inspect', demoHarPath]);
    assert.equal(code, 0);
    assert.ok(logs.join('\n').includes('伪 200 业务报错'));
  } finally {
    console.log = orig;
  }
});
