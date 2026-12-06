# Cloudless roadmap

Cloudless should be a minimal chat that turns into what the task needs, and back again. It should
handle the technical work itself and show only what the person must decide. It should finish long
coding work on small local models, and get better at a person's projects over time.

This roadmap comes from three independent reviews of the v2.2.3 code (Claude Fable, Gemini Neon and
GPT Astra). It also draws on T3 Code (our upstream) and Hermes Agent by Nous Research.

## Where v2.2.3 falls short

1. **Work is not durable.** A turn is one HTTP response. Tool calls, the plan and the activity are
   lost when the reply ends, the window reloads or the app restarts, so "continue" starts nearly blind.
2. **Every chat pays for every tool.** About 23 tool schemas (around 3,000 tokens) go out with every
   message. On a 16 GB laptop with a folder linked, about 1,400 tokens were left for the actual work.
3. **The coding tools are too blunt for small models.** Files were read and rewritten whole. There
   was no search. Long output was cut from the end, where test failures are. Commands stopped at 30 seconds.
4. **Approvals block autonomy.** `ls` asked like `rm`. An unanswered card was denied after five
   minutes. The card showed the whole new file, not the change.
5. **Nothing is learned.** There is no project, memory writes need a card each time, and a forgotten
   fact stayed in chats that were already open.
6. **The interface leaks jargon.** Empty tabs, "Diff", status letters, engine names, and activity
   that disappeared after each reply.

## v2.3 (shipped in v2.3.0)

| Item | What changes for the person |
|---|---|
| Surfaces | A plain chat carries about 6 tools. A linked folder becomes a project with coding tools. A page or app request gets preview tools. Browser, device and research tools join only when the task asks for them, and stay for that chat. |
| Coding tools | Read part of a file, search the folder, change exact lines, run commands for up to 10 minutes, and read long output in pages. |
| Honest results | A command reports how it really ended: finished, failed, timed out, stopped, or too much output. |
| Durable activity | Each turn keeps a record: what it read and ran, files changed, the last check, the plan. It shows again after a reload or restart. A turn cut off by a closed window or app offers Continue. |
| Longer work | Project turns get up to 30 steps, then pause with Keep going. Summaries use the model already loaded and keep your own messages word for word. The computer stays awake while a reply works. |
| Fewer cards | Simple read-only commands run without asking. "Always allow in this folder" remembers an exact command. Cards show the change, not the whole file, and never time out. |
| Memory and projects | Memory saves at once with Undo in ordinary chats. Forgetting takes effect in open chats. Each project gets a short brief (what it is, how to check it, recent chats there). |
| Plain words | Tabs appear only when they have something. "Changes" instead of "Diff". No engine names or status letters by default. |

### How v2.3 was checked

- **Context.** A plain chat now sends 6 tool schemas, about 670 tokens, down from about 3,000.
  Step budgets are 10 for a chat, 16 for making a page or app, and 30 in a project.
- **A real turn on a small machine.** gpt-oss-20b on llama.cpp with an 8K window (the 16 GB tier),
  on a copy of a real v2.2.3 data folder. The request: change a retry limit and run the tests.
  The model listed the folder, read part of a 601-line file, searched it, and changed line 412
  only. The card showed a 1-line diff. `npm test` offered "Always allow in this folder". The
  35-second test streamed progress, the connection stayed open, and the run ended as done
  after 6 steps and 5 tools in 42 seconds.
- **Restart.** The old database gained the runs and command grants tables on first open. After
  a restart the turn's activity (files changed, last check, tools) was still there, and
  "run the tests again" ran `npm test` with no card, because the folder's grant was kept.

## Next

These need the v2.3 run record first.

