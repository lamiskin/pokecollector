// JPEG encoding off the page's main thread (Live scan's `encodeWorker`
// setting, utils/perfFlags.js). The page sends an ImageBitmap of the identity
// crop; this worker draws it into an OffscreenCanvas, encodes it and returns the
// Blob with its own timing. On the lab phone the page's own toBlob took a median
// 165-180 ms, twice a second, beside the tracker and the ring.
//
// Started from a blob that imports this module (see LiveScanCapture), so it must stay
// free of relative imports: scripts/check-worker-imports.mjs checks that.

let canvas = null
let context = null

self.onmessage = async event => {
  const { id, bitmap, quality = 0.85 } = event.data || {}
  const started = performance.now()
  try {
    if (!bitmap) throw new Error('no bitmap')
    if (!canvas || canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
      context = canvas.getContext('2d')
    }
    context.drawImage(bitmap, 0, 0)
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality })
    self.postMessage({ id, blob, encodeMs: performance.now() - started })
  } catch (error) {
    self.postMessage({ id, error: String(error?.message || error) })
  } finally {
    bitmap?.close?.()
  }
}
