---
title: "0290 — A call talks, and tasks do the work"
description: "A live voice model looks things up by itself and hands everything else over. What it hands over is a board task with its own conversation, so it can be followed, told more and stopped, and it outlives the call. The word stop is handled by the app. Some approvals can be spoken, others need a click. Whatever goes back to the voice provider passes one check."
---

# ADR 0290 — A call talks, and tasks do the work

**Status:** Accepted. Built: calls, their tasks, the work on the desktop, and handing over from a provider without tools. `docs/plans/2026-12-31-live-voice-agent.md` is the plan.
**Date:** 2026-12-31
**Amends:** [ADR-0288](./0288-a-person-accepts-the-attempt-they-saw) (§11 and §13, what counts as a person's start)
**Related:** [ADR-0075](./0075-voice-tts-subsystem) (voice), [ADR-0204](./0204-a-project-coordinator-runs-threads-in-the-background) (where a thread runs), [ADR-0224](./0224-an-always-on-host-is-a-peer-the-user-brings) (unattended runs), [ADR-0273](./0273-the-desktop-pet-is-an-agent-you-talk-to-in-one-conversation) (§11, a call from the pet card)

## Context

In a live voice call the model talks with the person in real time. It can also use tools and hand a task to the chat assistant. A review of the calls found that talking works, and that acting does not work reliably:

- **Handed-over work goes through the message box of the chat.** A draft that the person was writing can be sent along. Two tasks share one conversation, so the wrong one is shown as running and the wrong one is stopped.
- **The offered tools are not the tools that can run.** The list came from all plugins, without the limits of the agent. A tool of a plugin needs a runtime that only a chat turn has, so many calls were refused after the person had approved them.
- **"Stop" means several things.** It can mean the voice, the task or the click that is about to happen. The model decides which one, and it is the slowest and least certain part.
- **Results and errors reach the provider by several ways.** Only some of them were checked for personal data.

One model could also do all of it in one conversation. In a public benchmark of voice control of a desktop ([DuplexCUA-Bench](https://arxiv.org/abs/2612.32416)), the best general voice model completed 48 % of the macOS tasks, and 4 of the 10 tasks in which it was told to stop.

## Decision

1. **The voice model looks up and hands over.** By itself it uses only tools that read and that ask nobody first, and only where the conversation runs on this computer and within the limits of its agent. The limits are checked again at each call. Besides these it has the tools that control tasks. Files, commands, messages and the desktop are the work of a task.
2. **A task from a call is a board task** ([ADR-0288](./0288-a-person-accepts-the-attempt-they-saw)). It has its own conversation and its own run, and it names the conversation of the call as the one that started it. Nothing passes through the message box, and no new kind of task record is added.
   - The spoken request is the person's start. It begins without another question, because a risky step is approved in the task.
   - The model can start a task, list and read the tasks of this conversation, add to one and stop one. A task has a short title and a number. When a request fits more than one task, the model asks.
   - "Stopped" is said after the run has ended, not when the request was sent.
3. **The task follows the chat it came from.** It uses the agent and the model of that chat. An agent the person named and that is not available is reported, never replaced. Desktop tasks may have a model of their own in the settings. The place follows the workspace's setting for threads, and a folder that is gone stops the start. A call that starts on the welcome gets its conversation with the first task or at the end, with the agent, model, permissions and place that were picked there.
   - An external agent runs with what the chat gives it too: its permission mode, instructions, tools and environment. A question that only a person at the chat can answer is declined, and the task says that it was asked.
   - A task has one agent and one folder of the workspace. A chat in which several people or agents answer, a folder outside the workspace, and a branch that was picked and is not checked out yet are refused with the reason.
4. **The task gets what was said, not the whole call.** It receives the task as the model wrote it, the last few spoken turns and a link to the conversation. All of it passes the privacy check first.
5. **The app handles "stop", not the model.** A lone "stop" silences the voice at once and pauses desktop work. Other tasks go on unless the person names them. The button does the same. A desktop step that a task asks for shortly after is held back as well, because the request may have been on its way.
6. **Some approvals can be spoken.**

   | Can be spoken                                              | Needs a click                          |
   | ---------------------------------------------------------- | -------------------------------------- |
   | Edits of files in the workspace                            | Sending anything to other people       |
   | Reading a web page                                         | Deleting                               |
   | A command that looks at, tests, checks or commits the work | Paying                                 |
   | An ordinary click inside the window that the person chose  | Pushing code, reading a secret         |

   The commands are a closed list on top of the existing check, whose "low risk" also covers what runs any code or cannot be undone. A command the list does not know needs a click.

   A spoken yes counts only when exactly one approval is open, its content was read out or shown, and the voice has stopped playing. The yes has to follow the name of the control. A control without a readable name, one whose name says that it sends, deletes, pays or agrees to something, and one that shares its name with another always need a click. So do names in a script the word lists do not cover.

   The desktop asks about every step that does something in the window, because only it knows which control is meant. The chat does not ask about the same step again. Reading the window asks nobody.
7. **A desktop task gets one window, and the person can take the desktop back at any time.**
   - The person picks the window on the call. The task's conversation keeps it, and the desktop refuses every call that reaches out of it: another window, another application, the whole screen, a key that switches applications. A window that is gone stops the work. Another one never takes its place by itself. When the person continues such a task, they choose another one.
   - One such task works at a time, because there is one mouse. A second is refused with the name of the first. The agents a task hands parts to get no desktop, and neither do the workflows it starts.
   - Moving the mouse or pressing Esc twice ends the run at once and pauses the task. When its agent has not stopped yet, the task is shown as stopping and is paused as soon as it has. The mouse counts from the first step the task takes with its own hands, and not while the person is asked something, because the hand is then on its way to the answer.
   - "Go on" looks at the window again before the next step. The person may have worked there since.
   - A step whose effect nobody saw is not reported as done. A task that used the desktop asks the person to look at the result.
   - An external agent and an agent without Computer Use cannot take a desktop task, and neither can an agent whose desktop is another computer. The call gives the reason.
8. **A result is told once.** One sentence is spoken when nobody is speaking, and the full text is on the task's card. After the call a system notification tells it. An announcement that was interrupted is not repeated. A result the call did not get to tell is notified when the person hangs up.
9. **Hanging up stops no task.** A task that a restart of the app cut off is marked as interrupted and is never sent again by itself.
10. **There is one way out to the provider.** The result of a tool, the state of a task and an error all pass the same check. It reads the output as a whole, with the names of its fields, because a secret may be spread over several values. It redacts personal data and secrets or withholds the text, leaves out images and other bytes, and cuts what is too long. What the person typed and the check refused is reported to them. Nothing else is sent in its place.
11. **What a provider cannot do is filled in, not pretended.** A provider that takes no tools can still hand over work: a small model reads the transcript and tells a question, a new task, an addition and a stop apart. A call from the pet card has the same abilities with a smaller view.
    - The small model names the tools and the app runs them, with the same checks as for a voice model that calls them itself. When it is not clear what is wanted, it asks, and nothing is started. One hand-over starts, changes or stops something once. What the ones before it did stands in the transcript, so that nothing said once is done twice.
    - GPT-Live is the first such provider. It also hears and speaks at once and has no turns, so the app finds the turns itself, from the pauses. It cannot be held to talk, and how to interrupt it is no setting.

## Considered options

- **Keep the message box and guard the draft.** Two tasks would still share one conversation, its history and its stop button.
- **Start child runs without a board task.** Progress, stopping, adding, retrying and recovery would have to be built a second time for calls.
- **Let the voice model use every tool.** It would hold the call while a command runs, and one conversation would mix talking with long work. Tools with an effect also need a runtime that a call does not have.
- **Ask before each task.** The person has just asked for it. The question would come before every request, and the risky step inside the task is asked about anyway.
- **Let the model decide what "stop" means.** The answer comes after a round trip to the provider, while the click it should prevent takes milliseconds.
- **Send the screen as a continuous picture.** It needs a permission of its own and gives the voice model work that a task does better. It can be added later.

## Consequences

- Tasks from calls appear on the task board, with the agent of the chat. They follow its rules for results: read-only work passes, and changed files are shown to the person for acceptance.
- A voice model sees fewer tools than before. Tools that write were offered and are now only used inside tasks.
- A conversation that runs in a sandbox, over SSH or on another computer offers no direct lookups in a call.
- A task from a call starts on this computer. A conversation on another computer or in an SSH folder, and a call in a browser or on a phone, start none, and the call says why.
- The call belongs to the window and not to a message box. It goes on while the person opens another conversation or page.
- A short question that needs a tool with an effect takes longer, because a task has to start first.
- Work that needs two windows takes two tasks, one after the other.
- Desktop tasks need the system permission to watch the input, because without it nobody could take the desktop back. The window picker says what is missing before a task starts.
- The board has to say that a task came from a call, and a task has to be able to carry the model of the chat.
