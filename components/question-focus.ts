"use client";

import { useEffect, useRef } from "react";
import { useOptionalInteractionLayers } from "./interaction-layers";
import { isInteractionScopeEligible } from "./plugin-input-focus";
import { rightPanelOrigin } from "./right-panel-state";
import { isDictationActive } from "./dictation-state";
import { focusAtCaret } from "./path-input";

/** A new question may take the caret unless the learner is using it: typing
 *  somewhere, dictating, selecting text, or working in a side surface. An
 *  empty chat composer is only waiting, so it gives the caret up. */
export function questionMayTakeFocus(doc: Document): boolean {
	if (isDictationActive()) return false;
	const selection = doc.getSelection?.();
	const active = doc.activeElement as HTMLElement | null;
	if (!active || active === doc.body) return !selection || selection.isCollapsed !== false;
	if (rightPanelOrigin(active) || active.closest('[data-testid="side-thread"]')) return false;
	const typing = active.isContentEditable || active.hasAttribute("data-file-path-input") || /^(INPUT|TEXTAREA|SELECT|IFRAME)$/.test(active.tagName);
	if (typing) return !!active.closest('[data-testid="composer"]') && active.dataset.empty === "true";
	return !selection || selection.isCollapsed !== false;
}

/** A course question is a card in the transcript, whose end can sit behind the
 *  text box. Bring the whole card above it, or a focused field stays unseen. */
function revealCourseQuestion(field: HTMLElement): void {
	const card = field.closest<HTMLElement>('[data-testid="course-question-card"]');
	if (!card) return;
	const covered = field.ownerDocument.querySelector<HTMLElement>('[data-testid="dock-spacer"]')?.offsetHeight ?? 0;
	card.style.scrollMarginBottom = `${covered}px`;
	card.scrollIntoView?.({ block: "nearest" });
}

/** Put the caret in a question's field once, when the question first opens.
 *  Folding and reopening the same question never takes the caret again. */
export function useQuestionFocus(id: string, open: boolean, field: () => HTMLElement | null): void {
	const controller = useOptionalInteractionLayers();
	const handled = useRef<string | null>(null);
	const read = useRef(field);
	read.current = field;
	useEffect(() => {
		if (!open || handled.current === id) return;
		const target = read.current();
		if (!target) return;
		handled.current = id;
		if (isInteractionScopeEligible(target, controller) && questionMayTakeFocus(target.ownerDocument)) {
			focusAtCaret(target);
			revealCourseQuestion(target);
		}
	}, [id, open, controller]);
}
