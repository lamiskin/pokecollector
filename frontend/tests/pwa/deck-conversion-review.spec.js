import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const width of [1100, 390]) {
  test(`conversion distinguishes exact and equivalent requirements at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    let card
    await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      card = { ...items[0].card, name: 'Nest Ball with a deliberately long card name for wrapping' }
      return { '/api/decks/1': { id: 1, name: 'Mixed requirements', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [
        { id: 11, card, card_id: card.id, requirement_mode: 'exact', variant: 'Normal', required_quantity: 1 },
        { id: 12, card, card_id: card.id, requirement_mode: 'equivalent', variant: null, required_quantity: 1 },
      ], composition_counts: {}, missing_copy_count: 0 } }
    } })
    await page.route('**/api/decks/1/conversion-options', route => route.fulfill({ json: { entries: [11, 12].map((id, index) => ({ entry_id: id, required_quantity: 1, suggested: [{ collection_item_id: index + 7, quantity: 1 }], prints: [{ collection_item_id: index + 7, card, variant: 'Normal', lang: 'en', condition: 'NM', available_quantity: 1 }] })) } }))
    await page.getByRole('button', { name: 'Make Real Deck', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const sections = dialog.locator('section')
    await expect(sections.nth(0).getByText('This exact print · Normal', { exact: true })).toBeVisible()
    await expect(sections.nth(1).getByText('Any equivalent print · Any finish', { exact: true })).toBeVisible()
    await expect(sections.nth(0).getByText('Selected 1 of 1', { exact: true })).toBeVisible()
    await expect(sections.nth(1).getByText('Selected 1 of 1', { exact: true })).toBeVisible()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).scrollIntoViewIfNeeded()
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeInViewport()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expectNoCardPageErrors(page)
  })

  for (const shortage of [false, true]) {
    test(`conversion ${shortage ? 'blocks missing copies' : 'allows optional copy changes and blocks shared stock'} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      const writes = []
      let card
      await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
        card = { ...items[0].card, name: 'Nest Ball' }
        return { '/api/decks/1': { id: 1, name: 'Conversion review', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [11,12].map(id => ({ id, card_id: card.id, card, requirement_mode: 'equivalent', required_quantity: 2, owned_quantity: 2, shortage: 0 })), composition_counts: {}, current_card_count: 4 } }
      } })
      await page.route('**/api/decks/1/conversion-options', route => route.fulfill({ json: { entries: [11,12].map((id,index) => ({ entry_id:id, required_quantity: 2, suggested: [{ collection_item_id: index + 7, quantity: shortage ? 1 : 2 }], prints: [7,8].map(id => ({ collection_item_id:id, card, variant: id===7 ? 'Normal' : 'Reverse Holo', condition:'NM', lang:'en', available_quantity:shortage ? 1 : 2 })) })) } }))
      await page.route('**/api/decks/1/convert-to-real', route => { writes.push(route.request().postDataJSON()); return route.fulfill({ status:409, json:{ detail:'Stock changed' } }) })
      await page.getByRole('button', { name:'Make Real Deck', exact:true }).click()
      const dialog=page.getByRole('dialog')
      const confirm=dialog.getByRole('button',{name:'Make Real Deck',exact:true})
      if(shortage) {
        await expect(confirm).toBeDisabled()
        await expect(dialog.getByText('Every required copy must be available and selected before this can become a Real Deck.',{exact:true})).toBeVisible()
      } else {
        await expect(confirm).toBeEnabled()
        await expect(dialog.getByRole('spinbutton')).toHaveCount(0)
        await dialog.getByRole('button',{name:'Change copies',exact:true}).first().click()
        await dialog.getByRole('spinbutton',{name:'Nest Ball Normal 7',exact:true}).fill('0')
        await dialog.getByRole('spinbutton',{name:'Nest Ball Reverse Holo 8',exact:true}).fill('2')
        await expect(confirm).toBeDisabled()
        await expect(dialog.getByText('The same copies are selected for more than one requirement. Adjust the selection to avoid assigning them twice.').first()).toBeVisible()
        await dialog.getByRole('button',{name:'Change copies',exact:true}).click()
        await dialog.getByRole('spinbutton',{name:'Nest Ball Reverse Holo 8',exact:true}).last().fill('0')
        await dialog.getByRole('spinbutton',{name:'Nest Ball Normal 7',exact:true}).last().fill('2')
        await expect(confirm).toBeEnabled()
        await confirm.scrollIntoViewIfNeeded()
        const box=await confirm.boundingBox(); expect(box.y+box.height).toBeLessThanOrEqual(900)
        await confirm.click()
        await expect.poll(()=>writes.length).toBe(1)
        expect(writes[0]).toEqual({entries:[{entry_id:11,prints:[{collection_item_id:8,quantity:2}]},{entry_id:12,prints:[{collection_item_id:7,quantity:2}]}]})
      }
      expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
      expectNoCardPageErrors(page)
    })
  }
}
