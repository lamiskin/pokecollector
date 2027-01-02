import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({
  fetchScanCrop: vi.fn(),
  fetchScanJobItemImage: vi.fn(),
  fetchScanJobItemImageBlob: vi.fn(),
}))

const client = await import('../api/client')
const { clearScanCropCache, fetchScanCropCached } = await import('./useScanItemPhoto')

const result = (size = 'thumb') => ({
  blob: new Blob([`crop-${size}`]),
  source: 'collectorvision',
  edge: 'clear',
  cutOff: '0',
})

describe('scan crop fetch deduplication', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    clearScanCropCache()
  })

  it('fetches one thumbnail once for repeat mounts of the same item', async () => {
    client.fetchScanCrop.mockResolvedValue(result('thumb'))
    const [first, second] = await Promise.all([
      fetchScanCropCached('stem-1', { size: 'thumb' }),
      fetchScanCropCached('stem-1', { size: 'thumb' }),
    ])
    const third = await fetchScanCropCached('stem-1', { size: 'thumb' })
    expect(client.fetchScanCrop).toHaveBeenCalledTimes(1)
    expect(client.fetchScanCrop).toHaveBeenCalledWith('stem-1', { size: 'thumb' })
    expect(first).toBe(second)
    expect(third).toBe(first)
  })

  it('keeps the thumbnail and full crops separate and different items apart', async () => {
    client.fetchScanCrop.mockImplementation((stem, options) => Promise.resolve(result(options.size)))
    await fetchScanCropCached('stem-1', { size: 'thumb' })
    await fetchScanCropCached('stem-1', { size: 'full' })
    await fetchScanCropCached('stem-2', { size: 'thumb' })
    expect(client.fetchScanCrop).toHaveBeenCalledTimes(3)
    expect(client.fetchScanCrop).toHaveBeenNthCalledWith(1, 'stem-1', { size: 'thumb' })
    expect(client.fetchScanCrop).toHaveBeenNthCalledWith(2, 'stem-1', { size: 'full' })
    expect(client.fetchScanCrop).toHaveBeenNthCalledWith(3, 'stem-2', { size: 'thumb' })
  })

  it('does not cache a failed fetch, so the next mount can retry', async () => {
    client.fetchScanCrop
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(result('thumb'))
    await expect(fetchScanCropCached('stem-1', { size: 'thumb' })).rejects.toThrow('offline')
    const retried = await fetchScanCropCached('stem-1', { size: 'thumb' })
    expect(retried.blob).toBeInstanceOf(Blob)
    expect(client.fetchScanCrop).toHaveBeenCalledTimes(2)
  })

  it('shares an in-flight request instead of issuing a second one', async () => {
    let resolveRequest
    client.fetchScanCrop.mockReturnValue(new Promise(resolve => { resolveRequest = resolve }))
    const first = fetchScanCropCached('stem-1', { size: 'thumb' })
    const second = fetchScanCropCached('stem-1', { size: 'thumb' })
    expect(client.fetchScanCrop).toHaveBeenCalledTimes(1)
    resolveRequest(result('thumb'))
    await expect(first).resolves.toMatchObject({ source: 'collectorvision' })
    await expect(second).resolves.toMatchObject({ source: 'collectorvision' })
  })
})
