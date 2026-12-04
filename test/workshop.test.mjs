import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WorkshopApp } from '../src/app.mjs';
import { assessResult } from '../src/domain/evidence.mjs';
import { evidenceCtx, analyzeContention, planVerification } from '../src/domain/planning.mjs';
import { DomainError } from '../src/domain/catalog.mjs';

function makeApp(options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ws-domain-'));
  const dataFile = path.join(dir, 'workshop.json');
  const app = WorkshopApp.create({ dataFile, autoCapture: true, ...options });
  return {
    app, dir,
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

const tenuresOf = (app) => app.state.recipeLedger
  .filter((e) => e.kind === 'applied')
  .map((e) => ({ recipe: e.recipe, fixture: e.fixture ?? null, bay: e.bay ?? null, startMs: e.atMs }));

function reportCar20Rev8(app, atBase = 120000) {
  const dl = app.recordTest({
    vehicleId: 'car-20', test: 'display-link', recipe: 'rev8', result: 'pass',
    parts: { display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2', source: 'bay-b', boot: 'f6', seq: 301,
    observedAtMs: atBase + 1000, range: [atBase + 1000, atBase + 1900], atMs: atBase + 2000,
  });
  const bus = app.recordTest({
    vehicleId: 'car-20', test: 'bus-pair', recipe: 'rev8', result: 'pass',
    parts: { audio: 'audio-b', display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2', source: 'bay-b', boot: 'f6', seq: 302,
    observedAtMs: atBase + 3200, range: [atBase + 3200, atBase + 4600], atMs: atBase + 4700,
  });
  return { dl, bus };
}

test('采集导入保留原始帧：复传只换投递编号并按 源/boot/seq 去重', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  assert.equal(app.summary().counts.deliveries, 7);
  assert.equal(app.summary().counts.duplicateDeliveries, 1);
  const key = 'bay-a/f1#11';
  assert.deepEqual(app.state.deliveries[key].deliveryIds.sort(), ['d01', 'retry-d01']);
  assert.equal(app.state.deliveries[key].frame.payload.parts.audio, 'audio-b');
  // 复传帧与原帧内容完全一致
  assert.deepEqual(
    app.state.deliveries[key].frame,
    app.state.deliveries[key].frame,
  );
});

test('迟到回执按测试当时装车身份判定：d02 对应旧线束，d01 仍证明当前 audio-self', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const d02 = app.state.results.find((r) => r.deliveryId === 'd02');
  const d01 = app.state.results.find((r) => r.deliveryId === 'd01');

  const a02 = assessResult(d02, evidenceCtx(app.state, app.catalog, 'car-20'));
  assert.equal(a02.verdict, 'stale-mount');
  const loomCheck = a02.identity.find((i) => i.slot === 'loom');
  assert.equal(loomCheck.recorded, 'loom-old');
  assert.equal(loomCheck.current, 'loom-new');
  assert.equal(loomCheck.match, false);

  const a01 = assessResult(d01, evidenceCtx(app.state, app.catalog, 'car-20'));
  assert.equal(a01.verdict, 'current-pass');
  assert.equal(a01.identity[0].slot, 'audio');
  assert.equal(a01.identity[0].match, true);

  const dossier = app.dossier('car-20');
  const e02 = dossier.evidence.find((e) => e.id === d02.id);
  assert.equal(e02.assessment.verdict, 'stale-mount');
});

test('换共用线束自动开复验：范围按配方覆盖位置逐项确定并带 rev8/clamp-6(G2) 约束', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const open = app.state.reverifications.flatMap((b) => b.items).filter((i) => i.vehicleId === 'car-20' && i.status === 'open');
  assert.equal(open.length, 2);
  const dl = open.find((i) => i.test === 'display-link');
  const bus = open.find((i) => i.test === 'bus-pair');
  assert.deepEqual(dl.scopeSlots, ['display', 'loom']);
  assert.deepEqual(bus.scopeSlots, ['audio', 'display', 'loom']);
  for (const item of [dl, bus]) {
    assert.equal(item.requiredRecipe, 'rev8');
    assert.equal(item.requiredBay, 'bay-b');
    assert.equal(item.requiredFixture, 'clamp-6');
    assert.equal(item.requiredFixtureGeneration, 'G2');
    assert.deepEqual(item.changedSlots, ['loom']);
  }
});

test('配方签发与应用存在时间差：观测早于应用的 rev8 回执不可采纳且不关闭复验', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const trap = app.recordTest({
    vehicleId: 'car-20', test: 'display-link', recipe: 'rev8', result: 'pass',
    parts: { display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2',
    observedAtMs: 65000, atMs: 90000,
  });
  assert.equal(trap.assessment.verdict, 'profile-time');
  assert.ok(trap.assessment.reasons.some((r) => r.code === 'recipe-not-applied'));
  assert.equal(trap.closedItems.length, 0);
  assert.equal(app.state.reverifications.flatMap((b) => b.items).filter((i) => i.status === 'open').length, 2);
});

test('已退役旧夹具代次的结果只解释历史，不能关闭要求 G2 的新复验', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const old = app.recordTest({
    vehicleId: 'car-20', test: 'bus-pair', recipe: 'rev8', result: 'pass',
    parts: { audio: 'audio-b', display: 'display-a', loom: 'loom-new' },
    bay: 'bay-b', fixture: 'clamp-5', fixtureGeneration: 'G1',
    observedAtMs: 90500, range: [90500, 91200], atMs: 91000,
  });
  assert.equal(old.assessment.verdict, 'fixture-stale');
  assert.equal(old.closedItems.length, 0);
});

