import { normalizeInterval, formatInterval } from './time.mjs';

/**
 * 证据判定（系统最关键的规则）。
 *
 * 一条 test-finished 是“测试当时装车身份”的快照：payload.parts 是该测试
 * 实际覆盖的各位置部件号，mountGeneration 是当时的整车重装代次。
 * 迟到回执永远按它自己的快照解释，绝不按当前工单倒推成“新件已过站”。
 *
 * 一条结果能证明“当前装车”，当且仅当：
 *  1. result === 'pass'；
 *  2. 配方在公开档案中存在，且该配方的 tests[test] 给出了覆盖位置范围；
 *  3. 覆盖范围内每个位置，快照记录的部件号 === 当前实际装车部件号
 *     （整车代次标签不同但被覆盖部件序列号未变，仍然有效——例如只换了线束，
 *     audio-self 只覆盖 audio，audio-b 未换，g1 的音频自检仍证明当前 g2）；
 *  4. 配方-工位兼容（recipes[recipe].fixtures），且夹具/夹具代次与
 *     recipe-applied 任期或设备登记一致；观测区间落在配方实际应用之后
 *     （配方签发与夹具应用可以有时间差，签发不等于应用）。
 *
 * 判定结论保留全部原因，供历史解释；只有 verdict === 'current-pass' 的
 * 结果可以参与当前工序放行或关闭带对应 profile 约束的复验。
 */

export const VERDICTS = {
  CURRENT_PASS: 'current-pass',          // 可证明当前装车
  FAILED: 'failed',                      // 测试未通过
  UNKNOWN_RECIPE: 'unknown-recipe',      // 配方不在公开档案
  UNKNOWN_SCOPE: 'unknown-scope',        // 该配方未公开此测试的覆盖范围
  STALE_MOUNT: 'stale-mount',            // 覆盖位置含已更换/拆下部件（迟到回执陷阱）
  PROFILE_TIME: 'profile-time',          // 观测时配方尚未在夹具上实际应用
  FIXTURE_STALE: 'fixture-stale',        // 旧夹具/旧夹具代次或已退役夹具
  PROFILE_INCOMPATIBLE: 'profile-incompatible', // 配方与上报工位/夹具不兼容
  INTERVAL_INVALID: 'interval-invalid',
};

function ok(verdict, extra = {}) {
  return { verdict, blocking: verdict !== VERDICTS.CURRENT_PASS && verdict !== VERDICTS.FAILED
    ? true : false, reasons: extra.reasons ?? [], ...extra };
}

/**
 * @param {object} result 结果记录（App 存储形态）
 * @param {object} ctx { vehicle, catalog, appliedTenures: Array }
 */
