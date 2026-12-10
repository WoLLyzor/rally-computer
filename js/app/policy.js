// Who may read the instruction pages in the cloud (Claude). One line decides the default (the user's call):
//  'claude-reads'   Claude reads whenever there's a key and signal, unless the scanned GIs ban phones or outside
//                   help (then the tablet reads the rest).
//  'rallymaster-ok' Claude reads at an event only when the crew ticks that the rallymaster allowed it.
// A home test (practice, an old packet) is always allowed to use Claude.
export const CLOUD_POLICY = 'claude-reads';

// settings: the app's settings; ctx: { rallymasterOk, homeTest } (the scan screen's ticks).
export function cloudAllowed(settings, ctx = {}) {
  if (settings?.reading === 'tablet' || !settings?.apiKey) return false;
  if (ctx.homeTest) return true;
  return CLOUD_POLICY === 'claude-reads' || !!ctx.rallymasterOk;
}

// What a reading cost, US$ per million tokens: input, output, cache write (5 min), cache read. From
// platform.claude.com/docs/en/about-claude/pricing, read 2026-12-09.
const PRICES = {
  'claude-fable-5-2': [8, 40, 10, 0.2],
  'claude-opus-5-5': [4, 20, 5, 0.2],
  'claude-sonnet-5-5': [2, 10, 2.5, 0.1],
  'claude-haiku-5-5': [0.1, 0.5, 0.125, 0.01],
};
// usage: the API's usage (summed over the passes); model: the model that read (the passes share one by default).
export function costOf(usage, model = 'claude-opus-5-5') {
  const p = PRICES[model];
  if (!usage || !p) return null;
  return ((usage.input_tokens || 0) * p[0] + (usage.output_tokens || 0) * p[1] + (usage.cache_creation_input_tokens || 0) * p[2] + (usage.cache_read_input_tokens || 0) * p[3]) / 1e6;
}