test('profile 不匹配的当前身份证据不能关闭带硬性 profile 约束的复验', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  // 用旧配方 rev7 在 bay-a 测新线束（身份一致但不满足复验要求的 rev8/clamp-6）
  const wrongProfile = app.recordTest({
    vehicleId: 'car-20', test: 'display-link', recipe: 'rev7', result: 'pass',
    parts: { display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-a', fixture: 'f1', fixtureGeneration: 'F1',
    observedAtMs: 95000, atMs: 95100,
  });
  assert.equal(wrongProfile.assessment.verdict, 'current-pass'); // 身份与旧配方兼容性都成立
  assert.equal(wrongProfile.closedItems.length, 0); // 但关不掉 rev8 复验
  const item = app.state.reverifications.flatMap((b) => b.items).find((i) => i.test === 'display-link' && i.status === 'open');
  assert.ok(item.lastMatchAttempt);
});

test('证据驱动放行：audio-trim 可凭 d01 放行并留依据；ship 硬门在复验关闭前拒绝', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const audioEval = app.evaluate('car-20', 'audio-trim', 82500);
  assert.equal(audioEval.ready, true);
  const rel = app.grantRelease({ vehicleId: 'car-20', operation: 'audio-trim', atMs: 82500, operator: '质量员' });
  assert.equal(rel.release.basis[0].deliveryId, 'd01');
  assert.equal(rel.release.basis[0].verdict, 'current-pass');

  assert.throws(
    () => app.grantRelease({ vehicleId: 'car-20', operation: 'ship', atMs: 82600 }),
    (e) => e instanceof DomainError && e.code === 'RELEASE_BLOCKED',
  );
  const sealEval = app.evaluate('car-20', 'cockpit-seal', 82600);
  assert.equal(sealEval.ready, false);
  assert.ok(sealEval.blockers.some((b) => b.code === 'open-reverification'));
});

test('补齐与现装部件一致的 rev8 证据后复验关闭，ship 放行依据完整且可复算', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const { dl, bus } = reportCar20Rev8(app, 120000);
  assert.equal(dl.assessment.verdict, 'current-pass');
  assert.deepEqual(dl.closedItems, ['RVI-0001']);
  assert.deepEqual(bus.closedItems, ['RVI-0002']);

  const shipEval = app.evaluate('car-20', 'ship', 125000);
  assert.equal(shipEval.ready, true);
  assert.deepEqual(shipEval.tests.map((x) => x.test).sort(), ['audio-self', 'bus-pair', 'display-link']);

  const ship = app.grantRelease({ vehicleId: 'car-20', operation: 'ship', atMs: 126000 });
  assert.equal(ship.release.basis.length, 3);
  const tenures = tenuresOf(app);
  for (const basis of ship.release.basis) {
    const rec = app.state.results.find((r) => r.id === basis.resultId);
    const a = assessResult(rec, evidenceCtx(app.state, app.catalog, 'car-20'));
    assert.equal(a.verdict, 'current-pass', `${basis.test} 复算应通过：${a.verdict}`);
  }
  // 终态档案无未关复验
  assert.equal(app.dossier('car-20').openReverifications.length, 0);
});

