"""Plumbing shared by every stage: store and model access, artifact operations, plan lookups."""

from __future__ import annotations

import contextvars
import json
import random
import time
from concurrent.futures import ThreadPoolExecutor, wait

from edu_core import artifacts as A
from edu_core import curriculum as CUR
from edu_core.config import Settings
from edu_core.context import describe
from edu_core.llm import ModelUnavailable
from edu_core.storage import Store, new_id, row
from edu_core.subjects import KEYED_TYPES, QUESTION_TYPES, pack, subject_name
from edu_core.text import dump
from edu_core.workflow.common import (
    Conflict,
    evidence_checks,
    normalize_plan,
    stored_key,
)
from edu_core.workflow.scope import Scope


class WorkspaceBase:
    """Store, settings and model handles plus the helpers every stage uses."""

    def __init__(self, store: Store, llm, settings: Settings, rng=None):
        self.store = store
        self.llm = llm
        self.settings = settings
        self.rng = rng or random.Random()

    # ----- plumbing -----

    def _model(self):
        if self.llm is None:
            raise ModelUnavailable('未配置模型（设置 EDU_LLM_API_KEY 后重启服务）')
        return self.llm

    def _project(self, c, pid):
        p = row(c.execute('SELECT * FROM projects WHERE id=?', (pid,)).fetchone())
        if p is None:
            raise KeyError(f'项目不存在：{pid}')
        p['pack'] = pack(p['subject'])
        # which curriculum standard: the grade field decides, a grade in the title is the fallback (高一数学)
        p['std'] = CUR.source(p['subject'], p.get('grade', ''), p.get('title', ''))
        # …and what the subject is called at that stage (初二 → 道德与法治): pages and every prompt read this name
        name = subject_name(p['subject'], p.get('grade', ''), p.get('title', ''))
        if name != p['pack']['name']:
            p['pack'] = {**p['pack'], 'name': name}
        return p

    def _project_view(self, p):
        keys = (
            'id',
            'title',
            'subject',
            'grade',
            'notes',
            'knowledge_module',
            'lesson',
            'learner_profile',
            'prev_project_id',
            'lesson_scope',
            'created_at',
            'course_id',
            'offering_id',
            'unit_id',
        )
        return {k: p.get(k, '') for k in keys} | {
            'carryover': json.loads(p['carryover']) if p.get('carryover') else None,
            'status_prefs': json.loads(p['status_prefs']) if p.get('status_prefs') else {},
            'material_prefs': json.loads(p['material_prefs']) if p.get('material_prefs') else {},
            'curriculum': json.loads(p['curriculum']) if p.get('curriculum') else None,
            'has_curriculum': CUR.available(p['std']),
            'curriculum_stage': CUR.stage_name(p['std']),
            'subject_name': p['pack']['name'],
            'question_types': p['pack']['types'],
        }

    # ----- idempotency (design doc 8) -----

    IDEMPOTENCY_ABANDONED = 15 * 60  # a 'running' key older than this belongs to a crashed request

    def once(self, key, scope, fn):
        """Run ``fn`` once per (scope, key): a retry with the same key returns the stored result.

        Without a key the call simply runs. A key still running raises Conflict; a failed run frees the key.
        """
        if not key:
            return fn()
        key = f'{scope}:{key}'[:240]
        with self.store.tx() as c:
            r = c.execute('SELECT status, result, created_at FROM idempotency WHERE key=?', (key,)).fetchone()
            if r and r['status'] == 'done':
                return json.loads(r['result'])
            if r and r['status'] == 'running' and time.time() - r['created_at'] < self.IDEMPOTENCY_ABANDONED:
                raise Conflict('同一操作正在进行，请稍后刷新查看结果')
            c.execute(
                'INSERT OR REPLACE INTO idempotency(key,scope,status,result,created_at) VALUES(?,?,?,?,?)',
                (key, scope, 'running', '', time.time()),
            )
        try:
            result = fn()
        except BaseException:
            with self.store.tx() as c:
                c.execute('DELETE FROM idempotency WHERE key=?', (key,))
            raise
        with self.store.tx() as c:
            c.execute("UPDATE idempotency SET status='done', result=? WHERE key=?", (dump(result), key))
        return json.loads(dump(result))

    # ----- assignment scope (COURSE_WORKSPACE_DESIGN.md 10.1, 10.2) -----

    def _assignment_row(self, c, aid):
        a = row(c.execute('SELECT * FROM assignments WHERE id=?', (aid,)).fetchone())
        if a is None:
            raise KeyError(f'布置记录不存在：{aid}')
        a['roster'] = json.loads(a['roster'] or '[]')
        a['pinned'] = json.loads(a['pinned'] or '{}')
        return a

    def scope(self, c, pid, round_, assignment_id=None):
        """The scope of one call: a class assignment (its pinned versions and roster snapshot) or the project's
        own unbound work. Stages resolve it once instead of branching on an empty assignment id."""
        return Scope.resolve(self, c, pid, round_, assignment_id)

    # ----- write-back check (design doc 8) -----

    def _guard_basis(self, c, pid, artifact_id, manifest, scope=None):
        """A result computed from inputs that changed meanwhile is saved as "based on an old basis": it gets an open
        stale mark and cannot be confirmed until the teacher keeps it or reruns it.

        ``scope`` is the :class:`Scope` the result belongs to; content (plans, questions) passes none.
        """
        changed = (scope or Scope(self, pid)).basis_changed(c, manifest)
        if changed:
            A.open_stale(c, pid, artifact_id, changed[0])
        return bool(changed)

    def _parallel(self, fn, items):
        if not items:
            return []
        # Each item runs in a copy of the caller's context, so the current run and user reach the worker threads.
        with ThreadPoolExecutor(max_workers=max(1, min(self.settings.concurrency, len(items)))) as pool:
            futures = [pool.submit(contextvars.copy_context().run, fn, item) for item in items]
            return [f.result() for f in futures]

    def _parallel_deadline(self, fn, items, timeout):
        """Run items in parallel and return (completed, timed_out) after ``timeout`` seconds.

        Completed items are (item, value); timed-out ones are (item, reason). A running call cannot be killed, so the
        model client's own timeout still applies; the caller answers with whatever has already finished.
        """
        if not items:
            return [], []
        results, errors = [], []
        pool = ThreadPoolExecutor(max_workers=max(1, min(self.settings.concurrency, len(items))))
        try:
            futures = {pool.submit(contextvars.copy_context().run, fn, item): item for item in items}
            done, pending = wait(futures, timeout=timeout)
            for future in done:
                item = futures[future]
                try:
                    results.append((item, future.result()))
                except Exception as e:  # noqa: BLE001 - one item's failure is reported, not raised
                    errors.append((item, f'{type(e).__name__}: {e}'[:200]))
            for future in pending:
                errors.append((futures[future], '超过等待时间'))
                future.cancel()
        finally:
            pool.shutdown(wait=False, cancel_futures=True)
        return results, errors

    # ----- generic artifact operations -----

    def artifact(self, aid):
        with self.store.read() as c:
            a = A.get(c, aid)
            a['stale'] = A.is_stale(c, aid)
            if a['generation_id']:
                g = row(c.execute('SELECT * FROM generations WHERE id=?', (a['generation_id'],)).fetchone())
                if g:
                    manifest = g['context_manifest']
                    missing = [
                        m['id']
                        for m in manifest
                        if m.get('kind') in ('grading', 'submission') and not m.get('learner') and m.get('id')
                    ]
                    if missing:
                        ph = ','.join('?' * len(missing))
                        learners = {}
                        for r in c.execute(f'SELECT id, content FROM artifacts WHERE id IN ({ph})', missing):
                            content = row(r)['content'] or {}
                            learner = content.get('learner_id') or content.get('learner_alias')
                            if learner:
                                learners[r['id']] = learner
                        manifest = [
                            {**m, 'learner': learners[m['id']]} if m.get('id') in learners else m
                            for m in manifest
                        ]
                    a['context_note'] = describe(manifest)
                else:
                    a['context_note'] = ''
                a['generation'] = (
                    {k: g[k] for k in ('task', 'model_requested', 'model_returned', 'usage')} if g else None
                )
            history = c.execute(
                'SELECT id, version, status, origin, created_at FROM artifacts WHERE lineage_id=? ORDER BY version',
                (a['lineage_id'],),
            )
            a['history'] = [dict(h) for h in history]
            return a

    def edit(self, aid, content, teacher='teacher'):
        with self.store.tx() as c:
            src = A.get(c, aid)
            if src['type'] in ('grading', 'analysis', 'comparison'):
                raise Conflict('批改请用“改判”，分析和对比请重新生成')
            if src['type'] == 'lesson_plan' and isinstance(content, dict) and 'objectives' in content:
                old = {o['id']: o for o in src['content'].get('objectives', [])}
                for o in content['objectives'] or []:
                    prev = old.get(o.get('id'))
                    if prev:
                        for key in ('standard_ids', 'beyond_reason'):
                            if key not in o and key in prev:
                                o[key] = prev[key]
            content = self._validate_content(src['type'], content, src['content'])
            if src['type'] == 'lesson_plan':
                p = self._project(c, src['project_id'])
                CUR.plan_checks(p['std'], content['objectives'], used=bool(content.get('curriculum')))
                evidence_checks(content)
            return A.edit(c, aid, content, teacher=teacher)

    def confirm(self, aid, change_kind='substantive', teacher='teacher'):
        """Adopt a version. One rule set for every caller (design doc 6.1): results with an open "依据已变化" mark
        and gradings with undetermined points or open risks cannot be adopted through this generic path."""
        with self.store.tx() as c:
            a = A.get(c, aid)
            if a['status'] != 'confirmed' and A.is_stale(c, aid):
                raise Conflict('它的依据已经变化：请先在本页“需要更新”里选择保留原结果或重新生成')
            if a['type'] == 'grading' and (a['content'].get('undetermined') or a['content'].get('needs_teacher')):
                raise Conflict('这条批改还有未判定的要点或待复核的疑点，请用“改判”逐项给分')
            if a['type'] == 'question':
                rubric = self._rubric_for(c, a['lineage_id'], include_drafts=True)
                if rubric is None:
                    raise Conflict('这道题还没有评分标准')
            done = A.confirm(c, aid, change_kind=change_kind, teacher=teacher)
            if a['type'] == 'lesson_plan':
                self._on_plan_confirmed(c, done)
            if a['type'] == 'question':
                # A question and its rubric are confirmed together: grading needs both.
                rubric = self._rubric_for(c, a['lineage_id'], include_drafts=True)
                if rubric and rubric['status'] != 'confirmed':
                    A.confirm(c, rubric['id'], change_kind=change_kind, teacher=teacher)
                # Confirming a question without comparing its alternative records the comparison as skipped: nothing
                # stays pending for work the teacher has already adopted.
                self._skip_open_comparisons(c, a['project_id'], aid, teacher)
            return done

    def _skip_open_comparisons(self, c, pid, question_id, teacher):
        rows = c.execute(
            "SELECT candidate_group, display FROM comparisons WHERE project_id=? AND status='shown' "
            'AND candidate_group NOT IN '
            '(SELECT candidate_group FROM choices WHERE revoked_at IS NULL)',
            (pid,),
        ).fetchall()
        for r in rows:
            display = json.loads(r['display'] or '{}')
            if (display.get('A') or {}).get('question') != question_id:
                continue
            c.execute(
                'INSERT INTO choices(id,project_id,candidate_group,verdict,chosen_position,reason,teacher,created_at,'
                'work_choice,preference,acceptable,reason_tags) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                (
                    new_id('cho'),
                    pid,
                    r['candidate_group'],
                    'skip',
                    None,
                    '',
                    teacher,
                    time.time(),
                    '',
                    'none',
                    '',
                    '[]',
                ),
            )
            b_id = (display.get('B') or {}).get('question')
            if b_id:
                b = A.get(c, b_id)
                c.execute(
                    "UPDATE artifacts SET status='superseded' WHERE lineage_id=? AND status='candidate'",
                    (b['lineage_id'],),
                )

    def _validate_content(self, type_, content, previous):
        if not isinstance(content, dict):
            raise ValueError('内容格式错误')
        merged = {**previous, **content}
        if type_ == 'lesson_plan':
            merged = normalize_plan(merged)
        elif type_ == 'question':
            if merged.get('type') not in QUESTION_TYPES:
                raise ValueError('未知题型')
            if not str(merged.get('stem', '')).strip():
                raise ValueError('题干不能为空')
            merged.setdefault('options', [])
            merged.setdefault('answer_key', '')
            merged.setdefault('accepted', [])
            merged.setdefault('reference', '')
            merged.setdefault('objective_ids', [])
            merged.setdefault('target_patterns', [])
            if merged['type'] in KEYED_TYPES and not merged['answer_key'].strip():
                raise ValueError('选择题和判断题需要填写答案')
            if merged['type'] in KEYED_TYPES:
                merged['answer_key'] = stored_key(merged)
        elif type_ == 'rubric':
            points = merged.get('points') or []
            if not points:
                raise ValueError('评分标准至少需要一个评分要点')
            clean = []
            for i, p in enumerate(points, 1):
                score = float(p.get('score', 0))
                if score <= 0 or not str(p.get('description', '')).strip():
                    raise ValueError(f'第 {i} 个评分要点缺少描述或分值')
                item = {'id': p.get('id') or f'P{i}', 'description': p['description'].strip(), 'score': score}
                for key in ('check', 'target_pattern'):
                    if p.get(key):
                        item[key] = p[key]
                clean.append(item)
            if len({p['id'] for p in clean}) != len(clean):
                raise ValueError('评分要点编号重复')
            merged['points'] = clean
            merged['total'] = round(sum(p['score'] for p in clean), 2)
        return merged

    def _next_no(self, c, pid, round_):
        """After the highest number in use: a deleted draft or a dropped candidate leaves no gap behind."""
        nos = [
            q['content'].get('no') or 0
            for q in A.current(c, pid, 'question', round_=round_)
            if q['status'] != 'candidate'
        ]
        return max(nos, default=0) + 1

    def _rubric_for(self, c, question_lineage, include_drafts=False):
        """The rubric of a question lineage: latest confirmed version, or (include_drafts) latest version."""
        statuses = ('confirmed', 'draft', 'candidate') if include_drafts else ('confirmed',)
        marks = ','.join('?' * len(statuses))
        rows = c.execute(
            f"SELECT * FROM artifacts WHERE type='rubric' AND status IN ({marks}) "
            "AND json_extract(content, '$.question_lineage')=? ORDER BY created_at DESC, version DESC LIMIT 1",
            (*statuses, question_lineage),
        ).fetchone()
        return row(rows)

    def _plan(self, c, pid, *, confirmed=True):
        """The project's lesson plan: its confirmed version, or (confirmed=False) its latest version."""
        plans = A.current(c, pid, 'lesson_plan')
        if not plans:
            return None
        return A.confirmed_in_lineage(c, plans[0]['lineage_id']) if confirmed else plans[0]

    @staticmethod
    def _goals(plan):
        """Plan objectives as handles: ``id`` is the plan artifact (for refs), ``lineage_id`` the stable objective id."""
        if not plan:
            return []
        return [{'id': plan['id'], 'lineage_id': o['id'], 'content': o} for o in plan['content']['objectives']]

    def _working_plan(self, c, pid):
        """The plan questions are written against: the confirmed one, else the latest draft (a 出一份练习 task can
        start without a lesson plan; its objectives are then inferred from the request and marked as such)."""
        return self._plan(c, pid) or self._plan(c, pid, confirmed=False)

    def _confirmed_objectives(self, c, pid, objective_ids=None, *, plan=None):
        goals = self._goals(plan or self._plan(c, pid))
        if objective_ids:
            goals = [g for g in goals if g['lineage_id'] in set(objective_ids)]
        return goals
