"""Teacher feedback regressions: corrections, count plans, OCR and isolated student submissions."""

import io
import json
import random

import pytest
from edu_fake import FakeLLM
from fastapi.testclient import TestClient
from PIL import Image
from test_edu_lessons import GOOD, MISSED, course, planned_with_question
from test_edu_workflow import HANDLERS, question

from edu_app.api import create_app
from edu_core.config import load_settings
from edu_core.llm import parse_json
from edu_core.storage import Store
from edu_core.workflow import Conflict, Workspace


@pytest.fixture
def workspace(tmp_path):
    settings = load_settings(db=str(tmp_path / 'edu.sqlite'), audit_rate=0, ab_rate=0, concurrency=2)
    return Workspace(Store(settings.db), FakeLLM(dict(HANDLERS)), settings, rng=random.Random(1))


def picture():
    out = io.BytesIO()
    Image.new('RGB', (40, 50), 'white').save(out, format='PNG')
    return out.getvalue()


def test_teacher_can_override_auto_confirmed_and_already_overridden_grading(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    ws.import_submissions(pid, f'甲,1,{GOOD}')
    ws.grade_round(pid)
    ws.confirm_gradings(pid)
    [g] = ws.gradings(pid)
    assert g['status'] == 'confirmed' and not ws.review_queue(pid)
    first = ws.override(g['id'], [{'id': 'P1', 'score': 0}], note='老师第一次核对')
    second = ws.override(first['id'], [{'id': 'P1', 'score': 1}], note='老师再次核对')
    assert second['content']['teacher_note'] == '老师再次核对'
    assert second['version'] == g['version'] + 2
    assert ws.artifact(g['id'])['status'] == 'superseded'


def test_correcting_answer_preserves_photos_and_invalidates_old_grading(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    ws.import_submissions(pid, f'甲,1,{GOOD}')
    ws.grade_round(pid)
    [sub] = ws.submissions(pid)
    updated = ws.edit(sub['id'], {**sub['content'], 'text': MISSED})
    ws.confirm(updated['id'])
    assert ws.submissions(pid)[0]['content']['text'] == MISSED
    assert ws.artifact(sub['id'])['content']['text'] == GOOD
    assert any(m['type'] == 'grading' for m in ws.stale(pid))
    assert ws.grade_round(pid)['graded'] == 1


def test_blueprint_batches_large_counts_and_binds_to_requested_objective(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))

    def make_questions(_role, payload):
        return {'questions': [question(f'解对数不等式（本批第{i}题）') for i in range(payload['每个目标出题数'])]}

    ws.llm.handlers['generate_questions'] = make_questions
    goal = ws.coverage(pid)['objectives'][0]['id']
    start = len(ws.llm.calls)
    result = ws.generate_questions(pid, blueprint=[{'objective_id': goal, 'type': 'calculation', 'count': 12}])
    generated = result['candidates'][0]['questions']
    calls = [x['user'] for x in ws.llm.calls[start:] if x['task'] == 'generate_questions']
    assert sorted(x['每个目标出题数'] for x in calls) == [2, 5, 5]
    assert len(generated) == 12
    assert all(q['content']['objective_ids'] == [goal] for q in generated)
    with pytest.raises(ValueError, match='目标或题型'):
        ws.generate_questions(pid, blueprint=[{'objective_id': 'other-course', 'type': 'calculation', 'count': 2}])
    with pytest.raises(ValueError, match='最多生成 60'):
        ws.generate_questions(
            pid,
            blueprint=[
                {'objective_id': goal, 'type': t, 'count': 20}
                for t in ('calculation', 'single_choice', 'short_answer', 'fill_blank')
            ],
        )


def test_material_ocr_is_only_a_draft_until_teacher_adds_it(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    ws.llm.handlers['transcribe_material'] = lambda r, p: {'text': '手写教案：先检查定义域', 'note': '请核对公式'}
    before = ws.overview(pid)['materials']
    client = TestClient(create_app(ws))
    result = client.post(
        f'/api/projects/{pid}/materials/transcribe', files={'file': ('教案.png', picture(), 'image/png')}
    )
    assert result.status_code == 200 and result.json()['text'].startswith('手写教案')
    assert ws.overview(pid)['materials'] == before
    assert ws.llm.last('transcribe_material')['user']['_images'] == 1
    assert (
        client.post(
            f'/api/projects/{pid}/materials', json={'text': result.json()['text'], 'filename': '教案'}
        ).status_code
        == 200
    )
    assert ws.overview(pid)['materials'] == before + 1


def test_student_links_expose_only_own_work_and_can_be_revoked(workspace):
    ws = workspace
    pid, _q = planned_with_question(ws, course(ws))
    links = ws.create_student_links(pid)
    a, b = links
    ws.submit_student_answer(a['token'], 1, GOOD)
    exposed = ws.student_exercise(a['token'])
    assert exposed['questions'][0]['text'] == GOOD
    assert ws.student_exercise(b['token'])['questions'][0]['text'] == ''
    assert not {'reference', 'rubric', 'answer_key', 'accepted'} & exposed['questions'][0].keys()
    with pytest.raises(ValueError):
        ws.submit_student_answer(a['token'], 999, '不能提交别的题')
    ws.submit_student_answer(a['token'], 1, GOOD)
    assert ws.submissions(pid)[0]['version'] == 1  # retries do not create duplicate versions
    ws.revoke_student_links(pid)
    with pytest.raises(KeyError):
        ws.student_exercise(a['token'])


def test_student_photo_waits_for_teacher_and_text_correction_enables_grading(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    link = ws.create_student_links(pid)[0]
    result = ws.submit_student_answer(link['token'], 1, photos=[picture()])
    assert result['needs_teacher_check']
    assert ws.grade_round(pid)['graded'] == 0
    [sub] = ws.submissions(pid)
    edit = ws.edit(sub['id'], {**sub['content'], 'text': GOOD, 'needs_transcription': False})
    ws.confirm(edit['id'])
    assert ws.grade_round(pid)['graded'] == 1
    assert ws.submissions(pid)[0]['content']['photos']


def test_student_api_works_without_teacher_login_and_never_grants_teacher_access(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    link = ws.create_student_links(pid)[0]
    object.__setattr__(ws.settings, 'auth', True)
    client = TestClient(create_app(ws))
    headers = {'Authorization': 'Bearer ' + link['token']}
    assert client.get('/student/').status_code == 200
    assert client.get('/student/api/exercise', headers=headers).status_code == 200
    assert client.get('/student/api/exercise').status_code == 401
    assert client.get(f'/api/projects/{pid}/submissions', headers=headers).status_code == 401
    result = client.post('/student/api/submit', data={'question_no': 1, 'text': GOOD}, headers=headers)
    assert result.status_code == 200 and result.json()['submitted']
    assert (
        client.post('/student/api/submit', data={'question_no': 999, 'text': GOOD}, headers=headers).status_code == 400
    )


def test_student_link_stops_when_question_changes(workspace):
    ws = workspace
    pid, q = planned_with_question(ws, course(ws))
    link = ws.create_student_links(pid)[0]
    updated = ws.edit(q['id'], {**q['content'], 'stem': '已更换的新题'})
    ws.confirm(updated['id'])
    with pytest.raises(Conflict, match='题目已更新'):
        ws.submit_student_answer(link['token'], 1, GOOD)


def test_ocr_json_tolerates_literal_linebreak_but_rejects_broken_structure():
    assert parse_json('{"text":"第一行\n第二行"}') == {'text': '第一行\n第二行'}
    with pytest.raises(json.JSONDecodeError):
        parse_json('{"text":')


def test_blueprint_cannot_generate_a_type_the_teacher_unchecked(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    goal = ws.coverage(pid)['objectives'][0]['id']
    with pytest.raises(ValueError, match='勾选'):
        ws.generate_questions(
            pid, types=['single_choice'], blueprint=[{'objective_id': goal, 'type': 'calculation', 'count': 2}]
        )


def test_type_counts_distribute_totals_across_inferred_objectives(workspace):
    ws = workspace
    pid = ws.create_project('对数函数练习', '数学', knowledge_module='对数函数')['id']
    ws.llm.handlers['infer_objectives'] = lambda r, p: {
        'objectives': [
            {'text': '目标一', 'success_criterion': '写出关键步骤'},
            {'text': '目标二', 'success_criterion': '写出关键步骤'},
            {'text': '目标三', 'success_criterion': '写出关键步骤'},
        ]
    }
    ws.llm.handlers['generate_questions'] = lambda r, p: {
        'questions': [
            {
                **question(f'第 {i} 题'),
                'type': 'single_choice' if 'single_choice' in p['允许题型'][0] else 'calculation',
                'options': ['A', 'B', 'C', 'D'] if 'single_choice' in p['允许题型'][0] else [],
                'answer_key': 'A' if 'single_choice' in p['允许题型'][0] else '',
            }
            for i in range(p['每个目标出题数'])
        ]
    }
    out = ws.generate_questions(
        pid,
        types=['single_choice', 'calculation'],
        type_counts=[{'type': 'single_choice', 'count': 4}, {'type': 'calculation', 'count': 2}],
        ab=False,
    )
    questions = out['candidates'][0]['questions']
    assert len(questions) == 6  # exact total: 4 single_choice + 2 calculation
    assert sum(1 for q in questions if q['content']['type'] == 'single_choice') == 4
    assert sum(1 for q in questions if q['content']['type'] == 'calculation') == 2
    per_goal = {}
    for q in questions:
        gid = q['content']['objective_ids'][0]
        per_goal[gid] = per_goal.get(gid, 0) + 1
    assert sorted(per_goal.values()) == [2, 2, 2]  # staggered evenly across all three objectives


def test_type_counts_validate_modes_types_and_the_total(workspace):
    ws = workspace
    pid = ws.create_project('对数函数练习', '数学', knowledge_module='对数函数')['id']
    with pytest.raises(ValueError, match='只能选择一种'):
        ws.generate_questions(
            pid,
            types=['calculation'],
            blueprint=[{'objective_id': 'x', 'type': 'calculation', 'count': 1}],
            type_counts=[{'type': 'calculation', 'count': 1}],
        )
    with pytest.raises(ValueError, match='勾选'):
        ws.generate_questions(pid, types=['calculation'], type_counts=[{'type': 'single_choice', 'count': 1}])

    capped = ws.create_project('对数函数练习二', '数学', knowledge_module='对数函数')['id']
    ws.llm.handlers['infer_objectives'] = lambda r, p: {
        'objectives': [{'text': f'目标 {i}', 'success_criterion': ''} for i in range(4)]
    }
    with pytest.raises(ValueError, match='最多生成 60'):
        ws.generate_questions(
            capped,
            types=['single_choice', 'calculation'],
            type_counts=[{'type': 'single_choice', 'count': 40}, {'type': 'calculation', 'count': 25}],
        )


def test_class_link_submits_by_alias_without_leaking_others(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    ws.add_learners(pid, ['S01', 'S02'])
    link = ws.create_class_link(pid, allow_unlisted=False)
    ex = ws.student_exercise(link['token'])
    assert ex['mode'] == 'class' and ex['learner'] == ''
    assert all(q['text'] == '' for q in ex['questions'])

    with pytest.raises(ValueError, match='代号'):
        ws.submit_student_answer(link['token'], 1, text='答案', learner='')
    with pytest.raises(ValueError, match='名单中没有'):
        ws.submit_student_answer(link['token'], 1, text='答案', learner='S99')

    res = ws.submit_student_answer(link['token'], 1, text='S01 的解答', learner='S01')
    assert res['submitted'] is True
    # Another student opening the same class link must never see S01's text.
    ex2 = ws.student_exercise(link['token'])
    assert all(q['text'] == '' for q in ex2['questions'])

    open_link = ws.create_class_link(pid, allow_unlisted=True)
    res2 = ws.submit_student_answer(open_link['token'], 1, text='S99 的解答', learner='S99')
    assert res2['submitted'] is True
    assert {s['content']['learner_alias'] for s in ws.submissions(pid)} == {'S01', 'S99'}


def test_import_submissions_supports_wide_table_and_bom(workspace):
    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    ws.add_learners(pid, ['S01', 'S02'])
    wide_csv = '\ufeff学生,第1题\nS01,定义域 x>1\nS02,x>0\n'
    res = ws.import_submissions(pid, wide_csv, round_=1)
    assert (res['created'], res['unmatched_learners'], res['problems'], res['added_learners']) == (2, [], [], [])
    assert {s['content']['learner_alias']: s['content']['text'] for s in ws.submissions(pid)} == {
        'S01': '定义域 x>1',
        'S02': 'x>0',
    }
    # Headerless long table with numeric answer stays long format
    long_csv = 'S01,1,2\n'
    res2 = ws.import_submissions(pid, long_csv, round_=1)
    assert (res2['created'], res2['unmatched_learners'], res2['problems'], res2['replaced']) == (1, [], [], 1)
    assert {s['content']['learner_alias']: s['content']['text'] for s in ws.submissions(pid)}['S01'] == '2'


def test_batch_photo_transcribe_and_import(workspace):
    import io
    from PIL import Image

    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    ws.add_learners(pid, ['S01', 'S02'])
    ws.llm.handlers['transcribe'] = lambda r, p: {
        'answers': [{'question_no': 1, 'text': '手写作答 x>1', 'uncertain': False, 'note': ''}],
        'note': '',
    }

    def tiny_jpg(color):
        buf = io.BytesIO()
        Image.new('RGB', (40, 40), color).save(buf, format='JPEG')
        return buf.getvalue()

    batch = ws.transcribe_batch(
        pid, [('p1.jpg', tiny_jpg('white')), ('p2.jpg', tiny_jpg('gray'))], pages_per_student=1
    )
    assert batch['total_papers'] == 2 and batch['need_check'] == 0
    assert [it['learner'] for it in batch['items']] == ['S01', 'S02']
    imp = ws.import_photo_batch(pid, batch['items'])
    assert imp['imported_students'] == 2 and imp['created'] == 2 and not imp['errors']


def test_qr_svg_generates_valid_svg():
    from edu_core.qr import qr_svg

    svg = qr_svg('http://127.0.0.1:7870/student/#test_token_1234567890_abcdefghij')
    assert svg.startswith('<svg ') and svg.endswith('</svg>') and '<path ' in svg


def test_allocate_type_counts_matches_objective_verbs():
    from edu_core.workflow.questions import allocate_type_counts

    objs = [
        {'content': {'text': '指出叙述人称和视角类型，说明其作用', 'success_criterion': ''}},
        {'content': {'text': '结合小说选段，分点书面分析表达技巧与原文依据', 'success_criterion': ''}},
        {'content': {'text': '对照要求修改同伴的一段分析，补入原文依据', 'success_criterion': ''}},
    ]
    targets = allocate_type_counts(objs, [('single_choice', 3), ('short_answer', 2), ('material_analysis', 1)])
    by_type = {}
    per_obj = {}
    for idx, qtype, num in targets:
        by_type.setdefault(qtype, {})[idx] = num
        per_obj[idx] = per_obj.get(idx, 0) + num
    assert by_type['material_analysis'] == {1: 1}  # goes to objective 2 (选段/分点/书面分析)
    assert sum(by_type['short_answer'].values()) == 2
    assert sum(by_type['single_choice'].values()) == 3
    assert per_obj == {0: 2, 1: 2, 2: 2}  # balanced across all 3 objectives


def test_decoupled_whole_paper_collection_before_questions_exist(workspace):
    import io
    from PIL import Image

    ws = workspace
    pid = ws.create_project('期中试卷批改', '数学', knowledge_module='函数')['id']
    # Step 1: Generate class link BEFORE any questions exist in 02!
    link = ws.create_class_link(pid, allow_unlisted=True)
    ex = ws.student_exercise(link['token'])
    assert ex['mode'] == 'class' and ex['has_questions'] is False and ex['questions'] == []

    # Step 2: Student uploads whole-paper photos
    buf = io.BytesIO()
    Image.new('RGB', (40, 40), 'white').save(buf, format='JPEG')
    sub = ws.submit_student_paper(link['token'], [buf.getvalue()], learner='S01', note='正反两面')
    assert sub['submitted'] is True and sub['photos'] == 1
    papers = ws.student_papers(pid)
    assert len(papers) == 1 and papers[0]['status'] == 'received' and papers[0]['learner_alias'] == 'S01'

    # Step 3: Transcribing before questions exist fails cleanly
    with pytest.raises(Exception, match='还没有已确认的题目'):
        ws.transcribe_student_papers(pid)

    # Step 4: Teacher later confirms a question in 02; existing class link STILL works and now shows questions
    q = ws.create_question(
        pid,
        {'type': 'calculation', 'stem': '求解 x+1=2', 'reference': 'x=1'},
        {'points': [{'id': 'P1', 'description': '解对', 'score': 5}]},
    )
    ws.confirm(q['id'])
    ex2 = ws.student_exercise(link['token'])
    assert ex2['has_questions'] is True and len(ex2['questions']) == 1

    # Step 5: Teacher transcribes received whole papers and imports into submissions
    ws.llm.handlers['transcribe'] = lambda r, p: {
        'answers': [{'question_no': 1, 'text': 'x=1', 'uncertain': False, 'note': ''}],
        'note': '',
    }
    batch = ws.transcribe_student_papers(pid)
    assert batch['total_papers'] == 1 and batch['items'][0]['paper_id'] == papers[0]['id']
    imp = ws.import_photo_batch(pid, batch['items'])
    assert imp['imported_students'] == 1 and imp['created'] == 1
    assert ws.student_papers(pid)[0]['status'] == 'imported'


def test_batch_photo_detects_student_name_from_header(workspace):
    import io
    from PIL import Image

    ws = workspace
    pid, _ = planned_with_question(ws, course(ws))
    ws.add_learners(pid, ['张三', '李四'])
    seen = iter(['姓名：李四', '王五'])
    ws.llm.handlers['transcribe'] = lambda r, p: {
        'detected_learner': next(seen),
        'answers': [{'question_no': 1, 'text': 'x>1', 'uncertain': False, 'note': ''}],
        'note': '',
    }

    def tiny_jpg(color):
        buf = io.BytesIO()
        Image.new('RGB', (40, 40), color).save(buf, format='JPEG')
        return buf.getvalue()

    batch = ws.transcribe_batch(pid, [('a.jpg', tiny_jpg('white')), ('b.jpg', tiny_jpg('gray'))], pages_per_student=1)
    assert [it['learner'] for it in batch['items']] == ['李四', '王五']
    assert all(it['learner_source'] == 'detected' for it in batch['items'])


def test_transcribe_paper_files_and_chinese_422(workspace):
    import io
    from PIL import Image
    from fastapi.testclient import TestClient
    from edu_app.api import create_app

    ws = workspace
    pid = ws.create_project('导入试卷测试', '数学')['id']
    ws.llm.handlers['transcribe_material'] = lambda r, p: {'text': '1. 求解 x+1=2\n答案：x=1', 'note': ''}
    buf = io.BytesIO()
    Image.new('RGB', (40, 40), 'white').save(buf, format='JPEG')
    res = ws.transcribe_paper_files(pid, [('exam.jpg', buf.getvalue())])
    assert res['pages'] == 1 and 'x+1=2' in res['text']

    client = TestClient(create_app(ws))
    bad = client.post(f'/api/projects/{pid}/import-paper', json={'text': ''})
    assert bad.status_code == 422
    assert '请填写必填内容' in bad.json()['detail']


def test_material_upload_scanned_pdf_falls_back_to_ocr(workspace):
    import io
    from PIL import Image
    from fastapi.testclient import TestClient
    from edu_app.api import create_app

    ws = workspace
    pid = ws.create_project('扫描材料测试', '语文')['id']
    ws.llm.handlers['transcribe_material'] = lambda r, p: {'text': '《沁园春·长沙》教案要点', 'note': '请核对第二段'}
    pdf_buf = io.BytesIO()
    Image.new('RGB', (120, 160), 'white').save(pdf_buf, format='PDF')
    client = TestClient(create_app(ws))
    r = client.post(
        f'/api/projects/{pid}/materials/upload',
        files={'file': ('scanned_handout.pdf', pdf_buf.getvalue(), 'application/pdf')},
    )
    assert r.status_code == 200
    body = r.json()
    assert body['needs_review'] is True and body['ocr'] is True
    assert body['pages'] == 1
    assert '沁园春' in body['text']
