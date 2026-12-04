import { assessResult } from './evidence.mjs';
import { DomainError } from './catalog.mjs';
import { sessionFitsWindow } from './time.mjs';

// ---------- 上下文 ----------

export function evidenceCtx(state, catalog, vehicleId) {
  const vehicle = state.vehicles[vehicleId];
  const appliedTenures = state.recipeLedger
    .filter((e) => e.kind === 'applied')
    .map((e) => ({
      recipe: e.recipe,
      fixture: e.fixture ?? null,
      bay: e.bay ?? null,
      startMs: e.atMs,
      source: e.source ?? 'command',
    }));
  return { vehicle, catalog, appliedTenures };
}

export function assessVehicleResults(state, catalog, vehicleId) {
  const ctx = evidenceCtx(state, catalog, vehicleId);
  return state.results
    .filter((r) => r.vehicleId === vehicleId)
    .map((result) => ({ result, assessment: assessResult(result, ctx) }));
}

function evidenceRef(result, assessment) {
  return {
    resultId: result.id,
    deliveryId: result.deliveryId ?? null,
    frameKey: result.frameKey ?? null,
    test: result.test,
    recipe: result.recipe,
    bay: result.bay ?? null,
    fixture: result.fixture ?? null,
    fixtureGeneration: result.fixtureGeneration ?? null,
    outcome: result.result,
    observedRange: assessment.interval,
    observedAtMs: result.observedAtMs,
    receivedAtMs: result.receivedAtMs ?? null,
    parts: result.parts,
    mountGeneration: result.mountGeneration ?? null,
    verdict: assessment.verdict,
    reasons: assessment.reasons,
  };
}

export function openItemsForVehicle(state, vehicleId, test = null) {
  return state.reverifications
    .flatMap((b) => b.items)
    .filter((i) => i.vehicleId === vehicleId && i.status === 'open' && (test === null || i.test === test));
}

// ---------- 工序放行评估（派生，绝不来自静态清单） ----------

export function evaluateOperation(state, catalog, vehicleId, operation, atMs = state.clockMs) {
  const route = catalog.profiles.routes[operation];
  if (!route) throw new DomainError('UNKNOWN_OPERATION', `未知工序：${operation}`, { operation });
  const vehicle = state.vehicles[vehicleId];
  if (!vehicle) throw new DomainError('UNKNOWN_VEHICLE', `未知车辆：${vehicleId}`, { vehicleId });

  const assessed = assessVehicleResults(state, catalog, vehicleId);
  const tests = (route.needs ?? []).map((test) => {
    const openItems = openItemsForVehicle(state, vehicleId, test);
    const forTest = assessed.filter((x) => x.result.test === test)
      .sort((a, b) => (b.assessment.interval?.startMs ?? b.result.observedAtMs) - (a.assessment.interval?.startMs ?? a.result.observedAtMs));

    if (openItems.length > 0) {
      const currentProofs = forTest
        .filter((x) => x.assessment.verdict === 'current-pass')
        .map((x) => evidenceRef(x.result, x.assessment));
      return {
        test,
        status: 'blocked',
        blockers: [{
          code: 'open-reverification',
          message: `存在 ${openItems.length} 个未关复验，关联范围未取得满足其配方/夹具约束的当前证据`,
          itemIds: openItems.map((i) => i.id),
          requirements: openItems.map((i) => ({
            scopeSlots: i.scopeSlots,
            requiredRecipe: i.requiredRecipe ?? null,
            requiredBay: i.requiredBay ?? null,
            requiredFixture: i.requiredFixture ?? null,
            requiredFixtureGeneration: i.requiredFixtureGeneration ?? null,
          })),
        }],
        openItems: openItems.map(serializeItem),
        evidence: [],
        existingCurrentProofs: currentProofs,
        attempts: forTest.slice(0, 4).map((x) => ({
          resultId: x.result.id, verdict: x.assessment.verdict,
          recipe: x.result.recipe, observedAtMs: x.result.observedAtMs,
          reasons: x.assessment.reasons.map((r) => r.code),
        })),
      };
    }

    const proven = forTest.filter((x) => x.assessment.verdict === 'current-pass');
    if (proven.length > 0) {
      const chosen = proven[0];
      return {
        test,
        status: 'proven',
        blockers: [],
        evidence: [evidenceRef(chosen.result, chosen.assessment)],
        alternatives: proven.slice(1).map((x) => evidenceRef(x.result, x.assessment)),
        openItems: [],
        attempts: [],
      };
    }

    const latest = forTest[0];
    return {
      test,
      status: 'blocked',
      blockers: [{
        code: latest ? 'no-current-valid-evidence' : 'no-evidence',
        message: latest
          ? `测试 ${test} 有上报但没有可证明当前装车的通过证据（最近判定：${latest.assessment.verdict}）`
          : `测试 ${test} 尚无任何上报结果`,
        latestVerdict: latest?.assessment.verdict ?? null,
        reasons: latest?.assessment.reasons ?? [],
      }],
      evidence: [],
      openItems: [],
      attempts: forTest.slice(0, 4).map((x) => ({
        resultId: x.result.id, verdict: x.assessment.verdict,
        recipe: x.result.recipe, observedAtMs: x.result.observedAtMs,
        reasons: x.assessment.reasons.map((r) => r.code),
      })),
    };
  });

  const ready = tests.every((t) => t.status === 'proven');
  return {
    vehicleId,
    operation,
    atMs,
    reversible: route.reversible !== false,
    needs: route.needs ?? [],
    ready,
    tests,
    blockers: tests.flatMap((t) => t.blockers.map((b) => ({ ...b, test: t.test }))),
    placement: catalog.stationByOperation.get(operation) ?? null,
    nextIrreversible: nextIrreversibleAfter(catalog, operation),
  };
}

