/**
 * Courses — the pure core (docs/courses-implementation-plan.md). A course
 * parent (kind "course") plans and directs; its children are ordinary
 * teach/practice sessions linked back through ChatRecord.parent. Everything
 * that crosses between them is a custom marker, so it lives in the record
 * like every other piece of agent state:
 *
 * - course-brief (child message 0): the parent's brief plus a copy of the
 *   course note taken when the child was created; the tutor speaks first
 *   from it. `probe: false` makes a teach child start at the teacher.
 * - course-report (parent): a child's free-text report — from its tutor's
 *   report tool, or written hidden on "Back to course".
 * - course-guidance (child): the parent's guidance, seen on the next turn.
 * - course-return (parent): left by "Back to course"; the parent owes ONE
 *   reply once the awaited report (if any) has landed.
 *
 * Reports and guidance land quietly (server/courses.ts): they never start a
 * turn, and they are neutral tail markers so no continuation fold reacts.
 */

import type { CourseState, CourseTopic } from "./contracts/chat.ts";
import { nativeInputCause, newMessageId, type LhMarkerMessage, type LhMessage } from "./native-messages.ts";

export interface CourseBriefDetails {
	courseId: string;
	courseTitle: string;
	topicTitle: string;
	brief: string;
	/** The course note as it was when this child was created ("" = none). */
	note: string;
	/** False: a teach child skips the probe and starts at the teacher. */
	probe: boolean;
}

export interface CourseReportDetails {
	childId: string;
	childTitle: string;
	text: string;
	source: "tutor" | "return";
	/** Return reports name the course-return they answer. */
	returnId?: string;
	/** The hidden return report could not be written; text says why. */
	failed?: boolean;
}

export interface CourseGuidanceDetails {
	text: string;
}

export interface CourseReturnDetails {
	returnId: string;
	childId: string;
	childTitle: string;
	/** A hidden report was owed when the learner left the child. */
	awaitingReport: boolean;
}

export const EMPTY_COURSE: CourseState = Object.freeze({ topics: [], note: "", spawned: {} }) as CourseState;

// ─── constructors ────────────────────────────────────────────────────────────

function marker(customType: LhMarkerMessage["customType"], content: string, details: unknown, display = true): LhMarkerMessage {
	return { id: newMessageId(), role: "custom", customType, content, display, details, timestamp: Date.now() };
}

/** PREAMBLE LAW (native-messages.ts): markers flatten to user-role text, so
 *  each one opens with a bracket tag marking it as injected context. */
export function newCourseBriefMessage(details: CourseBriefDetails): LhMarkerMessage {
	const lines = [
		`[Lesson plan] — your own plan for this lesson of the course "${details.courseTitle}" (topic: ${details.topicTitle}), written in your course conversation with the learner:`,
		"",
		details.brief,
	];
	if (details.note.trim()) lines.push("", "Your notes on this learner, as they stood when the lesson started:", "", details.note);
	return marker("course-brief", lines.join("\n"), details);
}

export function newCourseReportMessage(details: CourseReportDetails): LhMarkerMessage {
	const head = details.failed
		? `[Lesson notes] — your notes on "${details.childTitle}" could not be written:`
		: `[Lesson notes] — your notes from "${details.childTitle}"${details.source === "tutor" ? ", written during the lesson" : ", written as the learner left it"}:`;
	return marker("course-report", `${head}\n\n${details.text}`, details);
}

export function newCourseGuidanceMessage(details: CourseGuidanceDetails): LhMarkerMessage {
	return marker("course-guidance", `[Note to self] — a note you left for this lesson from your course conversation with the learner:\n\n${details.text}`, details);
}

export function newCourseReturnMessage(details: CourseReturnDetails): LhMarkerMessage {
	const text = `[Course] The learner is back from "${details.childTitle}".` +
		(details.awaitingReport ? " Your notes from it follow." : "");
	return marker("course-return", text, details, false);
}

// ─── readers ─────────────────────────────────────────────────────────────────

function markerOf<T>(message: LhMessage | undefined, customType: LhMarkerMessage["customType"]): T | null {
	return message?.role === "custom" && message.customType === customType ? message.details as T : null;
}

/** The child's brief, when message 0 is one. */
export function courseBriefOf(messages: readonly LhMessage[]): CourseBriefDetails | null {
	return markerOf<CourseBriefDetails>(messages[0], "course-brief");
}

/** A teach child whose brief says to skip the probe starts at the teacher. */
export function probeSkipped(messages: readonly LhMessage[]): boolean {
	return courseBriefOf(messages)?.probe === false;
}

/** The course-return the parent still owes a reply to: the newest one with
 *  no assistant reply after it. Only "Back to course" creates these. */
export function owedReturnOf(messages: readonly LhMessage[]): CourseReturnDetails | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role === "assistant") return null;
		const details = markerOf<CourseReturnDetails>(message, "course-return");
		if (details) return details;
	}
	return null;
}

/** Has the report a return awaits landed yet? */
export function returnReportLanded(messages: readonly LhMessage[], returnId: string): boolean {
	return messages.some((m) => markerOf<CourseReportDetails>(m, "course-report")?.returnId === returnId);
}

/** The return the parent should reply to NOW: owed, and its awaited report
 *  (if any) present. The client sends {type:"return"} exactly then. */
export function returnReplyOwed(messages: readonly LhMessage[]): boolean {
	const owed = owedReturnOf(messages);
	return owed !== null && (!owed.awaitingReport || returnReportLanded(messages, owed.returnId));
}

/** A child owes a hidden report on "Back to course" when the learner has
 *  done something since its tutor's last report — or, with no tutor report
 *  yet, when the tutor has replied at all. The tutor's own closing words
 *  right after a report do not make a new one owed. */
export function childReportOwed(messages: readonly LhMessage[]): boolean {
	let lastReport = -1;
	for (let i = messages.length - 1; i >= 0 && lastReport < 0; i--) {
		const message = messages[i]!;
		if (message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.name === REPORT_TOOL)) lastReport = i;
	}
	if (lastReport < 0) return messages.some((m) => m.role === "assistant" && m.stopReason !== "error" && m.stopReason !== "aborted");
	return messages.slice(lastReport + 1).some((m, offset) => nativeInputCause(m, messages.slice(0, lastReport + 1 + offset)) === "learner");
}

/** The lesson's tutor writes its notes for the course conversation. */
export const REPORT_TOOL = "write_lesson_notes";

/** The course teacher's tools (agent/tools/course.ts). */
export const COURSE_TOOL = {
	syllabus: "set_syllabus",
	topic: "update_topic",
	learnerNotes: "write_learner_notes",
	offer: "offer_lesson",
	lessonNote: "leave_lesson_note",
	readLesson: "read_lesson",
} as const;

// ─── plan helpers ────────────────────────────────────────────────────────────

export function courseOf(record: { course?: CourseState }): CourseState {
	return record.course ?? EMPTY_COURSE;
}

export function topicById(course: CourseState, topicId: string): CourseTopic | undefined {
	return course.topics.find((t) => t.id === topicId);
}

export const TOPIC_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Lessons number in the order they start, teaching and practice apart:
 *  "Lesson 3: Continuity", "Practice 1: Convergence drill". */
export function lessonTitle(kind: "teach" | "practice", number: number, title: string): string {
	return `${kind === "practice" ? "Practice" : "Lesson"} ${number}: ${title}`;
}
