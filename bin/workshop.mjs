#!/usr/bin/env node
// 工坊本地命令行入口：工位设备（扫码/报送装拆与测试）、质量（发起复验/办理放行）、
// 排产（窗口/争用/决策）、返工员（查车与当班线条）共用同一应用服务。
import { WorkshopApp } from '../src/app.mjs';
import { REPO_ROOT } from '../src/domain/catalog.mjs';
import { formatClock, formatInterval } from '../src/domain/time.mjs';
import { verdictLabel } from '../src/domain/evidence.mjs';

function parseFlags(argv) {
  const flags = { _: [], bool: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      let key;
      let inline;
      if (eq !== -1) { key = token.slice(2, eq); inline = token.slice(eq + 1); }
      else key = token.slice(2);
      const next = argv[i + 1];
      if (inline !== undefined) {
        flags[key] = inline;
      } else if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
        flags.bool.add(key);
      }
    } else {
      flags._.push(token);
    }
  }
  return flags;
}

function splitList(value) {
  if (value === undefined || value === true) return [];
  return String(value).split(',').map((s) => s.trim()).filter(Boolean);
}

function parseJson(value, fallback) {
  if (value === undefined || value === true) return fallback;
  return JSON.parse(value);
}

function parseRange(value) {
  if (value === undefined || value === true) return null;
  const [a, b] = String(value).split(',');
  return [Number(a), b === undefined || b.trim() === '' ? null : Number(b)];
}

function dataFile(flags) {
  return flags.data && flags.data !== true ? String(flags.data) : process.env.WORKSHOP_DATA || `${REPO_ROOT}/data/workshop.json`;
}

function out(flags, payload, human) {
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    process.stdout.write(`${human(payload)}\n`);
  }
}

const LINE = '─'.repeat(72);
const line = (s = '') => process.stdout.write(`${s}\n`);

function printDossier(d) {
  const v = d.vehicle;
  line(LINE);
  line(`车辆 ${v.id}${v.plantOrder ? `  工单 ${v.plantOrder}` : ''}  当前代次 ${v.currentGeneration ?? '?'}  位置：${v.location?.label ?? '未知'}`);
  line(`场景时钟 ${formatClock(d.lines.atMs)}`);
  line(LINE);
  line('【实际装车：位置 / 现装部件 / 重装代次】');
  for (const m of v.mounts) {
    line(`  · ${m.slot.padEnd(8)} ${(m.serial ?? '【空】').padEnd(14)} 代次 ${m.generation}  自 ${m.sinceMs}ms${m.removed ? '（已拆下）' : ''}`);
  }
  line('  装拆回查：');
  for (const h of v.mountHistory) {
    line(`    ${formatClock(h.atMs)}  ${h.slot} ${h.from ?? '—'} → ${h.to ?? '拆下'} [${h.generation}] ${h.kind}${h.deliveryId ? ` 投递${h.deliveryId}` : ''}`);
  }

  line(LINE);
  line(`【未关复验 ${d.openReverifications.length} 项】`);
  if (!d.openReverifications.length) line('  （无）');
  for (const i of d.openReverifications) {
    line(`  ▸ ${i.id}  测试=${i.test}  关联覆盖位置=[${i.scopeSlots.join(', ')}]  触发变更=[${i.changedSlots.join(', ')}]`);
    line(`    要求范围：配方 ${i.requiredRecipe ?? '不限'} / 工位 ${i.requiredBay ?? '不限'} / 夹具 ${i.requiredFixture ?? '不限'}${i.requiredFixtureGeneration ? `@${i.requiredFixtureGeneration}` : ''}`);
    line(`    原因：${i.batchReason}`);
  }

  line(LINE);
  line(`【测试证据 ${d.evidence.length} 条（含历史与迟到回执）】`);
  for (const e of d.evidence) {
    const a = e.assessment;
    line(`  · ${e.id} ${formatClock(e.observedAtMs)}观测 ${e.test} ${e.recipe}/${e.fixture ?? e.bay ?? '?'} 结果=${e.result} → 判定【${verdictLabel(a.verdict)}】`);
    line(`    身份快照 gen=${e.mountGeneration ?? '?'} parts=${JSON.stringify(e.parts)} 区间=${formatInterval(e.observedRange)}${e.deliveryId ? ` 投递=${e.deliveryId}` : ''}`);
    for (const r of a.reasons.filter((r2) => r2.severity !== 'info')) {
      line(`      - ${r.message}`);
    }
  }

  line(LINE);
  line('【工序放行评估（实时派生）】');
  for (const op of d.operations) {
    const e = op.evaluation;
    line(`  · ${op.operation}（${e.reversible ? '可逆' : '不可逆'}，需求 ${e.needs.join('+')}）：${e.ready ? '✅ 可放行' : '⛔  blocked'}`);
    for (const t of e.tests) {
      if (t.status === 'proven') {
        line(`      ✓ ${t.test} ← ${t.evidence.map((x) => `${x.resultId}(${x.recipe}/${x.fixture ?? x.bay})`).join('，')}`);
      } else {
        line(`      ✗ ${t.test}：${t.blockers.map((b) => b.message).join('；')}`);
      }
    }
  }
  if (d.releases.length) {
    line('  放行单：');
    for (const r of d.releases) {
      line(`    ${r.id} ${r.kind} ${r.operation} 状态=${r.derivedStatus ?? r.status} @${r.grantedAtMs}${r.status === 'revoked' ? `（撤回：${r.revokeReason}）` : ''}`);
    }
  }

  line(LINE);
  line('【当班还能排在哪条线】');
  for (const l of d.lines.lines) {
    line(`  ▸ ${l.name} [${l.kind}] ${l.summary}`);
    if (l.kind === 'main') {
      for (const s of l.stations) {
        line(`      - ${s.name}：${s.evaluation.ready ? '可办理' : '暂不可办'}（${s.operation}）`);
      }
    } else {
      for (const w of l.windows ?? []) {
        line(`      - 窗口 ${w.id} [${w.startMs},${w.endMs}) ${w.bay}/${w.profile} 容量余 ${w.remainingCapacity}/${w.maxCars}`);
      }
    }
  }
  line('  建议：');
  for (const r of d.lines.recommendations) line(`    → ${r.lineId}：${r.reason}`);
  line(LINE);
}

