// Stands in for src/api/client while scripts/check-scan-photo-lifecycle.mjs
// drives the real useScanItemPhoto hook.
//
// The stored-photo fetch is left pending until the check settles it, so a
// request can be made to land after its item is gone — the case the generation
// token exists for. The crop route answers with a real CollectorVision crop,
// because the original is only a second picture when the default is one,
// unless the check set other headers for a stem in `window.__photoApi.crops`.
const api = () => window.__photoApi

export function fetchScanJobItemImage(jobId, itemId) {
  return new Promise((resolve, reject) => {
    api().requests.push({ jobId, itemId, resolve, reject })
  })
}

export function fetchScanCrop(stem, { size = 'full', tone } = {}) {
  api().cropRequests = api().cropRequests || []
  api().cropRequests.push({ stem, size, tone })
  const override = api().crops?.[stem]
  if (override) return Promise.resolve({ blob: new Blob(['crop'], { type: 'image/jpeg' }), ...override })
  return Promise.resolve({
    source: 'collectorvision',
    edge: 'clear',
    cutOff: '0',
    blob: new Blob([`crop-${size}`], { type: 'image/jpeg' }),
  })
}

// fetchScanPhotoToKeep's raw-upload fallback; the lifecycle check never calls
// it, but the hook module imports it.
export function fetchScanJobItemImageBlob() {
  return Promise.resolve(new Blob(['upload'], { type: 'image/jpeg' }))
}
