# agent-dealer vocabulary

See [ARCHITECTURE.md](ARCHITECTURE.md) for responsibilities and boundaries.

## Issue

The durable internal unit of coordination. An issue holds the requested outcome, conversation, workflow history, human decisions, evidence, artifacts, and final result. It may originate in Linear, GitHub, or a manual PRD, but its agent-dealer history remains available independently of that source.

## Workflow template

A reusable, versioned definition of the allowed stages, transitions, roles, gates, limits, and escalation rules for an issue. Coding agents may act within the template; they do not rewrite its topology.

## Workflow instance

One issue progressing through a specific version of a workflow template. It records the current stage and the complete transition history.

## Agent profile

A saved configuration used to launch an agent for a role.

## Worker session

A temporary coding-agent session for one workflow responsibility.

## Human action

A typed, unresolved decision or input requested from a person, such as resolving ambiguous scope, handling escalation, or approving the final result. Human actions appear both in the issue history and in a global attention queue.

## Issue timeline

The chronological, human-readable projection of an issue's conversation and structured workflow events. It combines normal messages with typed cards for transitions, findings, evidence, artifacts, and human actions.

## Workflow event

An append-only structured record of something that happened to an issue or workflow instance. Events are the data-collection backbone used to reconstruct state, explain agent communication, audit decisions, and test future workflow improvements.
