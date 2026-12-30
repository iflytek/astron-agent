---
id: resume-optimizer
title: Resume Optimizer & Career Assistant
description: Reviews PDF resumes and supports interactive career planning when no resume is supplied.
category: productivity
features:
  - Routes PDF resumes through Astron's OCR plugin
  - Collects missing information through Q&A pause and resume
  - Produces resume feedback and career suggestions based on the supplied information
author: lostlight530
sourceUrl: https://github.com/iflytek/astron-agent/discussions/824
dslVersion: v1
event: ""
---

# Resume Optimizer & Career Assistant

Updated from an earlier Astron workflow, this example evaluates a PDF resume or gathers missing background through interactive Q&A. It is designed to avoid inventing experience and to decline scoring when the supplied document contains no resume information.

**Tested environment:** Astron Agent v2.0.1, self-hosted Docker Compose (commit `bbaa5df097`).

## How it works

```text
Start → Branch (PDF supplied?)
  ├─ PDF: OCR → Resume Evaluator LLM → End
  └─ No PDF: Text Processing → Q&A (pause/resume)
             → Analysis LLM → Career Advisor LLM → End
```

## Dependencies

- **Models:** one compatible chat model, reused by three LLM nodes and one Q&A node
- **Plugins:** built-in OCR plugin, required only for the PDF branch
- **Knowledge bases / MCP / Skills:** none

## Import & run

1. Configure a chat model in **Model Management** (`模型管理`).
2. In **Workflows** (`工作流`), import `workflow.yml`.
3. Rebind the three LLM nodes (`大模型`, `智能思考`, `简历助手`) and the Q&A node (`问答节点`) to your configured model.
4. For the PDF branch, install **OCR** (`OCR 文字识别`) in **Plugin Tools** (`插件工具`). Configure your iFLYTEK Open Platform credentials in **Management → Platform Accounts** (`管理 → 平台账户`), including `AppId`, `ApiKey`, and `ApiSecret`. Bind the `OCR` node to the installed plugin. Keep `page_start` and `page_end` at `-1` to parse all pages.
5. Save and build the workflow. To test without OCR, leave `PDF` empty.

## Verification examples

### PDF branch

- `PDF`: https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf
- `AGENT_USER_INPUT`: 请对这份公开测试 PDF 文档执行解析与评估示例（仅用于工作流连通性测试）

**Observed path:** 开始 → 分支器 → OCR → 大模型 → 结束

**Expected result:** OCR extracts “Dummy PDF file”; the evaluator identifies the placeholder and does not assign a resume score.

### No-PDF branch

- `PDF`: empty
- `AGENT_USER_INPUT`: 帮我做求职规划，我还没上传简历
- Resume the Q&A with a synthetic profile: 应届硕士，熟悉 Python、FastAPI、Docker 与 RAG 应用开发，目标岗位是大模型应用工程师，暂无大厂实习经历

**Observed path:** 开始 → 分支器 → 文本处理 → 问答节点 (pause/resume) → 智能思考 → 简历助手 → 结束

**Expected result:** the workflow pauses for background details, then returns role and revision suggestions based on the supplied synthetic profile without adding employment history.

## Notes

This example is for resume review and career preparation, not hiring decisions or professional career counseling. Model wording may vary; review suggestions against the actual candidate's experience.
