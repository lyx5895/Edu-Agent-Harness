"""03 作业批改: roster, submissions, grading rounds, review queue, overrides.

Student work is scoped by ``assignment_id``: a class assignment (its pinned question and rubric versions and its
roster snapshot), or '' / None for the project's own unbound work (the project roster and confirmed versions).
"""

from __future__ import annotations

import csv
import io
import json
import re
import time

from edu_core import artifacts as A
from edu_core import grading, progress
from edu_core.context import Context
from edu_core.llm import ModelUnavailable
from edu_core.storage import event, new_id, record_generation
from edu_core.text import dump
from edu_core.workflow.common import (
    Conflict,
)
from edu_core.workflow.runs import operation



class _NoModel:
    """Stands in for the gateway when no key is set: any call that really needs a model fails with the reason."""

    def model_for(self, role):
        return ''

    def complete(self, *args, **kwargs):
        raise ModelUnavailable('未配置模型：这道题需要模型判分，请由老师直接判分')

class SubmissionsMixin:
    """03 作业批改."""

    # ----- roster and submissions -----

    def add_learners(self, pid, aliases):
        added = []
        with self.store.tx() as c:
            self._project(c, pid)
            for alias in aliases:
                alias = alias.strip()
                if not alias:
                    continue
                if len(alias) > 40:
                    raise ValueError(f'学生代号过长：{alias[:10]}…')
                cur = c.execute(
                    'INSERT OR IGNORE INTO learners VALUES(?,?,?,?)', (new_id('lrn'), pid, alias, time.time())
                )
                if cur.rowcount:
                    added.append(alias)
            if added:
                self._share_with_class(c, pid, added)
                # Trial metric (COURSE_WORKSPACE_DESIGN.md 13.2): entering a roster by hand again.
                event(c, pid, 'learners_added', {'count': len(added)})
        return {'added': added, 'learners': self.learners(pid)}

    def learners(self, pid):
        with self.store.read() as c:
            return [
                dict(r)
                for r in c.execute('SELECT id, alias FROM learners WHERE project_id=? ORDER BY created_at', (pid,))
            ]

    def import_submissions(self, pid, csv_text, round_=1, add_missing=False, assignment_id=None):
        """Import CSV in either long format (学生代号,题号,作答) or wide format (学生代号,第1题,第2题,…)."""
        cleaned = (csv_text or '').lstrip('\ufeff').strip()
        reader = csv.reader(io.StringIO(cleaned))
        rows = [r for r in reader if r and any(x.strip() for x in r)]
        if not rows:
            raise ValueError('没有可导入的作答（支持长表“学生代号,题号,作答”或宽表“学生代号,第1题,第2题,… ”）')

        def parse_q_header(cell):
            s = cell.strip()
            m = re.fullmatch(r'(?:第\s*)?(\d+)\s*题?', s) or re.fullmatch(r'[QqTt]\s*(\d+)', s) or re.fullmatch(r'题\s*(\d+)', s)
            return int(m.group(1)) if m else None

        head = rows[0]
        head_c0 = head[0].strip().lower()
        c0_is_label = any(k in head_c0 for k in ('学生', '代号', '学号', '姓名', 'name', 'student', 'learner', 'id', '序号'))
        wide_cols = [(idx, parse_q_header(cell)) for idx, cell in enumerate(head[1:], 1) if cell.strip()]
        has_q_marker = any(re.search(r'[题QqTt]', head[idx]) for idx, _ in wide_cols)
        is_wide = (
            len(rows) >= 2
            and bool(wide_cols)
            and all(qno is not None for _, qno in wide_cols)
            and (c0_is_label or has_q_marker)
        )

        entries = []
        problems = []
        empty_rows = []
        if is_wide:
            for i, r in enumerate(rows[1:], 2):
                alias = r[0].strip() if r else ''
                if not alias:
                    continue
                cells = [(qno, r[idx].strip() if idx < len(r) else '') for idx, qno in wide_cols]
                if not any(text for _, text in cells):
                    empty_rows.append(alias)  # a row with no answer at all: absent, not a blank paper
                    continue
                # An empty cell next to answered ones is a question the student left blank: 0 by rule, and it
                # counts as received (not missing) in the coverage.
                entries.extend((i, alias, str(qno), text) for qno, text in cells)
        else:
            if len(head) < 2 or not head[1].strip().isdigit():
                rows = rows[1:]  # header
            for i, r in enumerate(rows, 1):
                if len(r) < 3:
                    problems.append(f'第 {i} 行格式不对')
                    continue
                entries.append((i, r[0].strip(), r[1].strip(), ','.join(r[2:]).strip()))
        if not entries:
            raise ValueError('没有可导入的作答（支持长表“学生代号,题号,作答”或宽表“学生代号,第1题,第2题,… ”）')
        with self.store.tx() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            pid, round_, aid = scope.project_id, scope.round, scope.assignment_id
            self._project(c, pid)
            questions = scope.questions(c)
            roster = scope.roster(c)
            teacher_graded = scope.teacher_graded_lineages(c)
            created, unmatched, added, matched = [], set(), [], {}
            blank = unchanged = replaced = replaced_teacher = 0
            kept = []
            for i, raw_alias, no, text in entries:
                alias = scope.match_learner(roster, raw_alias)
                if alias is None:
                    if not add_missing:
                        unmatched.add(raw_alias)
                        continue
                    alias = raw_alias
                    roster[alias] = scope.add_learner(c, alias)
                    added.append(alias)
                elif alias != raw_alias:
                    matched[raw_alias] = alias
                q = questions.get(int(no)) if no.isdigit() else None
                is_blank = not text
                if q is None:
                    if not is_blank:  # an empty cell under a column with no such question says nothing
                        problems.append(f'第 {i} 行：第 {no} 题不存在或尚未确认')
                    continue
                content = {
                    'learner_id': roster[alias],
                    'learner_alias': alias,
                    'question_lineage': q['lineage_id'],
                    'question_no': int(no),
                    'text': '（学生未作答）' if is_blank else text,
                    **({'blank': True} if is_blank else {}),
                }
                prev = scope.existing_submission(c, roster[alias], q['lineage_id'])
                if prev is not None:
                    pc = prev['content']
                    if pc.get('text') == content['text'] and bool(pc.get('blank')) == is_blank:
                        unchanged += 1  # importing the same table again must not trigger a regrade
                        continue
                    if is_blank:  # an empty cell must not erase work that is already in; clearing it is an explicit edit
                        kept.append(f'{alias}第 {no} 题')
                        continue
                    replaced += 1
                    replaced_teacher += prev['lineage_id'] in teacher_graded
                blank += is_blank
                lineage = prev['lineage_id'] if prev else None
                created.append(
                    A.create(
                        c,
                        pid,
                        'submission',
                        content,
                        origin='imported',
                        refs=[(q['id'], 'question')],
                        status='confirmed',
                        created_by='teacher',
                        round_=round_,
                        lineage_id=lineage,
                        change_kind='substantive',
                        assignment_id=aid,
                    )['id']
                )
            event(c, pid, 'submissions_imported', {'count': len(created), 'round': round_, 'assignment_id': aid})
        return {
            'created': len(created),
            'unmatched_learners': sorted(unmatched),
            'problems': problems,
            'added_learners': list(dict.fromkeys(added)),  # 名单外、已自动加入的学生
            'matched_names': matched,  # 表格里的写法 -> 名单里的学生（空格、全半角不同）
            'blank': blank,  # 按未作答导入的空单元格
            'empty_rows': empty_rows,  # 整行没有作答、未导入的学生
            'kept': kept,  # 表格里留空、已有作答的题：保留原来的作答
            'unchanged': unchanged,  # 与已导入内容相同、未重复导入
            'replaced': replaced,  # 覆盖了已导入的作答
            'replaced_teacher_graded': replaced_teacher,  # 其中原来是老师改判的
        }

    def submissions(self, pid, round_=1, assignment_id=None):
        with self.store.read() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            return scope.current(c, 'submission', round_=scope.round)

    # ----- grading -----

    @operation('grade')
    def grade_round(self, pid, round_=1, regrade=False, assignment_id=None):
        """Grade every submission that has no current grading (or whose grading is stale).

        Each grading is written as soon as it is done, so a crash or a failed call only leaves the remaining
        submissions to grade on the next run. A grading whose inputs changed while the model ran is saved with
        an open "依据已变化" mark and does not become the valid result.
        """
        try:
            llm = self._model()
        except ModelUnavailable:
            # Without a model the answer key, the tools and confirmed blanks still decide; only the questions that
            # need a model judgement are left for the teacher (each fails with the reason below).
            llm = _NoModel()
        jobs, skipped = [], []
        with self.store.read() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            pid, round_, aid = scope.project_id, scope.round, scope.assignment_id
            p = self._project(c, pid)
            graded = {}
            for g in scope.current(c, 'grading', round_=round_):
                graded[g['content']['submission_lineage']] = g
            for s in scope.current(c, 'submission', round_=round_):
                if s['content'].get('needs_transcription'):
                    skipped.append({'submission': s['id'], 'why': '照片作答需要先核对识别文字'})
                    continue
                q_lin = s['content']['question_lineage']
                pin = scope.pins(c).get(q_lin)
                q = A.get(c, pin['question']) if pin else A.confirmed_in_lineage(c, q_lin)
                rubric = scope.rubric(c, q_lin)
                if q is None or rubric is None:
                    skipped.append({'submission': s['id'], 'why': '题目或评分标准尚未确认'})
                    continue
                prior = graded.get(s['lineage_id'])
                # Only substantive upstream changes (open stale marks) trigger a regrade; cosmetic edits do not.
                if prior is not None and not A.is_stale(c, prior['id']) and not regrade:
                    continue
                ctx = Context('grade')
                question = ctx.add_artifact(q)
                rub = ctx.add_artifact(rubric)
                sub = ctx.add_artifact(s)
                jobs.append((ctx, question, rub, sub, s, prior))

        def save(job, result, metas):
            ctx, _question, _rub, sub, s, prior = job
            if prior is not None and prior.get('origin') == 'teacher':
                # The teacher had decided this one by hand; a new answer or rubric must not silently replace that.
                result = {
                    **result,
                    'needs_teacher': True,
                    'risks': [*result.get('risks', []), 'teacher_override_superseded'],
                }
            with self.store.tx() as c:
                gids = [record_generation(c, pid, m, ctx.manifest, grading.PROMPT_VERSION) for m in metas]
                content = {
                    'submission_id': s['id'],
                    'submission_lineage': s['lineage_id'],
                    'learner_id': sub['learner_id'],
                    'learner_alias': sub['learner_alias'],
                    'question_lineage': sub['question_lineage'],
                    'question_no': sub['question_no'],
                    'generation_ids': gids,
                    **result,
                }
                current = scope.current(c, 'grading', round_=round_)
                latest = next((g for g in current if g['content']['submission_lineage'] == s['lineage_id']), None)
                g = A.create(
                    c,
                    pid,
                    'grading',
                    content,
                    origin='generated',
                    refs=ctx.refs(),
                    generation_id=gids[0] if gids else None,
                    status='draft',
                    round_=round_,
                    lineage_id=latest['lineage_id'] if latest else (prior['lineage_id'] if prior else None),
                    assignment_id=aid,
                )
                if prior:
                    c.execute(
                        "UPDATE stale_marks SET status='resolved', resolution='redone', resolved_at=? WHERE artifact_id=? AND status='open'",
                        (time.time(), prior['id']),
                    )
                self._guard_basis(c, pid, g['id'], ctx.manifest, scope)
                return g['id']

        def run(job):
            _ctx, question, rub, sub, _s, _prior = job
            if sub.get('blank') or not (sub.get('text') or '').strip():
                pts = rub.get('points') or []
                max_total = round(sum(float(pt['score']) for pt in pts), 2)
                result = {
                    'points': [
                        {
                            'id': pt['id'],
                            'description': pt.get('description', ''),
                            'max': float(pt['score']),
                            'score': 0.0,
                            'status': 'missed',
                            'source': 'rule',
                            'confidence': 'high',
                            'evidence_quote': '',
                            'reason': '学生未作答（已由老师确认）',
                            'error_tag': '未作答',
                            'error_note': '',
                        }
                        for pt in pts
                    ],
                    'total': 0.0,
                    'max_total': max_total,
                    'undetermined': 0,
                    'risks': [],
                    'needs_teacher': False,
                }
                return save(job, result, []), None
            try:
                result, metas = grading.grade(
                    llm,
                    subject=p['subject'],
                    subject_name=p['pack']['name'],
                    question=question,
                    rubric=rub,
                    answer=sub['text'],
                    review=True,
                    audit_rate=self.settings.audit_rate,
                    rng=self.rng,
                )
                return save(job, result, metas), None
            except ModelUnavailable as e:
                msg = str(e)
                if any(k in msg for k in ('ValidationError', 'validation error', 'Field required', 'pydantic', 'http://', 'https://')):
                    return None, 'AI 复核返回格式异常，未能自动判分，请重试或由老师直接判分'
                return None, msg
            except Exception:  # noqa: BLE001 - one bad submission must not lose the rest of the round
                return None, 'AI 复核返回格式异常，未能自动判分，请重试或由老师直接判分'

        progress.step('批改作答', 0, len(jobs))

        def run_counted(job):
            out = run(job)
            progress.tick()
            return out

        outcomes = self._parallel(run_counted, jobs)
        made, failed = [], []
        for job, (gid, error) in zip(jobs, outcomes):
            sub = job[3]
            if error:
                failed.append({'learner': sub['learner_alias'], 'question_no': sub['question_no'], 'error': error})
            else:
                made.append(gid)
        return {
            'graded': len(made),
            'failed': failed,
            'skipped': skipped,
            'review_queue': len(self.review_queue(pid, round_, assignment_id=aid or None)),
        }

    def manual_grade(self, submission_id):
        """Create a draft grading with all rubric points undetermined so the teacher can score it directly."""
        with self.store.tx() as c:
            s = A.get(c, submission_id)
            if s['type'] != 'submission':
                raise ValueError('只能对学生作答发起人工判分')
            pid = s['project_id']
            round_ = s.get('round') or 1
            aid = s.get('assignment_id') or ''
            scope = self.scope(c, pid, round_, aid or None)
            existing = next(
                (g for g in scope.current(c, 'grading', round_=round_) if g['content']['submission_lineage'] == s['lineage_id']),
                None,
            )
            if existing is not None:
                return existing
            q_lin = s['content']['question_lineage']
            pin = scope.pins(c).get(q_lin)
            q = A.get(c, pin['question']) if pin else A.confirmed_in_lineage(c, q_lin)
            rubric = scope.rubric(c, q_lin)
            if q is None or rubric is None:
                raise Conflict('这道题或评分标准尚未确认，确认后才能判分')
            pts = rubric['content'].get('points') or []
            max_total = round(sum(float(p['score']) for p in pts), 2)
            points = [
                {
                    'id': p['id'],
                    'description': p.get('description', ''),
                    'max': float(p['score']),
                    'score': None,
                    'status': 'undetermined',
                    'source': 'teacher',
                    'confidence': 'low',
                    'evidence_quote': '',
                    'reason': '待老师直接判分',
                    'error_tag': '',
                    'error_note': '',
                }
                for p in pts
            ]
            content = {
                'submission_id': s['id'],
                'submission_lineage': s['lineage_id'],
                'learner_id': s['content']['learner_id'],
                'learner_alias': s['content']['learner_alias'],
                'question_lineage': q_lin,
                'question_no': s['content']['question_no'],
                'generation_ids': [],
                'points': points,
                'total': 0,
                'max_total': max_total,
                'undetermined': len(points),
                'risks': ['undetermined_point'],
                'needs_teacher': True,
            }
            return A.create(
                c,
                pid,
                'grading',
                content,
                origin='teacher',
                refs=[(q['id'], 'question'), (rubric['id'], 'rubric'), (s['id'], 'submission')],
                status='draft',
                round_=round_,
                assignment_id=aid,
                created_by='teacher',
            )

    def gradings(self, pid, round_=1, assignment_id=None):
        with self.store.read() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            return scope.current(c, 'grading', round_=scope.round)

    def review_queue(self, pid, round_=1, assignment_id=None):
        with self.store.read() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            pid, round_ = scope.project_id, scope.round
            queue = []
            for g in scope.current(c, 'grading', round_=round_):
                if g['status'] != 'draft' or not g['content'].get('needs_teacher'):
                    continue
                s = A.get(c, g['content']['submission_id'])
                q = next((r for r in g['refs'] if r['role'] == 'question'), None) if 'refs' in g else None
                q = A.get(c, q['ref_id']) if q else A.confirmed_in_lineage(c, g['content']['question_lineage'])
                queue.append(
                    {
                        **g,
                        'answer': s['content']['text'],
                        'photos': s['content'].get('photos', []),
                        'question': q['content'] if q else None,
                    }
                )
            return sorted(queue, key=lambda g: (-len(g['content']['risks']), g['content']['question_no']))

    def override(self, grading_id, points, note='', teacher='teacher'):
        """Teacher grading: new confirmed version; downstream analyses become stale."""
        with self.store.tx() as c:
            g = A.get(c, grading_id)
            if g['type'] != 'grading':
                raise ValueError('只能改判批改结果')
            if g['status'] == 'superseded':
                raise Conflict('这条批改已有更新的版本，请刷新')
            content = json.loads(dump(g['content']))
            by_id = {p['id']: p for p in content['points']}
            for change in points:
                p = by_id.get(change.get('id'))
                if p is None:
                    raise ValueError(f'未知评分要点：{change.get("id")}')
                score = float(change['score'])
                if not 0 <= score <= p['max']:
                    raise ValueError(f'{p["id"]} 的分数应在 0 到 {p["max"]} 之间')
                status = 'earned' if score >= p['max'] else ('missed' if score == 0 else 'partial')
                p.update(
                    score=score,
                    status=status,
                    source='teacher',
                    confidence='high',
                    error_tag=change.get('error_tag', p.get('error_tag', '')) if status != 'earned' else '',
                    error_note=change.get('error_note', p.get('error_note', '')) if status != 'earned' else '',
                    reason=change.get('reason') or '老师判定',
                )
                if status != 'earned' and not p['error_tag']:
                    p['error_tag'] = '其他'
            if any(p['status'] == 'undetermined' for p in content['points']):
                raise ValueError('还有未判定的评分要点，请全部给分后再提交')
            content.update(
                total=round(sum(p['score'] for p in content['points']), 2),
                undetermined=0,
                risks=[],
                needs_teacher=False,
                teacher_note=note,
                overridden_from=grading_id,
            )
            return A.create(
                c,
                g['project_id'],
                'grading',
                content,
                origin='teacher',
                refs=[(r['ref_id'], r['role']) for r in g['refs']],
                lineage_id=g['lineage_id'],
                status='confirmed',
                created_by=teacher,
                round_=g['round'],
                edit_of=grading_id,
                change_kind='substantive',
                assignment_id=g.get('assignment_id', ''),
            )

    def confirm_gradings(self, pid, round_=1, ids=None, teacher='teacher', assignment_id=None):
        """Confirm gradings; without ids, every draft that is not in the review queue.

        The batch only covers results that pass the rules: queue items and results with an open "依据已变化" mark
        are skipped (and counted); naming one of them explicitly is refused.
        """
        done, held = [], 0
        with self.store.tx() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            pid, round_ = scope.project_id, scope.round
            for g in scope.current(c, 'grading', round_=round_):
                if g['status'] != 'draft':
                    continue
                if ids is not None and g['id'] not in ids:
                    continue
                if g['stale']:
                    if ids is not None:
                        raise Conflict(
                            f'{g["content"]["learner_alias"]} 第 {g["content"]["question_no"]} 题的批改依据已变化，请先处理'
                        )
                    held += 1
                    continue
                if ids is None and g['content'].get('needs_teacher'):
                    held += 1
                    continue
                if g['content'].get('undetermined') or g['content'].get('needs_teacher'):
                    raise Conflict(
                        f'{g["content"]["learner_alias"]} 第 {g["content"]["question_no"]} 题还有未判定的要点或待复核的疑点，请先改判'
                    )
                A.confirm(c, g['id'], teacher=teacher)
                done.append(g['id'])
        return {'confirmed': len(done), 'held': held}
