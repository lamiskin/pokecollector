import { createContext, useContext } from 'react'

// A fixed footer slot owned by Modal / Sheet. Children portal persistent actions
// (like the scan undo bar) into it so they stay in the viewport, never cover
// scrolling content, and remain inside the dialog's focus trap.
export const ModalFooterContext = createContext(null)
export const useModalFooterHost = () => useContext(ModalFooterContext)
