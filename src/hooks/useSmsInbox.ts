'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { SmsLogEntry } from '@/types';
import { onDataRefresh } from '@/lib/refresh';

const POLL_MS = 10000;

/** Messages waiting in the review inbox. Polls while the app is open. */
export function useSmsInbox(enabled = true) {
  const [pending, setPending] = useState<SmsLogEntry[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const inFlight = useRef(false);

  const fetchPending = useCallback(async () => {
    if (!enabled || inFlight.current) return;
    inFlight.current = true;
    try {
      const res = await fetch('/api/sms/messages?status=needs_review&limit=50');
      if (!res.ok) return;
      const data = await res.json();
      const messages: SmsLogEntry[] = data.messages || [];
      setPending(messages);
      setPendingCount(
        typeof data.pendingCount === 'number' ? data.pendingCount : messages.length
      );
    } catch {
      // Next poll will try again.
    } finally {
      inFlight.current = false;
      setIsLoading(false);
    }
  }, [enabled]);

  useEffect(() => {
    fetchPending();
  }, [fetchPending]);

  useEffect(() => onDataRefresh(fetchPending), [fetchPending]);

  useEffect(() => {
    if (!enabled) return;
    const timer = window.setInterval(fetchPending, POLL_MS);
    return () => window.clearInterval(timer);
  }, [enabled, fetchPending]);

  return { pending, pendingCount, isLoading, refetch: fetchPending };
}
