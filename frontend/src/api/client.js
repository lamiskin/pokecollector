import { formatApiErrorDetail } from '../utils/apiErrorText'
import axios from 'axios'
import { prepareImageForUpload, prepareImagesForUpload } from '../utils/photoCompression'
import { geometryPayload, rotationPayload } from '../utils/captureTray'
import { isPublicSharePath } from '../utils/publicRoutes'
import { prepareUploadPart } from '../utils/memoryBlob'
import { readPwaFlags } from '../pwa/flags'
import { notifyNetworkFailure } from '../offline/networkFailure'
import { sendCsvImport } from './csvImport'
import {
  scannerRecognitionRequestTimeoutMs,
  scannerTestRequestTimeoutMs,
} from '../utils/scannerTimeout'

// iOS upload hardening (design §6.5.1): active when the service worker or queue flag is on.
// With the flags off the original File is appended untouched; otherwise the memory-backed
// part keeps the original filename (the CSV endpoints check the .csv suffix).
const appendUpload = async (formData, field, file) => {
  const flags = readPwaFlags()
  const part = await prepareUploadPart(file, { enabled: flags.sw || flags.queue })
  if (part === file) formData.append(field, file)
  else formData.append(field, part, file.name)
}

const api = axios.create({
  baseURL: '/api',
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json',
  },
})

// Physical binder layouts return complete, revisioned snapshots after every write.
export const getSortBinders = () => api.get('/sort/binders').then(r => r.data)
export const patchSortBinder = (id, data) => api.patch(`/sort/binders/${id}`, data).then(r => r.data)
export const getSortSetup = () => api.get('/sort/setup').then(r => r.data)
export const saveSortSetup = setup => api.put('/sort/setup', setup).then(r => r.data)
export const patchSortOptions = options => api.patch('/sort/setup/options', options).then(r => r.data)
export const getSortJobs = () => api.get('/sort/jobs').then(r => r.data)
export const beginSortJob = jobId => api.post(`/sort/jobs/${jobId}/begin`).then(r => r.data)
export const getSortJob = jobId => api.get(`/sort/jobs/${jobId}`).then(r => r.data)
export const putSortChoices = (jobId, rev, choices) => api.put(`/sort/jobs/${jobId}/choices`, { rev, choices }).then(r => r.data)
export const createSortPlan = (jobId, unitKey = null) => api.post(`/sort/jobs/${jobId}/plan`, unitKey ? { unit_key: unitKey } : {}).then(r => r.data)
export const postSortTick = (jobId, taskId, on, rev) => api.post(`/sort/jobs/${jobId}/ticks`, { task_id: taskId, on, rev }).then(r => r.data)
export const postSortTicks = (jobId, taskIds, on, rev) => api.post(`/sort/jobs/${jobId}/ticks/bulk`, { task_ids: taskIds, on, rev }).then(r => r.data)
export const closeSortJob = (jobId, stopped = false) => api.post(`/sort/jobs/${jobId}/close`, stopped ? { stopped: true } : undefined).then(r => r.data)
export const getOrganise = () => api.get('/sort/organise').then(r => r.data)
export const previewOrganise = body => api.post('/sort/organise/preview', body).then(r => r.data)
export const startOrganise = body => api.post('/sort/organise/start', body).then(r => r.data)
export const tickOrganise = (taskId, on, rev) => api.post('/sort/organise/ticks', { task_id: taskId, on, rev }).then(r => r.data)
export const finishOrganise = rev => api.post('/sort/organise/finish', { rev }).then(r => r.data)
// Physical binder layouts return complete, revisioned snapshots after every write.
export const getBinderLayout = id => api.get(`/binders/${id}/layout`, { headers: { 'Cache-Control': 'no-cache' } }).then(r => r.data)
export const previewBinderLayout = (id, data) => api.post(`/binders/${id}/layout/preview`, data).then(r => r.data)
export const saveBinderLayout = (id, data) => api.put(`/binders/${id}/layout`, data).then(r => r.data)
export const moveBinderPlacement = (id, data) => api.post(`/binders/${id}/placements`, data).then(r => r.data)
// Adds one free collection copy to the binder and puts it in an empty slot.
export const fillBinderSlot = (id, data) => api.post(`/binders/${id}/placements/fill`, data).then(r => r.data)
// `releasePlaced` is the token from a `placed_copies` refusal (see usePlacedRelease).
const placedParams = releasePlaced => ({ params: { release_placed: releasePlaced } })
// Removes one binder copy; with remove_owned_copy it also deletes one owned
// collection copy in the same revisioned operation.
export const removeBinderCopy = (id, data) => api.post(`/binders/${id}/copies/remove`, data).then(r => r.data)
// What an empty slot is waiting for: a card, or any card of a Pokémon.
export const setBinderWish = (id, data) => api.post(`/binders/${id}/wishes`, data).then(r => r.data)
export const clearBinderWish = (id, data) => api.post(`/binders/${id}/wishes/clear`, data).then(r => r.data)
export const undoBinderLayout = (id, expected_revision) => api.post(`/binders/${id}/layout/undo`, { expected_revision }).then(r => r.data)
export const getCardLocations = (cardId, collectionItemId) => api.get(`/cards/${encodeURIComponent(cardId)}/locations`, {
  params: collectionItemId ? { collection_item_id: collectionItemId } : {},
}).then(r => r.data)

api.interceptors.request.use((config) => {
  if (config.skipAuthentication) return config

  const token = localStorage.getItem('token')
  if (token) {
    config.headers.Authorization = `Bearer ${token}`
  }
  return config
})

