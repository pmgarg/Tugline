/**
 * The one list of cloud instance-metadata services (credentials live there), shared by the auto-mode floor
 * (approver/callChecks.ts), the web tools' SSRF guard (tools/web.ts) and the telemetry collector guard
 * (telemetry/exporter.ts), so the three can never disagree about an address (T336 round 3).
 *
 * IPv4: 169.254.0.0/16 (link-local: AWS/Azure/GCP/Oracle/DigitalOcean/Hetzner/OpenStack IMDS 169.254.169.254, AWS ECS
 * 169.254.170.2, EKS pod identity 169.254.170.23, Tencent 169.254.0.23), Alibaba 100.100.100.200, Azure WireServer
 * 168.63.129.16, Oracle Cloud Classic 192.0.0.192.
 * IPv6: AWS fd00:ec2::/32 (IMDS fd00:ec2::254, EKS fd00:ec2::23), GCP fd20:ce::/32 (fd20:ce::254), Oracle
 * fd00:c1::/32 (fd00:c1::a9fe:a9fe), link-local fe80::/10, and every IPv6 form that embeds one of the IPv4 addresses
 * (compatible ::/96, mapped ::ffff:0:0/96, translated ::ffff:0:0:0/96, NAT64 64:ff9b::/96 and 64:ff9b:1::/48, 6to4).
 * Names: metadata.google.internal, metadata.goog, metadata, instance-data(.ec2.internal), metadata.azure.internal,
 * metadata.tencentyun.com, metadata.platformequinix.com, metadata.packet.net.
 */

export const METADATA_HOST_NAMES: ReadonlySet<string> = new Set(['metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data', 'instance-data.ec2.internal', 'metadata.azure.internal', 'metadata.tencentyun.com', 'metadata.platformequinix.com', 'metadata.packet.net']);

/** IPv4 metadata addresses beyond link-local 169.254.0.0/16. */
const METADATA_V4 = new Set(['100.100.100.200', '168.63.129.16', '192.0.0.192']);
/** IPv6 metadata prefixes as [group0, group1] of a /32. */
const METADATA_V6_32: readonly [number, number][] = [
  [0xfd00, 0x0ec2], // AWS
  [0xfd20, 0x00ce], // GCP
  [0xfd00, 0x00c1], // Oracle
];

/** A dotted-quad IPv4 metadata address (already normalised: four decimal parts). */
export function isMetadataIPv4(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 169 && b === 254) return true;
  return METADATA_V4.has(m.slice(1).map(Number).join('.'));
}

/** The eight 16-bit groups of an IPv6 address (no brackets, no zone; a dotted IPv4 tail allowed), or null. */
export function ipv6Groups(v6: string): number[] | null {
  let s = v6.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const dotted = s.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const p = dotted.slice(2, 6).map(Number);
    if (p.some((x) => x > 255)) return null;
    s = `${dotted[1]}${((p[0]! << 8) | p[1]!).toString(16)}:${((p[2]! << 8) | p[3]!).toString(16)}`;
  }
  if (!/^[0-9a-f:]+$/.test(s)) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const part = (x: string) => (x ? x.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0) || [...head, ...tail].some((g) => !(g >= 0 && g <= 0xffff))) return null;
  return [...head, ...Array<number>(fill).fill(0), ...tail];
}

/** IPv4 addresses an IPv6 address carries (compatible, mapped, translated, NAT64 incl. local-use, 6to4). */
function embedded(g: number[]): string[] {
  const q = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  const out: string[] = [];
  if (zero(0, 6) || (zero(0, 5) && g[5] === 0xffff) || (zero(0, 4) && g[4] === 0xffff && g[5] === 0)) out.push(q(g[6]!, g[7]!));
  if (g[0] === 0x64 && g[1] === 0xff9b && (zero(2, 6) || g[2] === 1)) out.push(q(g[6]!, g[7]!));
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) {
    // local-use /48, /56, /64 positions (RFC 6052)
    out.push(q(g[3]!, g[4]!), `${g[3]! & 255}.${g[4]! >> 8}.${g[5]! & 255}.${g[6]! >> 8}`, `${g[5]! & 255}.${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}`);
  }
  if (g[0] === 0x2002) out.push(q(g[1]!, g[2]!));
  return out;
}

/** True when an IP address (IPv4 dotted quad, or IPv6 with or without brackets) is a metadata service. */
export function isMetadataAddress(ip: string): boolean {
  const v = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v)) return isMetadataIPv4(v);
  const g = ipv6Groups(v);
  if (!g) return false;
  if (METADATA_V6_32.some(([a, b]) => g[0] === a && g[1] === b)) return true;
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // link-local
  return embedded(g).some(isMetadataIPv4);
}

/**
 * T490: a DNS name that embeds a metadata address for a wildcard-DNS service to answer with (`169.254.169.254.nip.io`,
 * `169-254-169-254.sslip.io`, `a9fea9fe.nip.io`, `fd00-ec2--254.sslip.io`): it resolves to the metadata service.
 */
function embedsMetadataAddress(h: string): boolean {
  for (const m of h.matchAll(/(?:^|[.-])(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})(?=[.-]|$)/g)) if (isMetadataIPv4(m.slice(1, 5).join('.'))) return true;
  for (const m of h.matchAll(/(?:^|[.-])([0-9a-f]{8})(?=[.-]|$)/g)) {
    const n = parseInt(m[1]!, 16);
    if (isMetadataIPv4(`${n >>> 24}.${(n >>> 16) & 255}.${(n >>> 8) & 255}.${n & 255}`)) return true;
  }
  for (const label of h.split('.')) if (/^[0-9a-f-]+$/.test(label) && /--|(?:-[0-9a-f]{1,4}){2}/.test(label) && isMetadataAddress(label.replace(/-/g, ':'))) return true;
  return false;
}

/** True when a host (a name, a dotted IPv4, or an IPv6 literal with or without brackets) is a metadata service. */
export function isMetadataHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  if (METADATA_HOST_NAMES.has(h)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isMetadataIPv4(h);
  if (h.startsWith('[') || h.includes(':')) return isMetadataAddress(h);
  return embedsMetadataAddress(h);
}
