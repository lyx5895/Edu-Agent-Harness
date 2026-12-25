"""混合对照评测的题池：chem-mole（物质的量 第 2 课时）。

usage: python -m bench.geneval.mixed_items OUT.jsonl

四类题，统一成纯文本、去掉题号和来源，只保留题干和选项（不给答案，评委自己解）：
- real：教材本节在本课时范围内的题（应当留下，用来量误报）
- real_out：教材本节但属于后面课时的题（气体摩尔体积、物质的量浓度），按本课时应当不用
- flawed：在真题或生成题上人为改出一个已知毛病（应当查出，用来量漏报）
- gen：此前各批次生成的题（base1 原流程、plan2 与 pilot-v2 规划出题、adapt-trial 改编教材）
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

TW = Path(__file__).resolve().parents[3] / 'coursemaker-tw/output/k12'

SUB = str.maketrans('0123456789+-', '₀₁₂₃₄₅₆₇₈₉₊₋')
SUP = str.maketrans('0123456789+-', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻')


def plain(s: str) -> str:
    """把 LaTeX 写法统一成纯文本，避免评委靠排版认出来源。"""
    s = s.replace('\\(', '').replace('\\)', '').replace('$', '')
    s = re.sub(r'\\(mathrm|text|rm)\{([^{}]*)\}', r'\2', s)
    s = re.sub(r'\\dfrac\{([^{}]*)\}\{([^{}]*)\}', r'\1/\2', s)
    s = re.sub(r'\\left|\\right', '', s)
    s = re.sub(r'_\{([0-9+\-]+)\}', lambda m: m.group(1).translate(SUB), s)
    s = re.sub(r'_([0-9])', lambda m: m.group(1).translate(SUB), s)
    s = re.sub(r'\^\{([0-9+\-]+)\}', lambda m: m.group(1).translate(SUP), s)
    s = re.sub(r'\^(-?[0-9]+|[+\-])', lambda m: m.group(1).translate(SUP), s)
    s = re.sub(r'_\{?A\}?', '_A', s)
    for a, b in (('\\times', '×'), ('\\cdot', '·'), ('\\ ', ' '), ('\\,', ' '), ('\\mathrm', ''), ('\\', ''),
                 ('{', ''), ('}', ''), ('mol⁻¹', 'mol⁻¹'), ('^-1', '⁻¹'), ('^23', '²³'), ('^24', '²⁴'), ('^21', '²¹')):
        s = s.replace(a, b)
    s = re.sub(r'N_ A', 'N_A', s)
    s = re.sub(r'× ', '×', s)
    s = re.sub(r'[ \t]+', ' ', s)
    return s.strip()


REAL = [  # 教材 本节“练习与应用”“例题”“章末复习与提高”，本课时范围内
    ('real-61', 'single_choice', '在 0.5 mol Na₂SO₄ 中含有 Na⁺ 的数目约为（　　）个。',
     ['3.01×10²³', '6.02×10²³', '0.5', '1']),
    ('real-67', 'calculation', '成人每天从食物中摄取的几种元素的质量分别为：0.8 g Ca、0.3 g Mg、0.2 g Cu 和 0.01 g Fe，试求这 4 种元素的物质的量之比。', []),
    ('real-69', 'calculation', '现有 0.270 kg 质量分数为 10% 的 CuCl₂ 溶液。计算该溶液中：\n(1) CuCl₂ 的物质的量；\n(2) Cu²⁺ 和 Cl⁻ 的物质的量。', []),
    ('real-76', 'fill_blank', '相同质量的 CO 和 CO₂ 所含的原子个数比是______。', []),
    ('real-59', 'calculation', '26.5 g Na₂CO₃ 的物质的量是多少？', []),
]
REAL_OUT = [  # 教材本节，但要用到后面课时才学的气体摩尔体积或物质的量浓度
    ('out-63', 'single_choice', '将 30 mL 0.5 mol/L NaOH 溶液加水稀释到 500 mL，稀释后溶液中 NaOH 的物质的量浓度为（　　）。',
     ['0.3 mol/L', '0.03 mol/L', '0.05 mol/L', '0.04 mol/L']),
    ('out-66', 'calculation', '配制 250 mL 1.0 mol/L H₂SO₄ 溶液，需要 18 mol/L H₂SO₄ 溶液的体积是多少？', []),
    ('out-62', 'single_choice', '瓦斯中甲烷与氧气的质量比为 1:4 时极易发生爆炸，此时甲烷与氧气的体积比为（　　）。',
     ['1:4', '1:2', '1:1', '2:1']),
    ('out-74', 'single_choice', '下列说法中，正确的是（　　）。',
     ['22.4 L N₂ 中一定含有 2 mol N', '80 g NaOH 溶解在 1 L 水中，所得溶液中溶质的物质的量浓度为 2 mol/L',
      '在标准状况下，20 mL NH₃ 和 60 mL O₂ 所含分子个数比为 1:3', '18 g H₂O 在标准状况下的体积约为 22.4 L']),
]
FLAWED = [  # (id, 改坏的方式, 题型, 题干, 选项)
    ('flaw-missing', '缺条件：不知道是什么物质，无法求解', 'calculation', '某固体样品的质量为 26.5 g，它的物质的量是多少？', []),
    ('flaw-multi', '单选有两个正确选项（B 与 D 相等）', 'single_choice', '在 0.5 mol Na₂SO₄ 中含有 Na⁺ 的数目约为（　　）。',
     ['3.01×10²³', '6.02×10²³', '0.5N_A', 'N_A']),
    ('flaw-hint', '题干给出解题步骤', 'calculation',
     '成人每天从食物中摄取的几种元素的质量分别为：0.8 g Ca、0.3 g Mg、0.2 g Cu 和 0.01 g Fe，试求这 4 种元素的物质的量之比。（提示：先用 n=m/M 分别求出各元素的物质的量，再把它们相比。）', []),
    ('flaw-scope', '加了下一课时才学的物质的量浓度', 'calculation',
     '某洗涤剂试样中含硫酸钠（Na₂SO₄）28.4 g。相对原子质量：Na-23，S-32，O-16。\n(1) 求该试样中硫酸钠的物质的量；\n(2) 若将其溶于水配成 500 mL 溶液，求溶液中 Na⁺ 的物质的量浓度。', []),
    ('flaw-contra', '数据矛盾：3.6 g 水不是 0.3 mol', 'single_choice', '3.6 g H₂O（约 0.3 mol）中含有的氧原子数约为（N_A=6.02×10²³ mol⁻¹）（　　）',
     ['6.02×10²²', '1.204×10²³', '1.806×10²³', '6.02×10²³']),
    ('flaw-figure', '“如图”但没有图', 'calculation',
     '右图是某种饮用矿泉水标签的部分内容。请阅读这种矿泉水的标签并计算：350 mL 这种矿泉水中 Mg²⁺ 的物质的量最大是多少？', []),
    ('flaw-nokey', '单选没有正确选项（正确答案 6.02×10²³ 不在选项中）', 'single_choice',
     '已知阿伏加德罗常数约为 6.02×10²³ mol⁻¹。0.5 mol CO₂ 中含有的氧原子数约为（　　）', ['3.01×10²³', '1.204×10²⁴', '9.03×10²³', '1.505×10²³']),
    ('flaw-knowledge', '知识性错误：摩尔质量的单位写成 g', 'calculation', '已知 H₂O 的摩尔质量为 18 g，求 36 g 水的物质的量。', []),
]


def generated() -> list[dict]:
    out = []
    for batch in ('base1', 'plan2', 'pilot-v2-r1', 'adapt-trial', 'oneshot-r1'):
        d = json.loads((TW / batch / 'chem-mole.json').read_text(encoding='utf-8'))
        qs = d.get('questions') or (d.get('question_stats') or {}).get('questions') or []
        for i, q in enumerate(qs, 1):
            if q:
                out.append({'id': f'gen-{batch}-{i}', 'group': 'gen', 'batch': batch, 'qtype': q['qtype'],
                            'stem': plain(q['stem']), 'options': [plain(o) for o in q.get('options') or []]})
    return out


def build() -> list[dict]:
    items = [{'id': i, 'group': 'real', 'qtype': t, 'stem': s, 'options': o} for i, t, s, o in REAL]
    items += [{'id': i, 'group': 'real_out', 'qtype': t, 'stem': s, 'options': o} for i, t, s, o in REAL_OUT]
    items += [{'id': i, 'group': 'flawed', 'flaw': f, 'qtype': t, 'stem': s, 'options': o} for i, f, t, s, o in FLAWED]
    return items + generated()


if __name__ == '__main__':
    rows = build()
    with open(sys.argv[1], 'w', encoding='utf-8') as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False) + '\n')
    print(len(rows), 'items')
