// Copies in a collection row that are not allocated to a physical Card List.
// Matches the collection API's available_quantity and the unfiled summary.
export function collectionItemLooseCopies(item) {
  const allocated = Number(item?.allocated_quantity) || 0
  const available = item?.available_quantity == null
    ? Math.max((Number(item?.quantity) || 0) - allocated, 0)
    : Number(item.available_quantity) || 0
  return Math.max(available, 0)
}

// Total owned copies per printing across split condition/finish rows.
export function collectionPrintingQuantities(items) {
  const totals = new Map()
  for (const item of items) {
    const cardId = item.card_id || item.card?.id
    totals.set(cardId, (totals.get(cardId) || 0) + (Number(item.quantity) || 0))
  }
  return totals
}