export function serializeItem(item) {
  return {
    id: item.id,
    batchId: item.batchId,
    vehicleId: item.vehicleId,
    test: item.test,
    scopeSlots: item.scopeSlots ?? [],
    changedSlots: item.changedSlots ?? [],
    status: item.status,
    requiredRecipe: item.requiredRecipe ?? null,
    requiredBay: item.requiredBay ?? null,
    requiredFixture: item.requiredFixture ?? null,
    requiredFixtureGeneration: item.requiredFixtureGeneration ?? null,
    openedAtMs: item.openedAtMs,
    closedAtMs: item.closedAtMs ?? null,
    closedByResultId: item.closedByResultId ?? null,
    closeNote: item.closeNote ?? null,
  };
}

export function nextIrreversibleAfter(catalog, operation) {
  const mainLine = catalog.config.lines.find((l) => l.id === 'main-line');
  const order = mainLine?.routeOrder ?? Object.keys(catalog.profiles.routes);
  const idx = order.indexOf(operation);
  if (idx === -1) {
    // 不在主线顺序里时，退化为档案中声明的任意后续不可逆工序
    return Object.entries(catalog.profiles.routes)
      .filter(([op, r]) => r.reversible === false && op !== operation)
      .map(([op]) => op)[0] ?? null;
  }
  for (let i = idx + 1; i < order.length; i += 1) {
    const op = order[i];
    if (catalog.profiles.routes[op]?.reversible === false) return op;
  }
  return null;
}

// ---------- 验证路径与条件流转 ----------

function durationFor(catalog, test) {
  return catalog.config.sessionDurationMs?.[test] ?? catalog.config.defaultSessionMs ?? 6000;
}

function activeBookingCount(state, windowId) {
  return state.bookings.filter((b) => b.windowId === windowId && b.status === 'booked').length;
}

/**
 * 为一个缺失测试寻找“下个工位能否完成所缺验证”的具体路径。
 * constraints 可来自未关复验项（要求特定 recipe/bay/fixture/代次）。
 * horizonMs：必须在该时刻前完成（通常是下一不可逆工序的请求 deadline 或班末）。
 */
