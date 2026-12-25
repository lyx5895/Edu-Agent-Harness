'use strict';

const S = { meta: null, pid: null, overview: null, tab: 'prep', subject: null, view: 'home', course: null, offering: null, aid: null, home: null };
const store = {  // per-browser conveniences only; the page works without them
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* private mode */ } },
};
const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
// Where this page is served: '' standalone (/), '/edu' when a host mounts it (/edu/). API and file links hang off it.
const BASE = location.pathname.replace(/\/[^/]*$/, '');
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const TYPE_LABEL = { objective: '教学目标', question: '题目', rubric: '评分标准', submission: '学生作答', grading: '批改', analysis: '学情分析', problem_pattern: '共性问题', comparison: '两轮对比', lesson_plan: '教学安排', review_plan: '讲评稿' };
const RISK_LABEL = {
  undetermined_point: '有步骤待给分', review_disagreement: 'AI 复核有分歧', audit_disagreement: '抽查有分歧',
  writing_needs_confirmation: '写作建议分待确认', ungrounded_quote: '未找到对应原文', low_confidence: 'AI 不太确定',
  teacher_override_superseded: '作答已更新，原为老师改判',
};
const STATUS_LABEL = { earned: '得分', partial: '部分得分', missed: '失分', undetermined: '待判定' };

// Only request digests and random keys survive reloads, never student text or tokens.
const pendingPosts = new Map();
async function requestDigest(method, path, body) {
  const digest = async (bytes) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
  let content = body;
  if (body instanceof FormData) {
    content = [];
    for (const [name, value] of body.entries()) {
      content.push([name, value instanceof Blob ? { name: value.name, hash: await digest(await value.arrayBuffer()) } : value]);
    }
  }
  return 'edu-pending:' + await digest(new TextEncoder().encode(JSON.stringify([S.userId || '', method, path, content ?? null])));
}
function pendingPost(id, value) {
  if (value === undefined) {
    try { return sessionStorage.getItem(id) || pendingPosts.get(id); } catch { return pendingPosts.get(id); }
  }
  if (value === null) pendingPosts.delete(id); else pendingPosts.set(id, value);
  try { if (value === null) sessionStorage.removeItem(id); else sessionStorage.setItem(id, value); } catch { /* memory fallback */ }
}
async function api(method, path, body) {
  const opts = { method, headers: {} };
  const pendingId = method === 'POST' ? await requestDigest(method, path, body) : null;
  if (pendingId) {
    const key = pendingPost(pendingId) || newKey();
    pendingPost(pendingId, key);
    opts.headers['Idempotency-Key'] = key;
  }
  if (body instanceof FormData) opts.body = body;
  else if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  // A network error, interrupted response or server error leaves the key available for retry.
  const res = await fetch(BASE + path, opts);
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { throw new Error('响应未完整收到，请重试以获取本次操作的结果'); }
  if (!res.ok) {
    const detail = data?.detail;
    const running = res.status === 409 && typeof detail === 'string' && detail.includes('同一操作正在进行');
    if (pendingId && res.status < 500 && !running) pendingPost(pendingId, null);
    const message = typeof detail === 'string' && path.includes('transcribe') && detail.startsWith('模型输出')
      ? '识别服务返回的结果不完整，请重新识别；照片已保留，无需重复上传。'
      : detail ? (typeof detail === 'string' ? detail : JSON.stringify(detail)) : `请求失败（${res.status}）`;
    throw new Error(message);
  }
  if (pendingId) pendingPost(pendingId, null); // A later intentional generation is a new operation.
  return data;
}

let toastTimer;
function toast(msg, error = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (error ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), error ? 7000 : 3500);
}

// 长时间的模型调用：底部显示正在做哪一步和进度条（不显示秒数）、可以先去别的页面；完成时老师已经切走的话，提示并在那个标签上做标记。
const jobs = new Set();
function startJob(label) {
  if (!label || label.length < 3) return null;
  const job = { label: label.replace(/[…(（].*$/, ''), tab: S.tab, pid: S.pid, view: S.view, t0: Date.now() };
  jobs.add(job);
  job.timer = setInterval(showJobs, 1000);
  if (S.view === 'project' && S.overview) renderContinue();
  return job;
}
// What the server says each running operation is doing (step, items done, how long it usually takes), polled
// while a slow job is open; without it the bar still shows how long the teacher has waited.
const liveSteps = new Map();
let livePolling = false;
async function pollLive() {
  if (livePolling) return;
  livePolling = true;
  try {
    const pids = new Set([...jobs].filter((j) => j.pid && Date.now() - j.t0 > 2000).map((j) => j.pid));
    for (const pid of pids) {
      try { liveSteps.set(pid, await api('GET', `/api/projects/${pid}/progress`)); } catch { /* the bar falls back to the wait time */ }
    }
  } finally { livePolling = false; }
}
// 出题请求已经返回，核验还在后台跑：跟着这次运行，结束后刷新页面，提示和比较面板自己出现。
async function watchBackground(pid, rid, label = '题目核验') {
  const job = startJob(label);
  const t0 = Date.now();
  while (Date.now() - t0 < 15 * 60 * 1000) {
    await new Promise((r) => setTimeout(r, 2000));
    let live = [];
    try { live = (await api('GET', `/api/projects/${pid}/progress`)) || []; } catch { /* keep waiting */ }
    if (!live.some((x) => x.run_id === rid)) break;
  }
  endJob(job, false);
  if (S.pid === pid) await refresh();
  toast('题目核验完成：提示已更新');
}

function showJobs() {
  const bar = $('#working');
  const slow = [...jobs].filter((j) => Date.now() - j.t0 > 2000);
  bar.classList.toggle('hidden', !slow.length);
  if (!slow.length) { bar.innerHTML = ''; return; }
  if (Math.round((Date.now() - slow[0].t0) / 1000) % 2 === 0) pollLive();
  const shown = new Set();
  const rows = slow.map((j) => {
    const waited = Math.round((Date.now() - j.t0) / 1000);
    const live = (liveSteps.get(j.pid) || []).find((x) => !shown.has(x));
    if (live) shown.add(live);
    // No seconds on screen (neither waited nor usual): a running count made teachers watch the clock. The step and
    // the bar say that work is moving; the usual time only paces the bar.
    if (!live) return `<div class="w-line"><b>${esc(j.label)}</b>…</div>`;
    const count = live.total ? ` ${live.done}/${live.total}` : '';
    const pct = live.total ? live.done / live.total : live.typical ? Math.min(waited / live.typical, 0.95) : null;
    return `<div class="w-line"><b>${esc(live.label)}</b>：${esc(live.step)}${count}</div>
      ${pct == null ? '' : `<div class="w-bar"><i style="width:${Math.round(pct * 100)}%"></i></div>`}`;
  });
  bar.innerHTML = rows.join('') + '<div class="w-hint">可以先看别的页面，完成后会提示。</div>';
}
function endJob(job, failed) {
  if (!job) return;
  clearInterval(job.timer);
  jobs.delete(job);
  if (![...jobs].some((j) => j.pid === job.pid)) liveSteps.delete(job.pid);
  if (S.view === 'project' && S.overview) renderContinue();  // the page re-rendered while the job was still listed
  showJobs();
  const slow = Date.now() - job.t0 > 2000;
  const away = S.view !== job.view || S.pid !== job.pid || S.tab !== job.tab;
  if (!slow || !away || failed || job.view !== 'project') return;
  if (S.pid === job.pid) { const b = $(`#tabs button[data-tab="${job.tab}"]`); if (b) b.classList.add('news'); }
  toast(`「${job.label.replace(/中$/, '')}」已完成，回到「${STAGE_NAME[job.tab] || '文件'}」查看`);
}

async function busy(btn, label, fn) {
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = label; }
  const job = startJob(label);
  let failed = false;
  // fn gets the job so a step that moves the page itself (goNext(step, job)) is not mistaken for the teacher leaving.
  try { return await fn(job); } catch (e) { failed = true; toast(e.message, true); return null; } finally {
    endJob(job, failed);
    // A button the page has gated (前提不满足) stays disabled after the action.
    if (btn) { btn.textContent = old; btn.disabled = btn.dataset.blocked === '1'; }
  }
}

function showNote(note) {
  const box = $('#context-note');
  if (!note) { box.classList.add('hidden'); return; }
  box.textContent = note;
  box.classList.remove('hidden');
}

function statusPill(a) {
  if (!a) return '';
  const pills = [];
  if (a.status === 'confirmed') pills.push(`<span class="pill ok">已确认 · 第 ${a.version} 版</span>`);
  else if (a.status === 'candidate') pills.push('<span class="pill info">另一个版本</span>');
  else pills.push(`<span class="pill warn">草稿 · 第 ${a.version} 版</span>`);
  if (a.status !== 'confirmed' && a.confirmed_version) pills.push(`<span class="pill">已确认版本：第 ${a.confirmed_version} 版</span>`);
  if (a.stale) pills.push('<span class="pill bad" title="它依据的题目、评分标准或教案改过了">需要更新</span>');
  if (a.origin === 'imported') pills.push('<span class="pill">导入</span>');
  if (a.origin === 'edited') pills.push('<span class="pill">老师修改</span>');
  if (a.origin === 'teacher') pills.push(`<span class="pill">${a.type === 'grading' ? '老师改判' : '老师编写'}</span>`);
  return pills.join(' ');
}

function changeKindSelect(needed) {
  if (!needed) return '';
  return `<select class="change-kind" title="这次修改的性质"><option value="substantive">改变内容或评分（相关题目、批改需重新检查）</option><option value="cosmetic">仅改措辞或错别字（保留已有结果）</option></select>`;
}

function rounds() {
  const r = new Set([...(S.overview?.rounds || [1])]);
  return [...r].sort((a, b) => a - b);
}

// Every page opens on the round of the current scope (the assignment's round, else the latest), so 02 and 03-05
// never show different rounds of the same work. A round the teacher picked on this page is kept until they leave
// the project.
function fillRoundSelect(sel, keep = true) {
  const el = $(sel);
  const prev = el.dataset.pid === S.pid ? el.value : '';
  el.dataset.pid = S.pid;
  el.innerHTML = rounds().map((r) => `<option value="${r}">第 ${r} 轮</option>`).join('');
  const latest = String(S.overview?.latest_round || 1);
  el.value = S.showRound && rounds().includes(S.showRound) ? String(S.showRound)  // a jump asked for this round
    : S.round && rounds().includes(S.round) ? String(S.round)  // the round picked in the round switch
      : keep && prev && rounds().includes(Number(prev)) ? prev : latest;
  if (!el.value && el.options.length) el.value = el.options[el.options.length - 1].value;
  if (!S.aid) S.round = Number(el.value);  // every page of a lesson shows the same round
}

// 第 1 轮 / 第 2 轮（再练）: one switch above 02-05, only once a lesson has a second round (LESSON_LOOP_DESIGN.md 4.3).
function renderRoundBar() {
  const rs = rounds();
  const bar = $('#round-bar');
  const show = rs.length > 1 && ['questions', 'grading', 'analysis', 'review'].includes(S.tab) && !S.aid;
  bar.classList.toggle('hidden', !show);
  if (!show) return;
  const cur = S.round || S.overview.latest_round || 1;
  bar.innerHTML = '<span class="label">轮次</span>' + rs.map((r) => `<button class="small ${r === cur ? '' : 'secondary'}" data-round-pick="${r}" aria-pressed="${r === cur}">第 ${r} 轮${r > 1 ? '（再练）' : ''}</button>`).join('');
}

// ---------- startup ----------

// 说明文字不常驻：老师页面上标题下面那段灰字收进标题旁的 ?，悬停或点按时才显示。后台管理页不动。
function tuckNotes(root = document) {
  $$('p.muted', root).forEach((p) => {
    if (p.id || p.closest('#admin, #login')) return;
    const box = p.parentElement;
    const head = box.querySelector(':scope > h3, :scope > .card-head > h3, :scope > summary');
    if (!head) return;
    const help = document.createElement('span');
    help.className = 'help';
    help.setAttribute('aria-label', p.textContent.trim().replace(/\s+/g, ' '));
    help.textContent = '?';
    head.append(' ', help);
    p.remove();
  });
  $$('.help', root).forEach((h) => {
    h.tabIndex = 0;
    h.setAttribute('role', 'note');
    h.dataset.tip = h.getAttribute('aria-label') || h.title;
    h.removeAttribute('title');  // the styled tip replaces the browser's, so it does not show twice
  });
}

// AI 提示 on the input boxes of 备课 and 出题: one short call drafts the field from the project's own context.
// The text goes into the box for the teacher to edit; nothing is saved until they save the form.
const SUGGEST_INPUTS = {
  lesson_scope: 'course-scope',
  learner_profile: 'course-profile',
  course_notes: 'course-notes',
  q_topic: 'q-topic',
  q_notes: 'q-notes',
  revise_instruction: 'revise-instruction',
  nl_topic: 'nl-topic',
  nl_no: 'nl-no',
};

// The hint is shown in the box as gray placeholder text; Tab accepts it, typing replaces it.
function setGhost(input, text) {
  if (!input.dataset.ghost) input.dataset.ghostPlaceholder = input.placeholder || '';
  input.dataset.ghost = text;
  input.placeholder = text;
  input.classList.add('ghost');
}

function clearGhost(input) {
  if (!input || !input.dataset || !input.dataset.ghost) return;
  input.placeholder = input.dataset.ghostPlaceholder || '';
  delete input.dataset.ghost;
  delete input.dataset.ghostPlaceholder;
  input.classList.remove('ghost');
}

function suggestAbout(field, btn) {
  if (field === 'revise_instruction') {
    const sel = $('#revise-target');
    return sel && sel.selectedOptions.length ? sel.selectedOptions[0].textContent : '';
  }
  if (field === 'remark' || field === 'regen_note') {
    const card = btn.closest('[data-id]');
    return (card && card.querySelector('.stem') ? card.querySelector('.stem').textContent : '').trim();
  }
  return '';
}

// One request for a hint. ``quiet`` is the automatic path: no global progress bar, and a failure leaves the
// field alone instead of showing a toast.
async function requestHint(input, field, btn, { quiet = false } = {}) {
  const row = btn ? btn.closest('.suggest-row') : null;
  const note = row ? row.querySelector('.muted') : null;
  const url = input.dataset.suggestScope === 'course'
    ? `/api/courses/${S.course}/suggest`
    : `/api/projects/${S.pid}/suggest`;
  if (note) note.textContent = '正在想…';
  try {
    const r = await api('POST', url, {
      field, current: input.value, about: suggestAbout(field, btn || input),
    });
    if (!r) return;
    if (!input.value.trim() && input.dataset.suggestFill === '1') {
      input.value = r.text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (note) note.textContent = '已按已有课时填入';
    } else if (!input.value.trim()) {
      setGhost(input, r.text);
      if (note) note.textContent = '按 Tab 填入';
    } else {
      input.value = r.text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (note) note.textContent = '已替换，可以继续修改';
    }
  } catch (e) {
    delete input.dataset.suggestTried;
    if (note) note.textContent = '';
    if (!quiet) toast(e.message, true);
  }
}

let hintTimer = null;

function bindSuggest() {
  // Fields in the fixed forms: one hint row under each; the input remembers which field it belongs to.
  for (const [field, id] of Object.entries(SUGGEST_INPUTS)) {
    const input = document.getElementById(id);
    if (!input) continue;
    input.dataset.suggestField = field;
    if (field === 'nl_topic' || field === 'nl_no') input.dataset.suggestScope = 'course';
    if (field === 'nl_no') input.dataset.suggestFill = '1';  // a number to fill in, not a sentence to accept
    const label = input.closest('label');
    const host = label || input.closest('.row') || input;
    if (host.querySelector && host.querySelector(`.suggest-row[data-suggest-row="${field}"]`)) continue;
    const row = document.createElement('div');
    row.className = 'suggest-row';
    row.dataset.suggestRow = field;
    const buttonLabel = field === 'nl_no' ? '填下一课时' : 'AI 提示';
    row.innerHTML = `<button type="button" class="link small" data-suggest="${field}">${buttonLabel}</button><span class="muted"></span>`;
    if (label) label.appendChild(row);
    else host.insertAdjacentElement('afterend', row);
  }
  // The button asks for a fresh hint and replaces whatever is there.
  document.body.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-suggest]');
    if (!btn) return;
    const field = btn.dataset.suggest;
    const input = document.getElementById(SUGGEST_INPUTS[field])
      || (btn.closest('.regen') && btn.closest('.regen').querySelector('input, textarea'));
    if (!input) return;
    if (input.dataset.suggestScope !== 'course' && !S.pid) return;
    if (input.dataset.suggestScope === 'course' && !S.course) return;
    delete input.dataset.suggestTried;
    await busy(btn, '想一下…', () => requestHint(input, field, btn));
    if (!input.value.trim()) input.focus();
  });
  // No click needed: an empty field asks for its hint shortly after it gets focus, once.
  document.addEventListener('focusin', (e) => {
    const input = e.target;
    const field = input && input.dataset && input.dataset.suggestField;
    const ready = input.dataset.suggestScope === 'course' ? !!S.course : !!S.pid;
    if (!field || !ready || input.value.trim() || input.dataset.ghost || input.dataset.suggestTried) return;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      if (document.activeElement !== input || input.value.trim() || input.dataset.ghost) return;
      input.dataset.suggestTried = '1';
      const row = input.closest('label, .regen, .row') || document;
      const btn = row.querySelector ? row.querySelector(`[data-suggest="${field}"]`) : null;
      requestHint(input, field, btn, { quiet: true });
    }, 600);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    const input = e.target;
    if (!input || !input.dataset || !input.dataset.ghost) return;
    if (input.value.trim()) { clearGhost(input); return; }
    e.preventDefault();
    input.value = input.dataset.ghost;
    clearGhost(input);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  document.addEventListener('input', (e) => {
    const input = e.target;
    if (input && input.dataset && input.dataset.ghost && input.value.trim()) clearGhost(input);
  });
  document.addEventListener('blur', (e) => {
    const input = e.target;
    if (input && input.dataset && input.dataset.ghost) clearGhost(input);
  }, true);
}

async function init() {
  tuckNotes();
  S.meta = await api('GET', '/api/meta');
  $('#subject-select').innerHTML = '<option value="" disabled selected>请选择学科</option>'
    + S.meta.subjects.map((s) => `<option value="${s.id}">${esc(s.label || s.name)}</option>`).join('');
  $('#nc-subject').innerHTML = '<option value="" disabled selected>请选择学科</option>'
    + S.meta.subjects.map((s) => `<option value="${s.id}">${esc(s.label || s.name)}</option>`).join('')
    + '<option value="__custom">其他（自己填写）</option>';
  S.course = store.get('edu.course');
  $('#model-status').textContent = S.meta.model_ready
    ? `当前模型：出题与批改 ${S.meta.models.grader}，复核 ${S.meta.models.reviewer}`
    : '未配置模型：只能查看已有内容（设置 EDU_LLM_API_KEY 后重启服务）';
  bindEvents();
  bindHomeEvents();
  bindLogin();
  bindAdmin();
  bindResultFirst();
  bindExtras();
  bindSuggest();
  const me = await api('GET', '/api/me');
  S.userId = me.user?.id || '';
  S.host = me.host || null;
  if (S.host) {
    // Embedded in a host: its sign-in is the only one, and the brand links back to it.
    document.documentElement.classList.add('in-host');
    $('#host-home').href = S.host.home_url || '/';
    $('#host-name').textContent = S.host.name || '';
    $('#host-home').classList.remove('hidden');
    $('.host-sep').classList.remove('hidden');
    $('#logout-btn').classList.add('hidden');
    if (me.auth && !me.user) { window.location.href = S.host.login_url || S.host.home_url || '/'; return; }
  }
  if (me.auth && !me.user) { showLogin(); return; }
  S.isAdmin = !me.auth || me.user?.role === 'admin';
  $('#admin-btn').classList.toggle('hidden', !S.isAdmin);
  if (me.user) { $('#user-name').textContent = `${me.user.name}${me.user.role === 'admin' ? '（管理员）' : ''}`; $('#user-box').classList.remove('hidden'); }
  route = parseRoute();
  const pid = route.view === 'project' ? route.pid : store.get('edu.pid');
  const projects = await loadProjects(pid, false);
  if (route.view === 'project' && projects.some((p) => p.id === pid)) {
    await selectProject(pid, { tab: route.tab, aid: route.aid, round: route.round });  // the address bar wins over what was last open
  } else if (route.view === 'home' && !location.hash && store.get('edu.view') === 'project' && projects.some((p) => p.id === pid)) {
    await selectProject(pid);
  } else await showHome();
  window.addEventListener('hashchange', onHashChange);
}

// ---------- 网址路由：#/p/<项目>/<页面>[/a/<布置记录>] ----------
// 刷新、书签、后退键、把链接发给别人，都回到同一个地方；之前只记在浏览器的 localStorage 里。
const ROUTE_TABS = ['prep', 'questions', 'grading', 'analysis', 'review'];  // an old #/…/records link opens 01
let route = { view: 'home' };
function currentRoute() {
  if (S.view === 'project' && S.pid) {
    return `#/p/${S.pid}/${S.tab}${S.aid ? `/a/${S.aid}` : ''}${S.round && S.round >= 1 ? `/r/${S.round}` : ''}`;
  }
  if (S.view === 'admin') return '#/admin';
  return '#/';
}
function syncRoute() {
  document.body.dataset.view = S.view;
  $('#home-btn').setAttribute('aria-current', S.view === 'home' ? 'page' : 'false');
  const want = currentRoute();
  if (location.hash === want) return;
  S.hashEcho = want;
  if (!location.hash) history.replaceState(null, '', want);  // first load: no extra history entry
  else location.hash = want;
}
function parseRoute(hash = location.hash) {
  const path = hash.replace(/^#\/?/, '');
  if (!path) return { view: 'home' };
  if (path === 'admin') return { view: 'admin' };
  const m = /^p\/([\w-]+)(?:\/([\w-]+))?(?:\/a\/([\w-]+))?(?:\/r\/(\d+))?$/.exec(path);
  if (!m) return { view: 'home' };
  return {
    view: 'project',
    pid: m[1],
    tab: ROUTE_TABS.includes(m[2]) ? m[2] : 'prep',
    aid: m[3] || null,
    round: m[4] ? Number(m[4]) : null,
  };
}
async function onHashChange() {
  if (location.hash === S.hashEcho) { S.hashEcho = ''; return; }  // we wrote it ourselves
  const r = parseRoute();
  if (r.view === 'admin') { if (S.isAdmin) await showAdmin(); else await showHome(); return; }
  if (r.view === 'project') {
    const projects = await api('GET', '/api/projects');
    if (projects.some((p) => p.id === r.pid)) { await selectProject(r.pid, { tab: r.tab, aid: r.aid, round: r.round }); return; }
  }
  await showHome();
}

async function loadProjects(selectId, open = true) {
  const [projects, courses] = await Promise.all([api('GET', '/api/projects'), api('GET', '/api/courses')]);
  S.courses = Object.fromEntries(courses.map((c) => [c.id, c.title]));
  const sel = $('#project-select');
  // Grouped by course and named by topic: two tasks of the same course no longer read as two identical "备课".
  const groups = new Map();
  projects.forEach((p) => { const k = p.course_id || ''; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); });
  const label = (p) => [p.knowledge_module, p.lesson].filter(Boolean).join('｜') || p.title;
  sel.innerHTML = '<option value="">选择工作区…</option>' + [...groups].map(([cid, ps]) => `<optgroup label="${esc(S.courses[cid] || '单独项目（不属于课程）')}">`
    + ps.map((p) => `<option value="${p.id}">${esc(label(p))}（${esc(p.subject_name)}）</option>`).join('') + '</optgroup>').join('');
  const target = projects.find((p) => p.id === selectId) ? selectId : '';
  sel.value = S.view === 'project' ? target : '';
  if (open && target) await selectProject(target);
  return projects;
}

function showWelcome(on) {
  $('#admin').classList.add('hidden');
  $('#welcome').classList.toggle('hidden', !on);
  $('#home').classList.add('hidden');
  $('#workspace').classList.toggle('hidden', on || !S.pid || S.view !== 'project');
  if (on) $('#home').classList.add('hidden');
}

async function selectProject(pid, opts = {}) {
  if (pid !== S.pid) {
    rememberDraft();
    saveGradingDraft();
    S.gradingDraftKey = '';
    S.aid = null; S.pendingParent = null; S.matDraft = null; S.curTouched = false; S.round = null;
    S.gradeFailures = {};
    S.dirty.clear(); S.setupOpen = {};
    $$('.edit-area, .new-question-area').forEach((el) => { el.innerHTML = ''; });
    const draft = taskDrafts.get(pid);
    S.restoreDraft = draft || null;
    if (draft) {
      Object.entries(draft.fields).forEach(([sel, value]) => { $(sel).value = value; S.dirty.add(sel); });
      S.matDraft = draft.materials;
      if (S.dirty.size) S.setupOpen.prep = true;
    }
    if ($('#sub-csv')) $('#sub-csv').value = '';
    if ($('#ph-learner')) $('#ph-learner').value = '';
    S.photoFiles = [];
    S.photoDraft = null;
    S.photoBatchDraft = null;
  }
  S.pid = pid;
  S.view = 'project';
  if (opts.aid !== undefined) S.aid = opts.aid;
  if (opts.tab) S.tab = opts.tab;
  if (opts.round) { S.round = opts.round; S.showRound = opts.round; }
  store.set('edu.pid', pid);
  store.set('edu.view', 'project');
  $('#project-select').value = pid;
  $('#home').classList.add('hidden');
  $('#welcome').classList.add('hidden');
  $('#admin').classList.add('hidden');
  $('#workspace').classList.remove('hidden');
  showNote('');
  await refresh();
  window.scrollTo({ top: 0 });
}

// 老师打过字但还没保存的字段。刷新（添加材料、搜索课标、任何一次操作）都不能把输入清掉。
const COURSE_FIELDS = ['#course-module', '#course-lesson', '#course-scope', '#course-profile', '#course-notes'];
S.dirty = new Set();
// Kept only in this page's memory: switching tasks/rounds is safe, student content is not persisted to browser storage.
const taskDrafts = new Map();
const gradingDrafts = new Map();
function gradingKey(pid = S.pid, aid = S.aid, round = null) {
  const r = round || Number($('#g-round')?.value || S.round || S.overview?.latest_round || 1);
  return pid ? `${pid}|${aid || ''}|${r}` : '';
}
function saveGradingDraft(key = S.gradingDraftKey) {
  if (!key) return;
  syncPhotoDraftEdits();
  const subCsv = $('#sub-csv')?.value || '';
  const phLearner = $('#ph-learner')?.value || '';
  const photoFiles = S.photoFiles || [];
  const [kPid] = key.split('|');
  const photoDraft = S.photoDraft && (!S.photoDraft.pid || S.photoDraft.pid === kPid) ? S.photoDraft : null;
  const photoBatchDraft = S.photoBatchDraft && (!S.photoBatchDraft.pid || S.photoBatchDraft.pid === kPid) ? S.photoBatchDraft : null;
  if (subCsv.trim() || phLearner.trim() || photoFiles.length || photoDraft || photoBatchDraft) {
    gradingDrafts.set(key, { subCsv, phLearner, photoFiles, photoDraft, photoBatchDraft });
  } else gradingDrafts.delete(key);
}
function loadGradingDraft(key) {
  if (!key || S.gradingDraftKey === key) return;
  if (S.gradingDraftKey) saveGradingDraft(S.gradingDraftKey);
  S.gradingDraftKey = key;
  const d = gradingDrafts.get(key);
  if ($('#sub-csv')) $('#sub-csv').value = d?.subCsv || '';
  if ($('#ph-learner')) $('#ph-learner').value = d?.phLearner || '';
  S.photoFiles = d?.photoFiles || [];
  S.photoDraft = d?.photoDraft || null;
  S.photoBatchDraft = d?.photoBatchDraft || null;
}
function storeTranscribedDraft(origin, kind, res) {
  res.pid = origin.pid;
  res.aid = origin.aid;
  res.round = origin.round;
  const key = gradingKey(origin.pid, origin.aid, origin.round);
  const curRound = Number($('#g-round')?.value || S.round || S.overview?.latest_round || 1);
  const onSameScope = S.view === 'project' && S.pid === origin.pid && (S.aid || '') === origin.aid && curRound === origin.round;
  if (onSameScope) {
    S.gradingDraftKey = key;
    if (kind === 'batch') { S.photoBatchDraft = res; S.photoDraft = null; }
    else { S.photoDraft = res; S.photoBatchDraft = null; }
    saveGradingDraft(key);
    renderPhotoDraft();
    return true;
  }
  const prev = gradingDrafts.get(key) || { subCsv: '', phLearner: '', photoFiles: [], photoDraft: null, photoBatchDraft: null };
  if (kind === 'batch') { prev.photoBatchDraft = res; prev.photoDraft = null; }
  else { prev.photoDraft = res; prev.photoBatchDraft = null; }
  gradingDrafts.set(key, prev);
  toast('原课时的试卷识别已完成，切回原课时原轮次即可核对导入');
  return false;
}
// 试卷导入的结果提示：导入了几道、估计试卷有几道、哪些题没整理出来、哪些整理了但无法使用。
function importPaperMessage(r) {
  const n = (r.questions || []).length;
  const missing = r.missing || [];
  const dropped = r.dropped || [];
  const parts = [r.expected_count && r.expected_count !== n ? `导入了 ${n} 道题（试卷约 ${r.expected_count} 道）` : `导入了 ${n} 道题`];
  if (missing.length) parts.push(`第 ${missing.join('、')} 题没有整理出来，请在 02 用“手工添加题目”补上`);
  if (dropped.length) parts.push(`${dropped.length} 道无法使用：${dropped.join('；')}`);
  return { text: parts.join('；'), warn: missing.length > 0 || dropped.length > 0 };
}
function syncPhotoDraftEdits() {
  const host = $('#ph-draft');
  if (!host) return;
  if (S.photoBatchDraft && S.photoBatchDraft.pid === S.pid) {
    const cards = $$('.batch-paper', host);
    if (cards.length) {
      const byIdx = Object.fromEntries(S.photoBatchDraft.items.map((x) => [String(x.index), x]));
      cards.forEach((card) => {
        const it = byIdx[card.dataset.batchIdx];
        if (!it || it.error) return;
        const inp = $('.batch-learner', card);
        if (inp) it.learner = inp.value;
        const byNo = Object.fromEntries((it.answers || []).map((a) => [String(a.question_no), a]));
        $$('textarea[data-no]', card).forEach((t) => {
          const a = byNo[t.dataset.no];
          if (a) a.text = t.value;
        });
        $$('input.ph-blank[data-blank-no]', card).forEach((cb) => {
          const a = byNo[cb.dataset.blankNo];
          if (a) a.blank = cb.checked;
        });
      });
    }
  }
  if (S.photoDraft && S.photoDraft.pid === S.pid && $('#ph-import', host)) {
    const inp = $('#ph-single-learner', host);
    if (inp) S.photoDraft.learner = inp.value;
    const byNo = Object.fromEntries((S.photoDraft.answers || []).map((a) => [String(a.question_no), a]));
    $$('textarea[data-no]', host).forEach((t) => {
      const a = byNo[t.dataset.no];
      if (a) a.text = t.value;
    });
    $$('input.ph-blank[data-blank-no]', host).forEach((cb) => {
      const a = byNo[cb.dataset.blankNo];
      if (a) a.blank = cb.checked;
    });
  }
}

