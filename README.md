# CrewClip

A Windows desktop app that runs your coding agents (Claude Code, Codex, Gemini, OpenCode) in one window. The agent you chat with can hand work to the others.

![CrewClip with a chat where Claude Code gave a review task to Codex](docs/screenshot.png)

*The screenshot shows made-up test data.*

- Uses the official agent apps, with your own accounts or API keys.
- Agents can work at the same time without writing over each other's files.
- You can undo what a turn changed.

**Windows only for now.** macOS and Linux are not tested.

## Install

1. Get `CrewClip-Setup-<version>.exe` from [Releases](https://github.com/komal0000/CrewClip/releases) and run it. It needs no administrator rights.
2. The installer is not signed yet, so Windows may show "Windows protected your PC". Choose **More info**, then **Run anyway**, if you got the file from this project.
3. Open **Connections**. It shows which agents you have, the install command for the others, and where to sign in or add an API key.

CrewClip asks once per project if you trust its files, because a project can hold commands that agents run by themselves. No agent starts there before you say yes. It asks again when those commands change.

You need at least one agent. Most agents need [Node.js](https://nodejs.org); Git is needed for undo and for helpers with their own copy of the project.

Your chats, keys and error log are in `%APPDATA%\crewclip`, or in `%APPDATA%\openclip` if you used the app when it was called OpenClip. Uninstalling keeps them. API keys are encrypted by Windows.

## Build it yourself

```
npm install
npm start            # run from source
npm test             # unit tests
npm run installer    # makes release/CrewClip-Setup-<version>.exe
```

## More

- [CONTRIBUTING.md](CONTRIBUTING.md): how to help.
- [SECURITY.md](SECURITY.md): how to report a security hole.
- [ARCHITECTURE.md](ARCHITECTURE.md): how the app works.

CrewClip is not made or approved by Anthropic, OpenAI, Google or OpenCode.

## License

[Apache 2.0](LICENSE). Ideas and code credits are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
