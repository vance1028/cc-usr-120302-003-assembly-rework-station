/* 车载电子返工工作台前端：纯原生 JS，无外部依赖，由本地 Node 服务提供。 */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.message || `请求失败（${res.status}）`);
    err.data = data;
    throw err;
  }
  return data;
}
const post = (p, body) => api(p, { method: 'POST', body: JSON.stringify(body ?? {}) });

function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtMs(ms) {
  if (ms === null || ms === undefined) return '—';
  return `${ms}ms`;
}
function rangeText(r) {
  if (!r) return '—';
  return `[${r.startMs}, ${r.endMs === null || r.endMs === undefined ? '∞' : r.endMs})`;
}
function verdictBadge(v) {
  return `<span class="badge ${esc(v)}">${esc(VERDICT_LABEL[v] ?? v)}</span>`;
}
const VERDICT_LABEL = {
  'current-pass': '当前装车通过', failed: '测试失败', 'unknown-recipe': '配方未登记',
  'unknown-scope': '范围未公开', 'stale-mount': '对应旧装车', 'profile-time': '配方未应用',
  'fixture-stale': '旧夹具代次', 'profile-incompatible': '配方/工位不兼容', 'interval-invalid': '区间无效',
};
const STATUS_LABEL = { open: '未关', closed: '已关闭', superseded: '被新代次取代', booked: '已预订', cancelled: '已取消', revoked: '已撤回', active: '生效中', 'condition-active': '条件履行中', 'conditions-satisfied': '条件已满足' };
function statusBadge(s) { return `<span class="badge ${esc(s)}">${esc(STATUS_LABEL[s] ?? s)}</span>`; }

let currentDossierVehicle = null;

function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { el.className = 'toast'; }, 4200);
}
function setMsg(id, message, ok = true) {
  const el = $(`#${id}`);
  el.textContent = message;
  el.classList.toggle('error', !ok);
}

