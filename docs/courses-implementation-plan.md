# Courses: native parent chat with child sessions

**Superseded (2026-12-21)** by [the single-chat course](course-single-chat-plan.md). Kept as the record of the earlier design.

**Status:** implemented, then reframed (2026-12-20) at the owner's request so the course chat is the learner's teacher and sub-chats are its lessons. Where this plan and the reframe differ, the reframe wins:

- The course agent is a teacher persona that talks between lessons; lessons are taught by the same teacher, who never mentions plans, notes or tools.
- Tool names: `set_syllabus`, `update_topic`, `write_learner_notes` (the "course note"), `offer_lesson` (its `plan` is the brief), `leave_lesson_note` (guidance), `read_lesson` (new: the teacher can reread a lesson), and `write_lesson_notes` in lessons (the report).
- Lessons skip the probe unless the offer asks for one.
- Lessons are titled "Lesson N: …" / "Practice N: …" in start order.
- Only the syllabus and next-lesson cards show; the teacher's bookkeeping calls show nothing. Marker cards read "Lesson plan" (with "Teacher's notes on you"), "Lesson notes", "Teacher's note".
- A lesson's way back is labelled with the course's title.

Original plan below.

## Decisions already made

- A new native session kind, `course`. Whether it can become a plugin later is a separate decision.
- A course is created like any other session ("New course" next to teach and practice). The learner's first message is the goal, and the parent asks follow-ups.
- The parent uses the strong model slot, stamped per session.
- The parent keeps a structured plan that it edits through tools. The visuals are a prototype: a plan card, a next-lesson card, and the connecting cards below.
- A child session is created only when the learner clicks a next-lesson card. The tutor speaks first from the brief. The card says whether the child probes first.
- Reports are free text:
  - The child's tutor can send one at any time with a report tool.
  - "Back to course" adds a hidden report from the cheap slot when nothing new has been reported since the child's last activity.
- Reports land in the parent quietly. "Back to course" opens the parent immediately. The parent waits for a pending report, then replies. Opening the parent from the sidebar never starts a reply.
- The parent can send guidance to an existing child, which the tutor sees on its next turn.
- The parent keeps a single course note. Each child's brief includes a copy of the note as it was when the child was created, and later edits reach only new children. The learner sees the note in the child's "Session context" card, and each edit the parent makes shows as a card in the parent.
- The parent can read the knowledge map and attach propositions to a brief. Children extract as usual (practice children extract nothing, as today). The parent does not extract.
- In the sidebar, children are nested under their course and move with it. Deleting a course deletes its children.
- A course has no end state.

## Data

- `ChatKind` gains `"course"`.
- Parent record: `course?: CourseState`.
  - `topics: { id, title, summary, kind: "teach" | "practice", status: "todo" | "active" | "done", sessionIds: string[] }[]`.
  - `spawned: Record<proposalCallId, childId>`. This makes a card click idempotent: a second click opens the existing child.
  - `note: string`: the course note (empty at first).
- Child record: `parent?: { courseId: string; topicId: string; probe: boolean }`. This replaces the stash's `ChatOrigin`.
- New marker message types:
  - `course-brief` (child message 0): the brief, plus a copy of the course note taken when the child is created. It shows as a collapsed "Session context" card, and the model sees it as injected context. This is a rename of the stash's `plugin-context`.
  - `course-report` (parent): `{ childId, childTitle, text, source: "tutor" | "return" }`, shown as a collapsed card.
  - `course-guidance` (child): the parent's guidance text, shown as a small card.
  - `course-return` (parent): left by "Back to course" and hidden. It makes the parent reply once, after any pending report.
- Quiet delivery: the server appends the marker straight away when the target session is idle. If a turn is running, it appends after that turn ends. Neither case starts a turn.

## Agents

