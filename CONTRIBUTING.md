# Contributing

Thank you for helping. Bug reports, fixes and small improvements are welcome.

CrewClip is a desktop app for one person on their own computer. Features for many users, hosting or shared logins do not fit it. For a large change, open an issue first so we can agree on it.

## Set up

You need Windows, Git and [Node.js](https://nodejs.org) 24.

```
npm install
npm start
```

## Before you open a pull request

```
npm test                # unit tests
npm run test:ui         # the window, with made-up data
npm run test:runtime    # the whole app, with fake agents
```

These three use no account and cost nothing. `npm run e2e` and the live benchmarks call real agents and spend your own tokens; you do not need them for a pull request.

- Keep each pull request to one change, and say what it fixes.
- Add a test for new logic.
- Never put API keys, chats or personal paths in code, logs or screenshots.

[ARCHITECTURE.md](ARCHITECTURE.md) explains how the app works.

By contributing, you agree that your work is under the [Apache 2.0 license](LICENSE).
