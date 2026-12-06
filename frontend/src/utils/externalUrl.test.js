import { describe, expect, it } from 'vitest'
import { safeExternalHttpUrl } from './externalUrl'

describe('safeExternalHttpUrl', () => {
  it('keeps absolute http(s) links', () => {
    expect(safeExternalHttpUrl('https://www.suruga-ya.jp/product/detail/1')).toBe(
      'https://www.suruga-ya.jp/product/detail/1'
    )
    expect(safeExternalHttpUrl('http://example.test/path')).toBe('http://example.test/path')
  })

  it('rejects script and data schemes', () => {
    expect(safeExternalHttpUrl('javascript:alert(document.cookie)')).toBeNull()
    expect(safeExternalHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(safeExternalHttpUrl('vbscript:msgbox(1)')).toBeNull()
  })

  it('rejects relative, empty and non-string values', () => {
    expect(safeExternalHttpUrl('/product/1')).toBeNull()
    expect(safeExternalHttpUrl('')).toBeNull()
    expect(safeExternalHttpUrl('   ')).toBeNull()
    expect(safeExternalHttpUrl(null)).toBeNull()
    expect(safeExternalHttpUrl({ href: 'https://example.test' })).toBeNull()
  })
})
