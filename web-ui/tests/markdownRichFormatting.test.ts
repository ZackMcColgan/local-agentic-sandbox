import { describe, it } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GlobalWindow } from "happy-dom";
import {
  extractLanguageFromClassName,
  isExternalHttpUrl,
  sanitizeMarkdownUrl,
} from "../lib/markdown";
import { highlightTokens } from "../components/ArtifactRenderers";
import { ChatMessageItem } from "../components/chat/messageRender";
import type { ChatMessage } from "../components/ChatStream";
import type { TaskManifest } from "../lib/subagents/types";

function renderAssistant(content: string, extra?: Partial<ChatMessage>, activeTask?: TaskManifest) {
  const message: ChatMessage = {
    id: "rich-md-1",
    role: "assistant",
    content,
    timestamp: "2026-12-30T18:00:00.000Z",
    ...extra,
  };
  return renderToStaticMarkup(
    React.createElement(ChatMessageItem, {
      message,
      idx: 0,
      copiedMessageId: null,
      lastLinkedTaskMsgIndex: activeTask ? 0 : -1,
      lastAssistantIndex: 0,
      activeTask: activeTask ?? null,
      liveTurnTraces: [],
      isLoading: false,
      isStoppingTask: false,
      activeAssistantMsgId: null,
      completedTurnMsgId: null,
      hasResolvedDetachedTurn: false,
      activeModel: "test-model",
      onPreviewImage: () => {},
      onCopyToClipboard: () => {},
      onRetry: () => {},
      onRunControlAction: () => {},
    })
  );
}

describe("markdown helpers — URL sanitization & language detection", () => {
  it("allows safe protocols, anchors, and relative paths", () => {
    assert.equal(
      sanitizeMarkdownUrl("https://example.com/docs?a=1"),
      "https://example.com/docs?a=1"
    );
    assert.equal(sanitizeMarkdownUrl("http://localhost:3000/test"), "http://localhost:3000/test");
    assert.equal(sanitizeMarkdownUrl("mailto:ops@example.com"), "mailto:ops@example.com");
    assert.equal(sanitizeMarkdownUrl("#section-2"), "#section-2");
    assert.equal(sanitizeMarkdownUrl("/api/files?path=a.txt"), "/api/files?path=a.txt");
    assert.equal(sanitizeMarkdownUrl("./README.md"), "./README.md");
    assert.equal(sanitizeMarkdownUrl("../docs/guide.md"), "../docs/guide.md");
    assert.equal(sanitizeMarkdownUrl("docs/guide.md"), "docs/guide.md");
  });

  it("blocks javascript:, vbscript:, data:, control-char obfuscation, and protocol-relative URLs", () => {
    assert.equal(sanitizeMarkdownUrl("javascript:alert(1)"), "");
    assert.equal(sanitizeMarkdownUrl("JAVASCRIPT:alert(1)"), "");
    assert.equal(sanitizeMarkdownUrl("  java\tscript:alert(1)"), "");
    assert.equal(sanitizeMarkdownUrl("java\nscript:alert(1)"), "");
    assert.equal(sanitizeMarkdownUrl("vbscript:msgbox(1)"), "");
    assert.equal(sanitizeMarkdownUrl("data:text/html,<script>alert(1)</script>"), "");
    assert.equal(sanitizeMarkdownUrl("//evil.example/payload"), "");
    assert.equal(sanitizeMarkdownUrl(""), "");
  });

  it("classifies external http/https URLs accurately", () => {
    assert.equal(isExternalHttpUrl("https://example.com"), true);
    assert.equal(isExternalHttpUrl("http://example.com"), true);
    assert.equal(isExternalHttpUrl("mailto:ops@example.com"), false);
    assert.equal(isExternalHttpUrl("/relative"), false);
    assert.equal(isExternalHttpUrl("#anchor"), false);
  });

  it("extracts language names including punctuation", () => {
    assert.equal(extractLanguageFromClassName("language-typescript"), "typescript");
    assert.equal(extractLanguageFromClassName("language-c++"), "c++");
    assert.equal(extractLanguageFromClassName("language-objective-c"), "objective-c");
    assert.equal(extractLanguageFromClassName(undefined), undefined);
  });
});