function rememberDraft() {
  if (!S.pid) return;
  saveGradingDraft();
  const fields = Object.fromEntries([...S.dirty].map((sel) => [sel, $(sel).value]));
  const editors = [...snapshotEditors(), ...(S.restoreDraft?.editors || [])];
  if (Object.keys(fields).length || editors.length || S.matDraft) {
    taskDrafts.set(S.pid, { fields, editors, materials: S.matDraft });
  } else taskDrafts.delete(S.pid);
}
function hasUnsavedDrafts() {
  return S.dirty.size
    || snapshotEditors().length
    || !!S.photoDraft
    || !!S.photoBatchDraft
    || !!($('#sub-csv')?.value || '').trim()
    || [...taskDrafts.values()].some((d) => Object.keys(d.fields).length || d.editors.length)
    || [...gradingDrafts.values()].some((d) => d.photoDraft || d.photoBatchDraft || (d.subCsv || '').trim());
}
function setCourseField(sel, value) {
  const el = $(sel);
  if (!el || S.dirty.has(sel)) return;  // what the teacher typed wins until saved
  el.value = value || '';
}
function markCourseDirty(el) {
  if (!el || !COURSE_FIELDS.includes(`#${el.id}`)) return;
  S.dirty.add(`#${el.id}`);
  showDirty();
}
function clearCourseDirty() { S.dirty.clear(); if (taskDrafts.has(S.pid)) taskDrafts.get(S.pid).fields = {}; showDirty(); }
function showDirty() {
  const note = $('#dirty-note');
  if (note) note.classList.toggle('hidden', !S.dirty.size);
}

// 正在编辑的表单：把输入框里的当前值一起带走，刷新后放回原处，而不是清空。
function snapshotEditors() {
  return $$('.edit-area, .new-question-area').filter((el) => el.innerHTML.trim()).map((el) => {
    const clone = el.cloneNode(true);
    const live = $$('input, textarea, select', el);
    const copy = $$('input, textarea, select', clone);
    live.forEach((node, i) => {
      const c = copy[i];
      if (!c) return;
      if (node.tagName === 'SELECT') [...c.options].forEach((o, j) => { o.selected = !!node.options[j]?.selected; });
      else if (node.type === 'checkbox' || node.type === 'radio') { if (node.checked) c.setAttribute('checked', ''); else c.removeAttribute('checked'); }
      else if (node.tagName === 'TEXTAREA') c.textContent = node.value;
      else c.setAttribute('value', node.value);
    });
    const item = el.closest('[data-id]');
    return { id: item ? item.dataset.id : '', global: el.classList.contains('new-question-area'), html: clone.innerHTML };
  });
}
function restoreEditors(saved) {
  saved.forEach((e) => {
    const host = e.id ? document.querySelector(`[data-id="${e.id}"]`) : null;
    const target = e.global ? $('.new-question-area') : host ? $('.edit-area', host) : null;
    if (target && !target.innerHTML.trim()) target.innerHTML = e.html;  // never overwrite a form that is already open
  });
}
// A form that has just been submitted is closed before the refresh, so it is not restored as if unsaved.
function closeEditors(item) {
  S.restoreDraft = null;
  if (taskDrafts.has(S.pid)) taskDrafts.get(S.pid).editors = [];
  if (item) $$('.edit-area', item).forEach((x) => { x.innerHTML = ''; });
}

async function refresh() {
  if (!S.pid || S.view !== 'project') return;
  S.overview = await api('GET', `/api/projects/${S.pid}${S.aid ? `?assignment_id=${encodeURIComponent(S.aid)}` : ''}`);
  S.aid = S.overview.assignment_id || null;
  const p = S.overview.project;
  S.subject = S.meta.subjects.find((s) => s.id === p.subject)
    || { id: p.subject, name: p.subject_name, types: p.question_types, tags: S.meta.common_tags };
  renderOverview();
  await renderTab();
}

// ---------- 布置记录 (assignment scope) ----------

const scopeQS = () => (S.aid ? `&assignment_id=${encodeURIComponent(S.aid)}` : '');
const scoped = (body) => (S.aid ? { ...body, assignment_id: S.aid } : body);
const currentAssignment = () => (S.overview?.assignments || []).find((a) => a.id === S.aid) || null;

function renderScope() {
  // 一节课的闭环 has no class or assignment picker (LESSON_LOOP_DESIGN.md 4.3). A lesson made before this version
  // that holds only class assignments opens on its latest one; the picker and the version notices stay hidden.
  $('#scope-bar').classList.add('hidden');
  $('#scope-updates').classList.add('hidden');
  renderCrumbs(currentAssignment());
  const a = currentAssignment();
  ['#g-round', '#a-round', '#r-round'].forEach((sel) => {
    const el = $(sel);
    if (a) { if (![...el.options].some((x) => x.value === String(a.round))) el.insertAdjacentHTML('beforeend', `<option value="${a.round}">第 ${a.round} 轮</option>`); el.value = String(a.round); }
    el.disabled = !!a;
  });
}

const STAGES = ['prep', 'questions', 'grading', 'analysis', 'review'];
const STAGE_NAME = { prep: '备课设计', questions: '出题改题', grading: '作业批改', analysis: '学情分析', review: '讲题答疑' };
// 下一步 = the arrow to the next big stage of the teaching loop, never a step inside the current page.
const CONTINUE = {
  prep: [{ label: '按本课目标出题', tab: 'questions' }],
  questions: [{ label: '准备批改', tab: 'grading' }],
  grading: [{ label: '汇总学情', tab: 'analysis' }],
  analysis: [{ label: '准备针对性讲评，定位讲解重点', tab: 'review' }],
  review: [
    { label: '生成对应的巩固练习', tab: 'review', target: '#practice' },
    { label: '进入下一课时 · 优化后续备课', action: 'next-lesson' },
  ],
};

function currentStage() {
  const step = S.overview.next.find((x) => STAGES.includes(x.tab) && !x.optional);
  return step ? step.tab : null;
}

// Pages about student work (03-05) name the class of the assignment being looked at; the lesson plan and the
// questions are shared content and name the class the task was started for.
function renderCrumbs(a) {
  const o = S.overview;
  const cls = a ? a.class_name : o.class_name;
  $('#project-crumbs').innerHTML = `<a data-home="1">我的教学</a>${o.course ? ` › ${esc(o.course.title)}` : ''}`;
  // The lesson line: subject, grade and the class; the round has its own switch.
  $('#project-meta').textContent = [o.project.subject_name, o.project.grade, cls].filter(Boolean).join(' · ');
}

// "对数函数｜第 2 课时｜第 2 轮" already names its round: don't add "（第 2 轮）" again.
function assignmentLabel(x) {
  const named = new RegExp(`第\\s*${x.round}\\s*轮`).test(x.title);
  return `${x.class_name} · ${x.title}${x.round > 1 && !named ? `（第 ${x.round} 轮）` : ''}`;
}

function renderOverview() {
  const o = S.overview;
  renderCrumbs(null);
  $('#project-title').textContent = o.project.title;
  const cur = currentStage();
  $$('#tabs button[data-tab]').forEach((b) => {
    const tab = b.dataset.tab;
    if (!STAGES.includes(tab)) return;
    b.classList.toggle('done', !!o.stages[tab]);
    b.classList.toggle('current', tab === cur);
    // 待办 marks where the loop's next unfinished step is, whichever page is open; the tooltip names that step.
    const waiting = tab === cur ? o.next.find((x) => x.tab === tab && !x.optional) : null;
    b.title = waiting ? `待办：${waiting.label}` : '';
    $('.mark', b).textContent = o.stages[tab] ? '✓' : String(STAGES.indexOf(tab) + 1).padStart(2, '0');
  });
  // 需要更新 is shown on the stage it belongs to; the tab carries how many (LESSON_LOOP_DESIGN.md 6.4).
  const perTab = {};
  o.stale.forEach((m) => { const t = STALE_TAB[m.type]; if (t) perTab[t] = (perTab[t] || 0) + 1; });
  $$('#tabs button[data-tab]').forEach((b) => {
    let badge = $('.badge', b);
    if (!badge) { badge = document.createElement('span'); badge.className = 'badge'; b.append(badge); }
    const n = perTab[b.dataset.tab] || 0;
    badge.textContent = n;
    badge.title = n ? `${n} 项结果需要更新` : '';
    badge.classList.toggle('hidden', !n);
  });
  $('#tabs').classList.toggle('desktop-hidden', !!o.course?.id);
  syncActiveRailLesson();
  if (!$('#project-edit').classList.contains('hidden')) renderProjectEdit();
  $('#project-copy').classList.add('hidden');
}

function currentAction() {
  const o = S.overview, tab = S.tab;
  const step = (label, target, stage = tab) => ({ label, target, tab: stage });
  const block = (o.blockers || {})[tab];
  if (block?.blocked) return block.action;
  const pending = o.next.find((x) => x.tab === tab && !x.optional);
  if (pending && ['grading', 'analysis'].includes(tab)) return pending;
  if (tab === 'prep') return o.counts.lesson_plan.total
    ? step('审阅并确认教案', '#lesson-plan')
    : o.project.knowledge_module || o.materials ? step('生成教案', '#draft-lesson-plan') : step('填写要求，准备生成教案', '#course-module');
  if (tab === 'questions') return o.counts.question.total ? step('核对题目与评分标准', '#questions')
    : !(o.counts.lesson_plan.total || o.project.knowledge_module || o.project.lesson_scope || o.materials)
      ? step('写下练习的主题', '#q-topic') : step('设置出题要求，生成题目', '#generate-questions');
  if (tab === 'grading') return step(o.review_queue ? `处理 ${o.review_queue} 道题的复核` : '导入作答并批改', o.review_queue ? '#queue' : '#sub-csv');
  if (tab === 'analysis') return step('查看学情与共性问题', '#analysis');
  if (tab === 'review') {
    if (o.counts.review_plan.total) return step('审阅讲评稿', '#review-plans');
    if (o.counts.problem_pattern.confirmed) return step('准备针对性讲评', '#draft-review');
    // Answers already came in: the lecture comes from this round's 学情, so send the teacher to the step that is
    // missing there rather than to the cold-start "paste a question" form.
    if (loopActive()) {
      const missing = o.next.find((x) => ['grading', 'analysis'].includes(x.tab) && !x.optional);
      return missing ? { ...missing, label: `先到 ${String(STAGES.indexOf(missing.tab) + 1).padStart(2, '0')} ${STAGE_NAME[missing.tab]}：${missing.label}` }
        : step('先到 04 学情分析：确认共性问题', '#patterns', 'analysis');
    }
    return step('输入题目，准备讲解', '#ex-question');
  }
  return null;
}

// Student work exists in the current scope: 讲评 follows the loop instead of starting from a pasted question.
function loopActive() {
  const c = S.overview.counts;
  return c.submission.total > 0 || c.problem_pattern.total > 0;
}

// One rule for every stage heading:
//   - stage done      -> the green 下一步 button(s) to the next stage;
//   - stage not done  -> nothing: what to do is on the page itself, and the tab marked 待办 shows where the loop is;
//   - model running   -> a quiet "……中" line.
// A page that cannot be used yet says why in the one banner under the heading (renderBlocker), never up here.
function renderContinue() {
  const box = $(`#tab-${S.tab} .continue`);
  if (!box) return;
  const o = S.overview;
  const running = [...jobs].find((j) => j.pid === S.pid && j.tab === S.tab && j.view === 'project');
  if (running) { box.innerHTML = `<span class="head-running">${esc(running.label.replace(/中$/, ''))}中…</span>`; return; }
  // A later lesson only needs this lesson's 学情 (in any round), so it stays open after 再练 starts round 2.
  const hasStatus = o.counts.problem_pattern.confirmed > 0 || !!o.next_lesson;
  if (!o.stages[S.tab]) {
    // 再练开了新一轮、本轮讲评还没确认时，“进入下一课时”仍然可用：它只依赖本课已有的学情。
    box.innerHTML = S.tab === 'review' && hasStatus && o.stages.round > 1
      ? `<div class="row-btns"><button class="continue-btn ghost" data-continue="1">下一步：${esc(o.next_lesson ? `进入下一课时（${o.next_lesson.title}）` : CONTINUE.review[1].label)} →</button></div>`
      : '';
    return;
  }
  // 学情分析页只有在存在“已确认的共性问题”时，才引导进入整卷针对性讲评；
  // 若本轮未归纳出共性问题，改为提供“按单题直接讲解”，避免跳过去后“生成讲评稿”按钮不可用。
  if (S.tab === 'analysis' && !o.counts.problem_pattern.confirmed) {
    box.innerHTML = o.counts.problem_pattern.total
      ? ''
      : `<div class="row-btns"><button class="continue-btn ghost" data-go-tab="review" data-go-target="#ex-question">按具体题目直接讲题 →</button></div>`;
    return;
  }
  const buttons = CONTINUE[S.tab]
    .map((g) => (g.action === 'next-lesson' && o.next_lesson ? { ...g, label: `进入下一课时（${o.next_lesson.title}）` } : g))
    .map((g, i) => `<button class="continue-btn${i ? ' ghost' : ''}" data-continue="${i}"${g.action === 'next-lesson' && !hasStatus ? ' disabled' : ''}>下一步：${esc(g.label)} →</button>`)
    .join('');
  box.innerHTML = `<div class="row-btns">${buttons}</div>`;
}

async function renderTab() {
  // Open edit forms survive any re-render (an action elsewhere, switching tabs and back), within one project.
  const editors = S.editorsPid === S.pid ? snapshotEditors() : [];
  S.editorsPid = S.pid;
  $$('#tabs button').forEach((b) => {
    const on = b.dataset.tab === S.tab;
    b.classList.toggle('active', on);
    if (on) {
      b.classList.remove('news');
      b.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
    }
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(on));
    b.setAttribute('aria-controls', `tab-${b.dataset.tab}`);
  });
  syncActiveRailLesson();
  $$('.tab').forEach((t) => {
    t.classList.toggle('hidden', t.id !== `tab-${S.tab}`);
    t.setAttribute('role', 'tabpanel');
  });
  if (!STAGES.includes(S.tab)) S.tab = 'prep';
  const fn = { prep: renderPrep, questions: renderQuestions, grading: renderGrading, analysis: renderAnalysis, review: renderReview }[S.tab];
  renderScope();
  try { await fn(); await renderSidebarLessons(); } catch (e) { toast(e.message, true); }
  S.showRound = null;  // used once by this render's round selects; the selects keep it afterwards
  restoreEditors(editors);
  if (S.restoreDraft) {
    restoreEditors(S.restoreDraft.editors);
    S.restoreDraft.editors = S.restoreDraft.editors.filter((e) => {
      const host = e.id ? document.querySelector(`[data-id="${e.id}"]`) : null;
      return !(e.global ? $('.new-question-area') : host && $('.edit-area', host));
    });
  }

  showDirty();
  renderScope();
  renderRoundBar();
  renderStale();
  renderBlocker();
  renderContinue();
  syncRoute();
}

// 跳步: a page whose earlier stage is missing says, in one banner under the heading, what is missing and offers the
// way to it. Every button names the page it goes to (去 02 ……), so nothing reads as an action of this page.
const stageNo = (tab) => String(STAGES.indexOf(tab) + 1).padStart(2, '0');
function whereTo(step) {
  const label = step.label.replace(/^先到 0\d\s*/, '');
  return step.tab === S.tab ? label : `去 ${stageNo(step.tab)} ${label}`;
}
function renderBlocker() {
  const pane = $(`#tab-${S.tab}`);
  if (!pane || !STAGES.includes(S.tab)) return;
  let box = $('.blocker', pane);
  if (!box) { box = document.createElement('div'); box.className = 'banner blocker'; $('.stage-head', pane).after(box); }
  const o = S.overview;
  const b = (o.blockers || {})[S.tab];
  box.classList.toggle('hidden', !(b && b.blocked));
  if (!b || !b.blocked) return;
  const soft = S.tab === 'analysis';  // 汇总 still works without gradings: it lists likely pitfalls
  box.classList.toggle('warn', !soft);
  box.classList.toggle('info', soft);
  // 缺什么就在当前页补: on 03 a missing paper is imported right here; what it yields shows in 02.
  const here = [b.action, b.alt].filter(Boolean).find((w) => w.target === '#g-paper-text');
  box.classList.toggle('stack', !!here);
  if (here) {
    const other = [b.action, b.alt].filter((w) => w && w !== here);
    box.innerHTML = `<div>${esc(b.reason)}可以在这里导入现成试卷${other.length ? '，或者' + other.map((w) => esc(whereTo(w))).join('、') : ''}。</div>
      <textarea id="g-paper-text" rows="5" placeholder="粘贴试卷文字，或点击下方上传试卷图片 / PDF 识别；导入后核对题目和评分要点"></textarea>
      <div class="row-btns"><button class="small" id="g-import-paper">导入试卷</button>
      <label class="button secondary small" style="cursor:pointer">上传试卷图片 / PDF 识别<input type="file" id="g-paper-file" accept=".pdf,application/pdf,image/jpeg,image/png,image/webp" multiple class="hidden"></label>
      ${other.map((w) => `<button class="small secondary" data-block="${w === b.action ? 'action' : 'alt'}">${esc(whereTo(w))} →</button>`).join('')}</div>`;
    return;
  }
  // Two ways out (e.g. 出题 or 导入现成试卷) are a real choice: two buttons of the same weight, each going straight to
  // its own place, even when both are on the same page.
  const ways = [b.action, b.alt].filter(Boolean);
  box.innerHTML = `<div>${esc(b.reason)}${soft && !o.counts.submission.total ? '现在汇总只会列出可能的易错点。' : ''}${ways.length > 1 ? '可以选择：' : ''}</div>
    <div class="row-btns">${ways.map((w, i) => `<button class="small" data-block="${i ? 'alt' : 'action'}">${esc(whereTo(w))} →</button>`).join('')}</div>`;
}

async function goNext(step, job = null) {
  S.tab = step.tab;
  if (job) { job.tab = step.tab; job.pid = S.pid; job.view = S.view; }
  showNote('');
  await renderTab();
  let el = $(step.target);
  if (!el) return;
  const setup = el.closest('.setup.folded');
  if (setup) { S.setupOpen[S.tab] = true; await renderTab(); el = $(step.target); }
  const details = el.closest('details');
  if (details) details.open = true;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.remove('flash');
  void el.offsetWidth;  // restart the animation
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1700);
  if (el.matches('input, textarea')) el.focus({ preventScroll: true });
}

function renderProjectEdit() {
  const p = S.overview.project;
  const locked = S.overview.counts.question.total > 0;
  $('#project-edit').innerHTML = `<h3>编辑这节课</h3><div class="grid-form">
    <label>名称<input class="pe-title" value="${esc(p.title)}"></label>
    <label>学科<select class="pe-subject" ${locked ? 'disabled' : ''}>${S.meta.subjects.some((s) => s.id === p.subject) ? '' : `<option value="${esc(p.subject)}" selected>${esc(p.subject_name)}</option>`}${S.meta.subjects.map((s) => `<option value="${s.id}" ${s.id === p.subject ? 'selected' : ''}>${esc(s.label || s.name)}</option>`).join('')}</select></label>
    <label>年级<input class="pe-grade" value="${esc(p.grade)}"></label>
    <label class="wide">老师说明<textarea class="pe-notes" rows="2">${esc(p.notes)}</textarea></label>
    ${locked ? '<div class="wide muted">这节课已经有题目，学科不能再改。</div>' : ''}
    <div class="wide"><button data-act="save-project">保存</button> <button class="secondary" data-act="close-project-edit">取消</button></div></div>`;
}

// ---------- 做完的阶段先看结果 ----------
// Once a stage is done, its result comes first and the inputs fold into one summary line. The teacher can
// open them again to change something; "下一步" jumps that point into the inputs open them automatically.
S.setupOpen = {};
function applyResultFirst(tab, summary, hasResult, openLabel = '修改要求与材料', keepOpen = false) {
  const pane = $(`#tab-${tab}`);
  const kind = { prep: 'lesson_plan', questions: 'question', grading: 'grading', analysis: 'analysis', review: 'review_plan' }[tab];
  const done = hasResult ?? !!S.overview.counts[kind]?.total;
  const open = !done || keepOpen || !!S.setupOpen[tab] || (tab === 'prep' && !!S.dirty.size);
  pane.classList.toggle('result-first', done && !open);
  $$('.setup', pane).forEach((el) => el.classList.toggle('folded', !open));
  const bar = $(`#${tab}-setup-bar`);
  bar.classList.toggle('hidden', !done);
  bar.innerHTML = `<div class="setup-summary">${summary}</div>
    <button class="small ${open ? 'link' : 'secondary'}" data-setup-toggle="${tab}">${open ? '收起' : openLabel}</button>`;
}

// ---------- 01 备课设计 ----------

async function renderPrep() {
  const p = S.overview.project;
  const chinese = p.subject_name === '语文';
  const math = p.subject_name === '数学';
  $('#course-module').placeholder = chinese ? '例如：小说阅读' : math ? '例如：对数函数' : '例如：本单元的主题';
  $('#course-scope').placeholder = chinese ? '例如：分析人物形象与叙述视角' : math ? '例如：对数函数的图象与性质' : '这节课具体要教什么';
  $('#course-profile').placeholder = chinese ? '例如：能概括情节，但不善于结合原文分析人物' : math ? '例如：刚学完指数函数，定义域意识薄弱' : '学生已经掌握什么，哪些地方需要帮助';
  $('#course-notes').placeholder = '例如：增加课堂讨论，安排基础巩固练习';
  $('#curriculum-q').placeholder = chinese ? '搜索课标条目，例如：文学阅读' : math ? '搜索课标条目，例如：基本不等式' : '输入本学科的关键词搜索课标';
  setCourseField('#course-module', p.knowledge_module);
  setCourseField('#course-lesson', p.lesson);
  setCourseField('#course-profile', p.learner_profile);
  setCourseField('#course-notes', p.notes);
  setCourseField('#course-scope', p.lesson_scope);
  await renderCurriculum();
  // Only 进入下一课时 brings 学情 into a lesson (LESSON_LOOP_DESIGN.md 8); 本班学情 across lessons is not shown.
  renderCarryover(p.carryover || null);
  const [mats, plans] = await Promise.all([
    api('GET', `/api/projects/${S.pid}/materials`),
    api('GET', `/api/projects/${S.pid}/lesson-plans`),
  ]);
  const mp = p.material_prefs || {};
  const off = new Set(mp.exclude || []);
  // 勾选和"只用某章节"改了还没保存的，重新渲染时按老师改过的来，不被服务器上的旧值盖掉
  S.matDraft = S.matDraft || { focus: {}, use: {} };
  const focusOf = (id) => (id in S.matDraft.focus ? S.matDraft.focus[id] : ((mp.focus || {})[id] || ''));
  const useOf = (id) => (id in S.matDraft.use ? S.matDraft.use[id] : !off.has(id));
  $('#materials').innerHTML = mats.length
    ? mats.map((m) => `<div class="item" data-mat="${m.id}"><div class="item-head"><label class="inline"><input type="checkbox" class="mat-use" ${useOf(m.id) ? 'checked' : ''}> <b>${esc(m.filename)}</b></label>
        <span><span class="pill">${m.chars} 字</span>${m.scope === 'course' ? ' <span class="pill info">课程资料</span>' : ''}</span></div>
        <div class="kv">${esc(m.text)}${m.chars > 400 ? '…' : ''}</div>
        <input class="mat-focus" placeholder="只用某章节或关键词（选填），例如：第二章 对数" value="${esc(focusOf(m.id))}"></div>`).join('')
    : '<p class="empty-inline">暂未添加材料，可直接点右上角上传文档/教案图片，或在下方粘贴文字。</p>';
  const matAdd = $('#material-add-details');
  if (matAdd) matAdd.open = !mats.length || !!$('#material-text').value.trim();
  $('#material-prefs-row').classList.toggle('hidden', !mats.length);
  $('#lesson-plan').innerHTML = plans.length
    ? lessonPlanItem(plans[0])
    : '<div class="empty">填写课时信息后点“生成备课方案”：教学目标、重点难点和课堂活动会一起生成，你可以修改后整体确认。</div>';
  // Once there is a plan, starting over belongs with changing the requirements (修改要求与材料), not next to the
  // plan where one click rewrote everything the teacher had just read.
  $('#draft-lesson-plan').classList.toggle('hidden', !!plans.length);
  $('#regen-plan').classList.toggle('hidden', !plans.length);
  renderExport('#prep-export', ['lesson_plan'], !!(plans.length && plans[0].confirmed_version));
  $('#revise-row').classList.toggle('hidden', !plans.length);
  if (plans.length) {
    const pc = plans[0].content;
    if (S.planId !== plans[0].id) $('#plan-ai-notes').innerHTML = '';  // notes were about another version
    S.planId = plans[0].id;
    $('#revise-target').innerHTML = [
      ...pc.objectives.map((o, i) => `<option value="objective:${o.id}">目标 ${i + 1}</option>`),
      ...(pc.activities || []).map((x, i) => `<option value="activity:${i + 1}">活动 ${i + 1}：${esc(x.name)}</option>`),
      ...(pc.examples || []).map((x, i) => `<option value="example:${i + 1}">例题 ${i + 1}</option>`),
      ...(pc.exit_check || []).map((x, i) => `<option value="check:${i + 1}">当堂检测第 ${i + 1} 题</option>`),
      '<option value="key_points">重点</option>', '<option value="difficulties">难点</option>', '<option value="notes">备注</option>',
    ].join('');
  }
  const cur = (p.curriculum && !p.curriculum.off && p.curriculum.ids) ? p.curriculum.ids.length : 0;
  const used = mats.filter((m) => !off.has(m.id)).length;
  applyResultFirst('prep', [
    `<b>课时信息</b>　${esc([p.knowledge_module, p.lesson].filter(Boolean).join(' · ') || '未填写')}`,
    p.lesson_scope ? esc(p.lesson_scope) : '',
    p.has_curriculum ? (cur ? `课标 ${cur} 条` : '不参考课标') : '',
    mats.length ? `材料 ${used}/${mats.length} 份` : '没有材料',
    p.carryover ? '参考上一课时学情' : '',
  ].filter(Boolean).join('<span class="sep">·</span>'));
  const others = S.overview.offerings.filter((o) => o.id !== p.offering_id);
  const adopted = plans.length && plans[0].confirmed_version;
  // 用于其他班 belongs to the multi-class design; this version has one class (LESSON_LOOP_DESIGN.md 2.2).
  $('#use-plan-row').classList.toggle('hidden', true || !(p.course_id && others.length && adopted));
  $('#use-plan-class').innerHTML = others.map((o) => `<option value="${o.id}">${esc(o.class_name)}</option>`).join('');
}

function renderCarryover(c) {
  const box = $('#carryover-card');
  box.classList.toggle('hidden', !c);
  if (!c) return;
  const pats = c.patterns.map((x) => `<li><b>${esc(x.name)}</b> <span class="pill">${esc(x.affected)} 人</span> <span class="pill ${x.after_practice.includes('仍有') ? 'warn' : ''}">${esc(x.after_practice)}</span><div class="muted">${esc(x.description)}</div></li>`).join('');
  box.innerHTML = `<div class="card-head"><h3>上一课时的学情（已带入）</h3><button class="link" data-open-project="${esc(c.from_project)}">回到上一课时</button></div>
    <p class="muted">来自「${esc(c.from_title)}」。生成备课方案时会参考这些问题，安排简短的回顾或巩固。</p>
    ${c.summary ? `<p>${esc(c.summary)}</p>` : ''}
    ${pats ? `<ul class="carry-list">${pats}</ul>` : ''}
    ${c.review_focus.length ? `<p class="muted">上一课时讲评重点：${c.review_focus.map(esc).join('；')}</p>` : ''}`;
}

function nextLessonName(lesson) {
  const m = /第\s*(\d+)\s*课时/.exec(lesson || '');
  return m ? lesson.replace(/第\s*\d+\s*课时/, `第 ${Number(m[1]) + 1} 课时`) : '';
}

