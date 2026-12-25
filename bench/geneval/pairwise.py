"""成对比较：同一课时的两版题组放在一起，让评委判哪组更好。

usage: python -m bench.geneval.pairwise A.gen.jsonl B.gen.jsonl OUT.jsonl [--md OUT.md] [--judge gpt-6-luna]
                                         [--a-model NAME] [--b-model NAME]   # 文件里有多个模型时只取指定的

比较两版出题流程时用这个，而不是比较两次 judge 的绝对通过率：
- 绝对打分（尤其是难度、认知层级）和人工一致率低，两次运行之间的差异常常是噪声；
  成对比较只问“哪个更好”，稳定得多（EQGEVAL 的 Win Rate、MT-Bench 的 pairwise 都是这个思路）。
- 每个课时评两次，第二次交换甲乙顺序，抵消评委偏向先出现的一组；两次结论按 +1/0/-1 相加。
- 每个 gen.jsonl 里同一课时只取最后一次成功的生成；两边都成功的课时才参与比较。
结果按内容缓存在 OUT 旁的 .cache.jsonl，重跑只补没算过的。
"""

from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
from collections import defaultdict
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from edu_core.config import load_settings
from edu_core.llm import Gateway
from edu_core.subjects import QUESTION_TYPES, pack

from .judge import Cache
from .keys import eval_api_key
from .run import load_cases


class Pick(BaseModel):
    winner: Literal['甲', '乙', '相当']
    reason: str = Field(max_length=150)


class PairVerdict(BaseModel):
    depth: Pick
    situation: Pick
    alignment: Pick
    correctness: Pick
    variety: Pick
    rubric: Pick
    overall: Pick


CRITERIA = {
    'depth': '思维要求',
    'situation': '情境与变式',
    'alignment': '检验目标',
    'correctness': '科学正确',
    'variety': '角度多样',
    'rubric': '评分可用',
    'overall': '总体',
}

SYSTEM = """你是{subject}教研组长。老师为同一节课要了一组练习题，下面是两位命题老师（甲、乙）各自交上来的题组。逐项比较哪组更好。
- depth：思维要求。题目要学生真正思考（作判断、推理、解释、迁移），而不是背一句话或代入一次公式；同时难度符合“要求难度”和学生基础，不过难也不过易。
- situation：情境与变式。有真实、恰当的情境，或对课内原型做了有意义的变式；情境服务于考查，不是生硬套壳。
- alignment：检验目标。题组覆盖了各条教学目标，能据此判断“达成标准”是否达到；没有跑题，也不超出本课时范围。
- correctness：科学正确。题意清楚、条件充分、数据自洽，答案和解答正确（要实际演算）。
- variety：角度多样。同一目标的几道题考查角度或题型不同，不是只换数字或背景。
- rubric：评分可用。评分要点与设问一致、覆盖每一问、分值合理，老师能据此给分。
- overall：综合以上，老师更愿意直接拿去用哪一组。
每项 winner 填“甲”“乙”或“相当”（差别不明显时填“相当”，不要为了分出高下而勉强选），reason 用一句话说明关键差别。
只根据题目本身判断，不要因为题目多、篇幅长或排在前面就偏向哪一组。只输出 JSON。"""


def latest_ok(path, model=''):
    out = {}
    for line in open(path, encoding='utf-8'):
        r = json.loads(line)
        if r.get('ok') and (not model or r['model'] == model):
            out[r['case']] = r
    return out


def set_view(rec):
    objs = {o['id']: o for o in (rec['plan'].get('objectives') or [])}
    items = []
    for q in rec['questions']:
        c = q['content']
        goal = [objs[i]['text'] for i in c.get('objective_ids') or [] if i in objs]
        items.append({
            '对应目标': goal,
            '题型': QUESTION_TYPES.get(c['type'], c['type']),
            '题干': c['stem'],
            '选项': [f'{"ABCDEFGH"[i]}. {o}' for i, o in enumerate(c.get('options') or [])],
            '答案': c.get('answer_key', ''),
            '参考答案': c.get('reference', ''),
            '评分要点': [{'要点': p.get('description', ''), '分值': p.get('score')}
                     for p in (q.get('rubric') or {}).get('points') or []],
        })
    return {
        '教学目标': [{'目标': o['text'], '达成标准': o.get('success_criterion', '')} for o in objs.values()],
        '题目': items,
    }


def case_view(case):
    spec = case['questions']
    return {
        '年级': case['grade'],
        '知识模块': case['knowledge_module'],
        '本课时内容': case['lesson_scope'],
        '学生基础': case['learner_profile'],
        '老师说明': case.get('notes', ''),
        '要求难度': spec['difficulty'],
        '要求题型': [QUESTION_TYPES.get(t, t) for t in spec['types']],
        '每个目标出题数': spec['count'],
    }


