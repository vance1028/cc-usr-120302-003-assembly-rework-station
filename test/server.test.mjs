import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkshopApp } from '../src/app.mjs';
import { startServer } from '../src/server.mjs';

test('HTTP 入口与 CLI 共用同一应用：扫码/查询/报送/静态看板', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ws-http-'));
  const dataFile = path.join(dir, 'workshop.json');
  const app = WorkshopApp.create({ dataFile });
  const { server, url } = await startServer({ app, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const health = await fetch(`${url}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.clockMs, 82000);

  const scanRes = await fetch(`${url}/api/scan`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'car-20' }),
  });
  const scan = await scanRes.json();
  assert.equal(scan.dossier.vehicle.id, 'car-20');
  assert.equal(scan.dossier.openReverifications.length, 2);
  assert.equal(scan.dossier.evidence.find((e) => e.deliveryId === 'd02').assessment.verdict, 'stale-mount');

  const windows = await fetch(`${url}/api/windows`).then((r) => r.json());
  assert.equal(windows.length, 2);
  assert.equal(windows[0].id, 'FW-01');

  // 通过 HTTP 报送一条正确的 rev8 证据，复验应自动关闭
  const testRes = await fetch(`${url}/api/test`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      vehicleId: 'car-20', test: 'display-link', recipe: 'rev8', result: 'pass',
      parts: { display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
      bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2',
      source: 'bay-b', boot: 'f6', seq: 901, observedAtMs: 122000, range: [122000, 122900], atMs: 123000,
    }),
  });
  assert.equal(testRes.status, 200);
  const testBody = await testRes.json();
  assert.equal(testBody.assessment.verdict, 'current-pass');
  assert.deepEqual(testBody.closedItems, ['RVI-0001']);

  const evalRes = await fetch(`${url}/api/evaluate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vehicleId: 'car-20', operation: 'cockpit-seal' }),
  });
  const ev = await evalRes.json();
  assert.equal(ev.ready, false); // bus-pair 仍缺

  // 错误请求返回结构化错误
  const bad = await fetch(`${url}/api/releases`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vehicleId: 'car-20', operation: 'ship', kind: 'normal' }),
  });
  assert.equal(bad.status, 409);
  const badBody = await bad.json();
  assert.equal(badBody.error, 'RELEASE_BLOCKED');

  // 静态看板与脚本可访问
  const index = await fetch(`${url}/`);
  assert.equal(index.status, 200);
  const html = await index.text();
  assert.ok(html.includes('车载电子返工'));
  const js = await fetch(`${url}/app.js`);
  assert.equal(js.status, 200);
  assert.equal(js.headers.get('content-type').includes('javascript'), true);
  const css = await fetch(`${url}/styles.css`);
  assert.equal(css.status, 200);

  // 未知 API 404
  const missing = await fetch(`${url}/api/nope`);
  assert.equal(missing.status, 404);
});
