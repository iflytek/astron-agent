import type { SkillSandboxConfig } from '@/types/sandbox';

type Connection = Pick<SkillSandboxConfig, 'domain' | 'apiKey'>;

export interface ProbeResult {
  connection: Connection;
  result: SkillSandboxConfig;
}

const E2B_SDK_DOMAIN = 'e2b.app';
const DOMAIN_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const normalizeDomain = (raw?: string): string =>
  (raw ?? '').trim().toLowerCase();

export function isValidE2BDomain(raw: string): boolean {
  const candidate = normalizeDomain(raw);
  if (!candidate) return true;
  if (
    candidate.length > 253 ||
    candidate.includes('://') ||
    /[\s/?#@\\[\]]/.test(candidate)
  ) {
    return false;
  }
  const parts = candidate.split(':');
  if (parts.length > 2) return false;
  const [host, portStr] = parts;
  if (!host || host.length > 253) return false;
  if (portStr !== undefined) {
    if (!/^\d+$/.test(portStr)) return false;
    const port = Number(portStr);
    if (port < 1 || port > 65535) return false;
  }
  const labels = host.split('.');
  return (
    !labels.every(label => /^\d+$/.test(label)) &&
    labels.every(label => DOMAIN_LABEL_PATTERN.test(label))
  );
}

const endpointOf = (
  domain: string | undefined,
  saved: SkillSandboxConfig
): string =>
  normalizeDomain(domain) ||
  normalizeDomain(saved.defaultDomain) ||
  E2B_SDK_DOMAIN;

/** Whether the saved key was entered for another endpoint than the domain resolves to now. */
export function needsFreshKey(
  domain: string | undefined,
  saved: SkillSandboxConfig
): boolean {
  return (
    Boolean(saved.apiKeyMasked) &&
    endpointOf(domain, saved) !== saved.apiKeyDomain
  );
}

/** The key field for a domain: the saved key's mask only stands for the endpoint of that key. */
export function apiKeyForDomain(
  values: Connection,
  saved: SkillSandboxConfig
): string {
  if (!saved.apiKeyMasked) return values.apiKey;
  if (needsFreshKey(values.domain, saved)) {
    return values.apiKey === saved.apiKey ? '' : values.apiKey;
  }
  return values.apiKey || saved.apiKey;
}

/** The test result that applies to the connection in the form, if there is one. */
export function currentTestResult(
  provider: string | null,
  values: Connection,
  saved: SkillSandboxConfig,
  probe: ProbeResult | null
): SkillSandboxConfig | null {
  const applies = (connection: Connection): boolean =>
    provider !== 'e2b' ||
    (values.apiKey === connection.apiKey &&
      endpointOf(values.domain, saved) ===
        endpointOf(connection.domain, saved));
  if (probe && applies(probe.connection)) return probe.result;
  return provider === saved.provider && applies(saved) ? saved : null;
}
