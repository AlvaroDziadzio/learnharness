"use client";

import { useContext, useEffect, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeftIcon, ArrowRightIcon, BookOpenIcon, CheckIcon, ChevronRightIcon, CircleDotIcon, CircleIcon, DumbbellIcon, NotebookPenIcon, StickyNoteIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { HostMarkdown } from "@/components/host-markdown";
import { ChatActionsContext } from "@/components/chat";
import type { ArtifactPartProps, CourseBriefDetails, CourseGuidanceDetails, CourseReportDetails, CourseReturnDetails, CourseTopic } from "@/src/core";

/**
 * Course cards (docs/courses-implementation-plan.md). The course chat is the
 * learner's teacher; each sub-chat is a lesson that same teacher gives. So
 * the cards speak in that voice: the syllabus and the next lesson in the
 * course chat; the lesson plan (with the teacher's notes on the learner) at
 * the top of a lesson; the teacher's lesson notes back in the course chat.
 * The model reads each marker's own text; these are the learner's face.
 */

function Collapsible({ testId, icon, label, summary, children }: {
	testId: string; icon: ReactNode; label: string; summary?: string; children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	return (
		<div data-testid={testId}>
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				aria-expanded={open}
				className="flex w-full cursor-pointer items-center gap-2 rounded-lg border border-dashed border-border/70 px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:text-foreground"
			>
				<ChevronRightIcon aria-hidden="true" className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
				{icon}
				<span className="font-medium">{label}</span>
				{summary && <span className="min-w-0 flex-1 truncate">{summary}</span>}
			</button>
			{open && <div className="mt-1 rounded-lg border border-dashed border-border/70 px-4 py-3 text-xs">{children}</div>}
		</div>
	);
}

// ─── markers ─────────────────────────────────────────────────────────────────

/** Message 0 of a lesson: the teacher's plan for it. */
export function CourseBriefCard({ data }: { data: CourseBriefDetails }) {
	const { topicTitle = "", brief = "", note = "" } = data ?? {};
	return (
		<Collapsible testId="course-brief-card" icon={<BookOpenIcon className="size-3.5 shrink-0" />} label="Lesson plan" summary={topicTitle}>
			<HostMarkdown text={brief} passiveLinks />
			{note.trim() && (
				<div className="mt-3 border-t border-dashed border-border/70 pt-3">
					<div className="mb-1 font-medium text-muted-foreground">Teacher's notes on you</div>
					<HostMarkdown text={note} passiveLinks />
				</div>
			)}
		</Collapsible>
	);
}

/** In the course chat: the teacher's notes from a lesson. */
export function CourseReportCard({ data }: { data: CourseReportDetails }) {
	const { childTitle = "", text = "", failed = false } = data ?? {};
	return (
		<Collapsible testId="course-report-card" icon={<NotebookPenIcon className="size-3.5 shrink-0" />}
			label={failed ? "Lesson notes unavailable" : "Lesson notes"} summary={childTitle}>
			{failed ? <p className="text-muted-foreground">{text}</p> : <HostMarkdown text={text} passiveLinks />}
		</Collapsible>
	);
}

/** In a lesson: a note the teacher left from the course chat. */
export function CourseGuidanceCard({ data }: { data: CourseGuidanceDetails }) {
	return (
		<Collapsible testId="course-guidance-card" icon={<StickyNoteIcon className="size-3.5 shrink-0" />} label="Teacher's note">
			<HostMarkdown text={data?.text ?? ""} passiveLinks />
		</Collapsible>
	);
}

/** "Back to course": a quiet line, and the teacher reading the lesson while its notes are written. */
export function CourseReturnCard({ data }: { data: CourseReturnDetails & { reportLanded: boolean } }) {
	const waiting = data?.awaitingReport && !data.reportLanded;
	return (
		<div data-testid="course-return-card" className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
			<ArrowLeftIcon className="size-3.5 shrink-0" aria-hidden />
			<span className="min-w-0 truncate">Back from {data?.childTitle}</span>
			{waiting && <span data-testid="course-return-waiting" className="animate-pulse">· Your teacher is looking over the lesson…</span>}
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

/** set_syllabus: the syllabus as the teacher wrote it. */
export function SyllabusCard({ part }: ArtifactPartProps) {
	const failure = failureOf(part);
	const topics = (part.output as { topics?: CourseTopic[] } | undefined)?.topics;
	if (failure) return <p data-testid="syllabus-card" className="px-1 text-xs text-muted-foreground">{failure}</p>;
	if (!topics) return <Pending testId="syllabus-card" label="Writing the syllabus…" />;
	return (
		<div data-testid="syllabus-card" className="rounded-xl border bg-card/60 px-4 py-3">
			<div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Syllabus</div>
			<ol className="space-y-1.5">
				{topics.map((t) => (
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
	);
}

interface Proposal {
	ok?: boolean;
	topicTitle?: string;
	title?: string;
	kind?: "teach" | "practice";
}

/** offer_lesson: the next lesson, offered. Nothing exists until the click;
 *  the spawn route is idempotent per call, so a second click opens the same
 *  lesson. The plan itself stays the teacher's (it shows inside the lesson). */
export function NextLessonCard({ part }: ArtifactPartProps) {
	const actions = useContext(ChatActionsContext);
	const router = useRouter();
	const courseId = actions?.chatId;
	const proposal = part.output as Proposal | undefined;
	const [spawned, setSpawned] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const ready = part.state === "output-available" && proposal?.ok === true;
	const sessionsUrl = courseId ? `/api/chats/${encodeURIComponent(courseId)}/course/sessions` : null;

	useEffect(() => {
		if (!ready || !sessionsUrl) return;
		let live = true;
		fetch(`${sessionsUrl}?callId=${encodeURIComponent(part.toolCallId)}`)
			.then((res) => res.ok ? res.json() : null)
			.then((body: { id?: string | null } | null) => { if (live && body?.id) setSpawned(body.id); })
			.catch(() => { /* the button still works: the route is idempotent */ });
		return () => { live = false; };
	}, [ready, sessionsUrl, part.toolCallId]);

	const failure = failureOf(part);
	if (failure) return <p data-testid="next-lesson-card" className="px-1 text-xs text-muted-foreground">{failure}</p>;
	if (!ready) return <Pending testId="next-lesson-card" label="Preparing the next lesson…" />;

	const practice = proposal.kind === "practice";
	const start = async () => {
		if (!sessionsUrl || busy) return;
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(sessionsUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ callId: part.toolCallId }) });
			const body = await res.json().catch(() => ({})) as { id?: string; error?: string };
			if (!res.ok || !body.id) throw new Error(body.error ?? `Could not open the lesson (${res.status}).`);
			setSpawned(body.id);
			router.push(`/chat/${encodeURIComponent(body.id)}`);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div data-testid="next-lesson-card" className="flex items-center gap-3 rounded-xl border bg-card/60 px-4 py-3">
			{practice ? <DumbbellIcon className="size-4 shrink-0 text-primary" aria-hidden /> : <BookOpenIcon className="size-4 shrink-0 text-primary" aria-hidden />}
			<div className="min-w-0 flex-1">
				<div className="text-xs uppercase tracking-wide text-muted-foreground">{practice ? "Next practice" : "Next lesson"} · {proposal.topicTitle}</div>
				<div className="truncate text-sm font-medium">{proposal.title}</div>
				{error && <div role="alert" className="text-xs text-destructive">{error}</div>}
			</div>
			<button
				type="button"
				data-testid="next-lesson-start"
				disabled={busy}
				onClick={() => void start()}
				className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
			>
				{spawned ? "Open" : busy ? "Opening…" : practice ? "Start practice" : "Start lesson"}
				<ArrowRightIcon className="size-3.5" aria-hidden />
			</button>
		</div>
	);
}

// ─── the lesson's top bar ────────────────────────────────────────────────────

/** Back to the course chat: the server leaves the return marker (and starts
 *  the lesson notes when they are owed); the course opens at once and the
 *  teacher replies once the notes have landed. Labelled with the course. */
export function BackToCourseButton({ chatId, courseTitle }: { chatId: string; courseTitle?: string }) {
	const router = useRouter();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const back = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/chats/${encodeURIComponent(chatId)}/course/return`, { method: "POST" });
			const body = await res.json().catch(() => ({})) as { courseId?: string; error?: string };
			if (!res.ok || !body.courseId) throw new Error(body.error ?? `Could not go back to the course (${res.status}).`);
			router.push(`/chat/${encodeURIComponent(body.courseId)}`);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			setBusy(false);
		}
	};
	return (
		<button
			type="button"
			data-testid="back-to-course"
			disabled={busy}
			title={error ?? (courseTitle ? `Back to ${courseTitle}` : "Back to the course")}
			onClick={() => void back()}
			className={cn(
				"lh-no-drag flex min-w-0 max-w-56 shrink cursor-pointer items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium transition-colors disabled:opacity-60",
				error ? "border-destructive/60 text-destructive" : "border-border/80 text-muted-foreground hover:border-border hover:text-foreground",
			)}
		>
			<ArrowLeftIcon className="size-3.5 shrink-0" aria-hidden />
			<span className="min-w-0 truncate">{busy ? "Going back…" : error ? "Retry" : courseTitle ?? "Back to course"}</span>
		</button>
	);
}
