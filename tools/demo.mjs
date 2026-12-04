#!/usr/bin/env node
/**
 * 端到端剧本：用与 CLI/HTTP 完全相同的 WorkshopApp 走一遍当班场景。
 * 可重复运行：每次先删除台账文件重建。
 *   node tools/demo.mjs                 # 写入 data/workshop.json（随后 npm start 可看同一状态）
 *   WORKSHOP_DATA=/tmp/demo.json node tools/demo.mjs
 * 结尾打印 DEMO_OK；test/demo.test.mjs 会以子进程方式校验退出码与关键结果。
 */
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkshopApp } from '../src/app.mjs';
import { verdictLabel } from '../src/domain/evidence.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataFile = process.env.WORKSHOP_DATA || path.join(repoRoot, 'data', 'workshop.json');

rmSync(dataFile, { force: true });
const app = WorkshopApp.create({ dataFile });
const checks = [];
function check(name, cond, detail = '') {
  if (!cond) throw new Error(`断言失败：${name} ${detail}`);
  checks.push(name);
  console.log(`  ✅ ${name}`);
}
function step(title) {
  console.log(`\n${'='.repeat(78)}\n${title}\n${'='.repeat(78)}`);
}
import { assessResult as evidenceAssess } from '../src/domain/evidence.mjs';