// ---------- Tab 切换 ----------
$('#tabs').addEventListener('click', (e) => {
  const btn = e.target.closest('.tab');
  if (!btn) return;
  $$('.tab').forEach((b) => b.classList.toggle('active', b === btn));
  const tab = btn.dataset.tab;
  $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tab}`));
  if (tab === 'plan') { loadWindows(); loadContention(); }
  if (tab === 'quality') { loadRVs(); loadReleases(); }
  if (tab === 'ledger') { loadLedger(); loadSummary(); }});
$('#refreshBtn').addEventListener('click', () => { boot(); toast('已刷新'); });

// ---------- 启动 ----------
async function boot() {
  try {
    const [state, config] = await Promise.all([api('/api/state'), api('/api/config')]);
    $('#clock').textContent = `场景时钟 ${state.clockMs}ms（T+${(state.clockMs / 1000).toFixed(1)}s）`;
    const dl = $('#vehicleList');
    dl.innerHTML = state.vehicles.map((v) => `<option value="${esc(v.id)}">`).join('');
    $('#scanChips').innerHTML = state.vehicles.map((v) => `<button class="chip" data-code="${esc(v.id)}">${esc(v.id)} · ${esc(v.currentGeneration)}</button>`).join('')
      + '<button class="chip" data-code="QR:BAY-B">QR:BAY-B</button>';
    $('#operationSelect').innerHTML = Object.entries(config.profiles.routes)
      .map(([op, r]) => `<option value="${esc(op)}">${esc(op)}（${r.reversible === false ? '不可逆' : '可逆'}，需 ${esc((r.needs ?? []).join('+'))}）</option>`).join('');
    loadWindows();
  } catch (err) {
    $('#clock').textContent = '服务未连接';
  }
}
setInterval(async () => { try { const h = await api('/api/health'); $('#clock').textContent = `场景时钟 ${h.clockMs}ms（T+${(h.clockMs / 1000).toFixed(1)}s）`; } catch { /* ignore */ } }, 8000);

$('#scanChips').addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (chip) { $('#scanInput').value = chip.dataset.code; doScan(chip.dataset.code); }
});
$('#scanBtn').addEventListener('click', () => doScan($('#scanInput').value));
$('#scanInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') doScan(e.target.value); });

async function doScan(code) {
  if (!code || !code.trim()) return toast('请输入扫码内容', 'error');
  const box = $('#scanResult');
  box.innerHTML = '<div class="hint">查询中…</div>';
  try {
    const result = await post('/api/scan', { code });
    if (result.dossier) {
      currentDossierVehicle = result.dossier.vehicle.id;
      box.innerHTML = renderDossier(result.dossier);
    } else {
      box.innerHTML = `<div class="ok-box">扫码识别：${esc(result.scan.kind)} / ${esc(result.scan.id)}。${esc(result.hint ?? '')}</div>`;
    }
  } catch (err) {
    box.innerHTML = `<div class="error-box">${esc(err.message)}${err.data?.details ? '\n' + esc(JSON.stringify(err.data.details, null, 2)) : ''}</div>`;
  }
}

// ---------- 车辆档案渲染 ----------
function renderDossier(d) {
  const v = d.vehicle;
  const mountRows = v.mounts.map((m) => `<tr>
    <td class="mono">${esc(m.slot)}</td>
    <td class="mono">${m.serial ? esc(m.serial) : '<span class="badge revoked">已拆下/空</span>'}</td>
    <td><span class="tag gen">${esc(m.generation)}</span></td>
    <td class="mono small">${fmtMs(m.sinceMs)}</td>
    <td class="small muted">${m.eventId ? esc(m.eventId) : '基线'}</td></tr>`).join('');
  const histRows = v.mountHistory.map((h) => `<tr>
    <td class="mono">${fmtMs(h.atMs)}</td><td class="mono">${esc(h.slot)}</td>
    <td class="mono">${esc(h.from ?? '—')} → ${esc(h.to ?? '拆下')}</td>
    <td><span class="tag gen">${esc(h.generation)}</span></td>
    <td>${esc(h.kind)}${h.deliveryId ? ` <span class="muted">投递${esc(h.deliveryId)}</span>` : ''}</td></tr>`).join('');

  const rvCards = d.openReverifications.length ? d.openReverifications.map((i) => `<div class="rv-card open">
    <div class="card-row"><strong>${esc(i.id)} · ${esc(i.test)}</strong>${statusBadge(i.status)}</div>
    <dl class="kv">
      <dt>车辆/批次</dt><dd>${esc(i.vehicleId)} / ${esc(i.batchId)}（${esc(i.batchSource)}，${fmtMs(i.openedAtMs)}）</dd>
      <dt>关联覆盖范围</dt><dd>[${esc(i.scopeSlots.join(', '))}]　触发变更位置：[${esc(i.changedSlots.join(', '))}]</dd>
      <dt>要求验收 profile</dt><dd>${[i.requiredRecipe, i.requiredBay, i.requiredFixture, i.requiredFixtureGeneration ? `代次${i.requiredFixtureGeneration}` : ''].filter(Boolean).map(esc).join(' / ') || '不限（按公开配方范围）'}</dd>
      <dt>原因</dt><dd>${esc(i.batchReason)}</dd>
    </dl></div>`).join('') : '<div class="hint">当前没有未关复验。</div>';

  const evRows = d.evidence.map((e) => {
    const nonInfo = e.assessment.reasons.filter((r) => r.severity !== 'info').map((r) => `<div class="small" style="color:var(--red)">· ${esc(r.message)}</div>`).join('');
    return `<tr>
      <td class="mono small">${esc(e.id)}<br><span class="muted">观测${fmtMs(e.observedAtMs)}<br>${rangeText(e.observedRange)}</span></td>
      <td>${esc(e.test)}<br><span class="muted small">${esc(e.recipe)} / ${esc(e.fixture ?? e.bay ?? '?')}${e.fixtureGeneration ? `@${esc(e.fixtureGeneration)}` : ''}</span></td>
      <td><span class="mono">${esc(e.result)}</span></td>
      <td><span class="mono small">gen=${esc(e.mountGeneration ?? '?')}<br>${esc(JSON.stringify(e.parts))}</span></td>
      <td>${verdictBadge(e.assessment.verdict)}<div class="small muted">${esc(e.assessment.applicationBasis ?? '')}</div>${nonInfo}</td>
    </tr>`;
  }).join('');

  const opBlocks = d.operations.map((op) => {
    const e = op.evaluation;
    const tests = e.tests.map((t) => `<div class="station-line">${t.status === 'proven' ? '✅' : '⛔'} <strong>${esc(t.test)}</strong>：${
      t.status === 'proven'
        ? t.evidence.map((x) => `<span class="mono small">${esc(x.resultId)}（${esc(x.recipe)}/${esc(x.fixture ?? x.bay)}，${VERDICT_LABEL[x.verdict]}）</span>`).join('；')
        : t.blockers.map((b) => esc(b.message)).join('；')}`).join('<br>');
    return `<div class="station-line">
      <div class="card-row"><strong>${esc(op.operation)}</strong>
        <span class="tag ${e.ready ? 'ok' : 'bad'}">${e.ready ? '证据齐全·可放行' : '受阻'}</span>
        <span class="tag ${e.reversible ? 'info' : 'warn'}">${e.reversible ? '可逆' : '不可逆'}</span>
      </div>${tests}</div>`;
  }).join('');

  const relRows = d.releases.length ? d.releases.map((r) => `<tr>
    <td class="mono">${esc(r.id)}</td><td>${esc(r.kind)}</td><td>${esc(r.operation)}</td>
    <td>${statusBadge(r.derivedStatus ?? r.status)}</td><td class="mono small">${fmtMs(r.grantedAtMs)}</td>
    <td class="small">${r.kind === 'normal' ? r.basis.map((b) => esc(b.resultId)).join('、') : `条件 ${r.conditions.length} 项`}${r.status === 'revoked' ? `<br><span style="color:var(--red)">撤回：${esc(r.revokeReason ?? '')}</span>` : ''}</td>
    <td>${r.kind === 'conditional' && r.status === 'active' ? `<button class="btn sm danger" data-revoke="${esc(r.id)}">撤回</button>` : ''}</td>
  </tr>`).join('') : '<tr><td colspan="7" class="muted">暂无放行单</td></tr>';

  const lineCards = d.lines.lines.map((l) => {
    let body = '';
    if (l.kind === 'main') {
      body = l.stations.map((s) => `<div class="station-line">${s.evaluation.ready ? '✅' : '⛔'} ${esc(s.name)} — <strong>${esc(s.operation)}</strong>（${s.evaluation.ready ? '可办理' : '暂不可办'}）</div>`).join('');
    } else {
      body = `<div class="small muted">能力：${l.capabilities.map((c) => `${esc(c.recipe)}[${esc(c.tests.join(','))}]`).join('；')}</div>`
        + (l.windows.length ? l.windows.map((w) => `<div class="station-line mono small">窗口 ${esc(w.id)} [${w.startMs},${w.endMs}) ${esc(w.bay)}/${esc(w.profile)} 余 ${w.remainingCapacity}/${w.maxCars} ${w.bookedCount ? `（已订：${w.bookings.map((b) => esc(b.vehicleId)).join(',')}）` : ''}</div>`).join('')
          : '<div class="station-line small">无窗口约束，工位可随到随测（按设备能力与当班时间）</div>')
        + (l.matchableOpenItems?.length ? `<div class="station-line" style="color:var(--amber)">可承接未关复验：${l.matchableOpenItems.map((i) => esc(i.test)).join('、')}</div>` : '');
    }
    return `<div class="line-card ${l.kind === 'rework' ? 'rework' : ''}"><div class="card-row"><strong>${esc(l.name)}</strong>${l.availableThisShift ? '<span class="tag ok">当班可用</span>' : '<span class="tag bad">已下班</span>'}</div><p>${esc(l.summary)}</p>${body}</div>`;
  }).join('');
  const recs = d.lines.recommendations.map((r) => `<li><strong>${esc(r.lineId)}</strong>：${esc(r.reason)}</li>`).join('');

  return `
  <div class="card">
    <div class="dossier-head">
      <h2>${esc(v.id)}</h2>
      ${v.plantOrder ? `<span class="tag info">工单 ${esc(v.plantOrder)}</span>` : ''}
      <span class="tag gen">当前整车代次 ${esc(v.currentGeneration ?? '?')}</span>
      <span class="tag loc">📍 ${esc(v.location?.label ?? '未知位置')}</span>
      <span class="tag ${d.openReverifications.length ? 'warn' : 'ok'}">未关复验 ${d.openReverifications.length}</span>
      <button class="btn sm" id="goQualityBtn">去质量页办理放行 →</button>
    </div>
    <div class="section-title">部件序列 · 位置 · 重装代次（可回查到车）</div>
    <div class="tablewrap"><table><thead><tr><th>位置</th><th>现装部件序列号</th><th>安装代次</th><th>安装时刻</th><th>事件</th></tr></thead><tbody>${mountRows}</tbody></table></div>
    <details class="mt8"><summary class="small muted" style="cursor:pointer">展开装拆历史（${v.mountHistory.length} 条，含已拆下部件去向）</summary>
      <div class="tablewrap mt8"><table><thead><tr><th>时刻</th><th>位置</th><th>部件变动</th><th>代次</th><th>类型/来源</th></tr></thead><tbody>${histRows}</tbody></table></div>
    </details>
  </div>

  <div class="card">
    <div class="section-title" style="margin-top:0">每个未关复验及其关联范围</div>
    ${rvCards}
  </div>

  <div class="card">
    <div class="section-title" style="margin-top:0">测试证据与判定（迟到回执按测试当时身份解释，旧件/旧夹具只解释历史）</div>
    <div class="tablewrap"><table><thead><tr><th>回执</th><th>测试/配方夹具</th><th>结果</th><th>测试当时装车身份</th><th>判定与原因</th></tr></thead><tbody>${evRows || '<tr><td colspan="5" class="muted">无</td></tr>'}</tbody></table></div>
  </div>

  <div class="grid2">
    <div class="card">
      <div class="section-title" style="margin-top:0">工序放行实时评估</div>
      ${opBlocks}
      <div class="tablewrap mt12"><table><thead><tr><th>放行单</th><th>类型</th><th>工序</th><th>状态</th><th>时刻</th><th>依据/条件</th><th>操作</th></tr></thead><tbody>${relRows}</tbody></table></div>
    </div>
    <div class="card">
      <div class="section-title" style="margin-top:0">当班还能排在哪条线</div>
      <div class="line-grid">${lineCards}</div>
      <ul class="small" style="margin:10px 0 0">${recs || '<li class="muted">无建议</li>'}</ul>
    </div>
  </div>`;
}

$('#scanResult').addEventListener('click', async (e) => {
  const revokeId = e.target.closest('[data-revoke]')?.dataset.revoke;
  if (revokeId) {
    const reason = prompt('撤回原因（将记录到台账，车辆退回条件流转前位置）：', '证据未按期补齐，撤回条件流转');
    if (reason === null) return;
    try { await post(`/api/releases/${encodeURIComponent(revokeId)}/revoke`, { reason }); toast(`条件单 ${revokeId} 已撤回，车辆已退回`, 'success'); if (currentDossierVehicle) doScan(currentDossierVehicle); loadReleases(); }
    catch (err) { toast(err.message, 'error'); }
  }
  if (e.target.closest('#goQualityBtn')) {
    $$('.tab').find((b) => b.dataset.tab === 'quality').click();
    if (currentDossierVehicle) { $('[name=vehicle]', $('#rvForm')).value = currentDossierVehicle; $('[name=vehicle]', $('#evalForm')).value = currentDossierVehicle; }
  }
});

// ---------- 工位报送表单 ----------
function wireForm(formId, msgId, buildBody, after) {
  const form = $(`#${formId}`);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    let body;
    try {
      body = buildBody(fd);
    } catch (err) {
      setMsg(msgId, err.message, false);
      toast(err.message, 'error');
      return;
    }
    try {
      const result = await post(form.dataset.api, body);
      const summary = result.assessment ? `判定：${VERDICT_LABEL[result.assessment.verdict] ?? result.assessment.verdict}${result.closedItems?.length ? `；关闭复验 ${result.closedItems.join('、')}` : ''}`
        : result.id ? `已入账 ${result.id}` : '已提交';
      setMsg(msgId, summary, true);
      toast(summary, 'success');
      form.reset();
      boot();
      if (after) after(result);
    } catch (err) {
      setMsg(msgId, err.message, false);
      toast(err.message, 'error');
    }
  });
}
$('#mountForm').dataset.api = '/api/mount';
wireForm('mountForm', 'mountMsg', (fd) => {
  const body = Object.fromEntries(fd.entries());
  const out = { vehicleId: body.vehicle, slot: body.slot, generation: body.generation || undefined, atMs: num(body.atMs), source: body.source || undefined, boot: body.boot || undefined, seq: num(body.seq) };
  if (body.remove === 'on') out.to = null;
  else { out.from = body.from || undefined; out.to = body.to || undefined; }
  return out;
});
$('#testForm').dataset.api = '/api/test';
wireForm('testForm', 'testMsg', (fd) => {
  const body = Object.fromEntries(fd.entries());
  let parts = {};
  try { parts = JSON.parse(body.parts || '{}'); } catch { throw new Error('parts 不是合法 JSON'); }
  const range = body.range ? body.range.split(',').map((x) => x.trim()).map((x, i) => (i === 1 && x === '') ? null : Number(x)) : undefined;
  return {
    vehicleId: body.vehicle, test: body.test, recipe: body.recipe, result: body.result, parts,
    mountGeneration: body.mountGeneration || undefined, bay: body.bay || undefined, fixture: body.fixture || undefined,
    fixtureGeneration: body.fixtureGeneration || undefined, source: body.source || undefined, boot: body.boot || undefined,
    seq: num(body.seq), observedAtMs: num(body.observedAtMs), range, atMs: num(body.atMs),
  };
});
$('#issueForm').dataset.api = '/api/recipe-issue';
wireForm('issueForm', 'issueMsg', (fd) => { const b = Object.fromEntries(fd.entries()); return { bay: b.bay, recipe: b.recipe, atMs: num(b.atMs) }; });
$('#applyForm').dataset.api = '/api/recipe-apply';
wireForm('applyForm', 'applyMsg', (fd) => { const b = Object.fromEntries(fd.entries()); return { recipe: b.recipe, fixture: b.fixture, bay: b.bay || undefined, fixtureGeneration: b.fixtureGeneration || undefined, atMs: num(b.atMs) }; });
function num(v) { return v === '' || v === undefined || v === null ? undefined : Number(v); }

