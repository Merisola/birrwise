'use client';

import React, { useState } from 'react';
import { useSmsLog } from '@/hooks/useSmsLog';
import {
  SmsLogList,
  SMS_SOURCES,
  smsDirection,
  SmsSourceFilter,
  SmsDirectionFilter,
} from '@/components/sms-log/SmsLogList';
import { SmsFormatsCard } from '@/components/sms-log/SmsFormatsCard';
import { ReloadButton } from '@/components/layout/ReloadButton';
import { useUIState } from '@/context/UIContext';
import { SmsMessageStatus } from '@/types';

export const dynamic = 'force-dynamic';

type SmsStatusFilter = 'All' | 'pending' | SmsMessageStatus;

const STATUS_FILTERS: Array<{ value: SmsStatusFilter; label: string }> = [
  { value: 'All', label: 'All statuses' },
  { value: 'pending', label: 'Needs review' },
  { value: 'created', label: 'Logged' },
  { value: 'duplicate', label: 'Duplicate' },
  { value: 'skipped', label: 'Skipped' },
  { value: 'ignored', label: 'Ignored' },
];

function matchesStatus(entryStatus: SmsMessageStatus, filter: SmsStatusFilter): boolean {
  if (filter === 'All') return true;
  if (filter === 'pending') {
    return entryStatus === 'needs_review' || entryStatus === 'received';
  }
  return entryStatus === filter;
}

export default function SmsLogPage() {
  const { messages, total, isLoading, error } = useSmsLog();
  const { openReview } = useUIState();
  const [source, setSource] = useState<SmsSourceFilter>('All');
  const [direction, setDirection] = useState<SmsDirectionFilter>('All');
  const [statusFilter, setStatusFilter] = useState<SmsStatusFilter>('All');

  const pending = messages
    .filter((m) => m.status === 'needs_review')
    .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt));

  const shown = messages.filter(
    (m) =>
      (source === 'All' || m.source === source) &&
      (direction === 'All' || smsDirection(m) === direction) &&
      matchesStatus(m.status, statusFilter)
  );

  return (
    <div className="page-view management-page">
      <div className="management-head">
        <div>
          <h2>SMS log</h2>
          <p>
            Every message received from CBE, BOA and Telebirr. Messages from any
            other sender are not stored.
          </p>
        </div>
        <ReloadButton />
      </div>

      <div className="sms-legend">
        <span className="sms-legend-label">Source</span>
        {SMS_SOURCES.map((s) => (
          <span key={s} className="sms-legend-item">
            <i className="sms-source" data-source={s} aria-hidden="true">{s === 'Telebirr' ? 'TB' : s}</i>
            {s}
          </span>
        ))}
        <span className="sms-legend-divider" />
        <span className="sms-legend-label">Money</span>
        <span className="sms-legend-item"><b className="sms-swatch amt-in">+</b> In</span>
        <span className="sms-legend-item"><b className="sms-swatch amt-out">−</b> Out</span>
        <span className="sms-legend-item"><b className="sms-swatch amt-transfer">⇄</b> Transfer</span>
      </div>

      {pending.length > 0 && (
        <div className="sms-notice sms-notice-review">
          <span>
            {pending.length} message{pending.length === 1 ? '' : 's'} waiting for review. They are
            not in your ledger yet — approve, skip or teach the wording.
          </span>
          <button
            type="button"
            className="primary-btn"
            onClick={() => openReview(pending[0].id)}
          >
            Review oldest
          </button>
        </div>
      )}

      <div className="sms-filters">
        <div className="filters">
          {(['All', ...SMS_SOURCES] as SmsSourceFilter[]).map((s) => (
            <button
              key={s}
              type="button"
              className={`filter${source === s ? ' active' : ''}`}
              onClick={() => setSource(s)}
            >
              {s}
            </button>
          ))}
        </div>
        <div className="filters">
          {(['All', 'In', 'Out', 'Transfer'] as SmsDirectionFilter[]).map((d) => (
            <button
              key={d}
              type="button"
              className={`filter${direction === d ? ' active' : ''}`}
              onClick={() => setDirection(d)}
            >
              {d === 'All' ? 'All money' : d}
            </button>
          ))}
        </div>
      </div>

      <div className="filters sms-status-filters">
        {STATUS_FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            className={`filter${statusFilter === f.value ? ' active' : ''}`}
            onClick={() => setStatusFilter(f.value)}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="panel sms-panel">
        {error && <div className="empty">{error}</div>}
        {!error && isLoading && <div className="empty">Loading messages…</div>}
        {!error && !isLoading && (
          <SmsLogList messages={shown} onReview={(id) => openReview(id)} />
        )}
        {!error && !isLoading && total > messages.length && (
          <div className="sms-more">
            Showing the newest {messages.length} of {total} messages.
          </div>
        )}
      </div>

      <div className="sms-formats-wrap">
        <SmsFormatsCard />
      </div>
    </div>
  );
}