function printContention(c) {
  line(LINE);
  line(`夹具窗口争用分析 @ ${formatClock(c.atMs)}`);
  for (const v of c.vehicles) {
    line(`\n车辆 ${v.vehicleId}（工单 ${v.plantOrder ?? '?'}，未关复验 ${v.openItemCount}）`);
    for (const g of v.groups) {
      line(`  复验组 [${g.group.key}] 测试=${g.group.tests.join('+')} 工时=${g.durationMs}ms 期限=${g.deadlineMs ?? '无'}`);
      for (const w of g.windowOptions) {
        line(`    窗口 ${w.windowId} [${w.windowStartMs},${w.windowEndMs}) 会话[${w.sessionStartMs},${w.sessionEndMs}) 可行=${w.feasible ? '是' : '否'}${w.deadlineFeasible === false ? ' ⚠ 超期限' : ''}${w.capacityOccupied ? ' 容量已满' : ''}`);
      }
    }
    for (const co of v.conditionalOptions) {
      line(`  条件流转选项 ${co.operation}：${co.allowed ? '✅ 可带限制流转' : co.alreadyReady ? '证据已齐，走正常放行' : '⛔ 不可条件流转'}${co.reasons.length ? `（${co.reasons.join('；')}）` : ''}`);
      if (co.allowed) line(`      期限 ${co.horizonMs}ms；禁止越过 ${co.forbiddenOperations.join('、')}`);
    }
    if (v.lineRequests.length) line(`  线请求：${v.lineRequests.map((r) => `${r.operation}@${r.latestMs}`).join('，')}`);
  }
  line(`\n窗口总览：`);
  for (const w of c.windows) {
    line(`  · ${w.id} ${w.bay}/${w.profile} [${w.startMs},${w.endMs}) maxCars=${w.maxCars} 已订=${w.bookedCount} 阶段=${w.phase}`);
  }
  line(`\n分配方案（按代价排序，前 5）：`);
  for (const a of c.assignments.slice(0, 5)) {
    line(`  · ${a.consequence}`);
    line(`    冲突=${a.sameWindowConflict ? '是' : '否'} 误期数=${a.deadlineMissCount} 不可行=${a.infeasibleCount}`);
  }
  line(`\n推荐：${c.recommended ? c.recommended.consequence : c.decisionHint}`);
  line(LINE);
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const [command, sub, ...restPos] = flags._;
  const app = WorkshopApp.create({ dataFile: dataFile(flags) });

  try {
    switch (command) {
      case 'seed': {
        const summary = app.importCaptureFile();
        out(flags, summary, (s) => `采集导入完成：投递 ${s.deliveries}，唯一帧 ${s.uniqueFrames}，复传去重 ${s.duplicates}；类型 ${JSON.stringify(s.byKind)}`);
        break;
      }
      case 'reset': {
        const s = app.reset();
        out(flags, s, () => '工坊台账已重置并重建车辆基线（采集原件可用 seed 重新导入）');
        break;
      }
      case 'summary':
      case 'state': {
        const s = app.summary();
        out(flags, s, (x) => {
          line(`场景时钟 ${formatClock(x.clockMs)}`);
          line(`车辆 ${x.vehicles.length}：${x.vehicles.map((v) => `${v.id}(${v.currentGeneration},未关${v.openItems})`).join('；')}`);
          line(`计数：${JSON.stringify(x.counts, null, 2)}`);
          line('窗口：');
          for (const w of x.windows) line(`  ${w.id} ${w.bay}/${w.profile} [${w.startMs},${w.endMs}) 余 ${w.remainingCapacity}`);
          return '';
        });
        break;
      }
      case 'scan': {
        const code = sub ?? restPos[0];
        const result = app.scan(code, flags.at);
        if (flags.json) out(flags, result, () => '');
        else if (result.dossier) printDossier(result.dossier);
        else out(flags, result, (r) => `扫码 ${code} → ${r.scan.kind}:${r.scan.id}；${r.hint ?? ''}`);
        break;
      }
      case 'vehicles': {
        const s = app.summary();
        out(flags, s.vehicles, (vs) => vs.map((v) => `${v.id} 工单=${v.plantOrder} 代次=${v.currentGeneration} 位置=${v.location} 未关复验=${v.openItems}`).join('\n'));
        break;
      }
      case 'vehicle': {
        const d = app.dossier(sub ?? restPos[0], flags.at);
        out(flags, d, () => { printDossier(d); return ''; });
        break;
      }
      case 'mount': {
        const result = app.applyMountChange({
          vehicleId: flags.vehicle, slot: flags.slot,
          from: flags.from !== undefined ? flags.from : undefined,
          to: flags.remove === true ? null : (flags.to ?? undefined),
          mountGeneration: flags.generation, atMs: flags.at, actor: flags.actor ?? 'station-device',
          source: flags.source ?? 'line', boot: flags.boot, seq: flags.seq != null ? Number(flags.seq) : undefined,
          deliveryId: flags.delivery,
        });
        out(flags, result, (r) => `装拆已入账：${r.event.id} ${r.event.summary}${r.reverificationBatch ? `\n自动开复验单 ${r.reverificationBatch.id}：${r.reverificationBatch.items.map((i) => `${i.id}/${i.test}`).join('，')}` : ''}`);
        break;
      }
      case 'test': {
        const result = app.recordTest({
          vehicleId: flags.vehicle, test: flags.test, recipe: flags.recipe,
          result: flags.result ?? 'pass',
          parts: parseJson(flags.parts, {}),
          mountGeneration: flags['mount-generation'],
          bay: flags.bay, fixture: flags.fixture,
          fixtureGeneration: flags['fixture-generation'],
          source: flags.source ?? 'bay-device', boot: flags.boot,
          seq: flags.seq != null ? Number(flags.seq) : undefined,
          observedAtMs: flags['observed-at'], range: parseRange(flags.range),
          atMs: flags.at, actor: flags.actor ?? 'station-device',
          deliveryId: flags.delivery,
        });
        out(flags, result, (r) => `测试已入账 ${r.result.id}：判定【${verdictLabel(r.assessment.verdict)}】${r.closedItems.length ? `\n关闭复验：${r.closedItems.join('、')}` : ''}\n${r.assessment.reasons.filter((x) => x.severity !== 'info').map((x) => `  - ${x.message}`).join('\n')}`);
        break;
      }
      case 'recipe-issue': {
        const e = app.issueRecipe({ bay: flags.bay, recipe: flags.recipe, atMs: flags.at, source: flags.source ?? 'planner' });
        out(flags, e, (x) => `配方签发已记录：${x.id} ${x.recipe} → ${x.bay} @${x.atMs}`);
        break;
      }
      case 'recipe-apply': {
        const e = app.applyRecipe({ recipe: flags.recipe, fixture: flags.fixture, bay: flags.bay, fixtureGeneration: flags['fixture-generation'], atMs: flags.at, source: flags.source ?? 'bay-device' });
        out(flags, e, (x) => `配方应用已记录：${x.id} ${x.recipe}→${x.fixture} @${x.bay} @${x.atMs}${x.warnings.length ? `\n警告：${x.warnings.join('；')}` : ''}`);
        break;
      }
      case 'reverify': {
        if (sub === 'open') {
          const batch = app.openReverification({
            vehicleId: flags.vehicle,
            tests: splitList(flags.tests),
            scopeSlots: splitList(flags.slots),
            requiredRecipe: flags.recipe, requiredBay: flags.bay,
            requiredFixture: flags.fixture,
            requiredFixtureGeneration: flags['fixture-generation'],
            reason: flags.reason, atMs: flags.at, actor: flags.operator ?? 'quality',
          });
          out(flags, batch, (b) => `复验单已发起：${b.id}（车辆 ${b.vehicleId}）\n${b.items.map((i) => `  ${i.id} ${i.test} 范围=[${i.scopeSlots.join(',')}] 约束=${[i.requiredRecipe, i.requiredBay, i.requiredFixture, i.requiredFixtureGeneration].filter(Boolean).join('/') || '不限'}`).join('\n')}`);
        } else {
          const all = app.state.reverifications.flatMap((b) => b.items.map((i) => ({ ...i, batchReason: b.reason })));
          const items = all.filter((i) => (!flags.vehicle || i.vehicleId === flags.vehicle) && (flags.open === true ? i.status === 'open' : true));
          out(flags, items, (xs) => xs.map((i) => `${i.id} ${i.status.padEnd(10)} ${i.vehicleId} ${i.test} [${i.scopeSlots.join(',')}] ${i.requiredRecipe ? `要求 ${i.requiredRecipe}/${i.requiredBay ?? '?'}/${i.requiredFixture ?? '?'}` : ''}`).join('\n') || '（无复验项）');
        }
        break;
      }
      case 'evaluate': {
        const ev = app.evaluate(sub ?? flags.vehicle, restPos[0] ?? flags.operation, flags.at);
        out(flags, ev, (e) => {
          line(`车辆 ${e.vehicleId} 工序 ${e.operation}（${e.reversible ? '可逆' : '不可逆'}）@${formatClock(e.atMs)} → ${e.ready ? '✅ 可放行' : '⛔ 不可放行'}`);
          for (const t of e.tests) {
            line(`  ${t.test}: ${t.status}`);
            for (const b of t.blockers) line(`    - ${b.message}`);
            for (const ev2 of t.evidence) line(`    ✓ ${ev2.resultId} ${ev2.recipe}/${ev2.fixture ?? ev2.bay} 观测${ev2.observedRange ? `[${ev2.observedRange.startMs},${ev2.observedRange.endMs ?? '∞'})` : ''}`);
          }
          return '';
        });
        break;
      }
      case 'release': {
        if (sub === 'evaluate') {
          const ev = app.evaluate(flags.vehicle ?? restPos[0], flags.operation ?? restPos[1], flags.at);
          out(flags, ev, () => JSON.stringify({ ready: ev.ready, blockers: ev.blockers.map((b) => ({ test: b.test, message: b.message })) }, null, 2));
        } else if (sub === 'grant') {
          const result = app.grantRelease({
            vehicleId: flags.vehicle ?? restPos[0],
            operation: flags.operation ?? restPos[1],
            kind: flags.kind ?? 'normal',
            operator: flags.operator ?? 'quality', atMs: flags.at, note: flags.note,
          });
          out(flags, result.release, (r) => `放行单已办理：${r.id} [${r.kind}] ${r.vehicleId} → ${r.operation} 状态=${r.status}\n依据：${r.basis.map((b) => `${b.test}←${b.resultId}`).join('；') || '（条件流转，待补验证）'}\n${r.restrictions.join('\n')}`);
        } else if (sub === 'revoke') {
          const r = app.revokeRelease({ id: flags.id ?? restPos[0], reason: flags.reason, operator: flags.operator ?? 'quality', atMs: flags.at });
          out(flags, r, (x) => `条件流转已撤回：${x.id}；车辆位置恢复为 ${x.locationBefore?.label ?? '线边'}`);
        } else {
          const releases = app.state.releases;
          out(flags, releases, (rs) => rs.map((r) => `${r.id} ${r.kind.padEnd(10)} ${r.status.padEnd(9)} ${r.vehicleId} ${r.operation} @${r.grantedAtMs}${r.revokeReason ? ` 撤回原因:${r.revokeReason}` : ''}`).join('\n') || '（无放行单）');
        }
        break;
      }
      case 'windows': {
        const ws = app.windows(flags.at);
        out(flags, ws, (xs) => xs.map((w) => `${w.id} ${w.bay}/${w.profile} [${w.startMs},${w.endMs}) maxCars=${w.maxCars} 余${w.remainingCapacity} ${w.phase}`).join('\n'));
        break;
      }
      case 'contend': {
        const c = app.contend(sub ?? flags.a, restPos[0] ?? flags.b, flags.at);
        out(flags, c, () => { printContention(c); return ''; });
        break;
      }
      case 'lines': {
        const l = app.lines(sub ?? flags.vehicle, flags.at);
        out(flags, l, (x) => {
          for (const ln of x.lines) line(`${ln.id}: ${ln.summary}`);
          line('建议：');
          for (const r of x.recommendations) line(`  → ${r.lineId}: ${r.reason}`);
          return '';
        });
        break;
      }
      case 'book': {
        const r = app.bookWindow({
          vehicleId: flags.vehicle, windowId: flags.window,
          startMs: flags.start, tests: splitList(flags.tests),
          operator: flags.operator ?? 'planner', atMs: flags.at,
        });
        out(flags, r, (x) => `预订成功：${x.booking.id} ${x.booking.vehicleId} 在 ${x.booking.windowId} [${x.booking.startMs},${x.booking.endMs}) 完成 ${x.booking.tests.join('+')}`);
        break;
      }
      case 'booking-cancel': {
        const b = app.cancelBooking({ id: flags.id ?? sub, reason: flags.reason, operator: flags.operator, atMs: flags.at });
        out(flags, b, (x) => `预订已取消：${x.id}`);
        break;
      }
      case 'decide': {
        const d = app.recordDecision({
          vehicleId: flags.vehicle, disposition: flags.disposition,
          windowId: flags.window, bookingId: flags.booking,
          rationale: flags.rationale, operator: flags.operator ?? 'planner', atMs: flags.at,
        });
        out(flags, d, (x) => `排产决策已记录：${x.id} ${x.vehicleId} → ${x.disposition}${x.windowId ? ` @${x.windowId}` : ''}`);
        break;
      }
      case 'ledger': {
        const l = app.ledger(Number(flags.limit ?? 50));
        out(flags, l, (x) => x.events.map((e) => `${formatClock(e.atMs)} ${e.id} ${e.type.padEnd(26)} ${e.summary}`).join('\n'));
        break;
      }
      case 'serve': {
        const { startServer } = await import('../src/server.mjs');
        const port = Number(flags.port ?? process.env.PORT ?? 8787);
        const host = flags.host ?? '127.0.0.1';
        await startServer({ app, port, host });
        break;
      }
      case 'help':
      case '--help':
      case '-h':
      default:
        process.stdout.write(`车载电子返工复验与放行工作台

用法：node bin/workshop.mjs <命令> [选项] [--json] [--data <台账文件>]

角色入口：
  设备/返工员  scan <扫码内容>                 扫码查车（代次/未关复验范围/当班线条）
              mount --vehicle car-20 --slot loom --from loom-old --to loom-new [--generation g2]
              test --vehicle car-20 --test display-link --recipe rev8 --result pass \\
                   --parts '{"display":"display-a","loom":"loom-new"}' --fixture clamp-6 \\
                   --observed-at 122000 --range 122000,122900
              recipe-issue --bay bay-b --recipe rev8
              recipe-apply --recipe rev8 --fixture clamp-6
  质量        reverify open --vehicle car-20 --tests display-link,bus-pair --recipe rev8 \\
                   --bay bay-b --fixture clamp-6 --reason "..."
              reverify list [--vehicle car-20] [--open]
              evaluate <vehicle> <operation>
              release grant <vehicle> <operation> [--kind conditional]
              release revoke --id REL-000x --reason "..."
              release list
  排产        windows
              contend car-20 car-23
              book --vehicle car-23 --window FW-01 --start 84000
              decide --vehicle car-20 --disposition wait-line-side --window FW-02 --rationale ...
              lines <vehicle>
  系统        seed | reset | summary | vehicles | vehicle <id> | ledger | serve [--port 8787]

完整演练：npm run demo；图形看板：npm start 后访问 http://127.0.0.1:8787
`);
        if (command && command !== 'help' && command !== '--help' && command !== '-h') {
          process.exitCode = 1;
        }
    }
  } catch (error) {
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ error: error.code ?? 'ERROR', message: error.message, details: error.details ?? null }, null, 2)}\n`);
    } else {
      process.stderr.write(`错误[${error.code ?? 'ERROR'}]：${error.message}\n`);
      if (error.details) process.stderr.write(`${JSON.stringify(error.details, null, 2)}\n`);
    }
    process.exitCode = 1;
  }
}

main();
