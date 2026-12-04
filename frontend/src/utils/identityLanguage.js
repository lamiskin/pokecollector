// Mixed-language Live scan sessions: whose answer to believe, English or
// Japanese (2026-12-03).
//
// CollectorVision's English and Japanese catalogues hold the same artwork for
// most cards, so one crop scores almost the same in both. On the Dev corpus
// (327 English scans), searching both catalogues named 63 English cards as
// their Japanese printing: the Japanese catalogue led by 0.0004 to 0.055. On
// three real Japanese cards it led by 0.011 to 0.038, the same range, so no
// single score margin separates them.
//
// Across a session the signal is clear, though: Japanese "won" on only 19% of
// the English cards and on all three Japanese ones. So the language is decided
// by a vote of the recent answers' raw winners, and a single answer follows the
// vote unless the other catalogue leads it by LANGUAGE_SWITCH_MARGIN (0.06, above
// the largest lead seen on a trapped English card). Before there are enough
// votes, English is assumed.
//
// Pure and DOM-free: scripts/check-identity-language.mjs drives it.

export const LANGUAGE_VOTE_WINDOW = 12
export const LANGUAGE_VOTE_MIN = 3
export const LANGUAGE_SWITCH_MARGIN = 0.06
// Only confident answers vote (the identity rule's own minimum).
export const LANGUAGE_VOTE_MIN_SCORE = 0.7
export const LANGUAGE_FALLBACK = 'en'

const bestOf = matches => (Array.isArray(matches) && Number.isFinite(matches[0]?.score) ? matches[0].score : null)

export function createLanguageChooser({
  windowSize = LANGUAGE_VOTE_WINDOW,
  minVotes = LANGUAGE_VOTE_MIN,
  margin = LANGUAGE_SWITCH_MARGIN,
  minScore = LANGUAGE_VOTE_MIN_SCORE,
  fallback = LANGUAGE_FALLBACK,
} = {}) {
  let votes = []

  const prior = available => {
    if (votes.length >= minVotes) {
      const counts = new Map()
      for (const lang of votes) counts.set(lang, (counts.get(lang) || 0) + 1)
      const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1])
      const tied = ranked.filter(([, count]) => count === ranked[0][1]).map(([lang]) => lang)
      const lead = tied.includes(fallback) ? fallback : tied[0]
      if (available.includes(lead)) return lead
    }
    return available.includes(fallback) ? fallback : null
  }

  return {
    /**
     * `byLanguage`: `{ en: [matches], ja: [matches] }`, best first. Returns
     * `{ lang, matches, prior, rawWinner, lead }`, or null with no answer.
     */
    choose(byLanguage) {
      const entries = Object.entries(byLanguage || {})
        .map(([lang, matches]) => [lang, matches, bestOf(matches)])
        .filter(([, , score]) => score != null)
      if (!entries.length) return null
      const [rawWinner, , rawScore] = entries.reduce((best, entry) => (entry[2] > best[2] ? entry : best))
      if (rawScore >= minScore) votes = [...votes, rawWinner].slice(-windowSize)
      const expected = prior(entries.map(([lang]) => lang))
      const expectedScore = expected ? entries.find(([lang]) => lang === expected)[2] : null
      const lead = expectedScore == null ? null : rawScore - expectedScore
      const lang = expected != null && lead < margin ? expected : rawWinner
      return { lang, matches: byLanguage[lang], prior: expected, rawWinner, lead }
    },
    get votes() {
      return [...votes]
    },
    reset() {
      votes = []
    },
  }
}
