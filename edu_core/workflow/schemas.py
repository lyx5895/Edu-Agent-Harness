"""Structured outputs the workflow asks the model for (validated with pydantic in llm.py)."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field

from edu_core.subjects import QUESTION_TYPES

QuestionType = Literal[tuple(QUESTION_TYPES)]  # type: ignore[valid-type]


class ObjectiveDraft(BaseModel):
    text: str = Field(max_length=200)
    success_criterion: str = Field(max_length=300)
    # The standard items the objective rests on. Inferred goals choose them in the same call as the goal itself.
    standard_ids: list[str] = Field(default_factory=list)


class PointDraft(BaseModel):
    description: str = Field(max_length=300)
    score: float = Field(gt=0, le=60)
    check_kind: Literal['none', 'numeric', 'algebra', 'chem_equation']
    check_expected: str = Field(max_length=120)


class QuestionDraft(BaseModel):
    type: QuestionType
    stem: str = Field(max_length=3000)
    options: list[str]
    answer_key: str = Field(max_length=200)
    accepted: list[str]
    reference: str = Field(max_length=3000)
    objective_index: int
    target_pattern_index: int
    points: list[PointDraft]


class QuestionSet(BaseModel):
    questions: list[QuestionDraft]


class FieldSuggestion(BaseModel):
    """One drafted value for a teacher input (AI 提示); the teacher edits it before saving."""

    text: str = Field(max_length=600)


class StandardPick(BaseModel):
    ids: list[str]
    note: str = Field(max_length=200)


class InferredGoals(BaseModel):
    objectives: list[ObjectiveDraft]


class PaperOutlineItem(BaseModel):
    """One question as it appears on the paper, listed before any is expanded so none is skipped."""

    no: str = Field(default='', max_length=20)  # 试卷原题号，照抄
    stem_start: str = Field(default='', max_length=80)


class ImportedQuestionDraft(BaseModel):
    no: str = Field(default='', max_length=20)  # 对应 outline 的原题号
    type: QuestionType
    stem: str = Field(max_length=3000)
    options: list[str]
    answer_key: str = Field(max_length=200)
    accepted: list[str]
    reference: str = Field(max_length=3000)
    objective_index: int
    target_pattern_index: int
    points: list[PointDraft]


class ImportedPaper(BaseModel):
    # Field order is the order the model writes: outline first, then every question, then the inferred goals.
    # Writing goals first let the model summarise and stop after a "representative" question.
    # Defaults only matter to pydantic; strict_schema makes every field required for the model.
    outline: list[PaperOutlineItem] = Field(default_factory=list)
    questions: list[ImportedQuestionDraft]
    objectives: list[ObjectiveDraft]


class QualityOutput(BaseModel):
    tests_objective: bool
    objective_note: str = Field(max_length=200)
    in_scope: bool
    scope_note: str = Field(max_length=200)
    difficulty: Literal['基础', '中等', '较难']
    issues: list[str]  # must be fixed before use: these make a question 需核对


class SolveOutput(BaseModel):
    answer: str = Field(max_length=4000)
    final_answer: str = Field(max_length=300)
    # given numbers that the given raw data cannot produce (e.g. an entropy impossible for 8 samples)
    data_issue: str = Field(default='', max_length=300)


class AgreeOutput(BaseModel):
    """Does an independent solution reach the reference answer's conclusion? One judgement, not a grading."""

    consistent: bool
    note: str = Field(default='', max_length=200)


class Evidence(BaseModel):
    eid: str
    quote: str = Field(max_length=300)


class PatternDraft(BaseModel):
    name: str = Field(max_length=80)
    description: str = Field(max_length=400)
    tags: list[str]
    evidence: list[Evidence]
    existing_pattern: str


class FollowUp(BaseModel):
    question: str = Field(max_length=400)
    why: str = Field(max_length=300)


class AnalysisOutput(BaseModel):
    summary: str = Field(max_length=800)
    patterns: list[PatternDraft]
    insufficient: list[FollowUp]


class Pitfall(BaseModel):
    name: str = Field(max_length=80)
    description: str = Field(max_length=400)
    question_nos: list[int]


class Activity(BaseModel):
    name: str = Field(max_length=60)
    minutes: int = Field(ge=0, le=90)
    description: str = Field(max_length=400)
    objective_index: int
    evidence: str = Field(default='', max_length=200)  # what this step collects to judge the objective


class PlanExample(BaseModel):
    objective_index: int
    problem: str = Field(max_length=1500)
    solution: str = Field(max_length=2500)


class ExitCheck(BaseModel):
    objective_index: int
    question: str = Field(max_length=800)
    answer: str = Field(max_length=800)


class PlanObjective(ObjectiveDraft):
    standard_ids: list[str]
    beyond_standard: bool
    beyond_reason: str = Field(max_length=200)


class LessonPlanOutput(BaseModel):
    objectives: list[PlanObjective]
    key_points: list[str]
    difficulties: list[str]
    activities: list[Activity]
    # Only what a teacher needs to teach from: 例题 and 当堂检测. 关键提问, 作业 and 板书 were dropped again: they
    # depend on each teacher's habits and mostly added text to read and redo.
    examples: list[PlanExample] = []
    exit_check: list[ExitCheck] = []
    notes: str = Field(max_length=600)


class PlanReview(BaseModel):
    issues: list[str]  # must be fixed before teaching, written for the teacher; no suggestions for plans


class ReviewSection(BaseModel):
    pattern_index: int
    title: str = Field(max_length=80)
    key_steps: list[str]
    typical_quote: str = Field(max_length=300)
    error_analysis: str = Field(max_length=800)
    follow_up: list[str]


class ReviewOutput(BaseModel):
    focus: list[str]
    sections: list[ReviewSection]
    closing: str = Field(max_length=600)


class ExplainOutput(BaseModel):
    focus: list[str]
    steps: list[str]
    pitfalls: list[str]
    answer_comment: str = Field(max_length=1200)
    quotes: list[str]
    follow_up: list[str]


class RevisedPart(BaseModel):
    text: str = Field(max_length=600)
    success_criterion: str = Field(max_length=300)
    name: str = Field(max_length=60)
    minutes: int = Field(ge=0, le=90)
    description: str = Field(max_length=400)
    items: list[str]
    question: str = Field(default='', max_length=1500)  # an example's problem or an exit-check question
    answer: str = Field(default='', max_length=2500)  # its solution or answer


class PitfallOutput(BaseModel):
    pitfalls: list[Pitfall]
