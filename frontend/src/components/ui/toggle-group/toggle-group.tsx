import { computed, defineComponent, h, inject, mergeProps, onBeforeUnmount, provide, ref, shallowRef, type ComputedRef, type InjectionKey, type PropType, type Ref } from 'vue';
import { getToggleGroupItemState, getToggleStyleKeys, toggleGroupStyleKeys, toggleValueInList } from '../lib/core';
import type { RadioGroupOrientation, ToggleGroupType, ToggleVariant, ToggleSize } from '../lib/core';
import styles from './toggle-group.module.scss';

type ToggleGroupValue = string | string[];

interface ToggleGroupItemEntry {
	value: ComputedRef<string>;
	disabled: ComputedRef<boolean>;
	el: Ref<HTMLButtonElement | null>;
}

interface ToggleGroupContextValue {
	type: 'single' | 'multiple';
	value: ToggleGroupValue;
	disabled: boolean;
	orientation: RadioGroupOrientation;
	tabStopValue: string | null;
	registerItem: (entry: ToggleGroupItemEntry) => void;
	unregisterItem: (entry: ToggleGroupItemEntry) => void;
	setFocusedValue: (value: string) => void;
	navigateItem: (currentValue: string, event: KeyboardEvent) => void;
	onItemClick: (itemValue: string) => void;
}

type ToggleGroupContext = ComputedRef<ToggleGroupContextValue>;

const ToggleGroupContextKey: InjectionKey<ToggleGroupContext> = Symbol('tile-toggle-group');

export const ToggleGroup = defineComponent({
	name: 'ToggleGroup',
	inheritAttrs: false,
	props: {
		modelValue: {
			type: [String, Array] as PropType<string | string[]>,
			default: undefined,
		},
		defaultValue: {
			type: [String, Array] as PropType<string | string[]>,
			default: undefined,
		},
		type: {
			type: String as PropType<ToggleGroupType>,
			default: 'single',
		},
		orientation: {
			type: String as PropType<RadioGroupOrientation>,
			default: 'horizontal',
		},
		disabled: {
			type: Boolean,
			default: false,
		},
	},
	emits: ['update:modelValue', 'change'],
	setup(props, { emit, slots, attrs }) {
		const internalValue = ref<string | string[]>(props.defaultValue ?? (props.type === 'single' ? '' : []));
		const currentValue = computed(() => (props.modelValue !== undefined ? props.modelValue : internalValue.value));
		const registeredItems = shallowRef<ToggleGroupItemEntry[]>([]);
		const focusedValue = ref<string | null>(null);

		function registerItem(entry: ToggleGroupItemEntry) {
			if (!registeredItems.value.includes(entry)) {
				registeredItems.value = [...registeredItems.value, entry];
			}
		}

		function unregisterItem(entry: ToggleGroupItemEntry) {
			registeredItems.value = registeredItems.value.filter((item) => item !== entry);
		}

		function setFocusedValue(value: string) {
			focusedValue.value = value;
		}

		function getOrderedEnabledItems(): ToggleGroupItemEntry[] {
			if (props.disabled) {
				return [];
			}
			return registeredItems.value
				.filter((item) => !item.disabled.value && !(item.el.value?.disabled ?? false))
				.sort((a, b) => {
					const elA = a.el.value;
					const elB = b.el.value;
					if (!elA || !elB || elA === elB) {
						return 0;
					}
					const pos = elA.compareDocumentPosition(elB);
					return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
				});
		}

		const tabStopValue = computed<string | null>(() => {
			if (props.disabled) {
				return null;
			}
			const enabled = registeredItems.value.filter((item) => !item.disabled.value);
			if (enabled.length === 0) {
				return null;
			}
			if (focusedValue.value !== null && enabled.some((item) => item.value.value === focusedValue.value)) {
				return focusedValue.value;
			}
			const selectedItem = enabled.find((item) =>
				props.type === 'single' ? currentValue.value === item.value.value : Array.isArray(currentValue.value) && currentValue.value.includes(item.value.value),
			);
			return selectedItem ? selectedItem.value.value : enabled[0].value.value;
		});

		function navigateItem(currentItemValue: string, event: KeyboardEvent) {
			if (event.defaultPrevented || props.disabled) {
				return;
			}
			const nextKey = props.orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight';
			const prevKey = props.orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft';
			const isNext = event.key === nextKey;
			const isPrev = event.key === prevKey;
			const isHome = event.key === 'Home';
			const isEnd = event.key === 'End';
			if (!isNext && !isPrev && !isHome && !isEnd) {
				return;
			}

			const enabled = getOrderedEnabledItems();
			if (enabled.length === 0) {
				return;
			}

			const currentIndex = enabled.findIndex((item) => item.value.value === currentItemValue);
			let targetIndex: number;
			if (isHome) {
				targetIndex = 0;
			} else if (isEnd) {
				targetIndex = enabled.length - 1;
			} else if (isNext) {
				targetIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % enabled.length;
			} else {
				targetIndex = currentIndex < 0 ? enabled.length - 1 : (currentIndex - 1 + enabled.length) % enabled.length;
			}

			const target = enabled[targetIndex];
			if (!target) {
				return;
			}
			event.preventDefault();
			focusedValue.value = target.value.value;
			target.el.value?.focus();
		}

		function handleItemClick(itemValue: string) {
			if (props.disabled) {
				return;
			}
			focusedValue.value = itemValue;
			let next: string | string[];

			if (props.type === 'single') {
				next = currentValue.value === itemValue ? '' : itemValue;
			} else {
				const list = Array.isArray(currentValue.value) ? currentValue.value : [];
				next = toggleValueInList(itemValue, list);
			}

			if (props.modelValue === undefined) {
				internalValue.value = next;
			}

			emit('update:modelValue', next);
			emit('change', next);
		}

		const context = computed<ToggleGroupContextValue>(() => ({
			type: props.type,
			value: currentValue.value,
			disabled: props.disabled,
			orientation: props.orientation,
			tabStopValue: tabStopValue.value,
			registerItem,
			unregisterItem,
			setFocusedValue,
			navigateItem,
			onItemClick: handleItemClick,
		}));

		provide(ToggleGroupContextKey, context);

		return () =>
			h(
				'div',
				mergeProps(attrs, {
					role: 'group',
					'aria-disabled': props.disabled ? 'true' : undefined,
					'data-slot': 'toggle-group',
					'data-type': props.type,
					'data-orientation': props.orientation,
					class: styles[toggleGroupStyleKeys.root],
				}),
				slots.default?.(),
			);
	},
});

