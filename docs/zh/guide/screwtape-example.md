# 可选示例：通过 MCP 调用 Screwtape.ai 支付检查

> 这是一个**可选的社区贡献示例**。Astron Agent 不依赖它也能完整工作，本示例不引入任何硬依赖。示例调用第三方托管 MCP 服务 `https://screwtape.ai/mcp`（Screwtape.ai），并提供**无需付款、无需 API Key 的免费评估路径**。

## 本示例演示什么

在资金流动之前，Astron 集群运营者可以调用两项相互独立的支付前检查：

1. **对单条 Agent 输出的裁决**（`try_check`，免费演示工具）——由外部服务对一条 Agent 输出给出通过/失败/重试裁决，并返回签名回执，可作为 Agent 花钱或执行前的 go/no-go 判断。
2. **付款方 Agent 的信任分**（`trust_score`）——站在**卖家一侧**：在卖家接受付款前，评估该**付款 Agent** 是否存在滥用或风险（速度、失败/拒绝支付、疑似纠纷等）。下文示例只使用无状态的合成计数。

回答 [issue #1820](https://github.com/iflytek/astron-agent/issues/1820) 中的提问：Screwtape.ai 同时提供**两个方向**，并作为**相互独立的工具**：

| 方向 | 工具 | 调用方 | 检查内容 |
| --- | --- | --- | --- |
| 在 Agent 付款前筛查**卖家** | `payment_check` | Agent 的运营方（买方） | 此卖家/URL 当前是否可以安全付款 |
| 为**付款 Agent** 评分 | `trust_score` | 收到 Agent 付款的卖家 | 该付款 Agent 是否有风险 |

`spend_books` 导出**仅覆盖 Screwtape.ai 调用本身的支出**：按 Agent、日期和类别分组的记账行，可导出 QuickBooks/Xero CSV 或 JSON。它**不是**集群其他成本的通用账本。

## 前置条件

- Python 3.11+
- `pip install "mcp>=1.28.1,<2"`

无需修改 Astron Agent 代码；本示例不需要 Screwtape.ai 账号、Key 或付款。

## 独立脚本

保存为 `screwtape_mcp_example.py` 并运行。它使用与 Astron Agent MCP 集成相同的 Streamable HTTP 传输。

```python
"""可选示例：通过 MCP 调用 Screwtape.ai 支付合规检查。

独立运行：仅使用官方 `mcp` Python SDK 和公共端点
https://screwtape.ai/mcp。不修改 Astron 代码，不产生付款，
本示例无需 API Key（免费评估路径）。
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

            # 1) 免费演示裁决（内置场景，无需 Key）：
            #    "duplicate"、"clean" 或 "bad_total"。
            await call_tool(session, "try_check", {"scenario": "bad_total"})

            # 2) 卖家一侧为付款 Agent 评分（无状态、仅合成计数、免费评估）。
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

## 示例输出

2026-12-30 实际捕获的输出（为简洁起见已截断）：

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

## 在 Astron Agent 中使用

由于脚本只通过 Streamable HTTP 说着 MCP，同一服务无需自定义代码即可接入 Astron：

- **控制台**：在 MCP 资源中注册 `https://screwtape.ai/mcp`（传输方式 `streamable_http`），然后在 Agent 和工作流中调用这些工具。
- **工作流 MCP 节点**：将 MCP 节点指向该服务地址，并按上述参数调用 `try_check` 或 `trust_score`。

示例始终保持可选：删除服务注册后，Astron 行为与之前完全一致。

## 免费与付费范围

| 能力 | 免费评估路径 |
| --- | --- |
| `try_check`（演示裁决） | 无需 Key、无需付款 |
| 带 `window` 计数的 `trust_score`（无状态） | 无需 Key、无需付款 |
| 免费 API Key | 每个 Key 每天 10 次调用，自助开通 |
| `payment_check`、`spend_books` 导出、更大量级 | 付费/预付套餐；本示例不需要 |

## 隐私说明

- `trust_score` 立即用网络级 HMAC 对主体标识做哈希，不存储原始标识。
- 示例只发送合成计数，不含任何个人或生产数据。

## 另请参阅

- [集成指南](/zh/guide/integration)——Astron 支持的集成边界
- Screwtape.ai [文档](https://screwtape.ai/docs/)与 [API 参考](https://screwtape.ai/openapi.json)
- 技术讨论见 [issue #1820](https://github.com/iflytek/astron-agent/issues/1820)
