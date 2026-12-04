import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { loadCatalog, DomainError, resolveScanCode } from './domain/catalog.mjs';
import { JsonStore, nextId } from './store/store.mjs';
import { readCapture } from '../tools/read-capture.mjs';
import { normalizeInterval, toMs } from './domain/time.mjs';
import { assessResult, matchesReverificationItem, verdictLabel } from './domain/evidence.mjs';
import {
  evaluateOperation, checkConditionalFlow, analyzeContention, windowsView,
  linesForVehicle, buildDossier, evidenceCtx, openItemsForVehicle,
} from './domain/planning.mjs';

/**
 * WorkshopApp：工位设备 / 质量 / 排产 / 返工员所有入口共用的应用服务。
 * CLI、HTTP 服务、演示脚本与测试都只调用这里，保证规则只有一份实现。
 */
export class WorkshopApp {
  constructor(store, catalog, options = {}) {
    this.store = store;
    this.state = store.state;
    this.catalog = catalog;
    this.options = options;
  }

  static create(options = {}) {
    const catalog = loadCatalog(options.paths ?? {});
    const dataFile = options.dataFile ?? catalog.paths.data;
    mkdirSync(path.dirname(dataFile), { recursive: true });
    const store = JsonStore.open(dataFile);
    const app = new WorkshopApp(store, catalog, options);
    if (store.isFresh) {
      app.bootstrapProfiles();
      if (options.autoCapture !== false) {
        app.importCaptureFile(catalog.paths.capture);
      }
    }
    return app;
  }

  // ---------- 基础工具 ----------

  get clockMs() {
    return this.state.clockMs;
  }

  now(atMs) {
    return atMs === undefined || atMs === null || atMs === '' ? this.state.clockMs : toMs(atMs);
  }

  commit(type, fields = {}) {
    const atMs = this.now(fields.atMs);
    if (atMs > this.state.clockMs) this.state.clockMs = atMs;
    const event = {
      id: nextId(this.state, 'event', 'EVT'),
      atMs,
      type,
      actor: fields.actor ?? 'system',
      summary: fields.summary ?? '',
      payload: fields.payload ?? null,
    };
    this.state.events.push(event);
    return event;
  }

  save() {
    this.store.save();
  }

  vehicleOrThrow(vehicleId) {
    const v = this.state.vehicles[vehicleId];
    if (!v) throw new DomainError('UNKNOWN_VEHICLE', `未知车辆：${vehicleId}（可先扫码登记）`, { vehicleId });
    return v;
  }

  // ---------- 档案初始化 ----------

  /** 把 profiles.json 里的车辆初始装车落成 g1 基线代次。 */
  bootstrapProfiles() {
    for (const [vehicleId, profile] of Object.entries(this.catalog.profiles.vehicles ?? {})) {
      if (this.state.vehicles[vehicleId]) continue;
      const mounts = {};
      const mountHistory = [];
      for (const [slot, serial] of Object.entries(profile.initial ?? {})) {
        mounts[slot] = { slot, serial, generation: 'g1', sinceMs: 0, eventId: null };
        mountHistory.push({
          id: `MH-BASE-${vehicleId}-${slot}`,
          atMs: 0, kind: 'baseline', slot, from: null, to: serial,
          generation: 'g1', source: 'profiles', deliveryId: null,
        });
      }
      this.state.vehicles[vehicleId] = {
        id: vehicleId,
        plantOrder: profile.plantOrder ?? null,
        registeredAtMs: 0,
        location: { label: '总装线外返工区线边', sinceMs: 0 },
        currentGeneration: 'g1',
        mounts,
        mountHistory,
      };
      this.state.seq.vehicle += 1;
      this.commit('vehicle-bootstrapped', {
        atMs: 0, actor: 'system',
        summary: `车辆 ${vehicleId}（工单 ${profile.plantOrder ?? '?'}）初始装车 g1：${Object.entries(profile.initial ?? {}).map(([s, p]) => `${s}=${p}`).join(', ')}`,
        payload: { vehicleId, initial: profile.initial },
      });
    }
    this.save();
  }

  registerVehicle(input = {}) {
    const id = String(input.vehicleId ?? input.id ?? '').trim().toLowerCase();
    if (!id) throw new DomainError('VEHICLE_ID_REQUIRED', '缺少车辆号');
    const existing = this.state.vehicles[id];
    if (existing) return { vehicle: existing, alreadyExists: true };
    const t = this.now(input.atMs);
    const mounts = {};
    const mountHistory = [];
    for (const [slot, serial] of Object.entries(input.initial ?? {})) {
      mounts[slot] = { slot, serial, generation: 'g1', sinceMs: t, eventId: null };
      mountHistory.push({
        id: `MH-REG-${id}-${slot}`, atMs: t, kind: 'baseline', slot,
        from: null, to: serial, generation: 'g1', source: input.actor ?? 'scan', deliveryId: null,
      });
    }
    const vehicle = {
      id,
      plantOrder: input.plantOrder ?? null,
      registeredAtMs: t,
      location: { label: input.location ?? '线边待返工区', sinceMs: t },
      currentGeneration: 'g1',
      mounts,
      mountHistory,
    };
    this.state.vehicles[id] = vehicle;
    this.state.seq.vehicle += 1;
    this.commit('vehicle-registered', {
      atMs: t, actor: input.actor ?? 'rework',
      summary: `扫码登记新车 ${id}${input.plantOrder ? `（工单 ${input.plantOrder}）` : ''}`,
      payload: { vehicleId: id },
    });
    this.save();
    return { vehicle, alreadyExists: false };
  }

