/**
 * Courses (docs/courses-implementation-plan.md): the course parent's record
 * state, the cross-session markers and their folds, the open/return inputs,
 * the course tools, quiet delivery, spawning, the return report, cascading
 * delete and the sidebar nesting. Runs under an isolated LH_DATA_DIR, set
 * before any config-loading import. No model is configured, so the hidden
 * return report takes its failure path — never a provider call.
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
const { hasProbeDone, newUserMessage, nativeInputCause, openingOwed, toLlmMessages, endsInDismissal } = await import("../src/core/native-messages.ts");
const { phaseAt3, phaseAt3Lh, phaseTimeline } = await import("../src/core/phases.ts");
const course = await import("../src/core/course.ts");
const { projectView } = await import("../src/core/view.ts");
const { buildSessionTree, flattenSessionTree } = await import("../src/core/session-folders.ts");
const { courseTools, courseChildTools } = await import("../src/agent/tools/course.ts");
const { beginTurn, endTurn } = await import("../src/server/turn-liveness.ts");
const server = await import("../src/server/courses.ts");
const { deleteChatSession } = await import("../src/server/chats.ts");

after(() => fs.rmSync(TMP_DATA, { recursive: true, force: true }));

let ids = 0;
function assistant(content: AssistantMessage["content"], id = `a${++ids}`) {
	return { id, role: "assistant", content, api: "x", provider: "x", model: "x", stopReason: "stop", timestamp: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } as never;
}
const toolResult = (toolCallId: string, toolName: string, details: unknown) =>
	({ id: `r${++ids}`, role: "toolResult", toolCallId, toolName, content: [{ type: "text", text: "ok" }], details, isError: false, timestamp: 0 }) as never;

const brief = (probe = true) => course.newCourseBriefMessage({ courseId: "c", courseTitle: "Calculus", topicTitle: "Limits", brief: "Teach limits.", note: "Likes examples.", probe });

async function run(tool: { execute: (...args: never[]) => unknown }, input: unknown) {
	const result = await (tool.execute as (id: string, input: unknown) => Promise<{ details: unknown }>)(`call_${++ids}`, input);
	return result.details as Record<string, unknown>;
}

describe("course records", () => {
	it("a course starts with an empty plan; children carry their parent; the list keeps parent and drops course state", () => {
		const parent = chatStore.createChat("Calculus", "course");
		assert.deepEqual(chatStore.getChat(parent.id)?.course, { topics: [], note: "", spawned: {} });
		const child = chatStore.createChat("Limits", undefined, { courseId: parent.id, topicId: "limits" });
		const listed = chatStore.listChats();
		assert.deepEqual(listed.find((c) => c.id === child.id)?.parent, { courseId: parent.id, topicId: "limits" });
		assert.equal(listed.find((c) => c.id === parent.id)?.kind, "course");
		assert.equal("course" in listed.find((c) => c.id === parent.id)!, false);
	});

	it("updateCourse validates, and a damaged course state refuses to read", () => {
		const parent = chatStore.createChat("Broken", "course");
		assert.throws(() => chatStore.updateCourse(parent.id, (c) => ({ ...c, note: 7 as never })));
		assert.equal(chatStore.updateCourse(chatStore.createChat("Plain").id, (c) => c), null);
		const file = path.join(PATHS.chats, `${parent.id}.json`);
		fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), course: { topics: "x" } }));
		assert.equal(chatStore.getChat(parent.id), null);
	});
});

describe("course markers", () => {
	it("the brief is neutral bracketed context carrying the note copy; a return is the learner's", () => {
		const b = brief();
		assert.equal(nativeInputCause(b as never, []), "neutral");
		assert.match(JSON.stringify(toLlmMessages([b])), /\[Lesson plan\] — your own plan for this lesson of the course \\"Calculus\\"[\s\S]*Teach limits\.[\s\S]*Likes examples\./);
		const back = course.newCourseReturnMessage({ returnId: "r", childId: "k", childTitle: "Limits", awaitingReport: false });
		assert.equal(nativeInputCause(back as never, []), "learner");
	});

	it("reports and guidance are neutral tail markers: no fold reacts to them", () => {
		const dismissed = toolResult("q1", "quiz", { dismissed: true });
		const report = course.newCourseReportMessage({ childId: "k", childTitle: "Limits", text: "Fine.", source: "tutor" });
		assert.equal(endsInDismissal([dismissed, report] as never), true);
	});

	it("a brief with probe: false skips the probe and opens in planning", () => {
		assert.equal(hasProbeDone([brief(false)] as never), true);
		assert.equal(hasProbeDone([brief(true)] as never), false);
		assert.equal(phaseAt3Lh([brief(false)] as never), "plan");
		assert.equal(phaseAt3Lh([brief(true)] as never), "probe");
		// The client's view-side folds agree.
		assert.deepEqual(phaseTimeline(projectView([brief(false)] as never)), ["plan"]);
		assert.equal(phaseAt3(projectView([brief(false)] as never)), "plan");
		assert.deepEqual(phaseTimeline(projectView([brief(true)] as never)), ["probe"]);
	});

	it("the view projects course cards, the return card knowing whether its report landed", () => {
		const back = course.newCourseReturnMessage({ returnId: "r1", childId: "k", childTitle: "Limits", awaitingReport: true });
		const waiting = projectView([back] as never);
		assert.equal((waiting[0]?.parts[0] as { data: { reportLanded: boolean } }).data.reportLanded, false);
		const report = course.newCourseReportMessage({ childId: "k", childTitle: "Limits", text: "Done.", source: "return", returnId: "r1" });
		const landed = projectView([back, report] as never);
		assert.equal((landed[0]?.parts[0] as { data: { reportLanded: boolean } }).data.reportLanded, true);
		assert.equal(landed[1]?.parts[0]?.type, "data-course-report");
	});
});

describe("open and return inputs", () => {
	it("open runs once, only on a fresh course child", () => {
		assert.deepEqual(parseChatInput({ type: "open" }), { type: "open" });
		assert.equal(openingOwed([brief()] as never), true);
		assert.deepEqual(inputAppends({ messages: [brief()] as never }, { type: "open" }), []);
		assert.throws(() => inputAppends({ messages: [brief(), newUserMessage("hi")] as never }, { type: "open" }), ChatInputError);
		assert.throws(() => inputAppends({ messages: [] }, { type: "open" }), ChatInputError);
	});

	it("return is owed after Back to course until the parent replies, and waits for an awaited report", () => {
		const back = course.newCourseReturnMessage({ returnId: "r2", childId: "k", childTitle: "Limits", awaitingReport: true });
		const report = course.newCourseReportMessage({ childId: "k", childTitle: "Limits", text: "Done.", source: "return", returnId: "r2" });
		assert.ok(course.owedReturnOf([back] as never));
		assert.equal(course.returnReplyOwed([back] as never), false);
		assert.equal(course.returnReplyOwed([back, report] as never), true);
		assert.throws(() => inputAppends({ messages: [back] as never, kind: "course" }, { type: "return" }), ChatInputError);
		assert.deepEqual(inputAppends({ messages: [back, report] as never, kind: "course" }, { type: "return" }), []);
		assert.throws(() => inputAppends({ messages: [back, report] as never }, { type: "return" }), ChatInputError);
		assert.equal(course.owedReturnOf([back, report, assistant([{ type: "text", text: "Welcome back." }])] as never), null);
	});

	it("a hidden report is owed after unreported activity, not after the tutor's own closing words", () => {
		assert.equal(course.childReportOwed([brief()] as never), false);
		const reply = assistant([{ type: "text", text: "Let's start." }]);
		assert.equal(course.childReportOwed([brief(), reply] as never), true);
		const reported = assistant([{ type: "toolCall", id: "t1", name: course.REPORT_TOOL, arguments: { text: "x" } }]);
		const closing = assistant([{ type: "text", text: "Well done." }]);
		const after = [brief(), reply, reported, toolResult("t1", course.REPORT_TOOL, { ok: true }), closing];
		assert.equal(course.childReportOwed(after as never), false);
		assert.equal(course.childReportOwed([...after, newUserMessage("One more question")] as never), true);
	});
});

describe("course tools", () => {
	const graphNodes = () => [{ id: "n_1", name: "Limit", statement: "A limit is the value a function approaches." }];
	const delivered: Array<{ chatId: string; type: string }> = [];
	const deliver = (chatId: string, marker: { customType: string }) => { delivered.push({ chatId, type: marker.customType }); };

	it("set_syllabus keeps progress by id and refuses to drop a topic that has sessions", async () => {
		const parent = chatStore.createChat("Plan", "course");
		const tools = courseTools({ chatId: parent.id, chatStore, graphNodes, deliver: deliver as never });
		const first = await run(tools.set_syllabus!, { topics: [{ id: "limits", title: "Limits", summary: "", kind: "teach" }, { id: "drill", title: "Drill", summary: "", kind: "practice" }] });
		assert.equal(first.ok, true);
		chatStore.updateCourse(parent.id, (c) => ({ ...c, topics: c.topics.map((t) => t.id === "limits" ? { ...t, status: "active", sessionIds: ["s1"] } : t) }));
		const kept = await run(tools.set_syllabus!, { topics: [{ id: "limits", title: "Limits, again", summary: "", kind: "teach" }] }) as { topics: Array<{ status: string; title: string }> };
		assert.deepEqual(kept.topics.map((t) => [t.title, t.status]), [["Limits, again", "active"]]);
		const refused = await run(tools.set_syllabus!, { topics: [{ id: "other", title: "Other", summary: "", kind: "teach" }] });
		assert.equal(refused.ok, false);
		assert.equal((await run(tools.set_syllabus!, { topics: [{ id: "Bad Id", title: "x", summary: "", kind: "teach" }] })).ok, false);
	});

	it("write_learner_notes, update_topic and offer_lesson validate against the course and the map", async () => {
		const parent = chatStore.createChat("Tools", "course");
		const tools = courseTools({ chatId: parent.id, chatStore, graphNodes, deliver: deliver as never });
		await run(tools.set_syllabus!, { topics: [{ id: "limits", title: "Limits", summary: "", kind: "teach" }] });
		assert.equal((await run(tools.write_learner_notes!, { text: "Prefers visuals." })).note, "Prefers visuals.");
		assert.equal(chatStore.getChat(parent.id)?.course?.note, "Prefers visuals.");
		assert.equal((await run(tools.update_topic!, { topicId: "nope", status: "done" })).ok, false);
		assert.equal((await run(tools.update_topic!, { topicId: "limits", status: "done" })).ok, true);
		assert.equal((await run(tools.offer_lesson!, { topicId: "limits", title: "L", plan: "b", propositionIds: ["n_missing"] })).ok, false);
		const proposal = await run(tools.offer_lesson!, { topicId: "limits", title: "L", plan: "b", probe: false, propositionIds: ["n_1"] });
		assert.equal(proposal.ok, true);
		assert.equal(proposal.probe, false);
		// A teacher who knows the learner skips the probe unless it asks for one.
		assert.equal((await run(tools.offer_lesson!, { topicId: "limits", title: "L", plan: "b" })).probe, false);
		assert.equal((await run(tools.offer_lesson!, { topicId: "limits", title: "L", plan: "b", probe: true })).probe, true);
		assert.deepEqual(proposal.propositions, graphNodes());
	});

	it("guidance reaches only this course's sessions; reports reach the parent", async () => {
		const parent = chatStore.createChat("Guide", "course");
		const child = chatStore.createChat("Child", undefined, { courseId: parent.id, topicId: "t" });
		const stranger = chatStore.createChat("Stranger");
		const tools = courseTools({ chatId: parent.id, chatStore, graphNodes, deliver: deliver as never });
		assert.equal((await run(tools.leave_lesson_note!, { lessonId: stranger.id, text: "x" })).ok, false);
		assert.equal((await run(tools.leave_lesson_note!, { lessonId: child.id, text: "Focus on proofs." })).ok, true);
		const report = courseChildTools({ chatId: child.id, chatStore, deliver: deliver as never })[course.REPORT_TOOL]!;
		assert.equal((await run(report, { text: "Covered epsilon-delta." })).ok, true);
		assert.deepEqual(delivered.slice(-2), [{ chatId: child.id, type: "course-guidance" }, { chatId: parent.id, type: "course-report" }]);
	});
});

describe("quiet delivery", () => {
	it("appends at once to an idle session, and after the running turn settles otherwise", () => {
		const chat = chatStore.createChat("Quiet");
		const marker = () => course.newCourseGuidanceMessage({ text: "g" });
		server.deliverQuietly(chat.id, marker());
		assert.equal(chatStore.getChat(chat.id)?.messages.length, 1);
		assert.equal(beginTurn(chat.id), true);
		server.deliverQuietly(chat.id, marker());
		// The turn's own persist rewrites the message list; the parked marker must survive it.
		chatStore.saveMessages(chat.id, [...chatStore.getChat(chat.id)!.messages, newUserMessage("turn")]);
		assert.equal(chatStore.getChat(chat.id)?.messages.length, 2);
		endTurn(chat.id);
		const messages = chatStore.getChat(chat.id)!.messages;
		assert.equal(messages.length, 3);
		assert.equal(messages[2]?.role === "custom" && messages[2].customType, "course-guidance");
	});
});

/** A course record with a syllabus and one offer_lesson call + result. */
function courseWithProposal(probe = false) {
	const parent = chatStore.createChat("Spawn", "course");
	chatStore.updateCourse(parent.id, (c) => ({ ...c, note: "Note v1", topics: [{ id: "limits", title: "Limits", summary: "", kind: "teach", status: "todo", sessionIds: [] }] }));
	const details = { ok: true, topicId: "limits", topicTitle: "Limits", title: "Limits 1", kind: "teach", brief: "Start with intuition.", probe, propositions: [] };
	chatStore.saveMessages(parent.id, [
		assistant([{ type: "toolCall", id: "p1", name: "offer_lesson", arguments: {} }]),
		toolResult("p1", "offer_lesson", details),
	]);
	return parent;
}