api.interceptors.response.use(
  (response) => response,
  (error) => {
    // No response at all (network error or timeout): let the reachability monitor check.
    if (!error.response && !axios.isCancel(error)) notifyNetworkFailure()
    const token = localStorage.getItem('token')
    const sent = error.config?.headers?.Authorization
    // A request sent before a password change replaced the token says nothing
    // about the current session.
    const outdated = Boolean(token && sent && sent !== `Bearer ${token}`)
    if (error.response?.status === 401 && !outdated && !error.config?.preserveSessionOnUnauthorized) {
      localStorage.removeItem('token')
      localStorage.removeItem('user')
      if (token && window.location.pathname !== '/login' && !isPublicSharePath(window.location.pathname)) {
        window.location.href = '/login'
      }
    }
    return Promise.reject(error)
  }
)

export const login = (username, password) => {
  const params = new URLSearchParams()
  params.append('username', username)
  params.append('password', password)
  return api.post('/auth/login', params, {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  }).then(r => r.data)
}

export const getMe = ({ withoutToken = false, preserveSession = false, timeout } = {}) => api.get('/auth/me', {
  skipAuthentication: withoutToken,
  preserveSessionOnUnauthorized: preserveSession,
  ...(timeout ? { timeout } : {}),
}).then(r => r.data)
export const getAuthMode = ({ timeout } = {}) => api.get('/auth/mode', {
  ...(timeout ? { timeout } : {}),
  // Mode discovery is public. A leftover token must not influence bootstrap
  // or let a transient/invalid response destroy the stored session.
  skipAuthentication: true,
  preserveSessionOnUnauthorized: true,
}).then(r => r.data)
export const setAuthMode = (enabled) => api.put('/auth/mode', { enabled }).then(r => r.data)
export const getUsers = () => api.get('/auth/users').then(r => r.data)
export const createUser = (data) => api.post('/auth/users', data).then(r => r.data)
// A password change signs out every session and returns a new token for this one.
const keepSession = data => {
  // Single-user mode has no token to replace.
  if (data?.access_token && localStorage.getItem('token')) localStorage.setItem('token', data.access_token)
  return data
}
export const updateUser = (id, data) => api.put(`/auth/users/${id}`, data).then(r => keepSession(r.data))
export const deleteUser = (id) => api.delete(`/auth/users/${id}`).then(r => r.data)
export const changePassword = (data) => api.put('/auth/me/password', data).then(r => keepSession(r.data))
export const forceChangePassword = (newPassword) => api.put('/auth/me/force-password', { new_password: newPassword }).then(r => keepSession(r.data))
export const changeAvatar = (avatarId) => api.put('/auth/me/avatar', { avatar_id: avatarId }).then(r => r.data)
export const changeUsername = (username) => api.put('/auth/me/username', { username }).then(r => r.data)

// The HttpOnly handoff cookie binds completion to the server-side transaction.
// Only the fallback account-name step sends a username; no provider identity
// or token data comes from the client. Failures must preserve a local session.
export const completeOidcLogin = (body = {}) => api.post('/auth/oidc/complete', body, {
  preserveSessionOnUnauthorized: true,
}).then(r => r.data)
export const getOidcIdentity = () => api.get('/auth/oidc/identity', {
  preserveSessionOnUnauthorized: true,
}).then(r => r.data)
export const linkOidcIdentity = (currentPassword) => api.post('/auth/oidc/link', {
  current_password: currentPassword,
}, {
  preserveSessionOnUnauthorized: true,
}).then(r => r.data)
export const unlinkOidcIdentity = (currentPassword) => api.post('/auth/oidc/unlink', {
  current_password: currentPassword,
  confirmation: true,
}, {
  preserveSessionOnUnauthorized: true,
}).then(r => r.data)

export const getApiErrorMessage = (error, fallback = 'Request failed') => {
  const detail = error?.response?.data?.detail ?? error?.response?.data?.message ?? error?.message
  return formatApiErrorDetail(detail) || fallback
}

// Settings
export const getTcgdexFilterLanguages = () => api.get('/settings/tcgdex-filter-languages').then(r => r.data)

// Public profile (owner controls)
export const getProfile = () => api.get('/profile/').then(r => r.data)
export const updateProfile = (data) => api.put('/profile/', data).then(r => r.data)

// Cards
export const getCardRarities = (params) => api.get('/cards/rarities', { params })
export const searchCards = (params) => api.get('/cards/search', { params })
export const getArtistChecklist = (params) => api.get('/cards/artist-checklist', { params })
export const getArtistsIndex = (params) => api.get('/cards/artists', { params })
export const getCard = (id) => api.get(`/cards/${id}`)
export const getPricingWarnings = (cardIds) => api.post('/cards/pricing-warnings', { card_ids: cardIds }).then(r => r.data)
export const getPriceHistory = (id) => api.get(`/cards/${id}/price-history`)
export const createCustomCard = (data) => api.post('/cards/custom', data)
export const updateCustomCard = (cardId, data) => api.put(`/cards/custom/${cardId}`, data).then(r => r.data)
export const updateCardCustomImage = (cardId, data) => api.put(`/cards/${cardId}/custom-image`, data).then(r => r.data)
export const updateCardManualValue = (cardId, data) => api.put(`/cards/${cardId}/manual-value`, data).then(r => r.data)
export const deleteCustomCard = (cardId) => api.delete(`/cards/custom/${cardId}`)
export const getCustomCards = () => api.get('/cards/custom')
export const cloneCustomCard = (cardId) => api.post(`/cards/custom/${cardId}/clone`).then(r => r.data)

