"""生成：每个课时走一遍真实流程（写教案 → 确认 → 按目标出题，含系统自带的审题、自检和自动重写）。

usage: python -m bench.geneval.run OUT.jsonl RUNS MODEL [MODEL ...] [--cases id1,id2] [--workers N]

MODEL 替换 generator 角色（教案和出题共用）；reviewer 等其他角色保持默认，和线上一致。
每次运行用独立的临时数据库；密钥用评测专用的 EDU_LLM_API_KEY_EVAL（见 keys.py），不用线上的 EDU_LLM_API_KEY。
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import random
import sqlite3
import tempfile
import threading
import time
import traceback
from pathlib import Path

from edu_core.config import load_settings
from edu_core.llm import Gateway
from edu_core.storage import Store
from edu_core.workflow import Workspace

from .keys import eval_api_key

HERE = Path(__file__).parent
CASES = HERE / 'cases.jsonl'


def load_cases(only=None):
    cases = [json.loads(line) for line in CASES.open(encoding='utf-8') if line.strip()]
    return [c for c in cases if not only or c['id'] in only]


def _usage(db):
    """Tokens and seconds per task, from the generations the run recorded."""
    out = {}
    con = sqlite3.connect(db)
    for task, usage, lat, model in con.execute('SELECT task, usage, latency_ms, model_returned FROM generations'):
        u = json.loads(usage or '{}')
        t = out.setdefault(task, {'calls': 0, 'prompt': 0, 'completion': 0, 'secs': 0.0, 'models': set()})
        t['calls'] += 1
        t['prompt'] += int(u.get('prompt_tokens') or u.get('input_tokens') or 0)
        t['completion'] += int(u.get('completion_tokens') or u.get('output_tokens') or 0)
        t['secs'] += (lat or 0) / 1000
        t['models'].add(model or '')
    con.close()
    return {k: {**v, 'models': sorted(v['models']), 'secs': round(v['secs'], 1)} for k, v in out.items()}


def run_one(case, model, rep):
    rec = {'case': case['id'], 'subject': case['subject'], 'model': model, 'rep': rep, 'ok': False}
    with tempfile.TemporaryDirectory() as tmp:
        db = str(Path(tmp) / 'edu.sqlite')
        settings = load_settings(db=db, audit_rate=0, ab_rate=0, background_checks=False, api_key=eval_api_key())
        models = {**settings.models, 'generator': model}
        llm = Gateway(settings.base_url, settings.api_key, models, timeout=settings.timeout, max_tokens=settings.max_tokens)
        ws = Workspace(Store(db), llm, settings, rng=random.Random(rep))
        try:
            crs = ws.setup_course(f"{case['grade']}{case['subject']}", case['subject'], grade=case['grade'], class_name='评测班')
            cid = crs['course']['id'] if 'course' in crs else crs['id']
            pid = ws.new_lesson(cid, case['knowledge_module'], case['lesson'])['project']['id']
            ws.update_project(
                pid, learner_profile=case['learner_profile'], lesson_scope=case['lesson_scope'], notes=case.get('notes', '')
            )
            if case.get('material'):
                ws.add_material(pid, case['material'], filename='教材摘录')
            t = time.time()
            plan = ws.draft_lesson_plan(pid)['lesson_plan']
            rec['plan_secs'] = round(time.time() - t, 1)
            rec['plan'] = plan['content']
            ws.confirm(plan['id'])
            spec = case['questions']
            t = time.time()
            res = ws.generate_questions(
                pid, types=spec['types'], count=spec['count'], difficulty=spec['difficulty'], ab=False
            )
            rec['questions_secs'] = round(time.time() - t, 1)
            rec['generation_note'] = res.get('ab_note', '')
            rec['dropped'] = [x for cand in res.get('candidates', []) for x in cand.get('dropped', [])]
            qs = [q for q in ws.questions(pid) if q['status'] != 'superseded']
            rec['questions'] = [
                {'no': q['content'].get('no'), 'version': q['version'], 'content': q['content'],
                 'rubric': (q.get('rubric') or {}).get('content')}
                for q in sorted(qs, key=lambda q: q['content'].get('no') or 0)
            ]
            rec['ok'] = True
        except Exception as e:  # a failed run is a result too
            rec['error'] = f'{type(e).__name__}: {e}'[:500]
            rec['trace'] = traceback.format_exc()[-1500:]
        rec['usage'] = _usage(db)
    return rec


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('out')
    ap.add_argument('runs', type=int)
    ap.add_argument('models', nargs='+')
    ap.add_argument('--cases', default='')
    ap.add_argument('--workers', type=int, default=6)
    a = ap.parse_args()
    eval_api_key()  # 没配评测密钥时在开跑前就报错，而不是每个课时各失败一次
    cases = load_cases(set(a.cases.split(',')) if a.cases else None)
    done = set()
    out = Path(a.out)
    if out.exists():  # resume: skip what is already there
        for line in out.open(encoding='utf-8'):
            r = json.loads(line)
            if r.get('ok'):
                done.add((r['case'], r['model'], r['rep']))
    jobs = [(c, m, i) for i in range(a.runs) for m in a.models for c in cases if (c['id'], m, i) not in done]
    print(f'{len(jobs)} 个任务（已完成 {len(done)}）', flush=True)
    lock = threading.Lock()
    with cf.ThreadPoolExecutor(a.workers) as ex, out.open('a', encoding='utf-8') as sink:
        futs = {ex.submit(run_one, *j): j for j in jobs}
        for f in cf.as_completed(futs):
            r = f.result()
            with lock:
                sink.write(json.dumps(r, ensure_ascii=False) + '\n')
                sink.flush()
            print(r['model'], r['case'], r['rep'], 'OK' if r['ok'] else r.get('error'),
                  r.get('plan_secs'), r.get('questions_secs'), len(r.get('questions') or []), flush=True)


if __name__ == '__main__':
    main()
