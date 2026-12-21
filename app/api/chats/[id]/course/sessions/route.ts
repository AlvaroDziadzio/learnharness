/**
 * POST /api/chats/:id/course/sessions { callId } — a next-lesson card click
 * in the course :id. Creates the lesson that offer_lesson call
 * proposed (once per call; a repeat answers with the same child) and
 * returns its id. The proposal is read back from the course record, never
 * from the request.
 *
 * GET ?callId= — the child that card already created, if any ({ id: null }
 * before the click): the card's "Open session" state.
 */
import { getChat, spawnCourseChild } from "@/src/server";

export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const callId = new URL(req.url).searchParams.get("callId");
	const course = getChat(id)?.course;
	if (!course) return Response.json({ error: "Course not found" }, { status: 404 });
	const childId = callId ? course.spawned[callId] : undefined;
	return Response.json({ id: childId && getChat(childId) ? childId : null });
}

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const body = (await req.json().catch(() => null)) as { callId?: unknown } | null;
	if (typeof body?.callId !== "string" || !body.callId) return Response.json({ error: "callId is required" }, { status: 400 });
	const result = spawnCourseChild(id, body.callId);
	if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
	return Response.json({ id: result.id });
}
