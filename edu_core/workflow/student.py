"""Capability links bind one learner to one exercise; no answer keys or classmates are exposed."""

import hashlib
import json
import secrets
import time

from edu_core import artifacts as A
from edu_core import images
from edu_core.storage import event, new_id
from edu_core.text import dump, sha
from edu_core.workflow.common import Conflict


CLASS_ALIAS = '__class__'
CLASS_OPEN_ALIAS = '__class_open__'


def question_version(content):
    """Fingerprint of what the student sees of a question; changes when the teacher edits it."""
    return sha(dump([content['type'], content['stem'], content.get('options') or []]))[:16]


class StudentMixin:
    def create_class_link(self, pid, round_=1, assignment_id=None, *, allow_unlisted=False):
        """One shared link/QR for the whole class: works even before questions are confirmed (whole-paper collection)."""
        with self.store.tx() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            roster = scope.roster(c)
            if not allow_unlisted and not roster:
                raise Conflict('先添加学生名单，或勾选“允许名单外的代号直接提交”')
            c.execute(
                "DELETE FROM student_links WHERE project_id=? AND assignment_id=? AND round=? AND learner_id=''",
                (scope.project_id, scope.assignment_id, scope.round),
            )
            token = secrets.token_urlsafe(32)
            c.execute(
                'INSERT INTO student_links(token_sha,project_id,assignment_id,round,learner_id,learner_alias,pins,expires_at) '
                'VALUES(?,?,?,?,?,?,?,?)',
                (
                    hashlib.sha256(token.encode()).hexdigest(),
                    scope.project_id,
                    scope.assignment_id,
                    scope.round,
                    '',
                    CLASS_OPEN_ALIAS if allow_unlisted else CLASS_ALIAS,
                    '{}',
                    time.time() + 7 * 86400,
                ),
            )
            return {'token': token, 'allow_unlisted': bool(allow_unlisted), 'roster_count': len(roster)}

    def create_student_links(self, pid, round_=1, assignment_id=None):
        with self.store.tx() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            questions = scope.questions(c)
            if not questions:
                raise Conflict('先确认本轮题目，再生成学生作答链接')
            roster = scope.roster(c)
            if not roster:
                raise Conflict('先添加学生名单，再生成个人作答链接')
            self._revoke_student_links(c, scope)
            pins = dump({str(no): q['id'] for no, q in questions.items()})
            links = []
            for alias, learner in roster.items():
                token = secrets.token_urlsafe(32)
                c.execute(
                    'INSERT INTO student_links(token_sha,project_id,assignment_id,round,learner_id,learner_alias,pins,expires_at) '
                    'VALUES(?,?,?,?,?,?,?,?)',
                    (
                        hashlib.sha256(token.encode()).hexdigest(),
                        scope.project_id,
                        scope.assignment_id,
                        scope.round,
                        learner,
                        alias,
                        pins,
                        time.time() + 7 * 86400,
                    ),
                )
                links.append({'learner': alias, 'token': token})
            return links

    @staticmethod
    def _revoke_student_links(c, scope):
        c.execute(
            'DELETE FROM student_links WHERE project_id=? AND assignment_id=? AND round=?',
            (scope.project_id, scope.assignment_id, scope.round),
        )

    def revoke_student_links(self, pid, round_=1, assignment_id=None):
        with self.store.tx() as c:
            self._revoke_student_links(c, self.scope(c, pid, round_, assignment_id))
        return {'revoked': True}

    def _student_link(self, c, token):
        import json

        row = c.execute(
            'SELECT * FROM student_links WHERE token_sha=?', (hashlib.sha256(token.encode()).hexdigest(),)
        ).fetchone()
        if row is None or row['expires_at'] < time.time():
            raise KeyError('作答链接已失效，请向老师索取新链接')
        link = dict(row)
        scope = self.scope(c, link['project_id'], link['round'], link['assignment_id'])
        is_class = link['learner_id'] == ''
        link['is_class'] = is_class
        link['allow_unlisted'] = is_class and link['learner_alias'] == CLASS_OPEN_ALIAS
        if not is_class:
            if scope.roster(c).get(link['learner_alias']) != link['learner_id']:
                raise Conflict('学生名单已变化，请向老师索取新链接')
            current = {str(no): q['id'] for no, q in scope.questions(c).items()}
            if current != json.loads(link['pins']):
                raise Conflict('题目已更新，请向老师索取新链接')
        return link, scope

    def student_exercise(self, token):
        with self.store.read() as c:
            link, scope = self._student_link(c, token)
            p = self._project(c, scope.project_id)
            own = (
                {}
                if link['is_class']
                else {
                    s['content']['question_no']: s['content']['text']
                    for s in scope.current(c, 'submission', round_=scope.round)
                    if s['content']['learner_id'] == link['learner_id']
                }
            )
            questions = []
            for no, q in sorted(scope.questions(c).items()):  # an edited question keeps its place
                content = q['content']
                questions.append(
                    {
                        'no': no,
                        'stem': content['stem'],
                        'type': content['type'],
                        'options': content.get('options', []),
                        'text': own.get(no, ''),
                        'version': question_version(content),
                    }
                )
            return {
                'mode': 'class' if link['is_class'] else 'personal',
                'title': p['title'],
                'learner': '' if link['is_class'] else link['learner_alias'],
                'allow_unlisted': link['allow_unlisted'],
                'has_questions': bool(questions),
                'questions': questions,
            }

    def submit_student_paper(self, token, photos=(), learner='', note=''):
        """Whole-paper photo upload: decoupled from per-question forms and works even before 02 confirms questions."""
        if not photos:
            raise ValueError('请拍摄或选择至少 1 张试卷照片')
        if len(photos) > 8:
            raise ValueError('一次最多上传 8 张试卷照片')
        note = (note or '').strip()[:300]
        with self.store.read() as c:
            link, scope = self._student_link(c, token)
            if link['is_class']:
                alias = (learner or '').strip()
                if not alias:
                    raise ValueError('请先填写你的学生代号')
                if len(alias) > 40:
                    raise ValueError('学生代号过长')
                if not link['allow_unlisted'] and alias not in scope.roster(c):
                    raise ValueError(f'名单中没有代号「{alias}」，请核对后重新输入')
        prepared = [images.prepare(data) for data in photos]
        with self.store.tx() as c:
            link, scope = self._student_link(c, token)
            if link['is_class']:
                alias = (learner or '').strip()
                if not alias:
                    raise ValueError('请先填写你的学生代号')
                if len(alias) > 40:
                    raise ValueError('学生代号过长')
                learner_id = scope.roster(c).get(alias)
                if not learner_id:
                    if not link['allow_unlisted']:
                        raise ValueError(f'名单中没有代号「{alias}」，请核对后重新输入')
                    learner_id = scope.add_learner(c, alias)
            else:
                learner_id, alias = link['learner_id'], link['learner_alias']
            names = []
            for name, raw in prepared:
                images.store(name, raw, self._image_root())
                names.append(name)
            c.execute(
                "DELETE FROM student_papers WHERE project_id=? AND assignment_id=? AND round=? AND learner_id=? AND status='received'",
                (scope.project_id, scope.assignment_id, scope.round, learner_id),
            )
            paper_id = new_id('pap')
            c.execute(
                'INSERT INTO student_papers(id,project_id,assignment_id,round,learner_id,learner_alias,photos,note,status,created_at) '
                'VALUES(?,?,?,?,?,?,?,?,?,?)',
                (
                    paper_id,
                    scope.project_id,
                    scope.assignment_id,
                    scope.round,
                    learner_id,
                    alias,
                    dump(names),
                    note,
                    'received',
                    time.time(),
                ),
            )
            event(
                c,
                scope.project_id,
                'student_paper_submitted',
                {'learner': alias, 'photos': len(names), 'paper_id': paper_id},
            )
            return {'submitted': True, 'paper_id': paper_id, 'learner': alias, 'photos': len(names)}

    def student_papers(self, pid, round_=1, assignment_id=None):
        with self.store.read() as c:
            scope = self.scope(c, pid, round_, assignment_id)
            rows = c.execute(
                'SELECT * FROM student_papers WHERE project_id=? AND assignment_id=? AND round=? ORDER BY created_at DESC',
                (scope.project_id, scope.assignment_id, scope.round),
            ).fetchall()
            out = []
            for r in rows:
                d = dict(r)
                d['photos'] = json.loads(d['photos'] or '[]')
                out.append(d)
            return out

    def submit_student_answer(self, token, question_no, text='', photos=(), learner='', version=''):
        text = text.strip()
        if len(text) > 20000 or len(photos) > 8:
            raise ValueError('作答最多 20000 字，每题最多 8 张照片')
        if not text and not photos:
            raise ValueError('请填写作答或上传照片')
        # Validate the capability before doing image processing or writing files.
        with self.store.read() as c:
            link, scope = self._student_link(c, token)
            if link['is_class']:
                alias = (learner or '').strip()
                if not alias:
                    raise ValueError('请先填写你的学生代号')
                if len(alias) > 40:
                    raise ValueError('学生代号过长')
                if not link['allow_unlisted'] and alias not in scope.roster(c):
                    raise ValueError(f'名单中没有代号「{alias}」，请核对后重新输入')
        prepared = [images.prepare(data) for data in photos]
        with self.store.tx() as c:
            link, scope = self._student_link(c, token)
            if link['is_class']:
                alias = (learner or '').strip()
                if not alias:
                    raise ValueError('请先填写你的学生代号')
                if len(alias) > 40:
                    raise ValueError('学生代号过长')
                learner_id = scope.roster(c).get(alias)
                if not learner_id:
                    if not link['allow_unlisted']:
                        raise ValueError(f'名单中没有代号「{alias}」，请核对后重新输入')
                    learner_id = scope.add_learner(c, alias)
            else:
                learner_id, alias = link['learner_id'], link['learner_alias']
            q = scope.questions(c).get(question_no)
            if q is None:
                raise ValueError('本次练习中没有这道题')
            if version and version != question_version(q['content']):
                # A class link is not pinned: the student may be looking at an older text of this question.
                raise Conflict('老师刚刚修改了这道题，这次没有提交，请核对后重新提交')
            names = []
            for name, raw in prepared:
                images.store(name, raw, self._image_root())
                names.append(name)
            # Repeated identical submits are idempotent, including a retry after a lost response.
            content = {
                'learner_id': learner_id,
                'learner_alias': alias,
                'question_lineage': q['lineage_id'],
                'question_no': question_no,
                'text': text,
                'photos': names,
                'needs_transcription': bool(names and not text),
            }
            lineage = scope.submission_lineage(c, learner_id, q['lineage_id'])
            if lineage:
                previous = A.confirmed_in_lineage(c, lineage)
                if previous and previous['content'] == content:
                    return {'submitted': True, 'needs_teacher_check': content['needs_transcription']}
            A.create(
                c,
                scope.project_id,
                'submission',
                content,
                origin='imported',
                refs=[(q['id'], 'question')],
                status='confirmed',
                created_by='student',
                round_=scope.round,
                lineage_id=lineage,
                change_kind='substantive',
                assignment_id=scope.assignment_id,
            )
            event(
                c,
                scope.project_id,
                'student_answer_submitted',
                {'learner': alias, 'question_no': question_no},
            )
            return {'submitted': True, 'needs_teacher_check': content['needs_transcription']}
