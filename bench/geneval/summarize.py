"""汇总评分：每个生成模型一张表，外加最常见的失败原因。

usage: python -m bench.geneval.summarize SCORES.jsonl [--md OUT.md]
"""

from __future__ import annotations

import argparse
import json
from collections import Counter, defaultdict
from statistics import median

from .judge import P_FIELDS, Q_FIELDS

Q_NAMES = {
    'unambiguous': '题意明确/答案唯一', 'consistent': '条件自洽无错', 'aligned': '考查目标', 'in_scope': '不超范围',
    'beyond_recall': '不止背诵套公式', 'rubric_usable': '评分要点可用', 'clear': '表述规范',
}
P_NAMES = {
    'measurable': '目标可检验', 'standard_level': '不高于课标', 'specific': '重难点具体', 'aligned': '活动对齐目标',
    'examples_correct': '例题检测正确', 'feasible': '可执行', 'no_errors': '无知识错误', 'follows_notes': '遵守老师说明',
}


def _med(xs):
    xs = [x for x in xs if x is not None]  # 只重新出题的运行没有教案耗时
    return median(xs) if xs else '—'


def pct(n, d):
    return f'{n / d:.0%}' if d else '—'


def question_clean(q):
    return (q['correctness'] == 'ok' and all(ok for _, ok, _ in q['hard'])
            and all(q['verdict'][f]['ok'] for f in Q_FIELDS))


def plan_clean(r):
    if r.get('plan_verdict') is None:
        return all(ok for _, ok, _ in r['hard_plan'])
    return all(ok for _, ok, _ in r['hard_plan']) and all(r['plan_verdict'][f]['ok'] for f in P_FIELDS)


