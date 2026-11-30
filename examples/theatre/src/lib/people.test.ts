import type { Member } from '@directus/presence';
import { describe, expect, test } from 'vitest';
import { inField, otherPeople } from './people';

function member(uid: string, user: string, focus: string | null = null, self = false): Member {
	return { uid, user: { id: user, name: user, initials: user }, color: '#000', focus, self };
}

const room = [
	member('1', 'ada', null, true),
	member('2', 'ada', 'title'),
	member('3', 'grace', 'description'),
	member('4', 'grace'),
];

describe('otherPeople', () => {
	test('lists each other person once, leaving out your own tabs', () => {
		expect(otherPeople(room).map((member) => member.user.id)).toEqual(['grace']);
	});
});

describe('inField', () => {
	test('finds who else is in a field, your other tabs included', () => {
		expect(inField(room, 'title').map((member) => member.uid)).toEqual(['2']);
		expect(inField(room, 'description').map((member) => member.uid)).toEqual(['3']);
	});

	test('never counts this tab', () => {
		expect(inField([member('1', 'ada', 'title', true)], 'title')).toEqual([]);
	});
});
