# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem.

Report it privately through GitHub: on the repository's **Security** tab choose **Report a vulnerability**
([direct link](https://github.com/mintelligence-dev/chat-adapter-line/security/advisories/new)).
Only the maintainers see the report. Include what is affected, how to reproduce it and what an attacker could do with it.
Use made-up user IDs, tokens and messages: never paste a real channel secret, access token or user's data into a report.

We aim to reply within 5 working days, and will keep you informed until a fix is released.

## What is in scope

- **Webhook signatures.** A request without a valid `x-line-signature` that the adapter accepts, or a timing difference that leaks the expected signature.
- **Replays.** A redelivered or replayed event that runs a handler again after it already ran.
- **Postbacks.** A postback a user can forge to trigger an action ID or value the bot never sent, including the short keys the adapter stores for long postbacks.
- **Credentials.** The channel secret or access token showing up in errors, logs or messages.
- **Media.** A download that gets past the size or time limits, or reaches somewhere other than LINE's content API.

Supported versions: the latest release on npm and the `main` branch.

## Known and by design

- **LINE user, group and room IDs** reach your handlers and your state adapter, because Chat SDK needs them to address threads. Treat your state store as holding personal data.
- **Profile lookups** call LINE's profile API for display names, so a user's name and picture URL can end up in your logs if you log messages.

## If you use this adapter

- Keep `LINE_CHANNEL_SECRET` and `LINE_CHANNEL_ACCESS_TOKEN` in environment variables, never in the repository.
- Use a persistent state adapter (Redis, Postgres) in production, so reply tokens, redelivery checks and long postbacks survive restarts.
- Rotate the channel access token if it may have leaked.