// Card recognition via Gemini Vision.
// Large phone photos are downscaled here first, to the same edge the server
// would shrink them to anyway: it cuts the upload, and the bytes the provider
// sees are unchanged.
export const recognizeCard = async (imageFile, requestTimeoutSeconds) => {
  const formData = new FormData()
  await appendUpload(formData, 'file', await prepareImageForUpload(imageFile))
  return api.post('/cards/recognize', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: scannerRecognitionRequestTimeoutMs(requestTimeoutSeconds),
  }).then(r => r.data)
}

// Persistent background card-scan queue. Each photo is downscaled in the
// browser first when it is large; a 50-photo batch is several hundred megabytes
// straight off a modern phone, which is slow to upload and can hit the job cap.
//
// The upload gets its own long timeout: the client-wide 30 s covers ordinary API
// calls, but even a downscaled batch is tens of megabytes and minutes of mobile
// uplink. With 30 s the browser aborted mid-body, the proxy answered 400 with an
// empty response, and a phone showed only "The scan batch could not be
// submitted." The server and proxy already allow this endpoint 200/205 MB and
// minutes of transfer; the client was the odd one out.
const SCAN_JOB_UPLOAD_TIMEOUT_MS = 30 * 60 * 1000

export const enqueueScanJob = async (
  files = [],
  individualPositions = [],
  binderId = null,
  { onProgress, rotations, geometries, captureDefaults, captureIds } = {},
) => {
  const formData = new FormData()
  const uploads = await prepareImagesForUpload(files, {
    // Downscaling a phone batch takes long enough to need its own feedback;
    // the caller reports it alongside the upload instead of one silent wait.
    onProgress: (done, total) => onProgress?.({ phase: 'prepare', done, total }),
  })
  for (const upload of uploads) await appendUpload(formData, 'files', upload)
  formData.append('individual_positions', JSON.stringify(individualPositions))
  // Per-file clockwise rotation, aligned with `files`: null (no choice) or an
  // explicit 0/90/180/270. Omitted entirely when no item has a choice, so a
  // batch from the existing path sends exactly the same fields as before.
  const rotationValues = rotationPayload(rotations, uploads.length)
  if (rotationValues) formData.append('rotations', JSON.stringify(rotationValues))
  // Per-file capture geometry, aligned with the same uploads and in the same
  // frozen order: null (no frozen crop) or a crop-normalized quad with its
  // evidence. Omitted entirely when every entry is null.
  const geometryValues = geometryPayload(geometries, uploads.length)
  if (geometryValues) formData.append('capture_geometry', JSON.stringify(geometryValues))
  // Live scan: the finish and condition in force when each card was taken.
  if (Array.isArray(captureDefaults) && captureDefaults.length === uploads.length && captureDefaults.some(Boolean)) {
    formData.append('capture_defaults', JSON.stringify(captureDefaults.map(value => value || null)))
  }
  // Live scan: lets the server recognise a capture that is sent again.
  if (captureIds?.length === uploads.length) formData.append('capture_ids', JSON.stringify(captureIds))
  // Optional destination card list. Omitted entirely when unset, so a batch
  // that was not given a destination behaves exactly as before.
  if (binderId !== null && binderId !== undefined && binderId !== '') {
    formData.append('binder_id', String(binderId))
  }
  return api.post('/cards/recognize/jobs', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: SCAN_JOB_UPLOAD_TIMEOUT_MS,
    onUploadProgress: event => onProgress?.({
      phase: 'upload',
      loaded: event.loaded,
      total: event.total,
    }),
  }).then(r => r.data)
}
// A Live scan sitting adds its captures to one job as they are taken. Same
// fields as enqueueScanJob, each capture recognised alone; the response adds
// `appended: [{ id, position }]` in upload order.
export const appendScanJobItems = async (jobId, files = [], { onProgress, rotations, geometries, captureDefaults, captureIds } = {}) => {
  const formData = new FormData()
  const uploads = await prepareImagesForUpload(files, {
    onProgress: (done, total) => onProgress?.({ phase: 'prepare', done, total }),
  })
  for (const upload of uploads) await appendUpload(formData, 'files', upload)
  const rotationValues = rotationPayload(rotations, uploads.length)
  if (rotationValues) formData.append('rotations', JSON.stringify(rotationValues))
  const geometryValues = geometryPayload(geometries, uploads.length)
  if (geometryValues) formData.append('capture_geometry', JSON.stringify(geometryValues))
  // Live scan: the finish and condition in force when each card was taken.
  if (Array.isArray(captureDefaults) && captureDefaults.length === uploads.length && captureDefaults.some(Boolean)) {
    formData.append('capture_defaults', JSON.stringify(captureDefaults.map(value => value || null)))
  }
  // Live scan: lets the server recognise a capture that is sent again.
  if (captureIds?.length === uploads.length) formData.append('capture_ids', JSON.stringify(captureIds))
  return api.post(`/cards/recognize/jobs/${jobId}/items`, formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: SCAN_JOB_UPLOAD_TIMEOUT_MS,
    onUploadProgress: event => onProgress?.({ phase: 'upload', loaded: event.loaded, total: event.total }),
  }).then(r => r.data)
}
// Take back one unreviewed capture (removed from the Live scan tray after it went up).
export const withdrawScanJobItem = (jobId, itemId) =>
  api.delete(`/cards/recognize/jobs/${jobId}/items/${itemId}`).then(r => r.data)
