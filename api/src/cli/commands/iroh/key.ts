/**
 * Generate a persistent identity for an iroh node.
 *
 * The secret stays on this machine; the endpoint id is the public half that peers put in their
 * `IROH_PEERS` allowlist.
 */
export default async function irohKey(): Promise<void> {
	// Imported here rather than at module scope: `cli/index.ts` loads every command eagerly, and
	// `@number0/iroh` is a native addon nobody running an unrelated command should pay for
	const { SecretKey } = await import('@number0/iroh');

	const secretKey = SecretKey.generate();

	process.stdout.write(`IROH_SECRET_KEY="${Buffer.from(secretKey.toBytes()).toString('base64')}"\n`);
	process.stdout.write(`\nEndpoint id (public, share with peers): ${secretKey.public().toString()}\n`);

	process.exit(0);
}
