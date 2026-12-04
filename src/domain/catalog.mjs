import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function defaultPaths() {
  return {
    profiles: process.env.WORKSHOP_PROFILES || path.join(REPO_ROOT, 'fixtures', 'profiles.json'),
    config: process.env.WORKSHOP_CONFIG || path.join(REPO_ROOT, 'config', 'workshop.json'),
    capture: process.env.WORKSHOP_CAPTURE || path.join(REPO_ROOT, 'fixtures', 'capture.ndjson'),
    data: process.env.WORKSHOP_DATA || path.join(REPO_ROOT, 'data', 'workshop.json'),
  };
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * 合并“公开验收档案”（fixtures/profiles.json：车辆初始装车、工序需求、
 * 配方覆盖范围与兼容工位、夹具窗口）与“本地运营配置”（线条、扫码、
 * 夹具代次登记、换件复验规则、工时）。
 */
export function loadCatalog(paths = {}) {
  const p = { ...defaultPaths(), ...paths };
  const profiles = readJson(p.profiles);
  const config = readJson(p.config);

  if (!profiles?.routes || !profiles?.recipes || !profiles?.vehicles) {
    throw new Error('profiles.json 缺少 routes/recipes/vehicles');
  }

  // 夹具窗口补稳定 id
  const windows = (profiles.fixtureWindows ?? []).map((w, i) => ({
    id: w.id ?? `FW-${String(i + 1).padStart(2, '0')}`,
    bay: w.bay,
    profile: w.profile,
    startMs: w.window[0],
    endMs: w.window[1],
    maxCars: w.maxCars ?? 1,
    index: i,
  }));

  const fixtureById = new Map((config.fixtures ?? []).map(f => [f.id, f]));
  const lineById = new Map((config.lines ?? []).map(l => [l.id, l]));
  const stationByOperation = new Map();
  for (const [op, placement] of Object.entries(config.operationPlacement ?? {})) {
    stationByOperation.set(op, placement);
  }

  // bay#boot -> 设备/夹具登记
  const equipmentIndex = new Map();
  for (const line of config.lines ?? []) {
    for (const eq of line.equipment ?? []) {
      equipmentIndex.set(`${line.bay ?? ''}#${eq.boot}`, { ...eq, lineId: line.id, bay: line.bay });
      if (eq.fixture) {
        equipmentIndex.set(`fixture:${eq.fixture}`, { ...eq, lineId: line.id, bay: line.bay });
      }
    }
  }

  // 测试 -> 覆盖位置（跨所有配方的并集，保留配方出处）
  const testCoverage = new Map();
  for (const [recipeId, recipe] of Object.entries(profiles.recipes)) {
    for (const [test, slots] of Object.entries(recipe.tests ?? {})) {
      if (!testCoverage.has(test)) testCoverage.set(test, []);
      testCoverage.get(test).push({ recipe: recipeId, slots: [...slots] });
    }
  }

  // 位置 -> 会被该位置换件影响的测试
  const testsBySlot = new Map();
  for (const [test, coverages] of testCoverage) {
    for (const { slots } of coverages) {
      for (const slot of slots) {
        if (!testsBySlot.has(slot)) testsBySlot.set(slot, new Set());
        testsBySlot.get(slot).add(test);
      }
    }
  }

  // 测试 -> 需要它的工序
  const operationsByTest = new Map();
  for (const [op, route] of Object.entries(profiles.routes)) {
    for (const test of route.needs ?? []) {
      if (!operationsByTest.has(test)) operationsByTest.set(test, []);
      operationsByTest.get(test).push(op);
    }
  }

  const scanIndex = new Map();
  for (const [code, target] of Object.entries(config.scanCodes ?? {})) {
    scanIndex.set(code.trim().toUpperCase(), target);
  }
  // 车辆 id 自身也可扫码
  for (const vehicleId of Object.keys(profiles.vehicles)) {
    scanIndex.set(vehicleId.toUpperCase(), `vehicle:${vehicleId}`);
  }

  return {
    paths: p,
    profiles,
    config,
    windows,
    fixtureById,
    lineById,
    stationByOperation,
    equipmentIndex,
    testCoverage,
    testsBySlot,
    operationsByTest,
    scanIndex,
  };
}

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
    if (Error.captureStackTrace) Error.captureStackTrace(this, DomainError);
  }
}

/** 解析扫码内容：支持 QR 前缀、URL、纯车号、工位码。 */
export function resolveScanCode(rawCode, catalog) {
  if (typeof rawCode !== 'string' || !rawCode.trim()) {
    throw new DomainError('SCAN_EMPTY', '扫码内容为空');
  }
  let code = rawCode.trim();
  const urlMatch = code.match(/\/(?:scan|v|vehicle)\/([^/?#]+)/i);
  if (urlMatch) code = urlMatch[1];
  code = code.replace(/^QR:/i, '').replace(/^VEH:/i, '');
  const hit = catalog.scanIndex.get(code.toUpperCase());
  if (hit) {
    if (hit.startsWith('vehicle:')) return { kind: 'vehicle', id: hit.slice('vehicle:'.length) };
    if (hit.startsWith('station:')) return { kind: 'station', id: hit.slice('station:'.length) };
    // config.scanCodes 的值直接写车号或 bay 号
    if (/^car-/i.test(hit)) return { kind: 'vehicle', id: hit.toLowerCase() };
    if (/^bay-/i.test(hit)) return { kind: 'station', id: hit.toLowerCase() };
    return { kind: 'vehicle', id: hit };
  }
  // 形如 car-xx 的未知车：允许登记
  if (/^car-[a-z0-9_-]+$/i.test(code)) return { kind: 'unknown-vehicle', id: code.toLowerCase() };
  if (/^bay-[a-z0-9-]+$/i.test(code)) return { kind: 'station', id: code.toLowerCase() };
  throw new DomainError('SCAN_UNKNOWN', `无法识别的扫码内容：${rawCode}`, { code: rawCode });
}
