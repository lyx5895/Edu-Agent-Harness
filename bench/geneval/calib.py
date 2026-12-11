"""人工校准：导出一批题目和教案让老师按同一评分表标注，再算评委与人工的一致率。

导出：python -m bench.geneval.calib export SCORES.jsonl GEN.jsonl OUT.csv [--questions 30] [--plans 5]
统计：python -m bench.geneval.calib agree OUT.csv

CSV 用 Excel/WPS 打开：每个评分项一列，老师填 1（通过）或 0（不通过），可在“备注”列写理由。
评委的判定放在 CSV 最右侧几列，标注时先把它们隐藏，免得被带偏。
只有一致率达标的评分项（建议 ≥80%，且不通过项的一致率也要看）才用于比较模型和提示词。
"""

from __future__ import annotations

import argparse
import csv
import json
import random
import sys
from collections import defaultdict

from .judge import P_FIELDS, Q_FIELDS, _plan_view, _question_view
from .run import load_cases
from .summarize import P_NAMES, Q_NAMES


def export(scores_path, gen_path, out_path, n_q, n_p, seed=7):
    cases = {c['id']: c for c in load_cases()}
    gens = {(r['case'], r['model'], r['rep']): r for r in map(json.loads, open(gen_path, encoding='utf-8')) if r['ok']}
    scores = [r for r in map(json.loads, open(scores_path, encoding='utf-8')) if r['ok']]
    rng = random.Random(seed)
    items = [(r, q) for r in scores for q in r['questions'] if not q.get('unscored')]
    # 一半抽评委判了不通过的，一半抽全通过的：只抽随机样本时不通过的太少，算不出一致率
    bad = [x for x in items if not all(x[1]['verdict'][f]['ok'] for f in Q_FIELDS)]
    good = [x for x in items if x not in bad]
    picked = rng.sample(bad, min(len(bad), n_q // 2)) + rng.sample(good, min(len(good), n_q - min(len(bad), n_q // 2)))
    rng.shuffle(picked)
    with open(out_path, 'w', encoding='utf-8-sig', newline='') as f:
        w = csv.writer(f)
        w.writerow(['类型', '编号', '内容', *[Q_NAMES[x] for x in Q_FIELDS], '备注', *[f'评委·{Q_NAMES[x]}' for x in Q_FIELDS]])
        for r, q in picked:
            g = gens[(r['case'], r['model'], r['rep'])]
            src = next(x for x in g['questions'] if x['no'] == q['no'])
            view = _question_view(cases[r['case']], g['plan'], src)
            w.writerow(['题目', f"{r['case']}|{r['model']}|{r['rep']}|{q['no']}", json.dumps(view, ensure_ascii=False, indent=1),
                        *[''] * len(Q_FIELDS), '', *[int(q['verdict'][x]['ok']) for x in Q_FIELDS]])
        w.writerow([])
        w.writerow(['类型', '编号', '内容', *[P_NAMES[x] for x in P_FIELDS], '备注', *[f'评委·{P_NAMES[x]}' for x in P_FIELDS]])
        for r in rng.sample([x for x in scores if x.get('plan_verdict')], min(n_p, len(scores))):
            g = gens[(r['case'], r['model'], r['rep'])]
            view = _plan_view(cases[r['case']], g['plan'])
            w.writerow(['教案', f"{r['case']}|{r['model']}|{r['rep']}", json.dumps(view, ensure_ascii=False, indent=1),
                        *[''] * len(P_FIELDS), '', *[int(r['plan_verdict'][x]['ok']) for x in P_FIELDS]])
    print(f'已导出 {len(picked)} 道题、{min(n_p, len(scores))} 份教案到 {out_path}')


def agree(path):
    stats = defaultdict(lambda: [0, 0, 0, 0])  # 一致数, 总数, 人工判不通过数, 其中评委也判不通过
    header = None
    for row in csv.reader(open(path, encoding='utf-8-sig')):
        if not row or not any(row):
            header = None
            continue
        if row[0] == '类型':
            header = row
            continue
        names = header[3:]
        k = (len(names) - 1) // 2
        human, judge = row[3 : 3 + k], row[3 + k + 1 : 3 + 2 * k + 1]
        for name, h, j in zip(names[:k], human, judge):
            if h.strip() not in ('0', '1'):
                continue
            s = stats[f'{row[0]}·{name}']
            s[0] += h.strip() == j.strip()
            s[1] += 1
            if h.strip() == '0':
                s[2] += 1
                s[3] += j.strip() == '0'
    print('| 评分项 | 一致率 | 人工判不通过 | 其中评委也判不通过 |\n|---|---|---|---|')
    for name, (same, n, hb, both) in stats.items():
        print(f'| {name} | {same}/{n} = {same / n:.0%} | {hb} | {both}/{hb if hb else "-"} |')


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest='cmd', required=True)
    e = sub.add_parser('export')
    e.add_argument('scores')
    e.add_argument('gen')
    e.add_argument('out')
    e.add_argument('--questions', type=int, default=30)
    e.add_argument('--plans', type=int, default=5)
    g = sub.add_parser('agree')
    g.add_argument('csv')
    a = ap.parse_args()
    if a.cmd == 'export':
        export(a.scores, a.gen, a.out, a.questions, a.plans)
    else:
        agree(a.csv)


if __name__ == '__main__':
    sys.exit(main())
