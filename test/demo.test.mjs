import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('tools/demo.mjs 端到端剧本退出码 0 且产出 DEMO_OK 与双车交车', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ws-demo-test-'));
  const dataFile = path.join(dir, 'demo-workshop.json');
  const demoPath = fileURLToPath(new URL('../tools/demo.mjs', import.meta.url));
  try {
    const out = execFileSync(process.execPath, [demoPath], {
      cwd: path.resolve(fileURLToPath(new URL('..', import.meta.url))),
      env: { ...process.env, WORKSHOP_DATA: dataFile },
      encoding: 'utf8',
      timeout: 90000,
    });
    assert.match(out, /DEMO_OK/);
    assert.match(out, /car-20 已交车/);
    assert.match(out, /car-23 已交车/);
    assert.match(out, /断言全部通过（(\d+) 项）/);
    const count = Number(out.match(/断言全部通过（(\d+) 项）/)[1]);
    assert.ok(count >= 40, `演示断言数应不少于 40，实际 ${count}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
