---
id: acceptance-test-generator
title: Acceptance Test Generator
description: Turn a user story or requirement into Given/When/Then scenarios and flag missing acceptance criteria.
category: productivity
features:
  - Drafts independent scenarios with observable outcomes
  - Checks happy paths, rejection rules and boundary values
  - Lists open questions instead of guessing unspecified behavior
author: xianshujun
sourceUrl: ""
dslVersion: v1
event: ""
---

# Acceptance Test Generator

Paste a user story and its acceptance criteria to get a set of test scenarios for review.
The workflow drafts tests; it does not execute them against your application.

## How it works

**Start → Draft acceptance tests (LLM) → End.** Start passes the required text input
(`AGENT_USER_INPUT`) to a single chat model. The model drafts Given/When/Then scenarios
and lists gaps under **Open questions**. End returns the model's text unchanged.
Each run uses only the current input, not earlier messages.

## Dependencies and setup

- Exported and re-imported with Astron Agent v2.0.1 (DSL `v1`).
- Requires one chat model available in your workspace. No plugins, skills or knowledge bases are needed.

1. In Astron Agent, choose **Import** and select [workflow.yml](workflow.yml).
2. Expect one missing model dependency. Open **Draft acceptance tests**, select an authorized
   chat model and keep the response format as text. The export contains no model binding
   or credentials.
3. Check that **End** still references the model's `output`, save and run the workflow
   with the sample below. Review the scenarios against the original story before using them.

## Example input

```text
As an organizer, I want to reserve seats in a single request.
When enough seats are available, accept requests for up to 5 seats and reject larger requests.
We haven't decided what to do when fewer seats are available than requested.
```

## Expected output

[See the test run in Astron Agent](preview.png). The example was tested with DeepSeek Flash.
The scenarios below are abbreviated; wording and additional questions may vary by model.

```text
Scenario: Reserve fewer than the limit
Given 10 seats are available
When I request 4 seats
Then the reservation for 4 seats is accepted

Scenario: Reserve exactly the limit
Given 10 seats are available
When I request 5 seats
Then the reservation for 5 seats is accepted

Scenario: Exceed the limit
Given 10 seats are available
When I request 6 seats
Then the request is rejected

Open questions
- What should happen if I request 4 seats but only 3 are available?
```

For an incomplete input such as `Support reservations`, expect only **Open questions**
asking what action to test and what result to expect, not an invented reservation policy.
