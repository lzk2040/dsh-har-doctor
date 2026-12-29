#!/usr/bin/env node
/**
 * 本地 1:1 预览 dsh-har-doctor 工作台（仅绑定 127.0.0.1，用于开发体验与截取宣传图）
 *
 * 运行：npm run preview
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HarStore, ROUTE_PREFIX, handleHarDoctorRequest } from '../src/host/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const clientFile = path.join(rootDir, 'src', 'client', 'index.js');
const demoFile = path.join(rootDir, 'examples', 'demo-checkout-bug.har');

const port = Number(process.env.PORT) || 4177;
const store = new HarStore();
if (fs.existsSync(demoFile)) {
  store.loadFromFile(demoFile);
}

const PREVIEW_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>dsh-har-doctor 本地工作台预览</title>
  <style>
    :root { color-scheme: dark; }
    body { margin: 0; background: #0b1120; color: #e2e8f0; min-height: 100vh; }
    button:hover { filter: brightness(1.12); }
    select option { background: #0f172a; color: #e2e8f0; }
  </style>
</head>
<body>
  <div id="root"></div>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
  <script>
    window.__ModuleLoader__ = {
      load({ factory }) {
        const plugin = factory((id) => {
          if (id === 'react') return window.React;
          throw new Error('Unknown module: ' + id);
        });
        let PanelComp = null;
        const slots = {
          inject(_name, cb) { cb(); },
          register(meta, comp) {
            if (meta.name === 'main' || meta.name === 'settings.section') {
              PanelComp = comp;
            }
          },
        };
        plugin.apply({ slots });
        if (PanelComp) {
          window.ReactDOM.createRoot(document.getElementById('root')).render(
            window.React.createElement(PanelComp)
          );
        }
      },
    };
  </script>
  <script src="/client.js"></script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
  if (pathname.startsWith(ROUTE_PREFIX)) {
    handleHarDoctorRequest({}, req, res, { store, workspaceDir: rootDir });
    return;
  }
  if (pathname === '/client.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(fs.readFileSync(clientFile, 'utf8'));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(PREVIEW_HTML);
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[dsh-har-doctor] 本地工作台预览已启动：http://127.0.0.1:${port}`);
  console.log('[dsh-har-doctor] 已预载入 examples/demo-checkout-bug.har，按 Ctrl+C 退出。');
});
