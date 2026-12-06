// Start `work(item)` for every item, at most `limit` at a time and in list
// order, and return one promise per item in the same order.
//
// Add all uses it to fetch each card's photo and catalogue entry ahead of the
// card being added: building a scan's crop takes most of an add, so with the
// next few already on their way the adds themselves follow each other closely,
// while the order (and stopping at the first failure) stays the caller's.
// A promise rejects only with its own item's error; the others carry on.
export function prefetchInOrder(items, work, limit = 3) {
  const slots = Math.max(1, Math.floor(limit) || 1)
  const settles = []
  let next = 0
  const results = items.map(() => {
    let resolve
    let reject
    const promise = new Promise((res, rej) => { resolve = res; reject = rej })
    settles.push({ resolve, reject })
    return promise
  })
  const start = () => {
    if (next >= items.length) return
    const index = next++
    Promise.resolve()
      .then(() => work(items[index], index))
      .then(settles[index].resolve, settles[index].reject)
      .finally(start)
  }
  for (let i = 0; i < Math.min(slots, items.length); i++) start()
  return results
}