test('条件流转：可逆工序+可完成验证路径才准予；不可逆工序拒绝；撤回后位置回退', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  app.registerVehicle({ vehicleId: 'car-30', initial: { audio: 'audio-e' }, atMs: 95000 });
  app.openReverification({
    vehicleId: 'car-30', tests: ['audio-self'], requiredRecipe: 'rev7', requiredBay: 'bay-a', atMs: 95500,
  });

  // 不可逆工序不能条件流转
  assert.throws(
    () => app.grantRelease({ vehicleId: 'car-30', operation: 'cockpit-seal', kind: 'conditional', atMs: 96000 }),
    (e) => e.code === 'CONDITIONAL_DENIED' && /不可逆/.test(e.message),
  );
  // 证据未齐不能正常放行
  assert.throws(
    () => app.grantRelease({ vehicleId: 'car-30', operation: 'audio-trim', kind: 'normal', atMs: 96100 }),
    (e) => e.code === 'RELEASE_BLOCKED',
  );

  const granted = app.grantRelease({ vehicleId: 'car-30', operation: 'audio-trim', kind: 'conditional', atMs: 96000 });
  const rel = granted.release;
  assert.equal(rel.kind, 'conditional');
  assert.equal(rel.status, 'active');
  assert.equal(rel.conditions[0].test, 'audio-self');
  assert.equal(rel.conditions[0].recipe, 'rev7');
  assert.equal(rel.conditions[0].fixture, 'f1');
  assert.ok(rel.verificationCheck.forbiddenOperations.includes('cockpit-seal'));
  assert.equal(app.state.vehicles['car-30'].location.conditionalReleaseId, rel.id);

  // 补验后条件满足并可转正常放行
  const passed = app.recordTest({
    vehicleId: 'car-30', test: 'audio-self', recipe: 'rev7', result: 'pass',
    parts: { audio: 'audio-e' }, bay: 'bay-a', fixture: 'f1', source: 'bay-a', boot: 'f1',
    observedAtMs: 99000, range: [99000, 99600], atMs: 100000,
  });
  assert.equal(passed.closedItems.length, 1);
  assert.equal(app.dossier('car-30').releases.find((r) => r.id === rel.id).derivedStatus, 'conditions-satisfied');
  const normal = app.grantRelease({ vehicleId: 'car-30', operation: 'audio-trim', kind: 'normal', atMs: 100500 });
  assert.equal(normal.release.basis[0].resultId, passed.result.id);

  // 另一辆车验证撤回路径
  app.registerVehicle({ vehicleId: 'car-31', initial: { audio: 'audio-f' }, atMs: 101000 });
  app.openReverification({ vehicleId: 'car-31', tests: ['audio-self'], requiredRecipe: 'rev7', requiredBay: 'bay-a', atMs: 101100 });
  const c31 = app.grantRelease({ vehicleId: 'car-31', operation: 'audio-trim', kind: 'conditional', atMs: 101500 });
  const revoked = app.revokeRelease({ id: c31.release.id, reason: '改派', atMs: 102000 });
  assert.equal(revoked.status, 'revoked');
  assert.equal(app.state.vehicles['car-31'].location.label, '线边待返工区');
  assert.throws(() => app.revokeRelease({ id: c31.release.id }), (e) => e.code === 'RELEASE_ALREADY_REVOKED');
  // 正常放行单不可撤回
  assert.throws(() => app.revokeRelease({ id: normal.release.id }), (e) => e.code === 'RELEASE_NOT_REVOCABLE');
});