export const getScanJobs = () => api.get('/cards/recognize/jobs').then(r => r.data)
// Reviewed scans are kept as a record, photos included, until deleted.
export const getReviewedScanJobs = () => api.get('/cards/recognize/jobs', { params: { reviewed: true } }).then(r => r.data)
export const getScanJob = jobId => api.get(`/cards/recognize/jobs/${jobId}`).then(r => r.data)
// "Not one of these? Find the card": catalogue cards by set and number for a
// scan, and adding the reviewer's pick to its candidates.
export const lookupScanCards = (jobId, itemId, { setId, number, lang } = {}) =>
  api.get(`/cards/recognize/jobs/${jobId}/items/${itemId}/lookup`, {
    params: { set_id: setId, number, ...(lang ? { lang } : {}) },
  }).then(r => r.data)
export const addScanCandidate = (jobId, itemId, cardId) =>
  api.post(`/cards/recognize/jobs/${jobId}/items/${itemId}/candidates`, { card_id: cardId }).then(r => r.data)

// `dismissReason` (Debug Mode only): why a scan was dismissed, for the corpus.
export const resolveScanJobItem = (jobId, itemId, cardId = null, { dismissReason = null, reviewGroup = null } = {}) =>
  api.post(`/cards/recognize/jobs/${jobId}/items/${itemId}/resolve`, {
    card_id: cardId,
    ...(dismissReason ? { dismiss_reason: dismissReason } : {}),
    ...(reviewGroup ? { review_group: reviewGroup } : {}),
  }).then(r => r.data)
// Return a handled scan to review, reversing a scan add when it can.
export const reopenScanJobItem = (jobId, itemId) =>
  api.post(`/cards/recognize/jobs/${jobId}/items/${itemId}/reopen`).then(r => r.data)
// Debug Mode: set the optional reason on an already dismissed scan.
export const setScanJobItemDismissReason = (jobId, itemId, dismissReason) =>
  api.post(`/cards/recognize/jobs/${jobId}/items/${itemId}/dismiss-reason`, {
    dismiss_reason: dismissReason,
  }).then(r => r.data)
export const resolveAndAddScanJobItem = (jobId, itemId, data) =>
  api.post(`/cards/recognize/jobs/${jobId}/items/${itemId}/resolve-and-add`, data)
    .then(r => r.data)
// Creates a custom catalogue card from a scanned item recognition and adds it
// to the collection in one step, for a card no candidate matched.
export const createCustomCardFromScanItem = (jobId, itemId, data) =>
  api.post(`/cards/recognize/jobs/${jobId}/items/${itemId}/create-custom`, data)
    .then(r => r.data)
export const retryScanJobItem = (jobId, itemId) =>
  api.post(`/cards/recognize/jobs/${jobId}/items/${itemId}/retry`).then(r => r.data)
export const deleteScanJob = jobId =>
  api.delete(`/cards/recognize/jobs/${jobId}`).then(r => r.data)
export const fetchScanJobItemImage = (jobId, itemId) =>
  api.get(`/cards/recognize/jobs/${jobId}/items/${itemId}/image`, { responseType: 'blob' })
    .then(r => URL.createObjectURL(r.data))
// Raw Blob rather than an object URL — for handing the scanned photo off to
// uploadCollectionItemPhoto when a match is confirmed, not for display.
export const fetchScanJobItemImageBlob = (jobId, itemId) =>
  api.get(`/cards/recognize/jobs/${jobId}/items/${itemId}/image`, { responseType: 'blob' })
    .then(r => r.data)
// Candidate artwork is served from our own cache and, like the photo above,
// needs the bearer token — an <img src> cannot carry one — so this is fetched
// as a blob rather than pointed at directly.
export const fetchScanCandidateImage = (jobId, itemId, index) =>
  api.get(`/cards/recognize/jobs/${jobId}/items/${itemId}/candidates/${index}/image`, { responseType: 'blob' })
    .then(r => URL.createObjectURL(r.data))

// Custom card migration
export const getCustomMatches = () => api.get('/cards/custom/matches')
export const migrateCustomCard = (matchId) => api.post(`/cards/custom/migrate/${matchId}`)
export const dismissCustomMatch = (matchId) => api.post(`/cards/custom/dismiss/${matchId}`)

// Collection
export const getCollection = (params) => api.get('/collection/', { params })
export const getCollectionUnfiledSummary = () => api.get('/collection/unfiled-summary').then(r => r.data)
export const getCollectionOfflineManifest = (signal) => api.get('/collection/offline-manifest', { signal }).then(r => r.data)
export const getUserCollection = (userId, params = {}) => api.get(`/collection/user/${userId}`, { params }).then(r => r.data)
export const addToCollection = (data) => api.post('/collection/', data)

// The owner's own photo of a collected card. A blob rather than an <img src>:
// unlike /api/images this endpoint is authenticated, because the photo belongs
// to the collector and not to the shared card catalogue.
// Returns the Blob — callers make and revoke their own object URLs, so the
// bytes can be cached once and rendered in several places.
export const fetchCollectionItemPhoto = (itemId) =>
  api.get(`/collection/${itemId}/photo`, { responseType: 'blob' }).then(r => r.data)

// For cards collected before the scanner kept photos, added by hand, or scanned
// on a build that did not keep the source photo — there is otherwise no way to
// give those a picture. The backend strips EXIF and bounds the size;
// downscaling large photos here avoids uploading megabytes it will discard.
export const uploadCollectionItemPhoto = async (itemId, file) => {
  const form = new FormData()
  await appendUpload(form, 'file', await prepareImageForUpload(file))
  // The header is required, not decoration: this client defaults every request
  // to application/json, so without the override the multipart body is sent
  // under the wrong content type and the server rejects it as a missing field.
  return api.post(`/collection/${itemId}/photo`, form, {
    headers: { 'Content-Type': 'multipart/form-data' },
  }).then(r => r.data)
}