// ---------- 质量页 ----------
$('#rvForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const b = Object.fromEntries(fd.entries());
  try {
    const batch = await post('/api/reverifications', {
      vehicleId: b.vehicle, tests: b.tests.split(',').map((s) => s.trim()).filter(Boolean),
      scopeSlots: b.scopeSlots ? b.scopeSlots.split(',').map((s) => s.trim()) : undefined,
      requiredRecipe: b.requiredRecipe || undefined, requiredBay: b.requiredBay || undefined,
      requiredFixture: b.requiredFixture || undefined, requiredFixtureGeneration: b.requiredFixtureGeneration || undefined,
      reason: b.reason, atMs: num(b.atMs), operator: '质量员',
    });
    setMsg('rvMsg', `复验单 ${batch.id} 已发起（${batch.items.length} 项）`, true);
    toast(`复验单 ${batch.id} 已发起`, 'success');
    e.target.reset(); loadRVs(); boot();
  } catch (err) { setMsg('rvMsg', err.message, false); toast(err.message, 'error'); }
});

async function loadRVs() {
  const items = await api('/api/reverifications');
  const box = $('#rvList');
  if (!items.length) { box.innerHTML = '<div class="hint">暂无复验项</div>'; return; }
  box.innerHTML = `<table><thead><tr><th>复验项</th><th>车辆</th><th>测试</th><th>关联范围</th><th>要求 profile</th><th>状态</th><th>关闭依据/备注</th></tr></thead><tbody>${
    items.map((i) => `<tr>
      <td class="mono">${esc(i.id)}<br><span class="muted small">${esc(i.batchId)}</span></td>
      <td class="mono">${esc(i.vehicleId)}</td><td>${esc(i.test)}</td>
      <td class="small mono">[${esc((i.scopeSlots ?? []).join(','))}]<br><span class="muted">变更:[${esc((i.changedSlots ?? []).join(','))}]</span></td>
      <td class="small">${[i.requiredRecipe, i.requiredBay, i.requiredFixture, i.requiredFixtureGeneration].filter(Boolean).map(esc).join('/') || '不限'}</td>
      <td>${statusBadge(i.status)}</td>
      <td class="small muted">${i.closedByResultId ? `← ${esc(i.closedByResultId)}` : esc(i.lastMatchAttempt?.note ?? i.closeNote ?? i.batchReason ?? '')}</td>
    </tr>`).join('')}</tbody></table>`;
}

