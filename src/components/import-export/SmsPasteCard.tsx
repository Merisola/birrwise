'use client';

import React, { useState } from 'react';
import { money } from '@/lib/utils';
import { useUIState } from '@/context/UIContext';

interface SmsPreview {
  date: string;
  time: string;
  name: string;
  amount: number;
  type: 'income' | 'expense' | 'transfer';
  category: string;
  note: string;
  icon: string;
  account: { id: string; short: string; name: string };
  balanceBefore: number;
  balanceAfter: number;
  smsBalance?: number;
  duplicate: boolean;
  similarWarning?: string;
  balanceMismatch?: { expected: number; stated: number };
  feeAmount?: number;
  transferDirection?: 'in' | 'out';
  transferGroupId?: string;
}

interface SmsPasteCardProps {
  onIngested: () => void;
}

/**
 * Recover an SMS that never reached the webhook (phone offline, forwarding
 * failure, macro disabled). Confirming goes through the same server pipeline
 * as the webhook: built-in formats log, recognised new formats go to the
 * review inbox, and unreadable messages can be sent to review as well.
 */
export const SmsPasteCard: React.FC<SmsPasteCardProps> = ({ onIngested }) => {
  const { openReview } = useUIState();
  const [sender, setSender] = useState('Telebirr');
  const [message, setMessage] = useState('');
  const [preview, setPreview] = useState<SmsPreview | null>(null);
  const [canQueue, setCanQueue] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const resetResult = () => {
    setPreview(null);
    setCanQueue(false);
    setError('');
    setStatus('');
  };

  const submit = async (isPreview: boolean) => {
    if (!message.trim()) {
      setError('Paste the SMS text first.');
      return;
    }
    setBusy(true);
    setError('');
    setStatus('');
    try {
      const res = await fetch('/api/sms/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sender, message, preview: isPreview }),
      });
      const data = await res.json();

      if (!res.ok) {
        if (isPreview && (res.status === 422 || res.status === 400)) {
          setCanQueue(true);
        }
        throw new Error(data.error || 'Failed to read this SMS');
      }

      if (data.ignored) {
        setPreview(null);
        setCanQueue(false);
        setMessage('');
        setStatus(
          data.ignoredByFormat
            ? 'This wording matches a format you chose to ignore; it was logged as ignored.'
            : data.message || 'Sender is not CBE, BOA or Telebirr; nothing was stored.'
        );
        onIngested();
        return;
      }

      if (data.duplicate) {
        setPreview(null);
        setCanQueue(false);
        setStatus(
          data.message || 'This SMS is already in your ledger — duplicate skipped.'
        );
        return;
      }

      if (data.queued && data.messageId) {
        setPreview(null);
        setCanQueue(false);
        setMessage('');
        setStatus('Sent to the review inbox.');
        openReview(data.messageId);
        return;
      }

      if (isPreview) {
        setPreview(data.preview as SmsPreview);
        setCanQueue(false);
      } else {
        const created = data.created;
        setPreview(null);
        setCanQueue(false);
        setMessage('');
        if (created) {
          setStatus(
            `Added ${money(created.amount)} to ${created.account.short} on ${created.date}.`
          );
          onIngested();
        } else {
          setStatus('Done.');
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to read this SMS');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="manage-card">
      <h3>Add a missed SMS</h3>
      <p className="help">
        Paste an SMS that never reached the webhook (connection outage, phone
        off, forwarding failure). The same parser runs — dates, service fees,
        VAT and the stated balance are read from the message. Unrecognised bank
        messages can still be sent to the review inbox. Pasting the same SMS
        twice is safe.
      </p>

      <div className="field">
        <label>SENDER</label>
        <input
          className="settings-input"
          value={sender}
          onChange={(e) => setSender(e.target.value)}
          placeholder="Telebirr, CBE, BOA…"
        />
      </div>

      <div className="field">
        <label>SMS TEXT</label>
        <textarea
          className="settings-input"
          rows={6}
          value={message}
          onChange={(e) => {
            setMessage(e.target.value);
            resetResult();
          }}
          placeholder="Paste the full SMS here…"
          style={{ resize: 'vertical', fontFamily: 'inherit' }}
        />
      </div>

      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        <button
          type="button"
          className="primary-btn"
          onClick={() => submit(true)}
          disabled={busy || !message.trim()}
        >
          {busy && !preview ? 'Reading…' : 'Preview'}
        </button>
        {preview && !preview.duplicate && (
          <button
            type="button"
            className="primary-btn"
            onClick={() => submit(false)}
            disabled={busy}
          >
            {busy ? 'Adding…' : 'Add transaction'}
          </button>
        )}
        {canQueue && !preview && (
          <button
            type="button"
            className="primary-btn"
            onClick={() => submit(false)}
            disabled={busy || !message.trim()}
          >
            {busy ? 'Sending…' : 'Send to review'}
          </button>
        )}
        {(message || preview) && (
          <button
            type="button"
            className="secondary-btn"
            onClick={() => {
              setMessage('');
              resetResult();
            }}
            disabled={busy}
          >
            Clear
          </button>
        )}
      </div>

      {error && (
        <div className="file-meta" style={{ color: 'var(--red)', marginTop: '10px' }}>
          {error}
        </div>
      )}
      {status && (
        <div className="file-meta" style={{ marginTop: '10px' }}>
          {status}
        </div>
      )}

      {preview && (
        <div
          style={{
            marginTop: '14px',
            padding: '12px',
            border: '1px solid var(--line)',
            borderRadius: '10px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
            <strong>{preview.name}</strong>
            <strong>{money(preview.amount)}</strong>
          </div>
          <div className="file-meta" style={{ marginTop: '6px' }}>
            {preview.date} · {preview.time} · {preview.account.short} ·{' '}
            {preview.category} ·{' '}
            <span className={`category-tag ${preview.type}`}>{preview.type}</span>
          </div>
          <p className="help" style={{ margin: '8px 0 0' }}>
            {preview.note}
          </p>
          {preview.feeAmount !== undefined && preview.feeAmount > 0 && (
            <div className="file-meta" style={{ marginTop: '6px' }}>
              Transfer {money(preview.amount)} + bank fee{' '}
              {money(preview.feeAmount)}
            </div>
          )}
          {!preview.duplicate && (
            <>
              <div className="file-meta" style={{ marginTop: '8px' }}>
                Balance: {money(preview.balanceBefore)} →{' '}
                <strong>{money(preview.balanceAfter)}</strong>
                {preview.smsBalance !== undefined && (
                  <> · SMS says {money(preview.smsBalance)}</>
                )}
              </div>
              {preview.smsBalance !== undefined &&
                Math.abs(preview.smsBalance - preview.balanceAfter) < 0.005 && (
                  <div
                    className="file-meta"
                    style={{ marginTop: '4px', color: 'var(--green, #2f9e6f)' }}
                  >
                    ✓ Matches the balance stated in the SMS.
                  </div>
                )}
            </>
          )}
          {preview.similarWarning && !preview.duplicate && (
            <div style={{ marginTop: '8px', color: 'var(--amber)', fontSize: '10px', lineHeight: 1.5 }}>
              {preview.similarWarning}
            </div>
          )}
          {preview.duplicate ? (
            <div style={{ marginTop: '8px', color: 'var(--amber)', fontSize: '11px' }}>
              This SMS is already in your ledger — it will not be added twice.
            </div>
          ) : (
            <>
              {preview.balanceMismatch && (
                <div style={{ marginTop: '8px', color: 'var(--amber)', fontSize: '10px', lineHeight: 1.5 }}>
                  The SMS balance differs from the app by{' '}
                  {money(
                    Math.abs(
                      preview.balanceMismatch.stated - preview.balanceMismatch.expected
                    )
                  )}
                  . Another SMS may also be missing — add missed messages oldest
                  first.
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
