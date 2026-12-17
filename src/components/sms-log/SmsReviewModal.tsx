'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { useUIState } from '@/context/UIContext';
import { useAccounts } from '@/hooks/useAccounts';
import { useCategories } from '@/hooks/useCategories';
import { useSmsInbox } from '@/hooks/useSmsInbox';
import { emitDataRefresh } from '@/lib/refresh';
import { money } from '@/lib/utils';

type TxType = 'income' | 'expense' | 'transfer';

interface ReviewDraft {
  message: {
    id: string;
    sender: string;
    message: string;
    timestamp: string;
    source: 'CBE' | 'BOA' | 'Telebirr';
    status: string;
    processingNote: string | null;
    receivedAt: string;
    deliveryCount: number;
  };
  draft: {
    name: string;
    amount: number | null;
    type: TxType;
    account: string;
    category: string;
    date: string;
    time: string;
    feeAmount: number;
    transferDirection: 'in' | 'out' | null;
    note: string;
    externalRef: string;
  };
  pattern: {
    id: string;
    name: string;
    version: number;
    status: string;
    origin: string;
    cleanApprovals: number;
    type: TxType;
    autoPromotesAt?: number;
  } | null;
  matchedPatterns: Array<{ id: string; name: string; status: string; version: number }>;
  similarPatterns: Array<{ id: string; name: string; version: number; wildcard: string }>;
  canLearn: boolean;
  learnDefault: boolean;
  formatId?: string;
  smsBalance?: number;
  balanceMismatch?: { expected: number; stated: number };
  similarWarning?: string;
  extractionErrors?: string[];
}

interface ReviewForm {
  name: string;
  amount: string;
  type: TxType;
  account: string;
  category: string;
  date: string;
  time: string;
  feeAmount: string;
  transferDirection: 'in' | 'out';
  note: string;
  externalRef: string;
  learn: boolean;
  widenId: string;
}

const SOURCE_MARK: Record<string, string> = { CBE: 'CBE', BOA: 'BOA', Telebirr: 'TB' };

function toTimeInput(value: string): string {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec((value || '').trim());
  if (!m) return '12:00';
  let hour = Number(m[1]) % 12;
  if (m[3].toUpperCase() === 'PM') hour += 12;
  return `${String(hour).padStart(2, '0')}:${m[2]}`;
}