  // ---------- 采集原件导入（复传去重 + 乱序还原） ----------

  importCaptureFile(file) {
    const target = file ?? this.catalog.paths.capture;
    const envelopes = readCapture(target);
    const summary = { deliveries: envelopes.length, uniqueFrames: 0, duplicates: 0, byKind: {}, frames: [] };
    let maxReceived = this.state.clockMs;
    for (const envelope of envelopes) {
      const result = this.ingestEnvelope(envelope);
      summary.byKind[envelope.frame.kind] = (summary.byKind[envelope.frame.kind] ?? 0) + 1;
      if (result.duplicate) summary.duplicates += 1;
      else {
        summary.uniqueFrames += 1;
        summary.frames.push(result.frameKey);
      }
      maxReceived = Math.max(maxReceived, envelope.receivedAtMs);
    }
    // 系统“当前已知时刻”取最晚接收时刻；物理事件时间保留在各自记录里。
    this.state.clockMs = Math.max(this.state.clockMs, maxReceived);
    this.save();
    return summary;
  }

  ingestEnvelope(envelope) {
    const { deliveryId, receivedAtMs, frame } = envelope;
    const frameKey = `${frame.source}/${frame.boot}#${frame.seq}`;
    const existing = this.state.deliveries[frameKey];
    if (existing) {
      if (!existing.deliveryIds.includes(deliveryId)) existing.deliveryIds.push(deliveryId);
      this.state.meta.duplicateDeliveries += 1;
      this.commit('capture-duplicate', {
        atMs: receivedAtMs, actor: 'ingest',
        summary: `复传投递 ${deliveryId} 与原帧 ${frameKey} 完全相同，按帧身份去重，不重复入账`,
        payload: { deliveryId, frameKey, originalDeliveryId: existing.firstDeliveryId },
      });
      this.save();
      return { duplicate: true, frameKey };
    }

    this.state.deliveries[frameKey] = {
      frameKey,
      source: frame.source,
      boot: frame.boot,
      seq: frame.seq,
      kind: frame.kind,
      firstDeliveryId: deliveryId,
      firstReceivedAtMs: receivedAtMs,
      deliveryIds: [deliveryId],
      frame,
    };
    this.state.meta.importedDeliveries += 1;

    const meta = { deliveryId, receivedAtMs, frameKey, source: frame.source, boot: frame.boot, seq: frame.seq };
    const vehicleId = frame.payload.vehicle;
    switch (frame.kind) {
      case 'mount-changed':
        this.applyMountChange({ vehicleId, ...frame.payload, atMs: frame.observedAtMs, ...meta, actor: `device:${frame.source}/${frame.boot}` });
        break;
      case 'test-finished':
        this.recordTest({ vehicleId, ...frame.payload, observedAtMs: frame.observedAtMs, ...meta, actor: `device:${frame.source}/${frame.boot}` });
        break;
      case 'recipe-issued':
        this.issueRecipe({ ...frame.payload, atMs: frame.observedAtMs, ...meta, actor: `planner:${frame.boot}` });
        break;
      case 'recipe-applied':
        this.applyRecipe({ ...frame.payload, atMs: frame.observedAtMs, ...meta, actor: `device:${frame.source}/${frame.boot}` });
        break;
      case 'line-request':
        this.recordLineRequest({ vehicleId, ...frame.payload, atMs: frame.observedAtMs, ...meta, actor: `line:${frame.boot}` });
        break;
      default:
        this.commit('capture-unknown-kind', {
          atMs: frame.observedAtMs, actor: 'ingest',
          summary: `未识别消息类型 ${frame.kind}，原件已保留`, payload: { frameKey, kind: frame.kind },
        });
        this.save();
    }
    return { duplicate: false, frameKey };
  }

  // ---------- 装拆报送 ----------

  nextGenerationLabel(vehicle) {
    const nums = Object.values(vehicle.mounts).map((m) => {
      const n = /^g(\d+)$/i.exec(m.generation ?? '');
      return n ? Number(n[1]) : 1;
    });
    const cur = /^g(\d+)$/i.exec(vehicle.currentGeneration ?? '');
    const base = Math.max(cur ? Number(cur[1]) : 1, ...nums, 1);
    return `g${base + 1}`;
  }

