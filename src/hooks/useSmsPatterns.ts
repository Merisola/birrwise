'use client';

import { useCallback, useEffect, useState } from 'react';
import { SmsPattern } from '@/types';
import { onDataRefresh } from '@/lib/refresh';

/** Saved SMS formats (learned, built-in overrides and ignore formats). */
export function useSmsPatterns() {
  const [patterns, setPatterns] = useState<SmsPattern[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const fetchPatterns = useCallback(async () => {
    try {
      const res = await fetch('/api/sms/patterns');
      if (!res.ok) return;
      const data = await res.json();
      setPatterns(data.patterns || []);
    } catch {
      // Keep the last list; next refresh will retry.
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchPatterns();
  }, [fetchPatterns]);

  useEffect(() => onDataRefresh(fetchPatterns), [fetchPatterns]);

  return { patterns, isLoading, refetch: fetchPatterns };
}