describe("spawn", () => {
	it("creates the child once per card, with the brief and the note as it stood", () => {
		const parent = courseWithProposal();
		const first = server.spawnCourseChild(parent.id, "p1");
		assert.equal(first.ok, true);
		const childId = (first as { id: string }).id;
		assert.deepEqual(server.spawnCourseChild(parent.id, "p1"), first);
		const child = chatStore.getChat(childId)!;
		assert.deepEqual(child.parent, { courseId: parent.id, topicId: "limits" });
		assert.equal(child.title, "Lesson 1: Limits 1");
		assert.deepEqual(course.courseBriefOf(child.messages), { courseId: parent.id, courseTitle: "Spawn", topicTitle: "Limits", brief: "Start with intuition.", note: "Note v1", probe: false });
		assert.equal(openingOwed(child.messages), true);
		const state = chatStore.getChat(parent.id)!.course!;
		assert.deepEqual(state.topics[0], { id: "limits", title: "Limits", summary: "", kind: "teach", status: "active", sessionIds: [childId] });
		assert.equal(state.spawned.p1, childId);
		assert.equal(server.spawnCourseChild(parent.id, "unknown").ok, false);
		// Lessons and practice number apart, in the order they start.
		chatStore.updateCourse(parent.id, (c) => ({ ...c, topics: [...c.topics, { id: "drill", title: "Drill", summary: "", kind: "practice", status: "todo", sessionIds: [] }] }));
		const offer = (id: string, topicId: string, kind: string) => [
			assistant([{ type: "toolCall", id, name: "offer_lesson", arguments: {} }]),
			toolResult(id, "offer_lesson", { ok: true, topicId, topicTitle: topicId, title: id, kind, brief: "b", probe: false, propositions: [] }),
		];
		chatStore.saveMessages(parent.id, [...chatStore.getChat(parent.id)!.messages, ...offer("p2", "drill", "practice"), ...offer("p3", "limits", "teach")]);
		const titleOf = (callId: string) => chatStore.getChat((server.spawnCourseChild(parent.id, callId) as { id: string }).id)!.title;
		assert.equal(titleOf("p2"), "Practice 1: p2");
		assert.equal(titleOf("p3"), "Lesson 2: p3");
	});
});

