"""Fixes from the teacher full-flow test (reports/teacher-testing/teacher-fullflow-2026-12-07)."""

import random

import pytest
from edu_fake import FakeLLM
from fastapi.testclient import TestClient
from test_edu_lessons import GOOD, course, planned_with_question
from test_edu_workflow import HANDLERS, THREE_PAPER, _imported

from edu_app.api import create_app
from edu_core import tools
from edu_core.config import load_settings
from edu_core.grading import _keyed
from edu_core.storage import Store
from edu_core.text import normalize_answer, normalize_signs
from edu_core.workflow import Conflict, Workspace
from edu_core.workflow.scope import Scope


@pytest.fixture
def ws(tmp_path):
    settings = load_settings(db=str(tmp_path / 'edu.sqlite'), audit_rate=0, ab_rate=0, concurrency=2)
    return Workspace(Store(settings.db), FakeLLM(dict(HANDLERS)), settings, rng=random.Random(1))


def _paper(ws):
    crs = ws.create_course('高一数学', '数学')
    pid = ws.start_task(crs['id'], 'grading')['project']['id']
    ws.llm.handlers['import_paper'] = lambda r, payload: _imported(['1', '2', '3'])
    ws.import_paper(pid, THREE_PAPER)
    return pid


def _by_no(ws, pid):
    return {q['content']['no']: q for q in ws.questions(pid) if q['status'] != 'superseded'}


# ---------- 删除题目 ----------


def test_deleting_a_draft_question_renumbers_the_later_drafts(ws):
    pid = _paper(ws)
    qs = _by_no(ws, pid)
    assert sorted(qs) == [1, 2, 3]
    out = ws.delete_question(qs[2]['id'])
    assert out == {'deleted': qs[2]['id'], 'no': 2, 'renumbered': True}
    left = _by_no(ws, pid)
    assert sorted(left) == [1, 2] and left[2]['lineage_id'] == qs[3]['lineage_id']
    # The next question added takes the next free number, not a duplicate.
    with ws.store.read() as c:
        assert ws._next_no(c, pid, 1) == 3


def test_a_confirmed_question_or_one_with_answers_cannot_be_deleted(ws):
    pid = _paper(ws)
    qs = _by_no(ws, pid)
    ws.confirm(qs[1]['id'])
    with pytest.raises(Conflict, match='已确认'):
        ws.delete_question(qs[1]['id'])
    # The last question has nothing after it to shift.
    out = ws.delete_question(qs[3]['id'])
    assert out['renumbered'] is False and sorted(_by_no(ws, pid)) == [1, 2]


def test_delete_question_api(ws):
    pid = _paper(ws)
    client = TestClient(create_app(ws))
    qid = _by_no(ws, pid)[1]['id']
    r = client.post(f'/api/questions/{qid}/delete')
    assert r.status_code == 200 and r.json()['renumbered'] is True
    assert sorted(_by_no(ws, pid)) == [1, 2]


# ---------- 作答导入 ----------


def test_wide_csv_blank_cells_become_unanswered_and_empty_rows_are_reported(ws):
    pid = _paper(ws)
    for q in ws.questions(pid):
        ws.confirm(q['id'])
    ws.add_learners(pid, ['S01', 'S02', 'S03'])
    res = ws.import_submissions(pid, '学生,第1题,第2题\nS01,x>1,x<9\nS02,x>1,\nS03,,\n', round_=1)
    assert res['created'] == 4 and res['blank'] == 1 and res['empty_rows'] == ['S03']
    subs = {(s['content']['learner_alias'], s['content']['question_no']): s['content'] for s in ws.submissions(pid)}
    assert subs[('S02', 2)].get('blank') is True and ('S03', 1) not in subs


def test_csv_names_with_spaces_or_full_width_match_the_roster(ws):
    pid, _ = planned_with_question(ws, course(ws))
    ws.add_learners(pid, ['张三', 'S01'])
    res = ws.import_submissions(pid, '学生,第1题\n张 三,x>1\nＳ０１,x>0\n', round_=1)
    assert res['created'] == 2 and res['unmatched_learners'] == [] and res['added_learners'] == []
    assert res['matched_names'] == {'张 三': '张三', 'Ｓ０１': 'S01'}
    assert {s['content']['learner_alias'] for s in ws.submissions(pid)} == {'张三', 'S01'}