async function openNextLesson() {
  const o = S.overview;
  if (o.next_lesson) { S.tab = 'prep'; await loadProjects(o.next_lesson.id); return; }
  const card = $('#next-lesson-card');
  $('#nl-module').value = o.project.knowledge_module || '';
  $('#nl-lesson').value = nextLessonName(o.project.lesson);
  const pats = (await api('GET', `/api/projects/${S.pid}/patterns`)).filter((x) => x.confirmed_version);
  $('#nl-carry-summary').innerHTML = `<div class="muted">将带入：已确认的共性问题 ${pats.length} 个${pats.length ? `（${pats.map((x) => esc(x.content.name)).join('、')}）` : ''}、学情概述、讲评重点和本课目标。</div>`;
  card.classList.remove('hidden');
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function courseInfo() {
  const info = {
    knowledge_module: $('#course-module').value, lesson: $('#course-lesson').value,
    learner_profile: $('#course-profile').value, notes: $('#course-notes').value, lesson_scope: $('#course-scope').value,
  };
  if (S.curTouched) {
    info.curriculum_ids = $$('#curriculum-list input:checked').map((i) => i.value);
    info.curriculum_off = $('#curriculum-off').checked;
  }
  return info;
}

// 对应课标: suggested items for the course info; the teacher's ticks are saved with the course info.
async function renderCurriculum(q) {
  const box = $('#curriculum-box');
  const p = S.overview.project;
  box.classList.toggle('hidden', !p.has_curriculum);
  if (!p.has_curriculum) return;
  const dirty = q !== undefined || S.curTouched;
  const keep = dirty ? $$('#curriculum-list input:checked').map((i) => ({ id: i.value, html: i.closest('.cur-item').outerHTML })) : [];
  const r = await api('GET', `/api/projects/${S.pid}/curriculum${q !== undefined ? `?q=${encodeURIComponent(q)}` : ''}`);
  if (q === undefined && !dirty) S.curTouched = false;  // ticks changed but not saved stay marked as changed
  // 义务教育 standards are OCR of scanned PDFs: say so, so a teacher checks a quotation before relying on it
  $('#curriculum-src').innerHTML = `依据<a href="${esc(r.source_url)}" target="_blank" rel="noopener">${esc(r.title)}</a>（${esc(r.stage)}；${esc(r.scope)}）`
    + (r.text_source ? ` <span class="pill" title="${esc(r.text_source)}">扫描版识别</span>` : '');
  $('#curriculum-note').textContent = q !== undefined
    ? `“${q}”的搜索结果，勾选后保存课时信息。`
    : r.weak ? '没有找到明确对应的课标条目：请从下面勾选或换个说法搜索；都不勾选时，备课方案不受课标约束。'
    : r.chosen_by === 'teacher' ? '按你勾选的条目生成。目标会标出依据哪一条，要求不能高于课标用词。'
      : r.chosen_by === 'model'
        ? (r.selected.length ? '已按课时信息核对过对应条目，生成时使用勾选的条目；可以增减，保存后以你的选择为准。'
          : `课标里没有直接对应本课时的条目${r.note ? `（${r.note}）` : ''}。可以从下面勾选，或勾选“不参考课标”。`)
        : '按课时信息初步匹配；生成备课方案前会再核对一遍。你也可以直接增减，保存后以你的选择为准。';
  const selected = new Set(dirty ? keep.map((k) => k.id) : r.selected);
  const row = (it) => `<label class="cur-item">
      <input type="checkbox" value="${esc(it.id)}" ${selected.has(it.id) ? 'checked' : ''}>
      <span><b>${esc(it.label)}</b>${it.optional ? ' <span class="pill">选学</span>' : ''}<span class="muted"> · 第 ${it.page} 页</span><br>${esc(it.text)}</span></label>`;
  const rest = r.items.filter((it) => !keep.some((k) => k.id === it.id));
  const picked = rest.filter((it) => selected.has(it.id)).map(row);
  const others = rest.filter((it) => !selected.has(it.id)).map(row);
  // Only the ticked items are shown; other candidates stay folded so the page stays calm.
  $('#curriculum-list').innerHTML = keep.map((k) => k.html).join('') + picked.join('')
    + (others.length ? `<details class="cur-more" ${q !== undefined && !picked.length ? 'open' : ''}><summary>其他可能相关的条目（${others.length}）</summary>${others.join('')}</details>` : '')
    + (!keep.length && !rest.length ? '<div class="empty">没有匹配的课标条目，换个说法搜索，或勾选“不参考课标”。</div>' : '');
  $('#curriculum-off').checked = r.off;
  box.classList.toggle('off', r.off);
}

async function saveCourseInfo() {
  const info = courseInfo();
  const p = S.overview.project;
  const changed = info.knowledge_module !== (p.knowledge_module || '') || info.lesson !== (p.lesson || '')
    || info.learner_profile !== (p.learner_profile || '') || info.notes !== (p.notes || '')
    || info.lesson_scope !== (p.lesson_scope || '') || !!S.curTouched;
  if (changed) { await api('PATCH', `/api/projects/${S.pid}`, info); S.curTouched = false; }
  return changed;
}

// ---------- 02 出题改题 ----------

async function renderQuestions() {
  fillRoundSelect('#q-round');
  if (S.showRound) { $('#q-round').value = String(S.showRound); S.showRound = null; }
  const qBlock = (S.overview.blockers || {}).questions || {};
  // 出一份练习 without a lesson plan: the objectives are inferred from the topic and the request. The topic field
  // only shows when there is nothing yet to infer them from.
  const ov = S.overview, pj = ov.project;
  const noPlan = !ov.counts.lesson_plan.confirmed && !qBlock.blocked;
  $('#q-topic-wrap').classList.toggle('hidden', !!(ov.counts.lesson_plan.total || pj.knowledge_module || pj.lesson_scope || ov.materials));
  $('#q-direct-note').classList.toggle('hidden', !(noPlan && !ov.counts.question.total && !ov.counts.lesson_plan.total));
  $('#q-direct-note').textContent = '还没有备课方案也可以出题：会先根据主题和要求自动提炼教学目标，和题目一起交给你核对。';
  // With a confirmed plan the questions follow its objectives; without one the title stays plain.
  $('#generate-card h3').textContent = ov.counts.lesson_plan.confirmed ? '按目标出题' : '出题';
  $('#generate-questions').disabled = !!qBlock.blocked;
  $('#generate-questions').dataset.blocked = qBlock.blocked ? '1' : '';
  $('#generate-questions').title = qBlock.blocked ? qBlock.reason : '';
  if (S.overview.task && S.overview.task.kind === 'grading' && !S.overview.counts.question.total) $('#paper-text').closest('details').open = true;
  $('#tab-questions').classList.toggle('import-first', S.overview.task?.kind === 'grading' && !S.overview.counts.question.total);
  const round = Number($('#q-round').value || 1);
  const [qs, cov] = await Promise.all([
    api('GET', `/api/projects/${S.pid}/questions?round=${round}`),
    api('GET', `/api/projects/${S.pid}/coverage?round=${round}`),
  ]);
  S.goals = Object.fromEntries(cov.objectives.map((o, i) => [o.id, { no: i + 1, text: o.text }]));
  renderCoverage(cov);
  S.coverage = cov;
  renderBlueprint(cov);
  const confirmedQs = qs.filter((q) => q.confirmed_version).length;
  applyResultFirst('questions', `<b>需要再出题？</b>　本轮 ${qs.length} 道题，已确认 ${confirmedQs} 道。确认后就可以到 03 导入作答批改，也可以继续出题。`, qs.length > 0);
  // This branch generates one version per slot: no A/B cards are rendered.
  const offerings = S.overview.offerings;
  const confirmedHere = qs.some((q) => q.confirmed_version);
  // 布置给班级 is not part of this version: confirmed questions are graded directly (LESSON_LOOP_DESIGN.md 7).
  $('#assign-row').classList.toggle('hidden', true || !(S.overview.project.course_id && offerings.length && confirmedHere));
  const prevClass = $('#assign-class').value;
  $('#assign-class').innerHTML = offerings.map((o) => `<option value="${o.id}">${esc(o.class_name)}</option>`).join('');
  const parent = S.pendingParent && S.pendingParent.round === round ? S.pendingParent : null;
  if (parent) $('#assign-class').value = parent.offering_id;
  else if (prevClass && offerings.some((o) => o.id === prevClass)) $('#assign-class').value = prevClass;
  else if (S.overview.project.offering_id) $('#assign-class').value = S.overview.project.offering_id;
  $('#assign-btn').textContent = parent ? `布置给本班作为讲评后再练（第 ${round} 轮）` : `布置第 ${round} 轮已确认的题目`;
  const shown = qs.filter((q) => q.status !== 'candidate');
  renderExport('#questions-export', ['student_paper', 'teacher_key'], qs.some((q) => q.confirmed_version), round);
  const batch = shown.filter(batchConfirmable);
  const bulk = batch.length >= 2
    ? `<div class="row bulk-confirm"><button class="small" data-act="confirm-all-questions">确认其余 ${batch.length} 道题</button>
        <span class="muted">只确认没有修改过、也没有“需核对”提示的草稿题；其余请逐题确认</span></div>` : '';
  $('#questions').innerHTML = bulk + (shown.length ? shown.map(questionItem).join('') : '<div class="empty">这一轮还没有题目。</div>')
    + `<div class="row"><button class="secondary" data-act="new-question">手工添加题目</button></div><div class="new-question-area"></div>`;
}

// 修改这些目标 (inferred objectives, on the questions page): saved as a new draft of the plan. They stay marked as
// inferred until the plan is confirmed in 01, so questions can still be written against them.
async function onGoalEdit(btn) {
  const cov = S.cov;
  const act = btn.dataset.goals;
  if (act === 'prep') { await goNext({ tab: 'prep', target: '#lesson-plan' }); return; }
  if (act !== 'save') { S.editGoals = act === 'edit' ? cov.plan_id : null; renderCoverage(cov); return; }
  const edited = Object.fromEntries($$('.goal-row', $('#coverage')).map((r) => [r.dataset.goal,
    { text: $('.g-text', r).value.trim(), success_criterion: $('.g-crit', r).value.trim() }]));
  if (Object.values(edited).some((x) => !x.text)) { toast('目标不能为空', true); return; }
  await busy(btn, '保存中…', async () => {
    const plan = await api('GET', `/api/artifacts/${cov.plan_id}`);
    const objectives = plan.content.objectives.map((o) => (edited[o.id] ? { ...o, ...edited[o.id], inferred: true } : o));
    await api('PUT', `/api/artifacts/${cov.plan_id}`, { content: { ...plan.content, objectives } });
    S.editGoals = null;
    toast('目标已保存');
    await refresh();
  });
}

// 目标覆盖: one line per objective; an objective without questions gets a one-click 补题.
// Round 2+ is 讲评后再练, written for problem patterns, not for every objective: only the objectives it touches are
// listed and none is marked missing.
function renderCoverage(cov) {
  const box = $('#coverage');
  S.cov = cov;
  if (!cov.objectives.length) { box.innerHTML = ''; return; }
  const inferred = cov.draft_kind === 'inferred';
  const draft = cov.draft_kind === 'teacher_draft';  // drafted in 01: reviewed and confirmed there, not here
  const later = cov.round > 1;
  const canFill = cov.round === 1 && !draft;
  // Objectives inferred from the request or a paper can be corrected right here, next to the questions they drive.
  const editing = inferred && S.editGoals === cov.plan_id;
  const goalForm = editing ? `<div class="goal-form">${cov.objectives.map((o, i) => `<div class="goal-row" data-goal="${esc(o.id)}">
      <span class="cov-no">目标 ${i + 1}</span><input class="g-text" value="${esc(o.text)}" aria-label="目标 ${i + 1}">
      <input class="g-crit" value="${esc(o.success_criterion || '')}" placeholder="达成标准：怎样从作答判断达成" aria-label="目标 ${i + 1} 的达成标准"></div>`).join('')}
      <div class="row-btns"><button class="small" data-goals="save">保存目标</button><button class="small link" data-goals="cancel">取消</button></div>
      <div class="muted">保存后，之后出的题按改过的目标；已经出的题不会自动改，需要时对那道题点“换一道”。</div></div>` : '';
  const flag = inferred ? `<div class="kv flag">这些目标是从出题要求或导入试卷自动提炼的，还没有确认，核对题目时一并看看。
      ${editing ? '' : '<button class="small secondary" data-goals="edit">修改这些目标</button>'}</div>${goalForm}`
    : draft ? `<div class="kv flag">这些目标来自 01 里还没确认的备课方案。确认后再按目标出题。
      <button class="small secondary" data-goals="prep">去 01 审阅教案 →</button></div>` : '';
  const rows = later ? cov.objectives.filter((o) => o.total) : cov.objectives;
  box.innerHTML = `<div class="coverage"><div class="label">目标覆盖（第 ${cov.round} 轮）</div>
    ${flag}${later ? '<div class="muted">讲评后再练按共性问题出题，这里只列出这一轮涉及的目标。</div>' : ''}${rows.map((o) => {
      const i = cov.objectives.indexOf(o);
      return `<div class="cov-row${o.total || draft ? '' : ' none'}">
      <span class="cov-no">目标 ${i + 1}</span><span class="cov-text">${esc(o.text)}</span>
      <span class="cov-count">${o.total ? `${o.total} 道 · 已确认 ${o.confirmed}` : draft ? '<span class="pill">还没有题</span>' : '<span class="pill bad">还没有题</span>'}</span>
      ${o.flagged.length ? `<span class="pill warn">第 ${o.flagged.join('、')} 题待核对</span>` : ''}
      ${canFill ? `<button class="small secondary" data-fill="${esc(o.id)}">补 1 道</button>` : ''}</div>`;
    }).join('')}
    ${cov.unassigned.length ? `<div class="muted">第 ${cov.unassigned.join('、')} 题没有对应目标</div>` : ''}</div>`;
}

function questionBody(q, state = '') {
  const c = q.content;
  const r = q.rubric ? q.rubric.content : { points: [], total: 0 };
  const checks = c.checks || {};
  // The question first: what the AI checks found folds into one line, opened only when the teacher wants it.
  // Before, every question carried coloured notes, suggestions, the AI's worked solution and difficulty pills.
  const tips = [...(checks.flags || []), ...(checks.notes || []),
    ...(checks.difficulty_asked ? [`难度可能和要求不一样：要求${checks.difficulty_asked}，AI 估计为${checks.difficulty}`] : [])];
  const mustLook = (checks.flags || []).length || checks.answer_suspect;
  const checkPill = checks.state === 'pending' || checks.state === 'running'
    ? '<span class="pill info">AI 核验中</span>'
    : checks.state === 'error' ? '<span class="pill warn">核验未完成</span>' : '';
  const goal = (c.objective_ids || []).map((id) => S.goals && S.goals[id]).filter(Boolean)[0];
  const options = (c.options || []).map((o, i) => `<div>${'ABCDEFGH'[i]}. ${esc(o)}</div>`).join('');
  return `<div class="item-head"><div><b>第 ${c.no} 题</b> · ${esc(S.meta.question_types[c.type] || c.type)} · 满分 ${r.total}
      ${goal ? ` · <span title="${esc(goal.text)}">目标 ${goal.no}</span>` : ''}
      ${(c.target_patterns || []).length ? ' <span class="pill info">巩固练习</span>' : ''}</div>
      <div>${state} ${checkPill} ${mustLook ? '<span class="pill warn">需核对</span>' : ''}</div></div>
    <div class="stem">${esc(c.stem)}</div>${options}
    ${c.answer_key ? `<div class="kv">答案：${esc(c.answer_key)}${(c.accepted || []).length ? '（也接受：' + esc(c.accepted.join('、')) + '）' : ''}</div>` : ''}
    <div class="kv">参考答案：${esc(c.reference)}</div>
    ${rubricTable(r.points)}
    ${tips.length ? `<details class="ai-tips"><summary>AI 提示（${tips.length}）</summary>${tips.map((x) => `<div class="kv ai-note"><span>${esc(x)}</span>
      ${state !== '' ? `<button class="link small" data-act="remark-open" data-note="${esc(x)}">按这条改</button>` : ''}</div>`).join('')}</details>` : ''}`;
}

// What the teacher grades by: point, requirement, score. Tool settings (numeric checks) are the system's own.
function rubricTable(points) {
  return `<table class="rubric-table"><tr><th>要点</th><th>评分要求</th><th>分值</th></tr>
    ${points.map((p) => `<tr><td>${esc(p.id)}</td><td>${esc(p.description)}</td><td>${p.score}</td></tr>`).join('')}</table>`;
}

// 可以一起确认的题：从未确认过（不用选修改类型）、AI 核验已结束、没有“需核对”的提示。
function batchConfirmable(q) {
  const checks = q.content.checks || {};
  const drafts = [q, q.rubric].filter(Boolean).some((a) => a.status === 'draft');
  const running = checks.state === 'pending' || checks.state === 'running';
  return drafts && !q.confirmed_version && !(q.rubric && q.rubric.confirmed_version) && !running
    && !(checks.flags || []).length && !checks.answer_suspect && !q.stale && !(q.rubric && q.rubric.stale);
}

function questionItem(q) {
  const qDraft = q.status === 'draft';
  const rDraft = q.rubric && q.rubric.status === 'draft';
  const needsKind = (qDraft && q.confirmed_version) || (rDraft && q.rubric.confirmed_version);
  // The question and its rubric are confirmed together, so the teacher sees one state, not two versioned pills.
  const both = [q, q.rubric].filter(Boolean);
  const state = both.some((a) => a.status === 'candidate') ? '<span class="pill info">A/B 候选</span>'
    : both.every((a) => a.status === 'confirmed') ? '<span class="pill ok">已确认</span>' : '<span class="pill warn">草稿</span>';
  const stale = both.some((a) => a.stale) ? ' <span class="pill bad" title="它依据的题目、评分标准或教案改过了">需要更新</span>' : '';
  return `<div class="item" data-id="${q.id}" data-rubric="${q.rubric ? q.rubric.id : ''}">
    ${questionBody(q, state + stale)}
    <div class="item-actions" style="margin-top:8px">
      <button class="small secondary" data-act="remark-open">提修改意见</button>
      <button class="small secondary" data-act="edit-question">自己编辑</button>
      <button class="small secondary" data-act="regen-open">换一道</button>
      ${(q.content.checks || {}).answer_suspect && (q.content.checks || {}).solver_answer ? '<button class="small secondary" data-act="adopt-solver">改用 AI 做出的答案</button>' : ''}
      ${!q.confirmed_version ? '<button class="small danger" data-act="delete-question" title="删除这道草稿题（重复或不需要的题）">删除</button>' : ''}
      ${qDraft || rDraft ? `${changeKindSelect(needsKind)}<button class="small" data-act="confirm-question">确认题目与评分标准</button>` : ''}
    </div><div class="edit-area"></div></div>`;
}

function questionForm(q) {
  const c = q ? q.content : { type: S.overview.project.question_types[0], stem: '', options: [], answer_key: '', accepted: [], reference: '' };
  const pts = q && q.rubric ? q.rubric.content.points : [{ id: 'P1', description: '', score: 2 }];
  return `<div class="edit-grid">
    <label>题型<select class="f-type">${S.overview.project.question_types.map((t) => `<option value="${t}" ${t === c.type ? 'selected' : ''}>${esc(S.meta.question_types[t])}</option>`).join('')}</select></label>
    <label>题干<textarea class="f-stem" rows="3">${esc(c.stem)}</textarea></label>
    <label>选项（选择题，每行一个，不写字母）<textarea class="f-options" rows="2">${esc((c.options || []).join('\n'))}</textarea></label>
    <label>答案（选择/判断/填空）<input class="f-key" value="${esc(c.answer_key)}"></label>
    <label>其他可接受答案（填空题，每行一个）<textarea class="f-accepted" rows="2">${esc((c.accepted || []).join('\n'))}</textarea></label>
    <label>参考答案<textarea class="f-ref" rows="3">${esc(c.reference)}</textarea></label>
    <span class="label">评分要点</span><div class="f-points">${pts.map(pointRow).join('')}</div>
    <div class="item-actions"><button class="small secondary" data-act="add-point">添加要点</button>
      <button class="small" data-act="${q ? 'save-question' : 'create-question'}">${q ? '保存为新版本' : '添加题目'}</button>
      <button class="small secondary" data-act="cancel-edit">取消</button></div></div>`;
}

function pointRow(p) {
  return `<div class="point-row" data-pid="${esc(p.id || '')}" data-check='${esc(JSON.stringify(p.check || null))}' data-target="${esc(p.target_pattern || '')}">
    <input class="p-desc" value="${esc(p.description)}" placeholder="评分要求"><input class="p-score" type="number" step="0.5" min="0.5" value="${p.score}">
    <button class="small danger" data-act="remove-point" title="删除">×</button></div>`;
}

function readQuestionForm(area) {
  const lines = (v) => v.split('\n').map((s) => s.trim()).filter(Boolean);
  const question = {
    type: $('.f-type', area).value, stem: $('.f-stem', area).value.trim(), options: lines($('.f-options', area).value),
    answer_key: $('.f-key', area).value.trim(), accepted: lines($('.f-accepted', area).value), reference: $('.f-ref', area).value.trim(),
  };
  const points = $$('.point-row', area).map((row, i) => {
    const p = { id: row.dataset.pid || `P${i + 1}`, description: $('.p-desc', row).value.trim(), score: Number($('.p-score', row).value) };
    const check = JSON.parse(row.dataset.check || 'null');
    if (check) p.check = check;
    if (row.dataset.target) p.target_pattern = row.dataset.target;
    return p;
  });
  return { question, rubric: { points } };
}

// ---------- 03 作业批改 ----------

function setImportTab(name) {
  if (name === 'teacher') name = 'photo';
  S.importTab = name;
  $$('#import-tabs button').forEach((b) => {
    const on = b.dataset.importTab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  $$('.import-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== name));
}

async function renderGrading() {
  fillRoundSelect('#g-round');
  setImportTab(S.importTab || 'photo');
  const gBlock = (S.overview.blockers || {}).grading || {};
  ['#grade-round', '#confirm-auto'].forEach((sel) => { $(sel).disabled = !!gBlock.blocked; $(sel).dataset.blocked = gBlock.blocked ? '1' : ''; $(sel).title = gBlock.blocked ? gBlock.reason : ''; });
  const round = Number($('#g-round').value || 1);
  loadGradingDraft(gradingKey(S.pid, S.aid, round));
  const a = S.aid ? await api('GET', `/api/assignments/${S.aid}`) : null;
  const [learners, queue, gradings, submissions, papers] = await Promise.all([
    a ? Promise.resolve(a.members) : api('GET', `/api/projects/${S.pid}/learners`),
    api('GET', `/api/projects/${S.pid}/review-queue?round=${round}${scopeQS()}`),
    api('GET', `/api/projects/${S.pid}/gradings?round=${round}${scopeQS()}`),
    api('GET', `/api/projects/${S.pid}/submissions?round=${round}${scopeQS()}`),
    api('GET', `/api/projects/${S.pid}/student-papers?round=${round}${scopeQS()}`),
  ]);
  S.gradings = Object.fromEntries(gradings.map((g) => [g.id, g]));
  S.submissions = Object.fromEntries(submissions.map((a) => [a.id, a]));
  renderSubmissions(submissions);
  renderReceivedPapers(papers, (S.overview.counts.question || {}).confirmed || 0);
  const linkScope = [S.pid, S.aid, round].join(':');
  if ($('#student-links').dataset.scope !== linkScope) {
    $('#student-links').innerHTML = ''; $('#student-links').dataset.scope = linkScope;
    $('#student-class-link').innerHTML = '';
  }
  $('#ph-learners').innerHTML = learners.map((l) => `<option value="${esc(l.alias)}">`).join('');
  const confirmedQs = (S.overview.counts.question || {}).confirmed || 0;
  const allowOpen = $('#student-class-open')?.checked;
  $('#student-hint').textContent = !learners.length && !allowOpen
    ? '名单为空：请先添加名单，或勾选“允许名单外的代号直接提交”。'
    : confirmedQs
      ? `可直接发到班级群：学生可拍照交整份试卷，或在线逐题作答（当前名单 ${learners.length} 人）。`
      : `02 尚未确认题目也可先收卷：学生扫码后可直接拍照上传整份试卷，待确认题目后再一键识别批改。`;
  const classBtn = $('#student-class-link-create');
  classBtn.disabled = !learners.length && !allowOpen;
  classBtn.title = !learners.length && !allowOpen ? '先添加名单或勾选允许名单外代号' : '';
  const linkBtn = $('#student-links-create');
  linkBtn.disabled = !confirmedQs || !learners.length;
  linkBtn.title = !confirmedQs ? '先在 02 确认本轮题目' : (!learners.length ? '先添加学生名单' : '');
  const showRosterEditor = !a && (!learners.length || !!S.rosterOpen);
  $('#roster-editor')?.classList.toggle('hidden', !showRosterEditor);
  const rosterToggle = $('#roster-toggle');
  if (rosterToggle) {
    rosterToggle.classList.toggle('hidden', !!a || !learners.length);
    rosterToggle.textContent = S.rosterOpen ? '收起' : '管理名单';
  }
  $('#roster-list').textContent = a
    ? `${a.class_name}的名单（布置时 ${learners.length} 人）：${learners.map((l) => l.alias).join('、') || '空'}。名单在“我的教学”的班级里维护；名单外的学生可勾选“自动加入”。`
    : (learners.length ? `学生名单（${learners.length} 人）：${learners.map((l) => l.alias).join('、')}` : '尚未添加学生名单');
  $('#correction-box').innerHTML = a ? `<details><summary>本次评分依据（${a.pinned.length} 道题，版本已固定）</summary>
    ${a.pinned.map((x) => `<div class="row" data-qlin="${x.question_lineage}">第 ${x.no} 题 · 题目第 ${x.question_version} 版 · 评分标准第 ${x.rubric_version} 版
      <button class="small secondary" data-act="correct-open">更正本次评分依据</button></div><div class="correction-area" data-for="${x.question_lineage}"></div>`).join('')}</details>` : '';
  const gradedLineages = new Set(gradings.map((g) => g.content.submission_lineage));
  const ungraded = submissions.filter((s) => !s.content.needs_transcription && !gradedLineages.has(s.lineage_id));
  const failMap = S.gradeFailures || {};
  const failedKeys = new Set(Object.keys(failMap));
  const anyFailed = ungraded.some((s) => failedKeys.has(`${s.content.learner_alias}:${s.content.question_no}`));
  const ungradedHtml = ungraded.length
    ? `<div class="banner ${anyFailed ? 'warn' : ''}" style="margin-bottom:12px"><b>还有 ${ungraded.length} 道作答${anyFailed ? '没有批改成功' : '还没有批改'}</b>（共 ${submissions.length} 道作答，已批改 ${gradings.length} 道，待复核 ${queue.length} 道）。${anyFailed ? '你可以重试自动批改，或直接由老师判分：' : '点“批改本轮作答”开始，或直接由老师判分：'}
      <div style="margin-top:8px;display:grid;gap:6px">${ungraded.map((s) => {
        const key = `${s.content.learner_alias}:${s.content.question_no}`;
        const failed = failedKeys.has(key);
        const err = failed ? (failMap[key] || '上次 AI 批改未完成') : '还没有批改';
        return `<div class="row" style="justify-content:space-between;margin:0;background:var(--surface);padding:6px 10px;border-radius:6px">
          <span><b>${esc(s.content.learner_alias)}</b> · 第 ${s.content.question_no} 题 <span class="muted">（${esc(err)}）</span></span>
          <span class="row" style="margin:0"><button type="button" class="small secondary" data-retry-grade>${failed ? '重试批改' : '开始批改'}</button> <button type="button" class="small" data-manual-grade="${esc(s.id)}">老师直接判分</button></span>
        </div>`;
      }).join('')}</div></div>`
    : (submissions.length ? `<div class="kv" style="margin-bottom:8px">本轮共 ${submissions.length} 道作答：已批改 ${gradings.length} 道 · 待复核 ${queue.length} 道 · 未完成 0 道。</div>` : '');
  $('#queue-count').textContent = queue.length;
  $('#queue').innerHTML = ungradedHtml + (queue.length ? queue.map(queueItem).join('') : '<p class="empty-inline">没有需要人工复核的作答。</p>');
  $('#gradings-block').classList.toggle('hidden', !gradings.length);
  S.gradingsList = gradings;
  $('#gradings').innerHTML = gradings.length ? gradingTable(gradings) : '';
  // Examples use this class's own codes: a T01-T03 class should not be shown "S01".
  const sample = learners[0]?.alias || 'S01';
  $('#sub-csv').placeholder = `支持“一行一名学生”或“每行一道作答”，例如：\n学生,第1题,第2题\n${sample},A,定义域 x>1`;
  $('#ph-learner').placeholder = `单人填 ${sample}，批量留空按名单顺排`;
  // Once answers are graded, the results come first and the import cards fold into one line. A photo being
  // checked keeps them open.
  const photoBusy = !!(S.photoDraft || S.photoBatchDraft || (S.photoFiles || []).length);
  // “已批改”只算每个要点都有分的结果：刚点“老师直接判分”、还没打分的那道算待复核。
  const scored = gradings.filter((g) => !g.content.undetermined && !(g.content.points || []).some((p) => p.score == null));
  const pendingN = gradings.length - scored.length;
  const gradedLine = `已批改 ${new Set(scored.map((g) => g.content.learner_alias)).size} 份（${scored.length} 道作答${pendingN ? `，另有 ${pendingN} 道待老师打分` : ''}）`;
  applyResultFirst('grading', a
    ? `<b>还要导入作答？</b>　${esc(a.class_name)}名单 ${learners.length} 人，${gradedLine}。`
    : `<b>还要导入作答？</b>　名单 ${learners.length} 人，本轮${gradedLine}。`, gradings.length > 0, '导入更多作答', photoBusy);
  // 识别结果和已选照片只存在内存里：重渲染后要放回去，否则一次无关的刷新就把它清掉了
  renderPicked(); renderPhotoDraft();
}

// What needs attention first: unconfirmed, flagged and lost points; full marks fold into one line per question.
function gradingTable(gradings) {
  const needsLook = (g) => g.status !== 'confirmed' || g.stale || g.content.needs_teacher || g.content.undetermined;
  const byStu = new Map();
  for (const g of gradings) {
    const c = g.content;
    const cur = byStu.get(c.learner_alias) || { alias: c.learner_alias, total: 0, max: 0, count: 0, needs: 0 };
    cur.total += Number(c.total || 0);
    cur.max += Number(c.max_total || 0);
    cur.count += 1;
    if (needsLook(g)) cur.needs += 1;
    byStu.set(c.learner_alias, cur);
  }
  const stuList = [...byStu.values()].sort((a, b) => a.alias.localeCompare(b.alias, 'zh-CN'));
  const picked = S.gradingStudent && byStu.has(S.gradingStudent) ? S.gradingStudent : '';
  const filtered = picked ? gradings.filter((g) => g.content.learner_alias === picked) : gradings;
  const order = (a, b) => a.content.learner_alias.localeCompare(b.content.learner_alias, 'zh-CN')
    || (a.content.question_no - b.content.question_no);
  const shown = [...filtered].sort(order);
  const needs = gradings.filter(needsLook).length;
  const pills = [
    `<button type="button" class="g-filter${!picked ? ' active' : ''}" data-g-stu="">全部（${gradings.length}）</button>`,
    ...stuList.map((s) => {
      const scoreTxt = `${Math.round(s.total * 10) / 10}/${Math.round(s.max * 10) / 10}分`;
      return `<button type="button" class="g-filter${picked === s.alias ? ' active' : ''}" data-g-stu="${esc(s.alias)}">${esc(s.alias)} <span class="g-filter-score">${scoreTxt}</span></button>`;
    }),
  ].join('');
  return `<div class="kv">按学生计共 ${stuList.length} 份（同一学生的多道题算一份）；${gradings.length} 道作答，其中 ${needs} 道待确认或需复核。点击任意一行查看原作答和评分，已确认的结果也可以再次改判。</div>
    <div class="g-filters" role="tablist" aria-label="按学生筛选批改结果">${pills}</div>
    <div class="grading-scroll">
      <table class="grading-table"><thead><tr><th>学生</th><th>题号</th><th>得分</th><th>状态</th><th>失分</th></tr></thead>
      <tbody>${shown.map(gradingRow).join('')}</tbody></table>
    </div>`;
}

// 重新导入覆盖了已有作答时要说出来：尤其是老师改判过的，需要重新批改并复核。
function replacedNotes(r) {
  if (!r.replaced) return [];
  return [`覆盖了 ${r.replaced} 道已导入的作答，需要重新批改` + (r.replaced_teacher_graded ? `；其中 ${r.replaced_teacher_graded} 道原来是老师改判的，重新批改后会进入待复核` : '')];
}

function gradingRow(g) {
  const c = g.content;
  const state = g.status === 'confirmed' ? '<span class="pill ok">已确认</span>' : (c.needs_teacher ? '<span class="pill warn">需复核</span>' : '<span class="pill">待确认</span>');
  const lost = c.points.filter((p) => p.status !== 'earned').map((p) => `${p.id}${p.error_tag ? '：' + p.error_tag : ''}`).join('；');
  return `<tr class="grading-row" tabindex="0" aria-expanded="false" aria-label="${esc(c.learner_alias)} 第 ${c.question_no} 题，展开评分与改判" data-expand="${g.id}"><td>${esc(c.learner_alias)}</td><td>${c.question_no}</td>
    <td class="${c.total < c.max_total ? 'score-lost' : ''}">${c.total}/${c.max_total}${c.undetermined ? '（' + c.undetermined + ' 个要点待判）' : ''}</td>
    <td>${state} ${g.stale ? '<span class="pill bad" title="它依据的题目、评分标准或教案改过了">需要更新</span>' : ''} ${g.origin === 'teacher' ? '<span class="pill">老师改判</span>' : ''}</td>
    <td>${esc(lost) || '<span class="muted">—</span>'}</td></tr>
    <tr class="grading-detail hidden" data-detail="${g.id}"><td colspan="5"></td></tr>`;
}

function pointsDetail(points) {
  return points.map((p) => `<div class="kv"><b>${esc(p.id)}</b> ${esc(STATUS_LABEL[p.status] || p.status)} ${p.score ?? '-'}/${p.max} · 来源：${esc({ key: '答案比对', tool: '工具核对', model: 'AI 批改', teacher: '老师', rule: '规则' }[p.source] || p.source)}
    ${p.evidence_quote ? `<div class="quote">${esc(p.evidence_quote)}</div>` : ''}${esc(p.reason)}${p.error_note ? '（' + esc(p.error_note) + '）' : ''}
    ${p.review ? `<br>AI 复核：${p.review.agreed ? '同意' : '有分歧'}（${esc(p.review.status)} ${p.review.score ?? ''}）${esc(p.review.reason || '')}` : ''}
    ${p.audit ? `<br>抽查意见：${esc(p.audit.status)} ${esc(p.audit.reason || '')}` : ''}</div>`).join('');
}

const photoUrl = (name) => `${BASE}/api/photos/${encodeURIComponent(name)}`;

function photoThumbs(names) {
  return `<div class="ph-thumbs">${names.map((n, i) => `<a href="${photoUrl(n)}" target="_blank" rel="noopener" title="第 ${i + 1} 张，点击看原图"><img src="${photoUrl(n)}" alt="第 ${i + 1} 张照片" loading="lazy"></a>`).join('')}</div>`;
}

function renderPicked() {
  const files = S.photoFiles || [];
  $$('#ph-picked img').forEach((img) => URL.revokeObjectURL(img.src));
  const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
  $('#ph-picked').innerHTML = files.length
    ? `<div class="ph-thumbs">${files.map((f, i) => (isPdf(f)
        ? `<figure class="ph-pdf"><span class="pill info">PDF · ${esc(f.name)}</span><button class="small secondary" data-remove="${i}">移除</button></figure>`
        : `<figure><img src="${URL.createObjectURL(f)}" alt="第 ${i + 1} 张"><button class="small secondary" data-remove="${i}">移除</button></figure>`)).join('')}</div>
       <div class="muted">已选 ${files.length} 个文件（单次最多 60 份试卷 / 120 页），请按试卷顺序添加</div>`
    : '';
}

function renderPhotoDraft() {
  syncPhotoDraftEdits();
  const batch = S.photoBatchDraft && (!S.photoBatchDraft.pid || S.photoBatchDraft.pid === S.pid) ? S.photoBatchDraft : null;
  if (batch) {
    const rank = (x) => (x.error ? 8 : 0) + (x.name_conflict ? 4 : 0) + (x.uncertain_count > 0 ? 2 : 0) + (x.missing_count > 0 ? 1 : 0);
    const sorted = [...batch.items].sort((a, b) => (rank(b) - rank(a)) || (a.index - b.index));
    const renderPaper = (it) => {
      const need = !!(it.error || it.name_conflict || it.uncertain_count > 0 || it.missing_count > 0);
      const badges = [];
      if (it.error) badges.push('<span class="pill bad">识别失败</span>');
      else {
        if (it.name_conflict) badges.push('<span class="pill bad">姓名冲突</span>');
        if (it.uncertain_count > 0) badges.push(`<span class="pill warn">${it.uncertain_count} 题需核对</span>`);
        if (it.missing_count > 0) badges.push(`<span class="pill warn">${it.missing_count} 题空白/未找到</span>`);
        if (!badges.length) badges.push('<span class="pill ok">清晰</span>');
      }
      const conflictBanner = it.name_conflict
        ? `<div class="banner warn" style="margin-bottom:8px">提交姓名「${esc(it.submitted_learner)}」与卷面识别姓名「${esc(it.detected_learner)}」不一致，请核对归属！
            <button type="button" class="small secondary" data-use-detected="${esc(it.detected_learner)}" style="margin-left:8px">改用卷面姓名「${esc(it.detected_learner)}」</button></div>`
        : '';
      const body = it.error
        ? `<p class="banner warn">${esc(it.error)}</p>${(it.photos || []).length ? photoThumbs(it.photos) : ''}`
        : `${conflictBanner}<div class="ph-review">
            <div>${photoThumbs(it.photos)}</div>
            <div>${it.note ? `<div class="kv flag">${esc(it.note)}</div>` : ''}${it.answers.map((a) => {
              const empty = !String(a.text || '').trim();
              const checked = a.blank !== undefined ? !!a.blank : (!a.missing && empty);
              const blankBox = (a.missing || empty)
                ? `<label class="inline" style="margin:4px 0"><input type="checkbox" class="ph-blank" data-blank-no="${a.question_no}" ${checked ? 'checked' : ''}> 确认学生未作答（保留记录按 0 分计，不计作缺交）</label>`
                : '';
              return `<div class="ph-answer"><div class="kv"><b>第 ${a.question_no} 题</b> ${esc(a.stem || '')}</div>
                ${a.missing ? '<span class="pill">照片中没找到</span> ' : ''}${a.uncertain ? '<span class="pill warn">看不清，请核对</span> ' : ''}${a.note && !a.missing ? `<span class="kv flag">${esc(a.note)}</span>` : ''}
                <textarea data-no="${a.question_no}" rows="${Math.min(6, Math.max(2, (a.text.match(/\n/g) || []).length + 2))}" placeholder="没有作答就留空">${esc(a.text)}</textarea>${blankBox}</div>`;
            }).join('')}</div>
          </div>`;
      const srcTag = it.learner_source === 'detected' ? '<span class="pill info">卷面识别</span>' : '';
      return `<details class="item batch-paper" data-batch-idx="${it.index}" ${need ? 'open' : ''}>
        <summary><b>第 ${it.index} 份</b> · <input class="batch-learner" list="ph-learners" value="${esc(it.learner)}" aria-label="第 ${it.index} 份学生姓名或学号" onclick="event.stopPropagation()"> ${srcTag} ${badges.join(' ')}</summary>
        ${body}</details>`;
    };
    $('#ph-draft').innerHTML = `<div class="batch-summary"><h4>批量识别结果（第 ${batch.round} 轮 · 共 ${batch.total_papers} 份${batch.need_check ? `，其中 ${batch.need_check} 份需优先核对` : '，全部清晰'}）</h4>
      <p class="muted">存在姓名冲突、空白/漏题、“[看不清]”或失败的试卷已置顶展开；确认无误的试卷已折叠，可点击抽查或修改学生代号。</p></div>
      ${sorted.map(renderPaper).join('')}
      <div class="row"><label class="inline"><input type="checkbox" id="ph-batch-add-missing" checked> 名单外的学生自动加入</label>
        <button id="ph-batch-import">全部确认导入</button> <button id="ph-batch-discard" class="secondary">放弃</button></div>`;
    return;
  }
  const d = S.photoDraft && (!S.photoDraft.pid || S.photoDraft.pid === S.pid) ? S.photoDraft : null;
  if (!d) { $('#ph-draft').innerHTML = ''; return; }
  const unsure = d.answers.filter((a) => a.uncertain).length;
  const conflictBanner = d.name_conflict
    ? `<div class="banner warn" style="margin-bottom:8px">填写姓名「${esc(d.submitted_learner || d.learner)}」与卷面识别姓名「${esc(d.detected_learner)}」不一致，请核对归属！
        <button type="button" class="small secondary" data-use-detected-single="${esc(d.detected_learner)}" style="margin-left:8px">改用卷面姓名「${esc(d.detected_learner)}」</button></div>`
    : '';
  $('#ph-draft').innerHTML = `<div class="row" style="margin:0 0 8px"><h4 style="margin:0">识别结果（第 ${d.round} 轮）</h4>
      <input id="ph-single-learner" list="ph-learners" value="${esc(d.learner)}" aria-label="学生姓名或学号" style="max-width:200px">
      ${d.name_conflict ? '<span class="pill bad">姓名冲突</span>' : ''}
      ${unsure ? `<span class="pill warn">${unsure} 题需要对照照片核对</span>` : ''}</div>
    ${conflictBanner}
    ${d.note ? `<div class="kv flag">${esc(d.note)}</div>` : ''}
    ${(d.dropped || []).length ? `<div class="kv flag">未采用：${esc(d.dropped.join('；'))}</div>` : ''}
    <div class="ph-review">
      <div>${photoThumbs(d.photos)}</div>
      <div>${d.answers.map((a) => {
        const empty = !String(a.text || '').trim();
        const checked = a.blank !== undefined ? !!a.blank : (!a.missing && empty);
        const blankBox = (a.missing || empty)
          ? `<label class="inline" style="margin:4px 0"><input type="checkbox" class="ph-blank" data-blank-no="${a.question_no}" ${checked ? 'checked' : ''}> 确认学生未作答（保留记录按 0 分计，不计作缺交）</label>`
          : '';
        return `<div class="ph-answer"><div class="kv"><b>第 ${a.question_no} 题</b> ${esc(a.stem || '')}</div>
          ${a.missing ? '<span class="pill">照片中没找到</span> ' : ''}${a.uncertain ? '<span class="pill warn">看不清，请核对</span> ' : ''}${a.note && !a.missing ? `<span class="kv flag">${esc(a.note)}</span>` : ''}
          <textarea data-no="${a.question_no}" rows="${Math.min(8, Math.max(2, (a.text.match(/\n/g) || []).length + 2))}" placeholder="没有作答就留空">${esc(a.text)}</textarea>${blankBox}</div>`;
      }).join('')}</div>
    </div>
    <div class="row"><label class="inline"><input type="checkbox" id="ph-add-missing"> 名单外的学生自动加入</label>
      <button id="ph-import">确认导入</button> <button id="ph-discard" class="secondary">放弃</button></div>
    <p class="muted">勾选「确认学生未作答」的空题会保留记录并按 0 分计，未勾选的空题不导入；照片会附在作答上，复核时可以对照。</p>`;
}

function queueItem(g) {
  const c = g.content;
  const tags = S.subject.tags;
  return `<div class="item" data-id="${g.id}">
    <div class="item-head"><div><b>${esc(c.learner_alias)}</b> · 第 ${c.question_no} 题 · ${c.risks.includes('undetermined_point') ? `暂定 ${c.total}/${c.max_total}（有步骤待判）` : `暂定 ${c.total}/${c.max_total}（待复核）`}</div>
      <div>${c.risks.map((r) => `<span class="pill warn">${esc(RISK_LABEL[r] || r)}</span>`).join(' ')}</div></div>
    ${g.question ? `<details><summary>题目</summary><div class="stem">${esc(g.question.stem)}</div><div class="kv">参考答案：${esc(g.question.reference)}</div></details>` : ''}
    <div class="label">本次批改依据的学生作答</div><div class="answer">${esc(g.answer)}</div>
    ${(g.photos || []).length ? `<details><summary>对照试卷照片（${g.photos.length} 张）</summary>${photoThumbs(g.photos)}</details>` : ''}
    <table><tr><th>要点</th><th>判定与依据</th><th>老师给分</th><th>错误标签</th></tr>
    ${c.points.map((p) => {
      const suggested = p.suggested || {};
      // 待判要点只把 AI 建议作为占位提示，不预填：老师不打分就点保存，不能记成“老师改判”。
      const value = p.score ?? '';
      const hint = p.score == null && suggested.score != null ? ` placeholder="建议 ${suggested.score}"` : '';
      const tag = p.error_tag || suggested.error_tag || '';
      return `<tr data-point="${esc(p.id)}" data-max="${p.max}"><td>${esc(p.id)}<div class="kv">${esc(p.description)}</div></td>
        <td>${esc(STATUS_LABEL[p.status] || p.status)}${p.status === 'undetermined' && suggested.status ? `（AI 建议：${esc(STATUS_LABEL[suggested.status] || suggested.status)} ${suggested.score ?? ''}）` : ''}
          ${p.evidence_quote ? `<div class="quote">${esc(p.evidence_quote)}</div>` : ''}<div class="kv">${esc(p.reason)}${suggested.reason && p.status === 'undetermined' ? '；' + esc(suggested.reason) : ''}</div>
          ${p.review ? `<div class="kv">AI 复核：${esc(STATUS_LABEL[p.review.status] || p.review.status)} ${p.review.score ?? ''} · ${esc(p.review.reason || '')}</div>` : ''}
          ${p.audit ? `<div class="kv">抽查意见：${esc(STATUS_LABEL[p.audit.status] || p.audit.status)} · ${esc(p.audit.reason || '')}</div>` : ''}</td>
        <td><input class="o-score" type="number" min="0" max="${p.max}" step="0.5" value="${value}"${hint}> / ${p.max}</td>
        <td><select class="o-tag"><option value="">（得满分不填）</option>${tags.map((t) => `<option ${t === tag ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
          <input class="o-note" placeholder="备注" value="${esc(p.error_note || suggested.error_note || '')}"></td></tr>`;
    }).join('')}</table>
    <p class="muted">下方分数由老师直接保存，不会再次交给 AI 判分；之后仍可继续改判，历史版本会保留。</p><div class="row teacher-decision"><input class="o-comment" placeholder="改判说明（选填）" value="${esc(c.teacher_note || '')}"><button data-act="override">保存老师判定</button></div>
  </div>`;
}

// ---------- 04 学情分析 ----------

async function renderAnalysis() {
  fillRoundSelect('#a-round');
  const round = Number($('#a-round').value || 1);
  const qs = S.aid ? `?assignment_id=${encodeURIComponent(S.aid)}` : '';
  const [analyses, patterns] = await Promise.all([api('GET', `/api/projects/${S.pid}/analyses${qs}`), api('GET', `/api/projects/${S.pid}/patterns${qs}`)]);
  const mine = analyses.filter((a) => (a.content.round || 1) === round);
  const latest = mine[mine.length - 1];
  if (!latest) { $('#analysis').innerHTML = '<div class="empty">这一轮还没有学情分析。</div>'; }
  else {
    const detail = await api('GET', `/api/artifacts/${latest.id}`);
    $('#analysis').innerHTML = analysisView(latest, detail.context_note);
  }
  $('#patterns').innerHTML = patterns.length ? patterns.map(patternItem).join('') : '<div class="empty">还没有共性问题。</div>';
  const comps = await api('GET', `/api/projects/${S.pid}/comparisons${qs}`);
  const latestCmp = comps[comps.length - 1];
  $('#comparison').innerHTML = latestCmp ? comparisonView(latestCmp) : '<div class="empty">还没有对比结果。需要先有“讲评后再练”的一轮批改。</div>';
  const r = S.overview.latest_round || 1;
  // Only rounds that exist can be compared: pick from them instead of typing numbers.
  const opts = (S.overview.rounds || [1]).map((x) => `<option value="${x}">第 ${x} 轮</option>`).join('');
  $('#cmp-a').innerHTML = opts; $('#cmp-b').innerHTML = opts;
  if (r > 1) { $('#cmp-a').value = r - 1; $('#cmp-b').value = r; }
  const cur = currentAssignment();
  [$('#cmp-a'), $('#cmp-b')].forEach((el) => { el.disabled = !!cur; });
  // A first assignment, or a project still in round 1, has nothing to compare with.
  $('#compare-card').classList.toggle('hidden', !latestCmp && (cur ? !cur.parent_id : r <= 1));
}

function analysisView(a, note) {
  const c = a.content;
  const head = `<div class="item-head"><div>${statusPill(a)}</div><div class="muted">${esc(note || '')}</div></div>`;
  if (c.mode === 'pitfalls') {
    return `${head}<div class="banner warn">${esc(c.note)}</div>${c.pitfalls.map((p) => `<div class="item"><b>${esc(p.name)}</b>（第 ${p.question_nos.join('、')} 题）<div class="kv">${esc(p.description)}</div></div>`).join('')}`;
  }
  const stats = Object.entries(c.stats || {}).map(([no, s]) => `<tr><td>第 ${no} 题</td><td>${s['人数']}</td><td>${s['得分率'] == null ? '-' : Math.round(s['得分率'] * 100) + '%'}</td>
    <td>${Object.entries(s['要点得分率']).map(([k, v]) => `${k}：${v == null ? '-' : Math.round(v * 100) + '%'}`).join('；')}</td></tr>`).join('');
  const tags = Object.entries(c.tag_counts || {}).sort((a, b) => b[1] - a[1]).map(([t, n]) => `<span class="pill">${esc(t)} · ${n} 人</span>`).join(' ');
  const pct = (v) => (v == null ? '-' : Math.round(v * 100) + '%');
  const objs = (c.objective_stats || []).map((o) => `<tr><td>${esc(String(o.id || '').replace(/^O(\d+)$/, '目标 $1'))}　${esc(o['目标'])}</td><td>${o['题号'].length ? '第 ' + o['题号'].join('、') + ' 题' : '<span class="muted">没有题目</span>'}</td>
    <td>${pct(o['得分率'])}</td><td>${o['人数'] ? `${o['全部得分人数']}/${o['人数']}` : '-'}</td></tr>`).join('');
  const cov = c.coverage ? `<div class="banner ${c.partial ? 'warn' : 'info'}">${c.partial ? '部分分析，不是全班结论：' : ''}${esc(c.coverage.label)}</div>` : '';
  const src = c.summary_source === 'server' ? '<div class="kv">概述由系统根据通过核对的证据写出（模型的概述没有全部通过证据核对）。</div>' : '';
  const adopt = `<div class="analysis-actions" data-id="${a.id}"><div class="item-actions">${
    a.status !== 'confirmed'
      ? `<button class="small" data-act="confirm">确认这份分析</button><button class="small secondary" data-act="edit-analysis">修改概述</button><span class="muted">确认后，才会作为本班学情提供给之后的备课和出题</span>`
      : `<button class="small secondary" data-act="edit-analysis">修改概述</button>`
  }</div><div class="edit-area"></div></div>`;
  return `${head}${cov}<p>${esc(c.summary)}</p>${src}${adopt}
    ${objs ? `<h4>目标达成</h4><table><tr><th>教学目标</th><th>对应题目</th><th>得分率</th><th>全部得分</th></tr>${objs}</table><h4>各题得分</h4>` : ''}
    <table><tr><th>题目</th><th>人数</th><th>得分率</th><th>各要点得分率</th></tr>${stats}</table>
    ${tags ? `<h4>失分标签（按涉及学生数）</h4>${tags}` : ''}
    ${(c.insufficient || []).length ? `<h4>作答信息不足，建议补查</h4>${c.insufficient.map((x) => `<div class="item"><b>${esc(x.question)}</b><div class="kv">${esc(x.why)}</div></div>`).join('')}` : ''}
    ${(c.dropped_patterns || []).length ? `<div class="footnote">AI 另提出的 ${c.dropped_patterns.length} 条结论缺少学生作答依据，已忽略：${esc(c.dropped_patterns.join('、'))}</div>` : ''}`;
}

function patternItem(p) {
  const c = p.content;
  const needsKind = p.status === 'draft' && p.confirmed_version;
  return `<div class="item" data-id="${p.id}">
    <div class="item-head"><div><b>${esc(c.name)}</b> <span class="pill">第 ${c.round} 轮 · ${c.affected_learners.length}/${c.total_learners} 人</span></div><div>${statusPill(p)}</div></div>
    <div class="kv">${esc(c.description)}</div>
    ${c.tags.length ? `<div>${c.tags.map((t) => `<span class="pill">${esc(t)}</span>`).join(' ')}</div>` : ''}
    <details><summary>作答示例（${c.evidence.length} 条）与涉及学生</summary>
      ${c.evidence.map((e) => `<div class="kv">${esc(e.learner)} · 第 ${e.question_no} 题 ${esc(e.point_id)}<div class="quote">${esc(e.quote)}</div></div>`).join('')}
      <div class="kv">涉及学生：${esc(c.affected_learners.join('、'))}</div></details>
    <div class="item-actions"><button class="small secondary" data-act="edit-pattern">改名称/描述</button>
      ${p.status !== 'confirmed' ? `${changeKindSelect(needsKind)}<button class="small" data-act="confirm">确认</button>` : ''}</div>
    <div class="edit-area"></div></div>`;
}

// ---------- 01 lesson plan ----------

const lines = (xs) => (xs && xs.length ? `<ul class="lines">${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '<div class="kv">（无）</div>');

function lessonPlanItem(a) {
  const c = a.content;
  const total = (c.activities || []).reduce((n, x) => n + (Number(x.minutes) || 0), 0);
  const goalNo = Object.fromEntries((c.objectives || []).map((o, i) => [o.id, i + 1]));
  const goalsOf = (x) => (x.objective_ids || []).map((id) => (goalNo[id] ? `目标 ${goalNo[id]}` : '')).filter(Boolean).join('、');
  return `<div class="item" data-id="${a.id}">
    <div class="item-head"><div>${statusPill(a)}</div></div>
    ${(c.objectives || []).length && c.objectives.every((o) => (o.checks || []).includes('未对应课标'))
    ? '<div class="banner warn">所有目标都没有对应到课标条目：课时信息里勾选的课标可能不对，请在“修改要求与材料”里检查后重新生成。</div>' : ''}
    <h4>教学目标</h4>
    <ol class="lines">${(c.objectives || []).map((o) => `<li><b>${esc(o.text)}</b> ${o.inferred ? '<span class="pill" title="由导入试卷或出题要求自动提炼，还没有确认">自动提炼</span>' : ''}
      ${(o.checks || []).map((x) => `<span class="pill warn">${esc(x)}</span>`).join(' ')}
      ${o.beyond_reason ? `<span class="pill warn" title="${esc(o.beyond_reason)}">超出课标：${esc(o.beyond_reason)}</span>` : ''}
      <div class="kv">达成标准：${esc(o.success_criterion || '（未填写）')}</div>
      ${(o.standard_refs || []).length ? `<div class="std-refs">依据课标：${o.standard_refs.map((s) => `<span class="std" tabindex="0" title="${esc(s.text)}（课标第 ${s.page} 页）">${esc(s.label)}</span>`).join('')}</div>` : ''}</li>`).join('')}</ol>
    <h4>重点</h4>${lines(c.key_points)}<h4>难点</h4>${lines(c.difficulties)}
    <h4>课堂活动（共 ${total} 分钟）</h4>
    <table class="activity-table"><tr><th>活动</th><th>用时</th><th>做法</th><th>对应目标</th></tr>${(c.activities || []).map((x) => `<tr><td>${esc(x.name)}</td><td>${x.minutes} 分钟</td>
      <td>${esc(x.description)}${x.evidence ? `<div class="kv">检验：${esc(x.evidence)}</div>` : ''}</td><td>${goalsOf(x)}</td></tr>`).join('')}</table>
    ${planSections(c, goalsOf)}
    ${c.notes ? `<div class="kv">提醒：${esc(c.notes)}</div>` : ''}
    ${c.revision ? `<div class="kv flag">这一版只改了：${esc(c.revision.label || c.revision.target)}（${esc(c.revision.instruction)}）</div>` : ''}
    <div class="item-actions review-actions"><button class="small secondary" data-act="edit-lesson-plan">修改</button>
      <button class="small secondary" data-act="open-revise">提修改意见</button>
      ${a.status !== 'confirmed' ? `${changeKindSelect(a.confirmed_version)}<button class="small" data-act="confirm">确认备课方案</button>` : ''}</div>
    <div class="edit-area"></div></div>`;
}

// AI 帮我看看: asked for from the revision panel, never shown unasked. Each remark can become the instruction,
// with the part it names (目标 2, 活动 3, 例题 1, 当堂检测第 1 题) chosen in the part list when it is there.
function renderPlanNotes(r) {
  const box = $('#plan-ai-notes');
  if (r.error) { box.innerHTML = `<div class="kv muted">${esc(r.error)}</div>`; return; }
  box.innerHTML = (r.issues || []).length
    ? `<div class="ai-notes">${r.issues.map((x, i) => `<div class="ai-note"><span>${esc(x)}</span>
        <button class="link small" data-use-note="${i}">用这条</button></div>`).join('')}</div>`
    : '<div class="kv muted">AI 没看出必须改的地方。</div>';
  S.planNotes = r.issues || [];
}

function useNote(text) {
  $('#revise-instruction').value = text;
  const pick = [[/目标\s*(\d+)/, (n) => $$('#revise-target option').filter((o) => o.value.startsWith('objective:'))[n - 1]?.value],
    [/活动\s*(\d+)/, (n) => `activity:${n}`], [/例题\s*(\d+)/, (n) => `example:${n}`], [/当堂检测第\s*(\d+)\s*题/, (n) => `check:${n}`]];
  for (const [re, value] of pick) {
    const m = re.exec(text);
    const v = m && value(Number(m[1]));
    if (v && $$('#revise-target option').some((o) => o.value === v)) { $('#revise-target').value = v; break; }
  }
  $('#revise-instruction').focus();
}

// 例题 and 当堂检测: what a 教案 needs to be taught from; answers fold away to keep the page short.
function planSections(c, goalsOf) {
  const tag = (x) => (goalsOf(x) ? ` <span class="pill">${goalsOf(x)}</span>` : '');
  let html = '';
  if ((c.examples || []).length) {
    html += `<h4>例题</h4>${c.examples.map((x, i) => `<div class="plan-ex"><div><b>例 ${i + 1}</b>${tag(x)}</div>
      <div class="stem">${esc(x.problem)}</div>
      ${x.solution ? `<details><summary>解答</summary><div class="answer">${esc(x.solution)}</div></details>` : ''}</div>`).join('')}`;
  }
  if ((c.exit_check || []).length) {
    html += `<h4>当堂检测</h4>${c.exit_check.map((x, i) => `<div class="plan-ex"><div><b>${i + 1}.</b>${tag(x)} <span class="stem">${esc(x.question)}</span></div>
      ${x.answer ? `<details><summary>答案</summary><div class="answer">${esc(x.answer)}</div></details>` : ''}</div>`).join('')}`;
  }
  return html;
}

function objectiveRow(o = {}) {
  return `<div class="obj-row" data-oid="${esc(o.id || '')}" data-inferred="${o.inferred ? '1' : ''}">
    <input class="o-text" placeholder="教学目标" value="${esc(o.text || '')}">
    <input class="o-crit" placeholder="达成标准：怎样从作答判断达成" value="${esc(o.success_criterion || '')}">
    <button class="small danger" data-act="remove-objective-row" title="删除">×</button></div>`;
}

// One example or exit-check item in the plan editor: objective numbers, the question, its solution or answer.
function planRow(kind, goals = '', text = '', answer = '') {
  const second = kind === 'ex' ? '解答' : '答案';
  return `<div class="plan-row" data-kind="${kind}">
    <input class="pr-goal" placeholder="目标序号" value="${esc(goals)}" aria-label="对应目标序号">
    <textarea class="pr-text" rows="2" placeholder="题目">${esc(text)}</textarea>
    <textarea class="pr-answer" rows="2" placeholder="${second}">${esc(answer)}</textarea>
    <button class="small danger" data-act="remove-plan-row" title="删除">×</button></div>`;
}

function lessonPlanForm(c) {
  const goalNo = Object.fromEntries((c.objectives || []).map((o, i) => [o.id, i + 1]));
  const nos = (x) => (x.objective_ids || []).map((id) => goalNo[id]).filter(Boolean).join(',');
  const acts = (c.activities || []).map((x) => [x.name, x.minutes, x.description, nos(x), x.evidence || ''].join('｜')).join('\n');
  return `<div class="edit-grid">
    <span class="label">教学目标</span><div class="f-objectives">${(c.objectives || []).map(objectiveRow).join('')}</div>
    <div><button class="small secondary" data-act="add-objective-row">添加目标</button></div>
    <label>重点（每行一条）<textarea class="f-key" rows="3">${esc((c.key_points || []).join('\n'))}</textarea></label>
    <label>难点（每行一条）<textarea class="f-diff" rows="2">${esc((c.difficulties || []).join('\n'))}</textarea></label>
    <label>课堂活动（每行：名称｜分钟｜做法｜对应目标序号，如 1,2｜检验方式）<textarea class="f-acts" rows="5">${esc(acts)}</textarea></label>
    <span class="label">例题</span><div class="f-examples">${(c.examples || []).map((x) => planRow('ex', nos(x), x.problem, x.solution)).join('')}</div>
    <div><button class="small secondary" data-act="add-plan-row" data-kind="ex">添加例题</button></div>
    <span class="label">当堂检测</span><div class="f-checks">${(c.exit_check || []).map((x) => planRow('ck', nos(x), x.question, x.answer)).join('')}</div>
    <div><button class="small secondary" data-act="add-plan-row" data-kind="ck">添加检测题</button></div>
    <label>提醒<input class="f-notes" value="${esc(c.notes || '')}"></label>
    <div class="item-actions"><button class="small" data-act="save-lesson-plan">保存修改</button><button class="small secondary" data-act="cancel-edit">取消</button></div></div>`;
}

// ---------- 05 讲题答疑 ----------

async function renderReview() {
  $('#tab-review').classList.toggle('direct-explain', !loopActive() && !S.overview.counts.review_plan.total);
  $('#ex-question').placeholder = '粘贴需要讲解的题目';
  $('#ex-ask').placeholder = '例如：学生不理解哪一步，想重点讲清什么';
  fillRoundSelect('#r-round');
  const round = Number($('#r-round').value || S.overview.latest_round || 1);
  const [patterns, plans] = await Promise.all([
    api('GET', `/api/projects/${S.pid}/patterns${S.aid ? `?assignment_id=${encodeURIComponent(S.aid)}` : ''}`),
    api('GET', `/api/projects/${S.pid}/review-plans?round=${round}${scopeQS()}`),
  ]);
  const confirmed = patterns.filter((p) => p.confirmed_version && (p.content.round || 1) === round);
  $('#draft-review').disabled = !confirmed.length;  // a 讲评稿 is built on this round's confirmed patterns
  $('#draft-review').title = confirmed.length ? '' : '这一轮还没有已确认的共性问题';
  $('#review-patterns').innerHTML = confirmed.length
    ? '<span class="label">针对这些共性问题：</span>' + confirmed.map((p) => `<label><input type="checkbox" value="${p.lineage_id}" checked> ${esc(p.content.name)}（${p.content.affected_learners.length}/${p.content.total_learners} 人）</label>`).join('')
    : `<div class="empty">${
      S.overview.counts.analysis.total
        ? '本轮学情尚未形成已确认的共性问题，暂不能生成整卷讲评稿；可以返回 04 重新汇总/确认，或直接使用下方「准备单题讲解」。'
        : '这一轮还没有已确认的共性问题。'
    }${loopActive() ? ' <button class="small secondary" data-current-action>去 04 学情分析处理 →</button>' : '（在“04 学情分析”中确认）'}</div>`;
  $('#review-plans').innerHTML = plans.length ? plans.map(reviewItem).join('') : '<div class="empty">这一轮还没有讲评稿。</div>';
  const exps = await api('GET', `/api/projects/${S.pid}/explanations`);
  $('#explanations').innerHTML = exps.map(explanationItem).join('');
  renderExport('#review-export', ['review_outline'], plans.some((x) => x.confirmed_version) || exps.some((x) => x.confirmed_version), round);
}

function explanationItem(a) {
  const c = a.content;
  return `<div class="item" data-id="${a.id}">
    <div class="item-head"><div><b>讲解草稿</b> <span class="pill ${c.mode === 'answer' ? 'info' : ''}">${esc(c.scope_note)}</span></div><div>${statusPill(a)}</div></div>
    <div class="kv">题目：${esc(c.question)}</div>
    ${c.student_answer ? `<div class="kv">学生作答：<span class="quote">${esc(c.student_answer)}</span></div>` : ''}
    <h4>讲解重点</h4>${lines(c.focus)}<h4>关键步骤</h4>${lines(c.steps)}
    ${c.pitfalls.length ? `<h4>可能的易错点（预判）</h4>${lines(c.pitfalls)}` : ''}
    ${c.answer_comment ? `<h4>针对这份作答</h4><p>${esc(c.answer_comment)}</p>${c.quotes.map((q) => `<div class="quote">${esc(q)}</div>`).join('')}` : ''}
    ${c.quotes_rejected ? `<div class="kv flag">${c.quotes_rejected} 处引用在学生作答中找不到，已去掉。</div>` : ''}
    <h4>课堂追问</h4>${lines(c.follow_up)}
    ${a.status !== 'confirmed' ? '<div class="item-actions"><button class="small" data-act="confirm">确认</button></div>' : ''}</div>`;
}

function reviewItem(a) {
  const c = a.content;
  return `<div class="item" data-id="${a.id}">
    <div class="item-head"><div><b>第 ${c.round} 轮讲评稿</b></div><div>${statusPill(a)}</div></div>
    <h4>讲解重点</h4>${lines(c.focus)}
    ${c.sections.map((x, i) => `<div class="item">
      <b>${i + 1}. ${esc(x.title)}</b> <span class="pill">${esc(x.pattern_name)}</span>
      <h4>关键步骤</h4>${lines(x.key_steps)}
      <h4>典型错误辨析</h4>
      ${x.typical_quote ? `<div class="quote">${esc(x.typical_quote)}</div><div class="kv">学生原文（第 ${x.typical_source.question_no} 题），已核对</div>` : (x.quote_rejected ? '<div class="kv">模型给的“典型错误”不是学生原文，已去掉</div>' : '')}
      <div class="kv">${esc(x.error_analysis)}</div>
      <h4>课堂追问</h4>${lines(x.follow_up)}</div>`).join('')}
    ${c.closing ? `<div class="kv">${esc(c.closing)}</div>` : ''}
    <div class="item-actions"><button class="small secondary" data-act="edit-review">编辑</button>
      ${a.status !== 'confirmed' ? `${changeKindSelect(a.confirmed_version)}<button class="small" data-act="confirm">确认</button>` : ''}</div>
    <div class="edit-area"></div></div>`;
}

function reviewForm(c) {
  return `<div class="edit-grid">
    <label>讲解重点（每行一条）<textarea class="f-focus" rows="3">${esc((c.focus || []).join('\n'))}</textarea></label>
    ${c.sections.map((x, i) => `<div class="item f-section" data-i="${i}"><b>${i + 1}. ${esc(x.pattern_name)}</b>
      <label>标题<input class="f-title" value="${esc(x.title)}"></label>
      <label>关键步骤（每行一条）<textarea class="f-steps" rows="3">${esc(x.key_steps.join('\n'))}</textarea></label>
      <label>典型错误辨析<textarea class="f-analysis" rows="3">${esc(x.error_analysis)}</textarea></label>
      <label>课堂追问（每行一条）<textarea class="f-follow" rows="2">${esc(x.follow_up.join('\n'))}</textarea></label></div>`).join('')}
    <label>总结<textarea class="f-closing" rows="2">${esc(c.closing || '')}</textarea></label>
    <div class="item-actions"><button class="small" data-act="save-review">保存为新版本</button><button class="small secondary" data-act="cancel-edit">取消</button></div></div>`;
}

function comparisonView(a) {
  const c = a.content;
  const list = (xs) => xs.length ? esc(xs.join('、')) : '—';
  return `<p class="muted">第 ${c.round_a} 轮 → 第 ${c.round_b} 轮 ${a.stale ? '<span class="pill bad" title="它依据的题目、评分标准或教案改过了">需要更新</span>' : ''}</p>
    <div class="table-scroll"><table><tr><th>共性问题</th><th>前一轮涉及</th><th>复测</th><th>已改善</th><th>仍存在</th><th>新出现</th><th>未复测</th></tr>
    ${c.patterns.map((r) => `<tr><td>${esc(r.name)}${r.enough_evidence ? '' : '<div class="kv">没有针对它的复测题，证据不足</div>'}
        ${(r.same_tag_elsewhere || []).length ? `<div class="kv flag">其他题有同类失分：${list(r.same_tag_elsewhere)}（不计入“仍存在”，请自行判断）</div>` : ''}</td><td>${list(r.before)}</td><td>${list(r.retested)}</td>
      <td>${list(r.improved)}</td><td>${list(r.persisting)}</td><td>${list(r.new)}</td><td>${list(r.not_retested)}</td></tr>`).join('')}</table></div>
    <p class="muted">复测、已改善、仍存在、新出现都只按针对这个共性问题出的再练题统计。</p>`;
}


// Where each kind of stale result is redone. Gradings are redone together by the button under the list.
const STALE_REDO = {
  analysis: { label: '重新分析', tab: 'analysis', target: '#analyze' },
  problem_pattern: { label: '重新分析', tab: 'analysis', target: '#analyze' },
  comparison: { label: '重新对比', tab: 'analysis', target: '#compare' },
  review_plan: { label: '去核对讲评稿', tab: 'review', target: '#review-plans' },
  question: { label: '去核对题目', tab: 'questions', target: '#questions' },
  rubric: { label: '去核对评分标准', tab: 'questions', target: '#questions' },
  objective: { label: '去核对目标', tab: 'prep', target: '#lesson-plan' },
  lesson_plan: { label: '去核对教案', tab: 'prep', target: '#lesson-plan' },
};

// Which stage shows a result that needs an update: where it is made, and redone.
const STALE_TAB = {
  lesson_plan: 'prep', objective: 'prep', question: 'questions', rubric: 'questions', grading: 'grading',
  analysis: 'analysis', problem_pattern: 'analysis', comparison: 'analysis', review_plan: 'review', explanation: 'review',
};

// 需要更新: at the top of the stage the results belong to, next to the work they affect (LESSON_LOOP_DESIGN.md 6.4).
function renderStale() {
  const pane = $(`#tab-${S.tab}`);
  if (!pane || !STAGES.includes(S.tab)) return;
  let box = $('.stale-box', pane);
  if (!box) { box = document.createElement('div'); box.className = 'card stale-box'; $('.stage-head', pane).after(box); }
  const stale = S.overview.stale.filter((m) => STALE_TAB[m.type] === S.tab);
  box.classList.toggle('hidden', !stale.length);
  if (!stale.length) { box.innerHTML = ''; return; }
  const graded = stale.filter((m) => m.type === 'grading');
  // Identical-looking items (a pattern found by both a partial and a complete analysis) become one row: x2.
  const groups = new Map();
  [...stale].sort((a, b) => a.round - b.round).forEach((m) => {
    const k = [m.assignment_id, m.type, m.detail, m.round, m.version, m.redone].join('|');
    if (groups.has(k)) groups.get(k).ids.push(m.id); else groups.set(k, { ...m, ids: [m.id] });
  });
  const latest = S.overview.latest_round || 1;
  box.innerHTML = `<h3>需要更新 <span class="pill warn">${stale.length}</span></h3>
    <p class="muted">它们依据的题目、评分标准或教案做了实质修改：可以重做，也可以保留原结果。旧结果都会保留。</p>
    ${[...groups.values()].map((m) => {
      const redo = STALE_REDO[m.type];
      const act = m.redone
        ? '<span class="pill ok">已有新的结果</span><button class="small" data-resolve="redone">确认已重做</button>'
        : redo && m.type !== 'grading' ? `<button class="small" data-redo="${m.type}" data-aid="${esc(m.assignment_id || '')}" data-round="${m.round}">${redo.label}</button>` : '';
      return `<div class="item" data-mark="${m.ids.join(',')}">
        <div class="item-head"><div><b>${esc(TYPE_LABEL[m.type] || m.type)}</b>${m.detail ? `「${esc(m.detail)}」` : ''}${latest > 1 ? ` · 第 ${m.round} 轮` : ''}${m.ids.length > 1 ? ` <span class="pill">×${m.ids.length}</span>` : ''}</div>
          <div class="muted">${m.cause ? esc(TYPE_LABEL[m.cause.type]) + '改成了第 ' + m.cause.version + ' 版，这条结果用的是旧版' : '它依据的内容改过了'}</div></div>
        <div class="item-actions">${act}<button class="small secondary" data-resolve="kept">保留原结果</button></div></div>`;
    }).join('')}
    ${graded.length ? `<div class="row"><button data-act="regrade-stale">按新的评分标准重新批改这 ${graded.length} 道</button></div>` : ''}`;
}

// 导出: shown under a stage's result once there is something confirmed to export.
const EXPORT_LABEL = { lesson_plan: '导出教案', student_paper: '学生练习（不含答案）', teacher_key: '答案与评分标准', review_outline: '导出讲评提纲' };
function renderExport(sel, kinds, show, round) {
  const box = $(sel);
  box.classList.toggle('hidden', !show);
  if (!show) { box.innerHTML = ''; return; }
  const q = `round=${round || S.overview.latest_round || 1}${S.aid ? `&assignment_id=${encodeURIComponent(S.aid)}` : ''}`;
  box.innerHTML = kinds.map((k) => `<span class="export-item"><span class="label">${EXPORT_LABEL[k]}</span>
    <a class="textlink" target="_blank" href="${BASE}/api/projects/${S.pid}/deliverables/${k}?fmt=html&${q}">打印 / PDF</a>
    <a class="textlink" href="${BASE}/api/projects/${S.pid}/deliverables/${k}?fmt=docx&${q}">Word</a></span>`).join('');
}

// ---------- events ----------

function bindEvents() {
  $('#project-select').addEventListener('change', (e) => (e.target.value ? selectProject(e.target.value) : showHome()));
  $('#new-project-btn').addEventListener('click', () => showWelcome(true));
  $('#cancel-project').addEventListener('click', () => (S.pid && S.view === 'project' ? showWelcome(false) : showHome()));
  $('#home-btn').addEventListener('click', () => showHome());
  $('#scope-assignment').addEventListener('change', async (e) => { S.aid = e.target.value || null; await refresh(); });
  $('#assign-btn').addEventListener('click', (e) => busy(e.target, '布置中…', async () => {
    const round = Number($('#q-round').value || 1);
    const parent = S.pendingParent && S.pendingParent.round === round ? S.pendingParent.aid : '';
    const a = await api('POST', `/api/projects/${S.pid}/assignments`, { offering_id: $('#assign-class').value, round, title: $('#assign-title').value, parent_id: parent });
    $('#assign-title').value = ''; S.pendingParent = null; S.aid = a.id;
    toast(`已布置给${a.class_name}：${a.questions} 道题，名单 ${a.roster} 人；接下来在“作业批改”里导入这个班的作答`);
    await refresh();
  }));
  $('#derive-btn').addEventListener('click', (e) => busy(e.target, '复制中…', async () => {
    const r = await api('POST', `/api/projects/${S.pid}/derive`, { offering_id: $('#use-plan-class').value });
    await loadProjects(r.project.id, false);
    await selectProject(r.project.id, { tab: 'prep' });
    toast(`已建立本班调整版：复制了${r.copied.plan ? '备课方案和' : ''} ${r.copied.questions} 道题（都是草稿），修改后确认即可，原任务不受影响`);
  }));
  $('#ex-go').addEventListener('click', (e) => busy(e.target, '生成中…', async () => {
    const r = await api('POST', `/api/projects/${S.pid}/explain`, { question: $('#ex-question').value, ask: $('#ex-ask').value, student_answer: $('#ex-answer').value });
    showNote(r.context_note); toast('讲解草稿已生成，请核对后确认'); await refresh();
  }));
  $('#use-plan').addEventListener('click', (e) => busy(e.target, '处理中…', async () => {
    const s = await api('POST', `/api/projects/${S.pid}/use-plan`, { offering_id: $('#use-plan-class').value });
    toast(`已加入该班课时安排：${s.title}（计划中）`);
  }));
  // Pick the subject from the project name ("高一数学…") unless the teacher chose one by hand.
  const subjectSel = $('#subject-select');
  subjectSel.addEventListener('change', () => { subjectSel.dataset.manual = '1'; });
  $('#project-form [name=title]').addEventListener('input', (e) => {
    if (subjectSel.dataset.manual) return;
    const hit = S.meta.subjects.find((s) => (s.aliases || [s.name]).some((n) => e.target.value.includes(n)) || (s.id === 'ai' && /AI|人工智能/i.test(e.target.value)));
    if (hit) subjectSel.value = hit.id;
  });
  document.querySelector('#workspace').addEventListener('click', (e) => {
    const go = e.target.closest('[data-goto]');
    if (go) { goNext(S.overview.next[Number(go.dataset.goto)]); return; }
    if (e.target.closest('[data-current-action]')) { goNext(currentAction()); return; }
    const blk = e.target.closest('[data-block]');
    if (blk) { goNext(S.overview.blockers[S.tab][blk.dataset.block]); return; }
    const goTab = e.target.closest('[data-go-tab]');
    if (goTab) { goNext({ tab: goTab.dataset.goTab, target: goTab.dataset.goTarget || '' }); return; }
    if (e.target.closest('[data-continue]')) {
      const btn = e.target.closest('[data-continue]');
      if (btn.disabled) return;
      const c = CONTINUE[S.tab][Number(btn.dataset.continue)];
      if (c.action === 'next-lesson') { openNextLesson(); return; }
      goNext({ tab: c.tab, target: c.target || `#tab-${c.tab} .stage-head` });
    }
  });
  $('#edit-project').addEventListener('click', () => {
    const box = $('#project-edit');
    $('#project-copy').classList.add('hidden');
    box.classList.toggle('hidden');
    if (!box.classList.contains('hidden')) renderProjectEdit();
  });
  $('#copy-lesson-btn').addEventListener('click', async () => {
    const box = $('#project-copy');
    $('#project-edit').classList.add('hidden');
    const opening = box.classList.contains('hidden');
    box.classList.toggle('hidden');
    if (!opening) return;
    box.innerHTML = '<div class="muted">加载任教课程中…</div>';
    const all = await api('GET', '/api/courses').catch(() => []);
    const curCid = S.overview?.course?.id || '';
    const curSubj = S.overview?.project?.subject || '';
    const others = all
      .filter((c) => c.id !== curCid)
      .sort((a, b) => Number(b.subject === curSubj) - Number(a.subject === curSubj));
    if (!others.length) {
      box.innerHTML = `<h3>复制到其他班</h3>
        <p class="muted">还没有其他任教课程。先点左侧「＋ 添加任教课程」为另一个班建好课程，就可以把这节课的教案和题目一键复制过去。</p>
        <div class="row"><button type="button" id="cp-add-course">去添加任教课程</button><button type="button" class="secondary" id="cp-cancel">取消</button></div>`;
      $('#cp-add-course').addEventListener('click', async () => { box.classList.add('hidden'); S.newCourse = true; await showHome(); });
      $('#cp-cancel').addEventListener('click', () => box.classList.add('hidden'));
      return;
    }
    const p = S.overview.project;
    box.innerHTML = `<h3>复制到其他班</h3>
      <p class="muted">将本课时的教案、题目、评分标准、课标和材料复制到目标任教课程（已确认的内容保持已确认，目标班可直接开始批改；两个班的后续批改和学情完全独立）。</p>
      <div class="grid-form">
        <label>目标任教课程<select id="cp-target">${others.map((c) => `<option value="${esc(c.id)}">${esc(courseLabel(c))}</option>`).join('')}</select></label>
        <label>新课时名称（可选）<input id="cp-title" value="${esc(p.title)}" placeholder="默认沿用当前课时名称"></label>
        <div class="wide"><button type="button" id="cp-submit">复制教案与题目</button> <button type="button" class="secondary" id="cp-cancel">取消</button></div>
      </div>`;
    $('#cp-cancel').addEventListener('click', () => box.classList.add('hidden'));
    $('#cp-submit').addEventListener('click', (e) => busy(e.target, '复制中…', async () => {
      const targetId = $('#cp-target').value;
      const targetName = $('#cp-target').selectedOptions[0]?.textContent || '';
      const title = $('#cp-title').value.trim();
      const r = await api('POST', `/api/projects/${S.pid}/copy-to-course`, { target_course_id: targetId, title });
      box.classList.add('hidden');
      const parts = [];
      if (r.copied.plan) parts.push('教案 1 份');
      if (r.copied.questions) parts.push(`题目 ${r.copied.questions} 道`);
      toast(`已复制到「${targetName}」${parts.length ? `（${parts.join('、')}）` : ''}`);
      S.course = r.course_id;
      await openLesson(r.project.id, r.tab);
    }));
  });
  $('#project-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const p = await busy(e.submitter, '创建中…', () => api('POST', '/api/projects', Object.fromEntries(f.entries())));
    if (p) { e.target.reset(); delete subjectSel.dataset.manual; await loadProjects(p.id); toast('项目已创建，先添加课程材料'); }
  });
  $('#tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]');
    if (b) { S.tab = b.dataset.tab; showNote(''); renderTab(); window.scrollTo({ top: 0 }); }
  });
  ['#q-round', '#g-round', '#a-round'].forEach((sel) => $(sel).addEventListener('change', (e) => {
    S.round = Number(e.target.value || 1);
    syncRoute();
    renderTab();
  }));
  $('#tab-prep').addEventListener('input', (e) => markCourseDirty(e.target));
  // 材料勾选和"只用某章节"也一样：没保存前，重渲染按老师改过的来
  $('#materials').addEventListener('input', (e) => {
    const row = e.target.closest('[data-mat]');
    if (!row || !e.target.classList.contains('mat-focus')) return;
    S.matDraft = S.matDraft || { focus: {}, use: {} };
    S.matDraft.focus[row.dataset.mat] = e.target.value;
  });
  $('#materials').addEventListener('change', (e) => {
    const row = e.target.closest('[data-mat]');
    if (!row || !e.target.classList.contains('mat-use')) return;
    S.matDraft = S.matDraft || { focus: {}, use: {} };
    S.matDraft.use[row.dataset.mat] = e.target.checked;
  });
  window.addEventListener('beforeunload', (e) => { if (hasUnsavedDrafts()) { e.preventDefault(); e.returnValue = ''; } });

  $('#add-material').addEventListener('click', (e) => {
    const text = $('#material-text').value.trim();
    if (!text) { toast('请先粘贴参考材料文字，或直接上传文档 / 教案图片', true); $('#material-text').focus(); return; }
    busy(e.target, '添加中…', async () => {
      await api('POST', `/api/projects/${S.pid}/materials`, { text, filename: $('#material-name').value || '粘贴文本' });
      $('#material-text').value = ''; $('#material-name').value = '';
      toast('材料已添加'); await refresh();
    });
  });
  $('#material-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const fd = new FormData(); fd.append('file', file);
    if (file.type.startsWith('image/') || /\.(jpe?g|png|webp)$/i.test(file.name)) {
      if (S.materialImageURL) URL.revokeObjectURL(S.materialImageURL);
      S.materialImageURL = URL.createObjectURL(file);
      S.materialImage = file;
      $('#material-ocr').classList.remove('hidden');
      $('#material-ocr').innerHTML = `<img class="material-source" src="${esc(S.materialImageURL)}" alt="待核对教案图片"><p class="muted">识别完成后请核对文字，再加入材料。</p><button data-act="material-ocr-retry">识别教案图片</button><div class="material-ocr-result"></div>`;
      await transcribeMaterial();
    } else {
      await busy(null, '读取与识别文件中…', async () => {
        const r = await api('POST', `/api/projects/${S.pid}/materials/upload`, fd);
        if (r && r.needs_review) {
          S.materialImage = file;
          if (S.materialImageURL) { URL.revokeObjectURL(S.materialImageURL); S.materialImageURL = null; }
          $('#material-ocr').classList.remove('hidden');
          $('#material-ocr').innerHTML = `<p class="muted">检测到扫描版 PDF（已识别 ${r.pages || 1} 页），请核对文字后再加入参考材料。</p>`
            + `<div class="material-ocr-result">${r.note ? `<p class="banner warn">${esc(r.note)}</p>` : ''}`
            + `<textarea id="material-ocr-text" rows="8">${esc(r.text)}</textarea>`
            + `<div class="row"><button data-act="material-ocr-save">核对无误，加入参考材料</button></div></div>`;
          toast(`扫描版 PDF 已识别 ${r.pages || 1} 页，请核对后点“加入参考材料”`);
        } else {
          toast('文件已导入');
          await refresh();
        }
      });
    }
    e.target.value = '';
  });
  $('#nl-cancel').addEventListener('click', () => $('#next-lesson-card').classList.add('hidden'));
  $('#nl-create').addEventListener('click', (e) => busy(e.target, '创建中…', async () => {
    const p = await api('POST', `/api/projects/${S.pid}/next-lesson`, { knowledge_module: $('#nl-module').value, lesson: $('#nl-lesson').value });
    $('#next-lesson-card').classList.add('hidden');
    S.tab = 'prep';
    await loadProjects(p.id);
    toast('已新建下一课时，上一课时的学情已带入；核对课时信息后生成备课方案');
  }));
  document.querySelector('#workspace').addEventListener('click', (e) => {
    if (e.target.closest('[data-home]')) { showHome(); return; }
    const rpick = e.target.closest('[data-round-pick]');
    if (rpick) { S.round = Number(rpick.dataset.roundPick); syncRoute(); renderTab(); return; }
    if (e.target.closest('#g-import-paper')) {
      const text = $('#g-paper-text').value.trim();
      if (!text) { toast('请先粘贴试卷文字，或上传试卷图片 / PDF 识别', true); $('#g-paper-text').focus(); return; }
      busy(e.target.closest('#g-import-paper'), '整理中…', async (job) => {
        const r = await api('POST', `/api/projects/${S.pid}/import-paper`, { text, filename: '导入试卷' });
        showNote(r.context_note);
        const m = importPaperMessage(r);
        toast(m.text + (m.warn ? '' : '：请核对题目和评分标准，确认后到 03 导入作答'), m.warn);
        await refresh();
        await goNext({ tab: 'questions', target: '#questions' }, job);
      });
      return;
    }
    const rp = e.target.closest('[data-repin]');
    if (rp) {
      busy(rp, '处理中…', async () => {
        const r = await api('POST', `/api/assignments/${S.aid}/repin`, { question_lineage: rp.dataset.repin });
        toast(r.changed ? `本班已改用新版本，${r.regrade} 条批改记录需要重新批改（在“作业批改”里点“批改本轮作答”）` : '已经是最新版本');
        await refresh();
      });
      return;
    }
    const kp = e.target.closest('[data-keep]');
    if (kp) {
      busy(kp, '处理中…', async () => {
        await api('POST', `/api/assignments/${S.aid}/keep`, { question_lineage: kp.dataset.keep });
        toast('本班继续用原版本；以后再有新版本时会再提醒');
        await refresh();
      });
      return;
    }
    const b = e.target.closest('[data-open-project]');
    if (b) { S.tab = 'prep'; loadProjects(b.dataset.openProject); }
  });
  $('#save-course').addEventListener('click', (e) => busy(e.target, '保存中…', async () => {
    const changed = await saveCourseInfo();
    clearCourseDirty();
    toast(changed ? '课时信息已保存' : '没有改动'); await refresh();
  }));
  $('#generate-questions').addEventListener('click', (e) => {
    // No lesson plan and no topic yet: the topic is all that is needed to start; saved as the task's topic.
    if (!$('#q-topic-wrap').classList.contains('hidden') && !$('#q-topic').value.trim()) {
      toast('先写下这次练习的主题或范围', true); $('#q-topic').focus(); return undefined;
    }
    return generateQuestions(e.target);
  });
  const generateQuestions = (btn) => busy(btn, '出题中…', async () => {
    const topic = $('#q-topic-wrap').classList.contains('hidden') ? '' : $('#q-topic').value.trim();
    if (topic) {
      await api('PATCH', `/api/projects/${S.pid}`, { knowledge_module: topic });
      // The topic is saved now: the heading and the form say so during the minute of generating, not after it.
      S.overview.project.knowledge_module = topic;
      $('#q-topic').value = '';
      $('#q-topic-wrap').classList.add('hidden');
      renderContinue();
    }
    const types = $$('#type-boxes input[type=checkbox]:checked').map((i) => i.value);
    const r = await api('POST', `/api/projects/${S.pid}/questions/generate`, {
      types, ...readBlueprint(), difficulty: $('#q-difficulty').value, purpose: $('#q-purpose').value, notes: $('#q-notes').value, ab: null,  // A/B is a research comparison the server samples per question (EDU_AB_RATE); never a teacher's choice
    });
    showNote(r.context_note);
    const dropped = r.candidates.flatMap((c) => c.dropped || []);
    const base = `生成了 ${r.candidates[0].questions.length} 道题，请核对后确认`
      + (dropped.length ? `；丢弃 ${dropped.length} 道不完整的题：${dropped.join('；')}` : '');
    const compared = (r.alternatives || []).length;
    if (r.background) {
      // Questions are ready; the checks (and the comparisons they gate) land later.
      toast(`${base}${compared ? `；其中 ${compared} 道题另有一个版本，可以在下面比较` : ''}。自检在后台进行，完成后页面会自动更新`);
      S.showRound = 1; await refresh();
      watchBackground(S.pid, r.background.run);
      return;
    }
    toast(base + (compared ? `；其中 ${compared} 道题另有一个版本，可以在下面比较，不比较也可以` : ''), dropped.length > 0);
    S.showRound = 1; await refresh();
  });
  $('#coverage').addEventListener('click', async (e) => {
    const g = e.target.closest('[data-goals]');
    if (g) { await onGoalEdit(g); return; }
    const b = e.target.closest('[data-fill]');
    if (!b) return;
    busy(b, '出题中…', async () => {
      const types = $$('#type-boxes input[type=checkbox]:checked').map((i) => i.value);
      const r = await api('POST', `/api/projects/${S.pid}/questions/generate`, {
        types, count: 1, difficulty: $('#q-difficulty').value, purpose: $('#q-purpose').value, notes: $('#q-notes').value, ab: false, objective_ids: [b.dataset.fill],
      });
      showNote(r.context_note); toast('已为这条目标补了 1 道题，请核对后确认'); S.showRound = 1; await refresh();
    });
  });
  async function transcribePaperInto(fileInput, textareaSel) {
    const files = [...fileInput.files];
    fileInput.value = '';
    if (!files.length) return;
    if (files.length > 8) { toast('一次最多上传 8 页试卷图片或 PDF', true); return; }
    const fd = new FormData();
    files.forEach((f) => fd.append('files', f));
    await busy(null, '识别试卷中…', async () => {
      const r = await api('POST', `/api/projects/${S.pid}/import-paper/transcribe`, fd);
      const box = $(textareaSel);
      box.value = box.value.trim() ? `${box.value.trim()}\n\n${r.text}` : r.text;
      toast(`已识别 ${r.pages} 页试卷${r.note ? `（${r.note}）` : ''}，核对后点“导入试卷”`);
      box.focus();
    });
  }
  $('#paper-file').addEventListener('change', (e) => transcribePaperInto(e.target, '#paper-text'));
  document.querySelector('#workspace').addEventListener('change', (e) => {
    if (e.target.id === 'g-paper-file') transcribePaperInto(e.target, '#g-paper-text');
  });
  $('#import-paper').addEventListener('click', (e) => {
    const text = $('#paper-text').value.trim();
    if (!text) { toast('请先粘贴试卷文字，或上传试卷图片 / PDF 识别', true); $('#paper-text').focus(); return; }
    busy(e.target, '整理中…', async () => {
      const r = await api('POST', `/api/projects/${S.pid}/import-paper`, { text, filename: '导入试卷' });
      const m = importPaperMessage(r);
      if (!m.warn) $('#paper-text').value = '';  // 有缺题时保留原文，方便补录或重新导入
      showNote(r.context_note);
      toast(m.text + (m.warn ? '' : '，备课方案已补充自动提炼的目标（草稿），请核对确认'), m.warn); await refresh();
    });
  });
  $('#add-roster').addEventListener('click', (e) => busy(e.target, '加入中…', async () => {
    const aliases = $('#roster').value.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
    const r = await api('POST', `/api/projects/${S.pid}/learners`, { aliases });
    $('#roster').value = ''; toast(`加入 ${r.added.length} 人`); await refresh();
  }));
  $('#sub-csv-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      let text = new TextDecoder('utf-8').decode(buf);
      if (text.includes('\ufffd')) {
        try { text = new TextDecoder('gbk').decode(buf); } catch { /* keep utf-8 */ }
      }
      $('#sub-csv').value = text.replace(/^\ufeff/, '');
      toast(`已读取 ${file.name}，核对后点“导入作答”`);
    } catch {
      toast('读取 CSV 文件失败', true);
    } finally {
      e.target.value = '';
    }
  });
  $('#import-subs').addEventListener('click', (e) => busy(e.target, '导入中…', async () => {
    const r = await api('POST', `/api/projects/${S.pid}/submissions`, scoped({ csv: $('#sub-csv').value, round: Number($('#g-round').value || 1), add_missing: $('#sub-add-missing').checked }));
    const msgs = [`导入 ${r.created} 道作答` + (r.blank ? `（其中 ${r.blank} 道空白，按未作答记 0 分）` : '')];
    if (r.unmatched_learners.length) msgs.push(`名单中没有：${r.unmatched_learners.join('、')}（未导入，可勾选“自动加入名单”后再导入）`);
    if ((r.added_learners || []).length) msgs.push(`已把 ${r.added_learners.join('、')} 加入名单`);
    const renamed = Object.entries(r.matched_names || {});
    if (renamed.length) msgs.push(`按名单对应：${renamed.map(([a, b]) => `“${a}”→${b}`).join('、')}`);
    if ((r.empty_rows || []).length) msgs.push(`${r.empty_rows.join('、')} 整行没有作答，未导入（视为缺考）`);
    if (r.unchanged) msgs.push(`${r.unchanged} 道与已导入的作答相同，已跳过`);
    if ((r.kept || []).length) msgs.push(`${r.kept.join('、')}在表格里留空，已保留原来的作答`);
    msgs.push(...replacedNotes(r));
    if (r.problems.length) msgs.push(r.problems.join('；'));
    $('#import-result').textContent = msgs.join('。');
    if (r.replaced_teacher_graded || r.unmatched_learners.length) toast(msgs.join('。'), true);
    if (r.created) { $('#sub-csv').value = ''; saveGradingDraft(); }
    await refresh();
  }));
  const addPhotoFiles = (files) => {
    const added = [...files];
    S.photoFiles = [...(S.photoFiles || []), ...added].slice(0, 120);
    if (S.photoFiles.length === 120 && added.length) toast('单次最多选择 120 个文件');
    renderPicked();
  };
  const pickPhotos = (e) => { addPhotoFiles(e.target.files); e.target.value = ''; };
  $('#ph-camera-input').addEventListener('change', pickPhotos);
  $('#ph-files').addEventListener('change', pickPhotos);
  $('#ph-camera').addEventListener('click', () => takePhoto(addPhotoFiles));
  $('#gradings').addEventListener('click', (e) => {
    const f = e.target.closest('[data-g-stu]');
    if (f) {
      S.gradingStudent = f.dataset.gStu || '';
      if (S.gradingsList?.length) $('#gradings').innerHTML = gradingTable(S.gradingsList);
      return;
    }
  });
  $('#import-tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-import-tab]');
    if (tab) setImportTab(tab.dataset.importTab);
  });
  $('#roster-toggle')?.addEventListener('click', () => {
    S.rosterOpen = !S.rosterOpen;
    $('#roster-editor')?.classList.toggle('hidden', !S.rosterOpen);
    $('#roster-toggle').textContent = S.rosterOpen ? '收起' : '管理名单';
  });
  $('#sub-csv-template')?.addEventListener('click', async () => {
    try {
      const qs = await api('GET', `/api/projects/${S.pid}/questions?round=${$('#g-round').value || 1}${scopeQS()}`);
      const nos = qs.map((q) => q.content?.no).filter((n) => n != null).sort((a, b) => a - b);
      const header = ['学生', ...(nos.length ? nos.map((n) => `第${n}题`) : ['第1题', '第2题'])].join(',');
      const box = $('#sub-csv');
      if (!box.value.trim() || !box.value.startsWith('学生,')) {
        box.value = `${header}\n${box.value.trim()}`.trim() + '\n';
      }
      box.focus();
      toast('已按当前题号填入表头');
    } catch (e) { toast(e.message, true); }
  });
  $('#ph-picked').addEventListener('click', (e) => {
    const i = e.target.dataset.remove;
    if (i === undefined) return;
    S.photoFiles.splice(Number(i), 1);
    renderPicked();
  });
  $('#ph-transcribe').addEventListener('click', (e) => busy(e.target, '识别中…', async () => {
    const files = S.photoFiles || [];
    if (!files.length) throw new Error('请先拍照或选择试卷图片 / PDF');
    const origin = { pid: S.pid, aid: S.aid || '', round: Number($('#g-round').value || 1) };
    const learner = $('#ph-learner').value.trim();
    const pagesPer = Math.max(1, Math.min(8, Number($('#ph-pages').value || 1)));
    const hasPdf = files.some((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || ''));
    const useBatch = hasPdf || !learner || files.length > pagesPer;
    const fd = new FormData();
    fd.append('round', String(origin.round));
    if (origin.aid) fd.append('assignment_id', origin.aid);
    files.forEach((f) => fd.append('files', f));
    $('#photo-error').classList.add('hidden');
    try {
      if (useBatch) {
        fd.append('pages_per_student', String(pagesPer));
        if (learner) fd.append('learners', learner);
        const res = await api('POST', `/api/projects/${origin.pid}/photo-answers/transcribe-batch`, fd);
        storeTranscribedDraft(origin, 'batch', res);
      } else {
        fd.append('learner', learner);
        const res = await api('POST', `/api/projects/${origin.pid}/photo-answers/transcribe`, fd);
        if (storeTranscribedDraft(origin, 'single', res)) showNote(res.context_note);
      }
    } catch (error) {
      if (S.pid === origin.pid) {
        $('#photo-error').textContent = '本次识别未完成，照片仍已保留。请点击“开始识别”重试；若仍失败，可换清晰图片或直接导入作答文字。';
        $('#photo-error').classList.remove('hidden');
      }
      throw error;
    }
  }));
  $('#ph-draft').addEventListener('input', syncPhotoDraftEdits);
  $('#ph-draft').addEventListener('change', syncPhotoDraftEdits);
  $('#ph-draft').addEventListener('click', (e) => {
    const useDet = e.target.closest('[data-use-detected]');
    if (useDet) {
      const card = useDet.closest('.batch-paper');
      const inp = card && $('.batch-learner', card);
      if (inp) { inp.value = useDet.dataset.useDetected; syncPhotoDraftEdits(); toast(`已改用卷面姓名「${useDet.dataset.useDetected}」`); }
      return;
    }
    const useDetSingle = e.target.closest('[data-use-detected-single]');
    if (useDetSingle) {
      const inp = $('#ph-single-learner');
      if (inp) { inp.value = useDetSingle.dataset.useDetectedSingle; syncPhotoDraftEdits(); toast(`已改用卷面姓名「${useDetSingle.dataset.useDetectedSingle}」`); }
      return;
    }
    if (e.target.id === 'ph-discard') { S.photoDraft = null; renderPhotoDraft(); return; }
    if (e.target.id === 'ph-batch-discard') { S.photoBatchDraft = null; renderPhotoDraft(); return; }
    if (e.target.id === 'ph-batch-import') {
      busy(e.target, '导入中…', async () => {
        syncPhotoDraftEdits();
        const batch = S.photoBatchDraft;
        if (!batch || (batch.pid && batch.pid !== S.pid)) throw new Error('识别结果不属于当前课时，请切换回原课时再导入');
        const cards = $$('.batch-paper', $('#ph-draft'));
        const byIdx = Object.fromEntries(batch.items.map((x) => [String(x.index), x]));
        const items = cards.map((card) => {
          const src = byIdx[card.dataset.batchIdx];
          if (!src || src.error) return null;
          return {
            learner: $('.batch-learner', card).value.trim(),
            photos: src.photos || [],
            generation_id: src.generation_id || null,
            paper_id: src.paper_id || null,
            answers: $$('textarea[data-no]', card).map((t) => {
              const blankCb = $(`input.ph-blank[data-blank-no="${t.dataset.no}"]`, card);
              return { question_no: Number(t.dataset.no), text: t.value, blank: !!blankCb?.checked };
            }),
          };
        }).filter(Boolean);
        const r = await api('POST', `/api/projects/${S.pid}/photo-answers/batch`, scoped({
          round: batch.round, add_missing: $('#ph-batch-add-missing').checked, items,
        }));
        const msg = [`导入 ${r.imported_students} 名学生的 ${r.created} 道作答`, ...replacedNotes(r)].join('；') + (r.errors.length ? `；未导入：${r.errors.join('；')}` : '');
        toast(msg, r.errors.length > 0 || !!r.replaced_teacher_graded);
        if (!r.errors.length) {
          S.photoBatchDraft = null; S.photoFiles = []; $('#ph-learner').value = '';
          saveGradingDraft();
          renderPicked(); renderPhotoDraft();
        }
        await refresh();
      });
      return;
    }
    if (e.target.id !== 'ph-import') return;
    busy(e.target, '导入中…', async () => {
      syncPhotoDraftEdits();
      const d = S.photoDraft;
      if (!d || (d.pid && d.pid !== S.pid)) throw new Error('识别结果不属于当前课时，请切换回原课时再导入');
      const learner = ($('#ph-single-learner')?.value || d.learner || '').trim();
      const answers = $$('#ph-draft textarea[data-no]').map((t) => {
        const blankCb = $(`#ph-draft input.ph-blank[data-blank-no="${t.dataset.no}"]`);
        return { question_no: Number(t.dataset.no), text: t.value, blank: !!blankCb?.checked };
      });
      const r = await api('POST', `/api/projects/${S.pid}/photo-answers`, scoped({
        learner, round: d.round, answers, photos: d.photos, add_missing: $('#ph-add-missing').checked, generation_id: d.generation_id,
      }));
      const who = r.learner || learner;
      toast([`导入 ${who} 的 ${r.created} 道作答`, ...(who !== learner ? [`按名单对应为 ${who}`] : []), ...replacedNotes(r), ...r.problems].join('；'), r.problems.length > 0 || !!r.replaced_teacher_graded);
      S.photoDraft = null; S.photoFiles = []; $('#ph-learner').value = '';
      saveGradingDraft();
      renderPicked(); renderPhotoDraft(); await refresh();
    });
  });
  $('#grade-round').addEventListener('click', (e) => busy(e.target, '批改中…', async () => {
    const r = await api('POST', `/api/projects/${S.pid}/grade`, scoped({ round: Number($('#g-round').value || 1) }));
    S.gradeFailures = Object.fromEntries((r.failed || []).map((f) => [`${f.learner}:${f.question_no}`, f.error]));
    const msgs = [`批改了 ${r.graded} 道作答`, `其中 ${r.review_queue} 道需复核`];
    if (r.skipped.length) msgs.push(`跳过 ${r.skipped.length} 道（${r.skipped.map((s) => s.why).filter((v, i, a) => a.indexOf(v) === i).join('；')}）`);
    if (r.failed.length) msgs.push(`失败 ${r.failed.length} 道（已保留在下方列表，可重试或由老师直接判分）`);
    toast(msgs.join('，'), r.failed.length > 0); await refresh();
  }));
  $('#queue').addEventListener('click', async (e) => {
    if (e.target.closest('[data-retry-grade]')) {
      $('#grade-round').click();
      return;
    }
    const mg = e.target.closest('[data-manual-grade]');
    if (mg) {
      await busy(mg, '准备中…', async () => {
        await api('POST', `/api/submissions/${encodeURIComponent(mg.dataset.manualGrade)}/manual-grade`);
        toast('已加入待复核列表，请直接给各评分要点打分并确认');
        await refresh();
      });
    }
  });
  $('#confirm-auto').addEventListener('click', (e) => busy(e.target, '确认中…', async () => {
    const r = await api('POST', `/api/projects/${S.pid}/gradings/confirm`, scoped({ round: Number($('#g-round').value || 1) }));
    toast(`确认了 ${r.confirmed} 道作答的批改` + (r.held ? `；${r.held} 道需要先复核或处理依据变化，未包含在批量确认中` : '')); await refresh();
  }));
  $('#analyze').addEventListener('click', (e) => busy(e.target, '分析中…', async () => {
    const r = await api('POST', `/api/projects/${S.pid}/analyze`, scoped({ round: Number($('#a-round').value || 1), partial: $('#a-partial').checked }));
    showNote(r.context_note); toast(r.patterns.length ? `归纳出 ${r.patterns.length} 个共性问题，请核对确认` : '分析完成'); await refresh();
  }));
  $('#practice').addEventListener('click', (e) => busy(e.target, '出题与自检中…', async (job) => {
    const ids = $$('#review-patterns input:checked').map((i) => i.value);
    const r = await api('POST', `/api/projects/${S.pid}/practice`, scoped({ pattern_ids: ids, count: Number($('#p-count').value), round: Number($('#r-round').value || 1) }));
    showNote(r.context_note);
    const cur = currentAssignment();
    if (r.parent_assignment_id && cur) S.pendingParent = { aid: r.parent_assignment_id, offering_id: cur.offering_id, round: r.round };
    toast(`第 ${r.round} 轮再练题：${r.questions.length} 道，请在“02 出题改题”中确认` + (cur ? `，确认后布置给${cur.class_name}` : '') + ((r.dropped || []).length ? `；丢弃 ${r.dropped.length} 道：${r.dropped.join('；')}` : ''), (r.dropped || []).length > 0);
    S.showRound = r.round; S.tab = 'questions';
    if (job) job.tab = 'questions';  // the job itself opened 02: not a reason for “已完成，回到…”
    await refresh();
  }));
  $('#curriculum-list').addEventListener('change', () => { S.curTouched = true; });
  $('#curriculum-off').addEventListener('change', (e) => { S.curTouched = true; $('#curriculum-box').classList.toggle('off', e.target.checked); });
  $('#curriculum-search').addEventListener('click', (e) => busy(e.target, '搜索中…', () => renderCurriculum($('#curriculum-q').value.trim())));
  $('#curriculum-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#curriculum-search').click(); } });
  const draftPlan = (btn) => busy(btn, '生成中…', async () => {
    await saveCourseInfo();  // what the teacher typed is what the plan is based on
    clearCourseDirty();
    const r = await api('POST', `/api/projects/${S.pid}/lesson-plan/draft`);
    showNote(r.context_note); toast('备课方案已生成，请核对修改后确认'); await refresh();
  });
  $('#draft-lesson-plan').addEventListener('click', (e) => draftPlan(e.target));
  $('#regen-plan').addEventListener('click', (e) => {
    if (!window.confirm('按现在的要求重新生成一份教案？当前方案会保留在历史里，但你对它的修改不会带到新方案。')) return;
    draftPlan(e.target);
  });
  $('#draft-review').addEventListener('click', (e) => busy(e.target, '生成中…', async () => {
    const ids = $$('#review-patterns input:checked').map((i) => i.value);
    const r = await api('POST', `/api/projects/${S.pid}/review/draft`, scoped({ round: Number($('#r-round').value || 1), pattern_ids: ids }));
    showNote(r.context_note); toast('讲评稿已生成，请核对后确认'); await refresh();
  }));
  $('#r-round').addEventListener('change', (e) => {
    S.round = Number(e.target.value || 1);
    syncRoute();
    renderTab();
  });
  $('#compare').addEventListener('click', (e) => busy(e.target, '对比中…', async () => {
    const cur = currentAssignment();
    await api('POST', `/api/projects/${S.pid}/compare`, cur && cur.parent_id ? { assignment_id: cur.id } : { round_a: Number($('#cmp-a').value), round_b: Number($('#cmp-b').value) });
    await refresh();
  }));

  document.body.addEventListener('click', onAction);
}

