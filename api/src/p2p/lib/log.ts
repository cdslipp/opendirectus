import type { SecretKey } from '@number0/iroh';
import type { Knex } from 'knex';
import type { P2PAction, P2PDeltaMessage } from '../types.js';
import { signPayload } from './sign.js';

const P2P_LOG_TABLE = 'directus_p2p_log';

export interface AppendDeltaInput {
	collection: string;
	action: P2PAction;
	key: string;
	item: Record<string, unknown> | null;
	timestamp?: string;
}

interface LogRow {
	seq: number | string;
	collection: string;
	action: P2PAction;
	item_key: string;
	payload: string | null;
	timestamp: string;
	issuer: string;
	signature: string;
}

/**
 * Persistent, signed append-only delta log backed by `directus_p2p_log`.
 *
 * Every row gets a monotonic `seq` from the database, then signs the full delta envelope including
 * that `seq` so community nodes can verify ordering and authenticity offline.
 */
export class P2PLogStore {
	private knex: Knex;
	private secretKey: SecretKey;
	private issuer: string;

	constructor(knex: Knex, secretKey: SecretKey) {
		this.knex = knex;
		this.secretKey = secretKey;
		this.issuer = secretKey.public().toString();
	}

	async latestSeq(collection: string): Promise<number> {
		const row = await this.knex(P2P_LOG_TABLE)
			.where({ collection })
			.max<{ max: number | string | null }>('seq as max')
			.first();

		return row?.max ? Number(row.max) : 0;
	}

	async append(input: AppendDeltaInput): Promise<P2PDeltaMessage> {
		const timestamp = input.timestamp ?? new Date().toISOString();
		const serializedPayload = input.item === null ? null : JSON.stringify(input.item);

		return await this.knex.transaction(async (trx) => {
			const inserted = await trx(P2P_LOG_TABLE)
				.insert({
					collection: input.collection,
					action: input.action,
					item_key: input.key,
					payload: serializedPayload,
					timestamp,
					issuer: this.issuer,
					signature: '',
				})
				.returning('seq');

			const first = inserted[0];

			const seq =
				typeof first === 'object' && first !== null ? Number((first as { seq: number | string }).seq) : Number(first);

			const unsigned = {
				type: 'delta' as const,
				seq,
				collection: input.collection,
				action: input.action,
				key: input.key,
				item: input.item,
				timestamp,
			};

			const auth = signPayload(this.secretKey, unsigned);

			await trx(P2P_LOG_TABLE).where({ seq }).update({ signature: auth.sig, issuer: auth.issuer });

			return { ...unsigned, auth };
		});
	}

	async readSince(collection: string, sinceSeq: number): Promise<P2PDeltaMessage[]> {
		const rows = await this.knex<LogRow>(P2P_LOG_TABLE)
			.where({ collection })
			.andWhere('seq', '>', sinceSeq)
			.orderBy('seq', 'asc');

		return rows.map((row) => ({
			type: 'delta',
			seq: Number(row.seq),
			collection: row.collection,
			action: row.action,
			key: row.item_key,
			item: row.payload === null ? null : (JSON.parse(row.payload) as Record<string, unknown>),
			timestamp: row.timestamp,
			auth: {
				alg: 'ed25519',
				issuer: row.issuer,
				sig: row.signature,
			},
		}));
	}
}
