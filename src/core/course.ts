/**
 * Courses — the pure core (docs/course-single-chat-plan.md). A course is ONE
 * long chat that moves between three roles: the course teacher (talks with
 * the learner, keeps the syllabus and notes), a lesson (the regular teacher,
 * with its own plan) and practice (the regular practitioner). The record is
 * the state: everything below derives from the transcript.
 *
 * - lesson-start marker: the learner clicked an offer_lesson card. It opens a
 *   lesson segment and carries the teacher's plan for it.
 * - end_lesson tool result: closes the open segment; its details carry the
 *   teacher's notes and the lesson's plan tree with its statuses.
 * - resume-offer marker (UI only): the "Quick recap?" card, appended when the
 *   learner opens the course after a long time away.
 * - resume marker: the learner's answer to it; the teacher recaps or resumes.
 *
 * The model sees a PROJECTION (projectCourseContext): a course context block
 * plus the current segment only (lessons) or the course talk with each
 * finished lesson folded to its notes (course role). The learner always sees
 * the whole chat.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { CourseState, CourseTopic } from "./contracts/chat.ts";
import type { PlanNodeStatus, PlanTree } from "./contracts/plan.ts";
import { isNeutralTailMarker, newMessageId, toLlmMessages, type LhMarkerMessage, type LhMessage } from "./native-messages.ts";

/** The course teacher's tools (agent/tools/course.ts). */
export const COURSE_TOOL = {
	syllabus: "set_syllabus",
	topic: "update_topic",
	learnerNotes: "write_learner_notes",
	offer: "offer_lesson",
	readLesson: "read_lesson",
} as const;

/** A lesson's (or practice block's) way back to the course role. */
export const END_LESSON_TOOL = "end_lesson";

/** How long away before opening the course offers a quick recap. */
export const RESUME_GAP_MS = 6 * 60 * 60 * 1000;

export const EMPTY_COURSE: CourseState = Object.freeze({ topics: [], note: "" }) as CourseState;

export const TOPIC_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// ─── details ─────────────────────────────────────────────────────────────────

/** What offer_lesson's result details carry: the start card's data. */
export interface CourseOfferDetails {
	ok: true;
	topicId: string;
	chapter: string;
	topicTitle: string;
	title: string;
	kind: "teach" | "practice";
	plan: string;
}

export interface LessonStartDetails {
	lessonId: string;
	/** The offer_lesson call the learner clicked (one lesson per offer). */
	offerCallId: string;
	topicId: string;
	chapter: string;
	topicTitle: string;
	title: string;
	kind: "teach" | "practice";
	/** "Lesson 3" / "Practice 1": counted in start order, kinds apart. */
	number: number;
	plan: string;
}

export interface EndLessonDetails {
	ok: true;
	lessonId: string;
	notes: string;
	topicDone: boolean;
	/** The lesson's plan as it ended, with its derived node statuses. */
	tree?: PlanTree;
	statuses?: Record<string, PlanNodeStatus>;
}

export interface ResumeOfferDetails {
	awayMs: number;
}

export interface ResumeDetails {
	recap: boolean;
	awayMs: number;
	/** A question was open when the learner left; it was dismissed. */
	reask: boolean;
}

// ─── constructors ────────────────────────────────────────────────────────────

function marker(id: string, customType: LhMarkerMessage["customType"], content: string, details: unknown, display = true): LhMarkerMessage {
	return { id, role: "custom", customType, content, display, details, timestamp: Date.now() };
}

/** "Lesson 3: Continuity", "Practice 1: Convergence drill". */
export function lessonTitle(kind: "teach" | "practice", number: number, title: string): string {
	return `${kind === "practice" ? "Practice" : "Lesson"} ${number}: ${title}`;
}

/** PREAMBLE LAW (native-messages.ts): markers flatten to user-role text, so
 *  each opens with a bracket tag marking it as injected context. The id is
 *  per offer, so a lesson can start only once from one card. */
export function newLessonStartMessage(details: LessonStartDetails): LhMarkerMessage {
	const head = details.kind === "practice"
		? `[Practice start] — ${lessonTitle("practice", details.number, details.title)} (chapter "${details.chapter}"). The learner started this practice block. You are now their practice partner on it. Your plan for it:`
		: `[Lesson start] — ${lessonTitle("teach", details.number, details.title)} (chapter "${details.chapter}"). The learner started this lesson. You are now teaching it. Your plan for it:`;
	return marker(`lesson_${details.offerCallId}`, "lesson-start", `${head}\n\n${details.plan}`, details);
}

