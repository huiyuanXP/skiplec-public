"""Calibration points for final notes, shared by validation and evaluation."""

from dataclasses import dataclass


@dataclass(frozen=True)
class AcceptanceThresholds:
    min_letters: int = 80  # Short definitions often consist mostly of borrowed terms.
    min_han: float = 0.1  # Chinese explanations may retain many English terms.
    max_han_english: float = 0.5  # A majority allows bilingual glosses in English notes.
    min_kana: float = 0.05  # Technical Japanese often uses kanji for the main concepts.
    min_hangul: float = 0.1  # Korean particles survive even in terminology-heavy notes.
    min_page_chars: int = 5  # Ignore page numbers and isolated OCR fragments.
    page_warn: float = 0.5  # Flag notes missing most of the deck for review.
    # Among 15 local notes, every note with valid slide citations covered at least 75%.
    # The three at 0% cited replaced decks. Apply the same floor to zero and sparse coverage.
    page_reject: float = 0.1
    missing_page_limit: int = 12  # Keep the list of sample page keys readable in repair prompts.
    window_seconds: int = 300  # A lecture topic often spans several minutes of speech.
    transcript_warn: float = 0.5  # Sparse timestamps are a prompt to review the missing topics.
    min_word_chars: int = 3  # Shorter Latin words are often articles or variable names.
    # In 11 real notes with 227 citations, at most 30% of the deck matched the nearby text better
    # than the cited page. After shuffling, 25% to 58% of citations fell in the worse half.
    min_rank_pages: int = 5  # Small decks offer too few distinct ranks.
    weak_rank_fraction: float = 0.5
    min_letters_per_citation: int = 10  # Real notes explain far more; a bare reference list has less.
    unsupported_reject: float = 0.25
    min_unsupported: int = 5  # Isolated mismatches are weak evidence of citation stuffing.


THRESHOLDS = AcceptanceThresholds()
