import { createServer as createHttpServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkshopApp } from './app.mjs';
import { DomainError } from './domain/catalog.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(data);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new DomainError('BODY_TOO_LARGE', '请求体超过 2MB');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new DomainError('BAD_JSON', `请求体不是合法 JSON：${error.message}`);
  }
}

async function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  rel = rel.split('?')[0];
  const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  if (!existsSync(filePath)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const data = await readFile(filePath);
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
  res.end(data);
}

/**
 * 构造 HTTP 服务。所有 /api 路由与 CLI 一样只调用 WorkshopApp，
 * 因此设备报送、质量放行、排产决策在三种入口下语义完全一致。
 */
export function createServer(app) {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    const q = url.searchParams;
    try {
      if (!p.startsWith('/api/')) {
        if (req.method === 'GET') return await serveStatic(req, res, p);
        res.writeHead(405); res.end('Method Not Allowed'); return;
      }

      const at = q.get('at') ?? undefined;
      // ---- 只读 GET ----
      if (req.method === 'GET' && p === '/api/health') {
        return sendJson(res, 200, { ok: true, clockMs: app.clockMs, service: 'assembly-rework-workshop' });
      }
      if (req.method === 'GET' && p === '/api/config') {
        return sendJson(res, 200, { profiles: app.catalog.profiles, config: app.catalog.config });
      }
      if (req.method === 'GET' && p === '/api/state') {
        return sendJson(res, 200, app.summary());
      }
      if (req.method === 'GET' && p === '/api/vehicles') {
        return sendJson(res, 200, app.summary().vehicles);
      }
      let m = p.match(/^\/api\/vehicles\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        return sendJson(res, 200, app.dossier(decodeURIComponent(m[1]), at));
      }
      if (req.method === 'GET' && p === '/api/windows') {
        return sendJson(res, 200, app.windows(at));
      }
      if (req.method === 'GET' && p === '/api/contend') {
        const a = q.get('a') ?? 'car-20';
        const b = q.get('b') ?? 'car-23';
        return sendJson(res, 200, app.contend(a, b, at));
      }
      m = p.match(/^\/api\/lines\/([^/]+)$/);
      if (req.method === 'GET' && m) {
        return sendJson(res, 200, app.lines(decodeURIComponent(m[1]), at));
      }
      if (req.method === 'GET' && p === '/api/ledger') {
        return sendJson(res, 200, app.ledger(Number(q.get('limit') ?? 80)));
      }
      if (req.method === 'GET' && p === '/api/reverifications') {
        const items = app.state.reverifications.flatMap((b) => b.items.map((i) => ({ ...i, batchReason: b.reason, batchSource: b.source })));
        return sendJson(res, 200, items.filter((i) => !q.get('vehicle') || i.vehicleId === q.get('vehicle')));
      }
      if (req.method === 'GET' && p === '/api/releases') {
        return sendJson(res, 200, app.state.releases);
      }

      // ---- 写操作 POST ----
      // 所有 GET 接口已在上面处理；走到这里的非 POST 请求（含未知 GET 路径）按 404 返回，
      // 且只通过 sendJson 写一次响应头。
      if (req.method !== 'POST') {
        return sendJson(res, 404, { error: 'NOT_FOUND', message: `无此接口或不支持的方法：${req.method} ${p}` });
      }
      const body = await readBody(req);

      if (p === '/api/scan') return sendJson(res, 200, app.scan(body.code, body.atMs));
      if (p === '/api/mount') return sendJson(res, 200, app.applyMountChange(body));
      if (p === '/api/test') return sendJson(res, 200, app.recordTest(body));
      if (p === '/api/recipe-issue') return sendJson(res, 200, app.issueRecipe(body));
      if (p === '/api/recipe-apply') return sendJson(res, 200, app.applyRecipe(body));
      if (p === '/api/register') return sendJson(res, 200, app.registerVehicle(body));
      if (p === '/api/reverifications') return sendJson(res, 200, app.openReverification(body));
      if (p === '/api/evaluate') return sendJson(res, 200, app.evaluate(body.vehicleId, body.operation, body.atMs));
      if (p === '/api/releases') return sendJson(res, 200, app.grantRelease(body));
      m = p.match(/^\/api\/releases\/([^/]+)\/revoke$/);
      if (m) return sendJson(res, 200, app.revokeRelease({ ...body, id: decodeURIComponent(m[1]) }));
      if (p === '/api/bookings') return sendJson(res, 200, app.bookWindow(body));
      m = p.match(/^\/api\/bookings\/([^/]+)\/cancel$/);
      if (m) return sendJson(res, 200, app.cancelBooking({ ...body, id: decodeURIComponent(m[1]) }));
      if (p === '/api/decisions') return sendJson(res, 200, app.recordDecision(body));
      if (p === '/api/import-capture') {
        const summary = app.importCaptureFile(body.file);
        return sendJson(res, 200, summary);
      }
      if (p === '/api/reset') return sendJson(res, 200, app.reset());

      return sendJson(res, 404, { error: 'NOT_FOUND', message: `无此接口：${p}` });
    } catch (error) {
      const status = error instanceof DomainError
        ? ({ SCAN_EMPTY: 400, SCAN_UNKNOWN: 404, UNKNOWN_VEHICLE: 404, UNKNOWN_OPERATION: 404,
          UNKNOWN_RECIPE: 400, UNKNOWN_TEST: 400, TEST_NOT_IN_RECIPE: 400, WINDOW_NOT_FOUND: 404,
          RELEASE_NOT_FOUND: 404, BOOKING_NOT_FOUND: 404 }[error.code] ?? 409)
        : 500;
      if (status === 500) console.error('[server] 未处理错误：', error);
      if (res.headersSent) {
        try { res.end(); } catch { /* 连接已异常 */ }
        return;
      }
      return sendJson(res, status, { error: error.code ?? 'INTERNAL', message: error.message, details: error.details ?? null });
    }
  });
}

export async function startServer({ app, port = 8787, host = '127.0.0.1' } = {}) {
  const workshopApp = app ?? WorkshopApp.create();
  const server = createServer(workshopApp);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${address.port}`;
  console.log(`车载电子返工复验与放行工作台已启动：${url}`);
  console.log('角色入口：浏览器看板（扫码/报送/复验/放行/排产）；CLI：node bin/workshop.mjs --help');
  return { server, app: workshopApp, url, port: address.port };
}

// 直接运行：node src/server.mjs [--port 8787] [--host 127.0.0.1]
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('src/server.mjs')) {
  const args = process.argv.slice(2);
  const get = (key, def) => {
    const i = args.indexOf(`--${key}`);
    return i !== -1 ? args[i + 1] : def;
  };
  startServer({ port: Number(get('port', process.env.PORT ?? 8787)), host: get('host', '127.0.0.1') }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