  applyMountChange(input) {
    const vehicle = this.vehicleOrThrow(input.vehicle);
    const slot = String(input.slot ?? '').trim();
    if (!slot) throw new DomainError('SLOT_REQUIRED', '缺少装车位置 slot');
    const t = this.now(input.atMs);
    const previous = vehicle.mounts[slot] ?? null;
    const from = input.from ?? previous?.serial ?? null;
    const to = input.to === undefined || input.to === '' ? null : String(input.to);
    const generation = input.mountGeneration ? String(input.mountGeneration) : this.nextGenerationLabel(vehicle);

    const event = this.commit('mount-changed', {
      atMs: t, actor: input.actor ?? 'rework',
      summary: `车辆 ${vehicle.id} 位置 ${slot}：${from ?? '空'} → ${to ?? '拆下'}（重装代次 ${generation}）${input.deliveryId ? `；投递 ${input.deliveryId}` : ''}`,
      payload: { vehicleId: vehicle.id, slot, from, to, generation, frameKey: input.frameKey ?? null },
    });

    if (to === null) {
      vehicle.mounts[slot] = { slot, serial: null, generation, sinceMs: t, eventId: event.id, removed: true };
    } else {
      vehicle.mounts[slot] = { slot, serial: to, generation, sinceMs: t, eventId: event.id };
    }
    const genNum = Number(/^g(\d+)$/i.exec(generation)?.[1] ?? 0);
    const curNum = Number(/^g(\d+)$/i.exec(vehicle.currentGeneration ?? '')?.[1] ?? 0);
    if (genNum >= curNum) vehicle.currentGeneration = generation;
    vehicle.mountHistory.push({
      id: `MH-${event.id}`, eventId: event.id, atMs: t, kind: to === null ? 'remove' : 'replace',
      slot, from, to, generation, source: input.source ?? input.actor ?? 'command',
      deliveryId: input.deliveryId ?? null, frameKey: input.frameKey ?? null,
    });
    if (vehicle.location) vehicle.location = { ...vehicle.location, sinceMs: t };

    const batch = this.createReverificationsForMount(vehicle, { eventId: event.id, slot, from, to, generation, atMs: t });
    this.save();
    return { event, change: vehicle.mountHistory.at(-1), reverificationBatch: batch };
  }

  createReverificationsForMount(vehicle, change) {
    const rule = this.catalog.config.reworkRules?.find((r) => r.triggerSlot === change.slot) ?? null;
    const genericTests = [...(this.catalog.testsBySlot.get(change.slot) ?? [])];
    const tests = rule ? rule.invalidateTests : genericTests;
    if (!tests.length) return null;

    // 新一代装拆使同位置上一批未关复验失去意义：标记被取代（历史保留）。
    for (const item of openItemsForVehicle(this.state, vehicle.id)) {
      if (tests.includes(item.test) && (item.changedSlots ?? []).includes(change.slot)) {
        item.status = 'superseded';
        item.closedAtMs = change.atMs;
        item.closeNote = `被装拆事件 ${change.eventId}（代次 ${change.generation}）取代：同一位置再次变更，旧复验范围不再指向当前装车`;
      }
    }

    // 每个测试的关联范围按规则指定配方下的公开覆盖位置逐项给出
    const scopeByTest = {};
    for (const test of tests) {
      scopeByTest[test] = rule?.requiredRecipe
        ? (this.catalog.profiles.recipes[rule.requiredRecipe]?.tests?.[test]
          ?? [...new Set((this.catalog.testCoverage.get(test) ?? []).flatMap((c) => c.slots))])
        : [...new Set((this.catalog.testCoverage.get(test) ?? []).flatMap((c) => c.slots))];
    }
    return this.createRVBatch({
      vehicleId: vehicle.id,
      tests,
      scopeByTest,
      changedSlots: [change.slot],
      reason: rule
        ? `${rule.title}：位置 ${change.slot} 由 ${change.from ?? '空'} 换为 ${change.to ?? '拆下'}（${change.generation}）。${rule.note ?? ''}`
        : `位置 ${change.slot} 发生装拆（${change.from ?? '空'}→${change.to ?? '拆下'}，${change.generation}），按公开覆盖范围重判受影响测试`,
      source: 'system:mount-change',
      atMs: change.atMs,
      triggerEventId: change.eventId,
      requiredProfile: rule ? {
        requiredRecipe: rule.requiredRecipe,
        requiredBay: rule.requiredBay,
        requiredFixture: rule.requiredFixture,
        requiredFixtureGeneration: rule.requiredFixtureGeneration,
      } : {},
      actor: 'system',
    });
  }

  // ---------- 复验 ----------

  createRVBatch(spec) {
    const t = this.now(spec.atMs);
    const batchId = nextId(this.state, 'rv', 'RV');
    const items = spec.tests.map((test) => {
      const id = nextId(this.state, 'item', 'RVI');
      // 每个复验项的关联范围 = 该测试在指定配方下公开的覆盖位置；
      // 未指定配方时取该测试在所有配方中的覆盖并集；显式 scopeSlots 优先。
      let itemScope = spec.scopeSlots ?? null;
      if (!itemScope) {
        if (spec.requiredProfile?.requiredRecipe) {
          itemScope = this.catalog.profiles.recipes[spec.requiredProfile.requiredRecipe]?.tests?.[test] ?? [];
        } else {
          itemScope = [...new Set((this.catalog.testCoverage.get(test) ?? []).flatMap((c) => c.slots))];
        }
      }
      if (spec.scopeByTest?.[test]) itemScope = spec.scopeByTest[test];
      return {
        id,
        batchId,
        vehicleId: spec.vehicleId,
        test,
        scopeSlots: itemScope,
        changedSlots: spec.changedSlots ?? [],
        status: 'open',
        requiredRecipe: spec.requiredProfile?.requiredRecipe ?? null,
        requiredBay: spec.requiredProfile?.requiredBay ?? null,
        requiredFixture: spec.requiredProfile?.requiredFixture ?? null,
        requiredFixtureGeneration: spec.requiredProfile?.requiredFixtureGeneration ?? null,
        openedAtMs: t,
        closedAtMs: null,
        closedByResultId: null,
        closeNote: null,
        lastMatchAttempt: null,
      };
    });
    const batch = {
      id: batchId,
      vehicleId: spec.vehicleId,
      openedAtMs: t,
      source: spec.source ?? 'quality',
      reason: spec.reason ?? '质量员发起新的复验',
      triggerEventId: spec.triggerEventId ?? null,
      items,
    };
    this.state.reverifications.push(batch);
    this.commit('reverification-opened', {
      atMs: t, actor: spec.actor ?? 'quality',
      summary: `复验单 ${batchId}：车辆 ${spec.vehicleId} 重开 ${items.map((i) => i.test).join('、')}（范围 ${items[0]?.scopeSlots.join('/') ?? '?'}）`,
      payload: { batchId, itemIds: items.map((i) => i.id), tests: spec.tests },
    });
    return batch;
  }