async function onAction(e) {
  const btn = e.target.closest('button');
  if (!btn) return;
  const item = btn.closest('[data-id]');
  const act = btn.dataset.act;
  if (btn.dataset.redo) {  // open the stage where this result is redone, in the class and round it belongs to
    const r = STALE_REDO[btn.dataset.redo];
    S.aid = btn.dataset.aid || null;
    S.showRound = Number(btn.dataset.round) || null;
    S.tab = r.tab;
    await refresh();
    await goNext({ tab: r.tab, target: r.target });
    return;
  }
  if (btn.dataset.resolve) {
    const marks = btn.closest('[data-mark]').dataset.mark.split(',');
    await busy(btn, '…', async () => {
      for (const mark of marks) await api('POST', `/api/stale/${mark}/resolve`, { resolution: btn.dataset.resolve });
      await refresh();
    });
    return;
  }
  const kind = () => { const sel = item && $('.change-kind', item); return sel ? sel.value : 'substantive'; };
  switch (act) {
    case 'confirm':
      await busy(btn, '确认中…', async () => { await api('POST', `/api/artifacts/${item.dataset.id}/confirm`, { change_kind: kind() }); toast('已确认'); await refresh(); });
      break;
    case 'cancel-edit': {
      const box = btn.closest('.new-objective');
      if (box) box.remove(); else { const area = btn.closest('.edit-area') || btn.closest('.new-question-area'); if (area) area.innerHTML = ''; }
      rememberDraft();
      break;
    }
    case 'remark-open': {
      // 按意见修改: one line of what to change; the AI keeps everything else as it is.
      $('.edit-area', item).innerHTML = `<div class="regen remark">
        <input class="remark-text" data-suggest-field="remark" placeholder="写下修改意见，例如：数据换成整数；去掉第（2）问；评分要点把过程分细一点" value="${esc(btn.dataset.note || '')}">
        <div class="suggest-row" data-suggest-row="remark"><button type="button" class="link small" data-suggest="remark">AI 提示</button><span class="muted"></span></div>
        <button class="small" data-act="remark-go">让 AI 按意见改</button><button class="small secondary" data-act="cancel-edit">取消</button></div>`;
      $('.remark-text', item).focus();
      break;
    }
    case 'remark-go': {
      const remark = $('.remark-text', item).value.trim();
      if (!remark) { toast('先写下修改意见', true); break; }
      await busy(btn, '修改与自检中…', async () => {
        const r = await api('POST', `/api/questions/${item.dataset.id}/revise`, { instruction: remark });
        showNote(r.context_note);
        toast(r.background ? '已按意见改好，自检在后台进行，完成后页面会更新' : '已按意见改好，存为新的一版，请核对后确认');
        S.showRound = Number($('#q-round').value || 1); await refresh();
        if (r.background) watchBackground(S.pid, r.background.run);
      });
      break;
    }
    case 'regen-open':
      $('.edit-area', item).innerHTML = `<div class="regen">
        <select class="regen-kind"><option value="">换一道同类题</option><option value="更简单">更简单</option><option value="更难">更难</option><option value="换个真实情境">换个真实情境</option></select>
        <input class="regen-note" data-suggest-field="regen_note" placeholder="其他要求（选填），例如：不要用分数">
        <div class="suggest-row" data-suggest-row="regen_note"><button type="button" class="link small" data-suggest="regen_note">AI 提示</button><span class="muted"></span></div>
        <button class="small" data-act="regen-go">生成</button><button class="small secondary" data-act="cancel-edit">取消</button></div>`;
      break;
    case 'regen-go': {
      const kind = $('.regen-kind', item).value;
      const note = $('.regen-note', item).value.trim();
      const levels = ['基础', '中等', '较难'];
      const now = (await api('GET', `/api/projects/${S.pid}/questions?round=${$('#q-round').value || 1}`)).find((x) => x.id === item.dataset.id);
      const cur = levels.indexOf((now && now.content.difficulty_requested) || '中等');
      const difficulty = kind === '更简单' ? levels[Math.max(0, cur - 1)] : kind === '更难' ? levels[Math.min(2, cur + 1)] : null;
      await busy(btn, '换题中…', async () => {
        const r = await api('POST', `/api/questions/${item.dataset.id}/regenerate`, { instruction: [kind, note].filter(Boolean).join('；'), difficulty });
        showNote(r.context_note);
        toast(r.background ? '已换成新的一版，自检在后台进行，完成后页面会更新' : '已换成新的一版，请核对后确认');
        S.showRound = Number($('#q-round').value || 1); await refresh();
        if (r.background) watchBackground(S.pid, r.background.run);
      });
      break;
    }
    case 'adopt-solver':
      await busy(btn, '处理中…', async () => {
        await api('POST', `/api/questions/${item.dataset.id}/adopt-solver`);
        toast('已采用独立解题的答案，存为新版本，请核对后确认'); S.showRound = Number($('#q-round').value || 1); await refresh();
      });
      break;
    case 'edit-question': {
      const qs = await api('GET', `/api/projects/${S.pid}/questions?round=${$('#q-round').value || 1}`);
      const q = qs.find((x) => x.id === item.dataset.id);
      if (!q) { toast('这道题刚刚被后台更新了新版本，页面已刷新，请重新点编辑'); await refresh(); break; }
      $('.edit-area', item).innerHTML = questionForm(q);
      break;
    }
    case 'new-question':
      $('.new-question-area').innerHTML = `<div class="item">${questionForm(null)}</div>`;
      break;
    case 'add-point': {
      const list = $('.f-points', btn.closest('.edit-grid, .correction'));
      list.insertAdjacentHTML('beforeend', pointRow({ id: '', description: '', score: 1 }));
      break;
    }
    case 'remove-point':
      btn.closest('.point-row').remove();
      break;
    case 'save-question': {
      const form = readQuestionForm(btn.closest('.edit-grid'));
      await busy(btn, '保存中…', async () => {
        const qs = await api('GET', `/api/projects/${S.pid}/questions?round=${$('#q-round').value || 1}`);
        const q = qs.find((x) => x.id === item.dataset.id);
        if (!q) { toast('这道题刚刚被后台更新了新版本，页面已刷新，请核对后再保存', true); await refresh(); return; }
        const changedQ = JSON.stringify(pick(q.content, Object.keys(form.question))) !== JSON.stringify(form.question);
        const changedR = JSON.stringify(q.rubric.content.points.map((p) => pick(p, ['id', 'description', 'score']))) !== JSON.stringify(form.rubric.points.map((p) => pick(p, ['id', 'description', 'score'])));
        if (changedQ) await api('PUT', `/api/artifacts/${q.id}`, { content: form.question });
        if (changedR) await api('PUT', `/api/artifacts/${q.rubric.id}`, { content: form.rubric });
        closeEditors(item);
        toast(changedQ || changedR ? '已保存为草稿，确认后生效' : '没有改动'); await refresh();
      });
      break;
    }
    case 'create-question': {
      const form = readQuestionForm(btn.closest('.edit-grid'));
      await busy(btn, '添加中…', async () => {
        await api('POST', `/api/projects/${S.pid}/questions`, { ...form, round: Number($('#q-round').value || 1) });
        $('.new-question-area').innerHTML = '';
        toast('题目已添加为草稿'); await refresh();
      });
      break;
    }
    case 'delete-question':
      if (!confirm('删除这道草稿题？题目和它的评分标准会一起删除（研究记录中保留）。')) break;
      await busy(btn, '删除中…', async () => {
        const r = await api('POST', `/api/questions/${item.dataset.id}/delete`);
        toast(`已删除第 ${r.no} 题` + (r.renumbered ? '，后面的题目已顺延编号' : ''));
        await refresh();
      });
      break;
    case 'confirm-all-questions':
      await busy(btn, '确认中…', async () => {
        const qs = await api('GET', `/api/projects/${S.pid}/questions?round=${$('#q-round').value || 1}`);
        let n = 0;
        for (const q of qs.filter((x) => x.status !== 'candidate' && batchConfirmable(x))) {
          if (q.status === 'draft') await api('POST', `/api/artifacts/${q.id}/confirm`, { change_kind: 'substantive' });
          else if (q.rubric && q.rubric.status === 'draft') await api('POST', `/api/artifacts/${q.rubric.id}/confirm`, { change_kind: 'substantive' });
          n += 1;
        }
        const left = qs.filter((x) => x.status !== 'candidate' && !x.confirmed_version).length - n;
        toast(`确认了 ${n} 道题` + (left > 0 ? `；还有 ${left} 道需要逐题核对后确认` : ''));
        await refresh();
      });
      break;
    case 'confirm-question':
      await busy(btn, '确认中…', async () => {
        const qs = await api('GET', `/api/projects/${S.pid}/questions?round=${$('#q-round').value || 1}`);
        const q = qs.find((x) => x.id === item.dataset.id);
        if (!q) { toast('这道题刚刚被后台自检更新了新版本，页面已刷新，请核对后再确认'); await refresh(); return; }
        if (q.status !== 'confirmed') await api('POST', `/api/artifacts/${q.id}/confirm`, { change_kind: kind() });
        else if (q.rubric && q.rubric.status !== 'confirmed') await api('POST', `/api/artifacts/${q.rubric.id}/confirm`, { change_kind: kind() });
        toast('题目与评分标准已确认'); await refresh();
      });
      break;
    case 'material-ocr-retry': await transcribeMaterial(); break;
    case 'material-ocr-save': {
      const text = $('#material-ocr-text').value.trim();
      if (!text) { toast('请先核对识别文字', true); return; }
      await busy(btn, '添加中…', async () => {
        await api('POST', `/api/projects/${S.pid}/materials`, { text, filename: S.materialImage.name });
        $('#material-ocr').classList.add('hidden'); S.materialImage = null;
        if (S.materialImageURL) { URL.revokeObjectURL(S.materialImageURL); S.materialImageURL = null; }
        toast('核对后的识别文字已加入材料'); await refresh();
      });
      break;
    }
    case 'recognize-submission': {
      await busy(btn, '读取照片中…', async () => {
        const original = await api('GET', `/api/artifacts/${item.dataset.id}`);
        S.photoFiles = await Promise.all((original.content.photos || []).map(async (name) => {
          const response = await fetch(photoUrl(name));
          if (!response.ok) throw new Error('读取照片失败，请重试');
          return new File([await response.blob()], name, { type: 'image/jpeg' });
        }));
        $('#ph-learner').value = original.content.learner_alias;
        $('#ph-pages').value = String(Math.max(1, Math.min(8, S.photoFiles.length)));
        S.photoDraft = null; S.photoBatchDraft = null; renderPicked(); renderPhotoDraft();
        setImportTab('teacher');
        S.setupOpen.grading = true; await renderGrading();
        $('#photo-card').scrollIntoView({ behavior: 'smooth' });
        $('#ph-transcribe').click();
      });
      break;
    }
    case 'save-submission': {
      const text = $('.submission-text', item).value.trim();
      if (!text) { toast('作答不能为空', true); return; }
      await busy(btn, '保存中…', async () => {
        const original = await api('GET', `/api/artifacts/${item.dataset.id}`);
        const updated = await api('PUT', `/api/artifacts/${item.dataset.id}`, { content: { ...original.content, text, needs_transcription: false } });
        await api('POST', `/api/artifacts/${updated.id}/confirm`, { change_kind: 'substantive' });
        toast('作答已更正，相关批改需重新生成；旧版本已保留'); await refresh();
      });
      break;
    }
    case 'override': {
      const points = $$('tr[data-point]', item).map((tr) => ({
        id: tr.dataset.point, score: $('.o-score', tr).value === '' ? null : Number($('.o-score', tr).value),
        error_tag: $('.o-tag', tr).value, error_note: $('.o-note', tr).value,
      }));
      if (points.some((p) => p.score === null || Number.isNaN(p.score))) { toast('请为每个要点填写分数（灰色数字是 AI 建议，需要老师自己填入）', true); return; }
      await busy(btn, '提交中…', async () => {
        await api('POST', `/api/gradings/${item.dataset.id}/override`, { points, note: $('.o-comment', item).value });
        toast('已按老师判定保存'); await refresh();
      });
      break;
    }
    case 'edit-analysis': {
      const a = await api('GET', `/api/artifacts/${item.dataset.id}`);
      $('.edit-area', item).innerHTML = `<div class="edit-grid"><label>学情概述<textarea class="f-summary" rows="4">${esc(a.content.summary || '')}</textarea></label>
        <div class="item-actions"><button class="small" data-act="save-analysis">保存为新版本</button><button class="small secondary" data-act="cancel-edit">取消</button></div></div>`;
      break;
    }
    case 'save-analysis':
      await busy(btn, '保存中…', async () => {
        const text = $('.f-summary', item).value.trim();
        if (!text) { toast('概述不能为空', true); return; }
        await api('PUT', `/api/artifacts/${item.dataset.id}`, { content: { summary: text, summary_source: 'teacher' } });
        toast('已保存为新版本草稿，请确认'); await refresh();
      });
      break;
    case 'edit-pattern': {
      const a = await api('GET', `/api/artifacts/${item.dataset.id}`);
      $('.edit-area', item).innerHTML = `<div class="edit-grid"><label>名称<input class="f-name" value="${esc(a.content.name)}"></label>
        <label>描述<textarea class="f-desc" rows="2">${esc(a.content.description)}</textarea></label>
        <div class="item-actions"><button class="small" data-act="save-pattern">保存为新版本</button><button class="small secondary" data-act="cancel-edit">取消</button></div></div>`;
      break;
    }
    case 'save-pattern':
      await busy(btn, '保存中…', async () => {
        await api('PUT', `/api/artifacts/${item.dataset.id}`, { content: { name: $('.f-name', item).value, description: $('.f-desc', item).value } });
        toast('已保存为草稿'); await refresh();
      });
      break;
    case 'edit-lesson-plan':
    case 'edit-review': {
      const a = await api('GET', `/api/artifacts/${item.dataset.id}`);
      $('.edit-area', item).innerHTML = act === 'edit-review' ? reviewForm(a.content) : lessonPlanForm(a.content);
      break;
    }
    case 'add-objective-row':
      $('.f-objectives', item).insertAdjacentHTML('beforeend', objectiveRow());
      break;
    case 'remove-objective-row':
      btn.closest('.obj-row').remove();
      break;
    case 'open-revise': {
      const panel = $('#revise-row');
      panel.open = true;
      panel.scrollIntoView({ behavior: 'smooth', block: 'center' });
      $('#revise-instruction').focus({ preventScroll: true });
      break;
    }
    case 'add-plan-row':
      $(btn.dataset.kind === 'ex' ? '.f-examples' : '.f-checks', item).insertAdjacentHTML('beforeend', planRow(btn.dataset.kind));
      break;
    case 'remove-plan-row':
      btn.closest('.plan-row').remove();
      break;
    case 'save-lesson-plan': {
      const split = (v) => v.split('\n').map((x) => x.trim()).filter(Boolean);
      const rows = $$('.obj-row', item);
      const objectives = rows.map((r) => ({
        id: r.dataset.oid || undefined, text: $('.o-text', r).value, success_criterion: $('.o-crit', r).value,
        inferred: r.dataset.inferred === '1' || undefined,
      })).filter((o) => o.text.trim());
      const goalIds = (text) => (text || '').split(/[,，、\s]+/).map((n) => rows[Number(n) - 1]).filter(Boolean).map((r) => r.dataset.oid).filter(Boolean);
      const activities = split($('.f-acts', item).value).map((line) => {
        const [name, minutes, description, goals, evidence] = line.split(/[｜|]/);
        return { name: (name || '').trim(), minutes: Number(minutes) || 0, description: (description || '').trim(), objective_ids: goalIds(goals), evidence: (evidence || '').trim() };
      });
      const planRows = (sel, a, b) => [...item.querySelectorAll(`${sel} .plan-row`)]
        .map((r) => ({ objective_ids: goalIds($('.pr-goal', r).value), [a]: $('.pr-text', r).value.trim(), [b]: $('.pr-answer', r).value.trim() }))
        .filter((x) => x[a]);
      await busy(btn, '保存中…', async () => {
        await api('PUT', `/api/artifacts/${item.dataset.id}`, { content: {
          objectives, key_points: split($('.f-key', item).value), difficulties: split($('.f-diff', item).value), activities, notes: $('.f-notes', item).value,
          examples: planRows('.f-examples', 'problem', 'solution'), exit_check: planRows('.f-checks', 'question', 'answer'),
        } });
        closeEditors(item);
        toast('已保存修改，确认后生效'); await refresh();
      });
      break;
    }
    case 'save-review': {
      const split = (v) => v.split('\n').map((x) => x.trim()).filter(Boolean);
      await busy(btn, '保存中…', async () => {
        const a = await api('GET', `/api/artifacts/${item.dataset.id}`);
        const sections = a.content.sections.map((x, i) => {
          const box = $(`.f-section[data-i="${i}"]`, item);
          return { ...x, title: $('.f-title', box).value, key_steps: split($('.f-steps', box).value), error_analysis: $('.f-analysis', box).value, follow_up: split($('.f-follow', box).value) };
        });
        await api('PUT', `/api/artifacts/${item.dataset.id}`, { content: { focus: split($('.f-focus', item).value), sections, closing: $('.f-closing', item).value } });
        closeEditors(item);
        toast('已保存为草稿，确认后生效'); await refresh();
      });
      break;
    }
    case 'save-project':
      await busy(btn, '保存中…', async () => {
        const box = $('#project-edit');
        const body = { title: $('.pe-title', box).value, grade: $('.pe-grade', box).value, notes: $('.pe-notes', box).value };
        const sel = $('.pe-subject', box);
        if (!sel.disabled) body.subject = sel.value;
        await api('PATCH', `/api/projects/${S.pid}`, body);
        const unit = $('.pe-unit', box);
        if (unit && unit.value !== (S.overview.project.unit_id || '')) await api('PUT', `/api/projects/${S.pid}/unit`, { unit_id: unit.value });
        box.classList.add('hidden');
        toast('已保存');
        await loadProjects(S.pid);
      });
      break;
    case 'correct-open': {
      const qlin = btn.closest('[data-qlin]').dataset.qlin;
      const box = $(`.correction-area[data-for="${qlin}"]`);
      const imp = await api('GET', `/api/assignments/${S.aid}/correction?question_lineage=${encodeURIComponent(qlin)}`);
      box.innerHTML = `<div class="correction" data-qlin="${qlin}">
        <div class="kv">更正后，只有这次布置改用新的评分标准；本班这道题的 ${imp.gradings} 条批改记录会标为“需要更新”，重新批改并确认后才成为有效成绩，旧结果保留。</div>
        ${imp.other_assignments.length ? `<div class="kv flag">这些布置也在用同一版评分标准，不会被自动修改：${imp.other_assignments.map((o) => esc(`${o.class_name}·${o.title}`)).join('、')}。需要时到对应布置里分别更正。</div>` : ''}
        <div class="f-points">${imp.rubric.content.points.map(pointRow).join('')}</div>
        <div class="row"><button class="small secondary" data-act="add-point">加一个要点</button></div>
        <div class="row"><input class="c-note" placeholder="更正理由（选填）"><button class="small" data-act="correct-go">确认更正本次评分依据</button><button class="small secondary" data-act="correct-cancel">取消</button></div></div>`;
      break;
    }
    case 'correct-cancel':
      btn.closest('.correction-area').innerHTML = '';
      break;
    case 'correct-go': {
      const box = btn.closest('.correction');
      const points = $$('.point-row', box).map((r, i) => {
        const pt = { id: r.dataset.pid || `P${i + 1}`, description: $('.p-desc', r).value.trim(), score: Number($('.p-score', r).value) };
        const check = JSON.parse(r.dataset.check || 'null');
        if (check) pt.check = check;
        if (r.dataset.target) pt.target_pattern = r.dataset.target;
        return pt;
      });
      await busy(btn, '更正中…', async () => {
        const r = await api('POST', `/api/assignments/${S.aid}/correct-rubric`, { question_lineage: box.dataset.qlin, content: { points }, note: $('.c-note', box).value });
        toast(`已更正：${r.regrade} 条批改记录待重新批改` + (r.other_assignments.length ? `；${r.other_assignments.length} 个其他布置仍用原版本` : ''));
        await refresh();
      });
      break;
    }
    case 'close-project-edit':
      $('#project-edit').classList.add('hidden');
      break;
    case 'regrade-stale':
      await busy(btn, '重新批改中…', async () => {
        let n = 0;
        if (S.aid) n = (await api('POST', `/api/projects/${S.pid}/grade`, { assignment_id: S.aid })).graded;
        else for (const r of rounds()) n += (await api('POST', `/api/projects/${S.pid}/grade`, { round: r })).graded;
        toast(`重新批改了 ${n} 道作答`); await refresh();
      });
      break;
    default:
  }
}