export const ToggleGroupItem = defineComponent({
	name: 'ToggleGroupItem',
	inheritAttrs: false,
	props: {
		value: { type: String, required: true },
		variant: {
			type: String as PropType<ToggleVariant>,
			default: 'default',
		},
		size: {
			type: String as PropType<ToggleSize>,
			default: 'default',
		},
		disabled: { type: Boolean, default: false },
	},
	setup(props, { slots, attrs }) {
		const context = inject(ToggleGroupContextKey);
		if (!context) {
			throw new Error('ToggleGroupItem must be used within <ToggleGroup>.');
		}
		const contextRef = context;

		const itemRef = ref<HTMLButtonElement | null>(null);
		const selected = computed(() =>
			contextRef.value.type === 'single'
				? contextRef.value.value === props.value
				: Array.isArray(contextRef.value.value)
					? contextRef.value.value.includes(props.value)
					: false,
		);
		const isDisabled = computed(() => contextRef.value.disabled || props.disabled);
		const state = computed(() => getToggleGroupItemState(selected.value));
		const styleKeys = computed(() => getToggleStyleKeys(props.variant, props.size));
		const classes = computed(() => [styles[toggleGroupStyleKeys.item], styles[styleKeys.value.variant], styles[styleKeys.value.size]]);

		const entry: ToggleGroupItemEntry = {
			value: computed(() => props.value),
			disabled: computed(() => props.disabled),
			el: itemRef,
		};
		contextRef.value.registerItem(entry);
		onBeforeUnmount(() => {
			contextRef.value.unregisterItem(entry);
		});

		function handleClick(event: MouseEvent) {
			if (event.defaultPrevented || isDisabled.value) {
				return;
			}
			contextRef.value.onItemClick(props.value);
		}

		function handleFocus() {
			if (!isDisabled.value) {
				contextRef.value.setFocusedValue(props.value);
			}
		}

		function handleKeyDown(event: KeyboardEvent) {
			if (isDisabled.value) {
				return;
			}
			contextRef.value.navigateItem(props.value, event);
		}

		return () =>
			h(
				'button',
				mergeProps(attrs, {
					ref: itemRef,
					type: 'button',
					value: props.value,
					tabindex: isDisabled.value ? -1 : contextRef.value.tabStopValue === props.value ? 0 : -1,
					'aria-pressed': selected.value ? 'true' : 'false',
					'data-state': state.value,
					'data-active': selected.value,
					disabled: isDisabled.value,
					class: classes.value,
					onClick: handleClick,
					onFocus: handleFocus,
					onKeydown: handleKeyDown,
				}),
				slots.default?.(),
			);
	},
});

export default ToggleGroup;