let lastEval = null;
$('#evalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const b = Object.fromEntries(fd.entries());
  try {
    const ev = await post('/api/evaluate', { vehicleId: b.vehicle, operation: b.operation, atMs: num(b.atMs) });
    lastEval = { vehicle: b.vehicle, operation: b.operation, ready: ev.ready };
    renderEval(ev);
    setMsg('evalMsg', ev.ready ? '证据齐全，可以正常放行' : '存在缺口，见下方阻断原因', ev.ready);
  } catch (err) { setMsg('evalMsg', err.message, false); $('#evalResult').innerHTML = `<div class="error-box">${esc(err.message)}</div>`; }
});

function renderEval(ev) {
  $('#evalResult').innerHTML = `<div class="${ev.ready ? 'ok-box' : 'error-box'}">
    ${esc(ev.vehicleId)} → ${esc(ev.operation)}（${ev.reversible ? '可逆' : '不可逆'}）：${ev.ready ? '✅ 所有需求测试均有现装部件当前通过证据' : '⛔ 未满足'}
    ${ev.nextIrreversible ? `<br><span class="small">其后不可逆工序：${esc(ev.nextIrreversible)}（条件流转不得越过）</span>` : ''}
  </div>` + ev.tests.map((t) => `<div class="rv-card ${t.status === 'proven' ? 'closed' : 'open'}">
    <div class="card-row"><strong>${esc(t.test)}</strong>${t.status === 'proven' ? '<span class="badge closed">已证明</span>' : '<span class="badge open">缺口</span>'}</div>
    ${t.status === 'proven'
      ? t.evidence.map((x) => `<div class="small">依据 <span class="mono">${esc(x.resultId)}</span>：${esc(x.recipe)}/${esc(x.fixture ?? x.bay)}，观测${rangeText(x.observedRange)}，身份 ${esc(JSON.stringify(x.parts))} → ${verdictBadge(x.verdict)}</div>`).join('')
      : t.blockers.map((b) => `<div class="small" style="color:var(--red)">· ${esc(b.message)}</div>`).join('')
      + (t.existingCurrentProofs?.length ? `<div class="small muted">另有当前通过但 profile 不满足复验约束：${t.existingCurrentProofs.map((x) => esc(x.resultId)).join('、')}</div>` : '')}
  </div>`).join('');
}