try {
  // ---------- 0. 采集原件导入：复传去重 ----------
  step('0. 导入 fixtures/capture.ndjson：8 个投递、7 个唯一帧、retry-d01 去重');
  const summary = app.summary();
  console.log('导入计数：', JSON.stringify(summary.counts));
  check('8 投递对应 7 个唯一帧', summary.counts.deliveries === 7, `实际 ${summary.counts.deliveries}`);
  check('复传重复计数为 1', summary.counts.duplicateDeliveries === 1);
  const frameKey = 'bay-a/f1#11';
  check('d01 与 retry-d01 归并到同一帧身份',
    app.state.deliveries[frameKey].deliveryIds.includes('d01')
    && app.state.deliveries[frameKey].deliveryIds.includes('retry-d01'));
  check('换线束事件已把 car-20 推到 g2，loom=loom-new',
    app.state.vehicles['car-20'].currentGeneration === 'g2'
    && app.state.vehicles['car-20'].mounts.loom.serial === 'loom-new');

  // ---------- 1. 迟到回执陷阱 ----------
  step('1. 迟到的缓存成功回执 d02（观测 44000ms，接收 74500ms）不得认成新线束已过站');
  const d2 = app.state.results.find((r) => r.deliveryId === 'd02');
  const d1 = app.state.results.find((r) => r.deliveryId === 'd01');
  const aD2 = evidenceAssess(d2, {
    vehicle: app.state.vehicles['car-20'], catalog: app.catalog,
    appliedTenures: app.state.recipeLedger.filter((e) => e.kind === 'applied'),
  });
  const aD1 = evidenceAssess(d1, {
    vehicle: app.state.vehicles['car-20'], catalog: app.catalog,
    appliedTenures: app.state.recipeLedger.filter((e) => e.kind === 'applied'),
  });
  console.log(`d02 display-link 判定：${verdictLabel(aD2.verdict)} —— ${aD2.reasons.filter((r) => r.severity !== 'info').map((r) => r.message).join('；')}`);
  console.log(`d01 audio-self  判定：${verdictLabel(aD1.verdict)}（快照 gen=${d1.mountGeneration}，当前整车代次 g2，但 audio-b 未换）`);
  check('d02 判定为 stale-mount（loom-old ≠ loom-new）', aD2.verdict === 'stale-mount', aD2.verdict);
  check('d01 仍证明当前装车的 audio-self（覆盖范围只含 audio）', aD1.verdict === 'current-pass', aD1.verdict);
  const car20Open = () => app.state.reverifications.flatMap((b) => b.items).filter((i) => i.vehicleId === 'car-20' && i.status === 'open');
  check('换线束自动开 2 个未关复验：display-link / bus-pair，要求 rev8@bay-b/clamp-6(G2)',
    car20Open().length === 2
    && car20Open().some((i) => i.test === 'display-link' && i.scopeSlots.join() === 'display,loom')
    && car20Open().some((i) => i.test === 'bus-pair' && i.scopeSlots.join() === 'audio,display,loom')
    && car20Open().every((i) => i.requiredRecipe === 'rev8' && i.requiredFixture === 'clamp-6' && i.requiredFixtureGeneration === 'G2'));

  // ---------- 2. car-20 先做不依赖待复验部件的 audio-trim ----------
  step('2. car-20 先放行不依赖线束复验的 audio-trim（依据 d01），放行依据持久保留');
  let ev = app.evaluate('car-20', 'audio-trim', 82500);
  console.log('audio-trim 评估：', ev.ready ? '可放行' : '受阻');
  check('audio-trim 证据齐全', ev.ready === true);
  const relAudio20 = app.grantRelease({ vehicleId: 'car-20', operation: 'audio-trim', kind: 'normal', operator: '质量员', atMs: 82500 });
  check('正常放行单 REL 含 1 条依据 TST(d01)', relAudio20.release.basis.length === 1 && relAudio20.release.basis[0].deliveryId === 'd01');
  check('car-20 位置更新到 work-1', app.state.vehicles['car-20'].location.stationId === 'work-1');
  const blockedSeal = app.evaluate('car-20', 'cockpit-seal', 82600);
  check('不可逆 cockpit-seal 仍被硬门拦截', blockedSeal.ready === false);

  // ---------- 3. car-23：质量发起复验 + 独立音频证据 ----------
  step('3. car-23（争用另一辆车）：质量发起 rev8 复验；先补 audio-self 并放行 audio-trim');
  const rv23 = app.openReverification({
    vehicleId: 'car-23', tests: ['display-link', 'bus-pair'],
    requiredRecipe: 'rev8', requiredBay: 'bay-b', requiredFixture: 'clamp-6', requiredFixtureGeneration: 'G2',
    reason: 'car-23 申请 cockpit-seal（不可逆），按 rev8 公开范围首次验收 display-link/bus-pair',
    atMs: 82800, actor: '质量员',
  });
  check('car-23 复验单 RV-0002 含 2 项', rv23.items.length === 2);
  const a23audio = app.recordTest({
    vehicleId: 'car-23', test: 'audio-self', recipe: 'rev7', result: 'pass',
    parts: { audio: 'audio-d' }, mountGeneration: 'g1', bay: 'bay-a', fixture: 'f1',
    source: 'bay-a', boot: 'f1', seq: 21, observedAtMs: 83000, range: [83000, 83600], atMs: 83700,
    deliveryId: 'demo-c23-audio', actor: 'device:bay-a/f1',
  });
  check('car-23 audio-self 当前通过', a23audio.assessment.verdict === 'current-pass', a23audio.assessment.verdict);
  const relAudio23 = app.grantRelease({ vehicleId: 'car-23', operation: 'audio-trim', kind: 'normal', operator: '质量员', atMs: 84000 });
  check('car-23 audio-trim 正常放行（依据新 audio-self）', relAudio23.release.basis[0].test === 'audio-self');

  // ---------- 4. 争用分析 ----------
  step('4. 两辆返工车争用 FW-01/FW-02（bay-b rev8 clamp-6，maxCars=1）');
  const contention = app.contend('car-20', 'car-23', 83000);
  const rec = contention.recommended;
  console.log('推荐分配后果：', rec.consequence);
  check('推荐把 FW-01 给 car-23（其 cockpit-seal 期限 119000，FW-02 会话结束 134000 误期）',
    rec.allocations.some((x) => x.vehicleId === 'car-23' && x.windowId === 'FW-01')
    && rec.allocations.some((x) => x.vehicleId === 'car-20' && x.windowId === 'FW-02'));
  const c23W2 = contention.vehicles[1].groups[0].windowOptions.find((w) => w.windowId === 'FW-02');
  check('分析显式标出 car-23 用 FW-02 超期限', c23W2.deadlineFeasible === false && c23W2.sessionEndMs === 134000);

  // ---------- 5. 排产决策 + 预订 ----------
  step('5. 排产员记录决策并预订：car-23→FW-01；car-20 留线边等 FW-02');
  const dec23 = app.recordDecision({
    vehicleId: 'car-23', disposition: 'book', windowId: 'FW-01',
    rationale: 'car-23 的不可逆工序 cockpit-seal 最晚 119000ms；FW-02 最早会话 120000 开始、134000 结束必然误期。FW-01 是唯一保期限的兼容窗口，优先 car-23。',
    atMs: 84100, operator: '排产员',
  });
  const bk23 = app.bookWindow({
    vehicleId: 'car-23', windowId: 'FW-01', startMs: 84000,
    tests: ['display-link', 'bus-pair'], atMs: 84100, operator: '排产员',
  });
  check('car-23 预订 FW-01 成功 BK-0001', bk23.booking.id === 'BK-0001' && bk23.booking.endMs === 98000);
  app.recordDecision({
    vehicleId: 'car-20', disposition: 'wait-line-side', windowId: 'FW-02',
    rationale: 'car-20 的 audio-trim 已凭 audio-b 旧证据放行；loom 相关复验无更近硬期限，留线边等待 FW-02 [120000,150000)，期间不越过 cockpit-seal/ship。',
    atMs: 84200, operator: '排产员',
  });
  let capacityBlocked = false;
  try {
    app.bookWindow({ vehicleId: 'car-20', windowId: 'FW-01', startMs: 82000, tests: ['display-link', 'bus-pair'], atMs: 84300 });
  } catch (error) { capacityBlocked = error.code === 'WINDOW_CAPACITY_FULL'; }
  check('FW-01 maxCars=1，第二辆车预订被容量规则拒绝', capacityBlocked);

  // ---------- 6. car-23 在 FW-01 完成 rev8 复验并交车 ----------
  step('6. car-23 在 FW-01 会话内上传 rev8/clamp-6(G2) 证据 → 复验关闭 → cockpit-seal → ship');
  const c23dl = app.recordTest({
    vehicleId: 'car-23', test: 'display-link', recipe: 'rev8', result: 'pass',
    parts: { display: 'display-c', loom: 'loom-other' }, mountGeneration: 'g1',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2', source: 'bay-b', boot: 'f6', seq: 101,
    observedAtMs: 85000, range: [85000, 85800], atMs: 86000, deliveryId: 'demo-c23-dl',
  });
  const c23bus = app.recordTest({
    vehicleId: 'car-23', test: 'bus-pair', recipe: 'rev8', result: 'pass',
    parts: { audio: 'audio-d', display: 'display-c', loom: 'loom-other' }, mountGeneration: 'g1',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2', source: 'bay-b', boot: 'f6', seq: 102,
    observedAtMs: 86000, range: [86000, 87200], atMs: 87300, deliveryId: 'demo-c23-bus',
  });
  check('car-23 display-link/bus-pair 均 current-pass 且关闭对应复验项',
    c23dl.assessment.verdict === 'current-pass' && c23dl.closedItems.length === 1
    && c23bus.assessment.verdict === 'current-pass' && c23bus.closedItems.length === 1);
  const seal23 = app.grantRelease({ vehicleId: 'car-23', operation: 'cockpit-seal', kind: 'normal', operator: '质量员', atMs: 88000 });
  check('car-23 cockpit-seal（不可逆）凭两条新证据正常放行', seal23.release.basis.length === 2);
  const ship23 = app.grantRelease({ vehicleId: 'car-23', operation: 'ship', kind: 'normal', operator: '质量员', atMs: 89500 });
  check('car-23 交车 ship 放行，依据覆盖全部 3 个测试且均为现装部件证据',
    ship23.release.basis.length === 3
    && new Set(ship23.release.basis.map((b) => b.test)).size === 3);
  console.log(`  🚗 car-23 已交车：${ship23.release.id}，依据 ${ship23.release.basis.map((b) => `${b.test}←${b.resultId}`).join('，')}`);

  // ---------- 7. car-20 的两条“看似通过”的无效证据 ----------
  step('7. car-20 等待期间两条陷阱回执：配方未应用时间差 / 旧夹具代次，均不得关闭复验');
  const gapTrap = app.recordTest({
    vehicleId: 'car-20', test: 'display-link', recipe: 'rev8', result: 'pass',
    parts: { display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2', source: 'bay-b', boot: 'f6', seq: 201,
    observedAtMs: 65000, atMs: 90000, deliveryId: 'demo-gap-trap',
    note: '设备缓存的旧观测在 90000ms 才补传；观测时刻 65000 介于配方签发 60000 与夹具应用 71000 之间',
  });
  console.log(`  时间差陷阱判定：${verdictLabel(gapTrap.assessment.verdict)}（${gapTrap.assessment.reasons.map((r) => r.message).join('；')}）`);
  check('观测早于配方应用 → profile-time，不关闭 RVI-0001', gapTrap.assessment.verdict === 'profile-time' && gapTrap.closedItems.length === 0);

  const oldFixtureTrap = app.recordTest({
    vehicleId: 'car-20', test: 'bus-pair', recipe: 'rev8', result: 'pass',
    parts: { audio: 'audio-b', display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-b', fixture: 'clamp-5', fixtureGeneration: 'G1', source: 'bay-b', boot: 'f5old', seq: 202,
    observedAtMs: 90500, range: [90500, 91200], atMs: 91000, deliveryId: 'demo-old-fixture',
  });
  console.log(`  旧夹具判定：${verdictLabel(oldFixtureTrap.assessment.verdict)}（${oldFixtureTrap.assessment.reasons.map((r) => r.message).join('；')}）`);
  check('退役旧夹具 clamp-5/G1 → fixture-stale，只留历史不关闭 RVI-0002',
    oldFixtureTrap.assessment.verdict === 'fixture-stale' && oldFixtureTrap.closedItems.length === 0);
  check('car-20 两个复验项仍全部打开', car20Open().length === 2);

  // ---------- 8. 返工员拿到另一辆车 car-30：可撤回条件流转全生命周期 ----------
  step('8. 返工员扫码拿到另一辆车 car-30：查代次/未关范围/当班线条 → 准予条件流转 → 补验 → 正常放行');
  app.registerVehicle({
    vehicleId: 'car-30', plantOrder: 'op-10',
    initial: { display: 'display-e', audio: 'audio-e', loom: 'loom-z' }, atMs: 95000, actor: 'rework',
  });
  const scan30 = app.scan('CAR-30', 96000);
  check('扫码解析到已建档 car-30（此时质量复验尚未发起，未关为 0）', scan30.registered === true && scan30.dossier.openReverifications.length === 0);
  app.openReverification({
    vehicleId: 'car-30', tests: ['audio-self'], requiredRecipe: 'rev7', requiredBay: 'bay-a',
    reason: '返工员接班领到 car-30：audio-e 需在 A 工位 f1 按 rev7 复验后才能办理 audio-trim',
    atMs: 95500, actor: '质量员',
  });
  const scan30b = app.scan('QR:CAR-30', 96000);
  check('car-30 档案显示未关复验 audio-self 范围 [audio] 且当班可排 rework-bay-a',
    scan30b.dossier.openReverifications.length === 1
    && scan30b.dossier.openReverifications[0].scopeSlots.join() === 'audio'
    && scan30b.dossier.lines.recommendations.some((r) => r.lineId === 'rework-bay-a'));

  let condDeniedIrreversible = false;
  try {
    app.grantRelease({ vehicleId: 'car-30', operation: 'cockpit-seal', kind: 'conditional', atMs: 96500 });
  } catch (error) { condDeniedIrreversible = error.code === 'CONDITIONAL_DENIED'; }
  check('对不可逆工序 cockpit-seal 申请条件流转被拒绝（不得越过不可逆工序）', condDeniedIrreversible);
  let normalBlocked = false;
  try {
    app.grantRelease({ vehicleId: 'car-30', operation: 'audio-trim', kind: 'normal', atMs: 96600 });
  } catch (error) { normalBlocked = error.code === 'RELEASE_BLOCKED'; }
  check('证据未齐时正常放行 audio-trim 被 RELEASE_BLOCKED', normalBlocked);

  const cond30 = app.grantRelease({
    vehicleId: 'car-30', operation: 'audio-trim', kind: 'conditional',
    operator: '质量/排产', atMs: 96000,
  });
  const relCond30 = cond30.release;
  console.log(`  条件流转单 ${relCond30.id}：${relCond30.conditions.map((c) => `${c.test}→${c.recipe}@${c.bay}/${c.fixture}，by=${c.byMs}`).join('；')}`);
  check('条件流转准予且含可完成验证的具体路径（rev7@bay-a/f1）与禁止越过分项',
    relCond30.kind === 'conditional' && relCond30.status === 'active'
    && relCond30.conditions[0].recipe === 'rev7' && relCond30.conditions[0].fixture === 'f1'
    && relCond30.verificationCheck.forbiddenOperations.includes('cockpit-seal')
    && app.state.vehicles['car-30'].location.conditionalReleaseId === relCond30.id);

  const a30 = app.recordTest({
    vehicleId: 'car-30', test: 'audio-self', recipe: 'rev7', result: 'pass',
    parts: { audio: 'audio-e' }, mountGeneration: 'g1', bay: 'bay-a', fixture: 'f1',
    source: 'bay-a', boot: 'f1', seq: 31, observedAtMs: 99000, range: [99000, 99600], atMs: 100000,
    deliveryId: 'demo-c30-audio', actor: 'device:bay-a/f1',
  });
  check('car-30 audio-self 证据关闭条件复验项', a30.closedItems.length === 1);
  const dossier30 = app.dossier('car-30', 100100);
  const condDerived = dossier30.releases.find((r) => r.id === relCond30.id).derivedStatus;
  check('条件单派生状态变为 conditions-satisfied', condDerived === 'conditions-satisfied', condDerived);
  const rel30normal = app.grantRelease({ vehicleId: 'car-30', operation: 'audio-trim', kind: 'normal', operator: '质量员', atMs: 100500 });
  check('补验完成后办理正常放行并保留证据依据', rel30normal.release.basis[0].resultId === a30.result.id);

  // 撤回演练：car-31 条件流转后撤回，车辆退回线边
  step('8b. 可撤回性演练：car-31 条件流转 → 撤回 → 位置回退');
  app.registerVehicle({ vehicleId: 'car-31', initial: { audio: 'audio-f' }, atMs: 101000, actor: 'rework' });
  app.openReverification({ vehicleId: 'car-31', tests: ['audio-self'], requiredRecipe: 'rev7', requiredBay: 'bay-a', atMs: 101100 });
  const cond31 = app.grantRelease({ vehicleId: 'car-31', operation: 'audio-trim', kind: 'conditional', atMs: 101500 });
  const locBefore = JSON.stringify(app.state.vehicles['car-31'].location);
  const revoked31 = app.revokeRelease({ id: cond31.release.id, reason: '排产调整：car-31 转 A 工位即时补测，撤销条件流转', operator: '排产员', atMs: 102000 });
  check('条件单状态 revoked 且车辆位置恢复到流转前',
    revoked31.status === 'revoked'
    && app.state.vehicles['car-31'].location.label === '线边待返工区'
    && app.state.vehicles['car-31'].lastPullbackAtMs === 102000);
  void locBefore;

  // ---------- 9. car-20 在 FW-02 完成复验并最终交车 ----------
  step('9. car-20 进入 FW-02，上传与现装 loom-new 一致的 rev8 证据，关闭全部复验并交车');
  const bk20 = app.bookWindow({
    vehicleId: 'car-20', windowId: 'FW-02', startMs: 121000,
    tests: ['display-link', 'bus-pair'], atMs: 118000, operator: '排产员',
  });
  check('car-20 预订 FW-02 成功 BK-0002（会话 [121000,135000)）', bk20.booking.id === 'BK-0002');
  const c20dl = app.recordTest({
    vehicleId: 'car-20', test: 'display-link', recipe: 'rev8', result: 'pass',
    parts: { display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2', source: 'bay-b', boot: 'f6', seq: 203,
    observedAtMs: 122000, range: [122000, 122900], atMs: 123000, deliveryId: 'demo-c20-dl',
  });
  const c20bus = app.recordTest({
    vehicleId: 'car-20', test: 'bus-pair', recipe: 'rev8', result: 'pass',
    parts: { audio: 'audio-b', display: 'display-a', loom: 'loom-new' }, mountGeneration: 'g2',
    bay: 'bay-b', fixture: 'clamp-6', fixtureGeneration: 'G2', source: 'bay-b', boot: 'f6', seq: 204,
    observedAtMs: 123200, range: [123200, 124600], atMs: 124700, deliveryId: 'demo-c20-bus',
  });
  check('car-20 两条新 rev8 证据均 current-pass 并关闭 RVI-0001/RVI-0002',
    c20dl.assessment.verdict === 'current-pass' && c20dl.closedItems.includes('RVI-0001')
    && c20bus.assessment.verdict === 'current-pass' && c20bus.closedItems.includes('RVI-0002'));
  const seal20 = app.grantRelease({ vehicleId: 'car-20', operation: 'cockpit-seal', kind: 'normal', operator: '质量员', atMs: 125000 });
  check('car-20 cockpit-seal 放行（旧 d02 未被使用，依据是新 rev8 证据）',
    seal20.release.basis.every((b) => b.resultId !== d2.id) && seal20.release.basis.length === 2);
  const ship20 = app.grantRelease({ vehicleId: 'car-20', operation: 'ship', kind: 'normal', operator: '质量员', atMs: 126000 });
  check('car-20 交车 ship 放行，3 项需求全部对应现装部件',
    ship20.release.basis.length === 3
    && ship20.release.basis.every((b) => b.verdict === 'current-pass')
    && new Set(ship20.release.basis.map((b) => b.test)).size === 3);
  console.log(`  🚗 car-20 已交车：${ship20.release.id}，依据 ${ship20.release.basis.map((b) => `${b.test}←${b.resultId}[${b.recipe}/${b.fixture}]`).join('，')}`);

  // ---------- 10. 最终保证：所有交车单都对应现装部件完整证据 ----------
  step('10. 终检：每张 ship 放行单的依据都能按当前装车事实复算通过');
  const shipReleases = app.state.releases.filter((r) => r.operation === 'ship' && r.kind === 'normal' && r.status === 'active');
  check('共有 2 张交车放行单（car-20、car-23）', shipReleases.length === 2, `实际 ${shipReleases.length}`);
  for (const rel of shipReleases) {
    const reeval = app.evaluate(rel.vehicleId, 'ship', 130000);
    check(`${rel.vehicleId} ship 在 130000ms 复算仍 ready`, reeval.ready === true);
    const tenures = app.state.recipeLedger
      .filter((e) => e.kind === 'applied')
      .map((e) => ({ recipe: e.recipe, fixture: e.fixture ?? null, bay: e.bay ?? null, startMs: e.atMs }));
    for (const basis of rel.basis) {
      const rec = app.state.results.find((r) => r.id === basis.resultId);
      const a = evidenceAssess(rec, {
        vehicle: app.state.vehicles[rel.vehicleId], catalog: app.catalog, appliedTenures: tenures,
      });
      check(`${rel.vehicleId} 交车依据 ${basis.test}(${basis.resultId}) 复算 current-pass`, a.verdict === 'current-pass', a.verdict);
    }
  }

  step('演示完成：入口速查');
  console.log([
    '  扫码查车：  node bin/workshop.mjs scan car-20',
    '  设备报送：  node bin/workshop.mjs test --vehicle car-20 --test display-link --recipe rev8 ...',
    '  质量复验：  node bin/workshop.mjs reverify open --vehicle car-23 --tests display-link,bus-pair --recipe rev8 ...',
    '  工序放行：  node bin/workshop.mjs release grant car-20 ship',
    '  排产分析：  node bin/workshop.mjs contend car-20 car-23',
    '  图形看板：  npm start  →  http://127.0.0.1:8787',
    '',
    `  断言全部通过（${checks.length} 项）；台账：${dataFile}`,
    'DEMO_OK',
  ].join('\n'));
} catch (error) {
  console.error('\n❌ 演示失败：', error);
  process.exitCode = 1;
}
