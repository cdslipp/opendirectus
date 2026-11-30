export type ShareScope = {
	collection: string;
	item: string;
};

export type Accountability = {
	role: string | null;
	roles: string[];
	user: string | null;
	admin: boolean;
	app: boolean;
	share?: string;
	ip: string | null;
	userAgent?: string;
	origin?: string;
	session?: string;
	/** Set on writes that apply another node's change (NETWORK_NODES.md); `origin` is that node's id */
	replication?: { origin: string };
};
