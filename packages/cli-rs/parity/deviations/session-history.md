# Session history in the Computer

The shipped TypeScript terminal and Rune Web omit session rewind, redo and
file restore actions. The Computer uses Lore for repository history. Both
clients keep text editing, queued input withdrawal and session forks.
The shared key names are still valid in existing configuration files.

The separate experimental Rust terminal keeps the upstream history actions.
It is outside the Computer image. Revisit those actions before shipping
that terminal in a Computer. Its serve command delegates to the same
TypeScript server and accepts the hosted flags.
