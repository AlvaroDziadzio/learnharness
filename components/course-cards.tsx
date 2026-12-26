"use client";

import { createContext, useContext, useMemo, useState } from "react";
import { ArrowRightIcon, BookOpenIcon, CheckIcon, ChevronRightIcon, CircleDotIcon, CircleIcon, DumbbellIcon, HistoryIcon, ListTreeIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { TranscriptCut } from "@/components/transcript-entry";
import { latestTree } from "@/components/plan-block";
import {
	derivedNodeStatus, derivePlanStatuses, formatDuration, lessonTitle,
	type ArtifactPartProps, type CourseOfferDetails, type CourseTopic, type EndLessonDetails, type LessonRun,
	type LessonStartDetails, type LhViewMessage, type PlanNodeStatus, type PlanTree, type ResumeOfferDetails,
} from "@/src/core";

/**
 * Course cards (docs/course-single-chat-plan.md). A course is one long chat:
 * the syllabus and the lesson offers come from the course teacher, a lesson
 * opens and closes with a divider, and a long absence brings a recap offer.
 * The index (CourseIndex) sits beside the transcript. The model reads each
 * marker's own text; these are the learner's face.
 */

/** What the course cards need from the chat: its actions and lesson state. */
export interface CourseUi {
	/** Start the lesson an offer card names ({type:"start-lesson"}). */
	startLesson(callId: string): void;
	/** Answer the recap card ({type:"resume"}). */
	answerResume(recap: boolean): void;
	/** offer call id → the lesson it started. */
	startedOffers: ReadonlyMap<string, LessonStartDetails>;
	/** lesson id → its display name ("Lesson 2: …"). */
	lessonNames: ReadonlyMap<string, string>;
	/** A lesson or practice block is going on. */
	lessonOpen: boolean;
	/** The chat can take an input now (no turn running, synced). */
	ready: boolean;
}

export const CourseUiContext = createContext<CourseUi | null>(null);

/** The DOM anchor of a lesson's start divider (the index scrolls to it). */
export const lessonAnchorId = (lessonId: string) => `lesson-${lessonId}`;

function scrollToLesson(lessonId: string) {
	document.getElementById(lessonAnchorId(lessonId))?.scrollIntoView({ behavior: "smooth", block: "start" });
}

// ─── markers ─────────────────────────────────────────────────────────────────

/** A lesson (or practice block) begins here. */
export function LessonStartDivider({ data }: { data: LessonStartDetails }) {
	return (
		<div id={lessonAnchorId(data.lessonId)} data-testid="lesson-start-divider" className="scroll-mt-20">
			<TranscriptCut testId="lesson-start-cut">{data.chapter} · {lessonTitle(data.kind, data.number, data.title)}</TranscriptCut>
		</div>
	);
}

/** "Quick recap?": open until answered, then a quiet line. */
export function ResumeOfferCard({ data }: { data: ResumeOfferDetails & { answer: "open" | "recap" | "continue" | "dismissed" } }) {
	const ui = useContext(CourseUiContext);
	const away = formatDuration(data.awayMs);
	if (data.answer !== "open") {
		const how = data.answer === "recap" ? "quick recap" : data.answer === "continue" ? "no recap" : null;
		return (
			<div data-testid="resume-line" className="flex items-center gap-2 px-1 font-ui text-xs text-muted-foreground">
				<HistoryIcon className="size-3.5 shrink-0" aria-hidden />
				<span>Back after {away}{how ? ` · ${how}` : ""}</span>
			</div>
		);
	}
	const disabled = !ui?.ready;
	return (
		<div data-testid="resume-offer-card" className="flex flex-wrap items-center gap-3 rounded-xl border bg-card/60 px-4 py-3">
			<HistoryIcon className="size-4 shrink-0 text-primary" aria-hidden />
			<div className="min-w-0 flex-1 text-sm">
				<div className="font-medium">Welcome back — it's been {away}.</div>
				<div className="text-xs text-muted-foreground">Want a quick recap of where you were?</div>
			</div>
			<div className="flex shrink-0 gap-2">
				<button type="button" data-testid="resume-recap" disabled={disabled} onClick={() => ui?.answerResume(true)}
					className="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60">
					Yes, recap
				</button>
				<button type="button" data-testid="resume-continue" disabled={disabled} onClick={() => ui?.answerResume(false)}
					className="cursor-pointer rounded-md border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-accent disabled:opacity-60">
					No, continue
				</button>
			</div>
		</div>
	);
}

// ─── tool parts ──────────────────────────────────────────────────────────────

function failureOf(part: ArtifactPartProps["part"]): string | null {
	const output = part.output as { ok?: boolean; error?: string } | undefined;
	if (part.state === "output-error") return "Your teacher retried that.";
	return output && output.ok === false ? output.error ?? "That didn't work; your teacher retried." : null;
}

function Pending({ testId, label }: { testId: string; label: string }) {
	return <div data-testid={testId} className="px-1 text-xs text-muted-foreground animate-pulse">{label}</div>;
}

function StatusMark({ status }: { status: CourseTopic["status"] }) {
	if (status === "done") return <CheckIcon className="size-3.5 text-primary" aria-label="Done" />;
	if (status === "active") return <CircleDotIcon className="size-3.5 text-primary" aria-label="In progress" />;
	return <CircleIcon className="size-3.5 text-muted-foreground/50" aria-label="Not started" />;
}

/** Syllabus lessons in chapter runs, syllabus order kept. */
function chaptersOf(topics: readonly CourseTopic[]): { chapter: string; topics: CourseTopic[] }[] {
	const out: { chapter: string; topics: CourseTopic[] }[] = [];
	for (const topic of topics) {
		const last = out.at(-1);
		if (last && last.chapter === topic.chapter) last.topics.push(topic);
		else out.push({ chapter: topic.chapter, topics: [topic] });
	}
	return out;
}

/** set_syllabus: the syllabus as the teacher wrote it. */
export function SyllabusCard({ part }: ArtifactPartProps) {
	const failure = failureOf(part);
	const topics = (part.output as { topics?: CourseTopic[] } | undefined)?.topics;
	if (failure) return <p data-testid="syllabus-card" className="px-1 text-xs text-muted-foreground">{failure}</p>;
	if (!topics) return <Pending testId="syllabus-card" label="Writing the syllabus…" />;
	return (
		<div data-testid="syllabus-card" className="rounded-xl border bg-card/60 px-4 py-3">
			<div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Syllabus</div>
			<div className="space-y-3">
				{chaptersOf(topics).map(({ chapter, topics: lessons }, ci) => (
					<div key={`${ci}-${chapter}`}>
						<div className="mb-1 text-sm font-semibold">{chapter}</div>
						<ol className="space-y-1.5">
							{lessons.map((t) => (
								<li key={t.id} className="flex items-start gap-2.5 text-sm">
									<span className="mt-0.5 shrink-0"><StatusMark status={t.status} /></span>
									<div className="min-w-0 flex-1">
										<span className={cn("font-medium", t.status === "done" && "text-muted-foreground")}>{t.title}</span>
										{t.kind === "practice" && <DumbbellIcon className="ml-1.5 inline size-3 text-muted-foreground" aria-label="Practice" />}
										{t.summary && <p className="text-xs text-muted-foreground">{t.summary}</p>}
									</div>
								</li>
							))}
						</ol>
					</div>
				))}
			</div>
		</div>
	);
}

/** offer_lesson: the next lesson, offered. Nothing starts until the click;
 *  then the lesson begins right here, below. One lesson per card. */
export function NextLessonCard({ part }: ArtifactPartProps) {
	const ui = useContext(CourseUiContext);
	const offer = part.output as CourseOfferDetails | undefined;
	const failure = failureOf(part);
	if (failure) return <p data-testid="next-lesson-card" className="px-1 text-xs text-muted-foreground">{failure}</p>;
	if (part.state !== "output-available" || offer?.ok !== true) return <Pending testId="next-lesson-card" label="Preparing the next lesson…" />;
	const started = ui?.startedOffers.get(part.toolCallId);
	const practice = offer.kind === "practice";
	const blocked = !started && ui?.lessonOpen;
	return (
		<div data-testid="next-lesson-card" className="flex items-center gap-3 rounded-xl border bg-card/60 px-4 py-3">
			{practice ? <DumbbellIcon className="size-4 shrink-0 text-primary" aria-hidden /> : <BookOpenIcon className="size-4 shrink-0 text-primary" aria-hidden />}
			<div className="min-w-0 flex-1">
				<div className="text-xs uppercase tracking-wide text-muted-foreground">{practice ? "Next practice" : "Next lesson"} · {offer.chapter}</div>
				<div className="truncate text-sm font-medium">{offer.title}</div>
				{blocked && <div className="text-xs text-muted-foreground">Finish the current lesson first.</div>}
			</div>
			{started ? (
				<button type="button" data-testid="next-lesson-started" onClick={() => scrollToLesson(started.lessonId)}
					className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
					<CheckIcon className="size-3.5" aria-hidden /> Started
				</button>
			) : (
				<button type="button" data-testid="next-lesson-start" disabled={!ui?.ready || blocked} onClick={() => ui?.startLesson(part.toolCallId)}
					className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-default disabled:opacity-60">
					{practice ? "Start practice" : "Start lesson"}
					<ArrowRightIcon className="size-3.5" aria-hidden />
				</button>
			)}
		</div>
	);
}

/** end_lesson: the lesson closes here (its notes stay the teacher's). */
export function EndLessonCard({ part }: ArtifactPartProps) {
	const ui = useContext(CourseUiContext);
	const details = part.output as EndLessonDetails | undefined;
	if (part.state === "output-error" || (details && details.ok !== true)) return null;
	if (part.state !== "output-available" || !details) return <Pending testId="end-lesson-card" label="Wrapping up the lesson…" />;
	const name = ui?.lessonNames.get(details.lessonId) ?? "Lesson";
	return <TranscriptCut testId="end-lesson-cut">{name} · ended</TranscriptCut>;
}

// ─── the index ───────────────────────────────────────────────────────────────

const NODE_MARK: Record<PlanNodeStatus, string> = { current: "bg-primary", visited: "bg-primary/40", upcoming: "bg-muted-foreground/30" };

function PlanNodes({ tree, statusOf }: { tree: PlanTree; statusOf: (id: string) => PlanNodeStatus }) {
	return (
		<ul data-testid="course-index-plan" className="mt-1 space-y-0.5 border-l border-border/60 pl-3">
			{tree.nodes.map((node) => {
				const status = statusOf(node.id);
				return (
					<li key={node.id} className={cn("flex items-start gap-2 text-xs", status === "upcoming" ? "text-muted-foreground" : "text-foreground")}>
						<span className={cn("mt-1.5 size-1.5 shrink-0 rounded-full", NODE_MARK[status])} aria-label={status} />
						<span className={cn("min-w-0", status === "current" && "font-medium")}>{node.title}</span>
					</li>
				);
			})}
		</ul>
	);
}

/** The course index: chapters → lessons with their status; each lesson
 *  that ran links to its place in the chat. The lesson going on shows its
 *  live plan, a finished one the plan it ended with. */
export function CourseIndex({ topics, lessons, viewMessages }: {
	topics: readonly CourseTopic[];
	lessons: readonly LessonRun[];
	/** The view messages (for the current lesson's live plan). */
	viewMessages: readonly LhViewMessage[];
}) {
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const open = lessons.at(-1)?.end ? null : lessons.at(-1) ?? null;
	const live = useMemo(() => {
		if (!open || open.start.kind !== "teach") return null;
		const from = viewMessages.findIndex((m) => m.parts.some((p) => p.type === "data-lesson-start" && (p.data as LessonStartDetails | undefined)?.lessonId === open.start.lessonId));
		const segment = from < 0 ? [] : viewMessages.slice(from);
		const tree = latestTree(segment);
		if (!tree) return null;
		const statuses = derivePlanStatuses(tree, segment as Parameters<typeof derivePlanStatuses>[1]);
		return { tree, statusOf: (id: string) => derivedNodeStatus(statuses, id) };
	}, [open, viewMessages]);
	const runsByTopic = useMemo(() => {
		const map = new Map<string, LessonRun[]>();
		for (const run of lessons) map.set(run.start.topicId, [...(map.get(run.start.topicId) ?? []), run]);
		return map;
	}, [lessons]);
	const toggle = (lessonId: string) => setExpanded((previous) => {
		const next = new Set(previous);
		if (next.has(lessonId)) next.delete(lessonId); else next.add(lessonId);
		return next;
	});

	return (
		<nav data-testid="course-index" aria-label="Course index" className="flex h-full min-h-0 flex-col">
			<div className="flex items-center gap-2 px-4 py-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">
				<ListTreeIcon className="size-3.5" aria-hidden /> Course index
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
				{topics.length === 0 && <p className="text-xs text-muted-foreground">The syllabus appears here once your teacher writes it.</p>}
				{chaptersOf(topics).map(({ chapter, topics: chapterTopics }, ci) => (
					<section key={`${ci}-${chapter}`} className="mb-4">
						<h3 className="mb-1.5 text-sm font-semibold">{chapter}</h3>
						<ul className="space-y-1">
							{chapterTopics.map((topic) => {
								const runs = runsByTopic.get(topic.id) ?? [];
								return (
									<li key={topic.id} data-testid="course-index-topic" data-status={topic.status}>
										<div className="flex items-start gap-2 text-sm">
											<span className="mt-0.5 shrink-0"><StatusMark status={topic.status} /></span>
											<span className={cn("min-w-0 flex-1", topic.status === "done" && "text-muted-foreground")}>
												{topic.title}
												{topic.kind === "practice" && <DumbbellIcon className="ml-1.5 inline size-3 text-muted-foreground" aria-label="Practice" />}
											</span>
										</div>
										{runs.length > 0 && (
											<ul className="ml-5 mt-0.5 space-y-0.5">
												{runs.map((run) => {
													const name = lessonTitle(run.start.kind, run.start.number, run.start.title);
													const isOpen = run === open;
													const shown = isOpen ? live : run.end?.tree ? { tree: run.end.tree, statusOf: (id: string) => run.end!.statuses?.[id] ?? "upcoming" } : null;
													const showPlan = shown && (isOpen || expanded.has(run.start.lessonId));
													return (
														<li key={run.start.lessonId}>
															<div className="flex items-center gap-1">
																{shown && !isOpen ? (
																	<button type="button" aria-label={showPlan ? "Hide the lesson's plan" : "Show the lesson's plan"} onClick={() => toggle(run.start.lessonId)}
																		className="flex shrink-0 cursor-pointer items-center rounded p-0.5 text-muted-foreground hover:text-foreground">
																		<ChevronRightIcon className={cn("size-3 transition-transform", showPlan && "rotate-90")} />
																	</button>
																) : <span className="w-4 shrink-0" />}
																<button type="button" data-testid="course-index-lesson" onClick={() => scrollToLesson(run.start.lessonId)}
																	className={cn("min-w-0 cursor-pointer truncate text-left text-xs hover:underline", isOpen ? "font-medium text-primary" : "text-muted-foreground")}>
																	{name}{isOpen ? " · now" : ""}
																</button>
															</div>
															{showPlan && <PlanNodes tree={shown.tree} statusOf={shown.statusOf} />}
														</li>
													);
												})}
											</ul>
										)}
									</li>
								);
							})}
						</ul>
					</section>
				))}
			</div>
		</nav>
	);
}
