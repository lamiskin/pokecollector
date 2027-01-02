import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api/client', () => ({
  fetchScanCrop: vi.fn(),
  fetchScanJobItemImage: vi.fn(),
  fetchScanJobItemImageBlob: vi.fn(),
}))

const client = await import('../api/client')
const { fetchScanPhotoToKeep } = await import('./useScanItemPhoto')

const crop = new Blob(['crop'])
const upload = new Blob(['upload'])
const item = { id: 7, has_image: true, imageStem: 'abc' }

describe('fetchScanPhotoToKeep', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    client.fetchScanJobItemImageBlob.mockResolvedValue(upload)
  })

  it('keeps the full straightened crop when CollectorVision made it and the card is not cut off', async () => {
    client.fetchScanCrop.mockResolvedValue({ blob: crop, source: 'collectorvision', edge: 'clear', cutOff: '0' })
    await expect(fetchScanPhotoToKeep(3, item)).resolves.toBe(crop)
    expect(client.fetchScanCrop).toHaveBeenCalledWith('abc', { tone: 'catalogue', size: 'full' })
    expect(client.fetchScanJobItemImageBlob).not.toHaveBeenCalled()
  })

  it('keeps a complete card flush with the photo edge (only cut-off rejects the crop)', async () => {
    client.fetchScanCrop.mockResolvedValue({ blob: crop, source: 'collectorvision', edge: 'flush', cutOff: '0' })
    await expect(fetchScanPhotoToKeep(3, item)).resolves.toBe(crop)
    expect(client.fetchScanJobItemImageBlob).not.toHaveBeenCalled()
  })

  it('keeps the upload when the crop is cut off or unverified', async () => {
    client.fetchScanCrop.mockResolvedValue({ blob: crop, source: 'collectorvision', edge: 'flush', cutOff: '1' })
    await expect(fetchScanPhotoToKeep(3, item)).resolves.toBe(upload)
    client.fetchScanCrop.mockResolvedValue({ blob: crop, source: 'collectorvision', edge: 'unknown', cutOff: '0' })
    await expect(fetchScanPhotoToKeep(3, item)).resolves.toBe(upload)
  })

  it('keeps the upload when the crop is the phone fallback', async () => {
    client.fetchScanCrop.mockResolvedValue({ blob: crop, source: 'phone', edge: 'clear' })
    await expect(fetchScanPhotoToKeep(3, item)).resolves.toBe(upload)
    expect(client.fetchScanJobItemImageBlob).toHaveBeenCalledWith(3, 7)
  })

  it('keeps the upload when there is no crop (Live scan off, abstained)', async () => {
    client.fetchScanCrop.mockRejectedValue(new Error('404'))
    await expect(fetchScanPhotoToKeep(3, item)).resolves.toBe(upload)
  })

  it('asks for no crop without a stem, and returns null without a photo', async () => {
    await expect(fetchScanPhotoToKeep(3, { id: 7, has_image: true })).resolves.toBe(upload)
    expect(client.fetchScanCrop).not.toHaveBeenCalled()
    await expect(fetchScanPhotoToKeep(3, { id: 7, has_image: false })).resolves.toBe(null)
  })

  it('returns null when neither picture can be fetched', async () => {
    client.fetchScanCrop.mockRejectedValue(new Error('404'))
    client.fetchScanJobItemImageBlob.mockRejectedValue(new Error('gone'))
    await expect(fetchScanPhotoToKeep(3, item)).resolves.toBe(null)
  })

  it('surfaces a failed photo fetch when asked, but keeps 404 and no image absent', async () => {
    client.fetchScanCrop.mockRejectedValue(new Error('404'))
    const failure = { response: { status: 500 } }
    client.fetchScanJobItemImageBlob.mockRejectedValue(failure)
    await expect(fetchScanPhotoToKeep(3, item, { throwOnError: true })).rejects.toEqual(failure)
    client.fetchScanJobItemImageBlob.mockRejectedValue({ response: { status: 404 } })
    await expect(fetchScanPhotoToKeep(3, item, { throwOnError: true })).resolves.toBe(null)
    await expect(fetchScanPhotoToKeep(3, { id: 7, has_image: false }, { throwOnError: true })).resolves.toBe(null)
  })
})