def compare(case, a, b, gw, cache):
    subject = pack(case['subject'])['name']
    base, va, vb = case_view(case), set_view(a), set_view(b)
    scores, runs = {k: 0 for k in CRITERIA}, []
    for first, second, sign in ((va, vb, 1), (vb, va, -1)):  # sign: 甲 是 A 时为 +1
        payload = {'课时': base, '甲': first, '乙': second}
        v = cache.get_or(['pair', gw.models['judge'], payload],
                         lambda payload=payload: gw.complete('judge', 'eval_pair', SYSTEM.format(subject=subject),
                                                             json.dumps(payload, ensure_ascii=False), PairVerdict)[0].model_dump())
        runs.append(v)
        for k in CRITERIA:
            w = v[k]['winner']
            scores[k] += sign * (1 if w == '甲' else -1 if w == '乙' else 0)
    result = {k: ('A' if s > 0 else 'B' if s < 0 else 'tie') for k, s in scores.items()}
    return {'case': case['id'], 'subject': case['subject'], 'result': result, 'scores': scores,
            'reasons': {k: [runs[0][k]['reason'], runs[1][k]['reason']] for k in CRITERIA},
            'order_consistent': {k: abs(s) == 2 or (s == 0 and runs[0][k]['winner'] == runs[1][k]['winner'] == '相当')
                                 for k, s in scores.items()}}


def report(rows, name_a, name_b):
    n = len(rows)
    lines = [f'# 成对比较：A = {name_a}，B = {name_b}', '',
             f'共 {n} 个课时。每个课时评两次并交换甲乙顺序；两次都选同一方记为胜，结论相反或一次“相当”另一次选边按相加结果计。',
             '胜率 = (A 胜 + 0.5 × 平) / 课时数。“顺序一致”= 交换顺序后结论不变的比例，太低说明这一项评委自己也拿不准。', '',
             '| 维度 | A 胜 | 平 | B 胜 | A 胜率 | 顺序一致 |', '|---|---|---|---|---|---|']
    for k, label in CRITERIA.items():
        wa = sum(r['result'][k] == 'A' for r in rows)
        wb = sum(r['result'][k] == 'B' for r in rows)
        t = n - wa - wb
        cons = sum(r['order_consistent'][k] for r in rows)
        lines.append(f'| {label} | {wa} | {t} | {wb} | {(wa + 0.5 * t) / n:.0%} | {cons / n:.0%} |' if n else f'| {label} | — |')
    lines += ['', '## 按学科（总体）', '', '| 学科 | A 胜 | 平 | B 胜 |', '|---|---|---|---|']
    by = defaultdict(list)
    for r in rows:
        by[r['subject']].append(r['result']['overall'])
    for s, res in sorted(by.items()):
        lines.append(f"| {s} | {res.count('A')} | {res.count('tie')} | {res.count('B')} |")
    lines += ['', '## 各课时总体结论与理由', '']
    for r in sorted(rows, key=lambda r: r['case']):
        lines.append(f"- **{r['case']}**：{ {'A': 'A 胜', 'B': 'B 胜', 'tie': '平'}[r['result']['overall']] }。"
                     f"第一次（甲=A）：{r['reasons']['overall'][0]}；第二次（甲=B）：{r['reasons']['overall'][1]}")
    return '\n'.join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('a')
    ap.add_argument('b')
    ap.add_argument('out')
    ap.add_argument('--md')
    ap.add_argument('--judge', default='gpt-6-luna')
    ap.add_argument('--workers', type=int, default=8)
    ap.add_argument('--a-model', default='')
    ap.add_argument('--b-model', default='')
    a = ap.parse_args()
    s = load_settings()
    gw = Gateway(s.base_url, eval_api_key(), {'judge': a.judge}, timeout=300, max_tokens=8000)
    gw.temperature = None  # 用模型默认温度（部分推理模型只接受默认值）
    cases = {c['id']: c for c in load_cases()}
    ra, rb = latest_ok(a.a, a.a_model), latest_ok(a.b, a.b_model)
    for name, recs, path in (('A', ra, a.a), ('B', rb, a.b)):
        models = {r['model'] for r in recs.values()}
        if len(models) > 1:
            raise SystemExit(f'{name}（{path}）里有多个模型 {sorted(models)}，请用 --{name.lower()}-model 指定')
    common = sorted(set(ra) & set(rb) & set(cases))
    skipped = sorted((set(ra) | set(rb)) - set(common))
    if skipped:
        print('只有一边成功、不参与比较：' + '、'.join(skipped))
    out = Path(a.out)
    cache = Cache(out.with_suffix('.cache.jsonl'))
    rows = []
    with cf.ThreadPoolExecutor(a.workers) as ex, out.open('w', encoding='utf-8') as sink:
        futs = {ex.submit(compare, cases[c], ra[c], rb[c], gw, cache): c for c in common}
        for f in cf.as_completed(futs):
            try:
                r = f.result()
            except Exception as e:  # 一个课时失败不拖垮整轮
                print(futs[f], 'FAILED', f'{type(e).__name__}: {e}'[:200], flush=True)
                continue
            rows.append(r)
            sink.write(json.dumps(r, ensure_ascii=False) + '\n')
            sink.flush()
            print(r['case'], r['result']['overall'], flush=True)
    name_a = next(iter(ra.values()))['model'] if ra else a.a
    name_b = next(iter(rb.values()))['model'] if rb else a.b
    text = report(rows, name_a, name_b)
    if a.md:
        open(a.md, 'w', encoding='utf-8').write(text)
    print(text)


if __name__ == '__main__':
    main()
