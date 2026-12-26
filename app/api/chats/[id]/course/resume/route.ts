/**
 * POST /api/chats/:id/course/resume — the course page opened. When the
 * learner has been away long enough (core/course.ts RESUME_GAP_MS) and no
 * turn is running, the "Quick recap?" card is appended to the course
 * (server/courses.ts). Answers { offered } either way; never a model call.
 */
import { getChat, offerResumeIfDue } from "@/src/server";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	if (getChat(id)?.kind !== "course") return Response.json({ error: "Course not found" }, { status: 404 });
	return Response.json({ offered: offerResumeIfDue(id) });
}
