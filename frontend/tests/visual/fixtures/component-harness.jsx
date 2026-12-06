// A bare mount point for browser tests of single components (CaptureOverlay,
// TrayItemSheet). Served by the Vite dev server only; Playwright drives it
// through window.__render* and reads window.__calls for callbacks.
import '../../../src/index.css'
import '../../../src/components/card-system/tokens.css'
import '../../../src/components/card-system/styles.css'
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import CaptureOverlay from '../../../src/components/CaptureOverlay'
import TrayItemSheet from '../../../src/components/TrayItemSheet'

window.__calls = []
const record = name => () => window.__calls.push(name)
const root = createRoot(document.getElementById('root'))

window.__renderOverlay = props => {
  document.getElementById('root').style.cssText = 'position:relative;width:390px;height:600px;background:#333;'
  root.render(createElement(CaptureOverlay, { phase: 'none', ...props }))
}

window.__renderSheet = item => {
  document.getElementById('root').style.cssText = ''
  root.render(createElement(TrayItemSheet, {
    item,
    sessionRotation: null,
    onClose: record('close'),
    onRotate: record('rotate'),
    onUseRotation: record('use'),
    onRemove: record('remove'),
  }))
}

window.__unmount = () => root.render(null)
