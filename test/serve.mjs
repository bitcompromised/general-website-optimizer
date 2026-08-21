// Static server for the test page. Serves the web-optimizer folder so the
// userscript loads over http:// — file:// blocks localStorage, which is where
// settings live.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const PORT = Number(process.env.PORT || 8123);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let path = decodeURIComponent(url.pathname);
  if (path === '/') path = '/test/demo.html';

  // The demo posts to /api/telemetry to exercise first-party rewrite rules.
  if (path.startsWith('/api/')) {
    console.log('[first-party telemetry]', req.method, req.url);
    res.writeHead(204).end();
    return;
  }

  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end('not found');
  }
}).listen(PORT, () => console.log('test page: http://localhost:' + PORT + '/'));