$('#grantNormalBtn').addEventListener('click', async () => {
  if (!lastEval) return toast('请先评估放行条件', 'error');
  try {
    const r = await post('/api/releases', { vehicleId: lastEval.vehicle, operation: lastEval.operation, kind: 'normal', operator: '质量员' });
    toast(`正常放行 ${r.release.id} 已办理，依据 ${r.release.basis.length} 条证据`, 'success');
    loadReleases(); loadRVs(); boot();
  } catch (err) { toast(err.message, 'error'); }
});
$('#grantCondBtn').addEventListener('click', async () => {
  if (!lastEval) return toast('请先评估放行条件', 'error');
  try {
    const r = await post('/api/releases', { vehicleId: lastEval.vehicle, operation: lastEval.operation, kind: 'conditional', operator: '质量/排产' });
    toast(`条件流转 ${r.release.id} 已准予（可撤回）`, 'success');
    loadReleases(); loadRVs();
  } catch (err) { toast(err.message, 'error'); }
});

async function loadReleases() {
  const rs = await api('/api/releases');
  const box = $('#releaseList');
  if (!rs.length) { box.innerHTML = '<div class="hint">暂无放行单</div>'; return; }
  box.innerHTML = `<table><thead><tr><th>单号</th><th>类型</th><th>车辆/工序</th><th>状态</th><th>时刻</th><th>依据/条件与限制</th><th>操作</th></tr></thead><tbody>${
    [...rs].reverse().map((r) => `<tr>
      <td class="mono">${esc(r.id)}</td><td>${r.kind === 'normal' ? '正常' : '条件(可撤回)'}</td>
      <td class="mono">${esc(r.vehicleId)}<br>${esc(r.operation)}</td>
      <td>${statusBadge(r.status)}${r.status === 'active' && r.kind === 'conditional' ? '<br><span class="badge condition-active">条件履行中</span>' : ''}</td>
      <td class="mono small">${fmtMs(r.grantedAtMs)}</td>
      <td class="small">${r.kind === 'normal'
        ? r.basis.map((b) => `<span class="mono">${esc(b.test)}←${esc(b.resultId)}</span>`).join('<br>')
        : `条件：${r.conditions.map((c) => `${esc(c.test)}@${esc(c.recipe)}/${esc(c.fixture ?? c.bay)} ≤${c.byMs}`).join('；')}<br><span class="muted">限制：${r.restrictions.map(esc).join('；')}</span>${r.revokeReason ? `<br><span style="color:var(--red)">撤回：${esc(r.revokeReason)}</span>` : ''}`}</td>
      <td>${r.kind === 'conditional' && r.status === 'active' ? `<button class="btn sm danger" data-revoke2="${esc(r.id)}">撤回</button>` : ''}</td>
    </tr>`).join('')}</tbody></table>`;
}
$('#releaseList').addEventListener('click', async (e) => {
  const id = e.target.closest('[data-revoke2]')?.dataset.revoke2;
  if (!id) return;
  const reason = prompt('撤回原因：', '条件未按期补齐 / 越过风险');
  if (reason === null) return;
  try { await post(`/api/releases/${encodeURIComponent(id)}/revoke`, { reason, operator: '质量员' }); toast(`已撤回 ${id}`, 'success'); loadReleases(); }
  catch (err) { toast(err.message, 'error'); }
});