/** The "Quick recap?" card: UI only (toLlmMessages skips it). */
export function newResumeOfferMessage(awayMs: number): LhMarkerMessage {
	return marker(newMessageId(), "resume-offer", "", { awayMs } satisfies ResumeOfferDetails);
}

export function newResumeMessage(details: ResumeDetails): LhMarkerMessage {
	const away = formatDuration(details.awayMs);
	const ask = details.reask ? " The question you had open was set aside when they left: ask it again as a fresh question." : "";
	const text = details.recap
		? `[Back after ${away}] The learner was away for ${away} and asked for a quick recap. Recap briefly where you were (what you covered, where you stopped), then continue.${ask}`
		: `[Back after ${away}] The learner was away for ${away} and wants to continue without a recap. Pick up exactly where you stopped.${ask}`;
	return marker(newMessageId(), "resume", text, details);
}

/** "45 minutes", "7 hours", "3 days". */
export function formatDuration(ms: number): string {
	const minutes = Math.max(1, Math.round(ms / 60_000));
	if (minutes < 90) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
	const hours = Math.round(minutes / 60);
	if (hours < 36) return `${hours} hours`;
	const days = Math.round(hours / 24);
	return `${days} days`;
}

// ─── readers ─────────────────────────────────────────────────────────────────

function markerDetails<T>(message: LhMessage | undefined, customType: LhMarkerMessage["customType"]): T | null {
	return message?.role === "custom" && message.customType === customType ? message.details as T : null;
}

function endLessonDetails(message: LhMessage | undefined): EndLessonDetails | null {
	if (message?.role !== "toolResult" || message.toolName !== END_LESSON_TOOL || message.isError) return null;
	const details = message.details as EndLessonDetails | null;
	return details?.ok === true ? details : null;
}

/** One lesson (or practice block) that started in the course chat. */
export interface LessonRun {
	start: LessonStartDetails;
	startIndex: number;
	startMessageId: string;
	end?: EndLessonDetails;
	endIndex?: number;
}

/** Every lesson that started, in order, with its end once it ended. */
export function lessonsOf(messages: readonly LhMessage[]): LessonRun[] {
	const runs: LessonRun[] = [];
	messages.forEach((message, index) => {
		const start = markerDetails<LessonStartDetails>(message, "lesson-start");
		if (start) { runs.push({ start, startIndex: index, startMessageId: message.id }); return; }
		const end = endLessonDetails(message);
		const open = runs.at(-1);
		if (end && open && !open.end && open.start.lessonId === end.lessonId) { open.end = end; open.endIndex = index; }
	});
	return runs;
}

/** The lesson still going, if any. */
export function currentLesson(messages: readonly LhMessage[]): LessonRun | null {
	const last = lessonsOf(messages).at(-1);
	return last && !last.end ? last : null;
}

export type CourseRole = "course" | "lesson" | "practice";

export function courseRoleOf(messages: readonly LhMessage[]): CourseRole {
	const open = currentLesson(messages);
	return !open ? "course" : open.start.kind === "practice" ? "practice" : "lesson";
}

/** The offer_lesson call (with its clean result) a start card names. */
export function offerOf(messages: readonly LhMessage[], callId: string): CourseOfferDetails | null {
	const called = messages.some((m) => m.role === "assistant" && m.content.some((b) => b.type === "toolCall" && b.id === callId && b.name === COURSE_TOOL.offer));
	if (!called) return null;
	const result = messages.find((m) => m.role === "toolResult" && m.toolCallId === callId && !m.isError);
	const details = result?.role === "toolResult" ? result.details as CourseOfferDetails | null : null;
	return details?.ok === true ? details : null;
}

/** The lesson-start an offer card already opened, if any. */
export function startedFromOffer(messages: readonly LhMessage[], callId: string): LessonStartDetails | null {
	for (const message of messages) {
		const start = markerDetails<LessonStartDetails>(message, "lesson-start");
		if (start?.offerCallId === callId) return start;
	}
	return null;
}

