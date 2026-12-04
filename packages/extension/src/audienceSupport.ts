// Which of this user's computers are too old to work out a campaign's audience.
// An old build can't be changed after the fact: meeting a 'filtered' audience
// when it is due, it errors before sending anything. So the newer computers say
// so, next to the campaign.
//
// Pure module: no chrome, no DOM.

import type { CampaignAudience } from './campaigns';
import type { DeviceInfo } from './devices';

/** The first build that reads each kind of audience. Unlisted = every build. */
const SINCE: Partial<Record<CampaignAudience['kind'], string>> = { filtered: '1.4.186' };

function older(version: string | undefined, than: string): boolean {
  // A computer that never reported a version predates all of this.
  if (!version) return true;
  const a = version.split('.').map(Number);
  const b = than.split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff) return diff < 0;
  }
  return false;
}

export interface AudienceSupport {
  /** The version a computer needs. */
  needs: string;
  /** Other computers that are older than that. */
  outdated: DeviceInfo[];
  /** The one that is sending now, if it is among them. */
  sender?: DeviceInfo;
}

/** Null when every computer can read it, or there is only this one. */
export function audienceSupport(
  audience: CampaignAudience | undefined,
  machines: { syncEnabled: boolean; selfId: string; senderId: string | null; devices: DeviceInfo[] } | null | undefined,
): AudienceSupport | null {
  const needs = audience && SINCE[audience.kind];
  if (!needs || !machines?.syncEnabled) return null;
  const outdated = machines.devices.filter((d) => d.id !== machines.selfId && older(d.version, needs));
  if (!outdated.length) return null;
  const sender = outdated.find((d) => d.id === machines.senderId);
  return { needs, outdated, ...(sender ? { sender } : {}) };
}
