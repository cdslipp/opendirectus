import type { Member } from '@directus/presence';

/** One member per user: someone with two tabs open is one person */
export function uniquePeople(members: Member[]): Member[] {
	return [...new Map(members.map((member) => [member.user.id, member])).values()];
}

/** Who else is in a room: everyone but you, your other tabs included */
export function otherPeople(members: Member[]): Member[] {
	const me = members.find((member) => member.self)?.user.id;

	return uniquePeople(members.filter((member) => member.user.id !== me));
}

/** The other connections that are in a field */
export function inField(members: Member[], field: string): Member[] {
	return members.filter((member) => !member.self && member.focus === field);
}
