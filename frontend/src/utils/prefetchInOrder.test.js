import { describe, expect, it } from 'vitest'
import { prefetchInOrder } from './prefetchInOrder'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('prefetchInOrder', () => {
  it('keeps the list order and never runs more than the limit at once', async () => {
    let running = 0
    let most = 0
    const releases = []
    const work = item => new Promise(resolve => {
      running += 1
      most = Math.max(most, running)
      releases.push(() => { running -= 1; resolve(item * 10) })
    })
    const results = prefetchInOrder([1, 2, 3, 4, 5], work, 2)
    await tick()
    expect(releases).toHaveLength(2)
    while (releases.length) {
      releases.shift()()
      await tick()
    }
    expect(await Promise.all(results)).toEqual([10, 20, 30, 40, 50])
    expect(most).toBe(2)
  })

  it("rejects only the failed item's promise", async () => {
    const results = prefetchInOrder(['a', 'b', 'c'], item => (item === 'b' ? Promise.reject(new Error('b')) : item))
    expect(await results[0]).toBe('a')
    await expect(results[1]).rejects.toThrow('b')
    expect(await results[2]).toBe('c')
  })

  it('returns nothing for nothing', () => {
    expect(prefetchInOrder([], () => 1)).toEqual([])
  })
})
