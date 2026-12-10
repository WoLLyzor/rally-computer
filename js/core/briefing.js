// The spoken briefing at the end of the import's check: what the route holds and what to watch, in a few short
// sentences (zones, CASTs, pauses, standing instructions, the map, what's still unchecked).
import { zoneEdge } from './instruction.js';

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const clock = (tod) => { const m = Math.round(tod / 60), hh = Math.floor(m / 60) % 24, mm = m % 60; return `${hh % 12 || 12}:${String(mm).padStart(2, '0')} ${hh < 12 ? 'a m' : 'p m'}`; };

// instructions: the route; digest: the GIs; lock: the stored lock; checks: core/selfcheck.js result (with settled
// lines removed); car: { number, outTod } when known; banned: the GIs' rule against phones or outside help.
export function briefing({ instructions = [], digest = null, lock = null, checks = null, car = null, banned = null }) {
  const ins = instructions, s = [];
  const turns = ins.filter((r) => r.action === 'turn').length, resets = ins.filter((r) => r.reset_odo).length;
  s.push(`${digest?.title ? `${digest.title}. ` : ''}${plural(ins.length, 'instruction')}, ${plural(turns, 'turn')}${resets ? `, ${plural(resets, 'odometer reset')}` : ''}.`);
  if (car?.number != null && car?.outTod != null) s.push(`Car ${car.number}, out at ${clock(car.outTod)}.`);
  const casts = ins.filter((r) => r.cast_mph > 0).map((r) => r.cast_mph);
  if (casts.length) s.push(`First CAST ${casts[0]}${casts.length > 1 ? `, then ${plural(casts.length - 1, 'change')}, between ${Math.min(...casts)} and ${Math.max(...casts)}` : ''}.`);
  const zones = {};
  for (const r of ins) if (zoneEdge(r) === 'start') zones[r.zone || 'other'] = (zones[r.zone || 'other'] || 0) + 1;
  const z = Object.entries(zones).map(([k, n]) => plural(n, `${k === 'other' ? '' : `${k} `}zone`));
  if (z.length) s.push(`${z.join(' and ')}.`);
  const pauses = ins.filter((r) => r.pause_s > 0).length, gains = ins.filter((r) => r.gain_s > 0).length;
  if (pauses || gains) s.push(`${[pauses ? plural(pauses, 'pause') : '', gains ? plural(gains, 'gain') : ''].filter(Boolean).join(' and ')}.`);
  const si = digest?.special_instructions || [];
  if (si.length) s.push(`${plural(si.length, 'standing instruction')}: ${si.slice(0, 4).map((x) => `${x.label ? `${x.label}, ` : ''}${x.text.length > 90 ? `${x.text.slice(0, 87)}…` : x.text}`).join('. ')}.`);
  if (banned) s.push('The GIs ban phones or outside help, so the tablet read the pages after them.');
  if (!lock || lock.error) s.push('There’s no map for this route: the app follows it by the odometer.');
  else { const f = (lock.flagged || []).length; s.push(f ? `${plural(f, 'turn')} the map couldn’t settle.` : 'Every turn is on the map.'); }
  if (checks) {
    const { confirmed, disputed, unchecked } = checks.summary;
    s.push(`${confirmed} lines confirmed${disputed ? `, ${disputed} still to check` : ''}${unchecked ? `, ${unchecked} not checked` : ''}.`);
  }
  s.push('Ready when you are.');
  return s.join(' ');
}
