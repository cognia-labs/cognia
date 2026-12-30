---
title: "0286 — One account pays for a turn, and every part names it"
description: "Each provider has one current account. The account and the payer of a turn are resolved once and used for display, limits, approval, sending and booking. A reading belongs to one account and never costs money or changes the selection. Switching happens only at send time, inside a group the user ordered, between accounts with the same payer."
---

# ADR 0286 — One account pays for a turn, and every part names it

**Status:** Accepted. The safety fixes are in; the rest follows in batches.
**Date:** 2026-12-30
**Extends:** [ADR-0025](./0025-unified-subscription-module) (subscription vaults), [ADR-0028](./0028-per-session-claude-isolation) (account precedence), [ADR-0188](./0188-a-routed-turn-spends-only-what-its-ledger-reserved) (cost ledger)
**Related:** [ADR-0216](./0216-each-agent-configuration-keeps-its-own-state) (agent logins), [ADR-0243](./0243-a-run-acts-for-someone-and-says-who) (acting identity)

## Context

A provider can hold several accounts: plans, API keys and logins that belong to another tool. Cognia answered "which account pays for this turn?" in more than one place, and the answers differed.

- **Two pointers.** A provider had an active account and a default account. Clearing the active one was shown as deactivating it, but the default, a character or a conversation could still select it.
- **Two resolvers.** The chat header, the plan-usage guard and the send each worked out the account in their own way. The guard could check one account while the turn ran on another.
- **Readings without an owner.** A usage reading with no account was used for whichever account was asked about. A spent account let turns through, and a nearly unused one was refused.
- **Reading had side effects.** Asking for free usage data could run the model, and a failed query could change the selected account, even from a plan to a key billed per use.
- **Spend had no payer.** The ledger did not say which account paid or whether the amount was real money or the list-price value of plan usage.

## Decision

1. **One current account per provider.** The separate default goes away. Where the two differed, the default becomes the current account, because it is the one sends already used.
2. **One resolution per turn.** The order is conversation, character, current account. The result carries the account, the payer and the reason. Display, limits, approval, sending and booking read that result; none of them resolves again. It is resolved after routing, for the target that will really run.
3. **The payer is explicit.** A turn is paid by a plan, by a key billed per use, or outside Cognia. An official agent that runs on an account Cognia holds counts as Cognia plan usage. An agent on its own login is outside. The ledger stores the account and the payer. Plan usage is valued at list price and shown apart from money actually spent.
4. **A USD limit covers every request Cognia pays for.** That includes plan usage at list price, team members, fallbacks and clients of the local gateway. A fallback over its limit is skipped, and the user is asked once when all of them are over. Work with nobody present finishes the current turn, stops and notifies.
5. **A reading belongs to one account.** It is stored for that account and profile, with the time it was observed. Reading never runs the model unless the user turned active probing on, and it never changes a selection. An account without a reading is allowed and shown as unknown, not as zero.
6. **Switching is a decision of the send.** It happens before a turn, on an explicit answer that the plan is used up, and only to an account in a group the user ordered. All accounts of a group have the same payer. The group is empty until the user fills it, and chat and gateway share it. Adding a Claude account asks the user to accept the risk to that account.
7. **Paid extra usage is asked for.** When the group has nothing left, the user is asked the first time a turn would use paid extra usage. The answer lasts until that window resets.
8. **A paused account is out everywhere.** Its bindings stay, so it can be resumed. Until then a turn bound to it says so and does not move to another account.
9. **Claude has several ways to sign in.** Claude Code signing in by itself comes first and leaves no token in Cognia. The existing ways stay, and a setup token can be pasted. The risk of using a stored credential is confirmed once per account.
10. **Removal is local unless asked.** The dialog lists what refers to the account and preselects no replacement. Signing out at the provider is a separate choice with a visible result. External agents are unbound and never moved to another account. Deleting a local profile starts at once and offers no undo.
11. **A backup belongs to one profile.** Export, import, upload and restore are pinned to the profile they started in and stop after a switch. Logins whose refresh token rotates are left out, because a second copy would end the first. Keys, setup tokens, presets and the account list are included.
12. **A Claude gateway is optional and narrow.** It is off by default and serves only a genuine Claude Code on the same machine. In-app turns do not use it.

Cognia does not make another client look like Claude Code, does not sign in with browser session cookies, and does not share or resell accounts.

## Consequences

- A turn can say which account pays and why it was chosen. The header switcher and the usage details of a message show the same answer.
- Users who relied on automatic switching must fill a group first. Until then a used-up plan stops the turn with a reason.
- Limits can be reached earlier than before, because plan usage, members and gateway clients count.
- Usage from before this change has no account. It stays in totals and appears as unattributed.
- Codex and Claude OAuth logins need a new sign-in after a restore on another machine.
- Usage readings taken from response headers without an account are no longer used. The rate-limit event of a run, which knows its account, replaces them.

## Considered options

- **Keep both pointers and make every reader check both.** Rejected: every new entry point would have to repeat the rule, which is how the answers came to differ.
- **Refuse a turn when usage is unknown.** Rejected: many providers never report it, so their accounts could not be used at all.
- **Switch as soon as a reading shows 100%.** Rejected: readings can be late or cover another window. Only the provider's answer to a real request is certain.
- **Send in-app Claude turns through the gateway too.** Rejected: it adds a failure point and a second identity for turns that already work directly.
- **Remove every Claude sign-in that stores a credential.** Rejected: people rely on it. The risk is stated and confirmed instead.
