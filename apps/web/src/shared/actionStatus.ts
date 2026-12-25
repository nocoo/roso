import type { ActionItem, ActionStatusPatch } from './types.ts'

export interface NormalizedActionStatusTarget {
	done: boolean
	dismissed: boolean
}

export function normalizeActionStatusTarget(
	input: boolean | ActionStatusPatch,
): NormalizedActionStatusTarget {
	if (typeof input === 'boolean') {
		return { done: input, dismissed: false }
	}
	if (input.dismissed === true) {
		return { done: false, dismissed: true }
	}
	if (input.done === true) {
		return { done: true, dismissed: false }
	}
	return { done: false, dismissed: false }
}

export function applyActionStatusTarget(
	item: ActionItem,
	target: NormalizedActionStatusTarget,
): { changed: boolean; next: ActionItem } {
	const curDone = Boolean(item.done)
	const curDismissed = Boolean(item.dismissed)
	if (curDone === target.done && curDismissed === target.dismissed) {
		return { changed: false, next: item }
	}
	if (target.dismissed) {
		return {
			changed: true,
			next: {
				id: item.id,
				text: item.text,
				...(item.owner ? { owner: item.owner } : {}),
				done: false,
				dismissed: true,
			},
		}
	}
	return {
		changed: true,
		next: {
			id: item.id,
			text: item.text,
			...(item.owner ? { owner: item.owner } : {}),
			done: target.done,
		},
	}
}

export function isActionOpen(item: Pick<ActionItem, 'done' | 'dismissed'>): boolean {
	return !item.done && !item.dismissed
}
