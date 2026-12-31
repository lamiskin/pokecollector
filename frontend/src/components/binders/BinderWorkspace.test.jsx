import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { BinderPage, BinderSelectionBar } from './BinderWorkspace'

vi.mock('../CollectionCardImage', () => ({
  CollectionCardDisplay: ({ item, stateIndicatorProps }) => createElement('div', {
    'data-private-artwork': true,
    'data-scan-photo': String(Boolean(item?.has_scan_photo)),
    'data-printing': stateIndicatorProps?.card?.owned_variants?.[0]?.variant || '',
    'data-quantity': String(stateIndicatorProps?.showQuantity),
  }),
}))
vi.mock('../card-system', () => ({
  CardDisplay: ({ stateIndicatorProps }) => createElement('div', {
    'data-public-artwork': true,
    'data-printing': stateIndicatorProps?.card?.owned_variants?.[0]?.variant || '',
  }),
}))
const props = {
  number: 2,
  layout: { rows: 3, columns: 3 },
  placements: [{ id: 'copy-b', binder_card_id: 7, page: 2, slot: 7 }],
  entries: [{ binder_card_id: 7, card_id: 'sample-1_en', name: 'Sample card', variant: 'Holo', collection_item_id: 21, has_scan_photo: true }],
  t: key => ({ 'binderLayout.location': 'Page {page} · Slot {slot}', 'binderLayout.page': 'Page {page}', 'binderLayout.emptySlot': 'Empty slot' }[key] || key),
}
describe('physical pages', () => {
  it.each([3, 4])('renders every stable slot in a %s-column page', columns => {
    const markup = renderToStaticMarkup(createElement(BinderPage, { ...props, layout: { rows: 3, columns } }))
    expect((markup.match(/<li class="binder-pocket/g) || [])).toHaveLength(columns * 3)
    expect(markup).toContain('data-slot="7" data-page="2" data-placement="copy-b"')
    expect(markup).toContain('Page 2 · Slot 7 · Sample card · Holo')
    expect(markup).toContain(`repeat(${columns}, minmax(0,1fr))`)
  })
  it('keeps empty pockets visible but stops them being dead controls outside arrange mode', () => {
    const browse = renderToStaticMarkup(createElement(BinderPage, props))
    expect((browse.match(/data-slot="/g) || [])).toHaveLength(1)
    expect(browse).toContain('binder-pocket-empty')
    expect(browse).toContain('Page 2 · Slot 1 · Empty slot')
    const arranging = renderToStaticMarkup(createElement(BinderPage, { ...props, arranging: true }))
    expect((arranging.match(/data-slot="/g) || [])).toHaveLength(9)
  })
  it('offers empty pockets as controls when they can be filled', () => {
    const markup = renderToStaticMarkup(createElement(BinderPage, { ...props, canFill: true }))
    expect((markup.match(/data-slot="/g) || [])).toHaveLength(9)
    expect(markup).toContain('Page 2 · Slot 1 · Empty slot · binderLayout.addToSlot')
  })
  it('search highlights without compacting slots or hiding other cards', () => {
    const markup = renderToStaticMarkup(createElement(BinderPage, { ...props, filter: 'sample' }))
    expect((markup.match(/<li class="binder-pocket/g) || [])).toHaveLength(9)
    expect(markup).toContain('binder-pocket-highlight')
    expect(markup).toContain('data-placement="copy-b"')
  })
  it('public pages never render the private image wrapper or drag handles', () => {
    const markup = renderToStaticMarkup(createElement(BinderPage, { ...props, readOnly: true }))
    expect(markup).toContain('data-public-artwork')
    expect(markup).not.toContain('data-private-artwork')
    expect(markup).not.toContain('draggable=')
    expect(markup).not.toContain('binder-drag-handle')
  })
  it('gives the private pocket its own photo flag and printing, but never a quantity', () => {
    const markup = renderToStaticMarkup(createElement(BinderPage, props))
    expect(markup).toContain('data-private-artwork="true"')
    expect(markup).toContain('data-scan-photo="true"')
    expect(markup).toContain('data-printing="Holo"')
    expect(markup).toContain('data-quantity="false"')
  })
  it('does not invent a printing for a sanitized public entry', () => {
    const entries = [{ binder_card_id: 7, card_id: 'sample-1_en', name: 'Sample card' }]
    const markup = renderToStaticMarkup(createElement(BinderPage, { ...props, entries, readOnly: true }))
    expect(markup).toContain('data-public-artwork')
    expect(markup).toContain('data-printing=""')
    expect(markup).not.toContain('data-scan-photo')
  })
  it('renders the same header when a page has no section', () => {
    const markup = renderToStaticMarkup(createElement(BinderPage, props))
    expect(markup).toContain('<div class="binder-page-head"><h3 class="binder-page-title">Page 2</h3><span class="binder-page-count">1 / 9</span></div>')
    expect(markup).not.toContain('binder-section-label')
  })
  it('shows a section label as a plain span or a named change button', () => {
    const labelT = key => ({
      'binderLayout.location': 'Page {page} · Slot {slot}',
      'binderLayout.page': 'Page {page}',
      'binderLayout.emptySlot': 'Empty slot',
      'sortCards.sections.fire': 'Fire',
      'sortCards.binderPages.changeLabel': 'Section: {section}. Change',
    }[key] || key)
    const span = renderToStaticMarkup(createElement(BinderPage, { ...props, t: labelT, section: 'fire' }))
    expect(span).toMatch(/binder-section-label-text[^>]*">Fire/)
    expect(span).not.toContain('aria-label="Section: Fire. Change"')
    const button = renderToStaticMarkup(createElement(BinderPage, {
      ...props,
      t: labelT,
      section: 'fire',
      onOpenSections() {},
    }))
    expect(button).toContain('aria-label="Section: Fire. Change"')
    expect(button).toMatch(/<button type="button" class="binder-section-label\b/)
  })
})
const barT = key => ({
  'binderLayout.selection': 'Selected card actions',
  'binderLayout.selected': 'Selected: {name} · 1 copy',
  'binderLayout.moveTo': 'Move to…',
  'binderLayout.returnToTray': 'Return to Not placed',
  'binderLayout.remove': 'Remove…',
  'common.cancel': 'Cancel',
}[key] || key)
const barProps = { t: barT, busy: false, frame: { left: 0, right: 0 }, onMove() {}, onReturn() {}, onRemove() {}, onCancel() {} }
const placementSelection = { placement_id: 'copy-b', binder_card_id: 7, entry: props.entries[0] }
const traySelection = { binder_card_id: 7, entry: props.entries[0] }
describe('selection bar', () => {
  it('offers removal only where a copy can be selected', () => {
    expect(renderToStaticMarkup(createElement(BinderSelectionBar, { ...barProps, selected: placementSelection, readOnly: true }))).toBe('')
    expect(renderToStaticMarkup(createElement(BinderSelectionBar, { ...barProps, selected: placementSelection, onRemove: undefined }))).not.toContain('data-remove-selection')
    const markup = renderToStaticMarkup(createElement(BinderSelectionBar, { ...barProps, selected: placementSelection }))
    expect(markup).toContain('data-remove-selection')
    expect(markup).toContain('Remove…')
    expect(markup).toContain('Move to…')
    expect(markup).toContain('Return to Not placed')
    expect(markup).toContain('role="region"')
    expect(markup).toContain('aria-label="Selected card actions"')
    expect(markup).toContain('--binder-bar-left:12px')
    // DOM order is the rendered order at every width: Move → Return → Remove.
    // No breakpoint may reorder the actions, or Tab would jump against the eye.
    expect(markup.indexOf('Move to…')).toBeLessThan(markup.indexOf('Return to Not placed'))
    expect(markup.indexOf('Return to Not placed')).toBeLessThan(markup.indexOf('Remove…'))
    const actionButtons = [...markup.matchAll(/<button[^>]*>[\s\S]*?<\/button>/g)]
      .map(match => match[0])
      .filter(tag => /Move to…|Return to Not placed|Remove…/.test(tag))
    expect(actionButtons).toHaveLength(3)
    for (const tag of actionButtons) expect(tag.slice(0, tag.indexOf('>'))).not.toMatch(/\border-/)
    expect(markup).toContain('col-span-2')
  })
  it('keeps removal for a Not placed copy and drops the return action', () => {
    const markup = renderToStaticMarkup(createElement(BinderSelectionBar, { ...barProps, selected: traySelection }))
    expect(markup).toContain('data-remove-selection')
    expect(markup).not.toContain('Return to Not placed')
  })
})
