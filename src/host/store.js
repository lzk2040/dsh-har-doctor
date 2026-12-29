/**
 * HAR 报告内存缓存与安全文件加载器（零依赖）
 *
 * 仅在内存中保存脱敏后的分析报告，不落盘原始未脱敏凭据。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { analyzeHar, toEntrySummary } from '../core/index.js';

const DEFAULT_MAX_REPORTS = 12;
const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
const SKIP_SCAN_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'coverage', '.venv', '__pycache__']);

/**
 * 安全扫描指定目录（默认当前工作目录）下的 .har 文件，按最近修改时间倒序返回
 */
export function discoverWorkspaceHars(rootDir = process.cwd(), { maxDepth = 3, limit = 15 } = {}) {
  const results = [];
  const base = path.resolve(rootDir || process.cwd());
  if (!fs.existsSync(base)) return results;

  function walk(dir, depth) {
    if (depth > maxDepth || results.length >= limit * 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (results.length >= limit * 3) break;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.har')) {
        try {
          const stat = fs.statSync(full);
          results.push({
            name: ent.name,
            relativePath: path.relative(base, full),
            filePath: full,
            sizeBytes: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // 忽略无法读取的文件
        }
      }
    }
  }

  walk(base, 0);
  return results.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

export class HarStore {
  constructor(options = {}) {
    this.maxReports = Number(options.maxReports) || DEFAULT_MAX_REPORTS;
    this.maxFileBytes = Number(options.maxFileBytes) || DEFAULT_MAX_FILE_BYTES;
    this._items = new Map();
  }

  _evictIfNeeded() {
    while (this._items.size > this.maxReports) {
      const oldestKey = this._items.keys().next().value;
      this._items.delete(oldestKey);
    }
  }

  _makeId() {
    return `har_${crypto.randomBytes(4).toString('hex')}`;
  }

  loadFromText(rawText, { name = 'pasted.har', source = 'upload', includeStaticSuccess = false } = {}) {
    const bytes = Buffer.byteLength(String(rawText || ''), 'utf8');
    if (bytes === 0) throw new Error('HAR 内容为空');
    if (bytes > this.maxFileBytes) {
      throw new Error(
        `HAR 大小 (${(bytes / 1024 / 1024).toFixed(1)} MB) 超过上限 (${(this.maxFileBytes / 1024 / 1024).toFixed(0)} MB)，请先用离线 CLI 预过滤`
      );
    }
    const report = analyzeHar(rawText, { includeStaticSuccess });
    const id = this._makeId();
    const record = {
      id,
      name: String(name || 'unnamed.har'),
      source,
      sizeBytes: bytes,
      loadedAt: new Date().toISOString(),
      report,
    };
    this._items.set(id, record);
    this._evictIfNeeded();
    return record;
  }

  loadFromFile(filePath, { includeStaticSuccess = false } = {}) {
    if (!filePath || typeof filePath !== 'string') {
      throw new Error('请提供有效的 HAR 文件路径');
    }
    const resolved = path.resolve(filePath.trim());
    if (!fs.existsSync(resolved)) {
      throw new Error(`找不到 HAR 文件：${resolved}`);
    }
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) {
      throw new Error(`目标不是普通文件：${resolved}`);
    }
    if (stat.size > this.maxFileBytes) {
      throw new Error(
        `HAR 文件 (${(stat.size / 1024 / 1024).toFixed(1)} MB) 超过上限 (${(this.maxFileBytes / 1024 / 1024).toFixed(0)} MB)`
      );
    }
    const raw = fs.readFileSync(resolved, 'utf8');
    return this.loadFromText(raw, {
      name: path.basename(resolved),
      source: 'file',
      includeStaticSuccess,
    });
  }

  get(id) {
    if (!id) {
      // 未指定 id 时返回最近载入的一份
      const keys = [...this._items.keys()];
      if (!keys.length) return null;
      return this._items.get(keys[keys.length - 1]) || null;
    }
    return this._items.get(id) || null;
  }

  getEntry(harId, entryId) {
    const rec = this.get(harId);
    if (!rec) return null;
    return rec.report.entries.find((e) => e.id === entryId) || null;
  }

  delete(id) {
    return this._items.delete(id);
  }

  clear() {
    this._items.clear();
  }

  list() {
    return [...this._items.values()]
      .reverse()
      .map((rec) => ({
        id: rec.id,
        name: rec.name,
        source: rec.source,
        sizeBytes: rec.sizeBytes,
        loadedAt: rec.loadedAt,
        healthScore: rec.report.diagnosis.healthScore,
        keptEntries: rec.report.meta.keptEntries,
        totalRawEntries: rec.report.meta.totalRawEntries,
        criticalCount: rec.report.diagnosis.countsBySeverity.critical,
        warningCount: rec.report.diagnosis.countsBySeverity.warning,
        redactedHits: rec.report.redaction.totalHits,
      }));
  }

  toOverviewPayload(rec) {
    return {
      id: rec.id,
      name: rec.name,
      source: rec.source,
      sizeBytes: rec.sizeBytes,
      loadedAt: rec.loadedAt,
      meta: rec.report.meta,
      redaction: rec.report.redaction,
      diagnosis: rec.report.diagnosis,
      entries: rec.report.entries.map(toEntrySummary),
    };
  }
}
