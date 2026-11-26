import type { RecvStream, SendStream } from '@number0/iroh';

const FRAME_HEADER_BYTES = 4;

export const MAX_P2P_FRAME_BYTES = 64 * 1024 * 1024;

/** Encode a JSON message with a 4-byte big-endian uint32 length prefix. */
export function encodeFrame(message: unknown): number[] {
	const payload = Buffer.from(JSON.stringify(message), 'utf8');

	if (payload.byteLength > MAX_P2P_FRAME_BYTES) {
		throw new Error(`P2P frame is ${payload.byteLength} bytes, over the ${MAX_P2P_FRAME_BYTES} byte limit`);
	}

	const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
	new DataView(frame.buffer).setUint32(0, payload.byteLength);
	frame.set(payload, FRAME_HEADER_BYTES);

	return Array.from(frame);
}

/** Write a length-prefixed JSON frame to a QUIC send stream. */
export async function writeFrame(send: SendStream, message: unknown): Promise<void> {
	await send.writeAll(encodeFrame(message));
}

/** Read one length-prefixed JSON frame from a QUIC receive stream. */
export async function readFrame<T = unknown>(recv: RecvStream): Promise<T> {
	const header = Uint8Array.from(await recv.readExact(FRAME_HEADER_BYTES));
	const length = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0);

	if (length === 0 || length > MAX_P2P_FRAME_BYTES) {
		throw new Error(`Invalid P2P frame length ${length}`);
	}

	const body = Buffer.from(await recv.readExact(length)).toString('utf8');
	return JSON.parse(body) as T;
}
