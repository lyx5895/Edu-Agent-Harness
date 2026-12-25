"""程序硬检查：不调模型，结果可复现。每条返回 (检查名, 是否通过, 说明)。"""

from __future__ import annotations

import re

from edu_core import tools

CHOICE = {'single_choice', 'multi_choice'}
FIELD_LEAK = re.compile(r'objective_index|objective_ids|exit_check|success_criterion|evidence|standard_ids|answer_key')
LETTER_PREFIX = re.compile(r'^\s*[A-Ha-h]\s*[.．、:：)）]')


def _bigrams(text):
    t = re.sub(r'\s+', '', text or '')
    return {t[i : i + 2] for i in range(len(t) - 1)}


def _sim(a, b):
    x, y = _bigrams(a), _bigrams(b)
    return len(x & y) / max(1, min(len(x), len(y)))


def _md_sections(md):
    out, cur = {}, None
    for line in md.splitlines():
        m = re.match(r'^##\s+(.+?)\s*$', line)
        if m:
            cur = m.group(1)
            out[cur] = []
        elif cur:
            out[cur].append(line)
    return {k: '\n'.join(v) for k, v in out.items()}


def _section(secs, *names):
    return next((v for k, v in secs.items() if any(n in k for n in names)), '')


_GOAL_REF = re.compile(r'目标\s*(\d+)((?:\s*[、，,和及]\s*(?:目标\s*)?\d+)*)(?:\s*[—–\-~至到]\s*(?:目标\s*)?(\d+))?')


def _goal_refs(text):
    got = set()
    for m in _GOAL_REF.finditer(text):
        lo = int(m.group(1))
        got.add(lo)
        got |= {int(x) for x in re.findall(r'\d+', m.group(2) or '')}
        if m.group(3):
            got |= set(range(lo, int(m.group(3)) + 1))
    return got


def markdown_plan_checks(case, plan):
    """CourseMaker 的教案是 Markdown（## 教学目标 / 课堂流程 / 典型例题 / 当堂检测 …），按小节做同口径检查。"""
    md = plan['markdown']
    objs = plan.get('objectives') or []
    secs = _md_sections(md)
    flow = _section(secs, '课堂流程', '教学过程')
    steps = [ln for ln in flow.splitlines() if re.match(r'^\s*\d+[.．、]', ln)]
    minutes = 0
    for ln in steps:
        m = re.search(r'(\d+)(?:\s*[—–\-~至到]\s*(\d+))?\s*分钟', ln)
        minutes += int(m.group(2) or m.group(1)) if m else 0
    refs = _goal_refs(flow + '\n' + _section(secs, '当堂检测'))
    uncovered = [f'目标 {i}' for i in range(1, len(objs) + 1) if i not in refs]
    examples = set(re.findall(r'例(?:题)?\s*(\d+)', _section(secs, '例题')))
    # 答案常按同样题号再列一遍，按不重复的题号计数
    checks = set(re.findall(r'(?m)^\s*(\d+)[.．、]', _section(secs, '当堂检测')))
    has_std = bool((plan.get('curriculum') or {}).get('ids'))
    out = [
        ('目标数 2–4', 2 <= len(objs) <= 4, f'{len(objs)} 条'),
        ('活动 3–6 个', 3 <= len(steps) <= 6, f'{len(steps)} 个'),
        ('总时长 30–45 分钟', 30 <= minutes <= 45, f'{minutes} 分钟'),
        ('有小结环节', bool(re.search('小结|总结|归纳|收束', flow)), ''),
        ('每条目标都有收集途径', not uncovered, '课堂流程和当堂检测未提到：' + '、'.join(uncovered) if uncovered else ''),
        ('例题 2 道', len(examples) == 2, f'{len(examples)} 道'),
        ('当堂检测 1–2 道', 1 <= len(checks) <= 2, f'{len(checks)} 道'),
        ('引用的目标编号有效', refs <= set(range(1, len(objs) + 1)), '、'.join(map(str, sorted(refs)))),
        ('正文无英文字段名', not FIELD_LEAK.search(md), ''),
    ]
    if has_std:
        missing = [o['id'] for o in objs if not o.get('standard_ids')]
        out.append(('目标都标了课标条目', not missing, '、'.join(missing)))
    return out


