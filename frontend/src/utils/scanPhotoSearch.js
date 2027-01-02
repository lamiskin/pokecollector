import toast from 'react-hot-toast'
import { searchGoogleByPhoto } from './cardLookup'
import {
  SCAN_PHOTO_COLLECTORVISION,
  SCAN_PHOTO_VIEW_ORIGINAL,
  scanPhotoDownloadName,
  scanPhotoShownView,
} from './scanPhotoSource'

// Download one stored scan picture and open the Google Lens tab, naming the
// file by the item's photo number and which picture it holds (the same rule the
// review panel uses). A crop is downloaded at full size — the thumbnail stands
// in only while that request is in flight. Returns false when there is no
// picture to hand over.
export async function searchScanPhoto({ photo, item, view = null, t }) {
  const useOriginal = view === SCAN_PHOTO_VIEW_ORIGINAL && photo?.originalUrl
  let url = useOriginal ? photo.originalUrl : photo?.url
  if (!useOriginal && photo?.source === SCAN_PHOTO_COLLECTORVISION) {
    url = await photo.loadFull?.() || photo.fullUrl || photo.url
  }
  if (!url) return false
  const shownView = useOriginal ? SCAN_PHOTO_VIEW_ORIGINAL : scanPhotoShownView(photo.source)
  const filename = scanPhotoDownloadName(item.position, shownView)
  searchGoogleByPhoto(url, filename)
  toast(t('scanner.searchByPhotoSavedSource').replace('{filename}', `${filename}.jpg`), { duration: 6000 })
  return true
}
