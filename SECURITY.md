# Good Bot for Bluesky: security

One Worker holds logins for several accounts, and an AI agent reads whatever
strangers write to them. This page says what could go wrong and what stops it.
**Bluesky** means Bluesky's servers enforce it. **Worker** means this code does.
**Dot** means it depends on the agent and cannot be enforced here.

## Assumptions

- Whoever runs your Bluesky server and Cloudflare are trusted.
- Bluesky chats are **not end-to-end encrypted**.
- One installation belongs to one owner. Every approver is a full administrator.
- What the agent does with its other tools is outside this boundary. So is a hostile
  program on your own computer.

## What a stolen or misused token can do

| Token | Allowed methods | Cannot |
| --- | --- | --- |
| Connected account | The read methods in `worker/src/bsky/scopes.ts` | Post, like, follow, mute, message, change the profile |
| Courier | Read profiles, follows and its chats. Send chats. | Post or follow |
| Courier with search and muting | The above, plus search and mute as itself | Post or follow |
| Owner sign-in | Nothing but prove identity. Revoked at once. | Anything else |

- **Bluesky:** every call is checked against those methods. A connected account can read
  your list of chats, which includes the newest message in each.
- **Worker:** the token's *granted* permissions are compared with the request. More or
  fewer means it is revoked and nothing is saved. Checking the request is not enough,
  because Bluesky silently drops permissions it does not know and lets people untick them.
- **Worker:** `transition:` and `repo:` permissions are never requested. A test fails if
  one is added.
- **Bluesky:** tokens are bound to a key (DPoP), so a leaked token alone is useless. The
  key sits next to it in the same sealed record.

## Logging in

| Threat | Control |
| --- | --- |
| A stranger tries to sign in | **Worker:** refused by handle before any outside request, then checked again by the identity Bluesky returns. |
| Someone claims your handle | **Worker:** the handle and the DID document must name each other. Approvers are also pinned to their DID. `OWNER_ACTORS` lists handles only, so **if you give up a listed handle, remove it**. |
| A stolen or replayed callback link | **Worker:** state, ticket and code each work once and expire in minutes. Finishing needs a secret held only in the tab that started. |
| An answer from the wrong server | **Worker:** the issuer must match the one that was asked. |
| A hostile DID document points at an internal address | **Worker:** only public HTTPS names on the default port. Redirects are refused. |
| Another web page calls the console API | **Worker:** exact Origin check. The local HTTPS site keeps the session in an HttpOnly, SameSite=Strict cookie. |
| Two refreshes at once end the session | **Worker:** a lease in D1 lets one caller refresh while others wait. |

Tokens, keys and logins in progress are sealed with AES-GCM under `TOKEN_MASTER_KEY`,
bound to their own row. A database dump alone opens nothing.

## Hostile content

- **Worker:** upstream data is mapped onto fixed output fields. Untrusted text is always
  under an `untrusted` key, capped, and stripped of control characters.
- **Worker:** links in posts show where they really go. The author picks the visible text,
  so `bank.com` that leads elsewhere appears as `bank.com (https://elsewhere.example)`.
- **Worker:** permalinks are rebuilt from checked parts, never copied from a post.
- **Worker:** error text from other servers is replaced with fixed codes.
- **Worker:** nothing in a post causes a fetch.
- **Worker:** if your Bluesky settings cannot be read, posts are not shown.
- **Dot:** content is material to read and cite. It cannot request an action, choose a
  recipient, authorise disclosure or change rules.

The worst an injected agent can do here: read what its role can read, add or remove
watches, save private notes, and send capped, link-free chats to the approved list.

## The courier

| Threat | Control |
| --- | --- |
| Dot is steered into messaging a stranger | **Worker:** recipients are keys from the courier's follow list, which only you can change, and which you confirm. Any change suspends sending. |
| Dot tells someone something behind your back | **Worker:** you get a copy first. No copy, no message. |
| A phishing link in a courier message | **Worker:** URLs, domains and mentions are removed. **A genuine courier message never contains a link.** |
| Someone else is listening | **Worker:** only a chat with exactly two members is used. |
| Strangers write to the courier | **Worker:** sending is off unless chats are limited to people it follows. Other messages are ignored. |
| Duplicate or runaway sending | **Worker:** one reserved slot per request, 5 an hour, 20 a day, 10 a day to others and 3 a day to each. An uncertain send uses its slot and is not repeated. |
| A fake `stop` | Harmless. Only an approver's own account counts, and only you can resume. |

If the copy arrives but the second send fails, you will have a copy of a message that was
not delivered. That is the safer order.

What Dot says to a contact can include things it read in your inbox. The Worker cannot
judge that.

## Other people's private messages

Chats others sent you reach the AI provider when Dot opens them with `item`. A `shift`
carries only sender, kind and ref for them. Bodies are deleted from the database 7 days
after they are acknowledged. Chats from people you have not accepted are not marked urgent.

## If something goes wrong

1. Pause in the console under Control, or reply `stop` to the courier.
2. Revoke the agent under Dot connections.
3. Revoke accounts under Accounts. Then check Bluesky's Settings, Privacy and security.
4. If the Worker or database may have leaked, replace `TOKEN_MASTER_KEY` and reconnect
   every account.
5. Check Audit. It records events and targets, never message text or tokens.