def plan_checks(case, plan):
    if plan.get('markdown'):
        return markdown_plan_checks(case, plan)
    objs = plan.get('objectives') or []
    acts = plan.get('activities') or []
    ex = plan.get('examples') or []
    chk = plan.get('exit_check') or []
    ids = {o.get('id') for o in objs}
    minutes = sum(int(a.get('minutes') or 0) for a in acts)
    covered = set()
    for a in [*acts, *ex, *chk]:
        covered |= set(a.get('objective_ids') or [])
    uncovered = [o['id'] for o in objs if o.get('id') not in covered]
    has_std = bool((plan.get('curriculum') or {}).get('ids'))
    text = repr(plan)
    out = [
        ('目标数 2–4', 2 <= len(objs) <= 4, f'{len(objs)} 条'),
        ('活动 3–6 个', 3 <= len(acts) <= 6, f'{len(acts)} 个'),
        ('总时长 30–45 分钟', 30 <= minutes <= 45, f'{minutes} 分钟'),
        ('有小结环节', any(re.search('小结|总结|归纳', a.get('name', '')) for a in acts), ''),
        ('每条目标都有收集途径', not uncovered, '未覆盖：' + '、'.join(uncovered) if uncovered else ''),
        ('例题 2 道', len(ex) == 2, f'{len(ex)} 道'),
        ('当堂检测 1–2 道', 1 <= len(chk) <= 2, f'{len(chk)} 道'),
        ('引用的目标编号有效', covered <= ids, ''),
        ('正文无英文字段名', not FIELD_LEAK.search(
            ' '.join(str(v) for a in [*acts, *ex, *chk] for v in a.values()) + plan.get('notes', '')
            + ' '.join(o.get('text', '') + o.get('success_criterion', '') for o in objs)
        ), ''),
    ]
    if has_std:
        missing = [o['id'] for o in objs if not o.get('standard_ids')]
        out.append(('目标都标了课标条目', not missing, '、'.join(missing)))
    del text
    return out


def question_checks(case, plan, questions):
    spec = case['questions']
    n_obj = len(plan.get('objectives') or [])
    expected = n_obj * spec['count']
    out = [('题量与要求一致', len(questions) == expected, f'{len(questions)}/{expected}')]
    per_q = []
    for q in questions:
        c, rub = q['content'], q.get('rubric') or {}
        pts = rub.get('points') or []
        total = sum(float(p.get('score') or 0) for p in pts)
        res = []
        res.append(('题型在所选范围内', c['type'] in spec['types'], c['type']))
        res.append(('有评分要点且分值为正', bool(pts) and total > 0, f'{len(pts)} 个要点 / {total} 分'))
        if c['type'] in CHOICE:
            opts = c.get('options') or []
            letters = tools.choice_letters(c.get('answer_key', ''))
            valid = set('ABCDEFGH'[: len(opts)])
            res.append(('选项 3–6 个', 3 <= len(opts) <= 6, f'{len(opts)} 个'))
            res.append(('答案字母在选项内', bool(letters) and set(letters) <= valid, c.get('answer_key', '')))
            res.append(('选项不带字母前缀', not any(LETTER_PREFIX.match(o) for o in opts), ''))
            if c['type'] == 'single_choice':
                res.append(('单选题只有一个答案', len(letters) == 1, c.get('answer_key', '')))
            res.append(('选择题只有一个评分要点', len(pts) == 1, f'{len(pts)} 个'))
        elif c['type'] == 'true_false':
            res.append(('判断题答案为对/错', c.get('answer_key') in ('对', '错'), c.get('answer_key', '')))
        elif c['type'] == 'fill_blank':
            res.append(('填空题有标准答案', bool((c.get('answer_key') or '').strip()), ''))
        else:
            res.append(('主观题有参考答案', len((c.get('reference') or '').strip()) >= 10, ''))
        # 数值核对暂不做：参考答案里常有多个中间结果和非常规单位（bit），程序判不准，误报多于真问题。
        ck = c.get('checks') or {}
        unfinished = ck.get('state') == 'error'  # 自检超时或失败：没有遗留标记，但其实没检查完
        res.append(('系统自检后无遗留问题', not (ck.get('flags') or ck.get('answer_suspect') or unfinished),
                    '；'.join(ck.get('flags') or []) + ('；参考答案存疑' if ck.get('answer_suspect') else '')
                    + ('；自检未完成' if unfinished else '')))
        per_q.append({'no': q['no'], 'type': c['type'], 'rewritten': q.get('version', 1) > 1, 'checks': res})
    # 同一目标的题不能只改数字：两两比较题干相似度
    by_obj = {}
    for q in questions:
        for oid in q['content'].get('objective_ids') or ['?']:
            by_obj.setdefault(oid, []).append(q)
    dup = []
    for oid, qs in by_obj.items():
        for i in range(len(qs)):
            for j in range(i + 1, len(qs)):
                s = _sim(qs[i]['content']['stem'], qs[j]['content']['stem'])
                if s >= 0.6:
                    dup.append(f"第{qs[i]['no']}与{qs[j]['no']}题（{s:.0%}）")
    out.append(('同一目标的题不雷同', not dup, '、'.join(dup)))
    types_by_obj = {oid: {q['content']['type'] for q in qs} for oid, qs in by_obj.items() if len(qs) > 1}
    mono = [oid for oid, ts in types_by_obj.items() if len(ts) == 1]
    out.append(('同一目标换题型或角度', not mono, '只有一种题型：' + '、'.join(mono) if mono else ''))
    return out, per_q
