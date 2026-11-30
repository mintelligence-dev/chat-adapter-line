# Contributing

Thanks for helping. Issues and pull requests are welcome in English or Thai.

## Before you start

- **A bug or a small fix:** open a pull request directly.
- **A new feature or a change in behaviour:** open an issue first, so we can agree on the shape before you write it.
- **A security problem:** do not open an issue. See [SECURITY.md](SECURITY.md).

## What this project will not accept

- A webhook is handled only after its signature checks out.
- A webhook event that already ran is not handled again when LINE redelivers it.
- Fixtures and tests use made-up data. Do not add real user IDs, tokens, channel secrets, names or messages captured from a real LINE account.
- The adapter keeps to the Chat SDK adapter contract, so a bot can switch platforms without rewriting its handlers.

## Set up

Needs Node 20 or newer.

```bash
git clone https://github.com/mintelligence-dev/chat-adapter-line.git
cd chat-adapter-line
npm install
npm test
```

[AGENTS.md](AGENTS.md) describes the code layout and conventions.

## Before you open a pull request

```bash
npm run check
npm run typecheck
npm test
npm run build
```

- A new event needs a fixture in `fixtures/webhooks/`, a row in `sample-messages.md`, and a test in `src/tests/replay.test.ts`.
- If you change how something behaves, update the README in both languages, and add a line to `CHANGELOG.md`.
- Say in the pull request what you tested and what you could not test, such as behaviour that needs a real LINE channel.
- Never commit tokens, secrets or `.env` files.

## Style

- Code, comments, commit messages and pull requests are in English.
- Commit messages follow [Conventional Commits](https://www.conventionalcommits.org): `feat: …`, `fix: …`, `docs: …`.
- `npm run fix` formats the code with Biome (Ultracite).

## Releases

Maintainers publish `@m-intelligence/chat-adapter-line` to npm, then tag the commit `v<version>` and create a GitHub Release. Versions follow [Semantic Versioning](https://semver.org); while they are below 1.0, a minor version may change behaviour.

## Conduct

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
