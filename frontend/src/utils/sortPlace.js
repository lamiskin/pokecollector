// Destination text for the sort preview and check screens. A family unit
// shares one page and place object; a record only ever shows its own pocket
// from member_slots, never the other family members' pockets.

export function placeSlotFor(record, place) {
  if (!place || typeof place !== 'object') return null
  if (place.slot != null) {
    const own = Number(place.slot)
    if (Number.isFinite(own)) return own
  }
  const memberSlots = place.member_slots && typeof place.member_slots === 'object'
    ? place.member_slots
    : null
  const memberKey = record?.member_key != null
    ? String(record.member_key)
    : (record?.card_id != null ? String(record.card_id) : null)
  if (memberSlots) {
    if (memberKey == null) return null
    if (memberSlots[memberKey] == null) return null
    const own = Number(memberSlots[memberKey])
    return Number.isFinite(own) ? own : null
  }
  const slots = Array.isArray(place.slots) ? place.slots : []
  return slots.length === 1 ? Number(slots[0]) : null
}

export function formatPlaceText(t, binder, record, place) {
  if (!place || place.binder_id == null || place.page == null) {
    return t('sortCards.guide.placeNoBinder')
  }
  const slot = placeSlotFor(record, place)
  const slots = Array.isArray(place.slots) ? place.slots : []
  if (slot == null) {
    if (!place.member_slots && slots.length > 1) {
      return t('sortCards.guide.placeForSlots').replace('{binder}', binder)
        .replace('{page}', place.page).replace('{slots}', slots.join(', '))
    }
    return t('sortCards.guide.placeSlotUnknown')
      .replace('{binder}', binder).replace('{page}', place.page)
  }
  return t('sortCards.guide.placeFor')
    .replace('{binder}', binder)
    .replace('{page}', place.page)
    .replace('{slot}', slot)
}