export function planVerification(state, catalog, test, constraints = {}, atMs = state.clockMs, horizonMs = null) {
  const wantedRecipe = constraints.requiredRecipe ?? null;
  const recipeIds = wantedRecipe
    ? [wantedRecipe].filter((rid) => catalog.profiles.recipes[rid]?.tests?.[test])
    : Object.entries(catalog.profiles.recipes)
      .filter(([, r]) => r.tests?.[test])
      .map(([rid]) => rid);

  const candidates = [];
  for (const recipeId of recipeIds) {
    const recipe = catalog.profiles.recipes[recipeId];
    let bays = recipe.fixtures ?? [];
    if (constraints.requiredBay) {
      if (!bays.includes(constraints.requiredBay)) continue;
      bays = [constraints.requiredBay];
    }
    for (const bay of bays) {
      const line = catalog.config.lines.find((l) => l.kind === 'rework' && l.bay === bay);
      const fixtures = (line?.equipment ?? []).map((e) => e.fixture).filter(Boolean);
      let fixture = constraints.requiredFixture ?? fixtures[0] ?? null;
      if (constraints.requiredFixture && fixtures.length && !fixtures.includes(constraints.requiredFixture)) continue;
      const durationMs = durationFor(catalog, test);
      const windows = catalog.windows
        .filter((w) => w.profile === recipeId && w.bay === bay)
        .sort((a, b) => a.startMs - b.startMs);

      if (windows.length === 0) {
        const sessionStartMs = atMs;
        const sessionEndMs = sessionStartMs + durationMs;
        const shiftEnd = catalog.config.shift?.windowMs?.[1] ?? Infinity;
        const horizon = horizonMs ?? shiftEnd;
        candidates.push({
          test, recipe: recipeId, bay, fixture,
          fixtureGeneration: constraints.requiredFixtureGeneration
            ? catalog.fixtureById.get(fixture)?.generation ?? constraints.requiredFixtureGeneration
            : catalog.fixtureById.get(fixture)?.generation ?? null,
          windowId: null,
          sessionStartMs, sessionEndMs, durationMs,
          feasible: sessionEndMs <= horizon && sessionEndMs <= shiftEnd,
          infeasibleReasons: [
            ...(sessionEndMs > horizon ? [`会话结束 ${sessionEndMs}ms 晚于期限 ${horizon}ms`] : []),
            ...(sessionEndMs > shiftEnd ? [`超出当班结束 ${shiftEnd}ms`] : []),
          ],
        });
        continue;
      }

      for (const w of windows) {
        const occupied = activeBookingCount(state, w.id) >= w.maxCars;
        const sessionStartMs = Math.max(w.startMs, atMs);
        const fitsWindow = sessionFitsWindow(sessionStartMs, durationMs, w.startMs, w.endMs);
        const sessionEndMs = sessionStartMs + durationMs;
        const horizon = horizonMs ?? catalog.config.shift?.windowMs?.[1] ?? Infinity;
        const feasible = fitsWindow && !occupied && sessionEndMs <= horizon;
        candidates.push({
          test, recipe: recipeId, bay, fixture,
          fixtureGeneration: catalog.fixtureById.get(fixture)?.generation ?? null,
          windowId: w.id, windowStartMs: w.startMs, windowEndMs: w.endMs,
          sessionStartMs, sessionEndMs, durationMs, capacityOccupied: occupied,
          feasible,
          infeasibleReasons: [
            ...(!fitsWindow ? [`会话 [${sessionStartMs},${sessionEndMs}) 放不下窗口 [${w.startMs},${w.endMs})`] : []),
            ...(occupied ? `窗口 ${w.id} 容量 ${w.maxCars} 已被预订` : []),
            ...(sessionEndMs > horizon ? [`会话结束 ${sessionEndMs}ms 晚于期限 ${horizon}ms`] : []),
          ],
        });
      }
    }
  }
  const feasiblePlans = candidates.filter((c) => c.feasible);
  // 优先满足复验的硬性 profile 约束，其次可取最早结束的可行计划
  feasiblePlans.sort((a, b) => a.sessionEndMs - b.sessionEndMs);
  return { test, candidates, plan: feasiblePlans[0] ?? null };
}

