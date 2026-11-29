import { createTestingPinia } from '@pinia/testing';
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { useFieldDetailStore } from '../store';
import FieldDetailAdvancedField from './field-detail-advanced-field.vue';
import type { GlobalMountOptions } from '@/__utils__/types';
import InterfaceTags from '@/interfaces/tags/tags.vue';

const global: GlobalMountOptions = {
	mocks: { $t: (key: string) => key },
	plugins: [createTestingPinia({ createSpy: vi.fn, stubActions: false })],
};

function mountComponent() {
	return mount(FieldDetailAdvancedField, { shallow: true, global });
}

describe('sync targets', () => {
	let fieldDetailStore: ReturnType<typeof useFieldDetailStore>;

	beforeEach(() => {
		fieldDetailStore = useFieldDetailStore();
		fieldDetailStore.$reset();
		fieldDetailStore.field.type = 'string';
	});

	test('offers the app and admin presets', () => {
		const tags = mountComponent().findComponent(InterfaceTags);

		expect(tags.props('presets')).toEqual(['app', 'admin']);
		expect(tags.props('value')).toBe(null);
	});

	test('is hidden for alias fields', () => {
		fieldDetailStore.field.type = 'alias';

		expect(mountComponent().findComponent(InterfaceTags).exists()).toBe(false);
	});

	test('stores the selected targets', () => {
		mountComponent().findComponent(InterfaceTags).vm.$emit('input', ['admin']);

		expect(fieldDetailStore.field.meta?.sync).toEqual(['admin']);
		expect(fieldDetailStore.fieldUpdates.meta?.sync).toEqual(['admin']);
	});

	test('stores null when all targets are removed', () => {
		fieldDetailStore.field.meta = { sync: ['admin'] };

		mountComponent().findComponent(InterfaceTags).vm.$emit('input', []);

		expect(fieldDetailStore.field.meta?.sync).toBe(null);
		expect(fieldDetailStore.fieldUpdates.meta?.sync).toBe(null);
	});
});