function pick(obj, keys) { const o = {}; keys.forEach((k) => { o[k] = obj[k] ?? (Array.isArray(obj[k]) ? [] : obj[k]); }); return o; }

// ---------- 我的教学 (home: courses, classes, tasks) ----------

function dayOf(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${two(d.getHours())}:${two(d.getMinutes())}`;
}

async function showHome() {
  S.view = 'home';
  store.set('edu.view', 'home');
  $('#project-select').value = '';
  await renderHome();  // fill first, so the page never shows stale lists
  $('#workspace').classList.add('hidden');
  $('#welcome').classList.add('hidden');
  $('#admin').classList.add('hidden');
  $('#home').classList.remove('hidden');
  window.scrollTo({ top: 0 });
  syncRoute();
}

function courseLabel(c) {
  const cls = (c.class_name || '').trim();
  return cls && cls !== '本班' && !(c.title || '').includes(cls) ? `${c.title} · ${cls}` : c.title;
}

async function renderHome() {
  const courses = await api('GET', '/api/courses');
  const setup = !courses.length || !!S.newCourse;
  $('#setup-card').classList.toggle('hidden', !setup);
  $('#setup-card h2').textContent = courses.length ? '添加任教课程' : '先填一次任教课程';
  $('#nc-create').textContent = courses.length ? '添加任教课程' : '开始使用';
  $('#nc-cancel').classList.toggle('hidden', !courses.length);
  $('#home-body').classList.toggle('hidden', setup);
  $('#home-navigation').classList.toggle('hidden', setup);
  if (setup) { S.home = null; return; }
  if (!courses.some((c) => c.id === S.course)) S.course = courses[0].id;
  store.set('edu.course', S.course);
  $('#home-course').innerHTML = courses.map((c) => `<option value="${c.id}">${esc(courseLabel(c))}</option>`).join('');
  $('#home-course').value = S.course;
  $('#home-course').classList.remove('hidden');
  const [crs, lessons] = await Promise.all([
    api('GET', `/api/courses/${S.course}/lesson-home`),
    api('GET', `/api/courses/${S.course}/lessons`),
  ]);
  S.home = { course: crs, lessons };
  $('#course-title').textContent = crs.title;
  $('#course-line').textContent = [crs.subject_name, crs.grade, crs.class ? `${crs.class.name} · ${crs.members.length} 人` : ''].filter(Boolean).join(' · ');
  renderSettings(crs);
  // 带上最近一节课的学情: offered when an earlier lesson has confirmed 学情; off unless the teacher ticks it.
  const ls = crs.latest_status;
  $('#nl-carry-wrap').classList.toggle('hidden', !ls);
  if (!ls) $('#nl-carry').checked = false;
  else {
    $('#nl-carry-wrap').dataset.from = ls.id;
    $('#nl-carry-text').textContent = `带上「${ls.title}」的学情`
      + (ls.patterns.length ? `：${ls.patterns.join('、')}` : '（学情概述）') + '，备课和出题时参考';
  }
  $('#lesson-list').innerHTML = lessons.length ? lessons.map(lessonRow).join('')
    : '<div class="empty rail-empty">还没有课时，点击上方新建。</div>';
  $('#rail-lesson-count').textContent = lessons.length;
  $('#home-summary').innerHTML = `<div><strong>${lessons.length}</strong><span>课时</span></div><div><strong>${crs.members.length}</strong><span>名学生</span></div><div><strong>${lessons.filter((l) => l.stages.review).length}</strong><span>课时已讲评</span></div>`;
  const latest = lessons[0];
  const activeStage = latest?.next?.tab;
  $('#home-resume').innerHTML = latest ? `<div class="section-kicker">最近的课时</div><div class="resume-body"><div><h2>${esc(latest.title)}</h2><p class="muted">${esc(dayOf(latest.updated_at))} · ${esc(latest.state)}</p></div><button data-open-lesson="${esc(latest.id)}" data-tab="${latest.next?.tab || 'prep'}" data-target="${esc(latest.next?.target || '')}">${latest.next ? '继续：' + esc(latest.next.label) : '打开课时'} →</button></div><div class="resume-stages">${STAGES.map((t, i) => `<button data-open-lesson="${esc(latest.id)}" data-tab="${t}" class="${latest.stages[t] ? 'done' : ''}${t === activeStage ? ' current' : ''}"><span>${latest.stages[t] ? '✓' : String(i + 1).padStart(2, '0')}</span>${STAGE_NAME[t]}${t === activeStage ? '<em class="resume-state">待办</em>' : ''}</button>`).join('')}</div>` : '';
  $('#home-resume').classList.toggle('hidden', !latest);
}

const STAGE_SHORT = { prep: '备课', questions: '出题', grading: '批改', analysis: '学情', review: '讲评' };
const START_TAB = { prep: 'prep', grading: 'grading', explain: 'review' };
const START_FOCUS = { prep: '#course-module', grading: '#g-paper-text', explain: '#ex-question' };

// One line per lesson: where its loop stands and the one thing to do next (LESSON_LOOP_DESIGN.md 4.1).
function lessonRow(l, index) {
  const nextTab = l.next?.tab || 'prep';
  const isOpenLesson = S.view === 'project' && l.id === S.pid;
  const opened = S.view === 'project' ? isOpenLesson : index === 0;
  return `<details class="rail-lesson${isOpenLesson ? ' active-lesson' : ''}" data-lesson-id="${esc(l.id)}" ${opened ? 'open' : ''}>
    <summary>
      <button type="button" class="rail-lesson-open" data-open-lesson="${esc(l.id)}" data-tab="${nextTab}" title="打开：${esc(l.title)}">
        <span class="rail-lesson-name">${esc(l.title)}</span>
        <span class="rail-lesson-state">${esc(l.state)}</span>
      </button>
      <span class="rail-lesson-toggle" data-lesson-toggle role="button" tabindex="0" aria-label="展开或收起这节课的环节">›</span>
    </summary>
    <div class="rail-stages">${STAGES.map((t, i) => `<button data-open-lesson="${esc(l.id)}" data-tab="${t}" class="${t === nextTab ? 'current' : ''} ${l.stages[t] ? 'done' : ''} ${isOpenLesson && t === S.tab ? 'active' : ''}"><span class="rail-step-mark">${l.stages[t] ? '✓' : String(i + 1).padStart(2, '0')}</span><span>${STAGE_NAME[t]}</span>${t === nextTab ? '<span class="rail-step-state">待办</span>' : ''}</button>`).join('')}</div></details>`;
}

function renderSettings(crs) {
  $('#cs-title').value = crs.title;
  $('#cs-grade').value = crs.grade || '';
  $('#cs-class').value = crs.class?.name && crs.class.name !== '本班' ? crs.class.name : '';
  $('#cs-count').textContent = `${crs.members.length} 人`;
  $('#cs-members').innerHTML = crs.members.length
    ? crs.members.map((m) => `<span class="member">${esc(m.alias)}<button class="link small" data-member-off="${m.id}" aria-label="移出 ${esc(m.alias)}">×</button></span>`).join('')
    : '<div class="empty">还没有学生名单：可以在这里添加，也可以在批改时导入作答时自动加入。</div>';
  $('#course-materials').innerHTML = crs.materials.length
    ? crs.materials.map((m) => `<div class="kv">${esc(m.filename)} <span class="pill">${m.chars} 字</span></div>`).join('')
    : '<div class="empty">还没有课程资料</div>';
}

async function openLesson(pid, tab, target) {
  await loadProjects(pid, false);
  await selectProject(pid, { tab, aid: null });
  if (target) await goNext({ tab, target });
}

// The records tab belongs to the open workspace, so its research and trial cards follow that workspace's course,
// not whichever course the home page last showed.
const TASK_KIND = { prep: '备课', practice: '出练习', grading: '批改', explain: '讲解', legacy: '旧项目' };

function recordsCourse() {
  // The back office reports on the course picked on "我的教学"; a workspace's tab follows that workspace.
  if (S.view === 'admin') return S.course || S.home?.course?.id || '';
  return S.overview?.course?.id || S.course || '';
}

async function renderTrial() {
  const box = $('#trial-report');
  const course = recordsCourse();
  if (!course) { box.innerHTML = '<div class="empty">请先在右上角选择一门课程。</div>'; return; }
  let r;
  try {
    r = await api('GET', `/api/trial/report?course_id=${encodeURIComponent(course)}`);
  } catch (e) {
    box.innerHTML = `<div class="kv muted">试用记录暂时无法读取：${esc(e.message)}</div>`;
    return;
  }
  const s = r.summary;
  const secs = (v) => (v == null ? '—' : v >= 60 ? `${Math.floor(v / 60)} 分 ${Math.round(v % 60)} 秒` : `${Math.round(v)} 秒`);
  const ad = s.adoption;
  const re = s.repeated_entry;
  const kpi = (val, label) => `<div class="admin-kpi"><strong>${esc(String(val))}</strong><span>${esc(label)}</span></div>`;
  box.innerHTML = [
    `<div class="admin-kpis">` + [
      kpi(`${s.usable}/${s.tasks}`, '可用任务 / 总任务'),
      kpi(secs(s.time.median_seconds), '中位完成耗时'),
      kpi(secs(s.time.wait_seconds), '累计模型等待'),
      kpi(`${ad.plans_used}/${ad.plans} · ${ad.questions_used}/${ad.questions}`, '教案 / 题目采用'),
    ].join('') + `</div>`,
    `<div class="kv" style="margin:8px 0 12px">总耗时 ${esc(secs(s.time.total_seconds))} · 串班错误 ${s.cross_class_errors} · 重复录入（课时 ${re.project_updates} / 名单 ${re.roster_entry_calls} / 课标 ${re.manual_curriculum}）</div>`,
    r.tasks.length
      ? `<table class="admin-table"><thead><tr><th>课时任务</th><th>类型</th><th>总耗时（等待）</th><th>版本 / 修改 / 换题</th><th>采用情况</th></tr></thead><tbody>`
        + r.tasks.map((t) => `<tr><td><b>${esc(t.title)}</b></td><td><span class="pill">${esc(TASK_KIND[t.kind] || t.kind)}</span></td>
          <td>${esc(secs(t.total_seconds))} <span class="muted">(${esc(secs(t.wait_seconds))})</span></td>
          <td>${t.versions} 版 / ${t.edits + t.overrides} 改 / ${t.regenerations} 换</td>
          <td>教案${t.plan_used ? '已用' : '未用'} · 题 ${t.questions_used}/${t.questions_total}</td></tr>`).join('')
        + `</tbody></table>`
      : '<div class="empty">这门课程还没有任务记录。</div>',
  ].join('');
}

function setAdminTab(name) {
  S.adminTab = name;
  $$('#admin-tabs button').forEach((b) => {
    const on = b.dataset.adminTab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  $$('.admin-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.adminPane !== name));
}

async function renderAdminUsers() {
  const box = $('#admin-users');
  const createCard = $('#au-create')?.closest('.card');
  if (createCard) createCard.classList.toggle('hidden', !!S.host);
  try {
    const users = await api('GET', '/api/users');
    if (!users.length) {
      box.innerHTML = `<div class="empty">${S.host ? '账号由主站统一管理，暂无已同步的账号。' : '当前没有账号（本地免登录模式，可在上方新建账号，启用 EDU_AUTH=1 后生效）。'}</div>`;
      return;
    }
    box.innerHTML = (S.host ? '<p class="muted" style="margin:0 0 8px">账号与启停状态由主站统一管理，这里仅展示已同步到工作台的账号。</p>' : '')
      + `<table class="admin-table"><thead><tr><th>用户名</th><th>角色</th><th>状态</th><th>创建时间</th>${S.host ? '' : '<th>操作</th>'}</tr></thead><tbody>`
      + users.map((u) => {
        const isSelf = S.userId && u.id === S.userId;
        return `<tr><td><b>${esc(u.name)}</b>${isSelf ? ' <span class="pill info">当前登录</span>' : ''}</td>
          <td><span class="pill ${u.role === 'admin' ? 'warn' : ''}">${u.role === 'admin' ? '管理员' : '老师'}</span></td>
          <td><span class="pill ${u.disabled ? 'bad' : 'ok'}">${u.disabled ? '已停用' : '正常'}</span></td>
          <td class="muted">${esc(dayOf(u.created_at))}</td>
          ${S.host ? '' : `<td>${isSelf ? '<span class="muted">—</span>' : `<button class="small ${u.disabled ? 'secondary' : 'danger'}" data-user-toggle="${esc(u.id)}" data-disabled="${u.disabled ? '0' : '1'}">${u.disabled ? '重新启用' : '停用'}</button>`}</td>`}</tr>`;
      }).join('') + `</tbody></table>`;
  } catch (e) {
    box.innerHTML = `<div class="kv muted">无法加载账号列表：${esc(e.message)}</div>`;
  }
}

async function renderResearch() {
  const course = recordsCourse();
  $('#research-card').classList.toggle('hidden', !course);
  if (!course) return;
  const [sum, cases, consents] = await Promise.all([
    api('GET', `/api/research/summary?course_id=${encodeURIComponent(course)}`),
    api('GET', `/api/research/cases?course_id=${encodeURIComponent(course)}`),
    api('GET', `/api/courses/${course}/consents`),
  ]);
  const c = sum.counts || {};
  const label = { teacher_tasks: '老师任务', runs: '运行', model_calls: '模型调用', research_cases: '研究案例', reviewed_cases: '已审定案例', source_groups: '来源组', contributors: '贡献者' };
  $('#research-summary').innerHTML = Object.entries(label).filter(([k]) => k in c)
    .map(([k, l]) => `<span class="pill" title="${esc((sum.definitions || {})[k] || '')}">${l} ${c[k] == null ? '未统计' : c[k]}</span>`).join(' ');
  const stageName = { lesson_plan: '备课', questions: '出题', grading: '批改', analysis: '学情', review: '讲评', explanation: '讲解' };
  const stateName = { pending: '待审定', approved: '已通过', rejected: '未通过', disputed: '有分歧', changed: '内容有变化，需重审' };
  $('#research-cases').innerHTML = cases.length ? cases.map((x) => `<div class="task-row" data-case="${x.id}" data-case-version="${x.version}"><div class="task-main">${esc(stageName[x.stage] || x.stage)}
      <span class="pill">${esc(stateName[x.status] || x.status)}</span>${x.split ? ` <span class="pill">${x.split === 'test' ? '测试集' : '开发集'}</span>` : ''}
      <span class="muted">${x.artifact_ids.length} 个产物 · 来源组 ${esc(x.source_group.slice(-6))} · 审定 ${x.reviews.length} 次</span></div>
      <div class="row"><input class="cr-reviewer" ${S.userId ? 'disabled placeholder="当前登录用户"' : 'placeholder="审定人"'} style="width:7em"><input class="cr-standard" placeholder="审定标准">
      <button class="small secondary" data-case-verdict="approve">通过</button><button class="small link" data-case-verdict="reject">不通过</button></div></div>`).join('')
    : '<div class="kv muted">点“整理研究案例”按任务阶段生成；重试和内部调用不会增加案例。</div>';
  $('#consent-list').innerHTML = consents.map((x) => `<div class="kv">${esc(x.purposes.join('、'))} · 版本 ${esc(x.version)} · ${esc(x.granted_by)}
    ${x.revoked_at ? '<span class="pill">已撤回</span>' : `<button class="small link" data-consent-revoke="${x.id}">撤回</button>`}</div>`).join('') || '<div class="kv muted">还没有授权：训练数据导出不会包含本课程的内容。</div>';
}

async function showAdmin() {
  if (!S.isAdmin) return;
  S.view = 'admin';
  ['#home', '#workspace', '#welcome'].forEach((x) => $(x).classList.add('hidden'));
  $('#admin').classList.remove('hidden');
  setAdminTab(S.adminTab || 'accounts');
  const courses = await api('GET', '/api/courses').catch(() => []);
  const sel = $('#admin-course-select');
  sel.innerHTML = courses.length
    ? courses.map((c) => `<option value="${esc(c.id)}">${esc(courseLabel(c))}（${esc(c.subject_name)}）</option>`).join('')
    : '<option value="">暂无课程</option>';
  if (courses.length) {
    if (!courses.some((c) => c.id === S.course)) S.course = courses[0].id;
    sel.value = S.course;
  }
  const curTitle = courses.find((c) => c.id === S.course)?.title || '';
  $('#admin-course').textContent = curTitle ? `统计范围：${curTitle}` : '';
  $('#export-link').classList.toggle('hidden', !S.pid);
  if (S.pid) $('#export-link').href = `${BASE}/api/projects/${S.pid}/export`;
  $('#admin-export').innerHTML = S.pid
    ? '<div class="kv muted">点击右上角导出当前打开课时的完整 JSON（含全部版本与模型调用记录）。</div>'
    : '<div class="kv muted">在“我的教学”中打开任意一节课后，可在这里导出该课时的完整记录。</div>';
  await Promise.all([renderAdminUsers(), renderResearch(), renderTrial()]);
  const legacy = await api('GET', '/api/migration/preview').catch(() => ({ groups: [] }));
  const legacyTotal = legacy.groups.reduce((n, g) => n + g.projects.length, 0);
  $('#legacy-count').textContent = legacyTotal;
  $('#legacy-count').classList.toggle('hidden', !legacyTotal);
  if (legacyTotal) await renderLegacy();
  else $('#legacy-list').innerHTML = '<div class="empty">没有需要整理的旧项目。</div>';
  window.scrollTo({ top: 0 });
  syncRoute();
}

function showLogin() {
  S.view = 'login';
  document.body.dataset.view = 'login';
  ['#home', '#workspace', '#welcome', '#admin'].forEach((x) => $(x).classList.add('hidden'));
  $('#login').classList.remove('hidden');
}

function bindResultFirst() {
  document.addEventListener('keydown', (e) => {
    if (e.target.matches('tr.grading-row') && ['Enter', ' '].includes(e.key)) { e.preventDefault(); e.target.click(); }
  });
  document.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-setup-toggle]');
    if (t) { const tab = t.dataset.setupToggle; S.setupOpen[tab] = !S.setupOpen[tab]; await renderTab(); return; }
    const row = e.target.closest('tr.grading-row');
    if (row && !e.target.closest('a, button, input, select, textarea')) {
      const detail = $(`tr[data-detail="${row.dataset.expand}"]`);
      if (detail) {
        if (!detail.dataset.loaded) {
          const g = S.gradings[row.dataset.expand];
          try {
            const sub = S.submissions[g.content.submission_id] || await api('GET', `/api/artifacts/${g.content.submission_id}`);
            const qref = (g.refs || []).find((r) => r.role === 'question');
            const question = qref ? (await api('GET', `/api/artifacts/${qref.ref_id}`)).content : null;
            $('td', detail).innerHTML = queueItem({ ...g, question, answer: sub.content.text, photos: sub.content.photos || [] });
          } catch (error) { toast(error.message, true); return; }
          detail.dataset.loaded = '1';
        }
        detail.classList.toggle('hidden'); row.classList.toggle('open', !detail.classList.contains('hidden'));
        row.setAttribute('aria-expanded', String(!detail.classList.contains('hidden')));
      }
    }
  });
}

function bindAdmin() {
  $('#admin-btn').addEventListener('click', (e) => busy(e.target, '…', showAdmin));
  $('#admin-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('[data-admin-tab]');
    if (b) setAdminTab(b.dataset.adminTab);
  });
  $('#admin-course-select').addEventListener('change', async (e) => {
    S.course = e.target.value || null;
    if (S.course) store.set('edu.course', S.course);
    const label = e.target.selectedOptions[0]?.textContent || '';
    $('#admin-course').textContent = label ? `统计范围：${label}` : '';
    await Promise.all([renderResearch(), renderTrial()]);
  });
  $('#au-refresh').addEventListener('click', (e) => busy(e.target, '…', renderAdminUsers));
  $('#au-create').addEventListener('click', (e) => busy(e.target, '创建中…', async () => {
    const name = $('#au-name').value.trim();
    if (!name) throw new Error('请先填写用户名');
    const r = await api('POST', '/api/users', { name, role: $('#au-role').value });
    $('#au-name').value = '';
    const box = $('#au-token-box');
    box.classList.remove('hidden');
    box.innerHTML = `<div class="kv"><b>${esc(r.name)}</b>（${r.role === 'admin' ? '管理员' : '老师'}）已创建！访问码<b>只显示这一次</b>，请复制后发给本人：</div>
      <div class="row"><input readonly value="${esc(r.token)}" aria-label="一次性访问码"><button type="button" class="small secondary" data-copy-token>复制访问码</button></div>`;
    toast(`已创建账号：${r.name}`);
    await renderAdminUsers();
  }));
  $('#au-token-box').addEventListener('click', (e) => {
    if (!e.target.closest('[data-copy-token]')) return;
    const inp = $('input', $('#au-token-box'));
    inp.select();
    if (navigator.clipboard) navigator.clipboard.writeText(inp.value).then(() => toast('已复制访问码')).catch(() => toast('请复制已选中的访问码'));
    else toast('请复制已选中的访问码');
  });
  $('#admin-users').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-user-toggle]');
    if (!btn) return;
    const disabled = btn.dataset.disabled === '1';
    busy(btn, '…', async () => {
      await api('PATCH', `/api/users/${btn.dataset.userToggle}`, { disabled });
      toast(disabled ? '账号已停用' : '账号已重新启用');
      await renderAdminUsers();
    });
  });
}

function bindLogin() {
  $('#login-go').addEventListener('click', (e) => busy(e.target, '登录中…', async () => {
    await api('POST', '/api/login', { token: $('#login-token').value.trim() });
    window.location.reload();
  }));
  $('#logout-btn').addEventListener('click', async () => { await api('POST', '/api/logout'); window.location.reload(); });
}

function downloadJson(data, name) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function bindExtras() {
  $('#material-prefs-save').addEventListener('click', (e) => busy(e.target, '保存中…', async () => {
    const rows = [...document.querySelectorAll('#materials [data-mat]')];
    await api('PUT', `/api/projects/${S.pid}/material-prefs`, {
      exclude: rows.filter((r) => !$('.mat-use', r).checked).map((r) => r.dataset.mat),
      focus: Object.fromEntries(rows.map((r) => [r.dataset.mat, $('.mat-focus', r).value.trim()]).filter(([, v]) => v)),
    });
    S.matDraft = null;
    toast('材料选择已保存，之后的生成按这里的选择'); await refresh();
  }));
  $('#plan-ai-look').addEventListener('click', (e) => busy(e.target, 'AI 正在看…', async () => {
    renderPlanNotes(await api('POST', `/api/artifacts/${S.planId}/plan-review`));
  }));
  $('#plan-ai-notes').addEventListener('click', (e) => {
    const b = e.target.closest('[data-use-note]');
    if (b) useNote(S.planNotes[Number(b.dataset.useNote)]);
  });
  $('#revise-go').addEventListener('click', (e) => busy(e.target, '修改中…', async () => {
    const plans = await api('GET', `/api/projects/${S.pid}/lesson-plans`);
    const r = await api('POST', `/api/artifacts/${plans[0].id}/revise`, { target: $('#revise-target').value, instruction: $('#revise-instruction').value });
    $('#revise-instruction').value = '';
    showNote(r.context_note); toast(`只改了：${r.changed.join('、')}；存为新草稿，确认后生效`); await refresh();
  }));
  $('#cases-build').addEventListener('click', (e) => busy(e.target, '整理中…', async () => {
    const r = await api('POST', `/api/research/cases/build?course_id=${encodeURIComponent(recordsCourse())}`);
    toast(`新增 ${r.created} 个研究案例`); await renderResearch();
  }));
  $('#trial-refresh').addEventListener('click', (e) => busy(e.target, '…', renderTrial));
  $('#dataset-export').addEventListener('click', (e) => busy(e.target, '导出中…', async () => {
    const data = await api('POST', `/api/datasets/export?course_id=${encodeURIComponent(recordsCourse())}`);
    downloadJson(data, `${data.manifest.version}.json`);
    const ex = Object.entries(data.manifest.excluded).map(([k, n]) => `${k} ${n}`).join('，');
    toast(`导出 ${data.records.length} 条；排除：${ex || '无'}`);
  }));
  $('#consent-grant').addEventListener('click', (e) => busy(e.target, '记录中…', async () => {
    await api('POST', `/api/courses/${recordsCourse()}/consents`, { purposes: ['training'], version: $('#consent-version').value.trim(), granted_by: $('#consent-by').value.trim() });
    toast('已记录授权'); await renderResearch();
  }));
  $('#admin').addEventListener('click', async (e) => {
    const cv = e.target.closest('[data-case-verdict]');
    if (cv) {
      const row = cv.closest('[data-case]');
      await busy(cv, '…', async () => {
        const r = await api('POST', `/api/research/cases/${row.dataset.case}/review?course_id=${encodeURIComponent(recordsCourse())}`, { case_version: Number(row.dataset.caseVersion), reviewer: $('.cr-reviewer', row).value.trim(), standard: $('.cr-standard', row).value.trim(), verdict: cv.dataset.caseVerdict });
        toast(`已记录审定：${r.status}`); await renderResearch();
      });
      return;
    }
    const rv = e.target.closest('[data-consent-revoke]');
    if (rv) { await busy(rv, '…', async () => { const r = await api('POST', `/api/consents/${rv.dataset.consentRevoke}/revoke`); toast(`已撤回；标记了 ${r.datasets_marked.length} 个已导出的数据集`); await renderResearch(); }); }
  });
}

async function renderLegacy() {
  const prev = await api('GET', '/api/migration/preview');
  $('#legacy-count').textContent = prev.groups.reduce((n, g) => n + g.projects.length, 0);
  S.legacy = prev.groups;
  $('#legacy-list').innerHTML = prev.groups.map((g, i) => `<div class="legacy-group" data-legacy="${i}">
    <div class="muted">${esc(g.basis)}</div>
    ${g.projects.map((p) => `<div class="kv"><b>${esc(p.title)}</b> · ${p.artifacts} 个产物 · 名单 ${p.learners.length} 人${p.rounds_with_student_work.length ? ` · 有作答的轮次：${p.rounds_with_student_work.join('、')}` : ''}</div>`).join('')}
    <div class="grid-form">
      <label>放进课程<select class="lg-course">${g.existing_courses.map((c) => `<option value="${c.id}">${esc(c.title)}</option>`).join('')}<option value="">新建课程…</option></select></label>
      <label>新课程名称<input class="lg-title" value="${esc(g.suggested_course.title)}"></label>
      <label class="wide">这些学生代号属于哪个班（不填则只放进课程，作答仍留在项目里）<input class="lg-class" placeholder="例如：高一（3）班"></label>
      <div class="wide"><button class="small" data-map="${i}">确认整理</button></div>
    </div></div>`).join('');
}

function bindHomeEvents() {
  $('#home-new-lesson').addEventListener('click', async () => {
    if (S.view !== 'home') await showHome();
    $('#new-lesson-panel').scrollIntoView({ behavior: 'smooth', block: 'center' });
    $('#nl-topic').focus({ preventScroll: true });
  });
  $('#lesson-list').addEventListener('click', async (e) => {
    const toggle = e.target.closest('[data-lesson-toggle]');
    if (toggle) {
      e.preventDefault();
      const box = toggle.closest('details');
      if (box) box.open = !box.open;
      return;
    }
    const button = e.target.closest('[data-open-lesson]');
    if (button) {
      e.preventDefault();  // 点课时标题直接进入待办环节；展开/收起只由右侧箭头负责
      const pid = button.dataset.openLesson;
      const tab = button.dataset.tab || 'prep';
      if (S.view === 'project' && pid === S.pid) {
        S.tab = tab;
        syncRoute();
        await renderTab();
        return;
      }
      await openLesson(pid, tab);
    }
  });
  $('#lesson-list').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-lesson-toggle]')) {
      e.preventDefault();
      e.target.closest('[data-lesson-toggle]').click();
    }
  });
  $('#home-course').addEventListener('change', async (e) => {
    S.course = e.target.value || null;
    if (S.view !== 'home') await showHome();
    else await renderHome();
  });
  $('#settings-btn').addEventListener('click', () => $('#settings-card').classList.toggle('hidden'));
  $('#settings-close').addEventListener('click', () => $('#settings-card').classList.add('hidden'));
  $('#new-course-btn').addEventListener('click', async () => {
    S.newCourse = true;
    if (S.view !== 'home') await showHome();
    else await renderHome();
  });
  $('#nc-cancel').addEventListener('click', async () => { S.newCourse = false; await renderHome(); });
  $('#nc-subject').addEventListener('change', (e) => $('#nc-custom-wrap').classList.toggle('hidden', e.target.value !== '__custom'));
  $('#nc-create').addEventListener('click', (e) => busy(e.target, '创建中…', async () => {
    const subject = $('#nc-subject').value === '__custom' ? $('#nc-custom').value.trim() : $('#nc-subject').value;
    // 提交前先查必填项，缺哪项就说哪项并把光标放过去，不让后端的英文校验信息弹给老师。
    const missing = (sel, msg) => { $(sel).focus(); throw new Error(msg); };
    if (!$('#nc-title').value.trim()) missing('#nc-title', '请填写课程名称，例如：高一数学');
    if (!$('#nc-subject').value) missing('#nc-subject', '请选择学科');
    if (!subject) missing('#nc-custom', '请填写学科名称，例如：信息技术');
    const roster = $('#nc-roster').value.split(/[\n,，]/).map((x) => x.trim()).filter(Boolean);
    const c = await api('POST', '/api/course-setup', {
      title: $('#nc-title').value.trim(), subject, grade: $('#nc-grade').value.trim(), class_name: $('#nc-class').value.trim(), roster,
    });
    ['#nc-title', '#nc-grade', '#nc-class', '#nc-roster', '#nc-custom'].forEach((x) => { $(x).value = ''; });
    S.course = c.id; S.newCourse = false;
    toast('任教课程已保存：写下第一节课的主题就可以开始'); await renderHome();
    $('#nl-topic').focus();
  }));
  $('#cs-save').addEventListener('click', (e) => busy(e.target, '保存中…', async () => {
    await api('PATCH', `/api/courses/${S.course}`, {
      title: $('#cs-title').value.trim(),
      grade: $('#cs-grade').value.trim(),
      class_name: $('#cs-class').value.trim(),
    });
    toast('已保存'); await renderHome();
  }));
  $('#cs-add').addEventListener('click', (e) => busy(e.target, '添加中…', async () => {
    const aliases = $('#cs-roster').value.split(/[\n,，]/).map((x) => x.trim()).filter(Boolean);
    if (!aliases.length) throw new Error('先写下学生代号，每行一个');
    const crs = S.home.course;
    const r = await api('POST', `/api/classes/${crs.class.class_id}/members`, { aliases });
    $('#cs-roster').value = '';
    toast(r.added.length ? `已加入 ${r.added.length} 人；之后新建的课自动带上` : '这些代号已经在名单里'); await renderHome();
  }));
  $('#cm-add').addEventListener('click', (e) => busy(e.target, '添加中…', async () => {
    await api('POST', `/api/courses/${S.course}/materials`, { text: $('#cm-text').value, filename: $('#cm-name').value || '课程资料' });
    $('#cm-text').value = ''; $('#cm-name').value = ''; toast('课程资料已添加'); await renderHome();
  }));
  $('#home').addEventListener('click', async (e) => {
    const start = e.target.closest('[data-start]');
    if (start) {
      const topic = $('#nl-topic').value.trim();
      if (!topic) { toast('先写下这节课的主题，例如：对数函数', true); $('#nl-topic').focus(); return; }
      const how = start.dataset.start;
      await busy(start, '准备中…', async () => {
        const carry = $('#nl-carry').checked && !$('#nl-carry-wrap').classList.contains('hidden') ? $('#nl-carry-wrap').dataset.from : '';
        const r = await api('POST', `/api/courses/${S.course}/lessons`, { knowledge_module: topic, lesson: $('#nl-no').value.trim(), start: how, carry_from: carry });
        $('#nl-topic').value = ''; $('#nl-no').value = ''; $('#nl-carry').checked = false;
        await openLesson(r.project.id, START_TAB[how], START_FOCUS[how]);
        toast(`已开始：${r.project.title}`);
      });
      return;
    }
    const open = e.target.closest('[data-open-lesson]');
    if (open) { await openLesson(open.dataset.openLesson, open.dataset.tab, open.dataset.target || ''); return; }
    const off = e.target.closest('[data-member-off]');
    if (off) {
      const alias = off.closest('.member').firstChild.textContent;
      if (!window.confirm(`把 ${alias} 移出名单？已有的作答和批改保留。`)) return;
      await busy(off, '…', async () => { await api('DELETE', `/api/classes/${S.home.course.class.class_id}/members/${off.dataset.memberOff}`); await renderHome(); });
    }
  });
  $('#admin').addEventListener('click', async (e) => {
    const map = e.target.closest('[data-map]');
    if (!map) return;
    const box = map.closest('[data-legacy]');
    const g = S.legacy[Number(map.dataset.map)];
    const courseId = $('.lg-course', box).value;
    const className = $('.lg-class', box).value.trim();
    const body = { project_ids: g.projects.map((p) => p.id), course_id: courseId || null, course: courseId ? null : { title: $('.lg-title', box).value.trim(), subject: g.subject } };
    if (className) body.class_name = className;
    if (!window.confirm(`把 ${g.projects.length} 个项目整理进课程${className ? `，学生代号归入“${className}”` : ''}？整理前会自动备份数据库。`)) return;
    await busy(map, '整理中…', async () => {
      const r = await api('POST', '/api/migration/map', body);
      S.course = r.course_id;
      toast(`已整理：产物 ${r.checked.artifacts} 个、引用 ${r.checked.refs} 条，前后一致${r.assignments.length ? `；生成 ${r.assignments.length} 条布置记录` : ''}`);
      await renderLegacy();
    });
  });
}

init().catch((e) => toast(e.message, true));

function renderSubmissions(submissions) {
  $('#submission-count').textContent = `${new Set(submissions.map((a) => a.content.learner_alias)).size} 人 · ${submissions.length} 道作答`;
  $('#submission-list').innerHTML = submissions.map((a) => `<details class="item" data-id="${esc(a.id)}"><summary>${esc(a.content.learner_alias)} · 第 ${a.content.question_no} 题</summary>
    ${a.content.needs_transcription ? '<p class="banner warn">学生已提交照片，请先识别或填写核对后的文字，再批改。</p><button class="secondary" data-act="recognize-submission">识别这份照片作答</button>' : ''}
    ${(a.content.photos || []).length ? photoThumbs(a.content.photos) : ''}
    <label>核对后的作答<textarea class="submission-text" rows="4">${esc(a.content.text)}</textarea></label>
    <div class="item-actions"><button data-act="save-submission">保存更正并更新批改依据</button></div></details>`).join('') || '<p class="empty-inline">尚未导入作答。</p>';
}
for (const pane of $$('.tab')) {
  const next = $('.continue', pane);
  if (next) { next.classList.add('stage-footer'); pane.append(next); }
}
$('#type-boxes').addEventListener('change', (e) => {
  if (e.target.type === 'checkbox') {
    if (S.typeState) S.typeState.customMatrix = false;
    if (S.coverage) renderBlueprint(S.coverage);
  }
});
$('#type-boxes').addEventListener('input', (e) => {
  if (!e.target.matches('input[data-type-count]')) return;
  if (S.typeState) {
    S.typeState.values['type:' + e.target.dataset.typeCount] = e.target.value;
    S.typeState.customMatrix = false;
  }
  if (S.coverage) syncBlueprintSummaryAndMatrix(S.coverage);
});
$('#question-blueprint').addEventListener('input', (e) => {
  if (!e.target.matches('input[data-goal]')) return;
  if (S.typeState) {
    S.typeState.values[e.target.dataset.goal + ':' + e.target.dataset.type] = e.target.value;
    S.typeState.customMatrix = true;
  }
  if (S.coverage) updateTypeBoxesNote(S.coverage);
});
$('#blueprint-reset').addEventListener('click', () => {
  if (S.typeState) S.typeState.customMatrix = false;
  if (S.coverage) renderBlueprint(S.coverage);
});

// 拍照导入：手机用系统相机（capture）；桌面浏览器没有拍照入口，改用 getUserMedia 打开摄像头，失败再退回文件选择。
async function takePhoto(addFiles) {
  const input = $('#ph-camera-input');
  const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  if (mobile || !navigator.mediaDevices?.getUserMedia) { input.click(); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false,
    });
  } catch (error) {
    toast('没有拿到相机权限，已改为选择照片', true);
    input.click();
    return;
  }
  const dialog = document.createElement('dialog');
  dialog.className = 'camera-dialog';
  dialog.innerHTML = `<div class="camera-head"><h3>拍照导入作答</h3><button type="button" class="link" data-camera-close>关闭</button></div>
    <video playsinline autoplay muted></video>
    <p class="camera-hint muted">把试卷放平、光线充足；先拍整页，再补拍看不清的局部。</p>
    <div class="camera-actions"><button type="button" class="secondary" data-camera-file>改用文件选择</button><button type="button" data-camera-shot>拍下这一张</button></div>`;
  document.body.append(dialog);
  const video = dialog.querySelector('video');
  video.srcObject = stream;
  video.play().catch(() => {});
  const finish = () => { stream.getTracks().forEach((track) => track.stop()); dialog.remove(); };
  dialog.addEventListener('close', finish);
  dialog.querySelector('[data-camera-close]').addEventListener('click', () => dialog.close());
  dialog.querySelector('[data-camera-file]').addEventListener('click', () => { dialog.close(); input.click(); });
  dialog.querySelector('[data-camera-shot]').addEventListener('click', () => {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth || 1280;
    canvas.height = video.videoHeight || 960;
    try {
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    } catch (error) {
      toast('相机还没准备好，请稍等一秒再拍', true);
      return;
    }
    canvas.toBlob((blob) => {
      if (!blob) { toast('拍照失败，请重试', true); return; }
      addFiles([new File([blob], `camera-${Date.now()}.jpg`, { type: 'image/jpeg' })]);
      dialog.close();
      toast('照片已加入，核对顺序后点“识别”');
    }, 'image/jpeg', 0.92);
  });
  try { dialog.showModal(); } catch (error) { finish(); input.click(); }
}

const TYPE_DEFAULT_COUNT = { writing: 1, material_analysis: 1, experiment: 1 };
const TYPE_PRIORITY = ['writing', 'material_analysis', 'experiment', 'calculation', 'short_answer', 'language', 'fill_blank', 'multi_choice', 'single_choice', 'true_false'];
const TYPE_KEYWORDS = {
  writing: ['写作', '作文', '撰写', '改写', '续写', '片段写作', '书信', '演讲稿', '短文'],
  material_analysis: ['材料', '史料', '语段', '选段', '结合原文', '文本', '案例', '分点', '书面分析', '探究', '评析'],
  experiment: ['实验', '探究', '读图', '图表', '装置', '操作', '控制变量', '观测', '测量'],
  calculation: ['计算', '求解', '推导', '证明', '化简', '解不等式', '解方程', '配平', '数值', '公式'],
  short_answer: ['分析', '说明', '解释', '论述', '评价', '修改', '比较', '归纳', '概括', '理由', '作用', '影响'],
  language: ['语法', '改错', '翻译', '时态', '语态', '句式', '词汇', '完形'],
  fill_blank: ['填空', '填写', '默写', '写出', '补全', '列举', '术语', '名称'],
  single_choice: ['识别', '指出', '辨别', '区分', '判断', '选出', '了解', '知道', '说出', '概念', '类型'],
  multi_choice: ['识别', '指出', '辨别', '区分', '判断', '综合', '多角度', '性质', '特征'],
  true_false: ['判断', '辨别', '区分', '正误', '正确', '概念'],
};

function defaultTypeCount(t) { return String(TYPE_DEFAULT_COUNT[t] ?? 2); }

function allocateBlueprint(objectives, counts) {
  const n = objectives.length;
  const map = {};
  if (!n) return map;
  const texts = objectives.map((o) => `${o.text || ''} ${o.success_criterion || ''}`);
  const load = Array(n).fill(0);
  const perType = Array.from({ length: n }, () => ({}));
  const ordered = [...counts].sort((a, b) => {
    const ia = TYPE_PRIORITY.indexOf(a.type), ib = TYPE_PRIORITY.indexOf(b.type);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
  });
  for (const { type, count } of ordered) {
    const words = TYPE_KEYWORDS[type] || [];
    const scores = texts.map((txt) => words.reduce((s, w) => s + (txt.includes(w) ? 1 : 0), 0));
    if (type === 'writing' && Math.max(...scores) === 0) scores[n - 1] = 0.5;
    for (let k = 0; k < count; k++) {
      let best = 0;
      for (let i = 1; i < n; i++) {
        const cmp = (load[i] - load[best])
          || ((perType[i][type] || 0) - (perType[best][type] || 0))
          || (scores[best] - scores[i])
          || (i - best);
        if (cmp < 0) best = i;
      }
      load[best] += 1;
      perType[best][type] = (perType[best][type] || 0) + 1;
    }
  }
  objectives.forEach((o, i) => {
    counts.forEach(({ type }) => { map[`${o.id}:${type}`] = String(perType[i][type] || 0); });
  });
  return map;
}

function updateTypeBoxesNote(cov) {
  const on = S.typeState ? S.typeState.on : new Set();
  const perObjective = cov.objectives.length > 0;
  const custom = !!(perObjective && S.typeState?.customMatrix);
  $('#blueprint-reset').classList.toggle('hidden', !custom);
  if (!on.size) {
    $('#type-boxes-note').textContent = '请先勾选至少一种题型';
    return;
  }
  const total = custom
    ? $$('#question-blueprint input[data-goal]').reduce((n, i) => n + Math.max(0, Number(i.value) || 0), 0)
    : $$('#type-boxes input[data-type-count]').reduce((n, i) => n + Math.max(0, Number(i.value) || 0), 0);
  if (perObjective) {
    $('#type-boxes-note').textContent = custom
      ? `共 ${total} 道题（已按下方目标表格自定义）`
      : `共 ${total} 道题，将按目标要求自动分配覆盖 ${cov.objectives.length} 条教学目标`;
  } else {
    $('#type-boxes-note').textContent = `共 ${total} 道题；尚未确认备课目标，将先自动提炼目标再分配`;
  }
}

function syncBlueprintSummaryAndMatrix(cov) {
  const perObjective = cov.objectives.length > 0;
  if (perObjective && !S.typeState?.customMatrix) {
    const counts = $$('#type-boxes input[data-type-count]')
      .map((i) => ({ type: i.dataset.typeCount, count: Math.max(0, Math.min(60, Math.floor(Number(i.value) || 0))) }));
    const alloc = allocateBlueprint(cov.objectives, counts);
    $$('#question-blueprint input[data-goal]').forEach((i) => {
      const k = `${i.dataset.goal}:${i.dataset.type}`;
      if (k in alloc) i.value = alloc[k];
    });
  }
  updateTypeBoxesNote(cov);
}

function renderBlueprint(cov) {
  const typeBox = $('#type-boxes');
  const box = $('#question-blueprint');
  const types = S.overview.project.question_types;
  const perObjective = cov.objectives.length > 0;
  if (!S.typeState || S.typeState.pid !== S.pid) {
    // Only 单选题 is ticked by default; a subject without 单选题 starts from its first.
    const preset = types.includes('single_choice') ? 'single_choice' : types[0];
    S.typeState = { pid: S.pid, on: new Set(preset ? [preset] : []), values: {}, customMatrix: false };
  } else {
    const prevOn = S.typeState.on;
    $$('input[data-type-count]', typeBox).forEach((i) => { S.typeState.values['type:' + i.dataset.typeCount] = i.value; });
    if (S.typeState.customMatrix) {
      $$('input[data-goal]', box).forEach((i) => { S.typeState.values[i.dataset.goal + ':' + i.dataset.type] = i.value; });
    }
    const checks = $$('input[type=checkbox]', typeBox);
    if (checks.length) {
      const nextOn = new Set(checks.filter((i) => i.checked).map((i) => i.value));
      nextOn.forEach((t) => {
        if (!prevOn.has(t) && (!S.typeState.values['type:' + t] || S.typeState.values['type:' + t] === '0')) {
          S.typeState.values['type:' + t] = defaultTypeCount(t);
        }
      });
      S.typeState.on = nextOn;
    }
  }
  const { on, values, customMatrix } = S.typeState;
  typeBox.dataset.pid = S.pid;
  box.dataset.pid = S.pid;
  $('#type-boxes-label').textContent = '题型与题量';
  typeBox.innerHTML = types.map((t) => {
    const checked = on.has(t);
    const label = S.meta.question_types[t] || t;
    const count = values['type:' + t] ?? defaultTypeCount(t);
    return `<div class="type-chip${checked ? ' on' : ''}">
      <label class="type-chip-label"><input type="checkbox" value="${esc(t)}" ${checked ? 'checked' : ''}><span>${esc(label)}</span></label>
      ${checked ? `<span class="type-chip-count"><input aria-label="${esc(label)} 数量" type="number" min="0" max="60" data-type-count="${esc(t)}" value="${esc(count)}"><span>道</span></span>` : ''}
    </div>`;
  }).join('');
  $('#blueprint-wrap').classList.toggle('hidden', !perObjective);
  if (!perObjective) {
    box.innerHTML = '';
    updateTypeBoxesNote(cov);
    return;
  }
  const activeTypes = types.filter((t) => on.has(t));
  if (!activeTypes.length) {
    box.innerHTML = '<p class="empty-inline">先在上方勾选至少一种题型。</p>';
    updateTypeBoxesNote(cov);
    return;
  }
  const counts = activeTypes.map((t) => ({ type: t, count: Math.max(0, Math.min(60, Math.floor(Number(values['type:' + t] ?? defaultTypeCount(t)) || 0))) }));
  const autoMap = allocateBlueprint(cov.objectives, counts);
  box.innerHTML = `<table><thead><tr><th>教学目标</th>${activeTypes.map((t) => `<th>${esc(S.meta.question_types[t])}</th>`).join('')}</tr></thead><tbody>${cov.objectives.map((o, i) => `<tr><td>${i + 1}. ${esc(o.text)}</td>${activeTypes.map((t) => {
    const k = `${o.id}:${t}`;
    const v = customMatrix && k in values ? values[k] : (autoMap[k] ?? '0');
    return `<td><input aria-label="目标 ${i + 1} ${esc(S.meta.question_types[t])} 数量" type="number" min="0" max="20" data-goal="${esc(o.id)}" data-type="${esc(t)}" value="${esc(v)}"></td>`;
  }).join('')}</tr>`).join('')}</tbody></table>`;
  updateTypeBoxesNote(cov);
}
function readBlueprint() {
  const on = new Set($$('#type-boxes input[type=checkbox]:checked').map((i) => i.value));
  if (!on.size) throw new Error('请先在上方勾选至少一种题型');
  const box = $('#question-blueprint');
  const useCustom = !!(S.coverage?.objectives?.length && S.typeState?.customMatrix);
  if (!useCustom) {
    const rows = $$('#type-boxes input[data-type-count]').filter((i) => on.has(i.dataset.typeCount)).map((i) => ({ type: i.dataset.typeCount, count: Number(i.value) }));
    if (rows.some((r) => !Number.isInteger(r.count) || r.count < 0 || r.count > 60)) throw new Error('每种题型请填写 0 到 60 的整数');
    const chosen = rows.filter((r) => r.count > 0);
    if (!chosen.length || chosen.reduce((n, r) => n + r.count, 0) > 60) throw new Error('请配置至少一道题，单次最多 60 道');
    return { type_counts: chosen };
  }
  const rows = $$('input[data-goal]', box).filter((i) => on.has(i.dataset.type)).map((i) => ({ objective_id: i.dataset.goal, type: i.dataset.type, count: Number(i.value) }));
  if (rows.some((r) => !Number.isInteger(r.count) || r.count < 0 || r.count > 20)) throw new Error('每种题型请填写 0 到 20 的整数');
  const chosen = rows.filter((r) => r.count > 0);
  if (!chosen.length || chosen.reduce((n, r) => n + r.count, 0) > 60) throw new Error('请配置至少一道题，单次最多 60 道');
  return { blueprint: chosen };
}
async function transcribeMaterial() {
  const btn = $('[data-act="material-ocr-retry"]');
  await busy(btn, '识别中…', async () => {
    const fd = new FormData(); fd.append('file', S.materialImage);
    try {
      const result = await api('POST', `/api/projects/${S.pid}/materials/transcribe`, fd);
      $('.material-ocr-result').innerHTML = `<p class="muted">${esc(result.note || '请对照图片核对文字，识别结果尚未加入材料。')}</p><textarea id="material-ocr-text" rows="8">${esc(result.text)}</textarea><div class="item-actions"><button data-act="material-ocr-save">已核对，加入参考材料</button></div>`;
    } catch (error) {
      $('.material-ocr-result').textContent = '本次识别未完成，图片仍已保留。可以重新识别，或在上方粘贴材料文字。';
      throw error;
    }
  });
}

function renderReceivedPapers(papers, confirmedQs) {
  const box = $('#received-papers-box');
  box.classList.toggle('hidden', !papers.length);
  if (!papers.length) return;
  const pending = papers.filter((p) => p.status === 'received');
  $('#received-papers-count').textContent = `${papers.length} 份（${pending.length} 份待识别）`;
  const btn = $('#transcribe-received-papers');
  btn.disabled = !pending.length || !confirmedQs;
  btn.title = !pending.length ? '所有已收整卷均已转入作答' : (!confirmedQs ? '请先在 02 确认本轮题目，再识别整卷' : '');
  $('#received-papers-hint').textContent = !confirmedQs
    ? '已收到学生上传的整份试卷，请先在 02 确认题目与评分标准，再点击右侧按钮一键按题识别。'
    : pending.length
      ? '点击右上角按钮可并行识别全部待处理整卷，识别后优先展开“[看不清]”供你核对。'
      : '全部已收整卷均已核对并转入作答。';
  $('#received-papers-list').innerHTML = papers.map((p) => `<details class="item">
    <summary><b>${esc(p.learner_alias)}</b> · ${p.photos.length} 张照片 · <span class="pill ${p.status === 'imported' ? 'ok' : 'warn'}">${p.status === 'imported' ? '已转入作答' : '待识别'}</span>${p.note ? ` · <span class="muted">${esc(p.note)}</span>` : ''}</summary>
    ${photoThumbs(p.photos)}</details>`).join('');
}

$('#refresh-imports').addEventListener('click', (e) => busy(e.target, '刷新中…', async () => {
  await renderGrading();
  toast('已刷新收卷与作答列表');
}));

$('#transcribe-received-papers').addEventListener('click', (e) => busy(e.target, '识别中…', async () => {
  const origin = { pid: S.pid, aid: S.aid || '', round: Number($('#g-round').value || 1) };
  const res = await api('POST', `/api/projects/${origin.pid}/student-papers/transcribe`, origin.aid ? { round: origin.round, assignment_id: origin.aid } : { round: origin.round });
  if (storeTranscribedDraft(origin, 'batch', res)) {
    $('#ph-draft').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}));

$('#student-class-open').addEventListener('change', () => {
  if (S.overview) renderGrading();
});
// 学生用手机打开链接：本机地址或未开放远程访问时，链接在学生那里打不开，要在生成时说清楚。
function studentLinkWarning(url) {
  const access = S.meta?.student_access || {};
  const loopback = ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  const msgs = [];
  if (loopback) msgs.push(`链接地址是 ${esc(url.host)}（本机地址），学生的手机打不开。请用学生能访问的地址打开工作台后重新生成，或启动时设置 EDU_PUBLIC_URL（如 http://192.168.1.20:7870）`);
  if (!access.allow_remote) msgs.push('服务目前只允许本机访问：学生要提交，启动时需设置 EDU_ALLOW_REMOTE=1');
  return msgs.length ? `<div class="banner warn" style="margin-bottom:10px">${msgs.join('；')}。</div>` : '';
}
$('#student-class-link-create').addEventListener('click', (e) => busy(e.target, '生成中…', async () => {
  const r = await api('POST', `/api/projects/${S.pid}/student-class-link`, scoped({
    round: Number($('#g-round').value || 1), allow_unlisted: $('#student-class-open').checked,
  }));
  const url = new URL(r.url || 'student/', window.location.href);
  url.hash = r.token;
  $('#student-class-link').innerHTML = studentLinkWarning(url) + `<div class="class-link-card">
    <div class="class-link-qr">${r.qr_svg}</div>
    <div class="class-link-info">
      <div class="label">全班统一作答链接（7 天有效）</div>
      <div class="row"><input readonly aria-label="全班统一作答链接" value="${esc(url.href)}"><button class="secondary" data-copy-link>复制链接</button></div>
      <p class="muted" style="margin:6px 0 0">把链接或左侧二维码发到班级群即可；学生填自己的代号提交，看不到他人作答。</p>
    </div>
  </div>`;
}));
$('#student-class-link').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy-link]');
  if (!btn) return;
  const input = $('input', btn.closest('.row')); input.select();
  if (navigator.clipboard) navigator.clipboard.writeText(input.value).then(() => toast('已复制全班作答链接')).catch(() => toast('请复制已选中的链接'));
  else toast('请复制已选中的链接');
});
$('#student-links-create').addEventListener('click', (e) => busy(e.target, '生成中…', async () => {
  const links = await api('POST', `/api/projects/${S.pid}/student-links`, scoped({ round: Number($('#g-round').value || 1) }));
  const base = new URL('student/', window.location.href);
  $('#student-links').innerHTML = (links.length ? studentLinkWarning(new URL(links[0].url || base, window.location.href)) : '') + links.map((l) => {
    const url = new URL(l.url || base, window.location.href); url.hash = l.token;
    return `<div class="row"><b>${esc(l.learner)}</b><input readonly aria-label="${esc(l.learner)} 的个人作答链接" value="${esc(url.href)}"><button class="secondary" data-copy-link>复制链接</button></div>`;
  }).join('');
}));
$('#student-links-revoke').addEventListener('click', (e) => busy(e.target, '停用中…', async () => {
  await api('DELETE', `/api/projects/${S.pid}/student-links?round=${Number($('#g-round').value || 1)}${scopeQS()}`);
  $('#student-links').innerHTML = ''; $('#student-class-link').innerHTML = ''; toast('本轮所有学生作答链接已停用');
}));
$('#student-links').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-copy-link]');
  if (!btn) return;
  const input = $('input', btn.closest('.row')); input.select();
  if (navigator.clipboard) navigator.clipboard.writeText(input.value).then(() => toast('已复制个人链接')).catch(() => toast('请复制已选中的链接'));
  else toast('请复制已选中的链接');
});

