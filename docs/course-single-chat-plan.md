# Courses in a single chat

**Status:** implemented (2026-12-21) on branch `feat/course-single-chat`, built on the child-session course work in `26b8f096`. A few implementation choices differ from the text below:

- **The role is not stored.** It is read from the transcript: a `lesson-start` marker opens a lesson, and a clean `end_lesson` result closes it. There is no `lesson-end` marker, and `course.mode` does not exist.
- **Starting a lesson is a chat input**, `{type:"start-lesson", callId}`, not a separate route. It appends the marker and runs the lesson's first turn. After `end_lesson`, the client sends `{type:"course-step"}`.
- **The syllabus stays a flat list of lessons**, each with a `chapter` field; the index groups them by chapter. A lesson's plan and notes live in its `end_lesson` result.
- **Practice problems keep the practice dock**, which is where the work is written. Only questions become inline cards.
- **The recap card (`resume-offer`) is UI-only.** The answer appends a `resume` marker, which the model reads.
- **The index is a column beside the transcript**, shown at wide widths and toggled by an "Index" chip. It is not part of the plugin right panel. The plan chip, popup and marginalia show the current lesson's plan only.

## Goal

A course is one long chat. The learner tells the teacher what they want to study, for example a full list of topics. The same chat then moves between three roles:

- **Course role:** the human-like teacher. It keeps the syllabus and its notes on the learner, and proposes what comes next.
- **Lesson role:** the regular teacher. It plans the lesson (its own dependency map), teaches, and runs predictions and checks.
- **Practice role:** the regular practitioner.

An index of chapters and lessons sits to the side. The regular text box is always available. Questions arrive as cards in the conversation, so the learner can answer one or type to steer instead.

## Decisions (owner, 2026-12-20)

- **Typing while a question card is open dismisses the card.** It is marked skipped, as dismissed questions are today, and the teacher continues from what the learner typed.
- **The teacher proposes a switch and the learner confirms it.** The course role offers a "Start lesson N" or "Start practice" card. The mode switches when the learner clicks.
- **Lessons skip the probe** and go straight to planning.
- **Inline cards and the always-on text box apply to courses only.** Regular sessions keep today's dock.
- **The teacher ends a lesson** by calling `end_lesson`, either when the lesson's plan is covered or when the learner asks to stop. Control then returns to the course role.
- **Only lesson segments feed the knowledge map.** Course talk and practice are skipped, matching each role's behavior today.
- **Time awareness:**
  - When the learner opens a course after **6 or more hours** away, the app inserts a "Quick recap? Yes / No" card. No model is called to make the card.
  - **Yes:** the teacher gives a short recap of where things stood, then continues.
  - **No:** the teacher picks up exactly where things stopped, re-asking any question that was open.
  - Typing instead of choosing dismisses the card and sends the text as usual.

## Data

- **The course record** (`kind: "course"`) gains `course.mode`:
  - `{ role: "course" }`,
  - `{ role: "lesson", lessonId }`, or
  - `{ role: "practice", lessonId }`.
- **`course.topics` becomes the syllabus:** chapters containing lessons. Each lesson has:
  - `id`, `title`, `kind` (`"teach"` or `"practice"`), and `status` (`todo`, `active` or `done`);
  - `startMessageId` and `endMessageId`, which bound its segment of the transcript;
  - `tree?`: the lesson's plan, filed when the lesson ends;
  - `notes?`: the teacher's notes from `end_lesson`.
- **`record.tree`** holds only the current lesson's live map. `end_lesson` files it under that lesson and clears it.
- **The learner notes** (`write_learner_notes`) stay as they are.
- **New marker messages:**
  - `lesson-start`: the divider "Chapter · Lesson N: title", which also carries the lesson's plan brief for the model;
  - `lesson-end`: a divider; its text for the model is the lesson notes.
  - `resume-offer`: the recap card, holding `{ awayMs, answer?: "yes" | "no" | "dismissed" }`. It is appended by the open route, at most once per gap.
- **The gap is measured from message timestamps:** the time since the last learner message or the teacher's last reply.

## Agent: one record, per-turn role

`chat-handler` already rebuilds the agent from the record on every turn. For a course it now picks the role from `course.mode`:

- **Course role:** the course agent. Tools:
  - `set_syllabus`, `update_topic`, `write_learner_notes`;
  - `offer_lesson`, which now renders an in-place start card;
  - `read_lesson`, which rereads a past segment;
  - the map readers.

  These are removed: `leave_lesson_note`, spawning, reports and the return flow.
- **Lesson role:** `createTeacherAgent` with the regular teach tools, starting in the plan phase. Additions:
  - the course context: goal, syllabus position, learner notes and this lesson's brief;
  - `end_lesson(notes)`.