describe("return", () => {
	it("leaves the return marker, and a failed hidden report still lands so the parent never waits forever", async () => {
		const parent = courseWithProposal();
		const childId = (server.spawnCourseChild(parent.id, "p1") as { id: string }).id;
		chatStore.saveMessages(childId, [...chatStore.getChat(childId)!.messages, assistant([{ type: "text", text: "Hello." }])]);
		assert.deepEqual(server.returnToCourse(childId), { ok: true, id: parent.id });
		const owed = course.owedReturnOf(chatStore.getChat(parent.id)!.messages);
		assert.equal(owed?.awaitingReport, true);
		await server.ensureReturnReport(parent.id);
		const messages = chatStore.getChat(parent.id)!.messages;
		const report = messages.at(-1);
		assert.equal(report?.role === "custom" && report.customType, "course-report");
		assert.equal((report as { details: { failed?: boolean; returnId?: string } }).details.failed, true);
		assert.equal(course.returnReplyOwed(messages), true);
	});

	it("without unreported activity, the return awaits no report", () => {
		const parent = courseWithProposal();
		const childId = (server.spawnCourseChild(parent.id, "p1") as { id: string }).id;
		server.returnToCourse(childId);
		assert.equal(course.returnReplyOwed(chatStore.getChat(parent.id)!.messages), true);
		assert.equal(server.returnToCourse(chatStore.createChat("Orphan").id).ok, false);
	});
});

