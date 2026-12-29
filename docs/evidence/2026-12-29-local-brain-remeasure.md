# Evidence ledger: Local brain re-measured on the on-disk store

- Status: verifying
- Lane: standard
- Created: 2026-12-29
- Updated: 2026-12-29
- Related: ADR-0250 §2 (`docs/content/docs/en/adr/0250-the-runtime-is-a-headless-kernel-the-desktop-embeds.md`), spike S1 (`docs/evidence/2026-11-01-convergence-local-brain-spike.md`), on-disk store `lib/db/sqlite-indexeddb`. The bench is on the local branch `spike/local-brain-remeasure`.

## Original request

> 清理主机遗留数据表，重新测量桌面存储

The second half repeats the startup, memory and storage measurements of spike S1. S1 rejected a local brain for the desktop on startup and memory, with a store that was held in memory. The host has kept its data on disk since 2026-12-21 (ef43744ea7). This is a measurement. No desktop data moved.

## Method

- **Datasets.** R and H as S1 fixed them, rebuilt from the row counts and sizes in its ledger with synthetic content. R has about 38,000 rows, 37 MB of inline values and 3,657 blobs of 166 MB. H adds 2,000 sessions and 200,000 messages, about 300 MB.
- **Today's desktop.** The app's own database code on IndexedDB in Playwright WebKit 2388, a page with nothing but that code. One persistent profile per dataset, a new browser process for every cold run.
- **Local brain.** The real brain bundle under a real `cognia-server` (debug build of this change), a fresh server and a cloned data directory for every start. Times count from the brain's process start.
- **Added start.** As in S1: brain start to the first answered `session_list` RPC, minus the time at which today's desktop has its list. This is an upper bound, because a real app would start the brain while the window loads.
- **Machine.** Apple M4 Pro, 48 GB, macOS 26.5, Node 26.15. Other work kept the load average between 6 and 22, and the disk was nearly full.

## Results against the S1 ranges

### Start and memory

| Measure                         | S1 range    | S1 result (2026-11-01) | Now                             | Verdict |
| ------------------------------- | ----------- | ---------------------- | ------------------------------- | ------- |
| R, added start p50              | ≤ +800 ms   | about +3.0 s           | **+965 ms** (1,248 − 283)       | missed  |
| R, added start p95              | ≤ +1,500 ms | about +3.2 s           | at most +1,168 ms (1,429 − 261) | met     |
| H, added start p95              | ≤ +2,500 ms | about +37 s            | at most +1,055 ms (1,909 − 854) | met     |
| R, brain memory after 60 s idle | ≤ 400 MB    | 883 MB                 | 277 and 309 MB                  | met     |
| H, brain memory after 60 s idle | ≤ 800 MB    | 3,840 MB               | 261 and 355 MB                  | met     |
| R, peak memory during boot      | ≤ 600 MB    | not reported           | p50 491, max 528 MB             | met     |
| H, peak memory during boot      | ≤ 1,200 MB  | 1,940–3,556 MB         | p50 519, max 556 MB             | met     |

- Host starts: 10 for each dataset. R answered its first list at 1,248 / 1,429 ms (p50 / p95), H at 1,727 / 1,909 ms, an empty store at 843 / 999 ms (6 starts).
- Desktop cold starts: R showed its list at p50 283 ms (8 runs, 261–535), H at p50 954 ms (6 runs, 854–1,342). S1 measured 5.6–6.8 s for H. The session list has been reworked since.
- "At most" subtracts the fastest desktop run, which favours the desktop.
- Idle memory is from two starts each without any request before the wait. An empty store took 288 and 333 MB. After 660 RPC calls the brain settled at 434 MB (R) and 553 MB (H). `cognia-server` itself holds 94–137 MB.

### Where the start goes (R, median of 6 starts under a load of 15)

