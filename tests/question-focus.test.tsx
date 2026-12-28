import React, { act } from "react";
(globalThis as Record<string, unknown>).React = React;
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { appendToPrimaryInput } from "../components/dictation.tsx";
import { setDictationActive } from "../components/dictation-state.ts";
import { QuestionDock } from "../components/question-dock.tsx";
import type { AskToolInput, QuizToolInput } from "../src/core/question-core.ts";

const dom = parseHTML("<html><body><div data-testid='composer'><div id='composer' data-file-path-input data-empty='true'></div></div><input id='title'></body></html>");
// linkedom has no focus model: record focus() and announce it as a browser would.
let focused: Element | null = null;
Object.defineProperty(dom.document, "activeElement", { configurable: true, get: () => focused?.isConnected ? focused : dom.document.body });
Object.defineProperty(dom.window.HTMLElement.prototype, "focus", { configurable: true, writable: true, value(this: Element) {
	focused = this;
	this.dispatchEvent(new dom.window.Event("focusin", { bubbles: true }));
} });
Object.assign(globalThis, { window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });

const quiz = { question: "Which?", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }], correctAnswer: "a", explanation: "A." } as QuizToolInput;
const written = { question: "Why?" } as AskToolInput;
const choice = { question: "Pick", options: [{ label: "This" }, { label: "That" }] } as unknown as AskToolInput;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	focused = null; setDictationActive(false);
	dom.document.getElementById("composer")!.setAttribute("data-empty", "true");
});
async function mount(input: QuizToolInput | AskToolInput, toolName: "quiz" | "ask_user_question") {
	const host = document.createElement("div"); document.body.append(host);
	const root = createRoot(host);
	const submitted: { other?: string; thinking?: string; text?: string }[] = [];
	const show = (id: string, expanded = true) => act(async () => root.render(<QuestionDock key={id} toolName={toolName} toolCallId={id} input={input}
		expanded={expanded} onExpand={() => {}} onSubmit={answer => submitted.push(answer as never)} />));
	cleanups.push(async () => { await act(async () => root.unmount()); host.remove(); });
	const field = (name: string) => host.querySelector<HTMLElement>(`[data-testid="${name}"] [data-file-path-input]`)!;
	return { host, show, field, submitted };
}

test("each new question takes the caret, also from an empty composer", async () => {
	const f = await mount(quiz, "quiz");
	dom.document.getElementById("composer")!.focus();
	await f.show("one");
	const first = f.field("thinking-field");
	assert.ok(document.activeElement === first);
	await f.show("two");
	assert.ok(document.activeElement === f.field("thinking-field"));
	assert.ok(document.activeElement !== first);
});

test("a written question focuses the answer box", async () => {
	const f = await mount(written, "ask_user_question");
	await f.show("one");
	assert.ok(document.activeElement === f.field("answer-field"));
});

test("a new question leaves typing, a draft and a live dictation alone", async () => {
	const composer = dom.document.getElementById("composer")!;
	composer.setAttribute("data-empty", "false");
	for (const [index, busy] of [composer, dom.document.getElementById("title")!].entries()) {
		busy.focus();
		const f = await mount(quiz, "quiz");
		await f.show(`busy-${index}`);
		assert.ok(document.activeElement === busy);
	}
	focused = null;
	setDictationActive(true);
	const f = await mount(quiz, "quiz");
	await f.show("dictating");
	assert.ok(document.activeElement === document.body);
});

test("a folded question waits for its first opening and refolding never refocuses", async () => {
	const f = await mount(quiz, "quiz");
	await f.show("one", false);
	assert.ok(document.activeElement === document.body);
	await f.show("one");
	assert.ok(document.activeElement === f.field("thinking-field"));
	focused = null;
	await f.show("one", false);
	await f.show("one");
	assert.ok(document.activeElement === document.body);
});

test("dictation follows the caret between Other and Your thinking, and submits both", async () => {
	const f = await mount(choice, "ask_user_question");
	await f.show("one");
	await act(async () => { appendToPrimaryInput("because"); });
	const other = f.host.querySelector<HTMLElement>('[data-testid="other-option"] [data-file-path-input]')!;
	await act(async () => { other.focus(); });
	await act(async () => { appendToPrimaryInput("something else"); });
	assert.equal(other.textContent, "something else");
	assert.equal(f.field("thinking-field").textContent, "because");
	await act(async () => { f.host.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
	assert.equal(f.submitted.length, 1);
	assert.match(JSON.stringify(f.submitted[0]), /something else/);
	assert.match(JSON.stringify(f.submitted[0]), /because/);
});
