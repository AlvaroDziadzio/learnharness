/**
 * POST /api/chats/:id/course/return — "Back to course" from the course
 * child :id. Leaves the return marker in the parent, starts the hidden
 * report when one is owed, and answers with the parent's id at once; the
 * parent's own return turn waits for the report.
 */
import { returnToCourse } from "@/src/server";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
	const { id } = await params;
	const result = returnToCourse(id);
	if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
	return Response.json({ courseId: result.id });
}