| Step                                          | At       | Took       |
| --------------------------------------------- | -------- | ---------- |
| Modules loaded, account and store opened      | 337 ms   | 337 ms     |
| Bridge connected                              | 450 ms   | 113 ms     |
| Three earlier runtimes started                | 594 ms   | 144 ms     |
| `desktop-message-source` started, list served | 1,130 ms | **536 ms** |
| All runtimes started                          | 3,640 ms | 2,510 ms   |

A CPU profile of the 536 ms step shows module loading: resolving, opening, reading and compiling files. The bundle has 4,685 chunk files, and this step imports the message, write and orchestration sources with everything they reach. The store takes no visible part of it.

### Storage (20 warm-up and 200 timed calls, 40 for the heavy list; p50 / p95)

| Operation        | Desktop IndexedDB, R | Desktop IndexedDB, H | Brain through the host RPC, R | Brain through the host RPC, H | Range, client p95 |
| ---------------- | -------------------- | -------------------- | ----------------------------- | ----------------------------- | ----------------- |
| Session list     | 9 / 12 ms            | 497 / 527 ms         | 9.4 / 11.6 ms                 | 15.3 / 17.8 ms                | ≤ 100 / ≤ 150 ms  |
| Open a session   | 1 / 2 ms             | 11 / 18 ms           | 1.7 / 2.3 ms                  | 18.3 / 25.5 ms                | ≤ 100 / ≤ 150 ms  |
| Append a message | 14 / 23 ms           | 15 / 24 ms           | 2.6 / 4.0 ms                  | 1.8 / 2.8 ms                  | ≤ 80 ms           |

The RPC list returns one page of 50, while the desktop reads every row, so the H list is not like for like. S1 had the same difference.

Inside the brain process, p95:

| Operation        | S1 range | R (4 runs) | H (7 runs)  |
| ---------------- | -------- | ---------- | ----------- |
| List, every row  | ≤ 50 ms  | 0.9–7.0 ms | 39–192 ms   |
| Open a session   | ≤ 50 ms  | 0.2–9.5 ms | 1.7–17.3 ms |
| Append a message | ≤ 30 ms  | 2.3–40 ms  | 3.2–17.4 ms |
| Appends a second | ≥ 100    | 48–494     | see below   |

- The spread is wide because other work shared the machine. The heavy list met its range in two runs (39 and 48 ms) and missed it in five; the slowest ran at a load of 21. S1 had 46–55 ms.
- One R run missed both append ranges (40 ms p95, 48 a second) at a load of 21. The other three met them.
- On H, every first run on a fresh APFS clone had one commit of 2.3–5.2 s, which pulled the rate down to 29–68 a second. A profile puts it inside SQLite's `COMMIT`. The second and third run on the same file had no such commit (max 26 ms) and reached 292 and 371 a second. So the pause comes from the first write back into a fresh copy, not from daily use.

### Values that are not JSON

One row with 17 kinds of value was written, the process ended, and a new process read it back: dates, typed arrays, buffers, a view with an offset, a map, a set, a regular expression, a bigint, blobs, a file with its name and date, nested blobs, `undefined`, `NaN` and `Infinity`. **All 17 came back equal.** S1 lost 12 of 14.

## Knowledge

| ID  | Statement                                                                                                                                    | State        | Basis                                                  | Depends on |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------ | ------------------------------------------------------ | ---------- |
| O1  | The on-disk store removed the restore on boot. Opening it takes about 0.1 s on both datasets, and idle memory no longer grows with the data. | Verified     | 2026-12-29, step times and idle memory above           | -          |
| O2  | Every startup and memory range is met except the median added start on R, which is 165 ms over.                                              | Verified     | 2026-12-29, 10 host starts and 8 desktop starts        | O1         |
| O3  | About half of the time to the first answer is module loading in one runtime, `desktop-message-source`.                                       | Verified     | 2026-12-29, step times of 6 starts and one CPU profile | -          |
| O4  | Values that are not JSON survive a restart of the host.                                                                                      | Verified     | 2026-12-29, 17 of 17 kinds                             | -          |
| H1  | Loading fewer or larger files in that step brings the median inside the range.                                                               | Hypothesized | Needs a cut of 165 ms out of 536 ms                    | O3         |
| G1  | Know whether the desktop could move to a local brain on this store.                                                                          | Agreed       | User request, 2026-12-29                               | -          |