  openReverification(input = {}) {
    const vehicle = this.vehicleOrThrow(input.vehicleId);
    const tests = [...new Set((input.tests ?? []).map((t) => String(t).trim()).filter(Boolean))];
    if (!tests.length) throw new DomainError('RV_TESTS_REQUIRED', '请至少指定一个要复验的测试');
    for (const test of tests) {
      if (!this.catalog.testCoverage.has(test)) {
        throw new DomainError('UNKNOWN_TEST', `测试 ${test} 不在公开配方覆盖范围中`, { test });
      }
    }
    let requiredProfile = {};
    if (input.requiredRecipe) {
      const recipe = this.catalog.profiles.recipes[input.requiredRecipe];
      if (!recipe) throw new DomainError('UNKNOWN_RECIPE', `配方 ${input.requiredRecipe} 不存在`);
      for (const test of tests) {
        if (!recipe.tests?.[test]) throw new DomainError('TEST_NOT_IN_RECIPE', `配方 ${input.requiredRecipe} 未公开覆盖测试 ${test}`);
      }
      requiredProfile = {
        requiredRecipe: input.requiredRecipe,
        requiredBay: input.requiredBay ?? recipe.fixtures?.[0] ?? null,
        requiredFixture: input.requiredFixture ?? null,
        requiredFixtureGeneration: input.requiredFixtureGeneration ?? null,
      };
    }
    const explicitScope = input.scopeSlots?.length ? input.scopeSlots : null;
    const scopeByTest = {};
    if (!explicitScope) {
      for (const test of tests) {
        scopeByTest[test] = requiredProfile.requiredRecipe
          ? (this.catalog.profiles.recipes[requiredProfile.requiredRecipe].tests[test] ?? [])
          : [...new Set((this.catalog.testCoverage.get(test) ?? []).flatMap((c) => c.slots))];
      }
    }
    const batch = this.createRVBatch({
      vehicleId: vehicle.id,
      tests,
      scopeSlots: explicitScope,
      scopeByTest,
      changedSlots: input.changedSlots ?? [],
      reason: input.reason ?? `质量员为车辆 ${vehicle.id} 发起复验：${tests.join('、')}`,
      source: input.source ?? 'quality',
      atMs: input.atMs,
      requiredProfile,
      actor: input.actor ?? 'quality',
    });
    this.save();
    return batch;
  }

  // ---------- 测试报送（设备入口） ----------

