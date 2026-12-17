// 本地预览 + 联调服务器。静态服务 web/，/functions/v1/app/* 跑真实后端路由，
// /dev-storage/* 模拟签名上传/下载。仅开发用：node dev/server.mjs
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { application } from '../functions/routes.mjs';
import { createFakeDatabase, createFakeStorage, createSiteContext, errorResponse, BackendError, requireUser } from './fake-backend.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'web');
const PORT = Number(process.env.PORT) || 4173;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const db = createFakeDatabase();
const storage = createFakeStorage(ORIGIN);
const handle = application({ db, storage, requireUser, BackendError });

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, ORIGIN);
    // 模拟 Storage 签名端点。
    if (url.pathname === '/dev-storage/upload' && req.method === 'PUT') {
      const bytes = new Uint8Array(await readBody(req));
      const ok = storage._put(url.searchParams.get('path'), url.searchParams.get('token'), bytes, req.headers['content-type'] || 'application/octet-stream');
      res.writeHead(ok ? 200 : 403, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok }));
    }
    if (url.pathname === '/dev-storage/file' && req.method === 'GET') {
      const obj = storage._get(url.searchParams.get('path'));
      if (!obj) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, { 'content-type': obj.type });
      return res.end(Buffer.from(obj.bytes));
    }
    // 后端路由。
    if (/^\/(?:functions\/v1\/)?app(\/|$)/.test(url.pathname)) {
      const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : undefined;
      const request = new Request(ORIGIN + req.url, { method: req.method, headers: req.headers, body: body && body.length ? body : undefined });
      const ctx = createSiteContext(request);
      let response;
      try { response = await handle(ctx); } catch (e) { response = errorResponse(e, ctx.requestId); }
      const buf = Buffer.from(await response.arrayBuffer());
      const headers = {}; response.headers.forEach((v, k) => { headers[k] = v; });
      res.writeHead(response.status, headers);
      return res.end(buf);
    }
    // 静态文件（防目录穿越）。
    let p = decodeURIComponent(url.pathname);
    if (p === '/') p = '/index.html';
    const file = normalize(join(ROOT, p));
    if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      return res.end(data);
    } catch {
      // 多页：/family → family.html
      try {
        const data = await readFile(file + '.html');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(data);
      } catch { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('404'); }
    }
  } catch (e) {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'dev_server_error' }));
  }
});

server.listen(PORT, '127.0.0.1', () => console.log(`声寻本地预览 ${ORIGIN} （长辈端 / ，家属端 /family.html）`));