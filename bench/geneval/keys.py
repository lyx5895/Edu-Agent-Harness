"""评测专用密钥：和线上服务分开扣额度。

先读环境变量 EDU_LLM_API_KEY_EVAL；没有就去密钥文件里找同名一行（默认 .envs/edu.env，可用 EDU_ENV_FILE 指定）。
都没有时直接报错，不退回线上的 EDU_LLM_API_KEY，免得评测悄悄用掉线上额度。
"""

from __future__ import annotations

import os
from pathlib import Path

NAME = 'EDU_LLM_API_KEY_EVAL'


def eval_api_key() -> str:
    key = os.getenv(NAME, '').strip()
    if key:
        return key
    path = Path(os.getenv('EDU_ENV_FILE', '.envs/edu.env'))
    if path.is_file():
        for line in path.read_text(encoding='utf-8').splitlines():
            name, sep, value = line.strip().removeprefix('export ').partition('=')
            if sep and name.strip() == NAME:
                return value.strip().strip('"\'')
    raise SystemExit(f'{NAME} 未设置：在 {path} 里加一行 {NAME}=...，或设同名环境变量（评测不使用线上的 EDU_LLM_API_KEY）')
