// Temporary negative control: this file exists only to prove the sharded
// card-system gate reports failures. It is never merged.
import { test, expect } from '@playwright/test'

test('red control: this test fails on purpose', async () => {
  expect(1).toBe(2)
})