- **Practice role:** `createPracticeAgent`, with the same course context and `end_lesson`.
- **Each lesson starts fresh. Most of the long chat stays invisible to the model,** which keeps the context window small. The learner always sees the whole chat. The model sees only a projection of it, built in `toLlmMessages` (the one place that builds what the model sees):
  - **Lesson or practice role:** a course context block, plus the current segment from its `lesson-start` onward. The context block holds:
    - the goal;
    - the syllabus with statuses;
    - the learner notes;
    - the notes from past lessons;
    - this lesson's brief.

    Earlier lessons and course talk are left out.
  - **Course role:** the same context block, plus the course-talk messages only. Each lesson inside the chat is reduced to its `lesson-end` notes. `read_lesson` rereads a full lesson when it is needed.
  - The existing compaction still applies inside a segment, for a lesson that runs very long, or for course talk that builds up.
  - The phase logic, `phaseAt3`, is computed from the latest `lesson-start` onward, so the plan → teach phases restart with each lesson.

## Flows

1. **New course.** The learner's first message is the goal or list. The course role asks follow-up questions, calls `set_syllabus`, then `offer_lesson`.
2. **Start.** The learner clicks the start card, which calls `POST /api/chats/:id/course/start { callId }`. This is idempotent per call ID. It:
   - sets `course.mode`;
   - appends `lesson-start`;
   - marks the lesson active;
   - starts a turn in which the lesson teacher speaks first (reusing the existing `open` input).
3. **Teach.** The lesson runs normally. Questions render inline. Typing while a card is open dismisses it, using the existing dismissal path, and sends the text.
4. **End.** `end_lesson(notes)`:
   - files the tree and notes on the lesson and marks it done;
   - appends `lesson-end`;
   - sets the mode back to course.

   The same turn continues in the course role: the agent is rebuilt, the course role comments on the lesson and offers the next one.
5. **Extraction** runs only over messages inside lesson segments of kind `teach`.
6. **Return after a gap.** Opening the course calls `POST /api/chats/:id/course/resume`. If the last activity was 6 or more hours ago, no turn is running and no `resume-offer` is unanswered, it appends one, and the card renders.
   - **Yes or No** starts a `resume` turn. The model sees a note such as "The learner was away 2 days; they asked for a recap" (or "no recap"), plus where the learner stopped, including any open question.
     - With a recap, the teacher recaps briefly, then continues.
     - Without one, the teacher continues directly, re-asking an open question as a fresh card.
   - **Typing instead** marks the card dismissed. That message's turn still carries the "away N hours" note.

## UI

- **Composer:** in a course chat, a pending question or problem no longer replaces the text box. The question renders as a card in the transcript, at the place where it was asked. Sending text while it is open dismisses it first.
- **Dividers:** lesson start and lesson end dividers in the transcript.
- **Index:** the right panel, where the plan tree is today, shows chapters, then lessons, each with a status mark.
  - Clicking a lesson scrolls to its divider.
  - The active lesson opens up to show its live dependency map, and past lessons show their filed map.
- **Recap card:** an inline card in the transcript with Yes and No buttons. Once answered, it collapses to a quiet line: "Back after 2 days · recap" or "· no recap".
- **Header:** the phase chip shows the role ("Course", "Lesson 3 · teach", "Practice 2").
- **Removed:** Back to course, the lesson nesting in the sidebar, the lesson-plan, report and guidance cards, and the cascading delete of children.

## What is removed from `26b8f096`

- Spawning children and the spawn route; the return route, hidden reports and `course-return`.
- Quiet delivery and guidance; `ChatParent` and the `course-brief` seeding.
- The course-child prompt fragment; sidebar nesting and the cascading delete.

What stays: the course agent and its prompts (reworded for the in-place switch), the syllabus card, learner notes, the `send_to_user` delivery rule and the signature capture.

## Risks

- **Extraction scoped to segments:** the extraction trigger runs over chunks of the whole record today. It needs a filter for lesson segments, and I will check how the extraction cursor handles skipped ranges.
- **Inline cards in courses:** the dock currently owns question drafts and the reading-thinking field. Rendering the question inline means moving that question UI into the transcript for courses only.
- **Course chats already saved** under `26b8f096` won't load correctly. They will be discarded rather than migrated.

## Steps

1. Data, markers and mode; remove the child-session machinery.
2. Role dispatch in `chat-handler`; course context and `end_lesson`; phases counted per lesson.
3. The start route and the in-place start card; rework the prompts (owner review of the wording).
4. Inline question and problem cards with the always-on text box (courses only).
5. Index panel and dividers.
6. Extraction scoped to lesson segments.
7. Time awareness: the resume route, the `resume-offer` marker and card, the `resume` input and the away note.
8. Tests (faux engine): the role switch, start idempotency, `end_lesson` filing, dismiss on type, per-lesson phases, extraction scope, and the resume offer (threshold, once per gap, Yes/No/typed). Then a check in the browser with a mocked model.
