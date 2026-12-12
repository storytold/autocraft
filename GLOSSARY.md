# AutoCraft

AutoCraft mirrors storytold's GitHub repositories and acts on them, through one audited write path. These are the terms for how other services and people reach GitHub through it.

## Repositories

**Tracked repository**:
A GitHub repository AutoCraft mirrors.
_Avoid_: watched repo, synced repo

**Mirror-only repository**:
A Tracked repository AutoCraft mirrors but never acts on by itself: only Person writes reach it.
_Avoid_: pipeline-off repo, read-only repo

**GitHub Project**:
A GitHub Projects (v2) board linked to a Tracked repository, mirrored with its items and fields.
_Avoid_: Project (alone), board

## Writes

**Person write**:
A write a person asked for, made as that person's own GitHub login.
_Avoid_: manual write, user action

**Automated write**:
A write AutoCraft decides to make itself, such as a pipeline stage, a command reply or a bot-filed issue.
_Avoid_: bot write

**Service caller**:
Another deployment, such as the Maintainer Portal, that calls AutoCraft with a service credential on behalf of an Acting person.
_Avoid_: client, integration

**Acting person**:
The person, named by their linked Discord account, whose GitHub login a Service caller's write runs as.
_Avoid_: impersonated user, on-behalf-of user
