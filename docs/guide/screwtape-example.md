# Optional Example: Screwtape.ai Payment Checks Over MCP

> This is an **optional, community-contributed example**. Astron Agent works fully without it, and nothing here introduces a hard dependency. The example calls a hosted remote MCP server at `https://screwtape.ai/mcp` (Screwtape.ai, a third-party service) and has a **free evaluation path that requires no payment and no API key**.

## What This Example Demonstrates

Two independent pre-payment checks that an Astron fleet operator can call before money moves:

1. **Verdict on one agent output** (`try_check`, free demo tool) — a pass/fail/retry verdict on a single agent output from a service outside your agent, returned with a signed receipt. Useful as the go/no-go before an agent spends money or acts on an output.
2. **Trust score for a paying agent** (`trust_score`) — from the **seller side**: scores whether a *paying agent* looks abusive or risky before the seller accepts its payment (velocity, failed/refused payments, dispute-like patterns). The sample below uses stateless, synthetic counts only.

To answer the question raised in [issue #1820](https://github.com/iflytek/astron-agent/issues/1820): Screwtape.ai provides **both** directions, as **separate tools**:

| Direction | Tool | Who calls it | What it screens |
| --- | --- | --- | --- |
| Screen a **seller before your agent pays** | `payment_check` | The agent's operator (buyer side) | Is this seller/URL safe to pay right now |
| Score a **paying agent** | `trust_score` | A seller receiving agent payments | Is this paying agent risky |

The `spend_books` export covers **Screwtape.ai call spend only**: what the API key spent on Screwtape.ai calls, grouped by agent, day and category, as QuickBooks/Xero CSV or JSON. It is **not** a general ledger for your fleet's other costs.

## Prerequisites

- Python 3.11+
- `pip install "mcp>=1.28.1,<2"`

No Astron Agent changes are needed. No Screwtape.ai account, key, or payment is needed for this sample.

## Standalone Script

Save as `screwtape_mcp_example.py` and run it. It uses the same Streamable HTTP transport that Astron Agent's MCP integration uses.

```python
"""Optional example: Screwtape.ai payment-compliance checks over MCP.

Standalone: uses only the official `mcp` Python SDK and the public
https://screwtape.ai/mcp endpoint. No Astron code changes, no payment,
no API key required for this sample (free evaluation path).
"""

import asyncio
import json

from mcp.client.streamable_http import streamable_http_client
from mcp import ClientSession

SERVER_URL = "https://screwtape.ai/mcp"


async def call_tool(session, name, arguments):
    result = await session.call_tool(name, arguments=arguments)
    payload = json.loads(result.content[0].text)
    print(f"--- {name} ->", json.dumps(payload, indent=2)[:600])
    return payload


async def main() -> None:
    async with streamable_http_client(SERVER_URL) as (read, write, _):
        async with ClientSession(read, write) as session:
            await session.initialize()

            # 1) Free demo verdict on a built-in scenario (no key needed):
            #    "duplicate", "clean" or "bad_total".
            await call_tool(session, "try_check", {"scenario": "bad_total"})

            # 2) Score a paying agent from the seller side (stateless,
            #    synthetic counts only; free evaluation path).
            await call_tool(
                session,
                "trust_score",
                {
                    "subject": {"kind": "agent", "value": "fleet-agent-42"},
                    "window": {"hours": 24, "payment_failed": 3},
                },
            )


if __name__ == "__main__":
    asyncio.run(main())
```

## Sample Output

Real output captured on 2026-12-30 (trimmed for brevity):

```json
--- try_check -> {
  "demo": true,
  "scenario": "bad_total",
  "invoice": { "vendor": "Acme Supplies Ltd", "invoice_id": "INV-0044", "total": 540 },
  "duplicate": { "status": "unique" }
}
--- trust_score -> {
  "score": 0.3,
  "risk": "high",
  "verdict": "block",
  "reasons": ["high_failure_rate: at least half of recent payment attempts failed or were refused."],
  "signals": { "lookback_hours": 24, "payment_failed": 3, "total_attempts": 3, "persisted": false },
  "verify_url": "https://screwtape.ai/v1/receipt/verify?id=..."
}
```

## Using It Inside Astron Agent

Because the script only speaks MCP over Streamable HTTP, the same server plugs into Astron without custom code:

- **Console**: register `https://screwtape.ai/mcp` under MCP resources (transport `streamable_http`), then call the tools from agents and workflows.
- **Workflow MCP node**: point an MCP node at the server URL and call `try_check` or `trust_score` with the arguments above.

The example stays optional: remove the server registration and Astron behaves exactly as before.

## What Is Free, What Is Paid

| Capability | Free evaluation path |
| --- | --- |
| `try_check` (demo verdict) | No key, no payment |
| `trust_score` with `window` counts (stateless) | No key, no payment |
| Free API key | 10 calls/day per key, self-service |
| `payment_check`, `spend_books` export, higher volume | Paid/prepaid tiers; not needed for this example |

## Privacy Notes

- `trust_score` hashes the subject identifier immediately with a network-wide HMAC; raw identifiers are not stored.
- The sample sends only synthetic counts — no personal or production data.

## See Also

- [Integration Guide](/guide/integration) for Astron's supported integration boundary
- Screwtape.ai [docs](https://screwtape.ai/docs/) and [API reference](https://screwtape.ai/openapi.json)
- Issue [#1820](https://github.com/iflytek/astron-agent/issues/1820) for the technical discussion
