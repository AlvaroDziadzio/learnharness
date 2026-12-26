/**
 * Courses — the server service (docs/course-single-chat-plan.md). A course is
 * one long chat; the record is its state (core/course.ts). The server adds:
 *
 * - ROLE HELPERS: which agent's prompt and which compaction register a
 *   course turn uses, read off the record like the agent choice itself.
 * - THE LESSON START: the learner's click marks the syllabus entry active.
 * - THE RECAP OFFER: opening a course after a long time away appends the
 *   "Quick recap?" card — once per absence, never during a turn, and never
 *   a model call.
 */

import { emit } from "../core/events.ts";
import type { ChatKind } from "../core/contracts/chat.ts";
import { courseRoleOf, newResumeOfferMessage, resumeOfferDue, type LessonStartDetails } from "../core/course.ts";
import { hasProbeDone, type LhMessage } from "../core/native-messages.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { compactionInFlight } from "./compaction.ts";

type RecordLike = { kind?: ChatKind; messages: LhMessage[] };

/** Which agent's prompt a turn composes (also sizes the system prompt). */
export function promptAgentOf(record: RecordLike): "teacher" | "practice" | "course" {
	if (record.kind === "practice") return "practice";
	if (record.kind !== "course") return "teacher";
	const role = courseRoleOf(record.messages);
	return role === "course" ? "course" : role === "practice" ? "practice" : "teacher";
}

/** The compaction summary's register for a turn. */
export function compactionKindOf(record: RecordLike): "practice" | "teach" | "probe" {
	if (record.kind === "practice") return "practice";
	if (record.kind === "course") return courseRoleOf(record.messages) === "practice" ? "practice" : "teach";
	return hasProbeDone(record.messages) ? "teach" : "probe";
}

/** A lesson started: its syllabus entry is now in progress, and the last
 *  lesson's plan tree is cleared (its end_lesson result keeps a copy), so
 *  plan blocks, node checks and end_lesson never read it as this one's. */
export function beginLesson(chatId: string, appends: readonly LhMessage[]): void {
	const start = appends.find((m) => m.role === "custom" && m.customType === "lesson-start");
	const topicId = start?.role === "custom" ? (start.details as LessonStartDetails).topicId : undefined;
	if (!topicId) return;
	stores.chatStore.saveTree(chatId, null);
	stores.chatStore.updateCourse(chatId, (course) => ({
		...course,
		topics: course.topics.map((t) => t.id === topicId && t.status === "todo" ? { ...t, status: "active" } : t),
	}));
	emit("record-changed", { chatId });
}

/** Opening a course: offer a quick recap when the learner has been away
 *  long enough. Returns whether a card was added. */
export function offerResumeIfDue(chatId: string, now = Date.now()): boolean {
	const record = stores.chatStore.getChat(chatId);
	if (record?.kind !== "course" || isTurnRunning(chatId) || compactionInFlight(chatId)) return false;
	const awayMs = resumeOfferDue(record.messages, now);
	if (awayMs === null) return false;
	stores.chatStore.saveMessages(chatId, [...record.messages, newResumeOfferMessage(awayMs)]);
	emit("record-changed", { chatId });
	return true;
}