// ---------- 排产页 ----------
async function loadWindows() {
  const ws = await api('/api/windows');
  $('#windowSelect').innerHTML = ws.map((w) => `<option value="${esc(w.id)}">${esc(w.id)} ${esc(w.bay)}/${esc(w.profile)} [${w.startMs},${w.endMs}) 余${w.remainingCapacity}</option>`).join('');
  $('#windowList').innerHTML = `<table><thead><tr><th>窗口</th><th>工位/配方</th><th>区间</th><th>容量</th><th>阶段</th><th>预订</th></tr></thead><tbody>${
    ws.map((w) => `<tr><td class="mono">${esc(w.id)}</td><td>${esc(w.bay)} / ${esc(w.profile)}</td>
      <td class="mono">${rangeText({ startMs: w.startMs, endMs: w.endMs })}</td>
      <td>${w.bookedCount}/${w.maxCars}（余 ${w.remainingCapacity}）</td>
      <td><span class="tag ${w.phase === 'open' ? 'ok' : w.phase === 'upcoming' ? 'info' : 'bad'}">${{ upcoming: '未开始', open: '进行中', closed: '已关闭' }[w.phase]}</span></td>
      <td class="small">${w.bookings.map((b) => `<div class="mono">${esc(b.id)} ${esc(b.vehicleId)} [${b.startMs},${b.endMs}) ${esc(b.tests.join('+'))} <button class="btn sm danger" data-cancel-bk="${esc(b.id)}">取消</button></div>`).join('') || '<span class="muted">—</span>'}</td></tr>`).join('')
  }</tbody></table>`;
  const allBookings = ws.flatMap((w) => w.bookings);
  $('#bookingList').innerHTML = allBookings.length ? `<table><thead><tr><th>预订号</th><th>车辆</th><th>窗口</th><th>会话</th><th>测试</th><th>状态</th></tr></thead><tbody>${
    allBookings.map((b) => `<tr><td class="mono">${esc(b.id)}</td><td class="mono">${esc(b.vehicleId)}</td><td class="mono">${esc(b.windowId)}</td><td class="mono small">[${b.startMs},${b.endMs})</td><td>${esc(b.tests.join('+'))}</td><td>${statusBadge(b.status)}</td></tr>`).join('')
  }</tbody></table>` : '<div class="hint">暂无预订</div>';
}
$('#windowList').addEventListener('click', async (e) => {
  const id = e.target.closest('[data-cancel-bk]')?.dataset.cancelBk;
  if (!id) return;
  try { await post(`/api/bookings/${encodeURIComponent(id)}/cancel`, { reason: '看板取消' }); toast(`预订 ${id} 已取消`, 'success'); loadWindows(); }
  catch (err) { toast(err.message, 'error'); }
});

