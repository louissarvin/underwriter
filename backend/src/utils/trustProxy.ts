import { BlockList, isIPv4, isIPv6 } from 'node:net';

/**
 * Builds a Fastify trustProxy function that trusts only the immediate peer, and only when it is inside one of the
 * given CIDRs. With no CIDRs nothing is trusted and request.ip is the socket address.
 */
export const createTrustProxy = (cidrs: string[]): ((address: string, hop: number) => boolean) => {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [net, bits] = cidr.split('/');
    const type = isIPv4(net) ? 'ipv4' : isIPv6(net) ? 'ipv6' : null;
    const prefix = Number(bits ?? (type === 'ipv4' ? 32 : 128));
    if (!type || !Number.isInteger(prefix) || prefix < 0 || prefix > (type === 'ipv4' ? 32 : 128)) {
      throw new Error(`TRUST_PROXY_CIDRS: invalid CIDR "${cidr}"`);
    }
    list.addSubnet(net, prefix, type);
  }
  return (address: string, hop: number): boolean => {
    if (hop !== 0 || cidrs.length === 0) return false;
    // Dual stack sockets report IPv4 peers as ::ffff:a.b.c.d
    const v4 = address.startsWith('::ffff:') && isIPv4(address.slice(7)) ? address.slice(7) : address;
    if (isIPv4(v4)) return list.check(v4, 'ipv4');
    if (isIPv6(v4)) return list.check(v4, 'ipv6');
    return false;
  };
};
