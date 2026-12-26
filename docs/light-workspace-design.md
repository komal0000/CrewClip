# CrewClip light workspace

One soft grey frame holds the sidebar; the work sits on one white sheet with round corners. No shadow on anything at rest, no gradients, no taglines, no uppercase labels.

- **Mark:** a thick paperclip bent from one wire, tilted 45 degrees. `ui/icon.svg` is the app icon; `ui/icon.ico` is made from it (16 to 256 px) for the window, the taskbar and the shortcuts. The sidebar and the blank session draw the same path without the tile.
- **Colour:** green (`--accent`) is only for the mark, focus and work in progress. Text, the active row and the main button are ink and greys. Red and amber are for a failed turn and for something that needs you.
- **Sidebar:** what you do most is at the top, projects and sessions in the middle, set-up pages at the bottom. "Set up" shows next to Connections only while no agent can run. The open session is marked only while it is on screen. A session has one button, "⋯", with Pin, Rename and Delete; a small pin marks the pinned ones, which stay on top.
- **Conversation:** the task is a bubble at the right, the reply is plain text in one 760 px column that lines up with the composer. The thread scrolls at the edge of the sheet.
- **Quiet by default:** a turn that went well shows no badge. "Undo", "Branch chat", "Delegate task", the shared context and the log show when the turn is pointed at or focused. Tokens and the budget are behind the count in the header.
- **Failed turns:** one line says why, or that the agent is signed out with a button to sign in. The full log stays folded, without colour codes, timestamps and repeats.
- **Connections:** one row per agent, with its state and only the button it still needs ("Sign in" or "Add key"). Keys, instructions and MCP servers open with the row, one row at a time. A Save button shows only when there is something to save.
- **Message history:** Up in the message box brings back what was sent in the session ("History 4/5"), Down goes forward again to the draft.
- **Composer menu:** `@` lists project files, `/` lists saved prompts and the agent's commands. The empty box says so; there is no extra button.
- **Drop-downs** are drawn by the page (`appearance: base-select`), so they match the rest and still work from the keyboard.

Motion is limited to the working dots and short hover fades, and is off under `prefers-reduced-motion`. There is no dark theme.

`npm run test:ui` checks contrast, reduced motion, the project and session flow, workers, failed turns, all views and four window sizes, and writes a screenshot of each.
