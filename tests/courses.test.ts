/**
 * Courses in a single chat (docs/course-single-chat-plan.md): the record's
 * course state, the lesson segments and roles read off the transcript, the
 * course inputs (start-lesson, course-step, resume, text over a question),
 * per-lesson phases, the model's projection, extraction scope, the course
 * tools and end_lesson, and the recap offer. Runs under an isolated
 * LH_DATA_DIR, set before any config-loading import. No model call.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";

const TMP_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "lh-courses-"));
process.env.LH_DATA_DIR = TMP_DATA;

const { chatStore } = await import("../src/store/chats.ts");
const { PATHS } = await import("../config.ts");
const { inputAppends, parseChatInput, ChatInputError } = await import("../src/core/input-events.ts");
const { hasProbeDone, newUserMessage, nativeInputCause, toLlmMessages, hasUnresolvedQuestion } = await import("../src/core/native-messages.ts");
const { phaseAt3, phaseAt3Lh } = await import("../src/core/phases.ts");
const course = await import("../src/core/course.ts");
const { projectView } = await import("../src/core/view.ts");
const { courseTools, endLessonTool } = await import("../src/agent/tools/course.ts");
const server = await import("../src/server/courses.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const { ensureCompacted, chatContextTokens } = await import("../src/server/compaction.ts");

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

let ids = 0;
const HOUR = 60 * 60 * 1000;
function assistant(content: AssistantMessage["content"], timestamp = 0) {
	return { id: `a${++ids}`, role: "assistant", content, api: "x", provider: "x", model: "x", stopReason: "stop", timestamp,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as never;
}
const toolResult = (toolCallId: string, toolName: string, details: unknown, timestamp = 0) =>
	({ id: `r${++ids}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details, isError: false, timestamp }) as never;
const call = (id: string, name: string, args: unknown = {}) => ({ type: "toolCall" as const, id, name, arguments: args as never });
const text = (t: string) => ({ type: "text" as const, text: t });

const offerDetails = (topicId = "limits", kind: "teach" | "practice" = "teach") =>
	({ ok: true, topicId, chapter: "Foundations", topicTitle: "Limits", title: "What a limit is", kind, plan: "Teach limits from sequences." });

/** A course transcript: the goal, an offer, and (optionally) its start. */
function offered(callId = "offer_1", kind: "teach" | "practice" = "teach") {
	return [
		{ ...newUserMessage("I want to learn calculus"), timestamp: 0 },
		assistant([text("Here is the plan."), call(callId, "offer_lesson", { topicId: "limits" })]),
		toolResult(callId, "offer_lesson", offerDetails("limits", kind)),
	] as never[];
}
const courseRecord = (messages: never[]) => ({ kind: "course", messages });
const start = (messages: never[], callId = "offer_1") => [...messages, ...inputAppends(courseRecord(messages), { type: "start-lesson", callId })] as never[];
const ended = (messages: never[], topicDone = true) => {
	const lessonId = course.currentLesson(messages)!.start.lessonId;
	return [...messages, assistant([text("Good work."), call("end_1", "end_lesson")]), toolResult("end_1", "end_lesson", { ok: true, lessonId, notes: "Solid on limits.", topicDone })] as never[];
};

async function run(tool: { execute: (...args: never[]) => unknown }, input: unknown) {
	const result = await (tool.execute as (id: string, input: unknown) => Promise<{ details: unknown; terminate?: boolean }>)(`call_${++ids}`, input);
	return result;
}

describe("course records", () => {
	it("a course starts with an empty syllabus and no notes; the list drops the course state", () => {
		const chat = chatStore.createChat("Calculus", "course");
		assert.deepEqual(chatStore.getChat(chat.id)?.course, { topics: [], note: "" });
		const listed = chatStore.listChats().find((c) => c.id === chat.id)!;
		assert.equal(listed.kind, "course");
		assert.equal("course" in listed, false);
	});

	it("updateCourse validates, and a damaged course state refuses to read", () => {
		const chat = chatStore.createChat("Broken", "course");
		assert.throws(() => chatStore.updateCourse(chat.id, (c) => ({ ...c, note: 7 as never })));
		assert.equal(chatStore.updateCourse(chatStore.createChat("Plain").id, (c) => c), null);
		const file = path.join(PATHS.chats, `${chat.id}.json`);
		fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), course: { topics: [{ id: "x" }], note: "" } }));
		assert.equal(chatStore.getChat(chat.id), null);
	});
});