export const deleteCollectionItemPhoto = (itemId) =>
  api.delete(`/collection/${itemId}/photo`).then(r => r.data)

export const deleteAllCollectionCardPhotos = () =>
  api.delete('/settings/card-photos').then(r => r.data)

export const bulkAddToCollection = (items) => api.post('/collection/bulk-add', { items }).then(r => r.data)
export const importCollectionCsv = async (file) => {
  const formData = new FormData()
  await appendUpload(formData, 'file', file)
  return sendCsvImport('collection', file, config =>
    api.post('/collection/import-csv', formData, config).then(r => r.data))
}
export const updateCollectionItem = (id, data) => api.put(`/collection/${id}`, data)
export const removeFromCollection = (id) => api.delete(`/collection/${id}`)
export const bulkRemoveCollectionItems = (itemIds, options = {}) => api.post('/collection/bulk-delete', {
  item_ids: itemIds,
  ...(options?.looseOnly ? { loose_only: true, expected_loose_copies: options.expectedLoose } : {}),
})
export const releaseCollectionAssignments = (payload, releasePlaced) => api.post('/collection/release-assignments', payload, placedParams(releasePlaced))
export const bulkRemoveBinderEntries = (binderId, itemIds, releasePlaced, options = {}) => api.post(`/binders/${binderId}/entries/bulk-delete`, {
  item_ids: itemIds,
  ...(options?.removeOwnedCopies ? { remove_owned_copies: true } : {}),
}, placedParams(releasePlaced))
export const bulkRemoveDeckEntries = (deckId, itemIds) => api.post(`/decks/${deckId}/entries/bulk-delete`, { item_ids: itemIds })
export const getPrintingDetailOptions = (params) => api.get('/collection/printing-detail-options', { params }).then(r => r.data)
export const getPrintingDetailTags = () => api.get('/collection/printing-detail-tags').then(r => r.data)
export const createPrintingDetailTag = (name) => api.post('/collection/printing-detail-tags', { name }).then(r => r.data)
export const updatePrintingDetailTag = (id, name) => api.put(`/collection/printing-detail-tags/${id}`, { name }).then(r => r.data)
export const deletePrintingDetailTag = (id, confirm = false) => api.delete(`/collection/printing-detail-tags/${id}`, { params: { confirm } }).then(r => r.data)

// Decks
export const getDecks = () => api.get('/decks/')
export const getDeck = (id) => api.get(`/decks/${id}`)
export const duplicateDeck = (id) => api.post(`/decks/${id}/duplicate`)
export const convertDeckToReal = (id) => api.post(`/decks/${id}/convert-to-real`)
export const convertDeckToPlanned = (id) => api.post(`/decks/${id}/convert-to-planned`)
export const compareDecks = (params) => api.get('/decks/compare', { params })
export const updateDeck = (id, data) => api.patch(`/decks/${id}`, data)
export const deleteDeck = (id) => api.delete(`/decks/${id}`)
export const addDeckEntry = (deckId, data) => api.post(`/decks/${deckId}/entries`, data)
export const updateDeckEntry = (deckId, entryId, data) => api.patch(`/decks/${deckId}/entries/${entryId}`, data)
export const deleteDeckEntry = (deckId, entryId) => api.delete(`/decks/${deckId}/entries/${entryId}`)
export const getDeckProbability = (deckId, params = {}) => api.get(`/decks/${deckId}/probability`, { params })

// Sets
export const getSets = (params) => api.get('/sets/', { params })
export const getSetChecklist = (id) => api.get(`/sets/${id}/checklist`)
export const addSetSelection = (id, data, key) => api.post(`/sets/${id}/selection`, data, { headers: { 'Idempotency-Key': key } }).then(r => r.data)
export const markSetsSeen = (setIds) => api.post('/sets/mark-seen', Array.isArray(setIds) ? { set_ids: setIds } : undefined)

// Wishlist
export const getWishlist = () => api.get('/wishlist/')
export const getBinderWishes = () => api.get('/wishlist/binder-wishes').then(r => r.data)
// Wishes outside binders that more than one card satisfies.
export const getOpenWishes = () => api.get('/wishlist/open').then(r => r.data)
export const addOpenWish = (data) => api.post('/wishlist/open', data)
export const updateOpenWish = (id, data) => api.put(`/wishlist/open/${id}`, data)
export const removeOpenWish = (id) => api.delete(`/wishlist/open/${id}`)
export const addToWishlist = (data) => api.post('/wishlist/', data)
export const updateWishlistItem = (id, data) => api.put(`/wishlist/${id}`, data)
export const removeFromWishlist = (id) => api.delete(`/wishlist/${id}`)

export const getPokedexDirectory = () => api.get('/pokedex/directory').then(r => r.data)
export const getSpeciesDirectory = () => api.get('/pokedex/species').then(r => r.data)
export const getCollectionBySpecies = (params) => api.get('/collection/by-species', { params })

// National Pokédex
export const getPokedex = (params = {}) => api.get('/pokedex', { params }).then(r => r.data)
export const getPokedexSpecies = (dexId, params = {}) => api.get(`/pokedex/${dexId}`, { params }).then(r => r.data)

