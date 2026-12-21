/**
 * Courses — the server service (docs/courses-implementation-plan.md):
 *
 * - QUIET DELIVERY: reports and guidance append to another session without
 *   starting a turn there. An idle session gets the marker at once; a busy
 *   one gets it right after its turn settles (the turn's persist writes the
 *   agent's whole message list, so appending mid-turn would be lost).
 * - SPAWN: a next-lesson card click creates the child from the
 *   offer_lesson call it names, once per call, numbered in start order.
 * - RETURN: "Back to course" leaves a course-return marker in the parent
 *   and, when the child has unreported activity, writes a hidden report on
 *   the cheap slot. The parent's {type:"return"} turn waits for it.
 *
 * Registries live on globalThis (the turn-liveness discipline): every Next
 * module instance must see the same parked deliveries and running reports.
 */

import { randomUUID } from "node:crypto";
import type { Usage } from "@earendil-works/pi-ai";
import type { ChatParent } from "../core/contracts.ts";
import { emit, subscribe } from "../core/events.ts";
import {
	childReportOwed, COURSE_TOOL, lessonTitle, newCourseBriefMessage, newCourseReportMessage, newCourseReturnMessage,
	owedReturnOf, REPORT_TOOL, returnReportLanded,
} from "../core/course.ts";
import type { LhMarkerMessage, LhMessage } from "../core/native-messages.ts";
import { sessionMarkdown } from "../core/session-markdown.ts";
import { resolveSlot } from "../core/settings-resolution.ts";
import type { CourseProposalDetails } from "../agent/tools/course.ts";
import { piEngineForSpec } from "../agent/models.ts";
import { runSubagent } from "../agent/subagents/pi-run.ts";
import { readSettings } from "../store/settings.ts";
import { createNativeSession } from "./chats.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";

interface CourseGlobal {
	__lhCourseParked?: Map<string, LhMarkerMessage[]>;
	__lhCourseReports?: Map<string, Promise<void>>;
	__lhCourseFlushInstalled?: boolean;
}
const g = globalThis as typeof globalThis & CourseGlobal;
const parked = () => (g.__lhCourseParked ??= new Map());
const reports = () => (g.__lhCourseReports ??= new Map());

// ─── quiet delivery ──────────────────────────────────────────────────────────

function append(chatId: string, markers: readonly LhMarkerMessage[]): void {
	const record = stores.chatStore.getChat(chatId);
	if (!record) return; // deleted meanwhile: nothing to deliver to
	stores.chatStore.saveMessages(chatId, [...record.messages, ...markers]);
	emit("record-changed", { chatId });
}

/** Append a marker to a session without starting a turn there. */
export function deliverQuietly(chatId: string, marker: LhMarkerMessage): void {
	installFlush();
	if (!isTurnRunning(chatId)) return append(chatId, [marker]);
	parked().set(chatId, [...(parked().get(chatId) ?? []), marker]);
}

/** "turn-settled" fires after the registry entry is gone and the turn's
 *  record is durable, so the parked markers append onto the final record. */
function installFlush(): void {
	if (g.__lhCourseFlushInstalled) return;
	g.__lhCourseFlushInstalled = true;
	subscribe((event) => {
		if (event.type !== "turn-settled") return;
		const markers = parked().get(event.chatId);
		if (!markers) return;
		parked().delete(event.chatId);
		try { append(event.chatId, markers); }
		catch (err) { console.error(`[course] quiet delivery to ${event.chatId} failed:`, err); }
	});
}

// ─── spawn ───────────────────────────────────────────────────────────────────

export type CourseActionResult = { ok: true; id: string } | { ok: false; status: 400 | 404 | 409; error: string };

/** The offer_lesson call (and its clean result) the card names. */
function proposalOf(messages: readonly LhMessage[], callId: string): CourseProposalDetails | null {
	const called = messages.some((m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.id === callId && b.name === COURSE_TOOL.offer));
	if (!called) return null;
	const result = messages.find((m) => m.role === "toolResult" && m.toolCallId === callId && !m.isError);
	const details = result?.role === "toolResult" ? result.details as CourseProposalDetails | null : null;
	return details?.ok === true ? details : null;
}

/** Create (once) the child a next-lesson card proposes. */
export function spawnCourseChild(courseId: string, callId: string): CourseActionResult {
	const course = stores.chatStore.getChat(courseId);
	if (!course?.course) return { ok: false, status: 404, error: "Course not found" };
	const existing = course.course.spawned[callId];
	if (existing && stores.chatStore.getChat(existing)) return { ok: true, id: existing };
	const proposal = proposalOf(course.messages, callId);
	if (!proposal) return { ok: false, status: 400, error: "That card is not a session proposal of this course" };
	const topic = course.course.topics.find((t) => t.id === proposal.topicId);
	if (!topic) return { ok: false, status: 409, error: "That topic is no longer in the course plan" };
	const parent: ChatParent = { courseId, topicId: topic.id };
	const brief = newCourseBriefMessage({
		courseId, courseTitle: course.title, topicTitle: topic.title, brief: proposal.brief,
		note: course.course.note, probe: proposal.kind === "teach" ? proposal.probe : false,
	});
	// "Lesson 3: …" / "Practice 1: …", counted over the lessons this course started.
	const started = Object.values(course.course.spawned).map((id) => stores.chatStore.getChat(id)).filter((c) => c !== null);
	const number = 1 + started.filter((c) => (c.kind === "practice" ? "practice" : "teach") === proposal.kind).length;
	const child = createNativeSession({
		title: lessonTitle(proposal.kind, number, proposal.title),
		kind: proposal.kind === "practice" ? "practice" : undefined,
		picks: proposal.propositions,
		parent,
		brief,
	});
	stores.chatStore.updateCourse(courseId, (state) => ({
		...state,
		spawned: { ...state.spawned, [callId]: child.id },
		topics: state.topics.map((t) => t.id !== topic.id ? t : {
			...t, status: t.status === "todo" ? "active" : t.status, sessionIds: [...t.sessionIds, child.id],
		}),
	}));
	// The card flips to "Opened" and the sidebar nests the child.
	emit("record-changed", { chatId: courseId });
	emit("chats-changed", {});
	return { ok: true, id: child.id };
}

