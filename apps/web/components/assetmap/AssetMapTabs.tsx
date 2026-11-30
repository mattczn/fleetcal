'use client';

/**
 * The asset map has two faces and they answer different questions:
 * the map is "where is everything", the yard view is "what needs
 * moving". Same derivation underneath, so they cannot disagree.
 */

import { useState } from 'react';
import { Map as MapIcon, ListChecks } from 'lucide-react';
import AssetMapView from './AssetMapView';
import YardPlanningView from './YardPlanningView';

export default function AssetMapTabs() {
  const [tab, setTab] = useState<'map' | 'yard'>('map');
  return (
    <div>
      <div
        className="flex items-center gap-1"
        style={{ padding: '8px 16px', borderBottom: '1px solid var(--gc-border-light)' }}
      >
        <Tab on={tab === 'map'} onClick={() => setTab('map')} icon={<MapIcon size={13} />} label="Map" />
        <Tab on={tab === 'yard'} onClick={() => setTab('yard')} icon={<ListChecks size={13} />} label="Yard planning" />
      </div>
      {tab === 'map' ? <AssetMapView /> : <YardPlanningView />}
    </div>
  );
}

function Tab({ on, onClick, icon, label }: { on: boolean; onClick: () => void; icon: React.ReactNode; label: string }) {
  return (
    <button
      onClick={onClick}
      className="flex items-center gap-1.5 rounded"
      style={{
        fontSize: 12.5, fontWeight: 650, padding: '6px 11px', border: 'none', cursor: 'pointer',
        background: on ? 'var(--gc-bg)' : 'transparent',
        color: on ? 'var(--gc-text-1)' : 'var(--gc-text-3)',
      }}
    >
      {icon}{label}
    </button>
  );
}
