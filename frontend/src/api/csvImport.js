import { uuidv4 } from '../offline/uuid'

// The proxy allows an import five minutes; the client-wide 30 s gave up on
// large files that the server then finished.
export const CSV_IMPORT_TIMEOUT_MS = 5 * 60 * 1000

const memory = new Map()

const read = name => {
  try { return sessionStorage.getItem(name) ?? memory.get(name) } catch { return memory.get(name) }
}
const write = (name, key) => {
  memory.set(name, key)
  try { sessionStorage.setItem(name, key) } catch { /* memory still has it */ }
}
const forget = name => {
  memory.delete(name)
  try { sessionStorage.removeItem(name) } catch { /* nothing stored */ }
}

// No answer, a server error or "still running" leaves the outcome unknown.
const outcomeUnknown = error => {
  const status = error?.response?.status
  return !status || status >= 500 || status === 409
}

/**
 * Send an import with an Idempotency-Key. Choosing the same file again after an
 * unknown outcome reuses the key, so the server does not add its rows twice.
 * After a definite answer the next import of the file is a new one.
 */
export async function sendCsvImport(target, file, send) {
  const name = `csv-import:${target}:${file.name}:${file.size}:${file.lastModified}`
  const key = read(name) || uuidv4()
  write(name, key)
  try {
    const result = await send({
      headers: { 'Content-Type': 'multipart/form-data', 'Idempotency-Key': key },
      timeout: CSV_IMPORT_TIMEOUT_MS,
    })
    forget(name)
    return result
  } catch (error) {
    if (!outcomeUnknown(error)) forget(name)
    throw error
  }
}
