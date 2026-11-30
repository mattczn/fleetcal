'use client';

/**
 * /asset-map — trucks, trailers, and what is in them.
 *
 * Built alongside /trailers rather than replacing it: that page is
 * being worked on in parallel, and the two answer different questions
 * (where is the fleet vs what needs moving). Retire whichever loses.
 *
 * Rules and the evidence behind them: docs/asset-map-model.md.
 */

import DataLoader from '@/components/DataLoader';
import RequireCap from '@/components/auth/RequireCap';
import YardPlanningView from '@/components/assetmap/YardPlanningView';
import EventModal from '@/components/calendar/EventModal';

export default function AssetMapPage() {
  return (
    <RequireCap cap="loads.view" module="trailers">
      <DataLoader />
      <YardPlanningView />
      <EventModal />
    </RequireCap>
  );
}