## Problem frame

ADR-0250 §2 reopens the local brain when an on-disk store meets the S1 startup and memory ranges on both datasets and values that are not JSON survive (G1). The second condition holds (O4). The first misses one figure (O2), and the cause is known (O3).

## Complexity profile

| Dimension    | Rating | Why / what would resolve it                     |
| ------------ | ------ | ----------------------------------------------- |
| scale        | low    | Two datasets, one machine                       |
| technical    | medium | Real host and WebKit, compared across processes |
| coupling     | low    | No product code changed for the measurement     |
| requirement  | low    | S1 fixed the ranges                             |
| verification | medium | Background load on the machine                  |
| risk         | low    | Synthetic data in directories of its own        |

## Risks

| ID  | Risk (impact)                                                | Severity | Source | Claim                                        | Refuted by                                        |
| --- | ------------------------------------------------------------ | -------- | ------ | -------------------------------------------- | ------------------------------------------------- |
| R1  | Background load decides a verdict that is close to its limit | medium   | O2     | The missed median is a property of the brain | A quiet run inside +800 ms with the same bundle   |
| R2  | The bench measures something other than the product          | medium   | G1     | Both sides run the app's own database code   | A figure of the same step that differs in the app |

## Verification obligations

| ID  | Risk | Method                                             | Independence | Evidence                                                   | Coverage                                        | Status  |
| --- | ---- | -------------------------------------------------- | ------------ | ---------------------------------------------------------- | ----------------------------------------------- | ------- |
| V1  | R2   | Real `cognia-server` and brain bundle, real RPC    | real-env     | Tables above                                               | Debug server build, no sidecar, loopback client | passed  |
| V2  | R1   | Split the start into steps and profile the longest | tool         | 536 of 1,130 ms in one step, module loading in the profile | R only                                          | passed  |
| V3  | R2   | Repeat in the Tauri window with the release build  | real-env     | Not run                                                    | WebKit of the OS, whole app start               | planned |

## Decisions

| ID  | Date       | Decision                                                                                                                                       | Action   | Based on   | Reversal trigger                                         |
| --- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------- | -------------------------------------------------------- |
| D1  | 2026-12-29 | Keep the desktop's kernel in the window for now. The condition in ADR-0250 §2 is not fully met: the median added start on R is over its range. | diagnose | O2, O3, O4 | A re-measurement that has R inside +800 ms at the median |

## Residual risks

| ID  | Residual                                                                                                   | From   | Why still open                                                     | Next action                                                           | Status |
| --- | ---------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------ | --------------------------------------------------------------------- | ------ |
| X1  | The median added start on R                                                                                | O2, H1 | No fix was tried                                                   | Shorten the module loading of `desktop-message-source`, measure again | open   |
| X2  | The rest of what a local brain needs: moving the data, two windows on one turn, a crash during an approval | G1     | S1 measured them on the old store. This round did not repeat them. | Repeat S1's questions 3 to 5 if the move becomes a project            | open   |
| X3  | The Tauri window and a release build                                                                       | V3     | Opening the app would have taken over the desktop                  | Measure in the real shell before any decision to move                 | open   |

## Outcome

| ID  | Signal                                              | How / when measured      | Result                                                    | Status |
| --- | --------------------------------------------------- | ------------------------ | --------------------------------------------------------- | ------ |
| M1  | A clear answer against the ranges that S1 had fixed | Tables above, 2026-12-29 | One of seven start and memory figures missed, cause found | met    |
