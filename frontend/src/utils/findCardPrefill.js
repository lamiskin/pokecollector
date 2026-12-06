// "Not one of these? Find the card": what the set-and-number picker starts with
// (2026-12-03). The scanner can misread a card and never offer it (a Gumshoos
// whose Pokédex "No. 0735" was read as its number); review then looks it up by
// set and number in the catalogue, in the scan's card language.
//
// Starting values, best first:
//   1. CollectorVision's answer, when it joined the candidates (`_source: 'cv'`):
//      its set and number.
//   2. Live scan's set hint (`captureDefaults.setId`) with the number read.
//   3. The scanner's reading: the set whose abbreviation is the set code it read,
//      else the one set whose printed total matches the total it read; and the
//      number it read.
//   4. The scanner's top candidate's set.
// Every value stays editable. Pure: scripts/check-find-card.mjs drives it.

const normalise = value => String(value ?? '').trim().toLowerCase()

export function scanLanguage(item) {
  for (const match of item?.matches || []) {
    const lang = match?.lang || match?._lang
    if (lang) return String(lang)
  }
  return String(item?.recognized?.language || 'en')
}

const readNumber = recognized => {
  const raw = recognized?.number_local ?? String(recognized?.number ?? '').split('/')[0]
  return String(raw ?? '').trim().replace(/^0+(?=\d)/, '')
}

export function findCardPrefill({ item, sets = [] } = {}) {
  const lang = scanLanguage(item)
  const inLanguage = (Array.isArray(sets) ? sets : []).filter(set => !set?.lang || set.lang === lang)
  const camera = (item?.matches || []).find(match => match?._source === 'cv' && match.set_id)
  if (camera) {
    return { lang, setId: String(camera.set_id), number: String(camera.number ?? '').replace(/^0+(?=\d)/, '') }
  }
  const recognized = item?.recognized || {}
  const number = readNumber(recognized)
  // Live scan's set hint: the collector said which set these are from.
  const hinted = item?.captureDefaults?.setId
  if (hinted) return { lang, setId: String(hinted), number }
  const code = normalise(recognized.set_code)
  const byCode = code ? inLanguage.find(set => normalise(set.abbreviation) === code) : null
  if (byCode) return { lang, setId: byCode.tcg_set_id, number }
  const total = Number(String(recognized.number ?? '').split('/')[1] ?? recognized.number_total)
  if (Number.isFinite(total) && total > 0) {
    const byTotal = inLanguage.filter(set => Number(set.printed_total) === total)
    if (byTotal.length === 1) return { lang, setId: byTotal[0].tcg_set_id, number }
  }
  const topSet = normalise(item?.matches?.[0]?.set)
  const byName = topSet ? inLanguage.find(set => normalise(set.name) === topSet) : null
  return { lang, setId: byName?.tcg_set_id || '', number }
}

/** Sets for the picker: newest first, with a label that tells reprints apart. */
export function setOptions(sets = [], lang = 'en') {
  return (Array.isArray(sets) ? sets : [])
    .filter(set => set?.tcg_set_id && (!set.lang || set.lang === lang))
    .slice()
    .sort((a, b) => String(b.release_date || '').localeCompare(String(a.release_date || '')))
    .map(set => ({
      value: set.tcg_set_id,
      label: [set.name, set.abbreviation ? `(${set.abbreviation})` : null, set.printed_total ? `· ${set.printed_total}` : null]
        .filter(Boolean).join(' '),
    }))
}
