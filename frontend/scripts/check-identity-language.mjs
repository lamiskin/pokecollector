// Guards the Mixed-session language choice (src/utils/identityLanguage.js)
// against the numbers measured on the Dev corpus (2026-12-03).
// Run with: node scripts/check-identity-language.mjs
import { readFileSync } from 'node:fs'
import {
  LANGUAGE_SWITCH_MARGIN,
  createLanguageChooser,
} from '../src/utils/identityLanguage.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const answer = (en, ja) => ({
  en: [{ name: 'Card', number: '1', set: 'EN set', score: en, lang: 'en' }],
  ja: [{ name: 'Card', number: '2', set: 'JA set', score: ja, lang: 'ja' }],
})

// How far the Japanese catalogue led on the 63 English cards a both-catalogue
// search misnamed (out of 327 English scans), and on three real Japanese cards.
const TRAPPED_ENGLISH_LEADS = [
  0.0004, 0.0011, 0.0017, 0.0018, 0.0023, 0.0026, 0.0029, 0.0033, 0.0038, 0.0039, 0.0043, 0.0046, 0.0055,
  0.0066, 0.007, 0.007, 0.0071, 0.0079, 0.0081, 0.0085, 0.0089, 0.009, 0.0094, 0.0109, 0.012, 0.0122, 0.0123,
  0.0125, 0.0126, 0.0139, 0.0142, 0.0174, 0.0177, 0.0178, 0.018, 0.0198, 0.02, 0.0203, 0.0203, 0.0214, 0.0229,
  0.0238, 0.027, 0.0278, 0.0288, 0.0289, 0.0293, 0.03, 0.03, 0.033, 0.0359, 0.0364, 0.0371, 0.0371, 0.0403,
  0.0423, 0.0436, 0.0436, 0.0445, 0.0475, 0.0485, 0.0502, 0.0546,
]
const JAPANESE_LEADS = [0.0266, 0.0113, 0.0379]

check('the switch margin is above every trapped English lead',
  Math.max(...TRAPPED_ENGLISH_LEADS) < LANGUAGE_SWITCH_MARGIN)
check('... and a single margin could not have told them apart (Japanese cards lead by less)',
  Math.min(...JAPANESE_LEADS) < Math.max(...TRAPPED_ENGLISH_LEADS))

// An English pile shaped like the corpus: 327 cards, 63 of them led by the
// Japanese catalogue, three answers each.
{
  const chooser = createLanguageChooser()
  let wrong = 0
  let trapped = 0
  for (let card = 0; card < 327; card += 1) {
    const lead = card % 5 === 2 && trapped < 63 ? TRAPPED_ENGLISH_LEADS[trapped++] : -0.03
    for (let i = 0; i < 3; i += 1) {
      if (chooser.choose(answer(0.82, 0.82 + lead)).lang !== 'en') wrong += 1
    }
  }
  check('an English pile is named in English throughout', wrong === 0, `${wrong} answers in Japanese`)
  check('... with every trapped card in it', trapped === 63)
}

// A Japanese pile: the vote turns within a few answers.
{
  const chooser = createLanguageChooser()
  const picks = []
  for (let card = 0; card < 12; card += 1) {
    for (let i = 0; i < 3; i += 1) picks.push(chooser.choose(answer(0.79, 0.79 + JAPANESE_LEADS[card % 3])).lang)
  }
  const firstJa = picks.indexOf('ja')
  check('a Japanese pile switches to Japanese after the first few answers', firstJa >= 0 && firstJa <= 3, String(firstJa))
  check('... and stays there', picks.slice(firstJa).every(lang => lang === 'ja'), picks.join(','))
}

// A clear lead still wins against the vote, both ways.
{
  const chooser = createLanguageChooser()
  for (let i = 0; i < 6; i += 1) chooser.choose(answer(0.85, 0.8))
  check('a Japanese answer far ahead is believed in an English session',
    chooser.choose(answer(0.7, 0.7 + LANGUAGE_SWITCH_MARGIN + 0.01)).lang === 'ja')
  const ja = createLanguageChooser()
  for (let i = 0; i < 6; i += 1) ja.choose(answer(0.8, 0.84))
  check('... and an English one in a Japanese session', ja.choose(answer(0.9, 0.8)).lang === 'en')
}

// Edges.
{
  const chooser = createLanguageChooser()
  check('no answer is no choice', chooser.choose({ en: [], ja: [] }) === null && chooser.choose(null) === null)
  check('a single catalogue is just that one', chooser.choose({ ja: answer(0, 0.8).ja }).lang === 'ja')
  for (let i = 0; i < 6; i += 1) chooser.choose(answer(0.5, 0.6))
  check('unconfident answers do not vote', chooser.votes.length === 1, JSON.stringify(chooser.votes))
  chooser.reset()
  check('a reset forgets the vote', chooser.votes.length === 0)
  const tie = createLanguageChooser()
  // Three votes (en, ja, en), and the answer judged votes too: 2-2.
  ;[answer(0.8, 0.79), answer(0.79, 0.8), answer(0.8, 0.79)].forEach(a => tie.choose(a))
  check('a tied vote leans English', tie.choose(answer(0.8, 0.82)).lang === 'en')
}

// The page uses it for answers that come back split by language.
{
  const page = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  check('the page chooses among split answers', page.includes('languageChooserRef.current.choose(rawResponse.byLanguage)'))
  check('... and records the choice', page.includes('chosenLang: languagePick?.lang ?? null'))
}

if (failures) {
  console.error(`${failures} identity language check(s) failed`)
  process.exit(1)
}
console.log(`identity language sanity check passed (${checks} checks)`)