// Binders
export const getBinders = () => api.get('/binders/')
export const createBinder = (data) => api.post('/binders/', data)
export const updateBinder = (id, data) => api.put(`/binders/${id}`, data)
export const deleteBinder = (id, releasePlaced) => api.delete(`/binders/${id}`, placedParams(releasePlaced))
export const getBinderCards = (id, params = {}) => api.get(`/binders/${id}/cards`, { params })
export const addCardToBinder = (binderId, cardId, requiredQuantity = 1, variant) => api.post(`/binders/${binderId}/cards`, null, { params: { card_id: cardId, required_quantity: requiredQuantity, ...(variant ? { variant } : {}) } })
export const addCollectionItemToBinder = (binderId, collectionItemId, quantity = 1) => api.post(`/binders/${binderId}/collection-items`, null, { params: { collection_item_id: collectionItemId, quantity } })
export const bulkAddBinderEntries = (binderId, items) => api.post(`/binders/${binderId}/entries/bulk-add`, { items }).then(r => r.data)
export const addOwnedSetToBinder = (binderId, setId) => api.post(`/binders/${binderId}/add-owned-set?set_id=${encodeURIComponent(setId)}`).then(r => r.data)
export const addOwnedSetToAutoBinder = (setId) => api.post(`/binders/add-owned-set?set_id=${encodeURIComponent(setId)}`).then(r => r.data)
export const updateBinderEntry = (binderId, binderCardId, data, releasePlaced) => api.put(`/binders/${binderId}/entries/${binderCardId}`, data, placedParams(releasePlaced))
export const getBinderEntryEquivalentPrints = (binderId, binderCardId, params = {}) => api.get(`/binders/${binderId}/entries/${binderCardId}/equivalent-prints`, { params }).then(r => r.data)
export const getBinderPrintOptimization = (binderId, params = {}) => api.get(`/binders/${binderId}/optimize-prints`, { params }).then(r => r.data)
export const applyBinderPrintOptimization = (binderId, selectedBinderCardIds = null, params = {}) => api.post(`/binders/${binderId}/optimize-prints`, selectedBinderCardIds ? { selected_binder_card_ids: selectedBinderCardIds } : {}, { params }).then(r => r.data)
export const switchBinderEntryCard = (binderId, binderCardId, cardId, collectionItemId = null, releasePlaced) => api.put(`/binders/${binderId}/entries/${binderCardId}/card`, { card_id: cardId, collection_item_id: collectionItemId }, placedParams(releasePlaced)).then(r => r.data)
export const addBinderEntryToWishlist = (binderId, binderCardId, quantity = null) => api.post(`/binders/${binderId}/entries/${binderCardId}/wishlist`, null, { params: quantity ? { quantity } : {} }).then(r => r.data)
export const addBinderCardsToWishlist = (binderId) => api.post(`/binders/${binderId}/wishlist`).then(r => r.data)
export const convertWishlistBinderToCollection = (binderId) => api.post(`/binders/${binderId}/convert-to-collection`).then(r => r.data)
export const convertCollectionBinderToWishlist = (binderId, releasePlaced) => api.post(`/binders/${binderId}/convert-to-wishlist`, null, placedParams(releasePlaced)).then(r => r.data)
export const removeCardFromBinder = (binderId, cardId, releasePlaced) => api.delete(`/binders/${binderId}/cards/${cardId}`, placedParams(releasePlaced))
export const removeBinderEntry = (binderId, binderCardId, releasePlaced) => api.delete(`/binders/${binderId}/entries/${binderCardId}`, placedParams(releasePlaced))
export const importBinderCsv = async (binderId, file) => {
  const formData = new FormData()
  await appendUpload(formData, 'file', file)
  return sendCsvImport(`binder-${binderId}`, file, config =>
    api.post(`/binders/${binderId}/import-csv`, formData, config).then(r => r.data))
}
export const exportBinderCsv = (binderId) => {
  const token = localStorage.getItem('token')
  const config = { responseType: 'blob' }
  if (token) config.headers = { Authorization: `Bearer ${token}` }
  return api.get(`/binders/${binderId}/export-csv`, config).then(r => {
    const url = window.URL.createObjectURL(r.data)
    const a = document.createElement('a')
    a.href = url
    a.download = `binder-${binderId}.csv`
    document.body.appendChild(a)
    a.click()
    setTimeout(() => {
      document.body.removeChild(a)
      window.URL.revokeObjectURL(url)
    }, 0)
  })
}

// Dashboard
export const getDashboard = (params) => api.get('/dashboard/', { params })

// Analytics
export const getSpeciesDuplicates = (params = {}) => api.get('/analytics/species-duplicates', { params })
export const getDuplicates = (params = {}) => api.get('/analytics/duplicates', { params })
export const getTopMovers = (days, params = {}) => api.get('/analytics/top-movers', { params: { ...params, days } })
export const getRarityStats = (params = {}) => api.get('/analytics/rarity-stats', { params })
export const getInvestmentTracker = (params = {}) => api.get('/analytics/investment-tracker', { params })
export const getTradeStats = () => api.get('/analytics/trades-summary')
export const getAnalyticsNewSets = () => api.get('/analytics/new-sets')

// Sync
export const triggerSync = () => api.post('/sync/')
export const triggerAllPriceSync = () => api.post('/sync/prices/all')
export const getUpgradeStatus = () => api.get('/settings/upgrade-status').then(r => r.data)
export const getSyncStatus = () => api.get('/sync/status')
export const getArtworkStatus = () => api.get('/sync/artwork-status').then(r => r.data)
export const startArtworkRecheck = (params = {}) => api.post('/sync/artwork-recheck', params).then(r => r.data)
export const rescheduleFullSync = (intervalDays) => api.post('/sync/reschedule-full', { interval_days: intervalDays })
export const reschedulePriceSync = (intervalMinutes) => api.post('/sync/reschedule-prices', { interval_minutes: intervalMinutes })

