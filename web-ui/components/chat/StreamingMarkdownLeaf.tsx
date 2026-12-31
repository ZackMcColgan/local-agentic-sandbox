"use client";

import React, { useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "../ArtifactRenderers";
import { SvgFileLink } from "../SvgViewer";
import { isSvgCode, isSvgFilePath, resolveSvgUrl } from "../../lib/svgUtils";
import {
  extractLanguageFromClassName,
  extractNodeText,
  isExternalHttpUrl,
  sanitizeMarkdownUrl,
} from "../../lib/markdown";

export interface StreamingMarkdownLeafProps {
  content: string;
  isStreaming: boolean;
  /**
   * When true (default), rapid streaming content updates coalesce to one
   * requestAnimationFrame flush inside this leaf. Set false when the parent
   * (e.g. ChatStream) already batches streaming commits per animation frame
   * to avoid double-rAF latency and redundant commits.
   */
  coalesceRaf?: boolean;
}

/**
 * Isolated rAF-coalesced markdown leaf for assistant response bodies.
 * During live streaming, incoming token updates flush at most once per animation
 * frame inside this memoized leaf so the surrounding trace row and quiet footer
 * never thrash. When streaming ends, the final content flushes immediately.
 */
export const StreamingMarkdownLeaf = React.memo(function StreamingMarkdownLeaf({
  content,
  isStreaming,
  coalesceRaf = true,
}: StreamingMarkdownLeafProps) {
  const [displayedContent, setDisplayedContent] = useState<string>(content);
  const displayedContentRef = useRef<string>(content);
  const latestContentRef = useRef<string>(content);
  const rafIdRef = useRef<number | null>(null);

  latestContentRef.current = content;

  useEffect(() => {
    const cancelPending = () => {
      if (rafIdRef.current !== null) {
        if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(rafIdRef.current);
        }
        rafIdRef.current = null;
      }
    };

    if (!coalesceRaf) {
      cancelPending();
      displayedContentRef.current = content;
      return;
    }

    if (!isStreaming) {
      cancelPending();
      if (displayedContentRef.current !== content) {
        displayedContentRef.current = content;
        setDisplayedContent(content);
      }
      return;
    }

    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      if (displayedContentRef.current !== content) {
        displayedContentRef.current = content;
        setDisplayedContent(content);
      }
      return;
    }

    if (rafIdRef.current !== null) {
      return;
    }

    if (displayedContentRef.current === content) {
      return;
    }

    rafIdRef.current = window.requestAnimationFrame(() => {
      rafIdRef.current = null;
      const next = latestContentRef.current;
      if (displayedContentRef.current !== next) {
        displayedContentRef.current = next;
        setDisplayedContent(next);
      }
    });
  }, [content, isStreaming, coalesceRaf]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
          window.cancelAnimationFrame(rafIdRef.current);
        }
        rafIdRef.current = null;
      }
    };
  }, []);

  const textToRender = !isStreaming || !coalesceRaf ? content : displayedContent;

  return (
    <div
      data-testid="assistant-summary-content"
      data-streaming-leaf={isStreaming ? "true" : "false"}
      className="w-full min-w-0 text-[15px] leading-[1.6] max-w-[72ch] text-[#1d1b20] dark:text-[#e5e7eb] font-sans"
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={sanitizeMarkdownUrl}
        components={{
          pre: ({ children }) => <>{children}</>,
          a: ({ href, children }) => {
            const safeHref = sanitizeMarkdownUrl(href ?? "");
            if (!safeHref) {
              return <span>{children}</span>;
            }
            const external = isExternalHttpUrl(safeHref);
            return (
              <a
                href={safeHref}
                {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
                className="inline text-emerald-700 dark:text-emerald-400 underline underline-offset-2 decoration-emerald-500/50 hover:text-emerald-800 dark:hover:text-emerald-300 hover:decoration-emerald-400 transition-colors break-words [overflow-wrap:anywhere]"
              >
                {children}
              </a>
            );
          },
          img: ({ src, alt }) => {
            const safeSrc = sanitizeMarkdownUrl(typeof src === "string" ? src : "");
            if (!safeSrc) return null;
            return (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={safeSrc}
                alt={alt || ""}
                loading="lazy"
                className="max-w-full h-auto rounded-xl border border-slate-200 dark:border-zinc-800 my-2"
              />
            );
          },
          code: ({ className, children, ...props }: React.ComponentPropsWithoutRef<"code">) => {
            const lang = extractLanguageFromClassName(className);
            const rawText = extractNodeText(children);
            const codeString = rawText.replace(/\n$/, "");
            const isSvg = isSvgCode(codeString, lang);
            const isBlock = Boolean(lang || rawText.includes("\n") || isSvg);
            if (isBlock) {
              return <CodeBlock language={lang ?? (isSvg ? "svg" : undefined)} code={codeString} />;
            }
            if (isSvgFilePath(codeString)) {
              return (
                <SvgFileLink href={resolveSvgUrl(codeString)} rawHref={codeString}>
                  {children}
                </SvgFileLink>
              );
            }
            return (
              <code
                className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-[#181818] text-emerald-700 dark:text-emerald-300 font-mono text-xs border border-slate-200 dark:border-[#262626] break-words [overflow-wrap:anywhere] max-w-full"
                {...props}
              >
                {children}
              </code>
            );
          },
          p: ({ children }) => (
            <p className="mb-3 last:mb-0 leading-[1.6] text-slate-900 dark:text-[#e5e7eb]">
              {children}
            </p>
          ),
          ul: ({ children }) => (
            <ul className="list-disc pl-5 my-3 space-y-1.5 leading-[1.6] text-slate-900 dark:text-[#e5e7eb]">
              {children}
            </ul>
          ),
          ol: ({ children, start }) => (
            <ol
              start={start}
              className="list-decimal pl-5 my-3 space-y-1.5 leading-[1.6] text-slate-900 dark:text-[#e5e7eb]"
            >
              {children}
            </ol>
          ),
          li: ({ children, className }) => {
            const isTaskItem =
              typeof className === "string" && className.includes("task-list-item");
            return (
              <li
                className={
                  isTaskItem
                    ? "leading-[1.6] list-none -ml-5 flex items-start gap-2"
                    : "leading-[1.6]"
                }
              >
                {children}
              </li>
            );
          },
          input: ({ type, checked }) => {
            if (type !== "checkbox") return null;
            return (
              <input
                type="checkbox"
                checked={Boolean(checked)}
                readOnly
                disabled
                className="mt-1 h-4 w-4 shrink-0 rounded border-slate-300 dark:border-zinc-600 accent-emerald-600 dark:accent-emerald-400"
              />
            );
          },
          blockquote: ({ children }) => (
            <blockquote className="border-l-2 border-emerald-500 bg-slate-50/80 dark:bg-[#111111] pl-3.5 pr-3 py-2 my-3 italic text-slate-700 dark:text-zinc-300 rounded-r-lg">
              {children}
            </blockquote>
          ),
          hr: () => (
            <hr className="my-4 border-0 border-t border-slate-200 dark:border-[#262626]" />
          ),
          del: ({ children }) => (
            <del className="line-through text-slate-500 dark:text-zinc-400">{children}</del>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-slate-950 dark:text-white">{children}</strong>
          ),
          table: ({ children }) => (
            <div
              tabIndex={0}
              role="region"
              aria-label="Table"
              data-testid="markdown-table-wrapper"
              className="w-full max-w-full max-h-[min(500px,70vh)] overflow-x-auto overflow-y-auto overscroll-x-contain my-3 rounded-xl border border-slate-200 dark:border-[#262626] focus-visible:outline-2 focus-visible:outline-emerald-500"
            >
              <table className="min-w-full w-max sm:w-full border-separate border-spacing-0 text-left text-xs">
                {children}
              </table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="sticky top-0 z-10 bg-[#f4eff4] dark:bg-[#181818] text-slate-900 dark:text-[#e5e7eb] font-semibold">
              {children}
            </thead>
          ),
          tbody: ({ children }) => (
            <tbody className="bg-white dark:bg-black [&_tr:not(:last-child)_td]:border-b [&_tr:not(:last-child)_td]:border-slate-100 dark:[&_tr:not(:last-child)_td]:border-[#262626]">
              {children}
            </tbody>
          ),
          tr: ({ children }) => (
            <tr className="hover:bg-slate-50/70 dark:hover:bg-[#111111] transition-colors">
              {children}
            </tr>
          ),
          th: ({ children }) => (
            <th className="px-3.5 py-2.5 font-semibold text-xs tracking-wide whitespace-nowrap border-b border-slate-200 dark:border-[#262626]">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="px-3.5 py-2.5 text-xs leading-relaxed text-slate-800 dark:text-zinc-200 align-top min-w-[6rem]">
              {children}
            </td>
          ),
          h1: ({ children }) => (
            <h1 className="text-xl font-bold tracking-tight text-slate-900 dark:text-[#e5e7eb] mt-4 mb-2 first:mt-0">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="text-lg font-bold tracking-tight text-slate-900 dark:text-[#e5e7eb] mt-3.5 mb-1.5 first:mt-0">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="text-base font-semibold tracking-tight text-slate-900 dark:text-[#e5e7eb] mt-3 mb-1 first:mt-0">
              {children}
            </h3>
          ),
          h4: ({ children }) => (
            <h4 className="text-sm font-semibold tracking-tight text-slate-900 dark:text-[#e5e7eb] mt-2.5 mb-1">
              {children}
            </h4>
          ),
          h5: ({ children }) => (
            <h5 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-zinc-300 mt-2.5 mb-1">
              {children}
            </h5>
          ),
          h6: ({ children }) => (
            <h6 className="text-xs font-medium text-slate-600 dark:text-zinc-400 mt-2 mb-1">
              {children}
            </h6>
          ),
        }}
      >
        {textToRender}
      </ReactMarkdown>
      {isStreaming && (
        <span
          data-testid="stream-cursor"
          aria-hidden="true"
          className="text-emerald-600 dark:text-emerald-400 animate-pulse font-bold"
        >
          ▍
        </span>
      )}
    </div>
  );
});
