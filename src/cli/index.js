#!/usr/bin/env node
/**
 * dsh-har-doctor 离线 CLI（零依赖）
 *
 * 用法：
 *   dsh-har-doctor inspect <file.har> [--json] [--md] [--include-static]
 *   dsh-har-doctor entry <file.har> <entryId>
 *   dsh-har-doctor diff <file.har> <entryA> <entryB>
 *   dsh-har-doctor export <file.har> <entryId> [--format curl|fetch|playwright|msw]
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  analyzeHar,
  diffEntries,
  exportRepro,
  formatMarkdownSummary,
  toAiEntryDetail,
  toEntrySummary,
} from '../core/index.js';

function printUsage() {
  console.log(`dsh-har-doctor — 零依赖 HAR 抓包脱敏排障 CLI

用法:
  dsh-har-doctor inspect <file.har> [--json | --md] [--include-static]
  dsh-har-doctor entry   <file.har> <entryId>
  dsh-har-doctor diff    <file.har> <entryA> <entryB>
  dsh-har-doctor export  <file.har> <entryId> [--format curl|fetch|playwright|msw]`);
}

function loadReport(filePath, includeStaticSuccess = false) {
  const resolved = path.resolve(filePath);
  const raw = fs.readFileSync(resolved, 'utf8');
  return analyzeHar(raw, { includeStaticSuccess });
}

export function runCli(argv = process.argv.slice(2)) {
  const args = [...argv];
  const cmd = args.shift();

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printUsage();
    return 0;
  }

  const flags = new Set();
  const kvFlags = {};
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--format' && i + 1 < args.length) {
      kvFlags.format = args[++i];
    } else if (a.startsWith('--format=')) {
      kvFlags.format = a.slice('--format='.length);
    } else if (a.startsWith('--')) {
      flags.add(a);
    } else {
      positional.push(a);
    }
  }

  const includeStatic = flags.has('--include-static');

  if (cmd === 'inspect') {
    const file = positional[0];
    if (!file) throw new Error('请指定 HAR 文件路径');
    const report = loadReport(file, includeStatic);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            meta: report.meta,
            redaction: report.redaction,
            diagnosis: report.diagnosis,
            entries: report.entries.map(toEntrySummary),
          },
          null,
          2
        )
      );
      return 0;
    }
    console.log(formatMarkdownSummary(report, `HAR 体检：${path.basename(file)}`));
    return 0;
  }

  if (cmd === 'entry') {
    const [file, entryId] = positional;
    if (!file || !entryId) throw new Error('用法: dsh-har-doctor entry <file.har> <entryId>');
    const report = loadReport(file, includeStatic);
    const entry = report.entries.find((e) => e.id === entryId);
    if (!entry) throw new Error(`未找到条目 ${entryId}`);
    console.log(JSON.stringify(toAiEntryDetail(entry), null, 2));
    return 0;
  }

  if (cmd === 'diff') {
    const [file, idA, idB] = positional;
    if (!file || !idA || !idB) throw new Error('用法: dsh-har-doctor diff <file.har> <entryA> <entryB>');
    const report = loadReport(file, includeStatic);
    const a = report.entries.find((e) => e.id === idA);
    const b = report.entries.find((e) => e.id === idB);
    if (!a || !b) throw new Error(`未找到条目 ${!a ? idA : idB}`);
    console.log(JSON.stringify(diffEntries(a, b), null, 2));
    return 0;
  }

  if (cmd === 'export') {
    const [file, entryId] = positional;
    if (!file || !entryId) throw new Error('用法: dsh-har-doctor export <file.har> <entryId> [--format curl|fetch|playwright|msw]');
    const report = loadReport(file, includeStatic);
    const entry = report.entries.find((e) => e.id === entryId);
    if (!entry) throw new Error(`未找到条目 ${entryId}`);
    const out = exportRepro(entry, kvFlags.format || 'curl');
    console.log(out.code);
    return 0;
  }

  throw new Error(`未知子命令：${cmd}`);
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isDirectRun) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    console.error(`[dsh-har-doctor] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
