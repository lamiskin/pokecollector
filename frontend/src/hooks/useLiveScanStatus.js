import { useQuery } from '@tanstack/react-query'

import { getLiveScanStatus } from '../api/client'

// Whether this instance offers Live scan, and whether it can name cards
// (CollectorVision installed). A 404 means "not here": no retries, no error.
export function useLiveScanStatus() {
  const query = useQuery({
    queryKey: ['live-scan-status'],
    queryFn: getLiveScanStatus,
    retry: false,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  })
  return {
    loading: query.isLoading,
    available: query.data?.live_scan === true,
    // Card languages CollectorVision can name here ('en', 'ja'), following the
    // instance's synced languages and the catalogues it has.
    identityLanguages: Array.isArray(query.data?.identity_languages) ? query.data.identity_languages : [],
  }
}