  recordTest(input = {}) {
    const vehicle = this.vehicleOrThrow(input.vehicleId);
    const test = String(input.test ?? '').trim();
    const recipe = String(input.recipe ?? '').trim();
    if (!test || !recipe) throw new DomainError('TEST_FIELDS_REQUIRED', '测试上报必须包含 test 与 recipe');
    const t = this.now(input.atMs);
    const observedAtMs = toMs(input.observedAtMs ?? input.observedAt ?? t);
    const observationRange = input.range ?? input.observationRange ?? input.observation ?? null;
    const interval = normalizeInterval(observationRange, observedAtMs); // 提前校验

    const source = input.source ?? 'device';
    const bay = input.bay ?? (this.catalog.profiles ? (['bay-a', 'bay-b'].includes(source) ? source : null) : null);
    let fixture = input.fixture ?? null;
    let fixtureGeneration = input.fixtureGeneration ?? null;
    if (!fixture && (bay || source)) {
      const eq = this.catalog.equipmentIndex.get(`${bay ?? source}#${input.boot ?? ''}`);
      if (eq?.fixture) fixture = eq.fixture;
    }
    if (fixture && !fixtureGeneration) {
      fixtureGeneration = this.catalog.fixtureById.get(fixture)?.generation ?? null;
    }

    const frameKey = input.frameKey ?? (input.source && input.boot && input.seq != null
      ? `${input.source}/${input.boot}#${input.seq}` : null);
    const result = {
      id: nextId(this.state, 'result', 'TST'),
      vehicleId: vehicle.id,
      test,
      recipe,
      result: String(input.result ?? 'pass'),
      parts: input.parts && typeof input.parts === 'object' ? input.parts : {},
      mountGeneration: input.mountGeneration ?? vehicle.currentGeneration ?? null,
      bay,
      fixture,
      fixtureGeneration,
      source,
      boot: input.boot ?? null,
      seq: input.seq ?? null,
      frameKey,
      deliveryId: input.deliveryId ?? null,
      observedAtMs,
      observationRange: observationRange ?? null,
      interval,
      receivedAtMs: input.receivedAtMs ?? t,
      recordedAtMs: t,
      actor: input.actor ?? `device:${source}`,
    };
    this.state.results.push(result);

    const ctx = evidenceCtx(this.state, this.catalog, vehicle.id);
    const assessment = assessResult(result, ctx);

    const closedItems = [];
    for (const item of openItemsForVehicle(this.state, vehicle.id, test)) {
      if (matchesReverificationItem(result, assessment, item)) {
        item.status = 'closed';
        item.closedAtMs = t;
        item.closedByResultId = result.id;
        item.closeNote = `由 ${result.id}（${recipe}/${fixture ?? bay ?? '?'}，观测 ${interval.startMs}–${interval.endMs ?? '?'}ms，身份 ${JSON.stringify(result.parts)}）的当前通过证据关闭`;
        closedItems.push(item.id);
        this.commit('reverification-closed', {
          atMs: t, actor: 'system',
          summary: `复验项 ${item.id}（${vehicle.id} / ${test}）被 ${result.id} 关闭：证据与现装部件及要求 profile 一致`,
          payload: { itemId: item.id, resultId: result.id },
        });
      } else {
        item.lastMatchAttempt = {
          resultId: result.id, atMs: t, verdict: assessment.verdict,
          reasons: assessment.reasons.map((r) => r.code),
          note: assessment.verdict === 'current-pass'
            ? '证据对应现装部件，但不满足复验要求的配方/夹具代次约束，不能关闭该复验'
            : '证据不能证明当前装车（旧身份/旧夹具/配方任期等），复验保持打开',
        };
      }
    }

    this.commit('test-recorded', {
      atMs: t, actor: result.actor,
      summary: `测试回执 ${result.id}：${vehicle.id} ${test} recipe=${recipe} result=${result.result} 判定=${verdictLabel(assessment.verdict)}${closedItems.length ? `；关闭复验 ${closedItems.join('、')}` : ''}${input.deliveryId ? `；投递 ${input.deliveryId}` : ''}`,
      payload: {
        resultId: result.id, frameKey, verdict: assessment.verdict,
        reasons: assessment.reasons.map((r) => ({ code: r.code, message: r.message })),
        closedItems,
      },
    });
    this.save();
    return { result, assessment, closedItems };
  }

  // ---------- 配方签发 / 应用 ----------

  issueRecipe(input = {}) {
    const recipe = String(input.recipe ?? '').trim();
    const bay = input.bay ?? null;
    if (!recipe) throw new DomainError('RECIPE_REQUIRED', '缺少 recipe');
    const t = this.now(input.atMs);
    const entry = {
      id: nextId(this.state, 'event', 'EVT'), kind: 'issued',
      atMs: t, bay, recipe, source: input.source ?? 'planner',
      boot: input.boot ?? null, deliveryId: input.deliveryId ?? null,
      frameKey: input.frameKey ?? null, actor: input.actor ?? 'quality/planner',
    };
    this.state.recipeLedger.push(entry);
    this.commit('recipe-issued', {
      atMs: t, actor: entry.actor,
      summary: `配方签发 ${recipe} → 工位 ${bay ?? '?'}（签发只表示授权发布）${input.deliveryId ? `；投递 ${input.deliveryId}` : ''}`,
      payload: { recipe, bay },
    });
    this.save();
    return entry;
  }

  applyRecipe(input = {}) {
    const recipe = String(input.recipe ?? '').trim();
    const fixture = input.fixture ?? null;
    const bay = input.bay ?? this.catalog.fixtureById.get(fixture)?.bay ?? null;
    if (!recipe || !fixture) throw new DomainError('RECIPE_FIXTURE_REQUIRED', '配方应用上报必须包含 recipe 与 fixture');
    const t = this.now(input.atMs);
    const warnings = [];
    const priorIssue = this.state.recipeLedger
      .filter((e) => e.kind === 'issued' && e.recipe === recipe && (!bay || !e.bay || e.bay === bay) && e.atMs <= t)
      .sort((a, b) => b.atMs - a.atMs)[0];
    if (!priorIssue) warnings.push(`未见 ${recipe} 在 ${bay ?? ''} 于应用时刻之前的签发记录`);
    const reg = this.catalog.fixtureById.get(fixture);
    if (reg?.retiredAtMs != null && t >= reg.retiredAtMs) {
      warnings.push(`夹具 ${fixture} 登记退役时刻 ${reg.retiredAtMs}ms 已过，本次应用应核对夹具代次`);
    }
    const entry = {
      id: nextId(this.state, 'event', 'EVT'), kind: 'applied',
      atMs: t, bay, recipe, fixture,
      fixtureGeneration: input.fixtureGeneration ?? reg?.generation ?? null,
      source: input.source ?? 'bay-device', boot: input.boot ?? null,
      deliveryId: input.deliveryId ?? null, frameKey: input.frameKey ?? null,
      actor: input.actor ?? `device:${input.source ?? bay}`, warnings,
    };
    this.state.recipeLedger.push(entry);
    this.commit('recipe-applied', {
      atMs: t, actor: entry.actor,
      summary: `配方实际应用 ${recipe} 到夹具 ${fixture}${entry.fixtureGeneration ? `（代次 ${entry.fixtureGeneration}）` : ''} @ ${bay ?? '?'}（观测判定以此任期为准）${warnings.length ? `；警告：${warnings.join('；')}` : ''}`,
      payload: { recipe, fixture, bay, fixtureGeneration: entry.fixtureGeneration, warnings },
    });
    this.save();
    return entry;
  }