/** The next lesson's number of a kind ("Lesson 3", "Practice 1"). */
export function nextLessonNumber(messages: readonly LhMessage[], kind: "teach" | "practice"): number {
	return 1 + lessonsOf(messages).filter((run) => run.start.kind === kind).length;
}

/** The newest message that counts, skipping neutral markers — except the
 *  recap card, which is neutral to every other fold but is a tail here. */
function tailOf(messages: readonly LhMessage[]): LhMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (isNeutralTailMarker(message) && !(message.role === "custom" && message.customType === "resume-offer")) continue;
		return message;
	}
	return undefined;
}

/** Does the course owe a turn nobody typed? After end_lesson the course
 *  teacher takes over; a lesson-start or resume that never got its turn (a
 *  restart, a failed send) still owes it. The client sends {type:"course-step"}. */
export function courseStepOwed(messages: readonly LhMessage[]): boolean {
	const tail = tailOf(messages);
	if (!tail) return false;
	if (tail.role === "custom") return tail.customType === "lesson-start" || tail.customType === "resume";
	return endLessonDetails(tail) !== null;
}

/** The recap card still waiting for an answer: the newest message (ignoring
 *  neutral markers) is the offer itself. Anything after it closes it. */
export function openResumeOffer(messages: readonly LhMessage[]): { id: string; details: ResumeOfferDetails } | null {
	const tail = tailOf(messages);
	const details = markerDetails<ResumeOfferDetails>(tail, "resume-offer");
	return details && tail ? { id: tail.id, details } : null;
}

/** The recap card's face: open, answered (recap or not) or set aside by
 *  whatever the learner did instead. */
export function resumeOfferState(messages: readonly LhMessage[], offerIndex: number): ResumeOfferDetails & { answer: "open" | "recap" | "continue" | "dismissed" } {
	const details = markerDetails<ResumeOfferDetails>(messages[offerIndex], "resume-offer") ?? { awayMs: 0 };
	for (let i = offerIndex + 1; i < messages.length; i++) {
		const message = messages[i]!;
		const resume = markerDetails<ResumeDetails>(message, "resume");
		if (resume) return { ...details, answer: resume.recap ? "recap" : "continue" };
		if (isNeutralTailMarker(message)) continue;
		// The dismissals a resume or text input appends come first; they
		// belong to that answer.
		if (message.role === "toolResult" && (message.details as { dismissed?: unknown } | null | undefined)?.dismissed === true) continue;
		return { ...details, answer: "dismissed" };
	}
	return { ...details, answer: "open" };
}

/** When the learner or teacher last did anything in the chat. */
export function lastActivityAt(messages: readonly LhMessage[]): number | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role === "custom" && (isNeutralTailMarker(message) || message.customType === "resume-offer")) continue;
		if (message.role === "assistant" || message.role === "user" || message.role === "toolResult" || message.role === "custom") return message.timestamp;
	}
	return null;
}

/** Opening the course now should offer a recap: the teacher has spoken, the
 *  learner has been away long enough, and no offer is already waiting. */
export function resumeOfferDue(messages: readonly LhMessage[], now: number): number | null {
	if (!messages.some((m) => m.role === "assistant")) return null;
	if (openResumeOffer(messages) || courseStepOwed(messages)) return null;
	const last = lastActivityAt(messages);
	if (last === null || now - last < RESUME_GAP_MS) return null;
	return now - last;
}

/** The syllabus as the transcript tells it: the latest set_syllabus or
 *  update_topic result, then every lesson start (todo → active) and
 *  end_lesson (done, or back to active) after it — the same writes the
 *  server makes to the record's course state, so the client's index needs
 *  no extra channel. */
export function courseSyllabusOf(messages: readonly LhMessage[]): CourseTopic[] {
	let topics: CourseTopic[] = [];
	const open = new Map<string, string>(); // lessonId → topicId
	for (const message of messages) {
		if (message.role === "toolResult" && !message.isError && (message.toolName === COURSE_TOOL.syllabus || message.toolName === COURSE_TOOL.topic)) {
			const details = message.details as { ok?: unknown; topics?: unknown } | null | undefined;
			if (details?.ok === true && Array.isArray(details.topics)) topics = details.topics as CourseTopic[];
			continue;
		}
		const start = markerDetails<LessonStartDetails>(message, "lesson-start");
		if (start) {
			open.set(start.lessonId, start.topicId);
			topics = topics.map((t) => t.id === start.topicId && t.status === "todo" ? { ...t, status: "active" } : t);
			continue;
		}
		const end = endLessonDetails(message);
		const topicId = end ? open.get(end.lessonId) : undefined;
		if (end && topicId) topics = topics.map((t) => t.id === topicId ? { ...t, status: end.topicDone ? "done" : "active" } : t);
	}
	return topics;
}