function fromTimeInput(value: string): string {
  if (!value) return '12:00 PM';
  const [hs, ms] = value.split(':');
  const h24 = Number(hs);
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${String(h12).padStart(2, '0')}:${ms || '00'} ${ampm}`;
}

function formFromDetail(detail: ReviewDraft): ReviewForm {
  return {
    name: detail.draft.name || '',
    amount: detail.draft.amount !== null ? String(detail.draft.amount) : '',
    type: detail.draft.type,
    account: detail.draft.account || '',
    category: detail.draft.category || 'Uncategorized',
    date: detail.draft.date || new Date().toISOString().slice(0, 10),
    time: toTimeInput(detail.draft.time),
    feeAmount: detail.draft.feeAmount ? String(detail.draft.feeAmount) : '',
    transferDirection: detail.draft.transferDirection || 'out',
    note: detail.draft.note || '',
    externalRef: detail.draft.externalRef || '',
    learn: detail.canLearn && detail.learnDefault,
    widenId: '',
  };
}

function receivedLabel(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Global review window. Pending messages open here one at a time; auto-logged
 * messages never pop up. "Later" closes the window without deciding anything.
 */
export const SmsReviewModal: React.FC = () => {
  const {
    reviewMessageId,
    openReview,
    closeReview,
    showToast,
  } = useUIState();
  const { pending, refetch } = useSmsInbox();
  const { accounts } = useAccounts();
  const { categories } = useCategories();

  const [dismissedIds, setDismissedIds] = useState<Set<string>>(() => new Set());
  const [detail, setDetail] = useState<ReviewDraft | null>(null);
  const [form, setForm] = useState<ReviewForm | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);

  // Auto-open the oldest pending message until the user presses "Later".
  useEffect(() => {
    if (reviewMessageId || pending.length === 0) return;
    const oldest = [...pending]
      .sort((a, b) => a.receivedAt.localeCompare(b.receivedAt))
      .find((m) => !dismissedIds.has(m.id));
    if (oldest) openReview(oldest.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, reviewMessageId, dismissedIds]);

  const activeId = reviewMessageId;

  // Escape dismisses the whole current batch just like "Later", so the modal
  // does not instantly reopen on the next render.
  useEffect(() => {
    if (!activeId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || busy) return;
      setDismissedIds((prev) => {
        const next = new Set(prev);
        pending.forEach((m) => next.add(m.id));
        next.add(activeId);
        return next;
      });
      closeReview();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeId, busy, pending, closeReview]);

  useEffect(() => {
    if (!activeId) {
      setDetail(null);
      setForm(null);
      setLoadError('');
      setActionError('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError('');
    setActionError('');
    setDetail(null);
    setForm(null);
    fetch(`/api/sms/messages/${activeId}`)
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Could not load this message.');
        return data as ReviewDraft;
      })
      .then((data) => {
        if (cancelled) return;
        setDetail(data);
        setForm(formFromDetail(data));
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e instanceof Error ? e.message : 'Could not load this message.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  const categoryOptions = useMemo(() => {
    const names = categories.map((c) => c.name);
    const set = new Set<string>(['Uncategorized', ...names]);
    if (form?.category) set.add(form.category);
    return Array.from(set);
  }, [categories, form?.category]);

  const accountOptions = useMemo(() => {
    const list = accounts.map((a) => ({ short: a.short, name: a.name }));
    if (form?.account && !list.some((a) => a.short.toLowerCase() === form.account.toLowerCase())) {
      list.unshift({ short: form.account, name: form.account });
    }
    return list;
  }, [accounts, form?.account]);

  if (!activeId) return null;

  const patch = (values: Partial<ReviewForm>) =>
    setForm((prev) => (prev ? { ...prev, ...values } : prev));

  const dismissLater = () => {
    setDismissedIds((prev) => {
      const next = new Set(prev);
      pending.forEach((m) => next.add(m.id));
      if (activeId) next.add(activeId);
      return next;
    });
    closeReview();
  };

  const afterDecision = async () => {
    emitDataRefresh();
    await refetch();
    closeReview();
  };

  const handleApprove = async () => {
    if (!detail || !form) return;
    const amount = Number(form.amount);
    if (!form.name.trim()) {
      setActionError('Give the transaction a name.');
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      setActionError('Enter an amount above zero.');
      return;
    }
    if (!form.account) {
      setActionError('Choose an account.');
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      const res = await fetch(`/api/sms/messages/${activeId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name.trim(),
          amount,
          type: form.type,
          account: form.account,
          category: form.category || 'Uncategorized',
          date: form.date,
          time: fromTimeInput(form.time),
          note: form.note.trim() || undefined,
          feeAmount: Number(form.feeAmount) || 0,
          transferDirection: form.type === 'transfer' ? form.transferDirection : undefined,
          externalRef: form.externalRef.trim() || null,
          learn: form.learn && detail.canLearn && !form.widenId,
          patternId: detail.pattern?.id ?? null,
          widenPatternId: form.widenId || null,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to approve this message.');

      const parts: string[] = [];
      if (data.duplicate) {
        parts.push('That transaction is already in your ledger.');
      } else if (data.transaction) {
        parts.push(`Added ${money(data.transaction.amount)} to ${data.transaction.account.short}.`);
      }
      if (data.promoted) {
        parts.push('This format will now log matching messages automatically.');
      } else if (data.patternAction === 'widened') {
        parts.push('Format widened for future messages like this and moved back to review.');
      } else if (data.patternAction === 'updated') {
        parts.push('Format updated and moved back to review.');
      } else if (data.patternAction === 'created') {
        parts.push('Format learned — matching messages wait for review first.');
      } else if (
        data.cleanApproval &&
        detail.pattern &&
        detail.pattern.origin === 'learned' &&
        detail.pattern.type === 'expense' &&
        data.cleanApprovals > 0 &&
        data.cleanApprovals < 3
      ) {
        parts.push(`Clean approval ${data.cleanApprovals} of 3 — after 3 it logs automatically.`);
      }
      showToast(parts.join(' ') || 'Added to the ledger.');
      await afterDecision();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Failed to approve this message.');
    } finally {
      setBusy(false);
    }
  };

  const handleSkip = async () => {
    setBusy(true);
    setActionError('');
    try {
      const res = await fetch(`/api/sms/messages/${activeId}/skip`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to skip this message.');
      showToast('Message skipped — nothing was added.');
      await afterDecision();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Failed to skip this message.');
    } finally {
      setBusy(false);
    }
  };

  const handleIgnoreLikeThis = async () => {
    setBusy(true);
    setActionError('');
    try {
      const res = await fetch(`/api/sms/messages/${activeId}/ignore`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to ignore this message.');
      showToast('This message and future ones with the same wording will be ignored.');
      await afterDecision();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Failed to ignore this message.');
    } finally {
      setBusy(false);
    }
  };

  const pattern = detail?.pattern || null;
  const cleanTarget = pattern?.autoPromotesAt || 3;

  return (
    <div
      className="modal-backdrop show sms-review-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="smsReviewTitle"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) dismissLater();
      }}
    >
      <div className="modal sms-review-modal">
        <div className="sms-review-head">
          <div>
            <h3 id="smsReviewTitle">Review SMS</h3>
            <p>Confirm the details before adding this message to your ledger.</p>
          </div>
          {detail && (
            <span className="sms-source" data-source={detail.message.source}>
              {SOURCE_MARK[detail.message.source] || detail.message.source}
            </span>
          )}
        </div>

        {loading && <div className="empty">Loading message…</div>}
        {!loading && loadError && (
          <>
            <div className="sms-review-error">{loadError}</div>
            <div className="sms-review-actions">
              <button type="button" className="secondary-btn" onClick={dismissLater}>
                Close
              </button>
            </div>
          </>
        )}

        {!loading && !loadError && detail && form && (
          <>
            <div className="sms-review-msg">
              <div className="sms-review-msg-meta">
                <span>{detail.message.source}</span>
                <span>From {detail.message.sender}</span>
                <span>Received {receivedLabel(detail.message.receivedAt)}</span>
              </div>
              <p className="sms-review-text">{detail.message.message}</p>
              {detail.message.processingNote && (
                <div className="sms-review-note">{detail.message.processingNote}</div>
              )}
              {detail.extractionErrors && detail.extractionErrors.length > 0 && (
                <div className="sms-review-note">{detail.extractionErrors.join(' ')}</div>
              )}
            </div>

            {pattern && (
              <div className="sms-review-pattern">
                <strong>Saved format “{pattern.name}” v{pattern.version}</strong>
                <span>
                  {pattern.origin === 'builtin'
                    ? 'Built-in format with your adjustments.'
                    : pattern.status === 'auto'
                    ? 'Trusted — matching messages log automatically.'
                    : pattern.type === 'expense'
                    ? `Waiting for review. Clean approvals: ${pattern.cleanApprovals} of ${cleanTarget}${
                        pattern.cleanApprovals >= cleanTarget
                          ? ' — will log automatically.'
                          : ' — after that it logs automatically.'
                      }`
                    : 'Income/formats stay in review until you press “Trust this format” on the SMS log page.'}
                </span>
              </div>
            )}

            {detail.similarPatterns.length > 0 && (
              <div className="sms-review-widen">
                <div className="sms-review-widen-title">Similar saved format</div>
                {detail.similarPatterns.map((p) => (
                  <label key={p.id} className="sms-check">
                    <input
                      type="checkbox"
                      checked={form.widenId === p.id}
                      disabled={busy}
                      onChange={(e) =>
                        patch(
                          e.target.checked
                            ? { widenId: p.id, learn: false }
                            : { widenId: '' }
                        )
                      }
                    />
                    <span>
                      Widen “{p.name}” v{p.version} to also accept “{p.wildcard}”
                      <small>Only changes those differing words; nothing widens on its own.</small>
                    </span>
                  </label>
                ))}
              </div>
            )}

            <div className="sms-review-grid">
              <div className="field sms-span-2">
                <label htmlFor="smsRevName">NAME</label>
                <input
                  id="smsRevName"
                  value={form.name}
                  onChange={(e) => patch({ name: e.target.value })}
                  disabled={busy}
                  placeholder="e.g. Coffee, Salary, Transfer to CBE"
                />
              </div>

              <div className="field">
                <label htmlFor="smsRevAmount">AMOUNT (ETB)</label>
                <input
                  id="smsRevAmount"
                  type="number"
                  step="0.01"
                  min="0"
                  value={form.amount}
                  onChange={(e) => patch({ amount: e.target.value })}
                  disabled={busy}
                  placeholder="0.00"
                />
              </div>

              <div className="field">
                <label htmlFor="smsRevType">TYPE</label>
                <select
                  id="smsRevType"
                  value={form.type}
                  onChange={(e) => patch({ type: e.target.value as TxType })}
                  disabled={busy}
                >
                  <option value="expense">Expense</option>
                  <option value="income">Income</option>
                  <option value="transfer">Transfer</option>
                </select>
              </div>

              {form.type === 'transfer' && (
                <div className="field">
                  <label htmlFor="smsRevDirection">DIRECTION</label>
                  <select
                    id="smsRevDirection"
                    value={form.transferDirection}
                    onChange={(e) =>
                      patch({ transferDirection: e.target.value as 'in' | 'out' })
                    }
                    disabled={busy}
                  >
                    <option value="out">Money out</option>
                    <option value="in">Money in</option>
                  </select>
                </div>
              )}

              <div className="field">
                <label htmlFor="smsRevAccount">ACCOUNT</label>
                <select
                  id="smsRevAccount"
                  value={form.account}
                  onChange={(e) => patch({ account: e.target.value })}
                  disabled={busy}
                >
                  {accountOptions.map((a) => (
                    <option key={a.short} value={a.short}>
                      {a.name} ({a.short})
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor="smsRevCategory">CATEGORY</label>
                <select
                  id="smsRevCategory"
                  value={form.category}
                  onChange={(e) => patch({ category: e.target.value })}
                  disabled={busy}
                >
                  {categoryOptions.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label htmlFor="smsRevDate">DATE</label>
                <input
                  id="smsRevDate"
                  type="date"
                  value={form.date}
                  onChange={(e) => patch({ date: e.target.value })}
                  disabled={busy}
                />
              </div>

              <div className="field">
                <label htmlFor="smsRevTime">TIME</label>
                <input
                  id="smsRevTime"
                  type="time"
                  value={form.time}
                  onChange={(e) => patch({ time: e.target.value })}
                  disabled={busy}
                />
              </div>

              <div className="field">
                <label htmlFor="smsRevFee">FEE (ETB)</label>
                <input
                  id="smsRevFee"
                  type="number"
                  step="0.01"
                  min="0"
                  value={form.feeAmount}
                  onChange={(e) => patch({ feeAmount: e.target.value })}
                  disabled={busy}
                  placeholder="0.00"
                />
                <small className="sms-field-help">
                  Fees are recorded as a separate expense row.
                </small>
              </div>

              <div className="field">
                <label htmlFor="smsRevNote">NOTE (OPTIONAL)</label>
                <input
                  id="smsRevNote"
                  value={form.note}
                  onChange={(e) => patch({ note: e.target.value })}
                  disabled={busy}
                  placeholder="Add context"
                />
              </div>
            </div>

            {(detail.smsBalance !== undefined ||
              detail.balanceMismatch ||
              detail.similarWarning) && (
              <div className="sms-review-balance">
                {detail.similarWarning && (
                  <span className="sms-review-similar">{detail.similarWarning}</span>
                )}
                {detail.smsBalance !== undefined && (
                  <span>SMS states balance {money(detail.smsBalance)}</span>
                )}
                {detail.balanceMismatch && (
                  <span>
                    Differs from the app by{' '}
                    {money(
                      Math.abs(
                        detail.balanceMismatch.stated - detail.balanceMismatch.expected
                      )
                    )}
                    . An older snapshot never overwrites a newer balance.
                  </span>
                )}
              </div>
            )}

            <div className="sms-review-learn">
              <label className="sms-check">
                <input
                  type="checkbox"
                  checked={form.learn}
                  disabled={busy || !detail.canLearn || !!form.widenId}
                  onChange={(e) => patch({ learn: e.target.checked })}
                />
                <span>
                  {pattern
                    ? `Update the saved format “${pattern.name}” with these values`
                    : 'Learn this wording as a new format'}
                  <small>
                    {detail.canLearn
                      ? 'New formats wait for review first; expense formats log automatically after 3 clean approvals. Edits to the format send it back to review. Category changes in this window stay with this transaction only.'
                      : detail.formatId
                      ? 'Built-in format — already logs automatically.'
                      : 'This message has no amount in its text, so a format cannot be learned from it.'}
                  </small>
                </span>
              </label>
            </div>

            {actionError && <div className="sms-review-error">{actionError}</div>}

            <div className="sms-review-actions">
              <button
                type="button"
                className="secondary-btn"
                onClick={dismissLater}
                disabled={busy}
              >
                Later
              </button>
              <div className="sms-review-actions-right">
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={handleSkip}
                  disabled={busy}
                >
                  Skip
                </button>
                <button
                  type="button"
                  className="secondary-btn"
                  onClick={handleIgnoreLikeThis}
                  disabled={busy}
                  title="Stores an ignore format; future messages with this wording are logged as ignored and never added."
                >
                  Skip messages like this
                </button>
                <button
                  type="button"
                  className="primary-btn"
                  onClick={handleApprove}
                  disabled={busy}
                >
                  {busy ? 'Saving…' : 'Approve & add'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