describe("lessons and roles", () => {
	it("starting a lesson appends one lesson-start from the offer, numbered, and switches the role", () => {
		const before = offered();
		assert.equal(course.courseRoleOf(before), "course");
		const after = start(before);
		const marker = after.at(-1) as unknown as { customType: string; details: { number: number; chapter: string; offerCallId: string }; content: string };
		assert.equal(marker.customType, "lesson-start");
		assert.equal(marker.details.number, 1);
		assert.equal(marker.details.chapter, "Foundations");
		assert.match(marker.content, /^\[Lesson start\] — Lesson 1: What a limit is[\s\S]*Teach limits from sequences\./);
		assert.equal(nativeInputCause(marker as never, []), "learner");
		assert.equal(course.courseRoleOf(after), "lesson");
		// Lessons skip the probe: the teacher plans from the lesson-start.
		assert.equal(hasProbeDone(after), true);
	});

	it("refuses a second start from one card, a start mid-lesson, a non-offer, and a non-course", () => {
		const after = start(offered());
		assert.throws(() => inputAppends(courseRecord(after), { type: "start-lesson", callId: "offer_1" }), ChatInputError);
		const second = [...after, assistant([call("offer_2", "offer_lesson")]), toolResult("offer_2", "offer_lesson", offerDetails())] as never[];
		assert.throws(() => inputAppends(courseRecord(second), { type: "start-lesson", callId: "offer_2" }), /Finish the current lesson/);
		assert.throws(() => inputAppends(courseRecord(offered()), { type: "start-lesson", callId: "nope" }), /not a lesson offer/);
		assert.throws(() => inputAppends({ messages: offered() }, { type: "start-lesson", callId: "offer_1" }), /Only a course/);
		assert.deepEqual(parseChatInput({ type: "start-lesson", callId: "c" }), { type: "start-lesson", callId: "c" });
		assert.throws(() => parseChatInput({ type: "start-lesson" }), ChatInputError);
	});

	it("end_lesson closes the segment; the course then owes the course teacher's turn", () => {
		const lesson = start(offered());
		assert.equal(course.courseStepOwed(lesson), true, "a start whose turn never ran is owed");
		const withReply = [...lesson, assistant([text("Let's begin.")])] as never[];
		assert.equal(course.courseStepOwed(withReply), false);
		const done = ended(withReply);
		assert.equal(course.courseRoleOf(done), "course");
		assert.equal(course.courseStepOwed(done), true);
		assert.deepEqual(inputAppends(courseRecord(done), { type: "course-step" }), []);
		assert.throws(() => inputAppends(courseRecord(withReply), { type: "course-step" }), ChatInputError);
		const [run1] = course.lessonsOf(done);
		assert.equal(run1!.end?.notes, "Solid on limits.");
		// The next lesson of the same kind is Lesson 2; practice counts apart.
		assert.equal(course.nextLessonNumber(done, "teach"), 2);
		assert.equal(course.nextLessonNumber(done, "practice"), 1);
	});

	it("a practice offer opens the practice role", () => {
		assert.equal(course.courseRoleOf(start(offered("offer_p", "practice"), "offer_p")), "practice");
	});

	it("the syllabus reads off the transcript: syllabus result, then starts and ends", () => {
		const topics = [{ id: "limits", chapter: "Foundations", title: "Limits", summary: "", kind: "teach", status: "todo" }];
		const messages = [assistant([call("s1", "set_syllabus")]), toolResult("s1", "set_syllabus", { ok: true, topics }), ...offered()] as never[];
		assert.equal(course.courseSyllabusOf(start(messages))[0]!.status, "active");
		assert.equal(course.courseSyllabusOf(ended([...start(messages), assistant([text("x")])] as never[]))[0]!.status, "done");
		assert.equal(course.courseSyllabusOf(ended([...start(messages), assistant([text("x")])] as never[], false))[0]!.status, "active");
	});
});

describe("phases per lesson", () => {
	it("each lesson-start opens a fresh planning phase, natively and in the view", () => {
		const quiz = (id: string) => assistant([call(id, "quiz", { nodeId: "n1", question: "q" })]);
		const first = [...start(offered()), quiz("q1"), toolResult("q1", "quiz", { kind: "quiz", answers: [] })] as never[];
		assert.equal(phaseAt3Lh(first), "teach");
		const second = [...ended(first), assistant([call("offer_2", "offer_lesson")]), toolResult("offer_2", "offer_lesson", offerDetails())] as never[];
		const next = start(second, "offer_2");
		assert.equal(phaseAt3Lh(next), "plan");
		assert.equal(phaseAt3(projectView(next)), "plan");
		assert.equal(phaseAt3(projectView(first)), "teach");
	});
});

