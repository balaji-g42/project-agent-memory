---
description: "Red team a plan or change: find how it breaks or is abused, then save the verdict to memory."
---

Red team the plan or change below.

1. List the assets it touches: data, secrets, access, money, uptime.
2. Find at least three concrete ways it fails or is abused: wrong input, a hostile user, a partial failure, a race, an operator mistake. Give the exact steps for each.
3. Rank them by likelihood times damage.
4. For the top ones, give the smallest fix. Say plainly if the plan should not ship.

Save the verdict as one memory_create entry for this project: memory_type "decisionLog", metadata { "method": "redteam" }. Content: the question, the verdict, the main reason, and what would change it. Skip the save only if the user says not to. Reply with the verdict in at most five sentences.

The question or decision is: $ARGUMENTS. If it is empty, use the open decision in this conversation.