/** 车辆在某工序上的期限：该工序或其后续不可逆工序的 line-request latestMs 最小值。 */
export function horizonForOperation(state, catalog, vehicleId, operation) {
  const mainLine = catalog.config.lines.find((l) => l.id === 'main-line');
  const order = mainLine?.routeOrder ?? Object.keys(catalog.profiles.routes);
  const idx = order.indexOf(operation);
  const scopeOps = idx === -1 ? [operation] : order.slice(idx);
  const deadlines = state.lineRequests
    .filter((r) => r.vehicleId === vehicleId && scopeOps.includes(r.operation))
    .map((r) => r.latestMs)
    .filter((n) => Number.isSafeInteger(n));
  const shiftEnd = catalog.config.shift?.windowMs?.[1] ?? null;
  const horizon = deadlines.length ? Math.min(...deadlines) : shiftEnd;
  return { horizonMs: horizon, sources: deadlines };
}

/**
 * 条件流转可行性：目标工序必须可逆；所缺测试必须能在到达下一不可逆工序前，
 * 由具备兼容配方/夹具窗口的工位补完。
 */
export function checkConditionalFlow(state, catalog, vehicleId, operation, atMs = state.clockMs) {
  const evaluation = evaluateOperation(state, catalog, vehicleId, operation, atMs);
  const reasons = [];
  if (evaluation.reversible === false) {
    reasons.push(`工序 ${operation} 不可逆：条件流转不得越过不可逆工序，缺证据时只能留线边等待或先补验证`);
  }
  const { horizonMs, sources } = horizonForOperation(state, catalog, vehicleId, operation);
  const nextIrreversible = evaluation.nextIrreversible;
  const forbiddenOperations = nextIrreversible
    ? [nextIrreversible, ...(nextIrreversible === 'cockpit-seal' ? ['ship'] : [])]
    : Object.entries(catalog.profiles.routes).filter(([, r]) => r.reversible === false).map(([op]) => op);
  if (evaluation.ready) {
    return {
      allowed: false, alreadyReady: true, operation, reversible: evaluation.reversible,
      atMs, horizonMs, horizonSources: sources, missingTests: [], plans: [],
      nextIrreversible, forbiddenOperations,
      reasons: ['所需证据已齐全，应直接办理正常放行'], evaluation,
    };
  }
  const plans = [];
  for (const t of evaluation.tests.filter((x) => x.status === 'blocked')) {
    const item = t.openItems[0];
    const constraints = item ? {
      requiredRecipe: item.requiredRecipe,
      requiredBay: item.requiredBay,
      requiredFixture: item.requiredFixture,
      requiredFixtureGeneration: item.requiredFixtureGeneration,
    } : {};
    const planned = planVerification(state, catalog, t.test, constraints, atMs, horizonMs);
    plans.push(planned);
    if (!planned.plan) {
      reasons.push(`测试 ${t.test} 在期限 ${horizonMs}ms 内没有可完成复验的兼容工位/夹具窗口`);
    }
  }
  return {
    allowed: reasons.length === 0 && evaluation.reversible !== false,
    operation,
    reversible: evaluation.reversible,
    atMs,
    horizonMs,
    horizonSources: sources,
    missingTests: evaluation.tests.filter((t) => t.status === 'blocked').map((t) => t.test),
    plans,
    nextIrreversible,
    forbiddenOperations,
    reasons,
    evaluation,
  };
}

// ---------- 夹具窗口与争用 ----------

export function windowsView(state, catalog, atMs = state.clockMs) {
  return catalog.windows.map((w) => {
    const bookings = state.bookings.filter((b) => b.windowId === w.id);
    const active = bookings.filter((b) => b.status === 'booked');
    return {
      ...w,
      atMs,
      phase: atMs < w.startMs ? 'upcoming' : atMs >= w.endMs ? 'closed' : 'open',
      bookedCount: active.length,
      remainingCapacity: Math.max(0, w.maxCars - active.length),
      bookings: bookings.map((b) => ({ id: b.id, vehicleId: b.vehicleId, startMs: b.startMs, endMs: b.endMs, tests: b.tests })),
    };
  });
}

