/* global window, fetch, document, FileReader */
window.__ModuleLoader__.load({
  id: '@qingfeng155/dsh-har-doctor',
  factory: (require) => {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useCallback, useMemo, useRef } = React;

    const API_BASE = '/api/dsh-har-doctor';
    const PANEL_KEY = 'dsh-har-doctor';
    const REPO_URL = 'https://github.com/lzk2040/dsh-har-doctor';
    const WRITE_HEADERS = {
      'Content-Type': 'application/json',
      'X-DSH-Har-Doctor-Intent': 'write',
    };

    const ISSUE_META = {
      http_error: { label: 'HTTP/网络报错', color: '#ef4444' },
      pseudo_200_error: { label: '伪200业务报错', color: '#dc2626' },
      cors_failure: { label: 'CORS 失败', color: '#ea580c' },
      auth_cookie_issue: { label: '鉴权/Cookie', color: '#d97706' },
      request_storm: { label: '请求风暴', color: '#b91c1c' },
      slow_request: { label: '慢接口', color: '#ca8a04' },
      redirect_issue: { label: '重定向异常', color: '#0284c7' },
      race_condition: { label: '并发竞态', color: '#7c3aed' },
    };

    const METHOD_COLORS = {
      GET: '#0ea5e9',
      POST: '#16a34a',
      PUT: '#d97706',
      PATCH: '#8b5cf6',
      DELETE: '#ef4444',
      OPTIONS: '#64748b',
    };

    function scoreColor(score) {
      if (score >= 90) return '#16a34a';
      if (score >= 75) return '#0ea5e9';
      if (score >= 60) return '#d97706';
      return '#ef4444';
    }

    function statusColor(status) {
      if (status === 0 || status >= 500) return '#ef4444';
      if (status >= 400) return '#d97706';
      if (status >= 300) return '#0284c7';
      return '#16a34a';
    }

    function formatBytes(bytes) {
      if (!bytes || bytes < 1024) return `${bytes || 0} B`;
      if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    }

    async function copyText(text) {
      try {
        if (window?.navigator?.clipboard?.writeText) {
          await window.navigator.clipboard.writeText(text);
          return true;
        }
      } catch {
        // 降级到 execCommand
      }
      let ta = null;
      try {
        ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute?.('readonly', '');
        if (ta.style) {
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          ta.style.pointerEvents = 'none';
        }
        document.body?.appendChild?.(ta);
        ta.select?.();
        return Boolean(document.execCommand?.('copy'));
      } catch {
        return false;
      } finally {
        try {
          if (ta) document.body?.removeChild?.(ta);
        } catch {
          // 忽略清理异常
        }
      }
    }

    async function apiGet(path) {
      const res = await fetch(`${API_BASE}${path}`, { credentials: 'same-origin' });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    async function apiPost(path, payload) {
      const res = await fetch(`${API_BASE}${path}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: WRITE_HEADERS,
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    function HarIcon({ size = 16 } = {}) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('path', { d: 'M3 12h4l2.5-7 5 14 2.5-7H21' }),
        h('circle', { cx: 19, cy: 5, r: 2 })
      );
    }

    function HarDoctorWorkbench() {
      const [history, setHistory] = useState([]);
      const [workspaceHars, setWorkspaceHars] = useState([]);
      const [current, setCurrent] = useState(null);
      const [selectedIds, setSelectedIds] = useState([]);
      const [activeEntry, setActiveEntry] = useState(null);
      const [diffResult, setDiffResult] = useState(null);
      const [exported, setExported] = useState(null);
      const [issueFilter, setIssueFilter] = useState('all');
      const [searchText, setSearchText] = useState('');
      const [filePathInput, setFilePathInput] = useState('');
      const [showPasteBox, setShowPasteBox] = useState(false);
      const [pasteText, setPasteText] = useState('');
      const [dragOver, setDragOver] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [notice, setNotice] = useState('');
      const fileInputRef = useRef(null);

      const flashNotice = useCallback((msg) => {
        setNotice(msg);
        setTimeout(() => setNotice((prev) => (prev === msg ? '' : prev)), 3200);
      }, []);

      const refreshList = useCallback(async (selectId) => {
        try {
          const [{ items }, ws] = await Promise.all([
            apiGet('/list'),
            apiGet('/workspace-hars').catch(() => ({ files: [] })),
          ]);
          setHistory(items || []);
          setWorkspaceHars(ws?.files || []);
          const targetId = selectId || (items && items[0] ? items[0].id : null);
          if (targetId) {
            const { data } = await apiGet(`/report?id=${encodeURIComponent(targetId)}`);
            setCurrent(data);
          } else {
            setCurrent(null);
          }
        } catch (err) {
          setError(err.message || String(err));
        }
      }, []);

      useEffect(() => {
        refreshList();
      }, [refreshList]);

      const analyzeContent = useCallback(
        async (content, name) => {
          setBusy(true);
          setError('');
          try {
            const { data } = await apiPost('/analyze', { content, name });
            setCurrent(data);
            setSelectedIds([]);
            setActiveEntry(null);
            setDiffResult(null);
            setExported(null);
            setShowPasteBox(false);
            setPasteText('');
            await refreshList(data.id);
            flashNotice(`已解析 ${data.name}，自动脱敏 ${data.redaction.totalHits} 处敏感字段`);
          } catch (err) {
            setError(err.message || String(err));
          } finally {
            setBusy(false);
          }
        },
        [refreshList, flashNotice]
      );

      const analyzeFilePath = useCallback(async (overridePath) => {
        const targetPath = typeof overridePath === 'string' ? overridePath : filePathInput.trim();
        if (!targetPath) return;
        setBusy(true);
        setError('');
        try {
          const { data } = await apiPost('/analyze', { filePath: targetPath });
          setCurrent(data);
          setSelectedIds([]);
          setActiveEntry(null);
          setDiffResult(null);
          setExported(null);
          await refreshList(data.id);
          flashNotice(`已从本地加载 ${data.name}`);
        } catch (err) {
          setError(err.message || String(err));
        } finally {
          setBusy(false);
        }
      }, [filePathInput, refreshList, flashNotice]);

      const handleFileObj = useCallback(
        (file) => {
          if (!file) return;
          const reader = new FileReader();
          reader.onload = () => {
            analyzeContent(String(reader.result || ''), file.name || 'uploaded.har');
          };
          reader.onerror = () => setError('读取本地 HAR 文件失败');
          reader.readAsText(file, 'utf-8');
        },
        [analyzeContent]
      );

      const inspectEntry = useCallback(
        async (entryId) => {
          if (!current) return;
          setError('');
          setDiffResult(null);
          setExported(null);
          try {
            const { entry } = await apiGet(
              `/entry?id=${encodeURIComponent(current.id)}&entryId=${encodeURIComponent(entryId)}`
            );
            setActiveEntry(entry);
          } catch (err) {
            setError(err.message || String(err));
          }
        },
        [current]
      );

      const runDiff = useCallback(async () => {
        if (!current || selectedIds.length !== 2) return;
        setError('');
        setActiveEntry(null);
        setExported(null);
        try {
          const { diff } = await apiGet(
            `/diff?id=${encodeURIComponent(current.id)}&a=${encodeURIComponent(selectedIds[0])}&b=${encodeURIComponent(selectedIds[1])}`
          );
          setDiffResult(diff);
        } catch (err) {
          setError(err.message || String(err));
        }
      }, [current, selectedIds]);

      const runExport = useCallback(
        async (entryId, format) => {
          if (!current) return;
          setError('');
          try {
            const { exported: exp } = await apiGet(
              `/export?id=${encodeURIComponent(current.id)}&entryId=${encodeURIComponent(entryId)}&format=${encodeURIComponent(format)}`
            );
            setExported(exp);
            const copied = await copyText(exp.code);
            flashNotice(copied ? `已复制脱敏 ${format.toUpperCase()} 复现代码` : `已生成 ${format.toUpperCase()} 代码`);
          } catch (err) {
            setError(err.message || String(err));
          }
        },
        [current, flashNotice]
      );

      const copyAiPrompt = useCallback(async () => {
        if (!current) return;
        const focus =
          selectedIds.length === 2
            ? `请先调用 har_diff(har_id="${current.id}", entry_a="${selectedIds[0]}", entry_b="${selectedIds[1]}") 对比这两条请求，再定位根因。`
            : selectedIds.length === 1
              ? `请调用 har_inspect(har_id="${current.id}", entry_id="${selectedIds[0]}") 深挖该请求，并结合 har_summary(har_id="${current.id}") 给出根因与修复方案。`
              : `请调用 har_summary(har_id="${current.id}") 查看抓包体检总览，再按需用 har_inspect / har_diff 定位第一张多米诺骨牌（前端还是后端问题）并给出修复建议。`;
        const ok = await copyText(focus);
        flashNotice(ok ? '已复制 DeepSeek 诊断指令，直接粘贴发送即可' : '复制失败，请手动复制');
      }, [current, selectedIds, flashNotice]);

      const copyMarkdown = useCallback(async () => {
        if (!current) return;
        try {
          const { markdown } = await apiGet(`/markdown?id=${encodeURIComponent(current.id)}`);
          const ok = await copyText(markdown);
          flashNotice(ok ? '已复制脱敏 Markdown 体检报告' : '复制失败');
        } catch (err) {
          setError(err.message || String(err));
        }
      }, [current, flashNotice]);

      const toggleSelect = useCallback((id) => {
        setSelectedIds((prev) => {
          if (prev.includes(id)) return prev.filter((x) => x !== id);
          if (prev.length >= 2) return [prev[1], id];
          return [...prev, id];
        });
      }, []);

      const filteredEntries = useMemo(() => {
        if (!current?.entries) return [];
        const needle = searchText.trim().toLowerCase();
        return current.entries.filter((e) => {
          if (issueFilter === 'errors' && !(e.status === 0 || e.status >= 400 || (e.issues && e.issues.length > 0))) {
            return false;
          }
          if (issueFilter !== 'all' && issueFilter !== 'errors' && !(e.issues || []).includes(issueFilter)) {
            return false;
          }
          if (needle) {
            const hay = `${e.id} ${e.method} ${e.status} ${e.url} ${e.traceId || ''}`.toLowerCase();
            if (!hay.includes(needle)) return false;
          }
          return true;
        });
      }, [current, issueFilter, searchText]);

      const maxDurationMs = useMemo(() => {
        if (!current?.entries?.length) return 1;
        return Math.max(1, ...current.entries.map((e) => (e.offsetMs || 0) + (e.totalMs || 0)));
      }, [current]);

      const cardStyle = {
        border: '1px solid rgba(128,148,155,0.24)',
        borderRadius: 10,
        padding: 14,
        background: 'rgba(128,148,155,0.05)',
      };

      const btnStyle = (primary = false) => ({
        padding: '6px 11px',
        borderRadius: 7,
        border: primary ? '1px solid #0ea5e9' : '1px solid rgba(128,148,155,0.35)',
        background: primary ? '#0ea5e9' : 'transparent',
        color: primary ? '#ffffff' : 'inherit',
        fontSize: 12,
        fontWeight: 600,
        cursor: busy ? 'wait' : 'pointer',
      });

      return h(
        'div',
        {
          style: {
            padding: 18,
            maxWidth: 1120,
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            fontFamily: 'system-ui, -apple-system, "Segoe UI", "Microsoft YaHei UI", sans-serif',
            fontSize: 13,
          },
          onDragOver: (e) => {
            e.preventDefault();
            setDragOver(true);
          },
          onDragLeave: () => setDragOver(false),
          onDrop: (e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer?.files?.[0];
            if (f) handleFileObj(f);
          },
        },
        // 顶部标题栏
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 } },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 10 } },
            h(HarIcon, { size: 22 }),
            h(
              'div',
              null,
              h('div', { style: { fontSize: 17, fontWeight: 700 } }, 'HAR 抓包排障医生 · dsh-har-doctor'),
              h(
                'div',
                { style: { fontSize: 12, opacity: 0.72 } },
                '本地一致化脱敏 · 静态噪音折叠 · 0-Token 八类网络病灶预检 · 双请求 Diff · 复现脚本导出'
              )
            )
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            history.length > 0 &&
              h(
                'select',
                {
                  value: current?.id || '',
                  onChange: (e) => refreshList(e.target.value),
                  style: {
                    padding: '6px 8px',
                    borderRadius: 7,
                    border: '1px solid rgba(128,148,155,0.35)',
                    background: 'transparent',
                    color: 'inherit',
                    fontSize: 12,
                  },
                },
                ...history.map((item) =>
                  h(
                    'option',
                    { key: item.id, value: item.id },
                    `${item.name} (${item.healthScore}分 · ${item.criticalCount}严重)`
                  )
                )
              ),
            h('input', {
              ref: fileInputRef,
              type: 'file',
              accept: '.har,.json,application/json',
              style: { display: 'none' },
              onChange: (e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) handleFileObj(f);
              },
            }),
            h('button', { type: 'button', style: btnStyle(true), onClick: () => fileInputRef.current?.click() }, '选择 .har 文件'),
            h(
              'button',
              { type: 'button', style: btnStyle(false), onClick: () => setShowPasteBox((v) => !v) },
              showPasteBox ? '收起粘贴框' : '粘贴 HAR JSON'
            ),
            h('button', { type: 'button', style: btnStyle(false), onClick: () => refreshList(current?.id) }, '刷新')
          )
        ),

        // 拖拽 / 路径快速加载条
        h(
          'div',
          {
            style: {
              ...cardStyle,
              borderStyle: 'dashed',
              borderColor: dragOver ? '#0ea5e9' : 'rgba(128,148,155,0.35)',
              background: dragOver ? 'rgba(14,165,233,0.10)' : 'rgba(128,148,155,0.04)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
            },
          },
          h('span', { style: { fontSize: 12, opacity: 0.85 } }, '直接把浏览器 F12 / Charles 导出的 .har 文件拖到此处，或输入本机路径加载：'),
          h(
            'div',
            { style: { display: 'flex', gap: 6, flex: '1 1 280px', maxWidth: 460 } },
            h('input', {
              type: 'text',
              placeholder: '例如 C:\\logs\\checkout-bug.har',
              value: filePathInput,
              onChange: (e) => setFilePathInput(e.target.value),
              onKeyDown: (e) => e.key === 'Enter' && analyzeFilePath(),
              style: {
                flex: 1,
                padding: '6px 9px',
                borderRadius: 6,
                border: '1px solid rgba(128,148,155,0.35)',
                background: 'transparent',
                color: 'inherit',
                fontSize: 12,
              },
            }),
            h('button', { type: 'button', style: btnStyle(false), disabled: busy, onClick: () => analyzeFilePath() }, '加载路径')
          )
        ),

        workspaceHars.length > 0 &&
          h(
            'div',
            { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
            h('span', { style: { fontSize: 11, opacity: 0.7 } }, '工作区发现的 .har：'),
            ...workspaceHars.slice(0, 6).map((f) =>
              h(
                'button',
                {
                  key: f.filePath,
                  type: 'button',
                  style: { ...btnStyle(false), padding: '4px 9px', fontSize: 11 },
                  title: `${f.relativePath} (${formatBytes(f.sizeBytes)})`,
                  onClick: () => analyzeFilePath(f.filePath),
                },
                `${f.relativePath} (${formatBytes(f.sizeBytes)})`
              )
            )
          ),

        showPasteBox &&
          h(
            'div',
            { style: { ...cardStyle, display: 'flex', flexDirection: 'column', gap: 8 } },
            h('textarea', {
              rows: 6,
              placeholder: '在此粘贴浏览器 DevTools「Copy all as HAR」得到的 JSON 内容...',
              value: pasteText,
              onChange: (e) => setPasteText(e.target.value),
              style: {
                width: '100%',
                boxSizing: 'border-box',
                padding: 8,
                borderRadius: 6,
                border: '1px solid rgba(128,148,155,0.35)',
                background: 'transparent',
                color: 'inherit',
                fontFamily: 'ui-monospace, Consolas, monospace',
                fontSize: 12,
              },
            }),
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } },
              h(
                'button',
                {
                  type: 'button',
                  style: btnStyle(true),
                  disabled: busy || !pasteText.trim(),
                  onClick: () => analyzeContent(pasteText, 'pasted.har'),
                },
                '脱敏并体检'
              )
            )
          ),

        error &&
          h(
            'div',
            {
              style: {
                padding: '9px 12px',
                borderRadius: 8,
                background: 'rgba(239,68,68,0.14)',
                border: '1px solid rgba(239,68,68,0.35)',
                color: '#ef4444',
                fontSize: 12,
              },
            },
            error
          ),

        notice &&
          h(
            'div',
            {
              style: {
                padding: '9px 12px',
                borderRadius: 8,
                background: 'rgba(22,163,74,0.14)',
                border: '1px solid rgba(22,163,74,0.35)',
                color: '#16a34a',
                fontSize: 12,
              },
            },
            notice
          ),

        // 体检结果主体
        current &&
          h(
            React.Fragment,
            null,
            // 体检总览卡片
            h(
              'div',
              { style: { ...cardStyle, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12 } },
              h(
                'div',
                null,
                h('div', { style: { fontSize: 11, opacity: 0.7 } }, '健康评分'),
                h(
                  'div',
                  { style: { fontSize: 28, fontWeight: 800, color: scoreColor(current.diagnosis.healthScore) } },
                  `${current.diagnosis.healthScore}`,
                  h('span', { style: { fontSize: 13, fontWeight: 500, opacity: 0.65 } }, ' / 100')
                ),
                h('div', { style: { fontSize: 11, opacity: 0.7 } }, `ID: ${current.id} · ${formatBytes(current.sizeBytes)}`)
              ),
              h(
                'div',
                null,
                h('div', { style: { fontSize: 11, opacity: 0.7 } }, '核心请求 / 噪音折叠'),
                h('div', { style: { fontSize: 20, fontWeight: 700, marginTop: 4 } }, `${current.meta.keptEntries} 条核心`),
                h(
                  'div',
                  { style: { fontSize: 11, opacity: 0.7 } },
                  `总 ${current.meta.totalRawEntries} 条 · 已折叠静态 ${current.meta.staticSummary.collapsedCount} 条`
                )
              ),
              h(
                'div',
                null,
                h('div', { style: { fontSize: 11, opacity: 0.7 } }, '隐私自动脱敏'),
                h('div', { style: { fontSize: 20, fontWeight: 700, marginTop: 4, color: '#16a34a' } }, `${current.redaction.totalHits} 处已保护`),
                h('div', { style: { fontSize: 11, opacity: 0.7 } }, `${current.redaction.uniqueSecrets} 个一致化指纹`)
              ),
              h(
                'div',
                null,
                h('div', { style: { fontSize: 11, opacity: 0.7 } }, '0-Token 病灶检出'),
                h(
                  'div',
                  { style: { fontSize: 18, fontWeight: 700, marginTop: 4 } },
                  h('span', { style: { color: '#ef4444' } }, `${current.diagnosis.countsBySeverity.critical} 严重`),
                  ' · ',
                  h('span', { style: { color: '#d97706' } }, `${current.diagnosis.countsBySeverity.warning} 警告`)
                ),
                h('div', { style: { fontSize: 11, opacity: 0.7 } }, `${current.diagnosis.countsBySeverity.info} 条提示`)
              )
            ),

            // 疑似责任归属分布条
            current.diagnosis.topBlame &&
              current.diagnosis.topBlame.length > 0 &&
              h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                    padding: '7px 11px',
                    borderRadius: 8,
                    background: 'rgba(14,165,233,0.08)',
                    border: '1px solid rgba(14,165,233,0.22)',
                    fontSize: 12,
                  },
                },
                h('strong', null, '疑似责任归属：'),
                ...current.diagnosis.topBlame.map((b) =>
                  h(
                    'span',
                    {
                      key: b.key,
                      style: {
                        padding: '2px 8px',
                        borderRadius: 99,
                        background: 'rgba(15,23,42,0.12)',
                        fontWeight: 600,
                      },
                    },
                    `${b.label} × ${b.count}`
                  )
                )
              ),

            // 第一张多米诺骨牌提示 + 快捷动作
            h(
              'div',
              { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 } },
              current.diagnosis.firstDomino
                ? h(
                    'button',
                    {
                      type: 'button',
                      onClick: () => inspectEntry(current.diagnosis.firstDomino.entryId),
                      style: {
                        padding: '7px 11px',
                        borderRadius: 8,
                        border: '1px solid rgba(239,68,68,0.35)',
                        background: 'rgba(239,68,68,0.10)',
                        color: 'inherit',
                        fontSize: 12,
                        cursor: 'pointer',
                        textAlign: 'left',
                      },
                    },
                    h('strong', { style: { color: '#ef4444' } }, '疑似根因起点：'),
                    `[${current.diagnosis.firstDomino.entryId} +${current.diagnosis.firstDomino.offsetMs}ms] ${current.diagnosis.firstDomino.title}（点此查看）`
                  )
                : h('span', { style: { fontSize: 12, color: '#16a34a' } }, '未检测到严重或警告级异常病灶'),
              h(
                'div',
                { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
                selectedIds.length === 2 &&
                  h(
                    'button',
                    { type: 'button', style: btnStyle(true), onClick: runDiff },
                    `对比 ${selectedIds[0]} vs ${selectedIds[1]}`
                  ),
                h('button', { type: 'button', style: btnStyle(true), onClick: copyAiPrompt }, '复制 DeepSeek 诊断指令'),
                h('button', { type: 'button', style: btnStyle(false), onClick: copyMarkdown }, '复制脱敏报告')
              )
            ),

            // 筛选栏
            h(
              'div',
              { style: { display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' } },
              h(
                'button',
                {
                  type: 'button',
                  style: btnStyle(issueFilter === 'all'),
                  onClick: () => setIssueFilter('all'),
                },
                `全部 (${current.entries.length})`
              ),
              h(
                'button',
                {
                  type: 'button',
                  style: btnStyle(issueFilter === 'errors'),
                  onClick: () => setIssueFilter('errors'),
                },
                '仅看异常'
              ),
              ...Object.entries(current.diagnosis.countsByType || {}).map(([type, count]) =>
                h(
                  'button',
                  {
                    key: type,
                    type: 'button',
                    style: btnStyle(issueFilter === type),
                    onClick: () => setIssueFilter(type),
                  },
                  `${ISSUE_META[type]?.label || type} (${count})`
                )
              ),
              h('input', {
                type: 'text',
                placeholder: '过滤 URL / 状态码 / TraceID...',
                value: searchText,
                onChange: (e) => setSearchText(e.target.value),
                style: {
                  marginLeft: 'auto',
                  padding: '5px 9px',
                  borderRadius: 6,
                  border: '1px solid rgba(128,148,155,0.35)',
                  background: 'transparent',
                  color: 'inherit',
                  fontSize: 12,
                  minWidth: 200,
                },
              })
            ),

            // 精简瀑布流列表
            h(
              'div',
              { style: { ...cardStyle, padding: 0, overflow: 'hidden' } },
              h(
                'div',
                {
                  style: {
                    maxHeight: 340,
                    overflowY: 'auto',
                  },
                },
                filteredEntries.length === 0
                  ? h('div', { style: { padding: 20, textAlign: 'center', opacity: 0.65 } }, '当前筛选条件下无匹配请求')
                  : filteredEntries.map((e) => {
                      const checked = selectedIds.includes(e.id);
                      const leftPct = Math.min(95, (e.offsetMs / maxDurationMs) * 100);
                      const widthPct = Math.max(2, Math.min(100 - leftPct, (e.totalMs / maxDurationMs) * 100));
                      return h(
                        'div',
                        {
                          key: e.id,
                          onClick: () => inspectEntry(e.id),
                          style: {
                            display: 'grid',
                            gridTemplateColumns: '28px 42px 62px 54px minmax(180px, 1fr) 120px 68px',
                            gap: 8,
                            alignItems: 'center',
                            padding: '8px 12px',
                            borderBottom: '1px solid rgba(128,148,155,0.14)',
                            background:
                              activeEntry?.id === e.id
                                ? 'rgba(14,165,233,0.12)'
                                : checked
                                  ? 'rgba(14,165,233,0.06)'
                                  : 'transparent',
                            cursor: 'pointer',
                            fontSize: 12,
                          },
                        },
                        h('input', {
                          type: 'checkbox',
                          checked,
                          title: '勾选 2 条可对比 Diff',
                          onClick: (ev) => ev.stopPropagation(),
                          onChange: () => toggleSelect(e.id),
                        }),
                        h('span', { style: { fontFamily: 'monospace', opacity: 0.7 } }, e.id),
                        h(
                          'span',
                          { style: { fontWeight: 700, color: METHOD_COLORS[e.method] || '#64748b' } },
                          e.method
                        ),
                        h(
                          'span',
                          { style: { fontWeight: 700, color: statusColor(e.status) } },
                          e.status === 0 ? 'ERR' : String(e.status)
                        ),
                        h(
                          'div',
                          { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: e.url },
                          h('span', { style: { fontWeight: 500 } }, e.displayPath || e.pathname || e.url),
                          h('span', { style: { opacity: 0.55, marginLeft: 6, fontSize: 11 } }, e.host),
                          ...(e.issues || []).slice(0, 2).map((iss) =>
                            h(
                              'span',
                              {
                                key: iss,
                                style: {
                                  marginLeft: 6,
                                  padding: '1px 5px',
                                  borderRadius: 4,
                                  fontSize: 10,
                                  background: 'rgba(239,68,68,0.14)',
                                  color: ISSUE_META[iss]?.color || '#ef4444',
                                },
                              },
                              ISSUE_META[iss]?.label || iss
                            )
                          )
                        ),
                        h(
                          'div',
                          {
                            style: {
                              position: 'relative',
                              height: 10,
                              borderRadius: 5,
                              background: 'rgba(128,148,155,0.16)',
                              overflow: 'hidden',
                            },
                            title: `开始 +${e.offsetMs}ms · 总耗时 ${e.totalMs}ms (TTFB ${e.ttfbMs}ms)`,
                          },
                          h('div', {
                            style: {
                              position: 'absolute',
                              left: `${leftPct}%`,
                              width: `${widthPct}%`,
                              top: 0,
                              bottom: 0,
                              borderRadius: 5,
                              background: statusColor(e.status),
                            },
                          })
                        ),
                        h('span', { style: { textAlign: 'right', fontFamily: 'monospace', opacity: 0.8 } }, `${Math.round(e.totalMs)}ms`)
                      );
                    })
              )
            ),

            // 单条 AI 脱敏视图详情面板
            activeEntry &&
              h(
                'div',
                { style: { ...cardStyle, display: 'flex', flexDirection: 'column', gap: 10 } },
                h(
                  'div',
                  { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 } },
                  h(
                    'div',
                    { style: { fontWeight: 700 } },
                    `AI 脱敏视图预览 · ${activeEntry.id} ${activeEntry.method} ${activeEntry.status} ${activeEntry.url}`
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                    ...['curl', 'fetch', 'playwright', 'msw'].map((fmt) =>
                      h(
                        'button',
                        { key: fmt, type: 'button', style: btnStyle(false), onClick: () => runExport(activeEntry.id, fmt) },
                        `导出 ${fmt}`
                      )
                    )
                  )
                ),
                h(
                  'pre',
                  {
                    style: {
                      margin: 0,
                      padding: 10,
                      borderRadius: 8,
                      background: 'rgba(15,23,42,0.08)',
                      maxHeight: 280,
                      overflow: 'auto',
                      fontFamily: 'ui-monospace, Consolas, monospace',
                      fontSize: 11.5,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-all',
                    },
                  },
                  JSON.stringify(activeEntry, null, 2)
                )
              ),

            // 双请求 Diff 面板
            diffResult &&
              h(
                'div',
                { style: { ...cardStyle, display: 'flex', flexDirection: 'column', gap: 8 } },
                h(
                  'div',
                  { style: { fontWeight: 700 } },
                  `结构化 Diff · ${diffResult.meta.entryA.id} (${diffResult.meta.entryA.status}) vs ${diffResult.meta.entryB.id} (${diffResult.meta.entryB.status})`
                ),
                diffResult.highlights.length > 0 &&
                  h(
                    'ul',
                    { style: { margin: 0, paddingLeft: 18, fontSize: 12 } },
                    ...diffResult.highlights.map((item, idx) => h('li', { key: idx }, item))
                  ),
                h(
                  'pre',
                  {
                    style: {
                      margin: 0,
                      padding: 10,
                      borderRadius: 8,
                      background: 'rgba(15,23,42,0.08)',
                      maxHeight: 280,
                      overflow: 'auto',
                      fontFamily: 'ui-monospace, Consolas, monospace',
                      fontSize: 11.5,
                    },
                  },
                  JSON.stringify(diffResult, null, 2)
                )
              ),

            // 复现脚本预览
            exported &&
              h(
                'div',
                { style: { ...cardStyle, display: 'flex', flexDirection: 'column', gap: 6 } },
                h('div', { style: { fontWeight: 700 } }, `脱敏复现代码 (${exported.format.toUpperCase()})`),
                h(
                  'pre',
                  {
                    style: {
                      margin: 0,
                      padding: 10,
                      borderRadius: 8,
                      background: 'rgba(15,23,42,0.08)',
                      maxHeight: 220,
                      overflow: 'auto',
                      fontFamily: 'ui-monospace, Consolas, monospace',
                      fontSize: 11.5,
                    },
                  },
                  exported.code
                )
              )
          ),

        // 页脚
        h(
          'div',
          { style: { fontSize: 11, opacity: 0.6, display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 } },
          h('span', null, '所有 HAR 仅在本地解析与脱敏，不自动重放写请求，不外发任何凭据。'),
          h(
            'a',
            { href: REPO_URL, target: '_blank', rel: 'noopener noreferrer', style: { color: 'inherit', textDecoration: 'underline' } },
            'dsh-har-doctor · GitHub'
          )
        )
      );
    }

    return {
      name: 'dsh-har-doctor-client',
      inject: ['slots'],
      apply(ctx) {
        // 同时注册到独立主面板（左侧栏快捷入口）和设置页，兼容各版本 DSH 布局
        try {
          ctx.slots.inject('sidebar.panellist', () =>
            ctx.slots.register(
              { name: 'sidebar.panellist', id: PANEL_KEY, label: () => 'HAR 排障', order: 42 },
              HarIcon
            )
          );
          ctx.slots.inject('main', () =>
            ctx.slots.register({ name: 'main', key: PANEL_KEY }, HarDoctorWorkbench)
          );
        } catch {
          // 若当前宿主布局未提供左侧栏主面板，静默降级至设置页
        }

        try {
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: PANEL_KEY,
                order: 58,
                label: () => 'HAR 抓包排障',
                inject: () => ({}),
              },
              HarDoctorWorkbench
            )
          );
        } catch {
          // 忽略不可用的 slot
        }
      },
    };
  },
});