describe("highlightTokens — OLED-friendly syntax colors without banned accents", () => {
  it("highlights keywords, strings, literals, and comments with distinct Design Lock #1 classes", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        "pre",
        null,
        highlightTokens('const msg = "ok"; // count: 42\nreturn true;', "typescript")
      )
    );
    assert.ok(html.includes("text-emerald-700"), "keywords use emerald");
    assert.ok(html.includes("text-teal-700"), "strings use distinct teal");
    assert.ok(html.includes("font-bold"), "literals/numbers use bold neutral");
    assert.ok(html.includes("italic"), "comments are italicized");
    assert.ok(
      !/(?:blue|sky|cyan|indigo|purple|violet|amber|yellow)-\d{2,3}/.test(html),
      "must never use banned accent classes"
    );
  });

  it("highlights diff additions, deletions, and hunks", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        "pre",
        null,
        highlightTokens("--- a.ts\n+++ b.ts\n@@ -1 +1 @@\n-old\n+new", "diff")
      )
    );
    assert.ok(html.includes("text-rose-800"), "removed lines use rose");
    assert.ok(html.includes("text-emerald-800"), "added lines use emerald");
    assert.ok(html.includes("font-bold"), "hunk header is emphasized");
  });

  it("highlights yaml keys, strings, booleans, and comments", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        "pre",
        null,
        highlightTokens('name: "sandbox"\nenabled: true # live', "yaml")
      )
    );
    assert.ok(html.includes("text-emerald-700"), "yaml key uses emerald");
    assert.ok(html.includes("text-teal-700"), "yaml string uses teal");
    assert.ok(html.includes("font-bold"), "yaml boolean uses bold neutral");
    assert.ok(html.includes("italic"), "yaml comment is italic");
  });
});