describe("cascading delete", () => {
	it("deleting a course deletes its children; deleting a child keeps the course", async () => {
		const parent = courseWithProposal();
		const childId = (server.spawnCourseChild(parent.id, "p1") as { id: string }).id;
		const lone = chatStore.createChat("Lone", undefined, { courseId: parent.id, topicId: "limits" });
		assert.equal((await deleteChatSession(lone.id, "preserve-graph")).ok, true);
		assert.ok(chatStore.getChat(parent.id));
		assert.equal((await deleteChatSession(parent.id, "preserve-graph")).ok, true);
		assert.equal(chatStore.getChat(parent.id), null);
		assert.equal(chatStore.getChat(childId), null);
	});
});

describe("sidebar nesting", () => {
	const s = (id: string, title: string, updatedAt: string, parent?: string) => ({ id, title, updatedAt, kind: "teach", ...(parent ? { parent } : {}) });
	const sessions = [s("c", "Calculus course", "2026-01-01"), s("k1", "Limits", "2026-01-03", "c"), s("k2", "Derivatives", "2026-01-02", "c"), s("x", "Unrelated", "2026-01-04")];
	const parentOf = (x: { parent?: string }) => x.parent;

	it("children nest under their course, which sorts by its newest session", () => {
		const rows = flattenSessionTree(buildSessionTree(sessions, undefined, { query: "", parentOf }), () => true);
		assert.deepEqual(rows.map((r) => r.type === "session" ? [r.session.id, r.depth] : null), [["x", 0], ["c", 0], ["k1", 1], ["k2", 1]]);
		const closed = flattenSessionTree(buildSessionTree(sessions, undefined, { query: "", parentOf }), () => true, 0, [], () => false);
		assert.deepEqual(closed.map((r) => r.type === "session" && r.session.id), ["x", "c"]);
	});

	it("a search match on a child shows it under its course", () => {
		const rows = flattenSessionTree(buildSessionTree(sessions, undefined, { query: "deriv", parentOf }), () => true);
		assert.deepEqual(rows.map((r) => r.type === "session" && r.session.id), ["c", "k2"]);
	});
});
