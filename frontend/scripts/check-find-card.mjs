// Guards "Not one of these? Find the card" (src/utils/findCardPrefill.js) and
// its wiring. Run with: node scripts/check-find-card.mjs
import { readFileSync } from 'node:fs'
import { findCardPrefill, scanLanguage, setOptions } from '../src/utils/findCardPrefill.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const equal = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected), `${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)

const sets = [
  { tcg_set_id: 'sv03', name: 'Obsidian Flames', abbreviation: 'OBF', printed_total: 197, lang: 'en', release_date: '2023-08-11' },
  { tcg_set_id: 'sm1', name: 'Sun & Moon', abbreviation: 'SUM', printed_total: 149, lang: 'en', release_date: '2017-02-03' },
  { tcg_set_id: 'SV8a', name: 'テラスタルフェスex', abbreviation: null, printed_total: 187, lang: 'ja', release_date: '2024-12-06' },
]
// The 2026-12-03 Gumshoos: the scanner read the Pokédex number as the card number.
const gumshoos = {
  recognized: { name: 'Gumshoos', number: '0735/197', number_local: '0735', set_code: 'STK', language: 'en' },
  matches: [{ id: 'sm1-110_en', name: 'Gumshoos GX', set: 'Sun & Moon', number: '110', lang: 'en' }],
}

equal('CollectorVision\'s answer fills set and number',
  findCardPrefill({ item: { ...gumshoos, matches: [...gumshoos.matches, { id: 'sv03-177_en', set_id: 'sv03', number: '177', lang: 'en', _source: 'cv' }] }, sets }),
  { lang: 'en', setId: 'sv03', number: '177' })
equal('without it, an unknown set code falls back to the one set with that printed total',
  findCardPrefill({ item: gumshoos, sets }), { lang: 'en', setId: 'sv03', number: '735' })
equal('Live scan\'s set hint wins over the scanner\'s set reading',
  findCardPrefill({ item: { ...gumshoos, captureDefaults: { setId: 'sm1' } }, sets }), { lang: 'en', setId: 'sm1', number: '735' })
equal('a known set code wins',
  findCardPrefill({ item: { ...gumshoos, recognized: { ...gumshoos.recognized, set_code: 'sum', number: '110/149' } }, sets }).setId, 'sm1')
equal('otherwise the top candidate\'s set',
  findCardPrefill({ item: { ...gumshoos, recognized: { name: 'Gumshoos' } }, sets }).setId, 'sm1')
equal('nothing known leaves the set to choose', findCardPrefill({ item: { recognized: {}, matches: [] }, sets }).setId, '')
equal('the language is the scan\'s', scanLanguage({ matches: [{ _lang: 'ja' }] }), 'ja')
equal('only that language\'s sets are offered, newest first', setOptions(sets, 'en').map(o => o.value), ['sv03', 'sm1'])
check('... labelled so reprints are told apart', setOptions(sets, 'en')[0].label === 'Obsidian Flames (OBF) · 197')

{
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const review = read('../src/components/ScanReview.jsx')
  const queue = read('../src/pages/ScanQueue.jsx')
  const dialog = read('../src/components/FindCardDialog.jsx')
  check('every open scan, including a failed one, offers "Not one of these?"',
    review.includes("t('scanner.findCardNotListed')")
      && review.includes("onFindCard && (noMatches || item.status === 'failed')"))
  check('candidates the scanner did not offer show where they came from as an icon on the card',
    review.includes("Icon: Camera,\n    key: 'scanner.candidateFromCamera',") && review.includes("Icon: Pointer,\n    key: 'scanner.candidateFromYou',")
      && review.includes('title={t(key)}') && review.includes('aria-label={t(key)}'))
  check('... the camera in gold, so it stands out', review.includes('bg-[#f5c842] text-[#1a1405]'))
  const css = read('../src/index.css')
  check('... and it sparkles on a loop', review.includes("className: 'cv-sparkle ") && review.includes('cv-sparkle-shine') && review.includes('cv-sparkle-star')
    && /\.cv-sparkle \{\s*animation: cv-sparkle-glow [^;]*infinite/.test(css))
  check('... but not for reduced motion', /prefers-reduced-motion: reduce\)[^}]*\.cv-sparkle,[^{]*\{\s*animation: none/.test(css))
  check('the pick joins the candidates, then the ordinary add', dialog.includes('await addScanCandidate(jobId, item.id, card.id)')
    && /onPicked=\{\(updatedItem, match\) => \{[\s\S]{0,300}?setAddSelection\(\{\s*item: updatedItem,\s*match,/.test(queue))
}

if (failures) {
  console.error(`${failures} find card check(s) failed`)
  process.exit(1)
}
console.log(`find card sanity check passed (${checks} checks)`)
