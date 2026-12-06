// Sanity checks for the annotation-only capture focus proxy.
// Run with: node scripts/check-focus-score.mjs

import assert from 'node:assert/strict'

import { DETAIL_SAMPLE_LIMIT, edgeVariance, isLowDetail, projectDetailSamples, toGrayscale } from '../src/utils/focusScore.js'

function imageData(pixel) {
  const width = 32
  const height = 32
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const value = pixel(x, y)
      const index = (y * width + x) * 4
      data[index] = value
      data[index + 1] = value
      data[index + 2] = value
      data[index + 3] = 255
    }
  }
  return { data, width, height }
}

// Flat grey has no Laplacian response anywhere.
{
  const gray = toGrayscale(imageData(() => 128))
  assert.equal(edgeVariance(gray.data, gray.width, gray.height), 0)
}

// A step edge has strong response at the boundary, so variance is clearly > 0.
{
  const gray = toGrayscale(imageData(x => (x < 16 ? 0 : 255)))
  assert.ok(edgeVariance(gray.data, gray.width, gray.height) > 100)
}

// A low-detail sample keeps only the report's five fields: the extra record
// bookkeeping must not leak into the bounded POST.
{
  const samples = projectDetailSamples([
    {
      detailScore: 120,
      detailThreshold: 200,
      detailRegion: 'padded-crop',
      detailRegionArea: 0.42,
      outcome: 'staged',
      at: '2026-11-27T00:00:00.000Z',
      quadSource: 'tracker',
      stagedBox: { x: 1, y: 2, width: 3, height: 4 },
    },
  ])
  assert.deepEqual(samples, [{
    score: 120,
    threshold: 200,
    regionArea: 0.42,
    outcome: 'staged',
    at: '2026-11-27T00:00:00.000Z',
  }])
}

// The detail score is advisory: a low automatic score flags the capture and
// leaves it staged. Nothing here can refuse a capture on it.
{
  assert.equal(isLowDetail({ auto: true, score: 120, threshold: 200 }), true)
  assert.equal(isLowDetail({ auto: true, score: 400, threshold: 200 }), false)
  assert.equal(isLowDetail({ auto: false, score: 120, threshold: 200 }), false)
  assert.equal(isLowDetail({ auto: true, score: null, threshold: 200 }), false)
  assert.equal(isLowDetail({ auto: true, score: 120, threshold: null }), false)

  const samples = projectDetailSamples([
    {
      detailScore: 120,
      detailThreshold: 200,
      detailRegion: 'padded-crop',
      detailRegionArea: 0.42,
      lowDetail: true,
      outcome: 'staged',
      at: '2026-11-27T00:00:00.000Z',
    },
  ])
  assert.deepEqual(samples, [{
    score: 120,
    threshold: 200,
    regionArea: 0.42,
    outcome: 'staged',
    at: '2026-11-27T00:00:00.000Z',
  }])
}

// Attempts that never measured the metric are skipped, not reported as zero.
{
  const samples = projectDetailSamples([
    { detailScore: null, outcome: 'refused', at: 'a' },
    { detailScore: 90, detailThreshold: 200, detailRegionArea: 0.3, outcome: 'staged', at: 'b' },
  ])
  assert.equal(samples.length, 1)
  assert.equal(samples[0].score, 90)
  assert.equal(samples[0].threshold, 200)
  assert.equal(samples[0].regionArea, 0.3)
  assert.equal(samples[0].outcome, 'staged')
}

// The report block is capped to the newest DETAIL_SAMPLE_LIMIT samples, in
// order, so a long session cannot grow the POST without bound.
{
  const attempts = Array.from({ length: DETAIL_SAMPLE_LIMIT + 15 }, (_, index) => ({
    detailScore: index,
    detailThreshold: 200,
    detailRegionArea: 0.5,
    outcome: index % 2 === 0 ? 'refused' : 'staged',
    at: `t${index}`,
  }))
  const samples = projectDetailSamples(attempts)
  assert.equal(samples.length, DETAIL_SAMPLE_LIMIT)
  assert.equal(samples[0].score, 15)
  assert.equal(samples[samples.length - 1].score, DETAIL_SAMPLE_LIMIT + 14)
  assert.deepEqual(projectDetailSamples(attempts, 3).map(sample => sample.score), [
    DETAIL_SAMPLE_LIMIT + 12,
    DETAIL_SAMPLE_LIMIT + 13,
    DETAIL_SAMPLE_LIMIT + 14,
  ])
}

console.log('focus score sanity check passed')
