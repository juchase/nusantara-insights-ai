"""Canonical version declarations for MF05 generation identity.

Version labels are intentionally explicit and must be bumped when the
corresponding material behavior changes. They are contract identifiers, not
claims that source code or external model artifacts were checksum-verified.
"""

from app.services.insight_generation_identity import LlmConfiguration, PipelineVersions
from app.services.llm_service import (
    MAX_PROMPT_CHARS,
    MAX_TOKENS,
    MODEL_ID,
    STREAM,
    TEMPERATURE,
)


CURRENT_PIPELINE_VERSIONS = PipelineVersions(
    aggregation="aggregation-v1",
    rules="rules-v1",
    prompt="prompt-v1",
    output_contract="insight-output-v1",
    llm_policy="safe-generate-v1",
)

# llm_service exposes a mutable model alias, but no immutable artifact hash or
# revision. Keep this explicitly unknown until the serving artifact is pinned.
CURRENT_LLM_CONFIGURATION = LlmConfiguration(
    model_identifier=MODEL_ID,
    temperature=TEMPERATURE,
    max_tokens=MAX_TOKENS,
    max_prompt_chars=MAX_PROMPT_CHARS,
    stream=STREAM,
    model_artifact_version=None,
)
