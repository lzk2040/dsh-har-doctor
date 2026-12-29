/**
 * 渐进式披露的 5 个模型侧 HAR 诊断工具（零依赖）
 *
 * 所有返回结果均经过一致化脱敏与正文压缩，避免爆上下文与泄露 Cookie/Token。
 * 若宿主安装了 @deepseek-ai/dsh-tools，则通过 defineTool 包装；否则返回标准等价定义。
 */

import {
  diffEntries,
  exportRepro,
  formatMarkdownSummary,
  searchEntries,
  toAiEntryDetail,
  toEntrySummary,
} from '../core/index.js';

const ANY_OBJECT_SCHEMA = { type: 'object', additionalProperties: true };

async function resolveDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (typeof mod?.defineTool === 'function') return mod.defineTool;
  } catch {
    // 离线测试或未显式暴露该子包时使用内置兼容构造器
  }
  return (spec) => spec;
}

function resolveRecord(store, args = {}) {
  if (args.file_path) {
    return store.loadFromFile(args.file_path, {
      includeStaticSuccess: Boolean(args.include_static),
    });
  }
  const rec = store.get(args.har_id);
  if (!rec) {
    throw new Error(
      args.har_id
        ? `未找到编号为 ${args.har_id} 的 HAR 缓存；请传 file_path 或先在 HAR 排障工作台载入文件。`
        : '当前尚未载入任何 HAR 文件；请提供本地 file_path 或在 HAR 排障工作台拖入 .har 文件。'
    );
  }
  return rec;
}

