import { isIP } from 'net';
import { classifyAddress, HostAllowlistEntry, resolveSafeTarget } from '../../../common/utils/connection-test.util';
import { AllowlistEntry } from '../../reading-ingestion/reading-source.constants';
import { AdapterError } from './reading-source-adapter.interface';

/** Hosts an adapter may connect to, validated by the one shared SSRF guard (decision D9): public addresses always; a private / LAN address only through an
 *  exact entry in THIS source's allowlist; link-local, metadata, multicast and reserved addresses never. Returns the IP the connection must be pinned to. */
export async function resolveAllowedHost(host: string, port: number, allowlist: ReadonlyArray<AllowlistEntry> | undefined): Promise<string> {
  // An address literal in a class no allowlist can open says so plainly (the shared guard words every refusal alike, on purpose): approving it would never help.
  if (isIP(host.replace(/^\[|\]$/g, '')) !== 0 && classifyAddress(host.replace(/^\[|\]$/g, '')) === 'never') {
    throw new AdapterError('config', `"${host}" is a link-local, multicast or reserved address (the cloud metadata address is one): it can never be used as a source, not even through the network allowlist.`);
  }
  const carrier = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  try {
    const target = await resolveSafeTarget(`http://${carrier}:${port}/`, { allowlist: (allowlist ?? []) as ReadonlyArray<HostAllowlistEntry> });
    return target.validatedIp;
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (/could not be resolved/i.test(message)) throw new AdapterError('transient', `The host "${host}" could not be resolved.`);
    throw new AdapterError('config', `"${host}:${port}" is not reachable from here. A private (LAN) address must be approved for this source in its network allowlist.`);
  }
}

/** Validates the allowlist entries an administrator submits: exact host (no wildcards or ranges), optional port. */
export function validateAllowlist(entries: unknown): string[] {
  if (entries === undefined || entries === null) return [];
  if (!Array.isArray(entries)) return ['The network allowlist must be a list.'];
  const issues: string[] = [];
  if (entries.length > 20) issues.push('At most 20 hosts can be allowlisted for one source.');
  for (const [i, entry] of entries.entries()) {
    const e = entry as AllowlistEntry;
    if (!e || typeof e.host !== 'string' || e.host.trim() === '' || e.host.length > 255) issues.push(`Allowlist entry ${i + 1}: a host is required.`);
    else if (/[*?\s/]|\.\.|^\./.test(e.host.trim())) issues.push(`Allowlist entry ${i + 1}: "${e.host}" must be one exact host name or IP address (no patterns, ranges or paths).`);
    if (e && e.port !== undefined && (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535)) issues.push(`Allowlist entry ${i + 1}: the port must be 1-65535.`);
  }
  return issues;
}
