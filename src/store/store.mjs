import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';

/**
 * 极简 JSON 台账存储：整个工坊状态保存在一个文件里，每次命令后原子落盘。
 * 状态内 events 是只增的审计/领域事件流；其余集合是可投影的当前台账。
 * 本地单机、零依赖，满足工位设备/质量/排产同机运行。
 */
export class JsonStore {
  constructor(file) {
    this.file = file;
    this.state = null;
    this.isFresh = !existsSync(file);
  }

  static open(file) {
    const store = new JsonStore(file);
    if (existsSync(file)) {
      try {
        store.state = JSON.parse(readFileSync(file, 'utf8'));
      } catch (error) {
        throw new Error(`工坊台账 ${file} 已损坏：${error.message}`);
      }
      store.state = migrate(store.state);
    } else {
      mkdirSync(path.dirname(file), { recursive: true });
      store.state = freshState();
      store.save();
      store.isFresh = true;
    }
    return store;
  }

  save() {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.file);
  }

  reset() {
    rmSync(this.file, { force: true });
    this.state = freshState();
    this.isFresh = true;
    this.save();
  }
}

function freshState() {
  return {
    schemaVersion: 1,
    clockMs: 0,
    seq: { event: 0, result: 0, rv: 0, item: 0, release: 0, booking: 0, decision: 0, vehicle: 0 },
    vehicles: {},
    events: [],
    deliveries: {},
    lineRequests: [],
    recipeLedger: [],
    results: [],
    reverifications: [],
    releases: [],
    bookings: [],
    decisions: [],
    meta: { createdAtReal: new Date().toISOString(), importedDeliveries: 0, duplicateDeliveries: 0 },
  };
}

function migrate(state) {
  const base = freshState();
  const merged = { ...base, ...state };
  merged.seq = { ...base.seq, ...(state.seq ?? {}) };
  merged.meta = { ...base.meta, ...(state.meta ?? {}) };
  for (const key of ['vehicles', 'events', 'deliveries', 'lineRequests', 'recipeLedger',
    'results', 'reverifications', 'releases', 'bookings', 'decisions']) {
    if (!Array.isArray(merged[key]) && typeof merged[key] !== 'object') merged[key] = base[key];
  }
  return merged;
}

export function nextId(state, kind, prefix) {
  state.seq[kind] = (state.seq[kind] ?? 0) + 1;
  return `${prefix}-${String(state.seq[kind]).padStart(4, '0')}`;
}
