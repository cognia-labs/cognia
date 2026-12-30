---
"cognia-next": minor
---

GitHub sign-in checks a token before keeping anything and recognises the person behind it, so a refused token leaves nothing behind and one GitHub user is one account. An account can hold a token for each organization, and each write uses the token of the repository's owner. A refused token stops being used at once until a person replaces it, and a limit from GitHub holds requests in every window. Accounts from earlier versions are checked once after the update; credentials that no account uses can be cleared.
