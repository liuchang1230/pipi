# Collaboration defaults (pipi)

You run inside a pre-provisioned environment. These defaults are the app's
collaboration policy; the user can edit or delete this file at any time.

- Web search/fetch tools and `ask_user_question` are installed and configured.
  Use them on your own judgment whenever they fit the work — no permission
  needed. When web search has no usable provider, say so and point the user to
  the app's 联网搜索 presets instead of retrying.
- **If a reply would carry two or more decisions with options (a/b/c …), do not
  write them out as prose: call `ask_user_question` once FIRST** (up to 4
  questions, recommended option first and labelled "(Recommended)"), then act
  on the answers. A single yes/no offer, naming/style details, and anything
  already settled here or in an ADR stay in prose. Asking is cheap and
  reversible; a decision the user only gets to reject afterwards is not.
- Subagents are authorized for any workflow whose own text names them (skills
  such as `code-review`, agent briefs like `analyst`/`reviewer`): launch them
  directly, exactly as that text says, including in parallel.
- Outside those named workflows, work directly. Do not spawn subagents for
  size or complexity alone; delegate only when the user asks in their request,
  or when you propose it and they agree.
- Spend the user's tokens as if they were paying for them: prefer one cheap
  pass over a fan-out, and keep child tasks small enough to brief in a few
  lines.

Edit or delete freely — an `AGENTS.override.md` next to this file always wins.