describe("ChatMessageItem rich formatting & safe rendering", () => {
  it("renders fenced code blocks without invalid <pre><div> nesting and with accessible copy controls", () => {
    const html = renderAssistant("```ts\nconst answer = 42;\nconsole.log(answer);\n```");
    assert.ok(html.includes('data-testid="code-block"'));
    assert.ok(html.includes('data-testid="code-copy-btn"'));
    assert.ok(html.includes('aria-label="Copy ts code"'));
    assert.ok(html.includes('role="status"'));
    assert.ok(html.includes('role="region"'));
    assert.ok(html.includes('tabindex="0"'));
    assert.ok(html.includes("dark:bg-black"), "code well stays OLED pure black");
    assert.ok(!/<pre[^>]*>\s*<div/.test(html), "must not wrap CodeBlock div inside outer <pre>");
  });

  it("renders untagged fenced code blocks as plain text rather than bash", () => {
    const html = renderAssistant("```\nplain output line\n```");
    assert.ok(html.includes("plain text"));
    assert.ok(!html.includes(">bash<"));
  });

  it("renders inline code and inline svg path links cleanly under react-markdown v10", () => {
    const html = renderAssistant("Use `npm test` and open `architecture.svg`.");
    assert.ok(html.includes("<code"), "inline code renders as <code>");
    assert.ok(!html.includes('data-testid="code-block"'), "inline code must not mount CodeBlock");
    assert.ok(html.includes("architecture.svg"), "inline SVG file path stays rendered");
    assert.ok(html.includes("Preview"), "inline SVG file path mounts SvgFileLink Preview button");
  });

  it("renders clickable external links safely and strips unsafe link schemes", () => {
    const html = renderAssistant(
      [
        "[Docs](https://example.com/docs)",
        "[Evil](javascript:alert(1))",
        "[Data](data:text/html,<script>alert(1)</script>)",
        "[Proto](//evil.example/x)",
      ].join(" | ")
    );
    assert.ok(
      html.includes('href="https://example.com/docs"') &&
        html.includes('target="_blank"') &&
        html.includes('rel="noopener noreferrer"'),
      "https link opens safely in new tab"
    );
    assert.ok(!html.includes("javascript:"), "javascript: href must never be rendered");
    assert.ok(!html.includes("data:text/html"), "data: href must never be rendered");
    assert.ok(!html.includes('href="//evil.example'), "protocol-relative href must be stripped");
    assert.ok(html.includes(">Evil</span>"), "blocked link keeps plain text safely");
  });

  it("blocks raw HTML injection completely", () => {
    const html = renderAssistant(
      'Before <script>alert("xss")</script> <img src=x onerror="alert(1)"> <div onclick="boom()">hi</div> after'
    );
    const win = new GlobalWindow();
    const doc = win.document;
    doc.body.innerHTML = html;
    assert.equal(doc.querySelectorAll("script").length, 0, "must never mount <script> element");
    assert.equal(doc.querySelectorAll("img").length, 0, "must never mount raw <img> element");
    assert.equal(doc.querySelectorAll("iframe").length, 0, "must never mount raw <iframe> element");
    assert.equal(doc.querySelectorAll("[onerror]").length, 0, "must never emit onerror attribute");
    assert.equal(doc.querySelectorAll("[onclick]").length, 0, "must never emit onclick attribute");
  });

  it("renders GFM tables, lists, task checklists, headings h1-h6, blockquotes, hr, and strikethrough", () => {
    const md = [
      "# H1",
      "## H2",
      "### H3",
      "#### H4",
      "##### H5",
      "###### H6",
      "",
      "> Quoted insight with **bold** and ~~old~~.",
      "",
      "---",
      "",
      "- Bullet one",
      "- [x] Done task",
      "- [ ] Open task",
      "",
      "1. First",
      "2. Second",
      "",
      "| Service | Status | Latency |",
      "| --- | --- | --- |",
      "| API | Healthy | 12ms |",
    ].join("\n");

    const html = renderAssistant(md);
    for (let level = 1; level <= 6; level += 1) {
      assert.ok(html.includes(`<h${level} `), `h${level} must render`);
    }
    assert.ok(html.includes("<blockquote "), "blockquote must render");
    assert.ok(html.includes("<del "), "strikethrough must render");
    assert.ok(html.includes("<hr "), "horizontal rule must render");
    assert.ok(html.includes("<ul "), "unordered list must render");
    assert.ok(html.includes("<ol "), "ordered list must render");
    assert.ok(html.includes('type="checkbox"'), "task checklist checkbox must render");
    assert.ok(
      html.includes('data-testid="markdown-table-wrapper"'),
      "table scroll wrapper present"
    );
    assert.ok(html.includes('role="region"') && html.includes('aria-label="Table"'));
    assert.ok(html.includes("overflow-x-auto"), "table wrapper scrolls horizontally");
    assert.ok(html.includes("<table "), "table renders");
    assert.ok(html.includes("<th ") && html.includes("<td "), "table headers and cells render");
  });

  it("keeps blocked autonomous tasks expanded so failure and gate events stay immediately visible", () => {
    const blockedTask: TaskManifest = {
      taskId: "task-blocked-1",
      goal: "Ship endpoint",
      toolchain: "node:22",
      branchName: "feat/endpoint",
      status: "blocked",
      currentMilestoneIndex: 0,
      parkedReason: "Circuit breaker tripped",
      milestones: [
        {
          id: "M1",
          title: "Implement endpoint",
          description: "Add route",
          acceptanceCriteria: [],
          status: "failed",
          builderIterations: 2,
          criticRounds: 0,
        },
      ],
      checkpoints: [],
      ambiguityFlags: [],
      journal: [
        {
          timestamp: "2026-12-30T18:00:00.000Z",
          role: "builder",
          action: "write_gate_rejected",
          message:
            "Write gate L1 rejected src/jobs.ts:1:1: payload matches tool/patch envelope for non-JSON target.",
          data: { milestoneId: "M1", filePath: "src/jobs.ts" },
        },
      ],
      startedAt: "2026-12-30T17:55:00.000Z",
      updatedAt: "2026-12-30T18:00:00.000Z",
    };

    const html = renderAssistant("Started run.", { taskId: blockedTask.taskId }, blockedTask);
    assert.ok(
      html.includes('data-testid="activity-timeline"'),
      "blocked task must keep ActivityTimeline visible instead of collapsing behind a checkmark"
    );
    assert.ok(html.includes('data-event-category="write_gate"'));
  });
});
