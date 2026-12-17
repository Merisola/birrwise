'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { SmsLogEntry } from '@/types';
import { onDataRefresh } from '@/lib/refresh';

const POLL_MS = 15000;

/** Newest messages from the SMS log. Polls while the page using it is open. */
export function useSmsLog() {
  const [messages, setMessages] = useState<SmsLogEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const fetchMessages = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const res = await fetch('/api/sms/messages');
      if (!res.ok) throw new Error('Failed to load the SMS log');
      const data = await res.json();
      setMessages(data.messages || []);
      setTotal(data.total || 0);
      setError(null);
    } catch {
      setError('Could not load the SMS log. Try again.');
    } finally {
      inFlight.current = false;
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchMessages();
  }, [fetchMessages]);

  useEffect(() => onDataRefresh(fetchMessages), [fetchMessages]);

  useEffect(() => {
    const timer = window.setInterval(fetchMessages, POLL_MS);
    return () => window.clearInterval(timer);
  }, [fetchMessages]);

  return { messages, total, isLoading, error, refetch: fetchMessages };
}
