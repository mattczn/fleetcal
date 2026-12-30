'use client';

/**
 * Purchases whose truck needs a person: GPS and tank level point to a
 * different truck than the one it's on, or to a likely one when it has none.
 * Either answer is final; the automatic check won't touch it again.
 */

import { useState } from 'react';
import { parseFuelStation, type FuelTransaction } from '@fleetcal/types';
import { railway } from '@/lib/railway';

interface Props {
  transactions: FuelTransaction[];
  assetLabelById: Map<number, string>;
  onDecided: () => void;
}

export default function FuelTruckReview({ transactions, assetLabelById, onDecided }: Props) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [failedId, setFailedId] = useState<string | null>(null);

  const rows = transactions.filter(t =>
    (t.truckCheck === 'conflict' || t.truckCheck === 'suggested') && t.suggestedAssetId != null);
  if (rows.length === 0) return null;

  const label = (id: number) => assetLabelById.get(id) ?? `Truck #${id}`;

  async function decide(t: FuelTransaction, assetId: number | null) {
    setBusyId(t.id); setFailedId(null);
    try {
      await railway.assignFuelTransaction(t.id, { driverId: t.driverId ?? null, assetId });
      onDecided();
    } catch (err) {
      console.error('[fuel truck review] save failed:', err);
      setFailedId(t.id);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="rounded-lg overflow-hidden" style={{ background: 'var(--gc-surface)', border: '1px solid var(--gc-border-light)' }}>
      <div className="px-4 py-3 text-[11px] font-bold uppercase tracking-wider" style={{ color: 'var(--gc-text-3)' }}>
        Which truck? ({rows.length})
      </div>
      {rows.map(t => {
        const suggested = label(t.suggestedAssetId!);
        const current = t.assetId != null ? label(t.assetId) : null;
        const station = parseFuelStation(t.location ?? '');
        const buttons: [string, number | null, boolean][] = [
          [`Use ${suggested}`, t.suggestedAssetId!, true],
          [current ? `Keep ${current}` : 'Leave without a truck', t.assetId ?? null, false],
        ];
        return (
          <div key={t.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5" style={{ borderTop: '1px solid var(--gc-border-light)' }}>
            <div className="flex-1 min-w-[240px]">
              <div className="text-[13px] font-semibold" style={{ color: 'var(--gc-text-1)' }}>
                {current ? `On ${current}, but GPS and tank level point to ${suggested}` : `No truck yet, probably ${suggested}`}
              </div>
              <div className="text-[12px]" style={{ color: 'var(--gc-text-2)' }}>
                {new Date(`${t.transactionDate}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' })}
                {' · '}{station.name}{station.town ? `, ${station.town}` : ''}
                {t.dieselGallons != null && ` · ${t.dieselGallons.toFixed(1)} gal`}
                {` · $${t.totalCharged.toFixed(2)}`}
              </div>
              {failedId === t.id && (
                <div className="text-[12px]" style={{ color: '#b91c1c' }}>Couldn’t save. Try again.</div>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {buttons.map(([text, assetId, primary]) => (
                <button
                  key={text}
                  type="button"
                  disabled={busyId != null}
                  onClick={() => void decide(t, assetId)}
                  className="rounded-md text-[12.5px] font-semibold"
                  style={{
                    padding: '6px 12px',
                    background: primary ? 'var(--gc-blue)' : 'transparent',
                    color: primary ? '#fff' : 'var(--gc-text-1)',
                    border: `1px solid ${primary ? 'var(--gc-blue)' : 'var(--gc-border)'}`,
                    opacity: busyId != null ? 0.5 : 1,
                    cursor: busyId != null ? 'default' : 'pointer',
                  }}>
                  {text}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
