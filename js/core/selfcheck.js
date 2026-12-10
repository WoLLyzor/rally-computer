// The import's own check of every line ("show up and go"): what confirms it and what's in dispute, so the
// navigator sees only the lines the checks disagree on.
//  - The map: the route lock found the turn at a junction that fits its direction and mileage (and its road name
//    when the map has one: a name or route number the map doesn't carry is unknown, not a disagreement).
//  - Two readings: Claude's two passes (A fields, B proofread) and the tablet's own reading of the number boxes
//    Claude located (app/ocr.js readNumbers: digits and the decimal point only, without Claude's value as a hint).
//    Mileages, CASTs and pause/gain amounts must agree, unless the map confirms the mileage.
//  - Sanity: mileages increasing (resets allowed), CAST within the road's usual limit, zones paired.
// Statuses: confirmed (checked and agreed), disputed (shown to the navigator), unchecked (nothing to check it by).
const M_PER_MI = 1609.344;
// The usual limit by road class (motorway … track), mph: a CAST above it is checked (a rally's CAST is at or under
// the limit, so 38 on a 35 mph street is likelier a misread 33).
export const CLASS_LIMIT = [70, 65, 65, 65, 65, 55, 35, 25, 25];
const AFTER_M = 150;   // the road a CAST applies to: where the route is this far past its line

// The point s metres along the stored lock's path ({ ll: [[lat, lon]], cum: [m] }), or null.
export function pathPoint(path, s) {
  const { ll, cum } = path || {};
  if (!ll?.length || !cum?.length) return null;
  if (s <= cum[0]) return ll[0];
  for (let i = 1; i < cum.length; i++) {
    if (cum[i] >= s) { const f = (s - cum[i - 1]) / Math.max(1e-9, cum[i] - cum[i - 1]); return [ll[i - 1][0] + f * (ll[i][0] - ll[i - 1][0]), ll[i - 1][1] + f * (ll[i][1] - ll[i - 1][1])]; }
  }
  return ll[ll.length - 1];
}

const close = (a, b, tol) => a != null && b != null && Math.abs(a - b) <= tol + 1e-9;
const sameDigits = (a, b) => a != null && b != null && String(a).replace(/[^0-9]/g, '').replace(/^0+(?=\d)/, '') === String(b).replace(/[^0-9]/g, '').replace(/^0+(?=\d)/, '');
const nameKey = (s) => String(s).toUpperCase().replace(/\b(?:ROAD|RD|STREET|ST|AVENUE|AVE|DRIVE|DR|LANE|LN|HIGHWAY|HWY|PIKE|TRAIL|TRL)\b\.?/g, '').replace(/[^A-Z0-9]/g, '');
const omText = (v) => (v == null ? '—' : Number(v).toFixed(2));

