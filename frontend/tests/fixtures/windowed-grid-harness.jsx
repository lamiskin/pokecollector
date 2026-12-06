// Four bootstrap situations for WindowedCardGrid, mounted without the app, its
// API or a login. scripts/check-windowed-grid.mjs drives them in Chromium and
// measures what actually rendered, because the question is scroller discovery
// and row bounding — both are layout, not logic.
//
//   modal   the grid is the only content of a height-constrained scroller, so
//           the scroller has no overflow of its own until the grid renders;
//   hidden  the grid mounts inside display:none and is revealed afterwards;
//   empty   the grid starts with no items and is filled with a large set;
//   large   a large set from the first render.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/index.css'
import WindowedCardGrid from '../../src/components/WindowedCardGrid'

const params = new URLSearchParams(window.location.search)
const mode = params.get('mode') || 'modal'

const cards = count => Array.from({ length: count }, (_, index) => ({
  id: index + 1,
  name: `Window card ${String(index + 1).padStart(4, '0')}`,
}))

// A fixed tile height keeps the estimate and the real row footprint equal, so a
// failure below is about the window, not about measurement noise.
function Tile({ card }) {
  return (
    <div className="flex h-40 items-center justify-center rounded-xl border border-white/10 bg-white/[0.06] text-xs text-white">
      {card.name}
    </div>
  )
}

function Grid({ items }) {
  return (
    <WindowedCardGrid
      items={items}
      renderItem={card => <Tile card={card} />}
      label="Harness cards"
      listKey="harness"
    />
  )
}

// The scroller is deliberately the only thing that can scroll, and the grid is
// its only child: this is the situation where discovery used to fall through to
// the window because there was no overflow yet.
function Scroller({ children, hidden = false }) {
  return (
    <div id="scroller" data-scroller
      className="mx-auto w-full max-w-[344px] overflow-y-auto border border-white/15"
      style={{ height: 320, display: hidden ? 'none' : 'block' }}>
      {children}
    </div>
  )
}

function Harness() {
  const [items, setItems] = useState(() => (mode === 'empty' ? [] : cards(mode === 'hidden' ? 80 : mode === 'large' ? 500 : 300)))
  const [visible, setVisible] = useState(mode !== 'hidden')

  window.__fill = () => setItems(cards(500))
  window.__show = () => setVisible(true)

  return (
    <div className="min-h-screen bg-black p-2">
      <Scroller hidden={!visible}>
        <Grid items={items} />
      </Scroller>
    </div>
  )
}

createRoot(document.getElementById('root')).render(<Harness />)
