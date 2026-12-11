"""高质量教案示例（人工编写，按系统的 LessonPlanOutput 格式）。

用途：
1. 人工打分时作参照（什么样算“目标可检验”“活动对齐目标”）；
2. 以后可作为写教案提示词里的示例。主题刻意避开 cases.jsonl 的 22 个课时，免得评测“漏题”。

写法依据（公开资料，只借原则，不抄原文）：
- 逆向设计（Wiggins & McTighe）：先定目标和达成证据，再排活动；
- “教—学—评一致性”（崔允漷等）：每条目标都有对应的评价任务；
- 单元学历案六要素（嘉兴一中卢明团队，国家级教学成果一等奖）：目标、评价任务、学习过程、作业检测、反思；
- 目标用词不高于《普通高中课程标准（2017 年版 2020 年修订）》对应条目（了解＜理解＜掌握）。

运行：python -m bench.geneval.exemplars.build_plans  → 校验格式、跑硬检查，写出 lesson_plans.jsonl 和 lesson_plans.md
"""

from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).parent

PLANS = [
    # ------------------------------------------------------------------ 数学
    {
        'id': 'ex-math-parity',
        'case': {
            'subject': 'math', 'grade': '高一', 'knowledge_module': '函数的基本性质', 'lesson': '函数的奇偶性 第 1 课时',
            'lesson_scope': '奇函数、偶函数的定义及其图象的对称性；用定义判断简单函数的奇偶性；利用奇偶性由一侧的图象或函数值得到另一侧',
            'learner_profile': '普通班，已学函数单调性，能画一次、二次、反比例函数的图象；代入 -x 计算时符号常出错',
            'notes': '',
        },
        'standards': ['math.B2.1.2.2'],
        'plan': {
            'objectives': [
                {'text': '能结合 y=x²、y=|x|、y=x³、y=1/x 的图象和函数值表，说出偶函数、奇函数的定义，并说明它们的图象分别关于 y 轴、原点对称。',
                 'success_criterion': '给出 4 个函数的图象，能指出其中的奇函数和偶函数，并用“f(-x)=f(x)”或“图象关于……对称”说明理由，4 个中至少答对 3 个。',
                 'standard_ids': ['math.B2.1.2.2'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能用定义判断简单函数（多项式、分式、根式）的奇偶性：先检查定义域是否关于原点对称，再比较 f(-x) 与 f(x)。',
                 'success_criterion': '当堂检测第 1 题两个小题都判断正确，且书面过程中写出“定义域关于原点对称（或不对称）”和 f(-x) 的计算两步。',
                 'standard_ids': ['math.B2.1.2.2'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能利用奇偶性的几何意义，由函数在 y 轴一侧的图象或函数值，画出另一侧的图象或求出对应的函数值。',
                 'success_criterion': '当堂检测第 2 题正确画出另一侧的图象（关键点坐标正确），并求出指定的函数值。',
                 'standard_ids': ['math.B2.1.2.2'], 'beyond_standard': False, 'beyond_reason': ''},
            ],
            'key_points': ['奇函数、偶函数的定义及图象的对称性', '用定义判断奇偶性的两步：先看定义域是否关于原点对称，再比较 f(-x) 与 f(x)'],
            'difficulties': [
                '定义中“对定义域内任意 x，-x 也在定义域内”是前提：学生常不看定义域就直接计算 f(-x)，如把 f(x)=x²（x∈[-1,2]）判为偶函数',
                '代入 -x 时符号出错，如把 (-x)³ 写成 x³、把 1/(-x) 写成 1/x',
            ],
            'activities': [
                {'name': '观察图象，提出问题', 'minutes': 5, 'objective_index': 0, 'evidence': '',
                 'description': '投影 y=x²、y=|x|、y=x³、y=1/x 的图象，请学生说出哪些图象关于 y 轴对称、哪些关于原点对称。追问：“关于 y 轴对称”能不能用函数值之间的关系来说？'},
                {'name': '由表到式，形成定义', 'minutes': 10, 'objective_index': 0,
                 'evidence': '学生填写的 f(x)=x² 与 f(x)=x³ 在 x=-3,-2,-1,1,2,3 处的函数值表及写出的规律，检验目标 1',
                 'description': '学生填写上述函数值表，发现 f(-x)=f(x) 与 f(-x)=-f(x)；教师用点 (x,f(x)) 与 (-x,f(-x)) 的位置关系说明几何意义，归纳偶函数定义，学生类比写出奇函数定义。强调“任意”二字和定义域关于原点对称。'},
                {'name': '辨析：定义域的作用', 'minutes': 7, 'objective_index': 1, 'evidence': '',
                 'description': '学生独立判断：f(x)=x²，x∈[-1,2] 是不是偶函数？f(x)=x³，x∈(-2,2] 是不是奇函数？同桌交流后，师生归纳判断奇偶性的两步。'},
                {'name': '例题讲练', 'minutes': 15, 'objective_index': 1,
                 'evidence': '例题 1 第 (3)(4) 小题的学生板演及同桌互查的书面过程，检验目标 2；例题 2 第 (2) 问的书面解答，检验目标 3',
                 'description': '例题 1 前两小题师生共同完成并规范书写，后两小题请两名学生板演、其余学生独立完成后同桌互查。例题 2 先让学生画草图说明 f(-1) 与 f(1) 的关系，再求解析式。'},
                {'name': '当堂检测', 'minutes': 5, 'objective_index': 1,
                 'evidence': '当堂检测两题的书面作答，检验目标 2 和目标 3', 'description': '学生独立完成当堂检测，教师巡视并收取。'},
                {'name': '课堂小结', 'minutes': 3, 'objective_index': -1, 'evidence': '',
                 'description': '学生用一句话分别说出奇函数、偶函数的定义和图象特征，以及判断奇偶性的两步。'},
            ],
            'examples': [
                {'objective_index': 1,
                 'problem': '判断下列函数的奇偶性：(1) f(x)=x⁴-2x²；(2) f(x)=x+1/x；(3) f(x)=x²+x；(4) f(x)=√(x-1)。',
                 'solution': '(1) 定义域为 R，关于原点对称；f(-x)=(-x)⁴-2(-x)²=x⁴-2x²=f(x)，所以 f(x) 是偶函数。\n'
                             '(2) 定义域为 {x|x≠0}，关于原点对称；f(-x)=-x+1/(-x)=-(x+1/x)=-f(x)，所以 f(x) 是奇函数。\n'
                             '(3) 定义域为 R；f(1)=2，f(-1)=0，f(-1)≠f(1) 且 f(-1)≠-f(1)，所以 f(x) 既不是奇函数也不是偶函数。\n'
                             '(4) 定义域为 [1,+∞)，不关于原点对称，所以 f(x) 既不是奇函数也不是偶函数。'},
                {'objective_index': 2,
                 'problem': '已知 f(x) 是定义在 R 上的奇函数，当 x>0 时，f(x)=x²-2x。(1) 求 f(-1)；(2) 求 x<0 时 f(x) 的解析式；(3) 求 f(0)。',
                 'solution': '(1) f(-1)=-f(1)=-(1-2)=1。\n'
                             '(2) 设 x<0，则 -x>0，f(-x)=(-x)²-2(-x)=x²+2x；因为 f(x) 是奇函数，f(x)=-f(-x)=-x²-2x。\n'
                             '(3) 由 f(-0)=-f(0) 得 f(0)=-f(0)，所以 f(0)=0。'},
            ],
            'exit_check': [
                {'objective_index': 1, 'question': '判断下列函数的奇偶性，写出判断过程：(1) f(x)=2x³-x；(2) f(x)=|x|+1，x∈[-2,2)。',
                 'answer': '(1) 定义域为 R，关于原点对称；f(-x)=-2x³+x=-f(x)，是奇函数。(2) 定义域 [-2,2) 中 -2 在内而 2 不在内，不关于原点对称，既不是奇函数也不是偶函数。'},
                {'objective_index': 2, 'question': '偶函数 f(x) 在 [0,3] 上的图象是依次连接点 (0,1)、(2,3)、(3,0) 的折线。(1) 画出 f(x) 在 [-3,0] 上的图象；(2) 求 f(-2)。',
                 'answer': '(1) 图象关于 y 轴对称：依次连接 (-3,0)、(-2,3)、(0,1) 的折线。(2) f(-2)=f(2)=3。'},
            ],
            'notes': '课标对奇偶性的要求是“了解”，本课不证明抽象函数的奇偶性，也不讲奇偶性与单调性的综合（放在下一课时）。学生写出“奇函数都有 f(0)=0”时要纠正：只有在 x=0 处有定义的奇函数才有 f(0)=0。',
        },
        'design_notes': [
            '目标用“说出”“判断”“画出”，不写“理解”“掌握”：课标条目是“了解奇偶性的概念和几何意义”。',
            '每条达成标准都能从书面作答直接判断，并写明题号和数量，如“两个小题都判断正确且写出两步”。',
            '难点直接来自学生基础（代入 -x 的符号错误），活动 3 专门安排定义域辨析。',
            '例题 1 四个小题分别对应偶、奇、非奇非偶（取特殊值）、定义域不对称四种情况，没有重复。',
            '目标 1 靠函数值表收集证据，目标 2、3 靠板演和当堂检测，每条目标都有书面证据。',
        ],
    },
    # ------------------------------------------------------------------ 物理
    {
        'id': 'ex-phys-centripetal',
        'case': {
            'subject': 'physics', 'grade': '高一', 'knowledge_module': '圆周运动', 'lesson': '向心力 第 1 课时',
            'lesson_scope': '通过实验探究向心力大小与质量、角速度、半径的关系；认识向心力是效果力，由某个力或几个力的合力提供；用牛顿第二定律分析匀速圆周运动',
            'learner_profile': '普通班，已学线速度、角速度和向心加速度 a=ω²r=v²/r；受力分析时常把向心力当成另外受到的一个力',
            'notes': '',
        },
        'standards': ['physics.B2.2.2.3'],
        'plan': {
            'objectives': [
                {'text': '能通过向心力演示器的控制变量实验，说出向心力大小与质量、半径成正比，与角速度的平方成正比，即 F=mω²r。',
                 'success_criterion': '在实验记录表中正确写出三组实验中保持不变的量和改变的量，并写出每组得出的关系（F 与 m、r 成正比，与 ω² 成正比）。',
                 'standard_ids': ['physics.B2.2.2.3'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能指出向心力是按作用效果命名的力，在具体情境中说出它由哪个力或哪几个力的合力提供。',
                 'success_criterion': '对转盘上的物块、汽车过拱形桥最高点、光滑水平面上用细线拴住的小球三个情境，画出受力图并写出向心力的来源，至少 2 个正确，且受力图中不画“向心力”。',
                 'standard_ids': ['physics.B2.2.2.3'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能对做匀速圆周运动的物体，沿半径方向列出牛顿第二定律方程，求解力或速度。',
                 'success_criterion': '当堂检测第 2 题列出 F=mv²/r（或 F=mω²r）并求出正确结果，带单位。',
                 'standard_ids': ['physics.B2.2.2.3'], 'beyond_standard': False, 'beyond_reason': ''},
            ],
            'key_points': ['向心力大小 F=mω²r=mv²/r 的实验探究', '向心力的来源分析：向心力是效果力，由实际受到的力提供'],
            'difficulties': [
                '学生把向心力当成物体另外受到的力，受力图里多画一个“向心力”',
                '演示器的塔轮由皮带连接时两轮边缘线速度相等，角速度之比等于半径的反比，学生容易弄反',
            ],
            'activities': [
                {'name': '情境引入，提出猜想', 'minutes': 4, 'objective_index': 0, 'evidence': '',
                 'description': '学生用细绳拴橡皮塞在头顶上方甩动，体会转得越快、绳越长，手受的拉力越大；猜想向心力大小与哪些因素有关。'},
                {'name': '控制变量，实验探究', 'minutes': 14, 'objective_index': 0,
                 'evidence': '各组实验记录表中的三组数据和结论，检验目标 1',
                 'description': '用向心力演示器分三组实验：① 质量不同，角速度和半径相同；② 半径不同，质量和角速度相同；③ 角速度不同（塔轮半径比 2:1，角速度比 1:2），质量和半径相同。学生读标尺格数之比，填记录表，得出比例关系；师生再由 F=ma 与 a=ω²r 推出 F=mω²r，与实验结论对照。'},
                {'name': '辨析向心力的来源', 'minutes': 10, 'objective_index': 1,
                 'evidence': '三个情境的受力图（书面），检验目标 2',
                 'description': '学生独立画转盘上随盘匀速转动的物块、汽车过拱形桥最高点、光滑水平面上细线拴住的小球的受力图，写出向心力由什么力提供；展示画了“向心力”的错误受力图，讨论它错在哪里。'},
                {'name': '例题讲练', 'minutes': 10, 'objective_index': 2,
                 'evidence': '例题 2 的学生书面解答，检验目标 3',
                 'description': '例题 1 师生共同分析、规范书写；例题 2 学生先独立列方程，再请一名学生讲解，强调先确定圆心和半径方向、选指向圆心为正方向。'},
                {'name': '当堂检测', 'minutes': 5, 'objective_index': 1,
                 'evidence': '当堂检测两题的书面作答，检验目标 2 和目标 3', 'description': '学生独立完成，教师收取。'},
                {'name': '课堂小结', 'minutes': 2, 'objective_index': -1, 'evidence': '',
                 'description': '学生说出向心力的大小公式和“效果力”的含义，以及分析圆周运动问题的步骤。'},
            ],
            'examples': [
                {'objective_index': 2,
                 'problem': '质量 m=0.2 kg 的小物块放在水平转盘上，到转轴的距离 r=0.5 m，随转盘以角速度 ω=2 rad/s 匀速转动，物块与转盘保持相对静止。求物块所受摩擦力的大小和方向。',
                 'solution': '物块在竖直方向受重力和支持力，二者平衡；水平方向只受静摩擦力，它提供向心力。\nf=mω²r=0.2×2²×0.5 N=0.4 N，方向沿半径指向转轴。'},
                {'objective_index': 2,
                 'problem': '质量为 1000 kg 的汽车以 10 m/s 的速度通过半径为 50 m 的拱形桥最高点，g 取 10 m/s²。求桥面对汽车的支持力。',
                 'solution': '在最高点，汽车受重力 mg（向下）和支持力 N（向上），合力指向圆心（向下）提供向心力。\n以向下为正：mg-N=mv²/R，\nN=mg-mv²/R=1000×10 N-1000×10²/50 N=10000 N-2000 N=8000 N，方向竖直向上。\n由牛顿第三定律，汽车对桥面的压力为 8000 N，小于汽车重力。'},
            ],
            'exit_check': [
                {'objective_index': 1,
                 'question': '用细线拴一个小球，使它在光滑水平面上做匀速圆周运动。下列说法正确的是（ ）\nA. 小球受重力、支持力、拉力和向心力四个力\nB. 小球的向心力由细线的拉力提供\nC. 小球所受合力为零\nD. 半径不变、角速度增大时，细线拉力不变',
                 'answer': 'B'},
                {'objective_index': 2,
                 'question': '质量为 0.5 kg 的小球用长 0.4 m 的细线拴住，在光滑水平面上以 2 m/s 的线速度做匀速圆周运动。求细线的拉力。',
                 'answer': '拉力提供向心力：T=mv²/r=0.5×2²/0.4 N=5 N。'},
            ],
            'notes': '演示器只能读出标尺格数之比，得到的是比例关系；提醒学生塔轮用皮带连接时线速度相等。离心现象放到下一课时。',
        },
        'design_notes': [
            '目标 1 对应课标“通过实验探究并了解”，证据是实验记录表而不是口头回答。',
            '难点 1（多画向心力）同时进入活动 3 的错例辨析和当堂检测第 1 题的 A 选项，形成闭环。',
            '两道例题的数据都实际算过：0.2×4×0.5=0.4 N；10000-1000×100/50=8000 N。',
            '例题和检测覆盖水平面上的摩擦力和拉力、竖直面内的重力与支持力的合力，不同来源各有一例。',
        ],
    },
    # ------------------------------------------------------------------ 化学
    {
        'id': 'ex-chem-ionic',
        'case': {
            'subject': 'chemistry', 'grade': '高一', 'knowledge_module': '离子反应', 'lesson': '离子反应 第 2 课时',
            'lesson_scope': '离子反应的实质；离子方程式的书写（写、拆、删、查）；复分解型离子反应发生的条件',
            'learner_profile': '普通班，已学电解质和电离方程式，初中学过复分解反应发生的条件；判断哪些物质能拆成离子时常出错',
            'notes': '',
        },
        'standards': ['chemistry.B2.2.3', 'chemistry.B2.R2'],
        'plan': {
            'objectives': [
                {'text': '能结合 Na₂SO₄ 溶液分别与 KCl、BaCl₂ 溶液混合的实验，说明离子反应的实质是溶液中某些离子的数目减少。',
                 'success_criterion': '能写出或画出两次混合前后溶液中存在的离子，指出 Na₂SO₄ 与 BaCl₂ 混合时 Ba²⁺、SO₄²⁻ 减少，并据此说明 Na⁺、Cl⁻ 为什么不写进离子方程式。',
                 'standard_ids': ['chemistry.B2.2.3'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能按“写、拆、删、查”写出常见酸、碱、盐之间复分解反应的离子方程式，正确判断哪些物质拆成离子。',
                 'success_criterion': '当堂检测第 1 题三个离子方程式中至少两个完全正确（拆分、原子守恒、电荷守恒都对）。',
                 'standard_ids': ['chemistry.B2.R2'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能根据是否生成沉淀、气体或水，判断两种溶液混合后能否发生离子反应。',
                 'success_criterion': '当堂检测第 2 题四组溶液中至少三组判断正确，并写出生成的沉淀、气体或水。',
                 'standard_ids': ['chemistry.B2.2.3'], 'beyond_standard': False, 'beyond_reason': ''},
            ],
            'key_points': ['离子反应的实质', '离子方程式的书写步骤和拆分规则'],
            'difficulties': [
                '判断哪些物质拆成离子：强酸、强碱和可溶性盐拆；单质、氧化物、气体、沉淀、水和弱酸弱碱不拆，学生常把 CaCO₃、H₂O 拆开',
                '同时生成两种沉淀的反应（如 CuSO₄ 与 Ba(OH)₂）只写出一种',
            ],
            'activities': [
                {'name': '对比实验引入', 'minutes': 6, 'objective_index': 0, 'evidence': '',
                 'description': '演示 Na₂SO₄ 溶液与 KCl 溶液混合（无明显现象）、Na₂SO₄ 溶液与 BaCl₂ 溶液混合（生成白色沉淀）。学生写出四种盐的电离方程式，列出混合前溶液中的离子。'},
                {'name': '分析离子反应的实质', 'minutes': 8, 'objective_index': 0,
                 'evidence': '学生画的两次混合前后离子示意图，检验目标 1',
                 'description': '学生画出两次混合前后溶液中离子的示意图，讨论哪些离子数目减少；得出离子反应的概念和 Ba²⁺+SO₄²⁻=BaSO₄↓，对比说明第一次混合没有离子减少，所以没有发生反应。'},
                {'name': '离子方程式的书写', 'minutes': 12, 'objective_index': 1,
                 'evidence': '例题 2 的学生书面作答，检验目标 2',
                 'description': '以例题 1 讲解“写、拆、删、查”四步，师生归纳拆分规则；学生独立完成例题 2，展示只写一种沉淀的错误答案并讨论。'},
                {'name': '归纳反应发生的条件', 'minutes': 10, 'objective_index': 2,
                 'evidence': '学生对四组溶液能否反应的书面预测和理由，检验目标 3',
                 'description': '给出 NaOH 与 HCl、Na₂CO₃ 与 HCl、NaCl 与 KNO₃、CuSO₄ 与 NaOH 四组溶液，学生先书面预测能否反应、生成什么，再观察教师演示，对照预测归纳“生成沉淀、气体或水”三个条件。'},
                {'name': '当堂检测', 'minutes': 6, 'objective_index': 1,
                 'evidence': '当堂检测两题的书面作答，检验目标 2 和目标 3', 'description': '学生独立完成，同桌交换批改后教师收取。'},
                {'name': '课堂小结', 'minutes': 3, 'objective_index': -1, 'evidence': '',
                 'description': '学生说出离子反应的实质、书写四步和发生条件。'},
            ],
            'examples': [
                {'objective_index': 1, 'problem': '写出碳酸钙与稀盐酸反应的离子方程式。',
                 'solution': '写：CaCO₃+2HCl=CaCl₂+H₂O+CO₂↑\n拆：CaCO₃+2H⁺+2Cl⁻=Ca²⁺+2Cl⁻+H₂O+CO₂↑（CaCO₃ 难溶，H₂O、CO₂ 不拆）\n删：CaCO₃+2H⁺=Ca²⁺+H₂O+CO₂↑\n查：两边各原子数相等；电荷左边 +2、右边 +2，守恒。'},
                {'objective_index': 1, 'problem': '写出硫酸铜溶液与氢氧化钡溶液反应的离子方程式。',
                 'solution': 'CuSO₄+Ba(OH)₂=Cu(OH)₂↓+BaSO₄↓，两种产物都是沉淀，都不拆；反应物都可溶，拆成离子。\n离子方程式：Cu²⁺+SO₄²⁻+Ba²⁺+2OH⁻=Cu(OH)₂↓+BaSO₄↓。只写 Ba²⁺+SO₄²⁻=BaSO₄↓ 是错的，漏掉了 Cu(OH)₂ 沉淀。'},
            ],
            'exit_check': [
                {'objective_index': 1, 'question': '写出下列反应的离子方程式：(1) 盐酸与氢氧化钠溶液；(2) 碳酸钠溶液与盐酸；(3) 氯化钡溶液与碳酸钠溶液。',
                 'answer': '(1) H⁺+OH⁻=H₂O；(2) CO₃²⁻+2H⁺=H₂O+CO₂↑；(3) Ba²⁺+CO₃²⁻=BaCO₃↓。'},
                {'objective_index': 2, 'question': '判断下列各组溶液混合后能否发生离子反应，能反应的写出生成的沉淀、气体或水：① KNO₃ 与 NaCl；② AgNO₃ 与 NaCl；③ K₂CO₃ 与 HNO₃；④ Ba(OH)₂ 与 HCl。',
                 'answer': '① 不能，没有沉淀、气体或水生成；② 能，生成 AgCl 沉淀；③ 能，生成 CO₂ 和 H₂O；④ 能，生成 H₂O。'},
            ],
            'notes': '微溶物的拆分只提一句：澄清石灰水中的 Ca(OH)₂ 拆，石灰乳不拆，不展开。离子共存放到下一课时。',
        },
        'design_notes': [
            '目标 1 用一组对照实验（有反应 / 无反应）引出“离子数目减少”，而不是直接给定义。',
            '难点 2 用例题 2 的错例专门处理；检测第 2 题第 ① 组是“不能反应”的反例，避免学生只会判断“能”。',
            '所有方程式都检查了原子守恒和电荷守恒。',
        ],
    },
    # ------------------------------------------------------------------ 生物
    {
        'id': 'ex-bio-respiration',
        'case': {
            'subject': 'biology', 'grade': '高一', 'knowledge_module': '细胞呼吸', 'lesson': '有氧呼吸 第 1 课时',
            'lesson_scope': '有氧呼吸三个阶段的场所、物质变化和能量变化；有氧呼吸的总反应式；有氧呼吸中能量的去向',
            'learner_profile': '普通班，已学线粒体的结构和 ATP；对同位素标记法只有初步印象',
            'notes': '',
        },
        'standards': ['biology.B1.2.2.4'],
        'plan': {
            'objectives': [
                {'text': '能说出有氧呼吸三个阶段的场所、反应物和产物，并写出有氧呼吸的总反应式。',
                 'success_criterion': '完成三个阶段的对照表（场所、反应物、产物、释放能量多少），错误不超过 1 处，并正确写出总反应式（标明酶和能量）。',
                 'standard_ids': ['biology.B1.2.2.4'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能用同位素追踪的思路，说出 O₂ 中的氧和葡萄糖中的氧在有氧呼吸中的去向。',
                 'success_criterion': '能答出 ¹⁸O₂ 中的 ¹⁸O 最先出现在水中、发生在第三阶段，并说出 CO₂ 中的氧来自葡萄糖和参与第二阶段的水。',
                 'standard_ids': ['biology.B1.2.2.4'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能根据数据说明有氧呼吸释放的能量只有少部分储存在 ATP 中，大部分以热能形式散失。',
                 'success_criterion': '能根据教材数据算出储存在 ATP 中的能量约占 34%，并说出其余能量以热能形式散失、可用于维持体温。',
                 'standard_ids': ['biology.B1.2.2.4'], 'beyond_standard': False, 'beyond_reason': ''},
            ],
            'key_points': ['有氧呼吸三个阶段的场所和物质、能量变化', '有氧呼吸的总反应式'],
            'difficulties': [
                '总反应式两边都有水，学生想把水约去，说明没有理解第二阶段消耗水、第三阶段生成水',
                '追踪氧原子去向时把 O₂ 中的氧和葡萄糖中的氧混为一谈',
            ],
            'activities': [
                {'name': '情境引入', 'minutes': 4, 'objective_index': -1, 'evidence': '',
                 'description': '提问：剧烈运动时为什么呼吸加快？吸入的 O₂ 在细胞里做什么用？引出有氧呼吸。'},
                {'name': '阅读建构三个阶段', 'minutes': 14, 'objective_index': 0,
                 'evidence': '小组完成的三个阶段对照表，检验目标 1',
                 'description': '学生阅读教材有氧呼吸过程图，小组完成对照表：第一阶段在细胞质基质，葡萄糖分解为丙酮酸和少量 [H]，释放少量能量；第二阶段在线粒体基质，丙酮酸和水彻底分解为 CO₂ 和 [H]，释放少量能量；第三阶段在线粒体内膜，[H] 与 O₂ 结合生成水，释放大量能量。教师结合线粒体结构图定位场所，师生由三个阶段写出总反应式。'},
                {'name': '追踪氧原子的去向', 'minutes': 10, 'objective_index': 1,
                 'evidence': '问题链的书面回答，检验目标 2',
                 'description': '问题链：① 用 ¹⁸O 标记 O₂，¹⁸O 最先出现在哪种物质中？② CO₂ 中的氧从哪里来？③ 总反应式两边都有水，为什么不能约去？学生书面作答后讨论，结合例题 1 归纳。'},
                {'name': '能量去向', 'minutes': 7, 'objective_index': 2,
                 'evidence': '学生的计算结果和书面解释，检验目标 3',
                 'description': '给出教材数据：1 mol 葡萄糖彻底氧化分解释放 2870 kJ 能量，其中约 977.28 kJ 储存在 ATP 中。学生计算比例，讨论其余能量的去向和对恒温动物的意义。'},
                {'name': '当堂检测', 'minutes': 6, 'objective_index': 0,
                 'evidence': '当堂检测两题的书面作答，检验目标 1 和目标 2', 'description': '学生独立完成，教师收取。'},
                {'name': '课堂小结', 'minutes': 4, 'objective_index': -1, 'evidence': '',
                 'description': '学生用对照表复述三个阶段，说出总反应式中两边的水分别来自哪个阶段。'},
            ],
            'examples': [
                {'objective_index': 1, 'problem': '用 ¹⁸O 标记葡萄糖中的氧，让细胞进行有氧呼吸，¹⁸O 会出现在 CO₂ 中还是生成的水中？说明理由。',
                 'solution': '出现在 CO₂ 中。第一阶段葡萄糖分解为丙酮酸，葡萄糖中的氧进入丙酮酸；第二阶段丙酮酸和水分解为 CO₂，丙酮酸中的氧进入 CO₂；第三阶段生成的水中的氧全部来自 O₂，所以 ¹⁸O 不会出现在生成的水中。'},
                {'objective_index': 2, 'problem': '1 mol 葡萄糖彻底氧化分解释放 2870 kJ 能量，其中约 977.28 kJ 储存在 ATP 中。计算储存在 ATP 中的能量所占比例，并说明其余能量的去向。',
                 'solution': '977.28÷2870≈0.34，约 34% 储存在 ATP 中；其余约 66% 以热能形式散失，一部分用于维持体温。'},
            ],
            'exit_check': [
                {'objective_index': 0, 'question': '有氧呼吸中，CO₂ 在哪个阶段、什么场所产生？O₂ 在哪个阶段、什么场所被消耗？',
                 'answer': 'CO₂ 在第二阶段产生，场所是线粒体基质；O₂ 在第三阶段被消耗，场所是线粒体内膜。'},
                {'objective_index': 1, 'question': '让小鼠吸入 ¹⁸O₂，一段时间后，小鼠体内最先出现 ¹⁸O 的化合物是（ ）\nA. 丙酮酸  B. CO₂  C. H₂O  D. 葡萄糖',
                 'answer': 'C'},
            ],
            'notes': '能量数据以所用教材版本为准（人教版 2019 年版为 977.28 kJ）。[H] 的化学本质（NADH）本课不展开；无氧呼吸放在下一课时。',
        },
        'design_notes': [
            '课标用“说明”，目标落在能写出、能追踪、能用数据解释，证据都是书面的。',
            '难点 1（水不能约去）在活动 3 的问题链和小结里各出现一次。',
            '例题 1 追踪葡萄糖中的氧，检测第 2 题追踪 O₂ 中的氧，两个方向互补，不重复。',
            '数据题给出原始数据让学生自己算，结论 34% 可以由给出的数据得到。',
        ],
    },
    # ------------------------------------------------------------------ 语文
    {
        'id': 'ex-chn-shishuo',
        'case': {
            'subject': 'chinese', 'grade': '高一', 'knowledge_module': '文言文阅读', 'lesson': '《师说》第 1 课时',
            'lesson_scope': '诵读并疏通《师说》第 1、2 段，积累“师”“所以”“受”“其”“于”等词语的意义和用法；梳理第 1、2 段的论证思路',
            'learner_profile': '普通班，学过《劝学》，能借助注释读懂浅易文言文，但一词多义和词类活用容易混淆',
            'notes': '',
        },
        'standards': ['chinese.G8.3', 'chinese.G4.3'],
        'plan': {
            'objectives': [
                {'text': '能借助注释和工具书疏通第 1、2 段，解释“师”“所以”“受”“其”“于”在文中的意义和用法，并翻译含有这些词的句子。',
                 'success_criterion': '当堂检测第 1 题四个加点词至少解释对三个，并准确翻译“师者，所以传道受业解惑也”（“所以”“受”译对）。',
                 'standard_ids': ['chinese.G8.3', 'chinese.G4.3'], 'beyond_standard': False, 'beyond_reason': ''},
                {'text': '能梳理第 1、2 段的论证思路：说出第 1 段的中心论点和择师标准，指出第 2 段三组对比的双方和作者得出的结论。',
                 'success_criterion': '在对比表中写出第 2 段三组对比的双方和结论，三组中至少两组完整正确；能写出第 1 段的中心论点原句。',
                 'standard_ids': ['chinese.G8.3'], 'beyond_standard': False, 'beyond_reason': ''},
            ],
            'key_points': ['“师”“其”等词语的一词多义和词类活用', '第 2 段的对比论证'],
            'difficulties': [
                '“师”在文中有名词“老师”、名词作动词“学习、从师”、意动“以……为师”等用法，学生容易混淆',
                '第 2 段三组对比的对象不同，学生容易只看到“古今对比”一组',
            ],
            'activities': [
                {'name': '导入与背景', 'minutes': 3, 'objective_index': -1, 'evidence': '',
                 'description': '由《劝学》“君子博学而日参省乎己”引入；介绍写作缘由：李蟠“不拘于时，学于余”，韩愈“作《师说》以贻之”，以及当时士大夫“耻学于师”的风气。'},
                {'name': '诵读正音', 'minutes': 7, 'objective_index': -1, 'evidence': '',
                 'description': '学生自由朗读后指名朗读，正音：贻（yí）、谀（yú）、郯（tán）子、苌（cháng）弘、老聃（dān）、蟠（pán）；读出句中停顿，如“师者，/所以/传道受业解惑也”。'},
                {'name': '疏通文意', 'minutes': 15, 'objective_index': 0,
                 'evidence': '各组在课本上的词语批注和教师抽查时学生的口头翻译，检验目标 1（书面证据见当堂检测）',
                 'description': '小组借助注释疏通第 1、2 段，圈出“师”“其”在文中的每一处，分类说明用法；教师抽查重点句的翻译，结合例题 1 归纳“师”的用法。'},
                {'name': '梳理论证思路', 'minutes': 12, 'objective_index': 1,
                 'evidence': '学生完成的第 2 段对比表，检验目标 2',
                 'description': '学生找出第 1 段的中心论点和择师标准（“道之所存，师之所存也”），再填写第 2 段对比表：对比的双方、各自的做法、作者的结论；讨论对比论证的作用和作者批判的对象。'},
                {'name': '当堂检测', 'minutes': 5, 'objective_index': 0,
                 'evidence': '当堂检测两题的书面作答，检验目标 1 和目标 2', 'description': '学生独立完成，教师收取。'},
                {'name': '小结与作业', 'minutes': 3, 'objective_index': -1, 'evidence': '',
                 'description': '学生说出本课积累的词语和第 2 段的三组对比；课后背诵第 1 段。'},
            ],
            'examples': [
                {'objective_index': 0, 'problem': '说出下列句中“师”的意义和用法：① 古之学者必有师；② 吾从而师之；③ 师道之不传也久矣。',
                 'solution': '① 名词，老师；② 意动用法，以……为师、拜……为师；③ “师道”指从师学习的风尚。'},
                {'objective_index': 1, 'problem': '分析第 2 段第一组对比：“古之圣人，其出人也远矣，犹且从师而问焉；今之众人，其下圣人也亦远矣，而耻学于师。”',
                 'solution': '对比双方是“古之圣人”和“今之众人”：圣人远远超出一般人，尚且从师请教；众人远不如圣人，却以向老师学习为耻。结论是“圣益圣，愚益愚”，说明从师与否决定了人的贤愚。'},
            ],
            'exit_check': [
                {'objective_index': 0, 'question': '1. 解释加点词：① 所以传道受业解惑也（受）② 其闻道也固先乎吾（乎）③ 耻学于师（于）④ 夫庸知其年之先后生于吾乎（庸）。翻译：师者，所以传道受业解惑也。',
                 'answer': '① 受，通“授”，传授；② 乎，相当于“于”，比；③ 于，向；④ 庸，岂、哪里。翻译：老师，是用来传授道理、教授学业、解答疑惑的人。'},
                {'objective_index': 1, 'question': '2. 第 2 段第三组对比中，“巫医乐师百工之人”和“士大夫之族”在从师问题上有什么不同？作者对此是什么态度？',
                 'answer': '巫医乐师百工之人不以互相学习为耻，士大夫之族却以从师为耻、讥笑别人从师；作者认为士大夫的见识反而不如他们所看不起的人，“其可怪也欤”，表达了讽刺和批判。'},
            ],
            'notes': '第 3、4 段（孔子从师和写作缘由）放在第 2 课时。“其”的语气副词用法（“其可怪也欤”）只点出，不要求学生系统归纳。',
        },
        'design_notes': [
            '文言课的目标落在“解释、翻译、梳理”上，达成标准写明数量，可以从书面作答判断。',
            '例题对语文来说是“案例材料 + 分析要点”，引文已与原文逐字核对。',
            '难点 2（只看到一组对比）由对比表逐组填写来处理。',
            '正音只列真正容易读错的字，不堆砌。',
        ],
    },
]


def to_stored(plan):
    """输出格式（objective_index）→ 系统保存后的格式（objective_ids），供硬检查使用。"""
    objs = [{**o, 'id': f'O{i + 1}'} for i, o in enumerate(plan['objectives'])]
    conv = lambda x: {**{k: v for k, v in x.items() if k != 'objective_index'},  # noqa: E731
                      'objective_ids': [f"O{x['objective_index'] + 1}"] if x.get('objective_index', -1) >= 0 else []}
    return {**plan, 'objectives': objs, 'activities': [conv(a) for a in plan['activities']],
            'examples': [conv(e) for e in plan['examples']], 'exit_check': [conv(e) for e in plan['exit_check']],
            'curriculum': {'ids': sorted({i for o in objs for i in o['standard_ids']})}}


def render(item):
    p, c = item['plan'], item['case']
    lines = [f"## {c['lesson']}（{c['grade']}·{c['knowledge_module']}）", '',
             f"- 本课时内容：{c['lesson_scope']}", f"- 学生基础：{c['learner_profile']}",
             f"- 课标条目：{'、'.join(item['standards'])}", '', '### 教学目标', '']
    for i, o in enumerate(p['objectives'], 1):
        lines += [f"{i}. {o['text']}", f"   - 达成标准：{o['success_criterion']}"]
    lines += ['', '### 重点', ''] + [f'- {x}' for x in p['key_points']]
    lines += ['', '### 难点', ''] + [f'- {x}' for x in p['difficulties']]
    lines += ['', '### 课堂活动', '', '| 环节 | 用时 | 对应目标 | 做法 | 收集的证据 |', '|---|---|---|---|---|']
    for a in p['activities']:
        goal = f"目标 {a['objective_index'] + 1}" if a['objective_index'] >= 0 else '—'
        lines.append(f"| {a['name']} | {a['minutes']} 分钟 | {goal} | {a['description']} | {a['evidence'] or '—'} |")
    lines += ['', '### 例题', '']
    for i, e in enumerate(p['examples'], 1):
        lines += [f"**例题 {i}**（目标 {e['objective_index'] + 1}）{e['problem']}", '', '解答：' + e['solution'].replace('\n', '  \n'), '']
    lines += ['### 当堂检测', '']
    for i, e in enumerate(p['exit_check'], 1):
        lines += [f"{i}.（目标 {e['objective_index'] + 1}）{e['question']}".replace('\n', '  \n'), '', f"答案：{e['answer']}", '']
    lines += ['### 备注', '', p['notes'], '', '### 设计说明（为什么这样写）', ''] + [f'- {x}' for x in item['design_notes']]
    return '\n'.join(lines)


def main():
    from edu_core.workflow.schemas import LessonPlanOutput

    from ..hard import plan_checks

    out_jsonl = (HERE / 'lesson_plans.jsonl').open('w', encoding='utf-8')
    md = ['# 高质量教案示例', '', '人工编写，格式与系统生成的教案一致。主题避开评测集的 22 个课时。写法依据见 build_plans.py 顶部说明。', '']
    for item in PLANS:
        LessonPlanOutput.model_validate(item['plan'])  # 格式与系统一致
        minutes = sum(a['minutes'] for a in item['plan']['activities'])
        fails = [(n, d) for n, ok, d in plan_checks({**item['case'], 'questions': {}}, to_stored(item['plan'])) if not ok]
        print(item['id'], f'{minutes} 分钟', '硬检查全过' if not fails else f'硬检查未过：{fails}')
        out_jsonl.write(json.dumps(item, ensure_ascii=False) + '\n')
        md += [render(item), '', '---', '']
    (HERE / 'lesson_plans.md').write_text('\n'.join(md), encoding='utf-8')


if __name__ == '__main__':
    main()
