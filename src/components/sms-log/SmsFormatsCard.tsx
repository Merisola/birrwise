'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { SmsPattern } from '@/types';
import { useSmsPatterns } from '@/hooks/useSmsPatterns';
import { useUIState } from '@/context/UIContext';
import { emitDataRefresh, onDataRefresh } from '@/lib/refresh';

const ROLE_LABEL: Record<string, string> = {
  amount: 'amount',
  fee: 'fee',
  balance: 'balance',
  date: 'date',
  time: 'time',
  ref: 'ref',
  ignore: '…',
};

function prettyTemplate(pattern: SmsPattern): string {
  let text = pattern.spec.template;
  for (const [slot, role] of Object.entries(pattern.spec.roles)) {
    text = text.split(`{{${slot}}}`).join(`[${ROLE_LABEL[role] || role}]`);
  }
  return text;
}

const STATUS_LABEL: Record<string, string> = {
  auto: 'Auto-logging',
  review: 'Needs review first',
  ignore: 'Ignored',
};

interface AuditEntry {
  id: string;
  messageId: string | null;
  patternId: string | null;
  action: string;
  actor: string;
  detail: string | null;
  createdAt: string;
}

function actionLabel(action: string): string {
  return action.replace(/_/g, ' ');
}

const SmsAuditHistory: React.FC = () => {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/sms/audit?limit=50');
      if (!res.ok) return;
      const data = await res.json();
      setEntries(data.entries || []);
    } catch {
      // Keep what we had.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (entries === null) return;
    return onDataRefresh(load);
  }, [entries, load]);

  return (
    <details
      className="sms-audit"
      onToggle={(e) => {
        if ((e.target as HTMLDetailsElement).open && entries === null) load();
      }}
    >
      <summary>Activity history</summary>
      {loading && entries === null && <div className="sms-audit-empty">Loading…</div>}
      {entries && entries.length === 0 && (
        <div className="sms-audit-empty">No activity recorded yet.</div>
      )}
      {entries && entries.length > 0 && (
        <ul className="sms-audit-list">
          {entries.map((entry) => (
            <li key={entry.id}>
              <span className="sms-audit-time">
                {new Date(entry.createdAt).toLocaleString('en-GB', {
                  day: '2-digit',
                  month: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
              <span className="sms-audit-action">{actionLabel(entry.action)}</span>
              <span className="sms-audit-actor">{entry.actor}</span>
              {entry.detail && <span className="sms-audit-detail">{entry.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
};

/** Saved formats: trust, send back for correction, delete, plus activity log. */
export const SmsFormatsCard: React.FC = () => {
  const { patterns, isLoading } = useSmsPatterns();
  const { showToast } = useUIState();
  const [busyId, setBusyId] = useState<string | null>(null);

  const act = async (id: string, action: 'trust' | 'demote' | 'delete') => {
    setBusyId(id);
    try {
      const res =
        action === 'delete'
          ? await fetch(`/api/sms/patterns/${id}`, { method: 'DELETE' })
          : await fetch(`/api/sms/patterns/${id}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action }),
            });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update this format.');
      if (action === 'trust') {
        showToast('Format trusted — matching messages will log automatically.');
      } else if (action === 'demote') {
        showToast('Format moved back to review. Matching messages will ask first.');
      } else {
        showToast('Format deleted.');
      }
      emitDataRefresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : 'Failed to update this format.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="manage-card sms-formats-card">
      <h3>Saved formats</h3>
      <p className="help">
        Learnings from reviewed messages. Edits never widen a format by themselves;
        <strong> Trust this format </strong> makes a reviewed format log automatically,
        and <strong>Correct format</strong> sends an automatic one back to review.
        New expense formats log automatically after three clean approvals; income and
        transfer formats stay in review until trusted.
      </p>
      {isLoading && patterns.length === 0 && <div className="empty">Loading formats…</div>}
      {!isLoading && patterns.length === 0 && (
        <div className="sms-formats-empty">
          No saved formats yet. When you approve a message with a new wording, tick
          “Learn this wording as a new format”.
        </div>
      )}
      {patterns.length > 0 && (
        <div className="sms-formats-list">
          {patterns.map((p) => (
            <div key={p.id} className="sms-format">
              <div className="sms-format-main">
                <div className="sms-format-top">
                  <span className="sms-source" data-source={p.source}>
                    {p.source === 'Telebirr' ? 'TB' : p.source}
                  </span>
                  <strong>{p.name}</strong>
                  <span className={`sms-format-status fs-${p.status}`}>
                    {STATUS_LABEL[p.status] || p.status}
                  </span>
                  <span className="sms-format-meta">
                    v{p.version} · {p.origin === 'builtin' ? 'built-in override' : 'learned'}
                    {p.status !== 'ignore' &&
                      ` · ${p.spec.type} → ${p.spec.category || 'Uncategorized'}`}
                    {p.origin === 'learned' &&
                      p.status === 'review' &&
                      p.spec.type === 'expense' &&
                      ` · clean approvals ${Math.min(p.cleanApprovals, 3)}/3`}
                  </span>
                </div>
                <div className="sms-format-template">{prettyTemplate(p)}</div>
              </div>
              <div className="sms-format-actions">
                {p.status === 'review' && (
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={busyId === p.id}
                    onClick={() => act(p.id, 'trust')}
                  >
                    Trust this format
                  </button>
                )}
                {p.status === 'auto' && p.origin === 'learned' && (
                  <button
                    type="button"
                    className="secondary-btn"
                    disabled={busyId === p.id}
                    onClick={() => act(p.id, 'demote')}
                  >
                    Correct format
                  </button>
                )}
                <button
                  type="button"
                  className="secondary-btn sms-danger-btn"
                  disabled={busyId === p.id}
                  onClick={() => act(p.id, 'delete')}
                >
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      <SmsAuditHistory />
    </div>
  );
};
