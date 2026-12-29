/**
 * @qingfeng155/dsh-har-doctor 宿主入口（Cordis 插件）
 *
 * - 所有 HTTP 路由严格接入 DSH 官方路由准入（connection.admit）+ 回环/Origin/CSRF 校验
 * - 可按配置注册 5 个渐进式披露 Agent 工具，或在 config.registerTools=false 下以零 Token 税运行
 */

import { diffEntries, exportRepro, formatMarkdownSummary, searchEntries, toAiEntryDetail } from '../core/index.js';
import {
  ROUTE_PREFIX,
  WRITE_INTENT_HEADER,
  WRITE_INTENT_VALUE,
  admissionFacts,
  evaluateHostAdmission,
  isAuthorizedRequest,
} from './admission.js';
import { HarStore, discoverWorkspaceHars } from './store.js';
import { createHarTools } from './tools.js';

export const name = 'dsh-har-doctor';

const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(body);
}

function readJsonBody(req, maxBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === 'object') {
      return resolve(req.body);
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error(`Request body exceeds ${(maxBytes / 1024 / 1024).toFixed(0)} MB limit`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 处理 /api/dsh-har-doctor/* 请求
 */
export async function handleHarDoctorRequest(ctx, req, res, options = {}) {
  const store = options.store;
  const maxBodyBytes = Number(options.maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES;
  const method = String(req?.method || 'GET').toUpperCase();
  const isWrite = method === 'POST';

  if (method !== 'GET' && method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method Not Allowed' });
  }

  const hostAdmission = evaluateHostAdmission(options.gateCtx ?? ctx, req);
  if (!hostAdmission.ok) {
    return sendJson(res, hostAdmission.status, { ok: false, error: hostAdmission.reason });
  }

  const auth = isAuthorizedRequest(req, { requireWriteIntent: isWrite });
  if (!auth.ok) {
    return sendJson(res, auth.status, { ok: false, error: auth.reason });
  }

  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    return sendJson(res, 400, { ok: false, error: 'Invalid request URL' });
  }

  const subPath = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length) || '/'
    : url.pathname;

  try {
    if (method === 'GET') {
      if (subPath === '/list' || subPath === '/') {
        return sendJson(res, 200, { ok: true, items: store.list() });
      }

      if (subPath === '/workspace-hars') {
        const rootDir = options.workspaceDir || process.cwd();
        const files = discoverWorkspaceHars(rootDir, { maxDepth: 3, limit: 15 });
        return sendJson(res, 200, { ok: true, rootDir, files });
      }

      if (subPath === '/report') {
        const rec = store.get(url.searchParams.get('id') || undefined);
        if (!rec) return sendJson(res, 404, { ok: false, error: 'HAR not found' });
        return sendJson(res, 200, { ok: true, data: store.toOverviewPayload(rec) });
      }

      if (subPath === '/search') {
        const rec = store.get(url.searchParams.get('id') || undefined);
        if (!rec) return sendJson(res, 404, { ok: false, error: 'HAR not found' });
        const entries = searchEntries(rec.report, {
          urlPattern: url.searchParams.get('url') || undefined,
          method: url.searchParams.get('method') || undefined,
          issueType: url.searchParams.get('issue') || undefined,
          onlyErrors: url.searchParams.get('errors') === '1',
          text: url.searchParams.get('text') || undefined,
          limit: Number(url.searchParams.get('limit') || 50),
        });
        return sendJson(res, 200, { ok: true, harId: rec.id, entries });
      }

      if (subPath === '/entry') {
        const harId = url.searchParams.get('id') || undefined;
        const entryId = url.searchParams.get('entryId') || '';
        const entry = store.getEntry(harId, entryId);
        if (!entry) return sendJson(res, 404, { ok: false, error: `Entry ${entryId} not found` });
        return sendJson(res, 200, { ok: true, entry: toAiEntryDetail(entry) });
      }

      if (subPath === '/diff') {
        const harId = url.searchParams.get('id') || undefined;
        const a = store.getEntry(harId, url.searchParams.get('a') || '');
        const b = store.getEntry(harId, url.searchParams.get('b') || '');
        if (!a || !b) return sendJson(res, 404, { ok: false, error: 'Both entry a and b must exist' });
        return sendJson(res, 200, { ok: true, diff: diffEntries(a, b) });
      }

      if (subPath === '/export') {
        const harId = url.searchParams.get('id') || undefined;
        const entryId = url.searchParams.get('entryId') || '';
        const format = url.searchParams.get('format') || 'curl';
        const entry = store.getEntry(harId, entryId);
        if (!entry) return sendJson(res, 404, { ok: false, error: `Entry ${entryId} not found` });
        return sendJson(res, 200, { ok: true, exported: exportRepro(entry, format) });
      }

      if (subPath === '/markdown') {
        const rec = store.get(url.searchParams.get('id') || undefined);
        if (!rec) return sendJson(res, 404, { ok: false, error: 'HAR not found' });
        return sendJson(res, 200, {
          ok: true,
          markdown: formatMarkdownSummary(rec.report, `HAR 体检：${rec.name} (${rec.id})`),
        });
      }

      return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${subPath}` });
    }

    // POST 写接口
    const body = await readJsonBody(req, maxBodyBytes);

    if (subPath === '/analyze') {
      let rec;
      if (typeof body.filePath === 'string' && body.filePath.trim()) {
        rec = store.loadFromFile(body.filePath, {
          includeStaticSuccess: Boolean(body.includeStaticSuccess),
        });
      } else if (typeof body.content === 'string' && body.content.trim()) {
        rec = store.loadFromText(body.content, {
          name: body.name || 'uploaded.har',
          source: body.source || 'upload',
          includeStaticSuccess: Boolean(body.includeStaticSuccess),
        });
      } else {
        return sendJson(res, 400, { ok: false, error: '请提供 content (HAR JSON 文本) 或 filePath' });
      }
      return sendJson(res, 200, { ok: true, data: store.toOverviewPayload(rec) });
    }

    if (subPath === '/delete') {
      const deleted = body.id ? store.delete(body.id) : false;
      return sendJson(res, 200, { ok: true, deleted });
    }

    return sendJson(res, 404, { ok: false, error: `Unknown endpoint: ${subPath}` });
  } catch (err) {
    return sendJson(res, 400, {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Cordis 插件主入口
 */
export function apply(ctx, config = {}) {
  const maxUploadBytes = Number(config?.maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES;
  const store = new HarStore({ maxFileBytes: maxUploadBytes });

  let gateCtx;
  try {
    ctx.inject?.(['connection', 'connection.authentication'], (loginCtx) => {
      gateCtx = loginCtx;
      return () => {
        if (gateCtx === loginCtx) gateCtx = undefined;
      };
    });
  } catch (err) {
    ctx.logger?.warn?.(`dsh-har-doctor: inject connection admission skipped: ${err?.message || err}`);
  }

  try {
    ctx.inject?.(['webServer'], (child) => {
      try {
        const registerRoute = () =>
          child.webServer.register({
            kind: 'prefix',
            path: ROUTE_PREFIX,
            handler: (req, res) =>
              handleHarDoctorRequest(ctx, req, res, { gateCtx, store, maxUploadBytes }),
          });

        if (typeof child.effect === 'function') {
          child.effect(registerRoute, 'dsh-har-doctor: http route');
        } else {
          registerRoute();
        }
      } catch (err) {
        ctx.logger?.warn?.(`dsh-har-doctor: route registration skipped: ${err?.message || err}`);
      }
    });
  } catch (err) {
    ctx.logger?.warn?.(`dsh-har-doctor: inject webServer failed: ${err?.message || err}`);
  }

  if (config?.registerTools !== false) {
    try {
      ctx.inject?.(['tools'], (child) => {
        let disposed = false;
        const disposers = [];
        createHarTools(store)
          .then((tools) => {
            if (disposed) return;
            for (const tool of tools) {
              const dispose = child.tools?.register?.(tool);
              if (typeof dispose === 'function') disposers.push(dispose);
            }
          })
          .catch((err) => {
            ctx.logger?.warn?.(`dsh-har-doctor: tool registration failed: ${err?.message || err}`);
          });
        return () => {
          disposed = true;
          for (const d of disposers) {
            try {
              d();
            } catch {
              // 忽略清理异常
            }
          }
        };
      });
    } catch (err) {
      ctx.logger?.warn?.(`dsh-har-doctor: inject tools skipped: ${err?.message || err}`);
    }
  }
}

export {
  ROUTE_PREFIX,
  WRITE_INTENT_HEADER,
  WRITE_INTENT_VALUE,
  admissionFacts,
  evaluateHostAdmission,
  isAuthorizedRequest,
  HarStore,
  discoverWorkspaceHars,
  createHarTools,
};