def summarize(rows):
    by = defaultdict(list)
    for r in rows:
        by[r['model']].append(r)
    lines = []
    head = ('| 模型 | 成功 | 教案通过 | 题目全过 | 参考答案错/存疑 | 系统自检遗留 | 难度符合（仅参考） | 教案耗时 | 出题耗时 | 输出 tokens |\n'
            '|---|---|---|---|---|---|---|---|---|---|')
    lines += ['## 总表', '', '“通过/全过”= 程序硬检查、独立解题核对和评分表全部通过。耗时为中位数（秒）。“难度符合”是评委直接判的难度，'
              '研究表明这种判断与真实难度几乎不相关，只作参考；比较两版出题请用 pairwise.py 的成对胜率。', '', head]
    detail_q, detail_p, fails = {}, {}, {}
    for m, rs in sorted(by.items()):
        ok = [r for r in rs if r['ok']]
        qs = [q for r in ok for q in r['questions']]
        nq = len(qs)
        wrong = sum(q['correctness'] == 'wrong' for q in qs)
        suspect = sum(q['correctness'] == 'suspect' for q in qs)
        residual = sum(not dict((n, o) for n, o, _ in q['hard']).get('系统自检后无遗留问题', True) for q in qs)
        diff_ok = sum(q['verdict']['difficulty'] == q.get('asked', q['verdict']['difficulty']) for q in qs)
        toks = [sum(t.get('completion', 0) for t in (r.get('usage') or {}).values()) for r in ok]
        lines.append(
            f"| {m} | {len(ok)}/{len(rs)} | {pct(sum(plan_clean(r) for r in ok if r.get('plan_verdict')), sum(1 for r in ok if r.get('plan_verdict')))} | "
            f"{pct(sum(question_clean(q) for q in qs), nq)}（{nq} 题） | {pct(wrong, nq)} / {pct(suspect, nq)} | "
            f"{pct(residual, nq)} | {pct(diff_ok, nq)} | "
            f"{_med([r.get('plan_secs') for r in ok])} | {_med([r.get('questions_secs') for r in ok])} | "
            f"{int(median(toks)) if toks else '—'} |"
        )
        detail_q[m] = {f: pct(sum(q['verdict'][f]['ok'] for q in qs), nq) for f in Q_FIELDS}
        hard_q = Counter(n for q in qs for n, o, _ in q['hard'] if not o)
        hard_p = Counter(n for r in ok for n, o, _ in [*r['hard_plan'], *r['hard_set']] if not o)
        pv = [r for r in ok if r.get('plan_verdict')]
        detail_p[m] = {f: pct(sum(r['plan_verdict'][f]['ok'] for r in pv), len(pv)) for f in P_FIELDS}
        fails[m] = (hard_p, hard_q, ok, qs, [r for r in rs if not r['ok']])
    lines += ['', '## 题目评分表通过率', '', '| 模型 | ' + ' | '.join(Q_NAMES[f] for f in Q_FIELDS) + ' |',
              '|---|' + '---|' * len(Q_FIELDS)]
    lines += [f'| {m} | ' + ' | '.join(d[f] for f in Q_FIELDS) + ' |' for m, d in detail_q.items()]
    lines += ['', '## 教案评分表通过率', '', '| 模型 | ' + ' | '.join(P_NAMES[f] for f in P_FIELDS) + ' |',
              '|---|' + '---|' * len(P_FIELDS)]
    lines += [f'| {m} | ' + ' | '.join(d[f] for f in P_FIELDS) + ' |' for m, d in detail_p.items()]
    lines += ['', '## 按学科：题目全过率', '']
    subjects = sorted({r['subject'] for r in rows})
    lines += ['| 模型 | ' + ' | '.join(subjects) + ' |', '|---|' + '---|' * len(subjects)]
    for m, rs in sorted(by.items()):
        cells = []
        for s in subjects:
            qs = [q for r in rs if r['ok'] and r['subject'] == s for q in r['questions']]
            cells.append(pct(sum(question_clean(q) for q in qs), len(qs)))
        lines.append(f'| {m} | ' + ' | '.join(cells) + ' |')
    lines += ['', '## 失败明细', '']
    for m, (hard_p, hard_q, ok, qs, failed) in fails.items():
        lines += [f'### {m}', '']
        if failed:
            lines += [f'- 运行失败 {len(failed)} 次：' + '；'.join(f"{r['case']}：{(r.get('error') or '')[:80]}" for r in failed)]
        if hard_p:
            lines += ['- 教案/题组硬检查：' + '，'.join(f'{k} ×{v}' for k, v in hard_p.most_common())]
        if hard_q:
            lines += ['- 单题硬检查：' + '，'.join(f'{k} ×{v}' for k, v in hard_q.most_common())]
        notes = []
        for r in ok:
            for f in (P_FIELDS if r.get('plan_verdict') else []):
                v = r['plan_verdict'][f]
                if not v['ok']:
                    notes.append(f"[教案·{P_NAMES[f]}] {r['case']}：{v['note']}")
            for q in r['questions']:
                for f in Q_FIELDS:
                    v = q['verdict'][f]
                    if not v['ok']:
                        notes.append(f"[题·{Q_NAMES[f]}] {r['case']} 第{q['no']}题：{v['note']}")
                if q['correctness'] != 'ok':
                    notes.append(f"[题·答案{'错' if q['correctness'] == 'wrong' else '存疑'}] {r['case']} 第{q['no']}题："
                                 + '；'.join(f"{s['solver']}={s['final'][:30]}（{s['note']}）" for s in q['solvers'] if not s['consistent']))
        lines += [f'- {n}' for n in notes[:60]]
        if len(notes) > 60:
            lines.append(f'- ……另有 {len(notes) - 60} 条')
        lines.append('')
    return '\n'.join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('scores')
    ap.add_argument('--md')
    a = ap.parse_args()
    rows = [json.loads(line) for line in open(a.scores, encoding='utf-8')]
    unq = sum(1 for r in rows if r['ok'] for q in r['questions'] if q.get('unscored'))
    unp = sum(1 for r in rows if r['ok'] and r.get('plan_verdict') is None)
    allq = sum(len(r['questions']) for r in rows if r['ok'])
    for r in rows:
        if r['ok']:
            r['questions'] = [q for q in r['questions'] if not q.get('unscored')]
    text = summarize(rows)
    note = f'> 未评（模型判定缺失）：题目 {unq}/{allq}，教案 {unp}/{sum(r["ok"] for r in rows)}；下表只统计已评部分。\n\n'
    text = note + text
    if a.md:
        open(a.md, 'w', encoding='utf-8').write(text)
    print(text)


if __name__ == '__main__':
    main()
