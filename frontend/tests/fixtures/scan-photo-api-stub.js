// Stands in for src/api/client while scripts/check-scan-photo-lifecycle.mjs
// drives the real useScanItemPhoto hook.
//
// The stored-photo fetch is left pending until the check settles it, so a
// request can be made to land after its item is gone — the case the generation
// token exists for. The crop route always answers with a real CollectorVision
// crop, because the original is only a second picture when the default is one.
const api = () => window.__photoApi

export function fetchScanJobItemImage(jobId, itemId) {
  return new Promise((resolve, reject) => {
    api().requests.push({ jobId, itemId, resolve, reject })
  })
}

export function fetchScanCrop() {
  return Promise.resolve({
    source: 'collectorvision',
    edge: 'clear',
    blob: new Blob(['crop'], { type: 'image/jpeg' }),
  })
}
