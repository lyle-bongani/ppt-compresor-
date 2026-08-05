'use strict';

/**
 * Minimal static server for the browser build.
 *
 * ES modules and Web Workers cannot be loaded over file://, so `web/` needs to
 * be served over HTTP even for local testing. This is a dev convenience only --
 * in production `web/` is deployed as plain static files.
 *
 *   node scripts/serve-static.js [port]
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'web');
const REPO = path.join(__dirname, '..');
const PORT = Number(process.argv[2]) || Number(process.env.PORT) || 8080;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

/** Fixed, non-configurable name so this cannot be used to write anywhere else. */
const SAVE_AS = path.join(REPO, 'browser-out.pptx');

http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split('?')[0]);

  // Dev-only: lets the in-browser build hand its output back to the test
  // harness so it can be run through scripts/validate.js. Localhost only, and
  // the destination filename is hard-coded.
  if (req.method === 'POST' && url === '/__save') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      fs.writeFileSync(SAVE_AS, Buffer.concat(chunks));
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`saved ${Buffer.concat(chunks).length}`);
    });
    return;
  }

  const rel = url === '/' ? 'index.html' : url.replace(/^\/+/, '');

  // Test decks live in the repo root, not in web/, so they are reachable too.
  let file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT) || !fs.existsSync(file)) {
    const alt = path.join(REPO, rel);
    file = alt.startsWith(REPO) && fs.existsSync(alt) ? alt : null;
  }

  if (!file || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }

  res.writeHead(200, {
    'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'no-store'
  });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Static build serving at  http://localhost:${PORT}\n`);
});
