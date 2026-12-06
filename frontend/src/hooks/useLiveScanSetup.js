import { useQuery } from '@tanstack/react-query'

import { fetchLiveScanSetup, saveLiveScanSetup } from '../api/client'
import { syncLiveScanSetup } from '../utils/liveScanSetup'

export const LIVE_SCAN_SETUP_QUERY_KEY = ['live-scan-setup']

// The collector's remembered Live scan setup (utils/liveScanSetup.js): the
// server's per-user copy, this browser's while it loads or without the server.
// `enabled` is whether this instance offers Live scan.
export function useLiveScanSetup(enabled) {
  const query = useQuery({
    queryKey: LIVE_SCAN_SETUP_QUERY_KEY,
    queryFn: () => syncLiveScanSetup({ fetchSetup: fetchLiveScanSetup, saveSetup: saveLiveScanSetup }),
    enabled: Boolean(enabled),
    staleTime: 30 * 1000,
    retry: false,
  })
  return { setup: query.data ?? null, loading: Boolean(enabled) && query.isLoading }
}