// instructions: the route's rows (normalized; Claude's carry review[] and numbers{}; the tablet's carry src.ocr).
// lock: the stored lock (routelock.serializeLock + map), or null/error. flags: runChecks' flags.
// roadClassAt(lat, lon) -> road class index or null (optional; sampled AFTER_M along the route past each CAST line).
export function selfCheck({ instructions, lock = null, flags = [], roadClassAt = null }) {
  const lockRows = new Map((lock?.rows || []).map((r) => [r.n, r]));
  const flagged = new Map((lock?.flagged || []).map((f) => [f.n, f]));
  const danger = new Map();
  for (const f of flags) if (f.n != null && f.severity === 'danger') danger.set(f.n, [...(danger.get(f.n) || []), f.message]);
  const rows = [...instructions].sort((a, b) => (a.n ?? 1e9) - (b.n ?? 1e9));
  let prevTurnD = 0;
  const out = [];
  for (const r of rows) {
    const reasons = [], evidence = [];
    const add = (field, text, choices = []) => reasons.push({ field, text, choices });
    const isTurn = r.action === 'turn' && r.dir && r.dir !== 'U';
    const lr = lockRows.get(r.n), fl = flagged.get(r.n), nums = r.numbers || null;
    const review = r.review || [], rv = (f) => review.find((x) => x.field === f);
    const mapOK = !!(isTurn && lr?.turn && !lr.flag && !lr.miss), exact = !!r.src?.exact;
    if (exact) evidence.push('exact text');   // a PDF's own text: nothing was read by eye or by a recognizer
    if (mapOK) evidence.push('map');
    // The road's name: agreement is more evidence; a different or missing name on the map isn't a disagreement
    // (map tiles carry one name or route number, often not the one printed).
    if (mapOK && r.onto && lr.road) evidence.push(nameKey(r.onto) === nameKey(lr.road) ? 'name' : `the map calls it ${lr.road}`);
    // The map tells two mileage readings apart when they put the turn further apart than its fit allows.
    const legM = Math.max(0, ((lr?.D ?? 0) - prevTurnD) * M_PER_MI), tolM = Math.max(30, 0.015 * legM);
    const mapPicks = (v) => mapOK && Number.isFinite(lr.err) && Math.abs(lr.err - (v - r.om) * M_PER_MI) <= tolM;

    // Mileage: Claude's two passes and the tablet's reading of the mileage box.
    if (r.om != null) {
      const readings = [{ who: 'Claude', v: r.om }];
      if (rv('om') && rv('om').b != null) readings.push({ who: 'proofread', v: rv('om').b });
      if (nums?.om?.ok) readings.push({ who: 'tablet', v: nums.om.value, text: nums.om.text });
      const differ = readings.some((x) => !close(x.v, r.om, 0.005) && !sameDigits(x.v, r.om));
      const failed = nums?.om && !nums.om.ok;
      if (differ || failed) {
        const picked = readings.filter((x) => mapPicks(x.v));
        if (picked.length === 1 && close(picked[0].v, r.om, 0.005)) evidence.push('map mileage');
        else if (picked.length === 1) add('om', `The map puts this turn at ${omText(picked[0].v)}, read as ${omText(r.om)}`, [{ label: `${omText(picked[0].v)} (map, ${picked[0].who})`, patch: { om: picked[0].v } }, { label: `${omText(r.om)} (Claude)`, patch: {} }]);
        else {
          const vals = [...new Map(readings.map((x) => [omText(x.v), x])).values()];
          add('om', failed && !differ ? 'The tablet couldn’t read this mileage to check it' : `Mileage read as ${vals.map((x) => `${omText(x.v)} (${x.who})`).join(' and ')}`,
            vals.map((x) => ({ label: `${omText(x.v)} (${x.who})`, patch: close(x.v, r.om, 0.005) ? {} : { om: x.v } })));
        }
      } else if (nums?.om?.ok) evidence.push('mileage read twice');
    }
    // CAST: the two readings must agree (the map can't confirm a speed), and fit the road.
    if (r.cast_mph) {
      const readings = [{ who: 'Claude', v: r.cast_mph }];
      if (rv('cast_mph')?.b) readings.push({ who: 'proofread', v: rv('cast_mph').b });
      if (nums?.cast?.ok) readings.push({ who: 'tablet', v: nums.cast.value });
      const differ = readings.some((x) => x.v !== r.cast_mph);
      if (differ || (nums?.cast && !nums.cast.ok)) {
        const vals = [...new Map(readings.map((x) => [x.v, x])).values()];
        add('cast', differ ? `CAST read as ${vals.map((x) => `${x.v} (${x.who})`).join(' and ')}` : 'The tablet couldn’t read this CAST to check it',
          vals.map((x) => ({ label: `CAST ${x.v} (${x.who})`, patch: x.v === r.cast_mph ? {} : { cast_mph: x.v } })));
      } else if (nums?.cast?.ok) evidence.push('CAST read twice');
      // Over the road's usual limit: likelier a misread digit (33 read as 38), unless the CAST was printed exactly
      // (a PDF's text) or read the same by the tablet on its own.
      const sure = exact || (nums?.cast?.ok && nums.cast.value === r.cast_mph);
      const at = !sure && lr && roadClassAt ? (pathPoint(lock?.path, (lr.s ?? 0) + AFTER_M) ?? [lr.lat, lr.lon]) : null;
      const c = at ? roadClassAt(at[0], at[1]) : null;
      if (c != null && r.cast_mph > CLASS_LIMIT[c]) add('cast', `CAST ${r.cast_mph} is above the usual limit on this kind of road (${CLASS_LIMIT[c]} mph): check it against the page`, [{ label: `CAST ${r.cast_mph} is right`, patch: {} }]);
    }
    // Pause or gain amount, as printed.
    for (const [k, label] of [['pause_s', 'Pause'], ['gain_s', 'Gain']]) {
      if (!(r[k] > 0)) continue;
      const printed = r[k === 'pause_s' ? 'pause_text' : 'gain_text'];
      if (nums?.amount && (!nums.amount.ok || !sameDigits(nums.amount.text, printed))) add(k, nums.amount.ok ? `${label} read as ${printed} (Claude) and ${nums.amount.text} (tablet)` : `The tablet couldn’t read this ${label.toLowerCase()} to check it`, [{ label: `${printed} (Claude)`, patch: {} }]);
      else if (nums?.amount?.ok) evidence.push(`${label.toLowerCase()} read twice`);
      if (rv(k)) add(k, `${label} read differently: ${rv(k).a} and ${rv(k).b}`, [{ label: `${rv(k).a} s`, patch: {} }, { label: `${rv(k).b} s`, patch: { [k]: rv(k).b } }]);
    }
    // The turn on the map.
    if (isTurn && fl) {
      add('turn', `The map: ${fl.why}`, (fl.choices || []).map((c) => ({ label: `${c.id}: ${c.angle > 20 ? 'right' : c.angle < -20 ? 'left' : 'ahead'} onto ${c.road ?? 'a road with no name'}`, pin: c })));
    }
    // What the two passes took the line to mean.
    for (const x of review.filter((y) => y.kind === 'interpretation')) {
      if (['cast_mph', 'pause_s', 'gain_s'].includes(x.field)) continue;   // checked above with the numbers
      if (['dir', 'action', 'cue', 'onto', 'sign_text', 'sign_rel', 'count'].includes(x.field) && mapOK) continue;   // the map settles the turn
      add(x.field, `Read two ways (${x.field.replace('_', ' ')}): ${x.a ?? '—'} or ${x.b ?? '—'}`, [{ label: String(x.a ?? '—'), patch: {} }, { label: String(x.b ?? '—'), patch: { [x.field]: x.b } }]);
    }
    if (rv('row')) add('row', rv('row').a === 'missing' ? 'Only the proofreading found this line' : 'The proofreading didn’t find this line', [{ label: 'Keep it', patch: {} }]);
    if (rv('/0.00')) add('reset', 'Read with and without an odometer reset (/0.00)', [{ label: 'Reset here', patch: { reset_odo: true } }, { label: 'No reset', patch: { reset_odo: false } }]);
    // The tablet's reading alone (no Claude): its own doubt.
    if (!r.review && !exact && r.src?.ocr != null && r.confidence < 0.9) add('text', 'The tablet wasn’t sure of this line', [{ label: 'It’s right', patch: {} }]);
    for (const m of danger.get(r.n) || []) if (!reasons.some((x) => x.text === m)) add('sanity', m, [{ label: 'It’s right as printed', patch: {} }]);
    const status = reasons.length ? 'disputed' : (isTurn ? mapOK : evidence.length > 0) ? 'confirmed' : 'unchecked';
    out.push({ n: r.n, status, reasons, evidence });
    if (isTurn && lr?.D != null) prevTurnD = lr.D;
  }
  const count = (s) => out.filter((x) => x.status === s).length;
  return { rows: out, disputed: out.filter((x) => x.status === 'disputed'), summary: { lines: out.length, confirmed: count('confirmed'), disputed: count('disputed'), unchecked: count('unchecked') } };
}