  recordLineRequest(input = {}) {
    const vehicle = this.vehicleOrThrow(input.vehicle);
    const operation = String(input.operation ?? '').trim();
    if (!this.catalog.profiles.routes[operation]) {
      throw new DomainError('UNKNOWN_OPERATION', `line-request 引用未知工序 ${operation}`);
    }
    const latestMs = toMs(input.latestMs);
    const t = this.now(input.atMs);
    const req = {
      id: nextId(this.state, 'event', 'EVT'),
      vehicleId: vehicle.id, operation, latestMs,
      atMs: t, source: input.source ?? 'line', boot: input.boot ?? null,
      deliveryId: input.deliveryId ?? null, frameKey: input.frameKey ?? null,
    };
    this.state.lineRequests.push(req);
    this.commit('line-request', {
      atMs: t, actor: input.actor ?? 'planner',
      summary: `排产请求：${vehicle.id} → ${operation}，最晚 ${latestMs}ms`,
      payload: { vehicleId: vehicle.id, operation, latestMs },
    });
    this.save();
    return req;
  }

  // ---------- 工序放行 ----------

  evaluate(vehicleId, operation, atMs) {
    return evaluateOperation(this.state, this.catalog, vehicleId, operation, this.now(atMs));
  }

  grantRelease(input = {}) {
    const vehicle = this.vehicleOrThrow(input.vehicleId);
    const operation = String(input.operation ?? '').trim();
    const kind = input.kind === 'conditional' ? 'conditional' : 'normal';
    const t = this.now(input.atMs);
    const evaluation = this.evaluate(vehicle.id, operation, t);
    const placement = evaluation.placement;
    const station = placement
      ? this.catalog.config.lines.find((l) => l.id === placement.line)?.stations?.find((s) => s.id === placement.station)
      : null;

    let release;
    if (kind === 'normal') {
      if (!evaluation.ready) {
        throw new DomainError('RELEASE_BLOCKED',
          `工序 ${operation} 尚不满足放行条件：${evaluation.blockers.map((b) => b.message).join('；')}`,
          { evaluation });
      }
      release = {
        id: nextId(this.state, 'release', 'REL'),
        vehicleId: vehicle.id, operation, kind: 'normal',
        status: 'active',
        grantedAtMs: t,
        operator: input.operator ?? 'quality',
        basis: evaluation.tests.flatMap((x) => x.evidence),
        conditions: [],
        restrictions: [],
        locationBefore: vehicle.location ?? null,
        placement: placement ?? null,
        note: input.note ?? '',
      };
      this.state.releases.push(release);
      vehicle.location = {
        lineId: placement?.line ?? null, stationId: placement?.station ?? null,
        label: station?.name ?? operation, operation, sinceMs: t,
      };
      this.commit('release-granted', {
        atMs: t, actor: input.operator ?? 'quality',
        summary: `正常放行 ${release.id}：${vehicle.id} 办理 ${operation}，依据 ${release.basis.length} 条现装部件通过证据（${release.basis.map((b) => `${b.test}:${b.resultId}`).join('，')}）`,
        payload: { releaseId: release.id, operation, basis: release.basis.map((b) => b.resultId) },
      });
    } else {
      const check = checkConditionalFlow(this.state, this.catalog, vehicle.id, operation, t);
      if (check.alreadyReady) {
        // 证据已齐：直接走正常放行，避免制造无意义的条件单
        return this.grantRelease({ ...input, kind: 'normal', atMs: t });
      }
      if (!check.allowed) {
        throw new DomainError('CONDITIONAL_DENIED',
          `条件流转不被允许：${check.reasons.join('；')}`,
          { check });
      }
      const conditions = check.plans.map((p) => {
        const plan = p.plan;
        return {
          test: p.test,
          recipe: plan.recipe,
          requiredRecipe: plan.recipe,
          bay: plan.bay,
          fixture: plan.fixture,
          fixtureGeneration: plan.fixtureGeneration,
          windowId: plan.windowId,
          sessionStartMs: plan.sessionStartMs,
          sessionEndMs: plan.sessionEndMs,
          byMs: plan.sessionEndMs,
        };
      });
      const releaseId = nextId(this.state, 'release', 'REL');
      const returnLabel = vehicle.location?.label ?? '线边待返工区';
      const restrictions = [
        `须在 ${conditions.map((c) => `${c.test}@${c.recipe}/${c.fixture ?? c.bay} 于 ${c.byMs}ms 前`).join('；')} 取得与现装部件一致的通过证据`,
        `条件单 ${releaseId} 可随时撤回；撤回后车辆退回 ${returnLabel}`,
        `在条件关闭前禁止办理不可逆工序：${check.forbiddenOperations.join('、')}（系统硬门拦截）`,
      ];
      release = {
        id: releaseId,
        vehicleId: vehicle.id, operation, kind: 'conditional',
        status: 'active',
        grantedAtMs: t,
        operator: input.operator ?? 'quality/planner',
        basis: [],
        conditions,
        restrictions,
        horizonMs: check.horizonMs,
        verificationCheck: {
          missingTests: check.missingTests,
          nextIrreversible: check.nextIrreversible,
          forbiddenOperations: check.forbiddenOperations,
        },
        locationBefore: vehicle.location ?? null,
        placement: placement ?? null,
        note: input.note ?? '',
      };
      this.state.releases.push(release);
      vehicle.location = {
        lineId: placement?.line ?? null, stationId: placement?.station ?? null,
        label: `${station?.name ?? operation}（条件流转，限制生效中）`, operation,
        conditionalReleaseId: release.id, sinceMs: t,
      };
      this.commit('release-conditional-granted', {
        atMs: t, actor: input.operator ?? 'quality/planner',
        summary: `准予可撤回条件流转 ${release.id}：${vehicle.id} → ${operation}，所缺 ${check.missingTests.join('、')} 须在 ${check.horizonMs}ms 前由 ${conditions.map((c) => `${c.recipe}@${c.bay}/${c.fixture ?? '?'}`).join('；')} 补完；禁止越过 ${check.forbiddenOperations.join('、')}`,
        payload: { releaseId: release.id, conditions, forbiddenOperations: check.forbiddenOperations },
      });
    }
    this.save();
    return { release, evaluation: this.evaluate(vehicle.id, operation, t) };
  }

