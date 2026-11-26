/**
 * The few `source_refs_json` entries a BUSINESS user may see about where a received batch came from, whatever the transport (a file's remote path, an MQTT topic, a webhook event
 * id, an API page …). A whitelist, never a pass-through: the others (a REST host, a pagination cursor, a content hash …) stay with the administration console.
 */
export const BUSINESS_SOURCE_REFS = ['transport', 'remotePath', 'topic', 'topics', 'messages', 'page', 'eventId'] as const;

/** Only the whitelisted, non-empty entries of a batch's source references; null when none apply (a REST or MQTT batch has no file path, and none is invented). */
export function businessSourceRefs(refs: Record<string, string> | null | undefined): Record<string, string> | null {
  if (!refs) return null;
  const out: Record<string, string> = {};
  for (const key of BUSINESS_SOURCE_REFS) {
    const value = refs[key];
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}