// Products
export const getProducts = (params = {}) => api.get('/products/', { params })
export const createProduct = (data) => api.post('/products/', data)
export const createProductBatch = (data) => api.post('/products/batch', data)
export const updateProduct = (id, data) => api.put(`/products/${id}`, data)
export const bulkUpdateProductLifecycle = (data) => api.put('/products/lifecycle/bulk', data)
export const deleteProduct = (id) => api.delete(`/products/${id}`)
export const getProductsSummary = (params = {}) => api.get('/products/summary', { params })
export const linkProductCards = (productId, data) => api.post(`/products/${productId}/cards/bulk`, data).then(r => r.data)
export const unlinkProductCard = (productId, productCardId, params = {}) => api.delete(`/products/${productId}/cards/${productCardId}`, { params }).then(r => r.data)
export const bulkUnlinkProductCards = data => api.post('/products/cards/bulk-unlink', data).then(r => r.data)
export const sellProductCard = (productId, productCardId, data) => api.post(`/products/${productId}/cards/${productCardId}/sell`, data).then(r => r.data)
export const addProductLedgerEntry = (productId, data) => api.post(`/products/${productId}/ledger`, data).then(r => r.data)

export const getTrades = () => api.get('/trades/').then(r => r.data)
export const getTrade = (id) => api.get(`/trades/${id}`).then(r => r.data)
export const createTrade = (data, params = {}) => api.post('/trades/', data, { params }).then(r => r.data)
export const updateTrade = (id, data, params = {}) => api.put(`/trades/${id}`, data, { params }).then(r => r.data)

// Export
export const exportCSV = (params = {}) => {
  const token = localStorage.getItem('token')
  const config = {
    responseType: 'blob',
    params,
  }
  if (token) {
    config.headers = { Authorization: `Bearer ${token}` }
  }
  return api.get('/export/csv', config).then(r => {
    const url = window.URL.createObjectURL(r.data)
    const a = document.createElement('a')
    a.href = url
    a.download = 'collection.csv'
    a.click()
    window.URL.revokeObjectURL(url)
  })
}
export const exportPDF = (params = {}) => {
  const token = localStorage.getItem('token')
  const config = {
    responseType: 'blob',
    params,
  }
  if (token) {
    config.headers = { Authorization: `Bearer ${token}` }
  }
  return api.get('/export/pdf', config).then(r => {
    const url = window.URL.createObjectURL(r.data)
    const a = document.createElement('a')
    a.href = url
    a.download = 'collection.pdf'
    a.click()
    window.URL.revokeObjectURL(url)
  })
}

// Backup. A full backup holds every card photo and can be hundreds of megabytes,
// so neither direction can use the client-wide 30 s limit.
const BACKUP_TIMEOUT_MS = 30 * 60 * 1000

export const downloadBackup = (include = 'full') => {
  const token = localStorage.getItem('token')
  const config = {
    responseType: 'blob',
    params: { include },
    timeout: BACKUP_TIMEOUT_MS,
  }
  if (token) {
    config.headers = { Authorization: `Bearer ${token}` }
  }
  return api.get('/backup/download', config).then(r => {
    const url = window.URL.createObjectURL(r.data)
    const a = document.createElement('a')
    a.href = url
    a.download = include.split(',').includes('full') ? 'pokemon_tcg_backup.sql' : 'pokemon_tcg_export.sql'
    a.click()
    window.URL.revokeObjectURL(url)
  })
}
export const clearImageCache = () => api.post('/backup/clear-image-cache').then(r => r.data)
export const restoreBackup = async (file) => {
  const formData = new FormData()
  await appendUpload(formData, 'file', file)
  return api.post('/backup/restore', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
    timeout: BACKUP_TIMEOUT_MS,
  })
}

// Settings
export const getSetting = (key) => api.get(`/settings/${key}`).then(r => r.data)
export const setSetting = (key, value) => api.post(`/settings/${key}`, { value }).then(r => r.data)
export const getScannerConfiguration = () => api.get('/settings/scanner').then(r => r.data)
export const updateScannerConfiguration = (data) => api.put('/settings/scanner', data).then(r => r.data)
export const testScannerConfiguration = (data) => api.post('/settings/scanner/test', data, {
  timeout: scannerTestRequestTimeoutMs(data?.request_timeout_seconds),
}).then(r => r.data)
export const getTelegramStatus = () => api.get('/settings/telegram_status').then(r => r.data)
export const deleteScanDiagnostics = () => api.delete('/settings/scan-diagnostics').then(r => r.data)

export const downloadDebugLog = () => {
  const token = localStorage.getItem('token')
  const config = { responseType: 'blob' }
  if (token) {
    config.headers = { Authorization: `Bearer ${token}` }
  }
  return api.get('/settings/debug-log', config).then(r => {
    const url = window.URL.createObjectURL(r.data)
    const a = document.createElement('a')
    a.href = url
    a.download = 'pokecollector-debug.log'
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    setTimeout(() => window.URL.revokeObjectURL(url), 0)
  })
}

// GitHub / Community
export const getContributors = () => api.get('/github/contributors').then(r => r.data)
export const getSupporters = () => api.get('/community/supporters').then(r => r.data)

// Social
export const getLeaderboard = (params = {}) => api.get('/social/leaderboard', { params })
export const compareUsers = (userId, params = {}) => api.get(`/social/compare/${userId}`, { params })
export const getAchievements = (userId, params = {}) => api.get(`/social/achievements/${userId}`, { params })