  revokeRelease(input = {}) {
    const release = this.state.releases.find((r) => r.id === input.id);
    if (!release) throw new DomainError('RELEASE_NOT_FOUND', `放行单不存在：${input.id}`);
    if (release.kind !== 'conditional') {
      throw new DomainError('RELEASE_NOT_REVOCABLE', '只有可撤回的条件流转单可以撤回；正常放行依据作为历史记录保留');
    }
    if (release.status === 'revoked') throw new DomainError('RELEASE_ALREADY_REVOKED', `条件单 ${release.id} 已撤回`);
    const t = this.now(input.atMs);
    release.status = 'revoked';
    release.revokedAtMs = t;
    release.revokeReason = input.reason ?? '质量/排产撤回条件流转';
    const vehicle = this.vehicleOrThrow(release.vehicleId);
    vehicle.location = release.locationBefore ?? { label: '线边待返工区', sinceMs: t };
    vehicle.lastPullbackAtMs = t;
    this.commit('release-revoked', {
      atMs: t, actor: input.operator ?? 'quality',
      summary: `撤回条件流转 ${release.id}（${release.vehicleId} / ${release.operation}）：${release.revokeReason}；车辆退回 ${vehicle.location.label ?? '线边'}`,
      payload: { releaseId: release.id, reason: release.revokeReason },
    });
    this.save();
    return release;
  }

  // ---------- 排产 ----------

  windows(atMs) {
    return windowsView(this.state, this.catalog, this.now(atMs));
  }

  contend(a, b, atMs) {
    return analyzeContention(this.state, this.catalog, a, b, this.now(atMs));
  }

  lines(vehicleId, atMs) {
    return linesForVehicle(this.state, this.catalog, vehicleId, this.now(atMs));
  }

  bookWindow(input = {}) {
    const vehicle = this.vehicleOrThrow(input.vehicleId);
    const w = this.catalog.windows.find((x) => x.id === input.windowId);
    if (!w) throw new DomainError('WINDOW_NOT_FOUND', `夹具窗口不存在：${input.windowId}`, { windowIds: this.catalog.windows.map((x) => x.id) });
    const t = this.now(input.atMs);
    const tests = input.tests?.length ? [...input.tests]
      : openItemsForVehicle(this.state, vehicle.id)
        .filter((i) => i.requiredRecipe === w.profile || !i.requiredRecipe)
        .map((i) => i.test);
    if (!tests.length) throw new DomainError('BOOKING_TESTS_REQUIRED', '预订窗口需要指定要在该窗口完成的测试');
    const durationMs = tests.reduce((sum, test) => sum + (this.catalog.config.sessionDurationMs?.[test] ?? this.catalog.config.defaultSessionMs ?? 6000), 0);
    const startMs = toMs(input.startMs ?? Math.max(w.startMs, t));
    const endMs = startMs + durationMs;
    if (startMs < w.startMs || endMs > w.endMs) {
      throw new DomainError('WINDOW_SESSION_OUT_OF_RANGE',
        `会话 [${startMs},${endMs}) 超出窗口 ${w.id} [${w.startMs},${w.endMs})（工时 ${durationMs}ms）`,
        { window: w, startMs, endMs, durationMs });
    }
    const active = this.state.bookings.filter((b) => b.windowId === w.id && b.status === 'booked');
    if (active.length >= w.maxCars) {
      throw new DomainError('WINDOW_CAPACITY_FULL',
        `窗口 ${w.id}（${w.bay}/${w.profile}）容量 ${w.maxCars} 已满：${active.map((b) => `${b.vehicleId}@${b.startMs}`).join('、')}`,
        { windowId: w.id, bookings: active });
    }
    const overlap = active.some((b) => startMs < b.endMs && b.startMs < endMs);
    if (overlap) throw new DomainError('WINDOW_OVERLAP', `窗口 ${w.id} 内会话时间重叠`);

    const booking = {
      id: nextId(this.state, 'booking', 'BK'),
      vehicleId: vehicle.id, windowId: w.id, bay: w.bay, profile: w.profile,
      tests, startMs, endMs, durationMs,
      status: 'booked', bookedAtMs: t, operator: input.operator ?? 'planner',
      decisionId: input.decisionId ?? null,
    };
    this.state.bookings.push(booking);
    this.commit('window-booked', {
      atMs: t, actor: input.operator ?? 'planner',
      summary: `预订夹具窗口 ${w.id}：${vehicle.id} 在 [${startMs},${endMs}) 于 ${w.bay}/${w.profile} 完成 ${tests.join('、')}（${booking.id}）`,
      payload: { bookingId: booking.id, windowId: w.id, vehicleId: vehicle.id, startMs, endMs },
    });
    this.save();
    return { booking, window: this.windows(t).find((x) => x.id === w.id) };
  }