function syncActiveRailLesson() {
  const isProj = S.view === 'project';
  const o = isProj ? S.overview : null;
  const cur = o ? currentStage() : null;
  const perTab = {};
  if (o) o.stale.forEach((m) => { const t = STALE_TAB[m.type]; if (t) perTab[t] = (perTab[t] || 0) + 1; });
  $$('#lesson-list .rail-lesson').forEach((el) => {
    const match = isProj && el.dataset.lessonId === S.pid;
    el.classList.toggle('active-lesson', match);
    if (match) el.open = true;
    $$('.rail-stages button[data-tab]', el).forEach((b) => {
      const tab = b.dataset.tab;
      b.classList.toggle('active', match && tab === S.tab);
      if (match && o && STAGES.includes(tab)) {
        b.classList.toggle('done', !!o.stages[tab]);
        b.classList.toggle('current', tab === cur);
        const mark = $('.rail-step-mark', b);
        if (mark) mark.textContent = o.stages[tab] ? '✓' : String(STAGES.indexOf(tab) + 1).padStart(2, '0');
        let st = $('.rail-step-state', b);
        if (tab === cur) {
          if (!st) { st = document.createElement('span'); st.className = 'rail-step-state'; st.textContent = '待办'; b.append(st); }
        } else if (st) {
          st.remove();
        }
        let badge = $('.badge', b);
        const n = perTab[tab] || 0;
        if (n) {
          if (!badge) { badge = document.createElement('span'); badge.className = 'badge'; b.append(badge); }
          badge.textContent = n;
          badge.title = `${n} 项结果需要更新`;
        } else if (badge) {
          badge.remove();
        }
      }
    });
  });
}

