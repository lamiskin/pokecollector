import { describe, expect, it, vi } from 'vitest'
import { addBinderSelection, buildBinderBulkAddItems, BINDER_BULK_ADD_CHUNK_SIZE } from './binderBulkAdd'

const items = count => Array.from({ length: count }, (_, index) => ({
  id: index + 1,
  quantity: 1,
}))

describe('buildBinderBulkAddItems', () => {
  it('sends exact collection items for collection binders', () => {
    expect(buildBinderBulkAddItems([{ id: 7, quantity: 3, variant: 'Holo' }], false)).toEqual([
      { collection_item_id: 7, quantity: 3 },
    ])
  })

  it('sends card ids and finishes for planned binders', () => {
    expect(buildBinderBulkAddItems([
      { id: 'sv1-1_en', quantity: 2, variant: 'Normal' },
      { id: 'sv1-2_en', quantity: 1 },
    ], true)).toEqual([
      { card_id: 'sv1-1_en', quantity: 2, variant: 'Normal' },
      { card_id: 'sv1-2_en', quantity: 1 },
    ])
  })
})

describe('addBinderSelection', () => {
  it.each([
    ['collection', false],
    ['planned', true],
  ])('sends 158 %s items in one call', async (_label, isWishlist) => {
    const selection = items(158)
    const send = vi.fn().mockResolvedValue({ added: 158, updated: 0, failed: [] })

    const result = await addBinderSelection({ binderId: 11, items: selection, isWishlist, send })

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(11, buildBinderBulkAddItems(selection, isWishlist))
    expect(send.mock.calls[0][1]).toHaveLength(158)
    expect(result.succeededIds).toEqual(selection.map(item => item.id))
    expect(result.failed).toEqual([])
  })

  it('splits 501 items into two sequential calls', async () => {
    const selection = items(501)
    const send = vi.fn()
      .mockResolvedValueOnce({ added: 500, updated: 0, failed: [] })
      .mockResolvedValueOnce({ added: 1, updated: 0, failed: [] })

    const result = await addBinderSelection({ binderId: 11, items: selection, send })

    expect(BINDER_BULK_ADD_CHUNK_SIZE).toBe(500)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0][1]).toHaveLength(500)
    expect(send.mock.calls[1][1]).toHaveLength(1)
    expect(result.succeededIds).toHaveLength(501)
  })

  it('maps failed indexes back to the selected item ids', async () => {
    const selection = items(3)
    const send = vi.fn().mockResolvedValue({
      added: 1,
      updated: 1,
      failed: [{ index: 1, detail: 'Only 0 unallocated copies remain for this collection item' }],
    })

    const result = await addBinderSelection({ binderId: 11, items: selection, send })

    expect(result.succeededIds).toEqual([1, 3])
    expect(result.failed).toEqual([
      { id: 2, reason: 'Only 0 unallocated copies remain for this collection item' },
    ])
  })

  it('marks a rejected chunk and every later chunk failed without rejecting', async () => {
    const selection = items(1001)
    const error = new Error('Request failed')
    const send = vi.fn()
      .mockResolvedValueOnce({ added: 500, updated: 0, failed: [] })
      .mockRejectedValueOnce(error)

    const result = await addBinderSelection({ binderId: 11, items: selection, send })

    expect(send).toHaveBeenCalledTimes(2)
    expect(result.succeededIds).toEqual(selection.slice(0, 500).map(item => item.id))
    expect(result.failed).toHaveLength(501)
    expect(result.failed[0]).toEqual({ id: 501, reason: error })
    expect(result.failed.at(-1)).toEqual({ id: 1001, reason: error })
  })
})