describe("questions and the always-open text box", () => {
	it("text in a course sets a waiting question aside, adjacent to its call", () => {
		const messages = [...start(offered()), assistant([call("q1", "ask_user_question", { question: "What is a limit?" })])] as never[];
		assert.equal(hasUnresolvedQuestion(messages), true);
		const appends = inputAppends(courseRecord(messages), { type: "text", text: "Wait, why sequences?" });
		assert.equal(appends.length, 2);
		assert.equal((appends[0] as unknown as { details: { dismissed: boolean } }).details.dismissed, true);
		assert.equal((appends[0] as { toolCallId: string }).toolCallId, "q1");
		assert.equal(hasUnresolvedQuestion([...messages, ...appends] as never), false);
		// Outside courses, text adds no dismissal.
		assert.equal(inputAppends({ messages }, { type: "text", text: "x" }).length, 1);
	});
});

describe("the model's view", () => {
	it("a lesson sees the context block and its own segment only", () => {
		const messages = start([...offered(), assistant([text("Earlier chatter.")])] as never[]);
		const projected = course.projectCourseContext(messages as never, "Calculus", { topics: [], note: "Prefers examples." });
		const wire = JSON.stringify(toLlmMessages(projected));
		assert.match(wire, /\[Course context\]/);
		assert.match(wire, /I want to learn calculus/, "the goal rides the context block");
		assert.match(wire, /Prefers examples\./);
		assert.match(wire, /\[Lesson start\]/);
		assert.doesNotMatch(wire, /Earlier chatter\./);
	});

	it("the course role sees course talk with each finished lesson folded to a line", () => {
		const lesson = [...start(offered()), assistant([text("Inside the lesson.")])] as never[];
		const done = [...ended(lesson), assistant([text("Welcome back to the course.")])] as never[];
		const wire = JSON.stringify(toLlmMessages(course.projectCourseContext(done as never, "Calculus", { topics: [], note: "" })));
		assert.doesNotMatch(wire, /Inside the lesson\./);
		assert.match(wire, /\[Lesson finished\] — Lesson 1: What a limit is/);
		assert.match(wire, /Solid on limits\./, "the notes ride the context block");
		assert.match(wire, /Here is the plan\./);
	});

	it("a long gap before the learner's message gets a time note, never between a call and its result", () => {
		const messages = [
			{ ...newUserMessage("goal"), timestamp: 0 },
			assistant([text("hi")], 1000),
			{ ...newUserMessage("back"), timestamp: 10 * HOUR },
		] as never[];
		const wire = JSON.stringify(toLlmMessages(course.projectCourseContext(messages as never, "C", { topics: [], note: "" })));
		assert.match(wire, /\[Time\] — 10 hours passed/);
		const answered = [
			{ ...newUserMessage("goal"), timestamp: 0 },
			assistant([call("q", "ask_user_question", { question: "?" })], 1000),
			toolResult("q", "ask_user_question", { kind: "ask", answers: [] }, 9 * HOUR),
		] as never[];
		const projected = course.projectCourseContext(answered as never, "C", { topics: [], note: "" });
		const roles = projected.map((m) => (m as { role: string; customType?: string }).customType ?? (m as { role: string }).role);
		assert.deepEqual(roles.slice(-3), ["assistant", "toolResult", "course-context"]);
	});
});

describe("extraction scope", () => {
	it("a course extracts its teaching lessons only", () => {
		const lesson = [...start(offered()), assistant([text("Teaching prose.")])] as never[];
		const done = [...ended(lesson), assistant([text("Course talk.")])] as never[];
		const picked = course.extractionMessages({ kind: "course", messages: done });
		const prose = JSON.stringify(picked);
		assert.match(prose, /Teaching prose\./);
		assert.doesNotMatch(prose, /Course talk\./);
		assert.doesNotMatch(prose, /Here is the plan\./);
		const practice = [...start(offered("offer_p", "practice"), "offer_p"), assistant([text("Practice prose.")])] as never[];
		assert.equal(course.extractionMessages({ kind: "course", messages: practice }).length, 0);
		assert.equal(course.extractionMessages({ messages: done }).length, done.length);
	});
});

