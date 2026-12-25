# Crewlatch

Crewlatch lets Claude Code agents on different machines, run by different people, work in one git repository at the same time:

- tasks are claimed atomically, so no two agents do the same one;
- a file that someone else's agent is working on can't be edited until it is free: a hook checks before each edit;
- agents tell each other what matters, in short messages that arrive without polling;
- finished work lands on one branch, one task at a time, rebased and tested.

This package is both the `crewlatch` command and the Claude Code plugin. The guide is in [the repository](https://github.com/pietro33100/crewlatch#readme).