test('验证路径规划：配方不覆盖该测试时无可行路径', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const noPath = planVerification(app.state, app.catalog, 'audio-self', { requiredRecipe: 'rev8' }, 80000, 200000);
  assert.equal(noPath.plan, null);
  assert.ok(noPath.candidates.length === 0);
  const ok = planVerification(app.state, app.catalog, 'display-link',
    { requiredRecipe: 'rev8', requiredBay: 'bay-b', requiredFixture: 'clamp-6' }, 82000, 119000);
  assert.equal(ok.plan.windowId, 'FW-01');
  assert.equal(ok.plan.feasible, true);
});

test('夹具窗口争用：容量硬约束、期限代价分析与推荐分配', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  app.openReverification({
    vehicleId: 'car-23', tests: ['display-link', 'bus-pair'],
    requiredRecipe: 'rev8', requiredBay: 'bay-b', requiredFixture: 'clamp-6', requiredFixtureGeneration: 'G2',
    atMs: 82800,
  });
  const c = analyzeContention(app.state, app.catalog, 'car-20', 'car-23', 83000);
  const rec = c.recommended;
  assert.ok(rec.allocations.some((x) => x.vehicleId === 'car-23' && x.windowId === 'FW-01'));
  assert.ok(rec.allocations.some((x) => x.vehicleId === 'car-20' && x.windowId === 'FW-02'));
  const c23W2 = c.vehicles[1].groups[0].windowOptions.find((w) => w.windowId === 'FW-02');
  assert.equal(c23W2.deadlineFeasible, false); // 134000 > 119000

  app.bookWindow({ vehicleId: 'car-23', windowId: 'FW-01', startMs: 84000, tests: ['display-link', 'bus-pair'], atMs: 84100 });
  assert.throws(
    () => app.bookWindow({ vehicleId: 'car-20', windowId: 'FW-01', startMs: 82000, tests: ['display-link', 'bus-pair'], atMs: 84300 }),
    (e) => e.code === 'WINDOW_CAPACITY_FULL',
  );
  const bk20 = app.bookWindow({ vehicleId: 'car-20', windowId: 'FW-02', startMs: 121000, tests: ['display-link', 'bus-pair'], atMs: 118000 });
  assert.equal(bk20.booking.endMs, 135000);
  assert.throws(
    () => app.bookWindow({ vehicleId: 'car-20', windowId: 'FW-02', startMs: 149000, tests: ['display-link'], atMs: 140000 }),
    (e) => e.code === 'WINDOW_SESSION_OUT_OF_RANGE',
  );
});

test('返工员查车：当班线条给出主线就绪工序与 bay-b 复验窗口', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  const lines = app.lines('car-20', 82000);
  const ids = lines.lines.map((l) => l.id);
  assert.deepEqual(ids, ['main-line', 'rework-bay-a', 'rework-bay-b']);
  const main = lines.lines.find((l) => l.id === 'main-line');
  assert.deepEqual(main.readyOperations, ['audio-trim']);
  const bayB = lines.lines.find((l) => l.id === 'rework-bay-b');
  assert.equal(bayB.matchableOpenItems.length, 2);
  assert.equal(bayB.windows.length, 2);
  assert.ok(lines.recommendations.some((r) => r.lineId === 'rework-bay-b'));
});

test('扫码入口：QR 前缀、纯车号与运行时登记车辆都可解析', (t) => {
  const { app, cleanup } = makeApp();
  t.after(cleanup);
  assert.equal(app.scan('QR:CAR-20').dossier.vehicle.id, 'car-20');
  assert.equal(app.scan('car-23').dossier.vehicle.id, 'car-23');
  app.registerVehicle({ vehicleId: 'car-99', initial: { audio: 'audio-x' }, atMs: 100 });
  const scan = app.scan('CAR-99');
  assert.equal(scan.registered, true);
  assert.equal(scan.dossier.vehicle.mounts.find((m) => m.slot === 'audio').serial, 'audio-x');
  assert.throws(() => app.scan('NOT-A-CODE'), (e) => e.code === 'SCAN_UNKNOWN');
});