def test_match_learner_refuses_ambiguous_keys():
    assert Scope.match_learner(['Ab', 'aB'], 'ab') is None
    assert Scope.match_learner(['Ab', 'aB'], 'aB') == 'aB'
    assert Scope.match_learner(['李 四'], '李四') == '李 四'


def test_reimporting_the_same_answers_is_skipped_and_a_change_is_counted(ws):
    pid, _ = planned_with_question(ws, course(ws))
    ws.add_learners(pid, ['S01'])
    ws.import_submissions(pid, '学生,第1题\nS01,x>1\n', round_=1)
    again = ws.import_submissions(pid, '学生,第1题\nS01,x>1\n', round_=1)
    assert (again['created'], again['unchanged'], again['replaced']) == (0, 1, 0)
    changed = ws.import_submissions(pid, '学生,第1题\nS01,x>2\n', round_=1)
    assert (changed['created'], changed['replaced'], changed['replaced_teacher_graded']) == (1, 1, 0)


def test_regrading_a_replaced_answer_that_the_teacher_graded_goes_back_to_review(ws):
    pid, _ = planned_with_question(ws, course(ws))
    ws.import_submissions(pid, f'甲,1,{GOOD}')
    ws.grade_round(pid)
    [g] = ws.gradings(pid)
    ws.override(g['id'], [{'id': 'P1', 'score': 0}], note='老师判定')
    res = ws.import_submissions(pid, '甲,1,新的作答')
    assert res['replaced'] == 1 and res['replaced_teacher_graded'] == 1
    ws.grade_round(pid)
    [now] = [x for x in ws.gradings(pid) if x['status'] != 'superseded']
    assert now['content']['needs_teacher'] is True
    assert 'teacher_override_superseded' in now['content']['risks']
    assert any(x['id'] == now['id'] for x in ws.review_queue(pid))


# ---------- 无模型批改 ----------


def test_grading_without_a_model_reports_which_answers_need_the_teacher(tmp_path):
    settings = load_settings(db=str(tmp_path / 'edu.sqlite'), audit_rate=0, ab_rate=0, concurrency=2)
    ws = Workspace(Store(settings.db), FakeLLM(dict(HANDLERS)), settings, rng=random.Random(1))
    pid, _ = planned_with_question(ws, course(ws))
    ws.import_submissions(pid, f'甲,1,{GOOD}')
    offline = Workspace(Store(settings.db), None, settings, rng=random.Random(1))
    out = offline.grade_round(pid)  # no ModelUnavailable for the whole round: each answer says why it waits
    assert out['graded'] == 0
    assert out['failed'] == [{'learner': '甲', 'question_no': 1, 'error': '未配置模型：这道题需要模型判分，请由老师直接判分'}]


# ---------- 负号 ----------


@pytest.mark.parametrize('raw', ['−3', '–3', '—3', '负3', '负 3', '﹣3'])
def test_minus_sign_variants_are_normalized(raw):
    assert normalize_signs(raw) == '-3'
    assert normalize_answer(raw) == normalize_answer('-3')


def test_quantities_and_fill_blank_keys_accept_unicode_minus():
    assert tools.quantities('−3')[0][0] == -3
    q = {'type': 'fill_blank', 'answer_key': '-3', 'accepted': []}
    assert _keyed(q, '−3') is True and _keyed(q, '负3') is True
    assert _keyed(q, '3') is None  # not equal: left to the model, never marked right


# ---------- 学生链接 ----------


def test_student_links_use_the_public_url_when_set(tmp_path):
    settings = load_settings(
        db=str(tmp_path / 'edu.sqlite'), audit_rate=0, ab_rate=0, concurrency=2, public_url='http://192.168.1.20:7870'
    )
    ws = Workspace(Store(settings.db), FakeLLM(dict(HANDLERS)), settings, rng=random.Random(1))
    pid, _ = planned_with_question(ws, course(ws))
    client = TestClient(create_app(ws))
    r = client.post(f'/api/projects/{pid}/student-class-link', json={'round': 1})
    assert r.json()['url'].startswith('http://192.168.1.20:7870/student/#')
    links = client.post(f'/api/projects/{pid}/student-links', json={'round': 1}).json()
    assert links and all(x['url'].startswith('http://192.168.1.20:7870/student/#') for x in links)
    meta = client.get('/api/meta').json()
    assert meta['student_access'] == {'allow_remote': False, 'public_url': 'http://192.168.1.20:7870'}