export async function createHarTools(store) {
  const defineTool = await resolveDefineTool();

  const harSummary = defineTool({
    name: 'har_summary',
    description:
      'Load a local .har capture file (or inspect an already uploaded har_id) and return a redacted, noise-filtered health summary: ' +
      'health score, top network findings (4xx/5xx, pseudo-200 errors, CORS failures, expired JWT/Cookie loss, request storms, slow TTFB, race conditions), ' +
      'first domino suspect entry, and redaction counts. Always call this first before inspecting individual entries.',
    parameters: {
      har_id: { type: 'string', description: 'Cached HAR id from the workbench or a previous har_summary call. Defaults to the latest loaded HAR.' },
      file_path: { type: 'string', description: 'Optional local filesystem path to a .har file to load, redact, and analyze.' },
      include_static: { type: 'boolean', description: 'Keep successful static assets (images/fonts/js/css). Defaults to false to save context.' },
    },
    output: {
      schema: ANY_OBJECT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.markdown || JSON.stringify(value, null, 2) }],
    },
    execute: async (args = {}) => {
      const rec = resolveRecord(store, args);
      const { meta, redaction, diagnosis, entries } = rec.report;
      const topErrorEntries = entries
        .filter((e) => e.status === 0 || e.status >= 400 || e.issues.length > 0)
        .slice(0, 15)
        .map(toEntrySummary);

      return {
        harId: rec.id,
        name: rec.name,
        meta,
        redaction,
        healthScore: diagnosis.healthScore,
        countsBySeverity: diagnosis.countsBySeverity,
        countsByType: diagnosis.countsByType,
        firstDomino: diagnosis.firstDomino,
        findings: diagnosis.findings.slice(0, 20),
        topFlaggedEntries: topErrorEntries,
        markdown: formatMarkdownSummary(rec.report, `HAR 体检：${rec.name} (${rec.id})`),
      };
    },
  });

  const harSearch = defineTool({
    name: 'har_search',
    description:
      'Search and filter entries inside a loaded HAR capture by URL regex, HTTP method, status range, detected issue type, minimum duration, or keyword. Returns compact summaries with entry IDs for har_inspect or har_diff.',
    parameters: {
      har_id: { type: 'string', description: 'Cached HAR id (defaults to latest loaded HAR).' },
      url_pattern: { type: 'string', description: 'Case-insensitive regex or substring to match request URL.' },
      method: { type: 'string', description: 'HTTP method filter (GET, POST, OPTIONS, etc.).' },
      status_min: { type: 'number', description: 'Minimum HTTP status code (e.g. 400).' },
      status_max: { type: 'number', description: 'Maximum HTTP status code (e.g. 599).' },
      issue_type: {
        type: 'string',
        enum: [
          'http_error',
          'pseudo_200_error',
          'cors_failure',
          'auth_cookie_issue',
          'request_storm',
          'slow_request',
          'redirect_issue',
          'race_condition',
        ],
        description: 'Filter by detected issue type.',
      },
      only_errors: { type: 'boolean', description: 'Return only entries with status 0/>=400 or detected issues.' },
      min_ms: { type: 'number', description: 'Minimum total duration in milliseconds.' },
      text: { type: 'string', description: 'Substring to search across URL, traceId, and redacted request/response bodies.' },
      limit: { type: 'number', description: 'Max entries to return (1-100, default 30).' },
    },
    output: {
      schema: ANY_OBJECT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args = {}) => {
      const rec = resolveRecord(store, args);
      const matches = searchEntries(rec.report, {
        urlPattern: args.url_pattern,
        method: args.method,
        statusMin: args.status_min,
        statusMax: args.status_max,
        issueType: args.issue_type,
        onlyErrors: Boolean(args.only_errors),
        minMs: args.min_ms,
        text: args.text,
        limit: args.limit,
      });
      return {
        harId: rec.id,
        totalKept: rec.report.entries.length,
        matchCount: matches.length,
        entries: matches,
      };
    },
  });

  const harInspect = defineTool({
    name: 'har_inspect',
    description:
      'Inspect the full redacted detail of a single HAR entry (headers, consistent secret fingerprints, JWT expiry metadata, Set-Cookie flags, timing breakdown, and compacted request/response payloads).',
    parameters: {
      har_id: { type: 'string', description: 'Cached HAR id (defaults to latest loaded HAR).' },
      entry_id: { type: 'string', required: true, description: 'Entry ID such as "e3" returned by har_summary or har_search.' },
    },
    output: {
      schema: ANY_OBJECT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args = {}) => {
      const rec = resolveRecord(store, args);
      const entry = rec.report.entries.find((e) => e.id === args.entry_id);
      if (!entry) {
        throw new Error(`在 ${rec.id} 中未找到条目 ${args.entry_id}`);
      }
      return {
        harId: rec.id,
        entry: toAiEntryDetail(entry),
      };
    },
  });

  const harDiff = defineTool({
    name: 'har_diff',
    description:
      'Structurally compare two entries inside a HAR capture (e.g. a succeeding request vs a failing one). Highlights differences in status, query params, Cookie/JWT fingerprints, headers, and JSON payloads.',
    parameters: {
      har_id: { type: 'string', description: 'Cached HAR id (defaults to latest loaded HAR).' },
      entry_a: { type: 'string', required: true, description: 'First entry ID (baseline, e.g. "e2").' },
      entry_b: { type: 'string', required: true, description: 'Second entry ID (target, e.g. "e7").' },
    },
    output: {
      schema: ANY_OBJECT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args = {}) => {
      const rec = resolveRecord(store, args);
      const a = rec.report.entries.find((e) => e.id === args.entry_a);
      const b = rec.report.entries.find((e) => e.id === args.entry_b);
      if (!a) throw new Error(`未找到条目 ${args.entry_a}`);
      if (!b) throw new Error(`未找到条目 ${args.entry_b}`);
      return {
        harId: rec.id,
        diff: diffEntries(a, b),
      };
    },
  });

  const harExportRepro = defineTool({
    name: 'har_export_repro',
    description:
      'Generate a strictly redacted reproduction snippet (curl, fetch, playwright test, or MSW v2 mock handler) for a specific HAR entry without exposing real secrets.',
    parameters: {
      har_id: { type: 'string', description: 'Cached HAR id (defaults to latest loaded HAR).' },
      entry_id: { type: 'string', required: true, description: 'Entry ID such as "e3".' },
      format: {
        type: 'string',
        enum: ['curl', 'fetch', 'playwright', 'msw'],
        description: 'Output snippet format (default curl).',
      },
    },
    output: {
      schema: ANY_OBJECT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: `\`\`\`${value.language}\n${value.code}\n\`\`\`` }],
    },
    execute: async (args = {}) => {
      const rec = resolveRecord(store, args);
      const entry = rec.report.entries.find((e) => e.id === args.entry_id);
      if (!entry) throw new Error(`在 ${rec.id} 中未找到条目 ${args.entry_id}`);
      const exported = exportRepro(entry, args.format || 'curl');
      return {
        harId: rec.id,
        entryId: entry.id,
        ...exported,
      };
    },
  });

  return [harSummary, harSearch, harInspect, harDiff, harExportRepro];
}