  cancelBooking(input = {}) {
    const booking = this.state.bookings.find((b) => b.id === input.id);
    if (!booking) throw new DomainError('BOOKING_NOT_FOUND', `预订不存在：${input.id}`);
    if (booking.status !== 'booked') throw new DomainError('BOOKING_NOT_ACTIVE', `预订 ${booking.id} 状态为 ${booking.status}`);
    const t = this.now(input.atMs);
    booking.status = 'cancelled';
    booking.cancelledAtMs = t;
    booking.cancelReason = input.reason ?? '排产取消';
    this.commit('booking-cancelled', {
      atMs: t, actor: input.operator ?? 'planner',
      summary: `取消窗口预订 ${booking.id}（${booking.vehicleId} / ${booking.windowId}）：${booking.cancelReason}`,
    });
    this.save();
    return booking;
  }

  recordDecision(input = {}) {
    const vehicle = this.vehicleOrThrow(input.vehicleId);
    const disposition = ['wait-line-side', 'conditional-flow', 'book', 'other'].includes(input.disposition)
      ? input.disposition : 'other';
    const t = this.now(input.atMs);
    const decision = {
      id: nextId(this.state, 'decision', 'DEC'),
      vehicleId: vehicle.id,
      disposition,
      windowId: input.windowId ?? null,
      bookingId: input.bookingId ?? null,
      rationale: input.rationale ?? '',
      operator: input.operator ?? 'planner',
      atMs: t,
    };
    this.state.decisions.push(decision);
    this.commit('schedule-decision', {
      atMs: t, actor: decision.operator,
      summary: `排产决策 ${decision.id}：${vehicle.id} → ${disposition}${decision.windowId ? `（窗口 ${decision.windowId}）` : ''}。依据：${decision.rationale}`,
      payload: decision,
    });
    this.save();
    return decision;
  }

  // ---------- 查询 / 扫码 / 台账 ----------

  scan(code, atMs) {
    const target = resolveScanCode(code, this.catalog);
    const t = this.now(atMs);
    if (target.kind === 'vehicle') {
      if (!this.state.vehicles[target.id]) {
        return { scan: target, registered: false, hint: '该车辆尚未建档，可用 register 或带 initial 装拆上报登记' };
      }
      return { scan: target, registered: true, dossier: this.dossier(target.id, t) };
    }
    if (target.kind === 'unknown-vehicle') {
      // 配置码表之外、但已在台账登记的车辆（返工员扫码拿到的“另一辆车”）
      if (this.state.vehicles[target.id]) {
        return { scan: { kind: 'vehicle', id: target.id }, registered: true, dossier: this.dossier(target.id, t) };
      }
      return { scan: target, registered: false, hint: '未建档车辆：可调用 registerVehicle 建档后报送装拆' };
    }
    const line = this.catalog.config.lines.find((l) => l.id === target.id || l.bay === target.id);
    return { scan: target, station: line ?? { id: target.id }, windows: this.windows(t) };
  }

  dossier(vehicleId, atMs) {
    return buildDossier(this.state, this.catalog, vehicleId, this.now(atMs));
  }

  summary() {
    return {
      clockMs: this.state.clockMs,
      vehicles: Object.values(this.state.vehicles).map((v) => ({
        id: v.id, plantOrder: v.plantOrder, currentGeneration: v.currentGeneration,
        location: v.location?.label ?? null,
        openItems: openItemsForVehicle(this.state, v.id).length,
      })),
      counts: {
        events: this.state.events.length,
        deliveries: Object.keys(this.state.deliveries).length,
        duplicateDeliveries: this.state.meta.duplicateDeliveries,
        results: this.state.results.length,
        reverificationBatches: this.state.reverifications.length,
        openItems: this.state.reverifications.flatMap((b) => b.items).filter((i) => i.status === 'open').length,
        releases: this.state.releases.length,
        activeConditional: this.state.releases.filter((r) => r.kind === 'conditional' && r.status === 'active').length,
        bookings: this.state.bookings.filter((b) => b.status === 'booked').length,
        decisions: this.state.decisions.length,
      },
      windows: this.windows(),
    };
  }

  ledger(limit = 50) {
    const events = [...this.state.events].reverse();
    return { total: this.state.events.length, events: limit ? events.slice(0, limit) : events };
  }

  reset() {
    this.store.reset();
    this.state = this.store.state;
    this.bootstrapProfiles();
    return this.summary();
  }
}
