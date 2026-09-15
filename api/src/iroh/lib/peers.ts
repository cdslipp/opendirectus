import { EndpointAddr, EndpointId, EndpointTicket } from '@number0/iroh';

/**
 * Parse the configured peer list into the addresses `BusIroh` dials and allowlists.
 *
 * Each entry is either an `EndpointTicket` — the normal form, carrying the peer's id along with the
 * relay and direct addresses needed to reach it — or a bare `EndpointId`, which is enough to
 * allowlist a peer and to find it through a relay, but not to dial it directly.
 *
 * @NOTE the same list can be set on every node in the cluster. `BusIroh` drops its own address, and
 * because only the lexicographically lower of any two ids dials, the higher one never needs more
 * than its peer's id.
 */
export const parsePeers = (entries: readonly unknown[]): EndpointAddr[] =>
	entries.map((entry) => {
		const value = String(entry).trim();

		try {
			return EndpointTicket.fromString(value).endpointAddr();
		} catch {
			// Not a ticket. Fall through to the bare id form rather than failing here — both are
			// valid, and only a value that is neither is a configuration error
		}

		try {
			return new EndpointAddr(EndpointId.fromString(value), null, null);
		} catch {
			throw new Error(`IROH_PEERS entry "${value}" is neither an endpoint ticket nor an endpoint id`);
		}
	});