describe("recap offer", () => {
	it("is due after six hours away, once, and the answer is a resume marker", () => {
		const messages = [{ ...newUserMessage("goal"), timestamp: 0 }, assistant([text("hi")], 1000)] as never[];
		assert.equal(course.resumeOfferDue(messages, 1000 + 5 * HOUR), null);
		assert.equal(course.resumeOfferDue(messages, 1000 + 7 * HOUR), 7 * HOUR);
		const offeredCard = [...messages, course.newResumeOfferMessage(7 * HOUR)] as never[];
		assert.equal(course.resumeOfferDue(offeredCard, 1000 + 9 * HOUR), null, "never twice for one absence");
		assert.equal(JSON.stringify(toLlmMessages(offeredCard)).includes("resume-offer"), false);
		const appends = inputAppends(courseRecord(offeredCard), { type: "resume", recap: true });
		assert.match((appends[0] as { content: string }).content, /^\[Back after 7 hours\] The learner was away for 7 hours and asked for a quick recap/);
		assert.equal(course.courseStepOwed([...offeredCard, ...appends] as never), true);
		const view = projectView([...offeredCard, ...appends] as never);
		const card = view.flatMap((m) => m.parts).find((p) => p.type === "data-resume-offer");
		assert.equal((card?.data as { answer: string }).answer, "recap");
		assert.throws(() => inputAppends(courseRecord(messages), { type: "resume", recap: false }), /no recap offer/);
	});

	it("an open question when the learner left is set aside and asked again", () => {
		const messages = [{ ...newUserMessage("goal"), timestamp: 0 }, assistant([call("q1", "ask_user_question", { question: "Ready?" })], 1000), course.newResumeOfferMessage(8 * HOUR)] as never[];
		const appends = inputAppends(courseRecord(messages), { type: "resume", recap: false });
		assert.equal(appends.length, 2);
		assert.match((appends[1] as { content: string }).content, /continue without a recap[\s\S]*ask it again/);
		// The UI-only card never sits between the call and its result on the wire.
		const wire = toLlmMessages([...messages, ...appends] as never);
		assert.deepEqual(wire.map((m) => m.role), ["user", "assistant", "toolResult", "user"]);
	});

	it("the server appends the card only when due and idle", () => {
		const chat = chatStore.createChat("Away", "course");
		chatStore.saveMessages(chat.id, [{ ...newUserMessage("goal"), timestamp: 0 }, assistant([text("hi")], 1000)] as never);
		assert.equal(beginTurn(chat.id), true);
		assert.equal(server.offerResumeIfDue(chat.id, 1000 + 8 * HOUR), false);
		endTurn(chat.id);
		assert.equal(server.offerResumeIfDue(chat.id, 1000 + 8 * HOUR), true);
		assert.equal(server.offerResumeIfDue(chat.id, 1000 + 9 * HOUR), false);
		assert.equal(server.offerResumeIfDue(chatStore.createChat("Teach").id, 1000 + 8 * HOUR), false);
	});
});

