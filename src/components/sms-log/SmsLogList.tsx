'use client';

import React, { useState } from 'react';
import { SmsLogEntry, SmsSource } from '@/types';
import { fmt } from '@/lib/utils';

export type SmsSourceFilter = 'All' | SmsSource;
export type SmsDirection = 'In' | 'Out' | 'Transfer';
export type SmsDirectionFilter = 'All' | SmsDirection;

export const SMS_SOURCES: SmsSource[] = ['CBE', 'BOA', 'Telebirr'];

const SOURCE_MARK: Record<SmsSource, string> = { CBE: 'CBE', BOA: 'BOA', Telebirr: 'TB' };

/** Money in, money out or a transfer. Null until the message is in the ledger. */
export function smsDirection(entry: SmsLogEntry): SmsDirection | null {
  const t = entry.transaction;
  if (!t) return null;
  if (t.type === 'income') return 'In';
  if (t.type === 'transfer') return 'Transfer';
  return 'Out';
}

const TYPE_LABEL: Record<SmsDirection, string> = {
  In: 'Income',
  Out: 'Payment',
  Transfer: 'Transfer',
};

const STATUS_LABEL: Record<SmsLogEntry['status'], string> = {
  created: 'Logged',
  needs_review: 'Needs review',
  duplicate: 'Duplicate',
  received: 'Still processing',
  skipped: 'Skipped',
  ignored: 'Ignored',
};

function receivedLabel(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface SmsLogListProps {
  messages: SmsLogEntry[];
  onReview?: (id: string) => void;
}

/** One row per stored message. Source, direction and type each have their own
 *  colour and their own text label, so colour is never the only cue. */
export const SmsLogList: React.FC<SmsLogListProps> = ({ messages, onReview }) => {
  const [openId, setOpenId] = useState<string | null>(null);

  if (messages.length === 0) {
    return <div className="empty">No messages to show.</div>;
  }

  return (
    <div className="sms-list">
      {messages.map((entry) => {
        const direction = smsDirection(entry);
        const open = openId === entry.id;
        const sign = direction === 'In' ? '+' : direction === 'Out' ? '−' : direction === 'Transfer' ? '⇄' : '';

        return (
          <div key={entry.id} className={`sms-item${open ? ' open' : ''}`}>
            <button
              type="button"
              className={`sms-row${direction ? ` dir-${direction.toLowerCase()}` : ''}`}
              data-source={entry.source}
              aria-expanded={open}
              onClick={() => setOpenId(open ? null : entry.id)}
            >
              <span className="sms-source" aria-label={entry.source}>
                {SOURCE_MARK[entry.source]}
              </span>

              <span className="sms-main">
                <span className="sms-top">
                  <span className="sms-sender">{entry.source}</span>
                  {direction ? (
                    <span className={`sms-type type-${direction.toLowerCase()}`}>{TYPE_LABEL[direction]}</span>
                  ) : (
                    <span className="sms-type type-none">Not determined</span>
                  )}
                  <span className={`sms-status st-${entry.status}`}>{STATUS_LABEL[entry.status]}</span>
                </span>
                <span className="sms-text">{entry.message}</span>
              </span>

              <span className="sms-side">
                {entry.transaction ? (
                  <span className={`sms-amount amt-${(direction || 'out').toLowerCase()}`}>
                    {sign} {fmt(entry.transaction.amount)}
                  </span>
                ) : (
                  <span className="sms-amount amt-none">—</span>
                )}
                <span className="sms-time">{receivedLabel(entry.receivedAt)}</span>
              </span>
            </button>

            {open && (
              <div className="sms-detail">
                <p className="sms-full">{entry.message}</p>
                <div className="sms-meta">
                  <span>Received {receivedLabel(entry.receivedAt)}</span>
                  <span>Sender: {entry.sender}</span>
                  {entry.deliveryCount > 1 && <span>Delivered {entry.deliveryCount} times</span>}
                  {entry.transaction && <span>In ledger as “{entry.transaction.name}” · {entry.transaction.category}</span>}
                  {entry.pattern && (
                    <span>
                      Format: “{entry.pattern.name}” v{entry.pattern.version}
                      {entry.pattern.status === 'ignore' ? ' · ignored' : entry.pattern.status === 'auto' ? ' · auto-logging' : ' · review'}
                    </span>
                  )}
                </div>
                {entry.processingNote && <div className="sms-note">{entry.processingNote}</div>}
                {entry.status === 'needs_review' && onReview && (
                  <div className="sms-detail-actions">
                    <button
                      type="button"
                      className="primary-btn"
                      onClick={() => onReview(entry.id)}
                    >
                      Review message
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
