/**
 * THE COURSE TOOLS (docs/courses-implementation-plan.md): the course chat is
 * the learner's teacher; its sub-chats are lessons that same teacher gives.
 * The teacher keeps a syllabus and notes on the learner, offers the next
 * lesson, leaves itself notes for a lesson in progress and can reread any
 * lesson. The lesson's tutor writes lesson notes back. Mechanics-only
 * descriptions — the method lives in the prompts (prompts/course/,
 * shared/45-course-child.md). Every write goes through
 * ChatStore.updateCourse (one synchronous read-modify-write) or the injected
 * quiet delivery (server/courses.ts), which never starts a turn.
 *
 * offer_lesson creates nothing: its result renders the next-lesson card,
 * and the lesson exists only once the learner clicks it (the spawn route
 * reads this call back from the record by its id).
 */

import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { ChatStore } from "../../core/ports.ts";
import type { CourseTopic } from "../../core/contracts/chat.ts";
import type { GraphNode } from "../../core/contracts/graph.ts";
import type { LhMarkerMessage } from "../../core/native-messages.ts";
import { COURSE_TOOL, newCourseGuidanceMessage, newCourseReportMessage, REPORT_TOOL, TOPIC_ID_PATTERN } from "../../core/course.ts";
import { sessionMarkdown } from "../../core/session-markdown.ts";
import { healToolRecord } from "./heal.ts";

/** Append a marker to another session without starting a turn there. */
export type QuietDelivery = (chatId: string, marker: LhMarkerMessage) => void;

export interface CourseToolContext {
	chatId: string;
	chatStore: ChatStore;
	/** The whole graph, read fresh per offer (propositionIds validate here). */
	graphNodes: () => ReadonlyArray<Pick<GraphNode, "id" | "name" | "statement">>;
	deliver: QuietDelivery;
}

export interface CourseChildToolContext {
	chatId: string;
	chatStore: ChatStore;
	deliver: QuietDelivery;
}

/** What offer_lesson's result details carry — the next-lesson card's data. */
export interface CourseProposalDetails {
	ok: true;
	topicId: string;
	topicTitle: string;
	title: string;
	kind: "teach" | "practice";
	brief: string;
	probe: boolean;
	propositions: { id: string; name: string; statement: string }[];
}

/** A lesson transcript is reread from its end: the latest work matters most. */
const READ_LESSON_CHARS = 40_000;

const topicInput = Type.Object({
	id: Type.String({ description: "A permanent lowercase slug (a-z, 0-9, hyphens/underscores). Keep an existing topic's id to keep its progress." }),
	title: Type.String({ minLength: 1, maxLength: 200 }),
	summary: Type.String({ description: "One sentence the learner reads: what this topic is about." }),
	kind: Type.Union([Type.Literal("teach"), Type.Literal("practice")], { description: "teach: a lesson; practice: a practice session on what was taught" }),
});

const syllabusInput = Type.Object({
	topics: Type.Array(topicInput, { minItems: 1, maxItems: 40, description: "The whole ordered topic list; it replaces the current one." }),
});

const updateTopicInput = Type.Object({
	topicId: Type.String(),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	summary: Type.Optional(Type.String()),
	kind: Type.Optional(Type.Union([Type.Literal("teach"), Type.Literal("practice")])),
	status: Type.Optional(Type.Union([Type.Literal("todo"), Type.Literal("active"), Type.Literal("done")])),
});

const learnerNotesInput = Type.Object({
	text: Type.String({ maxLength: 16000, description: "All your notes on this learner; they replace the current ones." }),
});

const offerInput = Type.Object({
	topicId: Type.String({ description: "The syllabus topic this lesson covers." }),
	title: Type.String({ minLength: 1, maxLength: 120, description: "A short lesson title (numbering is added for you)." }),
	plan: Type.String({ minLength: 1, maxLength: 16000, description: "Your plan for the lesson, for yourself: goal, scope, what to build on, what to watch for. Markdown." }),
	probe: Type.Optional(Type.Boolean({ description: "Teach lessons only: true to open by finding out what the learner already knows, when you genuinely don't. Default false." })),
	propositionIds: Type.Optional(Type.Array(Type.String(), { maxItems: 64, description: "Knowledge-map proposition ids (from list_propositions) the lesson builds on." })),
});

const lessonNoteInput = Type.Object({
	lessonId: Type.String({ description: "A lesson of this course (its id appears in the syllabus and in your lesson notes)." }),
	text: Type.String({ minLength: 1, maxLength: 8000 }),
});

