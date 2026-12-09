---
description: "Root cause analysis: trace a failure to its cause with evidence, then save the verdict to memory."
---

Find the root cause of the failure below.

1. State the symptom exactly: error text, where, when, how often.
2. Build the timeline from evidence: logs, commits, config changes. Cite each item.
3. Ask why up to five times. Each answer must rest on evidence, not guesses; mark anything unchecked and check it.
4. Name the root cause, the fix, and the check that proves it. Also save the rule as SYMPTOM -> CAUSE -> FIX in systemPatterns if it can happen again.

Save the verdict as one memory_create entry for this project: memory_type "decisionLog", metadata { "method": "root-cause" }. Content: the question, the verdict, the main reason, and what would change it. Skip the save only if the user says not to. Reply with the verdict in at most five sentences.

The question or decision is: $ARGUMENTS. If it is empty, use the open decision in this conversation.