export function assessResult(result, ctx) {
  const { vehicle, catalog } = ctx;
  const reasons = [];
  const add = (code, message, detail = {}) => reasons.push({ code, message, ...detail });

  let interval;
  try {
    interval = normalizeInterval(result.observationRange ?? result.range, result.observedAtMs);
  } catch (error) {
    return {
      verdict: VERDICTS.INTERVAL_INVALID,
      reasons: [{ code: 'bad-interval', message: error.message }],
      interval: null,
      identity: [],
      scopeSlots: [],
    };
  }

  if (result.result !== 'pass') {
    add('test-failed', `测试结果为 ${result.result}，不构成通过证据`);
    return { verdict: VERDICTS.FAILED, reasons, interval, identity: [], scopeSlots: [] };
  }

  const recipe = catalog.profiles.recipes[result.recipe];
  if (!recipe) {
    add('unknown-recipe', `配方 ${result.recipe} 不在公开配方档案中，只能作历史记录`);
    return { verdict: VERDICTS.UNKNOWN_RECIPE, reasons, interval, identity: [], scopeSlots: [] };
  }

  const scopeSlots = recipe.tests?.[result.test];
  if (!Array.isArray(scopeSlots)) {
    add('unknown-scope', `配方 ${result.recipe} 未公开测试 ${result.test} 的验收覆盖范围`);
    return { verdict: VERDICTS.UNKNOWN_SCOPE, reasons, interval, identity: [], scopeSlots: [] };
  }

  // ---- 身份轴：覆盖位置的快照部件 vs 当前装车事实 ----
  const identity = scopeSlots.map((slot) => {
    const recorded = result.parts?.[slot] ?? null;
    const currentMount = vehicle?.mounts?.[slot] ?? null;
    const current = currentMount?.serial ?? null;
    const match = recorded !== null && recorded !== undefined && recorded === current;
    if (!match) {
      add('slot-mismatch',
        `覆盖位置 ${slot}：测试快照记录 ${recorded ?? '缺失'}，当前装车 ${current ?? '空'}`,
        { slot, recorded, current });
    }
    return { slot, recorded, current, match };
  });
  const identityOk = identity.every((item) => item.match);

  // ---- 工位/配方兼容轴 ----
  const bay = result.bay ?? null;
  let bayCompatible = true;
  if (bay && Array.isArray(recipe.fixtures) && recipe.fixtures.length > 0) {
    bayCompatible = recipe.fixtures.includes(bay);
    if (!bayCompatible) {
      add('bay-incompatible', `配方 ${result.recipe} 的兼容工位为 ${recipe.fixtures.join('、')}，上报工位 ${bay} 不在其列`,
        { bay, allowedBays: recipe.fixtures });
    }
  }

  // ---- 夹具/夹具代次轴 ----
  let fixtureVerdict = null;
  const fixtureId = result.fixture ?? null;
  const fixtureReg = fixtureId ? catalog.fixtureById.get(fixtureId) : null;
  if (fixtureReg) {
    if (fixtureReg.retiredAtMs != null && interval.startMs >= fixtureReg.retiredAtMs) {
      fixtureVerdict = VERDICTS.FIXTURE_STALE;
      add('fixture-retired', `夹具 ${fixtureId}（${fixtureReg.generation}）已于 ${fixtureReg.retiredAtMs}ms 退役，观测区间 ${formatInterval(interval)} 使用旧夹具，不能关闭新复验`,
        { fixture: fixtureId, generation: fixtureReg.generation, retiredAtMs: fixtureReg.retiredAtMs });
    } else if (result.fixtureGeneration && fixtureReg.generation && result.fixtureGeneration !== fixtureReg.generation) {
      fixtureVerdict = VERDICTS.FIXTURE_STALE;
      add('fixture-generation-stale',
        `结果夹具代次 ${result.fixtureGeneration} 与当前登记代次 ${fixtureReg.generation} 不符（${fixtureId}），属旧夹具代次结果`,
        { fixture: fixtureId, recordedGeneration: result.fixtureGeneration, currentGeneration: fixtureReg.generation });
    } else if (Array.isArray(fixtureReg.compatibleRecipes) && !fixtureReg.compatibleRecipes.includes(result.recipe)) {
      add('fixture-recipe-incompatible', `夹具 ${fixtureId} 登记兼容配方 ${fixtureReg.compatibleRecipes.join('、')}，与 ${result.recipe} 不符`);
      bayCompatible = false;
    }
  }

  // ---- 配方应用任期轴（签发与应用的时间差） ----
  let timeOk = true;
  let applicationBasis = 'published-scope';
  const tenures = ctx.appliedTenures ?? [];
  const matchingApplies = tenures.filter((t) =>
    t.recipe === result.recipe
    && (!fixtureId || !t.fixture || t.fixture === fixtureId)
    && (!bay || !t.bay || t.bay === bay));
  if (matchingApplies.length > 0) {
    applicationBasis = 'recipe-applied-event';
    const applicable = matchingApplies
      .filter((t) => t.startMs <= interval.startMs)
      .sort((a, b) => b.startMs - a.startMs)[0];
    if (!applicable) {
      timeOk = false;
      const earliestApply = matchingApplies.sort((a, b) => a.startMs - b.startMs)[0];
      add('recipe-not-applied',
        `观测区间 ${formatInterval(interval)} 早于配方 ${result.recipe} 在${fixtureId ? `夹具 ${fixtureId}` : `工位 ${bay ?? ''}`} 的实际应用时刻 ${earliestApply.startMs}ms（签发不等于应用，缓存回执不得据此认过站）`,
        { observationStartMs: interval.startMs, appliedAtMs: earliestApply.startMs });
    } else {
      add('application-tenure', `配方应用任期 ${applicable.startMs}ms 起覆盖观测区间`, {
        appliedAtMs: applicable.startMs,
      });
      // 任期说明性原因不影响判定；从 reasons 中保留但标记 info
      reasons[reasons.length - 1].severity = 'info';
    }
  }

  // ---- 汇总判定（阻塞原因按安全优先级） ----
  if (fixtureVerdict === VERDICTS.FIXTURE_STALE) {
    return { verdict: VERDICTS.FIXTURE_STALE, reasons, interval, identity, scopeSlots, applicationBasis, timeOk, bayCompatible };
  }
  if (!bayCompatible) {
    return { verdict: VERDICTS.PROFILE_INCOMPATIBLE, reasons, interval, identity, scopeSlots, applicationBasis, timeOk, bayCompatible };
  }
  if (!timeOk) {
    return { verdict: VERDICTS.PROFILE_TIME, reasons, interval, identity, scopeSlots, applicationBasis, timeOk, bayCompatible };
  }
  if (!identityOk) {
    return { verdict: VERDICTS.STALE_MOUNT, reasons, interval, identity, scopeSlots, applicationBasis, timeOk, bayCompatible };
  }

  return {
    verdict: VERDICTS.CURRENT_PASS,
    reasons,
    interval,
    identity,
    scopeSlots,
    applicationBasis,
    timeOk,
    bayCompatible,
  };
}

