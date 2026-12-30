---
title: "0287 — One GitHub user is one connection, with a key for each owner"
description: "A GitHub personal access token is verified before anything is stored, and the account is the GitHub user it belongs to. One connection may hold several tokens, each marked with the owner whose repositories it reaches; the Host picks one by repository owner. A token GitHub refuses is out of use until a person restores it, and a rate limit pauses every API request of that user. An installation of a GitHub App is a connection too: its private key stays with the Host, which exchanges it for a token that fits each request."
---

# ADR 0287 — One GitHub user is one connection, with a key for each owner

**Status:** Accepted. Personal access tokens and GitHub App accounts are both on connections.
**Date:** 2026-12-30
**Amends:** [ADR-0246](./0246-a-business-plugin-reaches-a-service-through-a-granted-connection) (one credential lineage per identity; what `needs-reauth` ends)
**Related:** [ADR-0026](./0026-plugin-extension-point-expansion) (integrations), [ADR-0176](./0176-every-clone-shares-one-object-cache) (GitHub Enterprise hosts), [ADR-0243](./0243-a-run-acts-for-someone-and-says-who) (acting identity)

## Context

GitHub accounts still used the session store that came before ADR-0246. A review of the login found four faults in it, and one in the App path:

- **A failed login was kept.** The token was stored first and checked afterwards. A refused token stayed in the secret store, and after a few tries there were several that no account named and nothing could remove.
- **The typed label was the identity.** One GitHub user could be two accounts. The Issues page compared the same label with GitHub logins to decide what is "mine".
- **A refused token stayed usable.** A 401 marked the account `degraded`, and only `revoked` was excluded where a credential was chosen. GitHub answers repeated bad logins by refusing good ones too, so trying again could lock the person out.
- **The kind of credential was unknown.** The health check asked an App endpoint first and a user endpoint second to find out.
- **An App token was not narrowed.** Every exchange returned a token for all repositories and permissions of the installation.

ADR-0246 already verifies an identity before it stores a credential, but it keeps one credential per identity. GitHub's fine-grained tokens each cover one resource owner, so a person who works in two organizations needs two of them.

## Decision

1. **Nothing is stored before GitHub has answered.** One `GET /user` with the new token decides. A refusal, another person's token or no network stores nothing, and the form says which it was. Submitting twice sends one request.
2. **The account is the GitHub user.** The identity is the deployment and GitHub's numeric user id. The login is a label that follows a rename. The label a person types is only a display name.
3. **A connection may hold several keys.** Each key states its reach: the person's own repositories, one organization, or everything the person can reach (a classic token). GitHub does not say which owner a fine-grained token belongs to, so the person states it. Another token for the same owner replaces the first one. All keys share one stored record and one compare-and-swap, so the rules of ADR-0246 §5 hold for the connection as before.
4. **The Host picks the key by repository owner.** A key for that owner comes first, then one that reaches everything.
   - A read with no matching key may borrow another valid key of the same connection, once. Fine-grained tokens can read any public repository.
   - A write with no matching key is refused before it is sent, and says which owner is missing.
   - When the matching key was refused by GitHub, neither reads nor writes move to another key.
5. **A 401 ends a key at once.** Only that key, only if it was not replaced meanwhile, and nothing tries it again. A person restores it with a new token or by asking for a check. The connection needs a new sign-in when no key is left.
6. **A refused key pauses, it does not clean up.** Subscriptions, webhook addresses, Bots, queued work and mirrored data stay and go on once the key is replaced. Disconnecting and removing the account clean up as ADR-0246 §10 says.
7. **A rate limit belongs to the user.** GitHub counts all personal tokens of one user together. The wait is stored on the connection, so every window and a restart respect it, and every API request of that user waits. A 403 about one repository is not a rate limit and does not change the account. Cloning and pushing with Git do not wait, but they never use a refused key.
8. **No silent change of person.** When a GitHub account is connected and cannot be used, the `gh` command line's login is not used instead. It is used only when no GitHub account was ever connected for that deployment.
9. **Reading comes with the connection, writing is separate.** Connecting grants the plugin its read operations. Writing and the operations that cannot be undone are granted by a person, and each write still goes through its own approval. The grant covers the account, so a key added later works under it.
10. **Existing accounts are checked once.** After the upgrade the Host asks GitHub once per stored token, one after another. Until then the account is not used. A refused token waits for a person. Without network the check waits for the next start.
    - Accounts of the same user point at one connection that holds all their tokens, and are shown as one account. Their rows stay, so Bots, workflows, subscriptions and webhook addresses go on without being rewritten.
    - They keep the read and write access they had. Their fine-grained tokens have no stated owner and are used for any owner until the person states it.