// ─── compaction ──────────────────────────────────────────────────────────────

/** The part of the chat the model is working in, and all that compaction may
 *  measure, cut or summarize: the current lesson after its start marker, or
 *  (between lessons) the course talk without the finished lessons. A finished
 *  lesson's messages, compaction markers included, never reach another part. */
export function courseWindow(messages: readonly LhMessage[]): LhMessage[] {
	const runs = lessonsOf(messages);
	const last = runs.at(-1);
	if (last && !last.end) return messages.slice(last.startIndex + 1);
	const out: LhMessage[] = [];
	let index = 0;
	for (const run of runs) {
		out.push(...messages.slice(index, run.startIndex));
		index = (run.endIndex ?? run.startIndex) + 1;
	}
	out.push(...messages.slice(index));
	return out;
}

/** Did this part of the chat write a plan map? The record keeps the last
 *  lesson's tree until the next one writes its own. */
export function wrotePlan(messages: readonly LhMessage[]): boolean {
	return messages.some((m) => m.role === "toolResult" && m.toolName === "plan_init" && !m.isError && (m.details as { ok?: unknown } | null | undefined)?.ok === true);
}

// ─── extraction ──────────────────────────────────────────────────────────────

/** The messages extraction reads. A course feeds the knowledge map from its
 *  teaching lessons only: course talk and practice stay out, as they do in
 *  their own session kinds. */
export function extractionMessages(record: { kind?: string; messages: LhMessage[] }): LhMessage[] {
	if (record.kind !== "course") return record.messages;
	const out: LhMessage[] = [];
	for (const run of lessonsOf(record.messages)) {
		if (run.start.kind !== "teach") continue;
		out.push(...record.messages.slice(run.startIndex, run.endIndex === undefined ? undefined : run.endIndex + 1));
	}
	return out;
}

// ─── the model's view ────────────────────────────────────────────────────────

function syllabusLines(topics: readonly CourseTopic[]): string[] {
	const lines: string[] = [];
	let chapter: string | null = null;
	for (const t of topics) {
		if (t.chapter !== chapter) { chapter = t.chapter; lines.push(`- ${chapter}`); }
		lines.push(`  - [${t.id}] ${t.title} (${t.kind === "practice" ? "practice" : "lesson"}, ${t.status})`);
	}
	return lines;
}

/** The text of the first thing the learner wrote: the course's goal. */
function goalOf(messages: readonly LhMessage[]): string {
	const first = messages.find((m) => m.role === "user");
	if (!first || first.role !== "user") return "";
	return typeof first.content === "string" ? first.content
		: first.content.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n");
}

/** The course context block: what the teacher always knows, whatever part
 *  of the long chat it is looking at. */
export function courseContextText(title: string, course: CourseState, messages: readonly LhMessage[], role: CourseRole): string {
	const runs = lessonsOf(messages);
	const lines = [`[Course context] — the course "${title}" you teach this learner. You see only part of the conversation; this is what you know about the rest.`];
	const goal = goalOf(messages).trim();
	if (goal) lines.push("", "What the learner asked for when the course began:", goal);
	lines.push("", "Syllabus:", ...(course.topics.length ? syllabusLines(course.topics) : ["(not written yet)"]));
	lines.push("", "Your notes on the learner:", course.note.trim() || "(none yet)");
	const finished = runs.filter((run) => run.end);
	if (finished.length) {
		lines.push("", "Your notes from earlier lessons:");
		for (const run of finished) lines.push(`- ${lessonTitle(run.start.kind, run.start.number, run.start.title)} (topic ${run.start.topicId}${run.end!.topicDone ? ", topic done" : ""}): ${run.end!.notes}`);
	}
	if (role !== "course") lines.push("", "The conversation below starts where the current lesson began. Earlier lessons and your talks with the learner between lessons are not shown; reread a lesson with read_lesson only if you are in the course conversation.");
	else lines.push("", "Each finished lesson appears below folded to its notes. Reread one in full with read_lesson when the notes are not enough.");
	return lines.join("\n");
}