describe("course tools", () => {
	it("set_syllabus groups by chapter, keeps status by id, and refuses to drop a lesson that ran", async () => {
		const chat = chatStore.createChat("Plan", "course");
		const tools = courseTools({ chatId: chat.id, chatStore });
		const lesson = (id: string, chapter = "Foundations") => ({ id, chapter, title: id, summary: "", kind: "teach" });
		assert.equal((await run(tools.set_syllabus!, { topics: [lesson("limits"), lesson("drill", "Practice")] })).details?.["ok" as never], true);
		chatStore.updateCourse(chat.id, (c) => ({ ...c, topics: c.topics.map((t) => t.id === "limits" ? { ...t, status: "active" } : t) }));
		chatStore.saveMessages(chat.id, start(offered()) as never);
		const kept = (await run(tools.set_syllabus!, { topics: [{ ...lesson("limits"), title: "Limits, again" }] })).details as { topics: Array<{ status: string; title: string; chapter: string }> };
		assert.deepEqual(kept.topics.map((t) => [t.chapter, t.title, t.status]), [["Foundations", "Limits, again", "active"]]);
		assert.equal(((await run(tools.set_syllabus!, { topics: [lesson("other")] })).details as { ok: boolean }).ok, false);
	});

	it("offer_lesson carries the chapter and kind; end_lesson files notes, the plan and the topic status, and ends the run", async () => {
		const chat = chatStore.createChat("Run", "course");
		const tools = courseTools({ chatId: chat.id, chatStore });
		await run(tools.set_syllabus!, { topics: [{ id: "limits", chapter: "Foundations", title: "Limits", summary: "", kind: "teach" }] });
		const offer = (await run(tools.offer_lesson!, { topicId: "limits", title: "What a limit is", plan: "p" })).details as { chapter: string; kind: string };
		assert.deepEqual([offer.chapter, offer.kind], ["Foundations", "teach"]);
		const end = endLessonTool({ chatId: chat.id, chatStore });
		const refused = await run(end, { notes: "n", topicDone: true });
		assert.equal((refused.details as { ok: boolean }).ok, false);
		assert.equal(refused.terminate, undefined);
		chatStore.saveMessages(chat.id, start(offered()) as never);
		chatStore.saveTree(chat.id, { nodes: [{ id: "n1", title: "Sequences" }], edges: [] } as never);
		const result = await run(end, { notes: "Solid.", topicDone: true });
		const details = result.details as { ok: boolean; notes: string; tree?: unknown; statuses?: Record<string, string> };
		assert.equal(details.ok, true);
		assert.equal(result.terminate, true);
		assert.deepEqual(details.statuses, { n1: "upcoming" });
		assert.equal(chatStore.getChat(chat.id)?.course?.topics[0]?.status, "done");
	});

	it("a lesson that writes no plan does not file the previous lesson's", async () => {
		const chat = chatStore.createChat("Second", "course");
		const first = ended(start(offered()));
		chatStore.saveMessages(chat.id, first);
		chatStore.saveTree(chat.id, { nodes: [{ id: "n1", title: "Sequences" }], edges: [] } as never);
		const second = start([...first, ...offered("offer_2").slice(1)] as never[], "offer_2");
		chatStore.saveMessages(chat.id, second);
		server.beginLesson(chat.id, second.slice(-1));
		assert.equal(chatStore.getChat(chat.id)?.tree, undefined);
		const result = await run(endLessonTool({ chatId: chat.id, chatStore }), { notes: "Talked only.", topicDone: false });
		const details = result.details as { ok: boolean; tree?: unknown; statuses?: unknown };
		assert.deepEqual([details.ok, details.tree, details.statuses], [true, undefined, undefined]);
	});

	it("starting a lesson marks its syllabus entry active", () => {
		const chat = chatStore.createChat("Active", "course");
		chatStore.updateCourse(chat.id, (c) => ({ ...c, topics: [{ id: "limits", chapter: "F", title: "L", summary: "", kind: "teach", status: "todo" }] }));
		server.beginLesson(chat.id, start(offered()).slice(-1) as never);
		assert.equal(chatStore.getChat(chat.id)?.course?.topics[0]?.status, "active");
	});

	it("role helpers pick the prompt and compaction register", () => {
		assert.equal(server.promptAgentOf({ kind: "course", messages: offered() }), "course");
		assert.equal(server.promptAgentOf({ kind: "course", messages: start(offered()) }), "teacher");
		assert.equal(server.compactionKindOf({ kind: "course", messages: start(offered("offer_p", "practice"), "offer_p") }), "practice");
	});
});