async function loadContention() {
  const form = $('#contendForm');
  const b = Object.fromEntries(new FormData(form).entries());
  const box = $('#contendResult');
  box.innerHTML = '<div class="hint">分析中…</div>';
  try {
    const c = await api(`/api/contend?a=${encodeURIComponent(b.a || 'car-20')}&b=${encodeURIComponent(b.b || 'car-23')}${b.atMs ? `&at=${encodeURIComponent(b.atMs)}` : ''}`);
    box.innerHTML = renderContention(c);
  } catch (err) {
    box.innerHTML = `<div class="error-box">${esc(err.message)}</div>`;
  }
}
$('#contendForm').addEventListener('submit', (e) => { e.preventDefault(); loadContention(); });

function renderContention(c) {
  const vehHtml = c.vehicles.map((v) => `<div class="veh">
    <div class="card-row"><strong>${esc(v.vehicleId)}</strong><span class="tag info">工单 ${esc(v.plantOrder ?? '?')}</span><span class="tag ${v.openItemCount ? 'warn' : 'ok'}">未关复验 ${v.openItemCount}</span></div>
    ${v.groups.map((g) => `<div class="small mt8"><strong>复验组 ${esc(g.group.key)}</strong>：${esc(g.group.tests.join('+'))}，工时 ${g.durationMs}ms，期限 ${g.deadlineMs ?? '无硬期限'}</div>
      ${g.windowOptions.map((w) => `<div class="opt-card">
        <div class="card-row"><span class="mono">${esc(w.windowId)} ${esc(w.bay)}/${esc(w.profile)} 窗口[${w.windowStartMs},${w.windowEndMs})</span>
          ${w.feasible ? '<span class="badge closed">可排入</span>' : '<span class="badge stale-mount">不可行</span>'}
          ${w.deadlineFeasible === false ? '<span class="badge failed">超期限</span>' : ''}</div>
        <div class="small muted">建议会话 [${w.sessionStartMs},${w.sessionEndMs})（${w.durationMs}ms）${w.deadlineMs != null ? `；工序期限 ${w.deadlineMs}ms，结束${w.deadlineFeasible ? '早于' : '晚于'}期限` : ''}${w.capacityOccupied ? '；窗口容量已占' : ''}</div>
      </div>`).join('')}`).join('')}
    <div class="section-title">条件流转选项（带着明确限制流转）</div>
    ${v.conditionalOptions.map((co) => `<div class="opt-card">
      <div class="card-row"><strong>${esc(co.operation)}</strong>
        ${co.allowed ? '<span class="badge active">可条件流转</span>' : co.alreadyReady ? '<span class="badge closed">证据已齐</span>' : '<span class="badge revoked">不可条件流转</span>'}</div>
      <div class="small">${co.allowed ? `期限 ${co.horizonMs}ms；所缺 ${esc(co.missingTests.join('、'))}；验证路径：${co.plans.map((p) => p.plan ? `${esc(p.test)}→${esc(p.plan.recipe)}@${esc(p.plan.bay)}/${esc(p.plan.fixture ?? '?')}${p.plan.windowId ? ` ${esc(p.plan.windowId)}` : '（即时）'}` : `${esc(p.test)}→无可行路径`).join('；')}；禁止越过 ${esc(co.forbiddenOperations.join('、'))}` : esc(co.reasons.join('；'))}</div>
    </div>`).join('')}
    ${v.lineRequests.length ? `<div class="small muted mt8">线请求：${v.lineRequests.map((r) => `${esc(r.operation)} 最晚 ${r.latestMs}ms`).join('；')}</div>` : ''}
  </div>`).join('');
  const assignHtml = c.assignments.slice(0, 6).map((a) => `<div class="assign-row">
    <div><div>${esc(a.consequence)}</div>
      <div class="small muted">${a.allocations.map((x) => `${esc(x.vehicleId)}→${esc(x.windowId)}（结束 ${x.sessionEndMs}ms${x.deadlineMs != null ? `/期限${x.deadlineMs}${x.deadlineFeasible ? '✓' : '✗'}` : ''}）`).join('；')}</div>
    </div>
    <div>${a.sameWindowConflict ? '<span class="badge failed">同窗冲突</span>' : a.infeasibleCount ? '<span class="badge stale-mount">有不可行</span>' : '<span class="badge closed">可行</span>'}</div>
  </div>`).join('');
  return `${vehHtml}<div class="card" style="margin-bottom:0"><h2>两种处置的代价（留线边等待 vs 带限制流转）</h2>${assignHtml}
    <div class="recommend">推荐分配：${esc(c.recommended?.consequence ?? c.decisionHint)}</div>
    <p class="mt8">决策请在右侧「记录排产决策」中登记；无论选择等待还是条件流转，<strong>最终交车（ship）都由现装部件的完整当前通过证据硬门控制</strong>。</p></div>`;
}

