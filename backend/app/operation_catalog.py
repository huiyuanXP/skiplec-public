"""Import this module to register all Operations. Add one import here for each new group."""

import app.chat.pi_agent.document_operations  # noqa: F401
import app.document_parsing.image_retry  # noqa: F401
import app.document_parsing.job_operations  # noqa: F401
import app.document_parsing.recording_operations  # noqa: F401
import app.document_parsing.slides_operations  # noqa: F401
import app.document_parsing.submission_kinds  # noqa: F401
import app.kernel.acceptance_operations  # noqa: F401
import app.kernel.artifact_operations  # noqa: F401
import app.kernel.checkpoint_operations  # noqa: F401
import app.kernel.plugin_document_operations  # noqa: F401
import app.kernel.proposal_operations  # noqa: F401
import app.kernel.recipe_operations  # noqa: F401
import app.learning.knowledge_change_operations  # noqa: F401
import app.learning.knowledge_operations  # noqa: F401
import app.learning.knowledge_previews  # noqa: F401
import app.learning.progress_operations  # noqa: F401
import app.note_generation.chaptered.recipe  # noqa: F401
import app.note_generation.enrichment.operations  # noqa: F401
import app.note_generation.render_operations  # noqa: F401
import app.note_generation.step_jobs  # noqa: F401
import app.note_generation.step_operations  # noqa: F401
import app.notes.edit_operations  # noqa: F401
import app.notes.source_operations  # noqa: F401
import app.notes.submission_kinds  # noqa: F401
import app.paper_reader.folder_operations  # noqa: F401
import app.paper_reader.order_operations  # noqa: F401
import app.paper_reader.paper_operations  # noqa: F401
import app.paper_reader.placement_operations  # noqa: F401
import app.paper_reader.submission_kinds  # noqa: F401
import app.plugin_host.agent_operations  # noqa: F401
import app.plugin_host.lifecycle_operations  # noqa: F401
import app.plugin_host.model_operations  # noqa: F401
import app.shared.suggested_prompts_operations  # noqa: F401
import app.validator_catalog  # noqa: F401
from app.kernel.recipes import check_catalog

check_catalog()
