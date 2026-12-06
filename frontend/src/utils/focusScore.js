// Pixel-level focus proxy for capture diagnostics. Annotation only: this is not
// a gate, and its scale is not the backend's calibrated 500 threshold.
//
// The lab also records where the metric was measured, because a score taken over
// background is not comparable to one taken over the card. `projectDetailSamples`
// is the bounded projection the session report carries for that comparison.

// Convert RGBA ImageData-like input to a flat grayscale array.
export function toGrayscale(imageData) {
  const { data, width, height } = imageData
  const gray = new Float32Array(width * height)
  for (let pixel = 0, i = 0; pixel < gray.length; pixel += 1, i += 4) {
    gray[pixel] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114
  }
  return { data: gray, width, height }
}

// Variance of the 4-neighbour Laplacian over interior pixels. The outer ring is
// skipped because its neighbours do not exist.
export function edgeVariance(gray, width, height) {
  if (!gray || width < 3 || height < 3) return 0
  let sum = 0
  let sumSquares = 0
  let count = 0
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x
      const laplacian = gray[index - width]
        + gray[index + width]
        + gray[index - 1]
        + gray[index + 1]
        - 4 * gray[index]
      sum += laplacian
      sumSquares += laplacian * laplacian
      count += 1
    }
  }
  if (count === 0) return 0
  const mean = sum / count
  return sumSquares / count - mean * mean
}

// Newest N detail samples the session report carries. The report is already a
// bounded POST; this keeps the added block small while still spanning a typical
// session's captures.
export const DETAIL_SAMPLE_LIMIT = 120

// One report sample per attempt that measured the metric, oldest first, capped
// to the newest `limit`. Attempts that never measured it (a geometry refusal
// before any frame was cropped) are skipped rather than reported as zero.
export function projectDetailSamples(attempts = [], limit = DETAIL_SAMPLE_LIMIT) {
  const samples = []
  for (const entry of attempts) {
    if (!entry || entry.detailScore == null) continue
    samples.push({
      score: entry.detailScore,
      threshold: entry.detailThreshold ?? null,
      regionArea: entry.detailRegionArea ?? null,
      outcome: entry.outcome ?? null,
      at: entry.at ?? null,
    })
  }
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : DETAIL_SAMPLE_LIMIT
  return samples.slice(-cap)
}

// Advisory flag for an automatic capture whose detail score fell below the
// threshold. It is recorded so the user can see afterwards that the frame was
// low-detail; it never refuses, deletes or blocks a capture. A manual tap is
// not gated, and an unmeasured score is unknown rather than low.
export function isLowDetail({ auto = false, score = null, threshold = null } = {}) {
  if (!auto || score == null || threshold == null) return false
  return score < threshold
}