const readLessonInput = Type.Object({
	lessonId: Type.String({ description: "A lesson of this course." }),
});

const reportInput = Type.Object({
	text: Type.String({ minLength: 1, maxLength: 8000, description: "Your notes, for yourself: what you covered, how the learner did, what to do next." }),
});

function syllabusText(topics: readonly CourseTopic[]): string {
	return topics.map((t, i) => `${i + 1}. [${t.id}] ${t.title} (${t.kind}, ${t.status}${t.sessionIds.length ? `, lessons: ${t.sessionIds.join(", ")}` : ""})`).join("\n");
}

export function courseTools(ctx: CourseToolContext): Record<string, AgentTool<any>> {
	const { chatId, chatStore } = ctx;
	const lessonOf = (lessonId: string) => {
		const lesson = chatStore.getChat(lessonId);
		return lesson?.parent?.courseId === chatId ? lesson : null;
	};
	return healToolRecord({
		[COURSE_TOOL.syllabus]: {
			name: COURSE_TOOL.syllabus,
			label: COURSE_TOOL.syllabus,
			description: "Write or rewrite the syllabus: the whole ordered topic list. The learner sees it as a card. " +
				"Topics keep their status and lessons by id; a topic that already has lessons cannot be dropped (mark it done instead).",
			parameters: syllabusInput,
			execute: serverExecute(COURSE_TOOL.syllabus, syllabusInput, async ({ topics }) => {
				const ids = topics.map((t) => t.id);
				const bad = ids.filter((id) => !TOPIC_ID_PATTERN.test(id));
				if (bad.length) return { ok: false, error: `Invalid topic ids (lowercase slugs only): ${bad.join(", ")}` };
				if (new Set(ids).size !== ids.length) return { ok: false, error: "Topic ids must be unique" };
				let refusal: string | null = null;
				const next = chatStore.updateCourse(chatId, (course) => {
					const kept = course.topics.filter((t) => t.sessionIds.length > 0 && !ids.includes(t.id));
					if (kept.length) {
						refusal = `These topics have lessons and must stay in the syllabus: ${kept.map((t) => t.id).join(", ")}`;
						return course;
					}
					const old = new Map(course.topics.map((t) => [t.id, t]));
					return {
						...course,
						topics: topics.map((t) => ({
							id: t.id, title: t.title, summary: t.summary, kind: t.kind,
							status: old.get(t.id)?.status ?? "todo", sessionIds: old.get(t.id)?.sessionIds ?? [],
						})),
					};
				});
				if (!next) return { ok: false, error: "This chat is not a course" };
				if (refusal) return { ok: false, error: refusal };
				return { text: `Syllabus saved:\n${syllabusText(next.topics)}`, details: { ok: true, topics: next.topics } };
			}),
		},
		[COURSE_TOOL.topic]: {
			name: COURSE_TOOL.topic,
			label: COURSE_TOOL.topic,
			description: "Change one syllabus topic: its title, summary, kind or status (todo, active, done). Quiet: the learner sees no card.",
			parameters: updateTopicInput,
			execute: serverExecute(COURSE_TOOL.topic, updateTopicInput, async ({ topicId, ...changes }) => {
				let found = false;
				const next = chatStore.updateCourse(chatId, (course) => ({
					...course,
					topics: course.topics.map((t) => {
						if (t.id !== topicId) return t;
						found = true;
						return { ...t, ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)) };
					}),
				}));
				if (!next) return { ok: false, error: "This chat is not a course" };
				if (!found) return { ok: false, error: `No topic "${topicId}". Syllabus:\n${syllabusText(next.topics)}` };
				return { text: `Topic updated. Syllabus:\n${syllabusText(next.topics)}`, details: { ok: true, topics: next.topics } };
			}),
		},
		[COURSE_TOOL.learnerNotes]: {
			name: COURSE_TOOL.learnerNotes,
			label: COURSE_TOOL.learnerNotes,
			description: "Rewrite your notes on this learner. Every new lesson starts with a copy of them as they stand then. Quiet: no card, though the learner can read them in a lesson's plan.",
			parameters: learnerNotesInput,
			execute: serverExecute(COURSE_TOOL.learnerNotes, learnerNotesInput, async ({ text }) => {
				const next = chatStore.updateCourse(chatId, (course) => ({ ...course, note: text }));
				if (!next) return { ok: false, error: "This chat is not a course" };
				return { text: "Notes saved. New lessons start with them.", details: { ok: true, note: next.note } };
			}),
		},
		[COURSE_TOOL.offer]: {
			name: COURSE_TOOL.offer,
			label: COURSE_TOOL.offer,
			description: "Offer the learner the next lesson as a card. Nothing starts until they click it; then the lesson opens in its own chat, " +
				"where you teach it from your plan and open the lesson yourself. The lesson's kind is the topic's kind.",
			parameters: offerInput,
			execute: serverExecute(COURSE_TOOL.offer, offerInput, async ({ topicId, title, plan, probe, propositionIds }) => {
				const record = chatStore.getChat(chatId);
				const topic = record?.course?.topics.find((t) => t.id === topicId);
				if (!record?.course) return { ok: false, error: "This chat is not a course" };
				if (!topic) return { ok: false, error: `No topic "${topicId}". Syllabus:\n${syllabusText(record.course.topics)}` };
				const nodes = new Map(ctx.graphNodes().map((n) => [n.id, n]));
				const unknown = (propositionIds ?? []).filter((id) => !nodes.has(id));
				if (unknown.length) return { ok: false, error: `Unknown proposition ids: ${unknown.join(", ")}` };
				const details: CourseProposalDetails = {
					ok: true, topicId, topicTitle: topic.title, title, kind: topic.kind, brief: plan,
					probe: topic.kind === "teach" && probe === true,
					propositions: [...new Set(propositionIds ?? [])].map((id) => {
						const n = nodes.get(id)!;
						return { id: n.id, name: n.name, statement: n.statement };
					}),
				};
				return { text: "The lesson card is shown. The lesson starts when the learner clicks it.", details };
			}),
		},
		[COURSE_TOOL.lessonNote]: {
			name: COURSE_TOOL.lessonNote,
			label: COURSE_TOOL.lessonNote,
			description: "Leave yourself a note in a lesson that is still going (for example, something the learner just told you here). You see it there on the lesson's next turn; it starts nothing.",
			parameters: lessonNoteInput,
			execute: serverExecute(COURSE_TOOL.lessonNote, lessonNoteInput, async ({ lessonId, text }) => {
				const lesson = lessonOf(lessonId);
				if (!lesson) return { ok: false, error: `"${lessonId}" is not a lesson of this course` };
				ctx.deliver(lessonId, newCourseGuidanceMessage({ text }));
				return { text: `Note left in "${lesson.title}".`, details: { ok: true, sessionId: lessonId, sessionTitle: lesson.title, text } };
			}),
		},
		[COURSE_TOOL.readLesson]: {
			name: COURSE_TOOL.readLesson,
			label: COURSE_TOOL.readLesson,
			description: "Reread a lesson's transcript (its latest part when it is long), when your lesson notes are not enough to answer the learner.",
			parameters: readLessonInput,
			execute: serverExecute(COURSE_TOOL.readLesson, readLessonInput, async ({ lessonId }): Promise<string> => {
				const lesson = lessonOf(lessonId);
				if (!lesson) return `"${lessonId}" is not a lesson of this course.`;
				const text = sessionMarkdown(lesson.messages, { title: lesson.title, anchors: false, learnerRecord: true });
				return text.length <= READ_LESSON_CHARS ? text
					: `(The lesson is long; this is its last part.)\n\n${text.slice(-READ_LESSON_CHARS)}`;
			}),
		},
	});
}

/** The lesson's own tool, registered only on course lessons. */
export function courseChildTools(ctx: CourseChildToolContext): Record<string, AgentTool<any>> {
	return healToolRecord({
		[REPORT_TOOL]: {
			name: REPORT_TOOL,
			label: REPORT_TOOL,
			description: "Write your notes on this lesson into your course conversation with the learner, where you read them when the learner comes back. Starts nothing.",
			parameters: reportInput,
			execute: serverExecute(REPORT_TOOL, reportInput, async ({ text }) => {
				const record = ctx.chatStore.getChat(ctx.chatId);
				const courseId = record?.parent?.courseId;
				if (!record || !courseId || !ctx.chatStore.getChat(courseId)) return { ok: false, error: "This lesson's course no longer exists" };
				ctx.deliver(courseId, newCourseReportMessage({ childId: ctx.chatId, childTitle: record.title, text, source: "tutor" }));
				return { text: "Lesson notes saved to the course.", details: { ok: true, text } };
			}),
		},
	});
}
