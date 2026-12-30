-- skiplec:statement
ALTER TABLE quiz_questions ADD COLUMN IF NOT EXISTS voided_at TIMESTAMPTZ;

-- skiplec:statement
UPDATE quiz_questions AS q
SET voided_at = a.voided_at
FROM knowledge_answers AS a
WHERE q.answer_id = a.id AND q.clerk_user_id = a.clerk_user_id
  AND a.voided_at IS NOT NULL AND q.voided_at IS NULL;

-- skiplec:statement
-- Keys stored before the strict parser lost their superscript: `2×103 m` reads as 2×10³ m.
UPDATE quiz_questions
SET expected_answer = regexp_replace(
    expected_answer,
    '^([+-]?\s*(?:[0-9]{1,3}(?:,[0-9]{3})+(?:\.[0-9]+)?|[0-9]+(?:\.[0-9]+)?|\.[0-9]+)\s*[x×*]\s*10)\s*\{?\s*([+-]?[0-9]+)(?:\s*\})?',
    '\1^\2'
)
WHERE question_type = 'numeric';