function contextMarker(id: string, text: string, timestamp: number): LhMarkerMessage {
	return { id, role: "custom", customType: "course-context", content: text, display: false, details: null, timestamp };
}

/** A time note before what the learner did after a long gap. */
function gapNote(id: string, gapMs: number, timestamp: number): LhMarkerMessage {
	return contextMarker(id, `[Time] — ${formatDuration(gapMs)} passed since the previous message.`, timestamp);
}

/** Insert time notes where the learner came back after a long gap. Never
 *  between a tool call and its result: the note goes after the result. */
function withGapNotes(messages: readonly AgentMessage[]): AgentMessage[] {
	const out: AgentMessage[] = [];
	let previous: number | null = null;
	let owed: number | null = null;
	for (const message of messages) {
		const m = message as LhMessage;
		const timestamp = (m as { timestamp?: number }).timestamp;
		const role = (m as { role?: string }).role;
		const gap = previous !== null && typeof timestamp === "number" && timestamp - previous >= RESUME_GAP_MS ? timestamp - previous : null;
		if (gap !== null && role !== "assistant" && role !== "system") {
			if (role === "toolResult") owed = gap;
			else out.push(gapNote(`gap_${m.id}`, gap, timestamp!));
		}
		out.push(message);
		if (owed !== null && role === "toolResult") { out.push(gapNote(`gap_${m.id}`, owed, timestamp!)); owed = null; }
		if (typeof timestamp === "number" && role !== "system" && !(role === "custom" && isNeutralTailMarker(m))) previous = timestamp;
	}
	return out;
}

/**
 * What the model sees of a course chat, by role:
 *
 * - lesson / practice: the context block, then the current segment from its
 *   lesson-start on. Nothing earlier.
 * - course: the context block, then the course talk; each finished lesson is
 *   replaced by one line naming it (its notes are in the context block).
 *
 * The leading system message (request chrome) always stays first. Time
 * notes mark long gaps. courseLlmMessages then applies compaction.
 */
export function projectCourseContext(messages: readonly AgentMessage[], title: string, course: CourseState): AgentMessage[] {
	const leading = (messages[0] as { role?: string } | undefined)?.role === "system" ? [messages[0]!] : [];
	const body = messages.slice(leading.length) as readonly LhMessage[];
	const role = courseRoleOf(body);
	const runs = lessonsOf(body);
	const timestamp = body[0]?.timestamp ?? Date.now();
	const context = contextMarker("course_context", courseContextText(title, course, body, role), timestamp);
	if (role !== "course") {
		const open = runs.at(-1)!;
		return [...leading, context, ...withGapNotes(body.slice(open.startIndex) as AgentMessage[])];
	}
	const kept: AgentMessage[] = [];
	let index = 0;
	for (const run of runs) {
		kept.push(...(body.slice(index, run.startIndex) as AgentMessage[]));
		const name = lessonTitle(run.start.kind, run.start.number, run.start.title);
		kept.push(contextMarker(`folded_${run.startMessageId}`, `[Lesson finished] — ${name} took place here. Your notes from it are in the course context.`, body[run.startIndex]!.timestamp));
		index = (run.endIndex ?? run.startIndex) + 1;
	}
	kept.push(...(body.slice(index) as AgentMessage[]));
	return [...leading, context, ...withGapNotes(kept)];
}

/** The course projection on the wire. Compaction cuts only the current part
 *  of the chat: the context block and the lesson's start marker (the
 *  teacher's plan for it) always stay ahead of the summary. */
export function courseLlmMessages(messages: readonly AgentMessage[], title: string, course: CourseState): Message[] {
	const projected = projectCourseContext(messages, title, course);
	const leading = (messages[0] as { role?: string } | undefined)?.role === "system" ? 1 : 0;
	const inLesson = courseRoleOf(messages.slice(leading) as readonly LhMessage[]) !== "course";
	const pinned = leading + 1 + (inLesson ? 1 : 0);
	return [...toLlmMessages(projected.slice(0, pinned)), ...toLlmMessages(projected.slice(pinned))];
}

export function courseOf(record: { course?: CourseState }): CourseState {
	return record.course ?? EMPTY_COURSE;
}
