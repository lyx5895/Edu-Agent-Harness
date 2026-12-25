"""Problems first found in coursemaker-tw that this workspace shared: option text as the answer key, a question edited
while a student is answering it, a blank CSV cell over work already in, and a self-check that could not see the key."""

import pytest
from edu_fake import FakeLLM
from fastapi.testclient import TestClient
from test_edu_workflow import HANDLERS

from edu_app.api import create_app
from edu_core import grading, tools
from edu_core.config import load_settings
from edu_core.storage import Store
from edu_core.workflow import Conflict, Workspace
from edu_core.workflow.common import usable_drafts
from edu_core.workflow.schemas import QuestionDraft


@pytest.fixture
def ws(tmp_path):
    settings = load_settings(db=str(tmp_path / 'edu.sqlite'), audit_rate=0.0, ab_rate=0.0, concurrency=2)
    return Workspace(Store(settings.db), FakeLLM(dict(HANDLERS)), settings)


def _choice(ws, n=1, confirm=True, **kw):
    pid = ws.create_project('测试', 'math')['id']
    for i in range(n):
        body = {'type': 'single_choice', 'stem': f'{i + 2}+2=?', 'options': ['3', '4', '5'], 'answer_key': 'B', **kw}
        ws.create_question(pid, body, {'points': [{'id': 'P1', 'description': '选对', 'score': 2}]})
    if confirm:
        for q in ws.questions(pid):
            ws.confirm(q['id'])
    return pid


def _first(ws, pid):
    return next(q for q in ws.questions(pid) if q['content']['no'] == 1)


def _total(ws, pid, alias):
    [g] = [g for g in ws.gradings(pid) if g['content']['learner_alias'] == alias]
    return sum(p['score'] for p in g['content']['points'])


def test_option_text_as_the_key_is_saved_as_its_letter(ws):
    pid = _choice(ws)
    edited = ws.edit(_first(ws, pid)['id'], {'answer_key': '4'})
    assert edited['content']['answer_key'] == 'B'
    ws.confirm(edited['id'])
    ws.import_submissions(pid, '学生,第1题\n甲,4\n乙,B\n丙,A', add_missing=True)
    ws.grade_round(pid)
    assert [_total(ws, pid, x) for x in '甲乙丙'] == [2, 2, 0]


@pytest.mark.parametrize('change', [{'answer_key': '9'}, {'answer_key': 'D'}, {'answer_key': 'AB'}])
def test_a_key_that_matches_no_option_is_refused(ws, change):
    pid = _choice(ws)
    with pytest.raises(ValueError):
        ws.edit(_first(ws, pid)['id'], change)


@pytest.mark.parametrize('options', [['3', '4', '5'], ['A. 3', 'B. 4', 'C. 5']])
@pytest.mark.parametrize('answer,right', [('4', True), ('B', True), ('B. 4', True), ('3', False), ('A', False)])
def test_older_questions_with_option_text_as_key_grade_correctly(options, answer, right):
    assert grading._keyed({'type': 'single_choice', 'options': options, 'answer_key': '4'}, answer) is right


def test_labels_are_only_stripped_when_every_option_has_its_own():
    assert tools.strip_option_labels(['A、B 两点之间', 'C 点']) == ['A、B 两点之间', 'C 点']


def test_a_draft_whose_key_is_option_text_is_kept():
    d = QuestionDraft(type='single_choice', stem='2+2=?', options=['3', '4'], answer_key='4', accepted=[], reference='',
                      objective_index=0, target_pattern_index=-1, points=[])
    [kept], dropped = usable_drafts([d], {'single_choice'})
    assert kept.answer_key == 'B' and not dropped


def test_a_question_edited_while_a_student_answers_is_not_accepted_silently(ws):
    pid = _choice(ws, n=2)
    token = ws.create_class_link(pid, allow_unlisted=True)['token']
    opened = {q['no']: q for q in ws.student_exercise(token)['questions']}
    q = ws.edit(_first(ws, pid)['id'], {'options': ['4', '3', '5'], 'answer_key': 'A'})
    ws.confirm(q['id'])
    api = TestClient(create_app(ws))
    head = {'Authorization': f'Bearer {token}'}

    def send(no, version):
        data = {'question_no': no, 'text': 'B', 'learner': '小张', 'version': version}
        return api.post('/student/api/submit', data=data, headers=head)

    assert send(1, opened[1]['version']).status_code == 409
    assert send(2, opened[2]['version']).status_code == 200  # the other question did not change
    now = ws.student_exercise(token)['questions'][0]
    assert now['options'] == ['4', '3', '5'] and send(1, now['version']).status_code == 200
    with pytest.raises(Conflict):
        ws.submit_student_answer(token, 1, 'B', learner='小张', version='old')


def test_a_blank_cell_does_not_erase_an_answer_already_in(ws):
    pid = _choice(ws, n=2)
    ws.import_submissions(pid, '学生,第1题,第2题\n甲,B,B', add_missing=True)
    out = ws.import_submissions(pid, '学生,第1题,第2题\n甲,,A')
    assert out['kept'] == ['甲第 1 题'] and out['created'] == 1 and out['blank'] == 0
    assert {s['content']['question_no']: s['content']['text'] for s in ws.submissions(pid)} == {1: 'B', 2: 'A'}


def test_the_self_check_shows_the_key_to_the_comparing_model(ws):
    from test_edu_workflow import question

    crs = ws.create_course('高一数学', '数学')
    pid = ws.start_task(crs['id'], 'practice', knowledge_module='对数函数')['project']['id']
    ws.llm.handlers['generate_questions'] = lambda r, p: {
        'questions': [{**question('定义域是____'), 'type': 'fill_blank', 'answer_key': '大于一的实数', 'accepted': ['x>1'], 'reference': ''}]
    }
    ws.generate_questions(pid, types=['fill_blank'], count=1, ab=False)
    sent = ws.llm.last('self_check_compare')['user']['参考答案']
    assert '大于一的实数' in sent and 'x>1' in sent