**The course agent** (new `AgentKind` `"course"`):
- Prompts live in `src/agent/prompts/course/` and include a chosen subset of `shared/`. I'll draft the prompts and you review the wording before it's final.
- Tools:
  - `set_plan(topics)`: replaces the topic list and renders the plan card.
  - `update_topic(topicId, changes)`: edits a topic or its status.
  - `propose_session(topicId, title, kind, brief, probe, propositions?)`: renders the next-lesson card. Its result tells the agent that the session starts only if the learner clicks.
  - `send_guidance(childId, text)`.
  - `set_note(text)`: replaces the whole course note and renders a note card.
  - The existing map readers (`list_propositions`, `list_sessions`), behind the same graph-tools setting as today.

**Course children** use the existing prober, teacher and practice agents, plus:
- A `report_to_course(text)` tool, registered only when `record.parent` is set.
- A shared prompt fragment, included only for course children, covering the brief, reports and guidance.
- When `probe: false`, a teach child goes straight to the teacher, which plans from the brief.
- The tutor-first opening reuses the stash's `open` input, `openingOwed`, and the `continueIfOwed` change, with `course-brief` as message 0.

**The hidden return report** is a cheap-slot background call over the child transcript since its last report. Its usage is recorded on the child, as extraction usage is.

## Flows

1. **New course:** `/chat/new?mode=course` creates the course, and the goal becomes the first user message. The parent asks follow-ups, then calls `set_plan` and `propose_session`.
2. **Start a child:** clicking the card calls `POST /api/chats/:courseId/course/sessions { callId }`. This:
   - creates the child (idempotent per call ID),
   - seeds `course-brief`, plus a graph-context marker if propositions are attached,
   - marks the topic active,
   - opens the child, where the tutor speaks first.
3. **Tutor report:** `report_to_course` delivers a `course-report` quietly.
4. **Back to course:** a button in the child's top bar calls `POST /api/chats/:childId/course/return`. This:
   - starts the hidden report if one is owed,
   - appends `course-return` to the parent,
   - opens the parent, which shows "Waiting for report…".

   Once no report is pending, the parent client sends a `return` input, and the parent replies.
5. **Guidance:** `send_guidance` delivers a `course-guidance` quietly to the child.

## UI

- A "New course" button next to "New practice" in the sidebar, plus course copy on the new-session page.
- Cards:
  - In the parent: plan, note edit, next lesson (Start button, or "Opened: title" linking to the child), report, and "Waiting for report…".
  - In the child: brief (with the note copy) and guidance.
- Child top bar: "Back to course".
- Sidebar:
  - A course row expands to show its children. Children never appear at the top level or in folders.
  - Dragging the course moves its children with it.
  - A search match on a child shows it under its course.
- Delete: deleting a course deletes its children, and the dialog states how many. The chosen delete mode applies to all of them. A single child can still be deleted, and the parent keeps that child's reports.

## What the stash contributes

- **Taken back deliberately:**
  - the `open` input and its gating,
  - the marker and card (renamed),
  - `createNativeSession` / `parseGraphContextPicks` (taken out of the chats route).
- **Dropped:**
  - `plugins/courses/`, `app.startSession`, `/api/plugins/[id]/sessions`, `ChatOrigin`,
  - the plugin API doc changes, the sidebar origin badge, and the `core-plugins.json` and `desktop-payload` test changes.

## Out of scope for v1

A plugin port, timed assessments, the parent reading child transcripts, and a course end state.

## Steps

0. Run `git stash push -u`, leaving this document out. Revert `next-env.d.ts`. Keep `.claude/launch.json`.
1. Data and markers: kind, records, markers, quiet delivery, store validation.
2. The course agent: prompts (owner review), tools, dispatch in `chat-handler`, no extraction.
3. Children: creation route, brief seeding, `open`, probe skip, `report_to_course`, guidance.
4. Return flow: route, hidden report, `course-return`, `return` input, waiting state.
5. UI: new-course entry, cards, Back to course, sidebar nesting, cascading delete.
6. Docs (`architecture.md`, and an update to the native-messages docs).

## Verification

- Focused tests with the scripted faux engine:
  - creation,
  - idempotent spawn,
  - quiet delivery while idle and during a running turn,
  - the `open` and `return` gating,
  - the probe skip,
  - the hidden report trigger,
  - cascading delete,
  - sidebar tree building.
- A UI check in the browser preview with a mocked model, never a paid provider.
- No commit or push without being asked.