11. **Leftover secrets are shown, not deleted.** The desktop's secret store is shared by all local Cognia profiles. The Host lists the names of GitHub secrets that no profile uses, and a person clears them.
12. **An installation of a GitHub App is a connection.** Its identity is the deployment, the App and GitHub's installation number, and its only key is the App's private key. GitHub's own download format works as well as PKCS#8.
    - The key signs for short-lived tokens and is never handed out itself. Without the Host's exchange there is no credential.
    - It belongs to no person, so a run needs nobody's admission to use it. It is not a bot identity in the sense of ADR-0246 either, so no standing grant lets it write without a person.
    - Before anything is stored, one published request for the installation confirms the key. Reading comes with the connection and writing is granted separately, as for a person.
13. **An App token fits its request.** Each exchange names the repository and only the permissions the request needs, and a token is reused only for that.
    - What the request needs follows from its address. An address the Host does not know gets everything the installation was granted, at the level of the request: read for a read.
    - For another owner's repository, a read gets a token without any repository, which sees what is public. A write is refused before it is sent.
    - When GitHub refuses the narrow exchange, the Host asks again what the installation has. After that a read may go out without naming the repository, which covers a renamed one. A write is refused.
    - A 403 that names a missing permission the installation has widens that one request once. A read never becomes a write.
    - While GitHub asks to wait, no new token is asked for. Git may go on with one that is already there.
14. **A temporary token is replaced once, a key is not tried again.** A token that gets a 401 is exchanged for a new one, once for all requests that shared it. When the new one is refused too, the key is out of use as in decision 5. GitHub's refusal of the key itself counts at once. When GitHub says that the time is wrong, the Host corrects it with GitHub's clock and refuses nothing. If that clock cannot be read, the Host signs in at most once a minute.
15. **The key belongs to the App.** A key refused for one installation is refused for every installation here that has the same one, and a new key serves all of them.
16. **Earlier App accounts move without a question to GitHub.** They always said which installation they are. They keep their name, their access, their webhook, the backup that uses them and the bot user they write as. An account whose key is missing or unreadable waits for a person. A key that GitHub had refused is not made good again by the move.
17. **The Host checks the installation, not the plugin.** One published request says whether it exists, is suspended and lacks a permission the integration asks for. Each hour of use brings the same answer, which also ends a suspension whose event never arrived. A suspended installation keeps its queued work; a removed one does not come back.

## Considered options

- **Repair the old session store.** Smaller at first, but identity, refusal and revision rules would exist twice.
- **One connection per token.** It keeps one credential per identity by giving up the identity: the same person would again be several accounts, and rate limits could not be shared.
- **Merge the rows of old accounts.** Workflow definitions and deployed versions name an account id, and two accounts can have two webhook addresses. Rewriting them during an upgrade risks more than showing them as one.
- **Let the integration choose how narrow an App token is.** Every plugin would have to know GitHub's permission table, and one that asks for nothing would get everything. The Host reads it from the request instead.
- **Ask GitHub which owner a token has.** No published API returns it, and guessing from the repositories a token can see is wrong for public ones.

## Consequences

- A GitHub login leaves either a working connection or nothing.
- Everything that calls GitHub with a connected account goes through one place that picks the key, respects the wait and records a refusal.
- `needs-reauth` no longer means that local data is purged for connections with keys. For all other connections it does, as before.
- A plugin sees no tokens and no owners. It needs no new manifest entry and no new SDK.
- The Host holds a table of GitHub addresses and the permissions they need. A gap in it costs one refused request, not access.
- Signing in through GitHub's OAuth device flow is on connections as well. It stays switched off.