$('#bookForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const b = Object.fromEntries(fd.entries());
  try {
    const r = await post('/api/bookings', {
      vehicleId: b.vehicle, windowId: b.windowId, startMs: num(b.startMs),
      tests: b.tests ? b.tests.split(',').map((s) => s.trim()) : undefined, operator: '排产员',
    });
    setMsg('bookMsg', `预订成功 ${r.booking.id}`, true); toast(`已预订 ${r.booking.id}`, 'success');
    e.target.reset(); loadWindows(); boot();
  } catch (err) { setMsg('bookMsg', err.message, false); toast(err.message, 'error'); }
});

$('#decideForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const b = Object.fromEntries(fd.entries());
  try {
    const d = await post('/api/decisions', {
      vehicleId: b.vehicle, disposition: b.disposition, windowId: b.windowId || undefined,
      bookingId: b.bookingId || undefined, rationale: b.rationale, atMs: num(b.atMs), operator: '排产员',
    });
    setMsg('decideMsg', `决策 ${d.id} 已记录`, true); toast(`决策 ${d.id} 已记录`, 'success');
    e.target.reset(); loadDecisions();
  } catch (err) { setMsg('decideMsg', err.message, false); toast(err.message, 'error'); }
});

async function loadDecisions() {
  const ledger = await api('/api/ledger?limit=200');
  const decisions = ledger.events.filter((e) => e.type === 'schedule-decision').map((e) => e.payload);
  const box = $('#decisionList');
  if (!decisions.length) { box.innerHTML = '<div class="hint">暂无决策</div>'; return; }
  box.innerHTML = `<table><thead><tr><th>决策</th><th>车辆</th><th>处置</th><th>窗口</th><th>理由</th></tr></thead><tbody>${
    decisions.map((d) => `<tr><td class="mono">${esc(d.id)}</td><td class="mono">${esc(d.vehicleId)}</td><td>${esc(d.disposition)}</td><td class="mono">${esc(d.windowId ?? '—')}</td><td class="small">${esc(d.rationale)}</td></tr>`).join('')
  }</tbody></table>`;
}

// ---------- 台账 ----------
async function loadSummary() {
  const s = await api('/api/state');
  $('#summaryBox').innerHTML = [
    ['场景时钟', `${s.clockMs}ms`], ['车辆', s.vehicles.length], ['唯一帧', s.counts.deliveries],
    ['复传去重', s.counts.duplicateDeliveries], ['测试回执', s.counts.results],
    ['复验批次', s.counts.reverificationBatches], ['未关复验项', s.counts.openItems],
    ['放行单', s.counts.releases], ['生效条件流转', s.counts.activeConditional],
    ['有效预订', s.counts.bookings], ['排产决策', s.counts.decisions], ['台账事件', s.counts.events],
  ].map(([l, n]) => `<div class="stat"><div class="n">${esc(n)}</div><div class="l">${esc(l)}</div></div>`).join('');
}
async function loadLedger() {
  const l = await api('/api/ledger?limit=200');
  $('#ledgerBox').innerHTML = `<table><thead><tr><th>时刻</th><th>事件</th><th>类型</th><th>摘要</th></tr></thead><tbody>${
    l.events.map((e) => `<tr><td class="mono small">${fmtMs(e.atMs)}</td><td class="mono small">${esc(e.id)}</td><td class="mono small">${esc(e.type)}</td><td class="small">${esc(e.summary)}</td></tr>`).join('')
  }</tbody></table>`;
}

boot();
loadDecisions();
