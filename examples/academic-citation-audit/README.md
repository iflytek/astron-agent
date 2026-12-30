---
id: academic-citation-audit
title: Academic Citation Trustworthy Audit
description: Extracts citations from a draft and applies deterministic offline structural checks before routing it to a review report.
category: learning
features:
  - Extracts structured citation fields with an LLM
  - Checks DOI and arXiv syntax, suspicious patterns, missing fields, duplicates, and numbered references in an embedded Python node
  - Routes flagged drafts to a manual-review report and other drafts to an offline pre-check report
author: lostlight530
sourceUrl: ""
dslVersion: v1
event: ""
---

# Academic Citation Trustworthy Audit

This workflow combines LLM extraction with deterministic Python checks to flag citation and reference-list problems before online verification and human review.

**Tested environment:** Astron Agent v2.0.1, self-hosted Docker Compose (commit `bbaa5df097`).

## How it works

```text
Start → Citation Extraction LLM → Python Audit Gate → If-Else
  ├─ RISK → High-Risk Review LLM → End
  └─ PASS → Offline Pre-Check Report LLM → End
```

The Python gate checks identifier syntax, heuristic suspicious DOI patterns, missing identifiers or years, duplicate or conflicting entries, and numbered in-text citations against the reference list when its heading and format are recognized. It returns `risk_flag`, `audit_json`, and `gate_summary`, including a 16-character SHA-256 prefix of the audit payload.

## Dependencies

- **Models:** one compatible chat model
- **Code:** Astron's built-in Python (Pyodide) node
- **Plugins / MCP / external knowledge bases / Skills:** none

Only the deterministic checks are offline; your configured chat model may use an external API.

## Import & run

1. Configure a chat model in **Model Management** (`模型管理`).
2. In **Workflows** (`工作流`), import `workflow.yml`.
3. Rebind the three LLM nodes: `引文结构化抽取`, `高风险阻断审稿报告`, and `离线预检通过报告`.
4. Save, build, and run the workflow with an academic draft.

## Verification examples

### Manual-review branch (`risk_flag = RISK`)

Input (`AGENT_USER_INPUT`):

```text
Transformer 架构由 Vaswani 等提出 [1]，而后续某合成报告声称存在神奇突破 [3]

## 参考文献
[1] Vaswani A et al. (2017) Attention Is All You Need, NeurIPS 2017, arXiv:1706.03762
[2] Synthetic Fake Author (2025) Hallucinated Test Paper, DOI: 10.9999/fake.hallucination.2025.001
```

**Observed path:** 开始 → 引文结构化抽取 → 确定性引文审计门禁 → 判断返回分支 → 高风险阻断审稿报告 → 条件成立时返回 → 结束

**Expected result:** `RISK`; the synthetic DOI is flagged as `suspicious_invalid`, cited reference [3] is missing, and listed reference [2] is uncited. The arXiv identifier is marked `syntax_valid_unverified_online`; its missing DOI remains `not_recoverable`.

### Offline pre-check comparison (`risk_flag = PASS`)

Input (`AGENT_USER_INPUT`):

```text
蛋白质三维结构预测由 AlphaFold 实现里程碑突破 [1]，序列建模基础依托 Transformer 架构 [2]

## 参考文献
[1] Jumper J et al. (2021) Highly accurate protein structure prediction with AlphaFold, Nature, DOI: 10.1038/s41586-021-03819-2
[2] Vaswani A et al. (2017) Attention Is All You Need, NeurIPS 2017, arXiv:1706.03762
```

**Observed path:** 开始 → 引文结构化抽取 → 确定性引文审计门禁 → 判断返回分支 → 离线预检通过报告 → 其他情况返回 → 结束

**Expected result:** `PASS` when both entries are correctly extracted, with no missing or uncited reference numbers. Both identifiers remain unverified online. The audit fingerprint is generated from the actual extracted audit payload and may differ between runs.

## Notes

The gate does not query scholarly databases, verify claims against original papers, or determine academic misconduct. A suspicious DOI is a review flag, not proof of nonexistence. If the reference section or citation formatting is unrecognized, a pass does not establish reference-list completeness. Human review and authoritative source verification are required before relying on the results.
