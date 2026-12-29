import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import ConfirmDetails from './ConfirmDetails'

const render = props => renderToStaticMarkup(createElement(ConfirmDetails, props))

describe('ConfirmDetails', () => {
  it('turns the lines after the lead sentence into separate consequences', () => {
    const markup = render({ message: 'Restore backup?\nThis overwrites your data.', notes: ['Last note.'] })
    expect(markup).toContain('>Restore backup?</p>')
    expect(markup.match(/<li>.*?<\/li>/g)).toEqual(['<li>This overwrites your data.</li>', '<li>Last note.</li>'])
  })

  it('keeps a zero count but leaves out falsy rows and notes', () => {
    const markup = render({ details: [{ label: 'Copies', value: 0 }, false], notes: [null, ''] })
    expect(markup.match(/<dd/g)).toHaveLength(1)
    expect(markup).toContain('>0</dd>')
    expect(markup).not.toContain('<ul')
    expect(markup).not.toContain('<p')
  })
})
