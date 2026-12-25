"""混合对照评测：把生成题、教材真题、人为改坏的题混在一起，让评委按老师挑题的方式逐题判。

usage: python -m bench.geneval.mixed ITEMS.jsonl OUT.jsonl [--judges gpt-6-luna,gemini-3.1-pro-preview] [--votes 2]

评委每次只看一道题的题干和选项，不知道来源，也看不到答案。
真题的“不用”率是评委的误报率，改坏的题被查出的比例是评委的灵敏度，两者都过得去，生成题的结果才可信。
结果按 (题目, 评委, 第几次) 缓存在 OUT.jsonl，重跑只补缺的。
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import threading
from collections import Counter, defaultdict
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field

from edu_core.config import load_settings
from edu_core.llm import Gateway

from .keys import eval_api_key

SYSTEM = """你是一位高一化学老师，正在为下面这节课挑选课后练习题。题目来源各不相同，有的来自教材，有的是别人出的。判断这道题能不能直接布置给学生。

课时信息：
- 学生：高一普通班，对阿伏加德罗常数的概念还比较模糊。
- 本节课：物质的量 第 2 课时，摩尔质量，物质的量与质量、粒子数之间的换算。
- 已学：物质的量、摩尔、阿伏加德罗常数（上一课时）；初中的相对原子质量、相对分子质量、质量分数。
- 未学：气体摩尔体积、物质的量浓度（后面的课时）。
- 学生做题时可以查相对原子质量表，题目不必给出。
- 用途：基础练习，略难一点可以接受。

先自己把题做一遍（solution 写最终答案和关键步骤），再按顺序检查，哪一条不过就记进 failed：
1 能做：条件齐全、数据不矛盾、没有知识性错误；选择题恰有符合要求的选项（单选恰好一个）。
2 范围：只用本节课及以前学过的内容就能做。
3 重点：考的是本节课的重点内容，而不是边角或别的知识。
4 难度：适合作为本节课的基础练习，不会难到多数学生做不了，也不会简单到没有练习价值。
5 表述：设问清楚、规范；没有提到不存在的图表；题干没有替学生写出解题方法或提示。

结论 verdict：
- 直接用：五条都过。
- 小改：有问题，但改一两处文字就能用。
- 不用：要重写或换掉。
教材上的常规题就是合格的标准，不要因为题目平淡、情境普通而扣分。reason 用一两句话说明主要问题，都过时可留空。只输出 JSON。"""


class Verdict(BaseModel):
    solution: str = Field(max_length=600)
    failed: list[Literal['1', '2', '3', '4', '5']]
    verdict: Literal['直接用', '小改', '不用']
    reason: str = Field(max_length=200)
    difficulty: Literal['基础', '中等', '较难']


TYPES = {'single_choice': '单选题', 'fill_blank': '填空题', 'calculation': '计算题'}


def render(item: dict) -> str:
    lines = [f'题型：{TYPES.get(item["qtype"], item["qtype"])}', item['stem']]
    lines += [f'{"ABCDEFGH"[i]}. {o}' for i, o in enumerate(item.get('options') or [])]
    return '\n'.join(lines)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('items')
    ap.add_argument('out')
    ap.add_argument('--judges', default='gpt-6-luna,gemini-3.1-pro-preview')
    ap.add_argument('--votes', type=int, default=2)
    ap.add_argument('--workers', type=int, default=8)
    a = ap.parse_args()
    judges = a.judges.split(',')
    items = [json.loads(line) for line in open(a.items, encoding='utf-8')]
    out = Path(a.out)
    done = set()
    if out.exists():
        for line in out.read_text(encoding='utf-8').splitlines():
            r = json.loads(line)
            if r.get('ok'):
                done.add((r['id'], r['judge'], r['vote']))
    gw = Gateway(load_settings().base_url, eval_api_key(), {j: j for j in judges}, timeout=300, max_tokens=8000)
    gw.temperature = None
    lock = threading.Lock()
    todo = [(it, j, v) for it in items for j in judges for v in range(a.votes) if (it['id'], j, v) not in done]
    print(f'{len(todo)} 次判定待跑（已缓存 {len(done)}）', flush=True)

    def one(it, judge, vote):
        rec = {'id': it['id'], 'group': it['group'], 'judge': judge, 'vote': vote}
        try:
            res, meta = gw.complete(judge, 'mixed_judge', SYSTEM, render(it), Verdict)
            rec.update(ok=True, usage=meta.get('usage', {}), **res.model_dump())
        except Exception as e:  # noqa: BLE001 - 单次失败记下来，重跑时补
            rec.update(ok=False, error=repr(e)[:300])
        with lock, out.open('a', encoding='utf-8') as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + '\n')
        return rec

    with cf.ThreadPoolExecutor(a.workers) as ex:
        for n, r in enumerate(cf.as_completed([ex.submit(one, *t) for t in todo]), 1):
            r = r.result()
            print(n, r['id'], r['judge'], r.get('verdict') or r.get('error'), flush=True)


def summarize(items_path: str, out_path: str) -> None:
    items = {json.loads(l)['id']: json.loads(l) for l in open(items_path, encoding='utf-8')}
    recs = [json.loads(l) for l in open(out_path, encoding='utf-8')]
    recs = [r for r in recs if r.get('ok')]
    by_group = defaultdict(Counter)
    for r in recs:
        g = items[r['id']].get('batch') or r['group']
        by_group[(r['judge'], r['group'] if r['group'] != 'gen' else 'gen:' + g)][r['verdict']] += 1
    for k in sorted(by_group):
        c = by_group[k]
        n = sum(c.values())
        print(k, n, {v: f'{c[v]}({c[v] / n:.0%})' for v in ('直接用', '小改', '不用')})


if __name__ == '__main__':
    main()