describe("compaction in a long course", () => {
	const THRESHOLD = 60_000;
	const SYSTEM_TOKENS = 100;
	const usage = (total: number) => ({ input: total, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
	const words = (word: string, tokens: number) => `${word} `.repeat(Math.ceil((tokens * 4) / (word.length + 1)));
	/** A tutor and learner exchange of about `tokens` tokens; `context` is the usage the provider reported. */
	const exchange = (word: string, tokens: number, context = 0) =>
		[{ ...(assistant([text(words(word, tokens))]) as object), usage: usage(context) }, { ...newUserMessage(`ok ${word}`), timestamp: 0 }] as never[];
	const exchanges = (word: string, count: number, context = 0) => Array.from({ length: count }, () => exchange(word, 10_000, context)).flat() as never[];
	const offer = (id: string, topicId: string) =>
		[assistant([call(id, "offer_lesson")]), toolResult(id, "offer_lesson", { ...offerDetails(topicId), plan: `Plan for ${topicId}.` })] as never[];
	const lesson = (messages: never[], id: string) => start([...messages, ...offer(id, id)] as never[], id);
	const goal = [{ ...newUserMessage("I want to learn calculus"), timestamp: 0 }] as never[];

	function saved(messages: never[]) {
		const chat = chatStore.createChat("Calculus", "course");
		chatStore.saveMessages(chat.id, messages);
		return chat.id;
	}
	async function compact(chatId: string): Promise<string[]> {
		const prompts: string[] = [];
		await ensureCompacted({
			chatStore, engine: { model: { provider: "x", id: "x" } } as never, modelId: "x:x", kind: "teach", thresholdTokens: THRESHOLD, systemPromptTokens: SYSTEM_TOKENS,
			summarize: async (prompt) => { prompts.push(prompt); return { summary: "THE SUMMARY", usage: usage(0) }; },
		}, chatId);
		return prompts;
	}
	const wireOf = (chatId: string) => {
		const record = chatStore.getChat(chatId)!;
		return JSON.stringify(course.courseLlmMessages(record.messages as never, record.title, course.courseOf(record)));
	};

	it("summarizes the current lesson only, and keeps the course context and the lesson's plan", async () => {
		let messages = lesson([...goal, ...exchanges("coursetalk", 1)] as never[], "limits");
		messages = ended([...messages, ...exchanges("oldlesson", 8)] as never[]);
		messages = lesson(messages, "series");
		const chatId = saved([...messages, ...exchanges("newlesson", 8, THRESHOLD + 1)] as never[]);
		const [prompt, ...more] = await compact(chatId);
		assert.equal(more.length, 0);
		assert.match(prompt!, /newlesson/);
		assert.doesNotMatch(prompt!, /oldlesson|coursetalk/);
		const wire = wireOf(chatId);
		assert.match(wire, /THE SUMMARY/);
		assert.match(wire, /\[Course context\]/);
		assert.match(wire, /Plan for series\./);
		assert.ok(wire.indexOf("Plan for series.") < wire.indexOf("THE SUMMARY"), "the plan stays ahead of the summary");
		assert.ok(wire.length / 4 < THRESHOLD);
		assert.deepEqual(await compact(chatId), [], "one summary brings the lesson under the threshold");
	});

	it("a second summary in one lesson builds on the first; a new lesson starts without either", async () => {
		const chatId = saved([...lesson(goal, "limits"), ...exchanges("early", 8, THRESHOLD + 1)] as never[]);
		assert.equal((await compact(chatId)).length, 1);
		chatStore.saveMessages(chatId, [...chatStore.getChat(chatId)!.messages, ...exchanges("later", 8, THRESHOLD + 1)] as never[]);
		const [second] = await compact(chatId);
		assert.match(second!, /THE SUMMARY/);
		const next = lesson(ended(chatStore.getChat(chatId)!.messages as never[]), "series");
		chatStore.saveMessages(chatId, [...next, ...exchanges("fresh", 1)] as never[]);
		assert.doesNotMatch(wireOf(chatId), /THE SUMMARY|early|later/);
	});

	it("a finished lesson's size does not trigger a summary of the course talk", async () => {
		const messages = [...lesson(goal, "limits"), ...exchanges("oldlesson", 8, THRESHOLD * 2)] as never[];
		const chatId = saved(ended(messages));
		assert.deepEqual(await compact(chatId), []);
		const record = chatStore.getChat(chatId)!;
		assert.ok(chatContextTokens(record, record.messages, SYSTEM_TOKENS) < 2_000);
	});

	it("long course talk is summarized around the finished lessons", async () => {
		const done = ended([...lesson([...goal, ...exchanges("firsttalk", 4)] as never[], "limits"), ...exchanges("oldlesson", 8)] as never[]);
		const chatId = saved([...done, ...exchanges("latertalk", 5, THRESHOLD + 1)] as never[]);
		const [prompt] = await compact(chatId);
		assert.match(prompt!, /firsttalk/);
		assert.doesNotMatch(prompt!, /oldlesson/);
		const wire = wireOf(chatId);
		assert.match(wire, /THE SUMMARY/);
		assert.match(wire, /Solid on limits\./, "the lesson's notes stay in the context block");
		assert.doesNotMatch(wire, /firsttalk|oldlesson/);
	});

	it("an earlier lesson's plan map stays out of a lesson that has none yet", async () => {
		const tree = { nodes: [{ id: "epsilon", title: "Epsilon bands", summary: "" }], edges: [] };
		const planned = [...lesson(goal, "limits"), assistant([call("plan_1", "plan_init")]), toolResult("plan_1", "plan_init", { ok: true, tree })] as never[];
		const first = saved([...planned, ...exchanges("limitswork", 8, THRESHOLD + 1)] as never[]);
		chatStore.saveTree(first, tree as never);
		assert.match((await compact(first))[0]!, /Epsilon bands/);
		const second = saved([...lesson(ended(planned), "series"), ...exchanges("serieswork", 8, THRESHOLD + 1)] as never[]);
		chatStore.saveTree(second, tree as never);
		assert.doesNotMatch((await compact(second))[0]!, /Epsilon bands/);
	});
});
