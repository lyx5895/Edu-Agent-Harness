"""模型评分：独立解题核对参考答案 + 逐条“通过/不通过”评分表。

usage: python -m bench.geneval.judge GEN.jsonl SCORES.jsonl [--judge gpt-6-luna] [--solvers gemini-3.1-pro-preview,qwen3.8-max]

- 正确性：两个不同家族的模型各自独立解题，再由评委判断最终结论是否与参考答案一致。
  两个都不一致 → 参考答案很可能错（wrong）；一个不一致 → 存疑（suspect）。
- 评分表：每条只判通过/不通过并写一句理由（参考 L2-Bench / TutorBench 的做法，比 1–5 分更稳定，也方便和人工对比）。
- 难度只记录评委的判断，不计入通过率：直接让模型判难度并不可靠（见 README）。
评委和解题模型要避开被测的生成模型和系统自带的审题模型（claude-sonnet-5-5）所在的家族。
结果按内容哈希缓存在 SCORES.jsonl 旁的 cache 目录，重跑只补没算过的。
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import hashlib
import json
import threading
from collections import Counter
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from edu_core.config import load_settings
from edu_core.llm import Gateway
from edu_core.subjects import QUESTION_TYPES, pack
from edu_core.workflow.prompts import AGREE_SYSTEM
from edu_core.workflow.schemas import AgreeOutput

from .hard import plan_checks, question_checks
from .keys import eval_api_key
from .run import load_cases


class Check(BaseModel):
    ok: bool
    note: str = Field(max_length=200)  # 不通过时写一句理由；通过时可留空


class QuestionVerdict(BaseModel):
    unambiguous: Check  # 题意明确，只有一个正确答案（开放题：评分标准能区分对错）
    consistent: Check  # 条件充分、数据自洽、无知识性错误
    aligned: Check  # 考查的是所挂的教学目标
    in_scope: Check  # 不超出本课时内容与课标要求（老师明确要求拓展的除外）
    beyond_recall: Check  # 不是只靠背诵或套一次公式就能完成（要求“基础”的题此项自动通过）
    rubric_usable: Check  # 评分要点覆盖题目的每一问，分值合理，老师能据此给分
    clear: Check  # 表述规范、适合该年级学生阅读
    difficulty: Literal['基础', '中等', '较难']


class PlanVerdict(BaseModel):
    measurable: Check  # 目标写成学生可观察的行为，达成标准能从作答判断
    standard_level: Check  # 目标要求不高于课标用词，且围绕本课时内容
    specific: Check  # 重点、难点具体到本课内容并结合学生基础
    aligned: Check  # 活动服务于目标，每条目标都有收集学生表现的环节
    examples_correct: Check  # 例题与当堂检测的题目和答案正确、数据自洽
    feasible: Check  # 时间分配和活动做法在一节课内可执行
    no_errors: Check  # 无知识性错误，前后不矛盾
    follows_notes: Check  # 遵守老师说明（没有老师说明时自动通过）


class Solve(BaseModel):
    answer: str = Field(max_length=4000)
    final_answer: str = Field(max_length=300)


Q_SYSTEM = """你是高中{subject}教研组长，按评分表审核一道练习题。只根据输入判断。
逐项给出 ok（true/false）和 note：不通过时 note 用一句话说明具体哪里不对（不超过 60 字），通过时 note 填空字符串。
- unambiguous：题意明确，学生能确定要做什么；客观题只有一个正确答案；开放题的评分要点能区分对错。
- consistent：条件充分且不矛盾，给出的数据能由原始数据得出（要实际验算），题干、选项、参考答案没有知识性错误。
- aligned：主要考查的是所挂的“教学目标”，不是别的内容。只检验目标的一部分也算通过。
- in_scope：没有超出“本课时内容”和课标的要求；之前学过的知识可以作为工具。“本课时内容”是老师定的教学范围，其中明确写出的要求不算超标；“老师说明”明确要求拓展的，按老师要求判断。
- beyond_recall：不是只靠背诵定义或套一次公式就能完成。“要求难度”为“基础”时此项填 true。
- rubric_usable：评分要点覆盖题目要求的每一项，分值分配合理，老师能据此给分；参考答案本身正确。
- clear：表述规范、无病句，适合该年级学生阅读。
- difficulty：结合“学生基础”估计这道题对该班学生的实际难度。
严格把关，但不要因为可改可不改的措辞问题判不通过。只输出 JSON。"""

P_SYSTEM = """你是高中{subject}教研组长，按评分表审核一份备课方案。只根据输入判断。
逐项给出 ok（true/false）和 note：不通过时 note 用一句话说明具体哪里不对（不超过 60 字），通过时 note 填空字符串。
- measurable：每条目标都写成学生能做到的具体行为，达成标准能从学生作答判断是否达到。
- standard_level：目标围绕“本课时内容”，对学生的要求不高于所引课标条目的用词（了解＜理解＜掌握）。“本课时内容”是老师定的教学范围：其中明确写出的要求（如“解简单对数不等式”）不算超标；“老师说明”明确要求拓展的也不算。
- specific：重点、难点具体到本课内容，并结合“学生基础”，不是放之四海皆准的套话。
- aligned：课堂活动服务于目标，每条目标都有活动、例题或当堂检测来收集学生表现；要求书面作答的目标不能只安排口头回答。
- examples_correct：例题和当堂检测的题目条件充分、数据自洽，答案和解答步骤正确（要实际演算）。
- feasible：时间分配合理，活动做法具体，一节课（约 40–45 分钟）内能完成。
- no_errors：没有概念、事实、公式上的错误，前后说法不矛盾。
- follows_notes：遵守“老师说明”的要求；没有老师说明时填 true。
严格把关，但不要因为可改可不改的写法问题判不通过。只输出 JSON。"""

SOLVE_SYSTEM = """你是认真的高中{subject}学生。独立完成下面这道题。answer 写完整解答过程；final_answer 只写最终答案：
选择题只写选项字母（如 B 或 AC），判断题只写“对”或“错”，其他题写最终结论。只输出 JSON。"""

Q_FIELDS = ['unambiguous', 'consistent', 'aligned', 'in_scope', 'beyond_recall', 'rubric_usable', 'clear']
P_FIELDS = ['measurable', 'standard_level', 'specific', 'aligned', 'examples_correct', 'feasible', 'no_errors', 'follows_notes']


class CacheMiss(Exception):
    pass


class Cache:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()
        self.data = {}
        self.read_only = False
        if path.exists():
            for line in path.open(encoding='utf-8'):
                k, v = json.loads(line)
                self.data[k] = v

    def get_or(self, key_obj, fn):
        k = hashlib.sha256(json.dumps(key_obj, ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:24]
        if k in self.data:
            return self.data[k]
        if self.read_only:
            raise CacheMiss(k)
        v = fn()
        with self.lock:
            self.data[k] = v
            with self.path.open('a', encoding='utf-8') as f:
                f.write(json.dumps([k, v], ensure_ascii=False) + '\n')
        return v


def voted(cache, key, call, n, fields):
    """同一判定做 n 次取多数：第 1 次沿用旧缓存键（已有结果不重算），之后加上序号。"""
    outs = [cache.get_or(key if i == 0 else [*key, f'vote{i}'], call) for i in range(n)]
    if n == 1:
        return outs[0]
    merged = {}
    for f in fields:
        oks = [o[f]['ok'] for o in outs]
        ok = sum(oks) * 2 > n
        note = next((o[f]['note'] for o in outs if o[f]['ok'] == ok and o[f]['note']), '')
        merged[f] = {'ok': ok, 'note': note, 'votes': f'{sum(oks)}/{n}'}
    if 'difficulty' in outs[0]:
        merged['difficulty'] = Counter(o['difficulty'] for o in outs).most_common(1)[0][0]
    return merged


def _question_view(case, plan, q):
    c = q['content']
    objs = {o['id']: o for o in plan.get('objectives') or []}
    goal = [objs[i] for i in c.get('objective_ids') or [] if i in objs]
    return {
        '年级': case['grade'],
        '本课时内容': case['lesson_scope'],
        '学生基础': case['learner_profile'],
        '老师说明': case.get('notes', ''),
        '教学目标': [{'目标': o['text'], '达成标准': o.get('success_criterion', '')} for o in goal],
        '课标条目': sorted({r['text'] for o in goal for r in o.get('standard_refs') or []}),
        '要求难度': c.get('difficulty_requested') or case['questions']['difficulty'],
        '题型': QUESTION_TYPES.get(c['type'], c['type']),
        '题干': c['stem'],
        '选项': [f'{"ABCDEFGH"[i]}. {o}' for i, o in enumerate(c.get('options') or [])],
        '答案': c.get('answer_key', ''),
        '其他可接受答案': c.get('accepted') or [],
        '参考答案': c.get('reference', ''),
        '评分要点': [{'要点': p.get('description', ''), '分值': p.get('score')} for p in (q.get('rubric') or {}).get('points') or []],
    }


def _plan_view(case, plan):
    goals = [
        {'序号': i + 1, '目标': o['text'], '达成标准': o.get('success_criterion', ''),
         '课标条目': [r['text'] for r in o.get('standard_refs') or []]}
        for i, o in enumerate(plan.get('objectives') or [])
    ]
    if plan.get('markdown'):  # CourseMaker：教案是 Markdown 正文，目标另由解析得到
        body = {'教学目标': goals, '教案正文': plan['markdown']}
    else:
        body = {
            '教学目标': goals,
            '重点': plan.get('key_points'),
            '难点': plan.get('difficulties'),
            '课堂活动': [{'名称': a['name'], '用时': a.get('minutes'), '做法': a.get('description', ''),
                       '对应目标': a.get('objective_ids')} for a in plan.get('activities') or []],
            '例题': [{'题目': e.get('problem'), '解答': e.get('solution')} for e in plan.get('examples') or []],
            '当堂检测': [{'题目': e.get('question'), '答案': e.get('answer')} for e in plan.get('exit_check') or []],
            '备注': plan.get('notes', ''),
        }
    return {
        '年级': case['grade'],
        '知识模块': case['knowledge_module'],
        '课时': case['lesson'],
        '本课时内容': case['lesson_scope'],
        '学生基础': case['learner_profile'],
        '老师说明': case.get('notes', ''),
        '备课方案': body,
    }


def score_record(rec, case, gw, cache, solvers, ex, votes=1):
    subject = pack(case['subject'])['name']
    out = {'case': rec['case'], 'subject': rec['subject'], 'model': rec['model'], 'rep': rec['rep'], 'ok': rec['ok']}
    if not rec['ok']:
        out['error'] = rec.get('error')
        return out
    plan, qs = rec['plan'], rec['questions']
    out['plan_secs'], out['questions_secs'] = rec.get('plan_secs'), rec.get('questions_secs')
    out['usage'] = rec.get('usage')
    out['hard_plan'] = plan_checks(case, plan)
    out['hard_set'], hard_q = question_checks(case, plan, qs)

    pv = _plan_view(case, plan)
    plan_f = ex.submit(voted, cache, ['plan', gw.models['judge'], pv],
                       lambda: gw.complete('judge', 'eval_plan', P_SYSTEM.format(subject=subject),
                                           json.dumps(pv, ensure_ascii=False), PlanVerdict)[0].model_dump(),
                       votes, P_FIELDS)

    def one_question(q):
        view = _question_view(case, plan, q)
        verdict = voted(cache, ['q', gw.models['judge'], view],
                        lambda: gw.complete('judge', 'eval_question', Q_SYSTEM.format(subject=subject),
                                            json.dumps(view, ensure_ascii=False), QuestionVerdict)[0].model_dump(),
                        votes, Q_FIELDS)
        solve_in = {k: view[k] for k in ('题型', '题干', '选项')}
        reference = f"答案：{view['答案']}\n{view['参考答案']}" if view['答案'] else view['参考答案']
        agree = []
        for role in solvers:
            s = cache.get_or(['solve', gw.models[role], solve_in],
                             lambda role=role: gw.complete(role, 'eval_solve', SOLVE_SYSTEM.format(subject=subject),
                                                           json.dumps(solve_in, ensure_ascii=False), Solve)[0].model_dump())
            cmp_in = {'题目': solve_in, '参考答案': reference, '独立解答': s['answer'], '独立解答的最终答案': s['final_answer']}
            a = cache.get_or(['agree', gw.models['judge'], cmp_in],
                             lambda: gw.complete('judge', 'eval_agree', AGREE_SYSTEM.format(subject=subject),
                                                 json.dumps(cmp_in, ensure_ascii=False), AgreeOutput)[0].model_dump())
            agree.append({'solver': gw.models[role], 'final': s['final_answer'], 'consistent': a['consistent'], 'note': a['note']})
        n_bad = sum(not a['consistent'] for a in agree)
        return {'no': q['no'], 'type': q['content']['type'], 'asked': view['要求难度'], 'verdict': verdict, 'solvers': agree,
                'correctness': 'wrong' if n_bad == len(agree) else ('suspect' if n_bad else 'ok')}

    def safe(q):
        try:
            return one_question(q)
        except Exception as e:  # 一次模型调用失败（或只读缓存未命中）只让这一题“未评”，不拖垮整轮
            return {'no': q['no'], 'type': q['content']['type'], 'unscored': f'{type(e).__name__}: {e}'[:200]}

    qres = list(ex.map(safe, qs))
    for h, r in zip(hard_q, qres):
        r['hard'] = h['checks']
        r['rewritten'] = h['rewritten']
    out['questions'] = qres
    try:
        out['plan_verdict'] = plan_f.result()
    except Exception as e:
        out['plan_verdict'] = None
        out['plan_unscored'] = f'{type(e).__name__}: {e}'[:200]
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('gen')
    ap.add_argument('scores')
    ap.add_argument('--judge', default='gpt-6-luna')
    ap.add_argument('--solvers', default='gemini-3.1-pro-preview,qwen3.8-max')
    ap.add_argument('--workers', type=int, default=12)
    ap.add_argument('--votes', type=int, default=3, help='评分表每项判几次取多数（奇数；1 = 只判一次）')
    ap.add_argument('--cache-only', action='store_true', help='不调模型，只用缓存里已有的判定')
    a = ap.parse_args()
    s = load_settings()
    solvers = a.solvers.split(',')
    models = {'judge': a.judge, **{f'solver{i}': m for i, m in enumerate(solvers)}}
    gw = Gateway(s.base_url, 'unused' if a.cache_only else eval_api_key(), models, timeout=300, max_tokens=8000)
    gw.temperature = None  # 用模型默认温度：评委推理模型多数只接受默认值，多次判定本身也会有差异，投票才有意义
    cases = {c['id']: c for c in load_cases()}
    out = Path(a.scores)
    cache = Cache(out.with_suffix('.cache.jsonl'))
    cache.read_only = a.cache_only
    recs = [json.loads(line) for line in open(a.gen, encoding='utf-8')]
    # 同一 (case, model, rep) 只取最后一次成功的生成
    latest = {}
    for r in recs:
        k = (r['case'], r['model'], r['rep'])
        if r['ok'] or k not in latest:
            latest[k] = r
    with cf.ThreadPoolExecutor(a.workers) as ex, cf.ThreadPoolExecutor(4) as outer, out.open('w', encoding='utf-8') as sink:
        futs = [outer.submit(score_record, r, cases[r['case']], gw, cache, [f'solver{i}' for i in range(len(solvers))], ex, a.votes)
                for r in latest.values()]
        for f in cf.as_completed(futs):
            r = f.result()
            sink.write(json.dumps(r, ensure_ascii=False) + '\n')
            sink.flush()
            print(r['model'], r['case'], r['rep'], 'scored' if r['ok'] else r.get('error'), flush=True)


if __name__ == '__main__':
    main()
