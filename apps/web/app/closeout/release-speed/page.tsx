'use client';

import ReleaseSpeedView from '@/components/closeout/ReleaseSpeedView';
import RequireCap from '@/components/auth/RequireCap';

export default function ReleaseSpeedPage() {
  return (
    <RequireCap cap="closeout.access" module="closeout">
      <ReleaseSpeedView />
    </RequireCap>
  );
}
