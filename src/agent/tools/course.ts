/**
 * THE COURSE TOOLS (docs/course-single-chat-plan.md): a course is one long
 * chat. The course teacher keeps the syllabus (lessons grouped in chapters)
 * and its notes on the learner, offers the next lesson as a card and can
 * reread a finished lesson; a lesson or practice block hands back with
 * end_lesson. Mechanics-only descriptions — the method lives in the prompts
 * (prompts/course/, shared/45-course-lesson.md). Syllabus and notes writes go
 * through ChatStore.updateCourse (one synchronous read-modify-write).
 *
 * offer_lesson starts nothing: its result renders the start card, and the
 * lesson begins only when the learner clicks it ({type:"start-lesson"}).
 */

import { Type } from "typebox";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { serverExecute } from "../tool-execute.ts";
import type { ChatStore } from "../../core/ports.ts";
import type { CourseTopic } from "../../core/contracts/chat.ts";
import { derivedNodeStatus, derivePlanStatusesLh, type PlanNodeStatus } from "../../core/contracts/plan.ts";
import {
	COURSE_TOOL, currentLesson, END_LESSON_TOOL, lessonsOf, lessonTitle, TOPIC_ID_PATTERN,
	type CourseOfferDetails, type EndLessonDetails,
} from "../../core/course.ts";
import { sessionMarkdown } from "../../core/session-markdown.ts";
import { healToolRecord } from "./heal.ts";

export interface CourseToolContext {
	chatId: string;
	chatStore: ChatStore;
}

/** A lesson transcript is reread from its end: the latest work matters most. */
const READ_LESSON_CHARS = 40_000;

const topicInput = Type.Object({
	id: Type.String({ description: "A permanent lowercase slug (a-z, 0-9, hyphens/underscores). Keep an existing lesson's id to keep its progress." }),
	chapter: Type.String({ minLength: 1, maxLength: 120, description: "The chapter this lesson belongs to. Lessons of one chapter sit together, in order." }),
	title: Type.String({ minLength: 1, maxLength: 200 }),
	summary: Type.String({ description: "One sentence the learner reads: what this lesson is about." }),
	kind: Type.Union([Type.Literal("teach"), Type.Literal("practice")], { description: "teach: a lesson; practice: a practice block on what was taught" }),
});

const syllabusInput = Type.Object({
	topics: Type.Array(topicInput, { minItems: 1, maxItems: 80, description: "The whole ordered lesson list; it replaces the current one." }),
});

const updateTopicInput = Type.Object({
	topicId: Type.String(),
	chapter: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
	title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
	summary: Type.Optional(Type.String()),
	kind: Type.Optional(Type.Union([Type.Literal("teach"), Type.Literal("practice")])),
	status: Type.Optional(Type.Union([Type.Literal("todo"), Type.Literal("active"), Type.Literal("done")])),
});

const learnerNotesInput = Type.Object({
	text: Type.String({ maxLength: 16000, description: "All your notes on this learner; they replace the current ones." }),
});

const offerInput = Type.Object({
	topicId: Type.String({ description: "The syllabus lesson this covers." }),
	title: Type.String({ minLength: 1, maxLength: 120, description: "A short title (numbering is added for you)." }),
	plan: Type.String({ minLength: 1, maxLength: 16000, description: "Your plan for it, for yourself: goal, scope, what to build on, what to watch for. Markdown." }),
});

const readLessonInput = Type.Object({
	lesson: Type.String({ description: 'A finished lesson by its name, e.g. "Lesson 3" or "Practice 1".' }),
});

const endLessonInput = Type.Object({
	notes: Type.String({ minLength: 1, maxLength: 8000, description: "Your notes on this lesson, for yourself: what you covered, how the learner did (strengths, gaps, misconceptions, with concrete moments), where you stopped, what to do next." }),
	topicDone: Type.Boolean({ description: "True when the learner is ready to move on from this syllabus lesson; false to come back to it." }),
});

function syllabusText(topics: readonly CourseTopic[]): string {
	return topics.map((t, i) => `${i + 1}. [${t.id}] ${t.chapter} — ${t.title} (${t.kind}, ${t.status})`).join("\n");
}