/**
 * 结果是否满足某个未关复验项的关联范围与 profile 约束。
 * 复验项可以要求特定配方/工位/夹具/夹具代次（换件规则或质量发起时指定）。
 */
export function matchesReverificationItem(result, assessment, item) {
  if (assessment.verdict !== VERDICTS.CURRENT_PASS) return false;
  if (item.test !== result.test) return false;
  if (item.requiredRecipe && result.recipe !== item.requiredRecipe) return false;
  if (item.requiredBay && result.bay !== item.requiredBay) return false;
  if (item.requiredFixture && result.fixture !== item.requiredFixture) return false;
  if (item.requiredFixtureGeneration) {
    const gen = result.fixtureGeneration ?? null;
    if (gen !== item.requiredFixtureGeneration) return false;
  }
  // 复验关联的覆盖位置必须全部与当前装车一致（assessment 已按配方范围校验，
  // 这里再按复验声明的 scopeSlots 兜底）。
  const bySlot = new Map(assessment.identity.map((i) => [i.slot, i]));
  for (const slot of item.scopeSlots ?? []) {
    const check = bySlot.get(slot);
    if (!check || !check.match) return false;
  }
  return true;
}

/** 给人看的判定短语。 */
export function verdictLabel(verdict) {
  return {
    [VERDICTS.CURRENT_PASS]: '当前装车通过',
    [VERDICTS.FAILED]: '测试失败',
    [VERDICTS.UNKNOWN_RECIPE]: '配方未登记',
    [VERDICTS.UNKNOWN_SCOPE]: '范围未公开',
    [VERDICTS.STALE_MOUNT]: '对应旧装车（部件已换）',
    [VERDICTS.PROFILE_TIME]: '观测时配方未应用',
    [VERDICTS.FIXTURE_STALE]: '旧夹具代次',
    [VERDICTS.PROFILE_INCOMPATIBLE]: '配方/工位不兼容',
    [VERDICTS.INTERVAL_INVALID]: '区间无效',
  }[verdict] ?? verdict;
}