function groupedOpenNeeds(state, catalog, vehicleId) {
  const items = openItemsForVehicle(state, vehicleId);
  const groups = new Map();
  for (const item of items) {
    const key = `${item.requiredRecipe ?? '*'}|${item.requiredBay ?? '*'}|${item.requiredFixture ?? '*'}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        requiredRecipe: item.requiredRecipe ?? null,
        requiredBay: item.requiredBay ?? null,
        requiredFixture: item.requiredFixture ?? null,
        requiredFixtureGeneration: item.requiredFixtureGeneration ?? null,
        tests: [],
        items: [],
      });
    }
    const g = groups.get(key);
    if (!g.tests.includes(item.test)) g.tests.push(item.test);
    g.items.push(item.id);
  }
  return [...groups.values()];
}

function deadlineMapForVehicle(state, vehicleId) {
  const map = new Map();
  for (const req of state.lineRequests.filter((r) => r.vehicleId === vehicleId)) {
    map.set(req.operation, req.latestMs);
  }
  return map;
}

/**
 * 两辆返工车争用唯一兼容夹具窗口的分析。
 * 输出每辆车的窗口可行性、等待 vs 条件流转选项，以及两种分配的后果，
 * 供排产员决策并记录；系统不替人放行，只把代价算清。
 */
export function analyzeContention(state, catalog, vehicleA, vehicleB, atMs = state.clockMs) {
  const vehicles = [vehicleA, vehicleB].map((vehicleId) => {
    const vehicle = state.vehicles[vehicleId];
    if (!vehicle) throw new DomainError('UNKNOWN_VEHICLE', `未知车辆：${vehicleId}`);
    const requestDeadlineByOp = deadlineMapForVehicle(state, vehicleId);
    const deadlineByTest = new Map();
    for (const [op, latestMs] of requestDeadlineByOp) {
      for (const test of catalog.profiles.routes[op]?.needs ?? []) {
        const prev = deadlineByTest.get(test);
        if (prev === undefined || latestMs < prev) deadlineByTest.set(test, latestMs);
      }
    }

    const groups = groupedOpenNeeds(state, catalog, vehicleId);
    const groupOptions = groups.map((g) => {
      const durationMs = g.tests.reduce((sum, t) => sum + durationFor(catalog, t), 0);
      const deadlineMs = Math.min(...g.tests.map((t) => deadlineByTest.get(t) ?? Infinity));
      const horizon = Number.isFinite(deadlineMs) ? deadlineMs : catalog.config.shift?.windowMs?.[1] ?? null;
      const windowOptions = catalog.windows
        .filter((w) => (!g.requiredRecipe || w.profile === g.requiredRecipe)
          && (!g.requiredBay || w.bay === g.requiredBay))
        .map((w) => {
          const occupied = activeBookingCount(state, w.id) >= w.maxCars;
          const startMs = Math.max(w.startMs, atMs);
          const endMs = startMs + durationMs;
          const fits = sessionFitsWindow(startMs, durationMs, w.startMs, w.endMs) && !occupied;
          const deadlineFeasible = horizon === null ? null : endMs <= horizon;
          return {
            windowId: w.id, bay: w.bay, profile: w.profile,
            windowStartMs: w.startMs, windowEndMs: w.endMs,
            sessionStartMs: startMs, sessionEndMs: endMs, durationMs,
            capacityOccupied: occupied, fitsWindow: fits,
            deadlineMs: Number.isFinite(deadlineMs) ? deadlineMs : null,
            deadlineFeasible,
            feasible: fits && deadlineFeasible !== false,
          };
        });
      return { group: g, durationMs, deadlineMs: Number.isFinite(deadlineMs) ? deadlineMs : null, windowOptions };
    });

    // 条件流转选项：所有可逆工序的条件可行性
    const conditionalOptions = Object.entries(catalog.profiles.routes)
      .filter(([, r]) => r.reversible !== false)
      .map(([op]) => {
        const check = checkConditionalFlow(state, catalog, vehicleId, op, atMs);
        return {
          operation: op,
          allowed: check.allowed,
          alreadyReady: check.alreadyReady === true,
          horizonMs: check.horizonMs,
          missingTests: check.missingTests,
          plans: check.plans.map((p) => ({ test: p.test, plan: p.plan })),
          forbiddenOperations: check.forbiddenOperations,
          reasons: check.reasons,
        };
      });

    return {
      vehicleId,
      plantOrder: vehicle.plantOrder ?? null,
      location: vehicle.location ?? null,
      openItemCount: openItemsForVehicle(state, vehicleId).length,
      groups: groupOptions,
      conditionalOptions,
      lineRequests: state.lineRequests.filter((r) => r.vehicleId === vehicleId),
    };
  });

  // 枚举两辆车到窗口的分配（每车选一个可行窗口；窗口容量 maxCars=1 时不可重复）
  const assignments = [];
  const [a, b] = vehicles;
  const aChoices = a.groups.flatMap((g) => g.windowOptions.map((w) => ({ vehicle: a.vehicleId, groupKey: g.group.key, window: w })));
  const bChoices = b.groups.flatMap((g) => g.windowOptions.map((w) => ({ vehicle: b.vehicleId, groupKey: g.group.key, window: w })));
  for (const ca of aChoices) {
    for (const cb of bChoices) {
      const sameWindow = ca.window.windowId === cb.window.windowId;
      const deadlineMisses = [ca, cb].filter((c) => c.window.deadlineFeasible === false).length;
      const infeasible = [ca, cb].filter((c) => !c.window.feasible).length;
      assignments.push({
        id: `${ca.window.windowId}->${ca.vehicle};${cb.window.windowId}->${cb.vehicle}`,
        allocations: [
          { vehicleId: ca.vehicle, windowId: ca.window.windowId, sessionEndMs: ca.window.sessionEndMs, deadlineMs: ca.window.deadlineMs, deadlineFeasible: ca.window.deadlineFeasible, feasible: ca.window.feasible },
          { vehicleId: cb.vehicle, windowId: cb.window.windowId, sessionEndMs: cb.window.sessionEndMs, deadlineMs: cb.window.deadlineMs, deadlineFeasible: cb.window.deadlineFeasible, feasible: cb.window.feasible },
        ],
        sameWindowConflict: sameWindow,
        deadlineMissCount: deadlineMisses,
        infeasibleCount: infeasible + (sameWindow ? 1 : 0),
        consequence: buildConsequence(ca, cb, sameWindow),
      });
    }
  }
  assignments.sort((x, y) => x.infeasibleCount - y.infeasibleCount || x.deadlineMissCount - y.deadlineMissCount);
  const recommended = assignments[0] ?? null;

  return {
    atMs,
    vehicles,
    windows: windowsView(state, catalog, atMs),
    assignments,
    recommended,
    decisionHint: recommended
      ? '按代价最小分配窗口；排产员可在记录决策时改选，但最终交车仍以现装部件完整通过证据为硬门。'
      : '两辆车上没有可匹配的复验窗口，请先发起复验或调整窗口档案。',
  };
}

function buildConsequence(ca, cb, sameWindow) {
  const parts = [];
  for (const [label, c] of [['A', ca], ['B', cb]]) {
    const w = c.window;
    if (w.deadlineFeasible === false) {
      parts.push(`${c.vehicle} 用 ${w.windowId} 会话结束 ${w.sessionEndMs}ms 晚于其工序期限 ${w.deadlineMs}ms（留线边等该窗口会误期）`);
    } else if (!w.feasible) {
      parts.push(`${c.vehicle} 无法排入 ${w.windowId}（${w.infeasibleReasons?.join('；') ?? '容量/区间不满足'}）`);
    } else {
      parts.push(`${c.vehicle} 可在 ${w.windowId} 完成（会话至 ${w.sessionEndMs}ms${w.deadlineMs != null ? `，期限 ${w.deadlineMs}ms` : '，无硬期限'}）`);
    }
  }
  if (sameWindow) parts.push('两车友用同一 maxCars=1 窗口，构成容量冲突，不能同时预订');
  return parts.join('；');
}

// ---------- 当班可排线条 ----------

export function linesForVehicle(state, catalog, vehicleId, atMs = state.clockMs) {
  const vehicle = state.vehicles[vehicleId];
  if (!vehicle) throw new DomainError('UNKNOWN_VEHICLE', `未知车辆：${vehicleId}`);
  const shift = catalog.config.shift ?? { windowMs: [0, Infinity], label: '当班' };
  const shiftOpen = atMs >= shift.windowMs[0] && atMs <= shift.windowMs[1];
  const openItems = openItemsForVehicle(state, vehicleId);

  const lines = catalog.config.lines.map((line) => {
    if (line.kind === 'main') {
      const stations = (line.stations ?? []).map((st) => {
        const evaluation = evaluateOperation(state, catalog, vehicleId, st.operation, atMs);
        return {
          stationId: st.id,
          name: st.name,
          operation: st.operation,
          irreversible: st.irreversible === true || catalog.profiles.routes[st.operation]?.reversible === false,
          evaluation: publicEvaluation(evaluation),
        };
      });
      const readyOps = stations.filter((s) => s.evaluation.ready).map((s) => s.operation);
      return {
        id: line.id, name: line.name, kind: line.kind,
        availableThisShift: shiftOpen,
        stations,
        readyOperations: readyOps,
        summary: readyOps.length ? `当前可办理：${readyOps.join('、')}` : '暂无证据齐全的工序',
      };
    }
    const recipeCaps = (line.recipes ?? []).map((rid) => ({
      recipe: rid,
      tests: Object.keys(catalog.profiles.recipes[rid]?.tests ?? {}),
      fixtures: catalog.profiles.recipes[rid]?.fixtures ?? [],
    }));
    const matchableItems = openItems.filter((i) =>
      (!i.requiredRecipe || (line.recipes ?? []).includes(i.requiredRecipe))
      && (!i.requiredBay || i.requiredBay === line.bay));
    const windows = catalog.windows
      .filter((w) => w.bay === line.bay && (line.recipes ?? []).includes(w.profile))
      .map((w) => {
        const bookings = state.bookings.filter((b) => b.windowId === w.id && b.status === 'booked');
        return { ...w, bookedCount: bookings.length, remainingCapacity: Math.max(0, w.maxCars - bookings.length) };
      });
    return {
      id: line.id, name: line.name, kind: line.kind, bay: line.bay,
      availableThisShift: shiftOpen,
      equipment: line.equipment ?? [],
      capabilities: recipeCaps,
      matchableOpenItems: matchableItems.map(serializeItem),
      windows,
      summary: matchableItems.length
        ? `可承接 ${matchableItems.map((i) => i.test).join('、')} 复验${windows.length ? `；窗口 ${windows.map((w) => `${w.id} 余 ${w.remainingCapacity}`).join('，')}` : '；工位随到随测'}`
        : '当前没有指向本线的未关复验',
    };
  });

  const recommendations = [];
  const main = lines.find((l) => l.id === 'main-line');
  for (const st of main?.stations ?? []) {
    if (st.evaluation.ready) recommendations.push({ lineId: 'main-line', operation: st.operation, reason: '所需测试均有现装部件的当前通过证据' });
  }
  for (const line of lines.filter((l) => l.kind === 'rework')) {
    if (line.matchableOpenItems?.length) {
      const hasWindowRoom = line.windows.every((w) => w.remainingCapacity > 0) && line.windows.length >= 0;
      const urgentWindow = line.windows.find((w) => w.remainingCapacity > 0 && atMs < w.endMs);
      recommendations.push({
        lineId: line.id,
        reason: `有未关复验 ${line.matchableOpenItems.map((i) => i.test).join('、')} 与本线配方/夹具匹配`
          + (urgentWindow ? `；最近可用窗口 ${urgentWindow.id} [${urgentWindow.startMs},${urgentWindow.endMs})` : '；无窗口约束可即时排测'),
        windowId: urgentWindow?.id ?? null,
        room: hasWindowRoom,
      });
    }
  }

  return { vehicleId, atMs, shift, shiftOpen, currentLocation: vehicle.location ?? null, lines, recommendations };
}

function publicEvaluation(evaluation) {
  return {
    operation: evaluation.operation,
    ready: evaluation.ready,
    reversible: evaluation.reversible,
    needs: evaluation.needs,
    nextIrreversible: evaluation.nextIrreversible,
    tests: evaluation.tests.map((t) => ({
      test: t.test, status: t.status,
      evidence: t.evidence,
      blockers: t.blockers,
      openItems: t.openItems,
    })),
    blockers: evaluation.blockers,
  };
}

// ---------- 车辆完整档案（返工员扫码后一屏查清） ----------

export function buildDossier(state, catalog, vehicleId, atMs = state.clockMs) {
  const vehicle = state.vehicles[vehicleId];
  if (!vehicle) throw new DomainError('UNKNOWN_VEHICLE', `未知车辆：${vehicleId}`);
  const assessed = assessVehicleResults(state, catalog, vehicleId);
  const releases = state.releases.filter((r) => r.vehicleId === vehicleId)
    .map((r) => ({ ...r, derivedStatus: releaseDerivedStatus(r, state) }));
  const bookings = state.bookings.filter((b) => b.vehicleId === vehicleId);
  const decisions = state.decisions.filter((d) => d.vehicleId === vehicleId);
  const reverifications = state.reverifications
    .filter((b) => b.vehicleId === vehicleId)
    .map((b) => ({ ...b, items: b.items.map(serializeItem) }));
  const operations = (catalog.config.lines.find((l) => l.id === 'main-line')?.routeOrder
    ?? Object.keys(catalog.profiles.routes))
    .map((op) => {
      const evaluation = evaluateOperation(state, catalog, vehicleId, op, atMs);
      return { operation: op, route: catalog.profiles.routes[op], placement: catalog.stationByOperation.get(op) ?? null, evaluation: publicEvaluation(evaluation) };
    });
  return {
    vehicle: {
      id: vehicle.id,
      plantOrder: vehicle.plantOrder ?? null,
      registeredAtMs: vehicle.registeredAtMs ?? 0,
      location: vehicle.location ?? null,
      currentGeneration: vehicle.currentGeneration ?? null,
      mounts: Object.entries(vehicle.mounts ?? {}).map(([slot, m]) => ({ slot, ...m })),
      mountHistory: vehicle.mountHistory ?? [],
    },
    openReverifications: reverifications.flatMap((b) => b.items.filter((i) => i.status === 'open').map((i) => ({ ...i, batchReason: b.reason, batchSource: b.source, openedAtMs: b.openedAtMs }))),
    reverifications,
    evidence: assessed.map(({ result, assessment }) => ({
      id: result.id,
      deliveryId: result.deliveryId ?? null,
      frameKey: result.frameKey ?? null,
      test: result.test,
      recipe: result.recipe,
      result: result.result,
      bay: result.bay ?? null,
      fixture: result.fixture ?? null,
      fixtureGeneration: result.fixtureGeneration ?? null,
      observedAtMs: result.observedAtMs,
      observedRange: assessment.interval,
      receivedAtMs: result.receivedAtMs ?? null,
      parts: result.parts,
      mountGeneration: result.mountGeneration ?? null,
      assessment: { verdict: assessment.verdict, reasons: assessment.reasons, identity: assessment.identity, applicationBasis: assessment.applicationBasis },
    })),
    lineRequests: state.lineRequests.filter((r) => r.vehicleId === vehicleId),
    operations,
    releases,
    bookings,
    decisions,
    lines: linesForVehicle(state, catalog, vehicleId, atMs),
  };
}

/** 条件放行在证据补齐后的派生状态（记录本身保留，不篡改历史）。 */
export function releaseDerivedStatus(release, state) {
  if (release.status === 'revoked') return 'revoked';
  if (release.kind === 'conditional') {
    const missing = release.conditions ?? [];
    const satisfied = missing.every((cond) => {
      const items = openItemsForVehicle(state, release.vehicleId, cond.test)
        .filter((i) => i.requiredRecipe === (cond.requiredRecipe ?? i.requiredRecipe));
      return items.length === 0;
    });
    return satisfied ? 'conditions-satisfied' : 'condition-active';
  }
  return 'active';
}
