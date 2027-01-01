import { bulkAddBinderEntries } from '../api/client'

export const BINDER_BULK_ADD_CHUNK_SIZE = 500

export function buildBinderBulkAddItems(items = [], isWishlist = false) {
  return items.map(item => (
    isWishlist
      ? {
          card_id: item.id,
          quantity: item.quantity,
          ...(item.variant ? { variant: item.variant } : {}),
        }
      : { collection_item_id: item.id, quantity: item.quantity }
  ))
}

export async function addBinderSelection({ binderId, items = [], isWishlist = false, send = bulkAddBinderEntries }) {
  const succeededIds = []
  const failed = []
  for (let start = 0; start < items.length; start += BINDER_BULK_ADD_CHUNK_SIZE) {
    const chunk = items.slice(start, start + BINDER_BULK_ADD_CHUNK_SIZE)
    try {
      const result = await send(binderId, buildBinderBulkAddItems(chunk, isWishlist))
      const failures = new Map((result?.failed || []).map(entry => [entry.index, entry.detail]))
      chunk.forEach((item, index) => {
        if (failures.has(index)) failed.push({ id: item.id, reason: failures.get(index) })
        else succeededIds.push(item.id)
      })
    } catch (error) {
      // Nothing after a rejected chunk is attempted, and every remaining item is
      // reported as failed so the picker keeps the whole selection.
      for (let rest = start; rest < items.length; rest += BINDER_BULK_ADD_CHUNK_SIZE) {
        for (const item of items.slice(rest, rest + BINDER_BULK_ADD_CHUNK_SIZE)) {
          failed.push({ id: item.id, reason: error })
        }
      }
      break
    }
  }
  return { succeededIds, failed }
}