// The GIs' rules about phones, devices and outside help (Claude's digest, or any rule text): does the event ban
// what cloud reading or the app needs? Returns { banned, text } (text: the rule that says so).
const BAN = /\b(?:no|not|prohibited|forbidden|banned|may\s+not|must\s+not|cannot|can't|isn't\s+allowed|are\s+not\s+allowed|not\s+permitted)\b[^.]{0,80}\b(?:phones?|cell(?:ular)?|smart\s*phones?|electronic|computers?|tablets?|gps|navigation\s+aids?|outside\s+(?:help|assistance|aid))\b|\b(?:phones?|electronic\s+devices?|computers?|gps|outside\s+(?:help|assistance))\b[^.]{0,60}\b(?:prohibited|forbidden|banned|not\s+(?:allowed|permitted)|may\s+not\s+be\s+used)\b/i;
export function aidsBan(digest) {
  if (digest?.aids) return digest.aids === 'banned' ? { banned: true, text: digest.aids_text || 'The GIs ban phones or outside help' } : { banned: false, text: null };   // Claude's reading of the GIs decides
  for (const r of [...(digest?.rules || []), ...(digest?.special_instructions || [])]) if (BAN.test(r.text || '')) return { banned: true, text: r.text };
  return { banned: false, text: null };
}

// The same check on the tablet's own reading of a rules page (plain text), sentence by sentence.
export function banInText(text) {
  for (const t of String(text || '').replace(/\s+/g, ' ').split(/(?<=[.;!?])\s+/)) if (BAN.test(t)) return { banned: true, text: t.trim() };
  return { banned: false, text: null };
}
