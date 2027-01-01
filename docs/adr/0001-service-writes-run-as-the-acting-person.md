---
status: proposed
---
# Service writes run as the Acting person, and are refused rather than queued

The Maintainer Portal writes issues, GitHub Project fields, sub-issues and blocked-by links through AutoCraft. Every such write runs on the user lane under the Acting person's own GitHub App user token, not as the app, so GitHub shows who made it. Unlike the user lane's existing merge and close, a Service caller's write is never left waiting: no usable token, no Discord link or no GitHub permission refuses it at once, and the caller tells the person to sign in or link.

## Considered Options

- Write as the app, with the person only in the audit log (how most AutoCraft writes work today): rejected, because every portal edit would look like a bot's.
- Use the user lane as it is, waiting for sign-in: rejected, because the portal promises a change is either saved or refused, never pending.

## Consequences

- The GitHub App needs organisation Projects read and write, approved by an org owner.
- A person who has never signed in to AutoCraft, or whose token refresh failed, can read through the portal but not write.