async function renderSidebarLessons() {
  const cid = S.overview?.course?.id;
  const pid = S.pid;
  if (!cid) {
    syncActiveRailLesson();
    return;
  }
  const sel = $('#home-course');
  if (!sel.options.length || ![...sel.options].some((o) => o.value === cid)) {
    const courses = await api('GET', '/api/courses');
    if (S.pid !== pid) return;
    sel.innerHTML = courses.map((c) => `<option value="${c.id}">${esc(courseLabel(c))}</option>`).join('');
  }
  S.course = cid;
  store.set('edu.course', cid);
  sel.value = cid;
  sel.classList.remove('hidden');
  $('#home-navigation').classList.remove('hidden');
  const lessons = await api('GET', `/api/courses/${cid}/lessons`);
  if (S.pid !== pid) return;
  $('#lesson-list').innerHTML = lessons.length ? lessons.map(lessonRow).join('')
    : '<div class="empty rail-empty">还没有课时，点击上方新建。</div>';
  $('#rail-lesson-count').textContent = lessons.length;
  syncActiveRailLesson();
}

{
  const rail = $('.topbar');
  rail.setAttribute('aria-label', '教师工作台导航');
  const brand = $('.brand', rail);
  // 嵌入宿主时 brand 里还有宿主的返回链接（#host-home 与分隔符）。重绘会连它们一起冲掉，
  // 后面 init() 再设 href 就只剩 null，所以先收好、重绘完再放回最前面。
  const hostHome = $('#host-home', brand);
  const hostSep = $('.host-sep', brand);
  brand.innerHTML = '<span class="brand-symbol" aria-hidden="true">E</span><span class="brand-name">Edu-Agent<small>教师工作台</small></span>';
  if (hostHome) brand.prepend(...(hostSep ? [hostHome, hostSep] : [hostHome]));
  rail.append($('#home-btn'), $('#home-navigation'), $('#admin-btn'), $('#user-box'));
  $('.topbar-right').remove();
  rail.addEventListener('click', (event) => {
    if (event.target.closest('[data-home]')) showHome();
  });
  const compactRail = window.matchMedia('(max-width: 900px)');
  const group = $('.rail-lesson-group');
  const updateRail = () => {
    group.classList.toggle('collapsed', compactRail.matches);
    $('#lesson-group-toggle').setAttribute('aria-expanded', String(!group.classList.contains('collapsed')));
  };
  updateRail();
  compactRail.addEventListener('change', updateRail);
  $('#lesson-group-toggle').addEventListener('click', () => {
    if (!compactRail.matches) return;
    group.classList.toggle('collapsed');
    $('#lesson-group-toggle').setAttribute('aria-expanded', String(!group.classList.contains('collapsed')));
  });
}