> **Shipped in v2.7.0 (PRs #76, #78, #79, #81, and #82, plus #84):** Detached server-owned tasks with SSE replay, clean reconnect recovery, and stop-state preservation across reattach, default mid-turn steering (`Enter`) with immediate stale approval/clarification cancellation, durable server-side follow-up queues (`Option+Enter` / `Alt+Enter`) with startup **Held** recovery and idle auto-start, cancel-safe download storage cleanup and waiting-chat model holds, loop and crash guards, disk-backed file undo snapshots, foreground-first idle learning (**Learn from finished tasks when idle** with a **Learned** badge and filter), and queue/memory/Workbench focus restoration, WAI-ARIA folder tree keyboard navigation, 320px and 200% text-scaling reflow across Composer, Workbench, Settings, and Setup, top-aligned empty-chat/Connect-Folder scrolling, Settings radio keyboard navigation, and `forced-colors` support (including progress meters, storage bars, active chats, and menus). Remaining roadmap items below are still open.

> **Shipped in v2.7.1 (PRs #86 and #87):** Draftless speculative decoding (`ngram-mod`) in llama.cpp on Metal, CUDA, and confirmed CPU builds. Replies that repeat long stretches of text already in the chat word for word, such as a changed version of a page the model wrote or a file pasted into the chat, come out several times faster on a GPU and about twice as fast on the CPU; other replies run at about the same speed. The first rewrite of a file read from a linked folder is not faster yet (item 10).

1. **Detached tasks.** Move the agent loop out of the HTTP response into a task runner the server
   owns. A task keeps running with the window closed, approvals survive a restart, and messages sent
   during a task are delivered at the next step. A crash guard stops a task that keeps failing.
   From T3: `RestartContinuation.ts`, `EventStore.ts`, `QueuedRunOrder.ts`.
2. **Checked work and undo.** Find each project's check command once, run it after edits, feed
   failures back with bounded retries, and keep file snapshots on disk for "Undo everything this task did".
3. **Git checkpoints.** Hidden refs through a scratch index, so the person's own git state is never
   touched. From T3: `CheckpointStore.ts`, `GitVcsDriver.ts`, `CheckpointDiffQuery.ts`.
4. **Projects.** A project table, threads grouped by project in the sidebar, project notes, and new
   chats in a project that start with its folder.
5. **The learning loop.** After a task, at idle, review a short digest of what happened (failed then
   fixed, corrections, repeated steps) and save notes and skills as validated JSON. Each saved item
   keeps where it came from. Skills unused for 14 days go stale, and after 30 days they are archived.
   The best matching skill is preloaded into the task. "Remember how to do this" replaces "Save as workflow".
   From Hermes: `background_review.py`, `review_idle_queue.py`, the curator, and the SKILL.md sections
   (When to use, Procedure, Pitfalls, Verification).
6. **Constrained output.** JSON schema constraints where llama.cpp supports them, starting with the
   harness's own structured asks.
7. **Context sized by model.** Size the window by model and free memory, with the RAM tier as a ceiling.
8. **Research surface.** A sources row, parallel reading helpers, and long answers as a document.
9. **Scheduled tasks.** "Do this every morning", after detached tasks and skills exist. From T3: `Schedule.ts`.
10. **Faster linked-folder rewrites.** A read result reaches the model as JSON, with each line
   numbered and every newline and quote escaped, so the file never appears word for word in the
   chat and speculative decoding has nothing to copy when the model writes it back. Show read
   results so the plain text appears once, then check tool-call reliability across the catalog
   before shipping it.

## Deliberately not planned

- A terminal, file tree or git panel by default. They work against "minimal technical knowledge".
- Tool marketplaces, and a form for adding MCP servers by hand. Every external tool costs context a
  small model does not have. Cloudless does use the connections (MCP servers) other AI apps on the
  computer already set up: local programs only, tools only. A connection's tools join a turn only
  when the turn picks it, under a fixed share of the context window, and the first use asks once.
- Model-driven skill merging, micro-compaction and context-pressure warnings from Hermes. They cost
  many model calls, break the prompt cache, or make small models give up early.
- Worktrees and multi-agent workflows from T3. One local inference slot runs one task at a time.