// Web push (docs/PWA_OFFLINE_DESIGN.md §6.7)
export const getVapidPublicKey = () => api.get('/push/vapid-public-key').then(r => r.data)
export const subscribePush = (subscription) => api.post('/push/subscribe', subscription).then(r => r.data)
export const unsubscribePush = (endpoint) => api.delete('/push/subscribe', { data: { endpoint } })
export const sendTestPush = () => api.post('/push/test').then(r => r.data)

// Live scan (docs/FORK_LIVE_CAPTURE_PLAN.md): /api/live-scan/*, each answering
// 404 when the instance has not enabled it (LIVE_SCAN_ENABLED), so the scanner
// only offers Live scan where it works.
export const getLiveScanStatus = () =>
  api.get('/live-scan/status').then(r => r.data)

// Downscaled full-frame witnesses for staged captures, one small JPEG per
// attempt/frame pair. Bounded separately from the diagnostics payload so the
// recording stays one small POST; callers split by the server's request cap.
export const uploadLiveScanWitnesses = payload =>
  api.post('/live-scan/witness', payload, { timeout: 5 * 60 * 1000 }).then(r => r.data)

// Live identification in shadow: which catalog card is in this crop. Nothing is
// stored. A 503 means another identification is running; the caller skips it.
// `lang` ('en' | 'ja') limits the search to that card language's catalogue;
// omitted (or 'mixed'), every loaded catalogue is searched.
// Live scan's "already own it" check for one captured card
// (services/owned_cards.py). `card` is null when the match maps to no card.
// The scanner's top pick for each unreviewed scan in the caller's queue, so
// Live scan can hold back a card already sent and waiting for review.
// CollectorVision's corrected crop of one capture, for its tray thumbnail
// (upright, cropped to the card). 204 when no card is found; nothing is stored.
export const getCapturePreviewCrop = blob =>
  api.post('/live-scan/preview-crop', blob, {
    headers: { 'Content-Type': blob?.type || 'image/jpeg' },
    responseType: 'blob',
    timeout: 20 * 1000,
  })

export const getLiveScanQueueCards = () =>
  api.get('/live-scan/queue-cards', { timeout: 15 * 1000 }).then(r => r.data)

export const checkOwnedCard = body =>
  api.post('/live-scan/owned', body, { timeout: 5 * 1000 }).then(r => r.data)

// Price and artist facts for cards the set-aside rules judge, keyed by card id
// (services/card_facts.py). Only cards the caller may see come back.
export const fetchCardFacts = cardIds =>
  api.post('/live-scan/card-facts', { card_ids: cardIds }, { timeout: 15 * 1000 }).then(r => r.data)

// The collector's remembered Live scan setup, kept per user on the server:
// `{ setup }`, `setup` null until one is saved (api/live_scan.py).
export const fetchLiveScanSetup = () =>
  api.get('/live-scan/setup', { timeout: 10 * 1000 }).then(r => r.data)

export const saveLiveScanSetup = setup =>
  api.put('/live-scan/setup', { setup }, { timeout: 10 * 1000 }).then(r => r.data)

export const identifyLiveScanCrop = (blob, { lang, cards = false } = {}) => {
  const params = {}
  if (lang === 'en' || lang === 'ja') params.lang = lang
  if (cards) params.cards = 1
  return api.post('/live-scan/identify', blob, {
    headers: { 'Content-Type': blob?.type || 'image/jpeg' },
    params: Object.keys(params).length ? params : undefined,
    timeout: 5 * 1000,
  }).then(r => r.data)
}

// The rectified crop CollectorVision derives for one stored scan image.
// Dev-only: a deployment without the lab answers 404, and an abstention is
// 409 — both are ordinary for a caller with a raw-photo fallback. `source` is
// the server's X-Crop-Source header ("collectorvision" or "phone"), which says
// which path produced these bytes; `edge` is its X-Crop-Edge header ("clear",
// "flush" or "unknown"), which says whether the card was measured inside the
// source photo; and `identified`/`score` are X-Crop-Identified/X-Crop-Score,
// which say whether CollectorVision recognised the card and how sure it was.
// `cutOff` is X-Crop-Cut-Off: "1" when the detected card touches the photo's
// edge (part of it is probably missing from the upload), "0" when it does not,
// and empty when the server had no verdict.
// Callers decide with `cropSourceFromHeaders`; this function only carries the
// headers.
// `tone: 'catalogue'` matches the crop's colour to the card's catalogue image
// (only when the crop was matched to it): for the photo kept on a card, never
// for review's comparison. `size` is `'thumb'` for lists/thumbnails or `'full'`
// for zoom/compare and the saved collection photo; omitting it asks for `full`.
export const fetchScanCrop = (stem, { tone, size } = {}) => {
  const params = {}
  if (tone) params.tone = tone
  if (size) params.size = size
  return api.get(`/live-scan/proposals/${encodeURIComponent(stem)}/crop`, {
    responseType: 'blob',
    ...(Object.keys(params).length ? { params } : {}),
  })
    .then(r => ({
      blob: r.data,
      source: String(r.headers?.['x-crop-source'] || ''),
      edge: String(r.headers?.['x-crop-edge'] || ''),
      identified: String(r.headers?.['x-crop-identified'] || ''),
      score: String(r.headers?.['x-crop-score'] || ''),
      tone: String(r.headers?.['x-crop-tone'] || ''),
      cutOff: String(r.headers?.['x-crop-cut-off'] || ''),
    }))
}

export default api