export function courseTools(ctx: CourseToolContext): Record<string, AgentTool<any>> {
	const { chatId, chatStore } = ctx;
	return healToolRecord({
		[COURSE_TOOL.syllabus]: {
			name: COURSE_TOOL.syllabus,
			label: COURSE_TOOL.syllabus,
			description: "Write or rewrite the syllabus: the whole ordered lesson list, grouped in chapters. The learner sees it as a card and in the course index. " +
				"Lessons keep their status by id; a lesson that already ran cannot be dropped (mark it done instead).",
			parameters: syllabusInput,
			execute: serverExecute(COURSE_TOOL.syllabus, syllabusInput, async ({ topics }) => {
				const ids = topics.map((t) => t.id);
				const bad = ids.filter((id) => !TOPIC_ID_PATTERN.test(id));
				if (bad.length) return { ok: false, error: `Invalid lesson ids (lowercase slugs only): ${bad.join(", ")}` };
				if (new Set(ids).size !== ids.length) return { ok: false, error: "Lesson ids must be unique" };
				const ran = new Set(lessonsOf(chatStore.getChat(chatId)?.messages ?? []).map((run) => run.start.topicId));
				let refusal: string | null = null;
				const next = chatStore.updateCourse(chatId, (course) => {
					const dropped = course.topics.filter((t) => ran.has(t.id) && !ids.includes(t.id));
					if (dropped.length) {
						refusal = `These lessons already ran and must stay in the syllabus: ${dropped.map((t) => t.id).join(", ")}`;
						return course;
					}
					const old = new Map(course.topics.map((t) => [t.id, t]));
					return {
						...course,
						topics: topics.map((t) => ({
							id: t.id, chapter: t.chapter, title: t.title, summary: t.summary, kind: t.kind, status: old.get(t.id)?.status ?? "todo",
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
			description: "Change one syllabus lesson: its chapter, title, summary, kind or status (todo, active, done). Quiet: the learner sees it only in the index.",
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
				if (!found) return { ok: false, error: `No lesson "${topicId}". Syllabus:\n${syllabusText(next.topics)}` };
				return { text: `Lesson updated. Syllabus:\n${syllabusText(next.topics)}`, details: { ok: true, topics: next.topics } };
			}),
		},
		[COURSE_TOOL.learnerNotes]: {
			name: COURSE_TOOL.learnerNotes,
			label: COURSE_TOOL.learnerNotes,
			description: "Rewrite your notes on this learner. You see them at all times, in every lesson. Quiet: no card.",
			parameters: learnerNotesInput,
			execute: serverExecute(COURSE_TOOL.learnerNotes, learnerNotesInput, async ({ text }) => {
				const next = chatStore.updateCourse(chatId, (course) => ({ ...course, note: text }));
				if (!next) return { ok: false, error: "This chat is not a course" };
				return { text: "Notes saved.", details: { ok: true, note: next.note } };
			}),
		},
		[COURSE_TOOL.offer]: {
			name: COURSE_TOOL.offer,
			label: COURSE_TOOL.offer,
			description: "Offer the learner the next lesson (or practice block) as a card. Nothing starts until they click it; then the lesson begins right here " +
				"and you teach it from your plan, speaking first. Its kind is the syllabus lesson's kind.",
			parameters: offerInput,
			execute: serverExecute(COURSE_TOOL.offer, offerInput, async ({ topicId, title, plan }) => {
				const record = chatStore.getChat(chatId);
				if (!record?.course) return { ok: false, error: "This chat is not a course" };
				const topic = record.course.topics.find((t) => t.id === topicId);
				if (!topic) return { ok: false, error: `No lesson "${topicId}". Syllabus:\n${syllabusText(record.course.topics)}` };
				const details: CourseOfferDetails = { ok: true, topicId, chapter: topic.chapter, topicTitle: topic.title, title, kind: topic.kind, plan };
				return { text: "The card is shown. The lesson starts when the learner clicks it.", details };
			}),
		},
		[COURSE_TOOL.readLesson]: {
			name: COURSE_TOOL.readLesson,
			label: COURSE_TOOL.readLesson,
			description: "Reread a finished lesson in full (its latest part when it is long), when your notes from it are not enough.",
			parameters: readLessonInput,
			execute: serverExecute(COURSE_TOOL.readLesson, readLessonInput, async ({ lesson }): Promise<string> => {
				const messages = chatStore.getChat(chatId)?.messages ?? [];
				const wanted = lesson.trim().toLowerCase();
				const runs = lessonsOf(messages).filter((run) => run.end);
				const run = runs.find((r) => {
					const name = lessonTitle(r.start.kind, r.start.number, r.start.title).toLowerCase();
					return name === wanted || name.startsWith(`${wanted}:`);
				});
				if (!run) return `No finished lesson "${lesson}". Finished: ${runs.map((r) => lessonTitle(r.start.kind, r.start.number, r.start.title)).join("; ") || "none"}.`;
				const name = lessonTitle(run.start.kind, run.start.number, run.start.title);
				const text = sessionMarkdown(messages.slice(run.startIndex, run.endIndex! + 1), { title: name, anchors: false, learnerRecord: true });
				return text.length <= READ_LESSON_CHARS ? text : `(The lesson is long; this is its last part.)\n\n${text.slice(-READ_LESSON_CHARS)}`;
			}),
		},
	});
}

/** A lesson's (or practice block's) way back to the course conversation.
 *  A clean call ends the run: the next turn is the course teacher's. */
export function endLessonTool(ctx: CourseToolContext): AgentTool<any> {
	const { chatId, chatStore } = ctx;
	const run = serverExecute(END_LESSON_TOOL, endLessonInput, async ({ notes, topicDone }) => {
		const record = chatStore.getChat(chatId);
		const open = record ? currentLesson(record.messages) : null;
		if (!record || !open) return { ok: false, error: "No lesson is going on." };
		let statuses: Record<string, PlanNodeStatus> | undefined;
		const tree = open.start.kind === "teach" ? record.tree : undefined;
		if (tree) {
			const derived = derivePlanStatusesLh(tree, record.messages.slice(open.startIndex));
			statuses = Object.fromEntries(tree.nodes.map((n) => [n.id, derivedNodeStatus(derived, n.id)]));
		}
		chatStore.updateCourse(chatId, (course) => ({
			...course,
			topics: course.topics.map((t) => t.id !== open.start.topicId ? t : { ...t, status: topicDone ? "done" : "active" }),
		}));
		const details: EndLessonDetails = { ok: true, lessonId: open.start.lessonId, notes, topicDone, ...(tree ? { tree, statuses } : {}) };
		return { text: "Lesson ended. You are back in the course conversation.", details };
	});
	return {
		name: END_LESSON_TOOL,
		label: END_LESSON_TOOL,
		description: "End the current lesson (or practice block) and go back to the course conversation with the learner. " +
			"Your notes are kept with the lesson; later you see them in place of the lesson itself. Calling it cleanly ends your turn: say your closing words first.",
		parameters: endLessonInput,
		execute: async (...args: Parameters<NonNullable<AgentTool<any>["execute"]>>) => {
			const result = await run(...args);
			return (result.details as { ok?: unknown } | null)?.ok === true ? { ...result, terminate: true } : result;
		},
	};
}
