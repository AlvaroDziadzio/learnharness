import React, { act } from "react";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Chat } from "../components/chat.tsx";
import type { LhMessage } from "../src/core/index.ts";
import { mountPluginChrome } from "./helpers/plugin-chrome.tsx";

// A course renders its questions inline and keeps the text box, so typing
// over an open question must send. The server dismisses the question.
const messages: LhMessage[] = [{
	id: "question", role: "assistant", api: "openai-completions", provider: "fixture", model: "model", timestamp: Date.now(),
	stopReason: "toolUse", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	content: [{ type: "text", text: "First a check." }, { type: "toolCall", id: "pending", name: "recall", arguments: { question: "What is a limit?", correctAnswer: "Fixture" } }],
}];

test("typing while a course question is open sends the message", async () => {
	const sent: unknown[] = [];
	const values = new Map<string, string>();
	const model = { provider: "fixture", id: "model", name: "Fixture", input: ["text"], reasoning: false, supportedLevels: ["off"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024 };
	const overrides = { React, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } };
	const saved = Object.keys(overrides).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
	for (const [key, value] of Object.entries(overrides)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	let fixture: Awaited<ReturnType<typeof mountPluginChrome>> | undefined;
	try {
		fixture = await mountPluginChrome({ activate() {} }, <Chat chatId="one" title="Course" kind="course" initialConfigured initialMessages={messages} />, {
			pathname: "/chat/one",
			prepareDom(dom) {
				Object.defineProperty(dom.window, "location", { configurable: true, value: new URL("http://fixture/chat/one") });
				Object.defineProperty(dom.window, "localStorage", { configurable: true, value: {
					getItem: (key: string) => values.get(key) ?? null,
					setItem: (key: string, value: string) => values.set(key, value),
					removeItem: (key: string) => values.delete(key),
				} });
				Object.defineProperty(dom.window.HTMLElement.prototype, "getAnimations", { configurable: true, value: () => [] });
				Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", { configurable: true, get() { return this.clientWidth; } });
			},
			fetch: async (input, init) => {
				const url = String(input);
				if (url === "/api/chat" && init?.method === "POST") { sent.push(JSON.parse(String(init.body))); return Response.json({ ok: true }); }
				if (url === "/api/models") return Response.json({ providers: [{ id: "fixture", keyPresent: true }], models: [model], slots: Object.fromEntries(["strong", "cheap", "vision"].map(slot => [slot, { model: { provider: model.provider, id: model.id } }])) });
				if (url === "/api/chats/one") return Response.json({ id: "one", kind: "course", messages, turnInFlight: false });
				if (url === "/api/chats/one/side-chats") return Response.json({ threads: [] });
				if (url === "/api/jobs?chatId=one") return Response.json({ jobs: [], turnInFlight: false });
				if (url === "/api/settings") return Response.json({});
				return new Response(null, { status: 404 });
			},
		});
		assert.ok(fixture.document.querySelector('[data-testid="course-question-card"]'), "the question is open");
		const field = fixture.document.querySelector<HTMLElement>('[data-testid="composer"] [data-file-path-input]')!;
		await act(async () => { field.textContent = "Wait, what is a sequence?"; field.dispatchEvent(new window.Event("input", { bubbles: true })); });
		await act(async () => { field.closest("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); });
		assert.deepEqual(sent, [{ chatId: "one", input: { type: "text", text: "Wait, what is a sequence?" } }]);
	} finally {
		await fixture?.close();
		for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
	}
});
