# 教案与出题质量评测（geneval）

用固定的一组课时，走一遍真实的“写教案 → 确认 → 按目标出题”流程（含系统自带的审题、自检和自动重写），
再从三个层面打分，用来比较生成模型、提示词和流程改动。

## 文件

| 文件 | 作用 |
|---|---|
| `cases.jsonl` | 22 个课时：数学 7、物理 4、化学 3、生物 2、语文 2、英语、政治、历史、人工智能各 1；每个课时写明年级、本课时内容、学生基础、老师说明、题型和难度，`tags` 标出考察点（计算、数据自洽、薄弱班、实验班、老师限制、要求超纲、带材料等） |
| `run.py` | 生成。每次运行用独立的临时数据库；MODEL 只替换 `generator` 角色，其余角色与线上默认一致 |
| `hard.py` | 程序硬检查（不调模型）：目标数、活动时长、小结、每条目标有收集途径、例题和检测数量、字段名泄漏、课标条目；题量、题型、评分要点、选择题答案与选项、填空题答案、数值核对、系统自检遗留、同目标题干雷同、同目标题型单一 |
| `judge.py` | 模型评分：两个不同家族的模型独立解题并与参考答案比对；评委按评分表逐条判“通过/不通过”并写理由 |
| `pairwise.py` | 成对比较：同一课时两版题组放在一起，评委逐项判哪组更好（交换顺序评两次），输出胜/平/负和胜率。比较两版出题流程时用它 |
| `summarize.py` | 汇总成 Markdown：总表、评分表各项通过率、按学科、失败明细 |
| `calib.py` | 人工校准：导出题目和教案让老师按同一评分表标注，统计评委与人工的一致率 |
| `keys.py` | 读取评测专用密钥 `EDU_LLM_API_KEY_EVAL`；没配置时报错，不退回线上密钥 |
| `exemplars/` | 人工编写的高质量教案示例（主题避开评测集），供人工打分作参照；`python -m bench.geneval.exemplars.build_plans` 校验格式并导出 jsonl / md |

## 用法

```bash
# 评测用单独的密钥 EDU_LLM_API_KEY_EVAL，和线上服务分开扣额度：
# 在 .envs/edu.env 里加一行 EDU_LLM_API_KEY_EVAL=...（或设同名环境变量）；没配置时直接报错，不会退回线上的 EDU_LLM_API_KEY
OUT=reports/teacher-testing/geneval    # 运行结果不入库（.gitignore）
python -m bench.geneval.run $OUT/r1.gen.jsonl 1 DeepSeek-V4.1-Flash DeepSeek-V4-Pro-0813 --workers 8
python -m bench.geneval.judge $OUT/r1.gen.jsonl $OUT/r1.scores.jsonl
python -m bench.geneval.summarize $OUT/r1.scores.jsonl --md $OUT/r1.md
# 比较两版（同一批课时）：A、B 文件里有多个模型时用 --a-model / --b-model 指定
python -m bench.geneval.pairwise $OUT/new.gen.jsonl $OUT/old.gen.jsonl $OUT/new-vs-old.jsonl --md $OUT/new-vs-old.md
# CourseMaker（coursemaker-tw）的结果先转换：在 coursemaker-tw 下运行 scripts/k12_eval_batch.sh RUN，再
# server/.venv/bin/python scripts/k12_geneval_export.py RUN $OUT/tw-RUN.gen.jsonl；教案是 Markdown，judge/hard 直接读
python -m bench.geneval.calib export $OUT/r1.scores.jsonl $OUT/r1.gen.jsonl $OUT/calib.csv
python -m bench.geneval.calib agree $OUT/calib.csv
```

`run.py` 可断点续跑（已成功的不重跑）；`judge.py` 按内容缓存模型判定，重跑只补新的。

## 打分口径

- **评分表投票**：每项默认判 3 次取多数（`--votes`，用评委模型的默认温度）；结果里 `votes` 记录几次判通过。第 1 次沿用旧缓存。
- **成对胜率（pairwise.py）**：比较两版时优先看它。绝对通过率在两次运行之间有噪声，难度、认知层级这类判断和人工一致率低
  （直接判难度与真实难度的相关接近 0，见参考），成对比较只问“哪组更好”，更稳定。每个课时评两次并交换甲乙顺序，
  “顺序一致”太低的维度说明评委自己也拿不准。

- **题目全过**：程序硬检查全部通过 + 两个解题模型都与参考答案一致 + 评分表 7 项全部通过。
- **教案通过**：教案和题组的硬检查全部通过 + 评分表 8 项全部通过。
- **参考答案错 / 存疑**：两个独立解题都与参考答案不一致记“错”，只有一个不一致记“存疑”。
  解题模型也会错，“存疑”要人工看；“错”的可信度高得多。
- **难度符合**：评委判断的难度与要求一致的比例。只作参考，不计入“全过”——研究表明模型直接判断题目难度不可靠，
  更可靠的是用不同水平的模拟学生作答估计答对率（见下方参考文献），这是下一步要加的。
- 评委和解题模型避开被测生成模型和系统审题模型（claude-sonnet-5-5）的家族：默认评委 gpt-6-luna（2026-12-12 起，之前是 gpt-5.5；换评委后分数不能和旧报告直接比），
  解题 gemini-3.1-pro-preview 和 qwen3.8-max。比较 GPT / Gemini / Qwen 系列作为生成模型时要换评委，否则有自家偏好。

## 校准

评委的判定在用于决策前要和人工对一遍：`calib export` 抽一半评委判“不通过”、一半“全通过”的题，
老师在 CSV 里按同一评分表填 1/0。一致率低于约 80%、或人工判不通过而评委漏掉较多的评分项，先改评委提示词或不用。

## 已知局限

- 课时都是“新授课 + 课堂练习”，还没有覆盖带“上一课时学情”的续课、复习课和只出练习（无教案）的路径。
- 评委只看文本，不检查图形题；生成内容也不含图。
- 每个课时每个模型的结果有随机性，比较模型时至少跑 2 次看波动。

## 参考

- EQGBench（中文初中数理化出题评测）：https://arxiv.org/html/2508.10005v1
- EduBench（中文教育场景，含出题与教学材料生成，12 个维度）：https://arxiv.org/html/2505.16160v4
- LessonBench-V1（教案到课堂内容，STEM）：https://arxiv.org/html/2607.13041
- SciEval（基于 EQuIP 量规的 K-12 科学教学材料评测）：https://arxiv.org/pdf/2604.25472
- L2-Bench / TutorBench（每个样本配“通过/不通过”细则，由模型评委判）：https://arxiv.org/pdf/2607.08842 ，https://arxiv.org/html/2510.02663
- 用模拟学生估计题目难度：https://arxiv.org/pdf/2601.09953
- 不要用 BLEU/ROUGE 评题目，要看答案唯一、无歧义：https://aclanthology.org/2026.aimecon-wip.44.pdf