// ─── return ──────────────────────────────────────────────────────────────────

/** "Back to course": leave the return marker, start the hidden report if
 *  one is owed, and answer with the parent's id at once (the parent waits). */
export function returnToCourse(childId: string): CourseActionResult {
	const child = stores.chatStore.getChat(childId);
	if (!child) return { ok: false, status: 404, error: "Session not found" };
	const courseId = child.parent?.courseId;
	if (!courseId || !stores.chatStore.getChat(courseId)?.course) return { ok: false, status: 404, error: "This session's course no longer exists" };
	const returnId = randomUUID();
	const awaitingReport = childReportOwed(child.messages);
	deliverQuietly(courseId, newCourseReturnMessage({ returnId, childId, childTitle: child.title, awaitingReport }));
	if (awaitingReport) startReturnReport(courseId, childId, returnId);
	return { ok: true, id: courseId };
}

/** Before the parent's return turn: make sure the awaited report has landed.
 *  A report lost to a restart is written again here. */
export async function ensureReturnReport(courseId: string): Promise<void> {
	const record = stores.chatStore.getChat(courseId);
	const owed = record ? owedReturnOf(record.messages) : null;
	if (!record || !owed?.awaitingReport || returnReportLanded(record.messages, owed.returnId)) return;
	await (reports().get(owed.returnId) ?? startReturnReport(courseId, owed.childId, owed.returnId));
}

function startReturnReport(courseId: string, childId: string, returnId: string): Promise<void> {
	const running = reports().get(returnId);
	if (running) return running;
	const job = writeReturnReport(courseId, childId, returnId).finally(() => reports().delete(returnId));
	reports().set(returnId, job);
	return job;
}

const REPORT_SYSTEM_PROMPT = [
	"You are a teacher writing your own private notes right after a lesson, from its transcript.",
	"In first person and a few short paragraphs: what you covered, how the learner did (strengths, gaps and misconceptions,",
	"with concrete moments from the lesson), where you stopped, and what you plan next. If you already wrote notes during",
	`the lesson (${REPORT_TOOL} calls in the transcript), cover only what happened after the latest ones.`,
	"Write for yourself, not the learner. Output only the notes.",
].join(" ");

/** The hidden report on the cheap slot. Any failure still lands, as a failed
 *  report, so the parent's return turn never waits forever. */
async function writeReturnReport(courseId: string, childId: string, returnId: string): Promise<void> {
	const child = stores.chatStore.getChat(childId);
	const childTitle = child?.title ?? "a deleted session";
	let text: string;
	let failed = false;
	try {
		if (!child) throw new Error("The session was deleted.");
		const cheap = resolveSlot(readSettings()?.models?.cheap);
		if (!cheap) throw new Error("No cheap model is configured.");
		const engine = piEngineForSpec({ provider: cheap.provider, id: cheap.id, thinkingLevel: cheap.thinkingLevel }, true);
		let usage: Usage | undefined;
		const transcript = sessionMarkdown(child.messages, { title: child.title, anchors: false, learnerRecord: true });
		const run = await runSubagent([], {
			engine,
			systemPrompt: REPORT_SYSTEM_PROMPT,
			prompt: transcript,
			bypassWorkerRequestAdmission: true,
			onUsage: (u) => { usage = u; },
		});
		if (usage) recordReportUsage(childId, `${cheap.provider}:${cheap.id}`, usage);
		text = run.text.trim();
		if (!text) throw new Error("The model returned an empty report.");
	} catch (err) {
		failed = true;
		text = err instanceof Error ? err.message : String(err);
	}
	deliverQuietly(courseId, newCourseReportMessage({ childId, childTitle, text, source: "return", returnId, ...(failed ? { failed } : {}) }));
}

/** The money channel: the report is a real model call made for the child,
 *  so its usage keys to the child's latest message (compaction's idiom). */
function recordReportUsage(childId: string, model: string, usage: Usage): void {
	const child = stores.chatStore.getChat(childId);
	const last = child?.messages.at(-1);
	if (!child || !last) return;
	stores.chatStore.appendTurnUsage(childId, {
		id: randomUUID(),
		messageId: last.id,
		at: new Date().toISOString(),
		model,
		steps: [{
			inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead,
			cacheWriteTokens: usage.cacheWrite, cacheWrite1hTokens: usage.cacheWrite1h ?? 0, reasoningTokens: usage.reasoning ?? 0,
		}],
	});
}

// ─── deletion ────────────────────────────────────────────────────────────────

/** A course's children, for the cascading delete. */
export function courseChildIds(courseId: string): string[] {
	return stores.chatStore.listChats().filter((c) => c.parent?.courseId === courseId).map((c) => c.id);
}
