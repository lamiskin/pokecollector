// Drives the real useScanItemPhoto hook with a stubbed API so the original
// photo's lifecycle can be observed render by render.
//
// Every render appends to window.__log, so the check can assert what the hook
// reported on the *first* render of a newly selected item — the frame where a
// keyed state must already be empty — and that a request from a visit that is
// over never becomes the current original.
import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { useScanItemPhoto } from '../../src/hooks/useScanItemPhoto'

window.__photoApi = { requests: [], cropRequests: [], revoked: [], created: [], crops: {} }
const revokeObjectURL = URL.revokeObjectURL.bind(URL)
URL.revokeObjectURL = url => {
  window.__photoApi.revoked.push(url)
  return revokeObjectURL(url)
}
const createObjectURL = URL.createObjectURL.bind(URL)
URL.createObjectURL = blob => {
  const url = createObjectURL(blob)
  window.__photoApi.created.push(url)
  return url
}

window.__log = []
let lastSignature = ''

const item = id => ({ id, has_image: true, imageStem: `stem-${id}` })

function Harness() {
  const [itemId, setItemId] = useState(1)
  const photo = useScanItemPhoto(7, item(itemId))

  // Latest handlers for the check to call; assigned during render on purpose,
  // so they always belong to the state being observed.
  window.__photo = photo
  window.__setItem = setItemId

  const signature = [itemId, photo.status, photo.source, photo.cutOff, photo.originalStatus, photo.originalUrl, photo.fullStatus, photo.fullUrl].join('|')
  if (signature !== lastSignature) {
    lastSignature = signature
    window.__log.push({
      itemId,
      status: photo.status,
      source: photo.source,
      originalStatus: photo.originalStatus,
      originalUrl: photo.originalUrl,
      fullStatus: photo.fullStatus,
      fullUrl: photo.fullUrl,
    })
  }

  return (
    <div
      id="state"
      data-item={itemId}
      data-status={photo.status}
      data-source={photo.source ?? ''}
      data-cut-off={photo.cutOff ? 'yes' : 'no'}
      data-original-status={photo.originalStatus}
      data-original-url={photo.originalUrl ?? ''}
      data-original-visible={photo.originalUrl ? 'yes' : 'no'}
      data-full-status={photo.fullStatus}
      data-full-url={photo.fullUrl ?? ''}
    />
  )
}

createRoot(document.getElementById('root')).render(<Harness />)
