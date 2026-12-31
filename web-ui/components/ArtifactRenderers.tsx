"use client";

import React, { useEffect, useState } from "react";
import { Check, ChevronRight, Copy, Download } from "lucide-react";
import { copyText } from "../lib/clipboard";
import { SvgViewer } from "./SvgViewer";
import { isSvgCode } from "../lib/svgUtils";
import { inferAttachmentMimeType } from "../lib/attachmentMime";
import { useCanvas } from "./CanvasContext";
import type { CanvasArtifact } from "../lib/canvas";

export function highlightTokens(code: string, language?: string): React.ReactNode[] {
  // Zero-dependency syntax highlighter tuned for OLED true black and light mode.
  // Respects Design Lock #1 (no blue/sky/cyan/indigo/purple/violet/amber/yellow):
  // emerald keywords, teal strings, bold neutral literals, rose diff deletions, zinc comments.
  const lines = code.split("\n");
  const lang = (language || "").toLowerCase();

  return lines.map((line, lineIdx) => {
    // Diff / patch
    if (lang === "diff" || lang === "patch") {
      if (line.startsWith("+++") || line.startsWith("---")) {
        return (
          <span
            key={lineIdx}
            className="block leading-5 text-slate-600 dark:text-zinc-400 font-semibold"
          >
            {line}
          </span>
        );
      }
      if (line.startsWith("@@")) {
        return (
          <span
            key={lineIdx}
            className="block leading-5 text-slate-700 dark:text-zinc-200 font-bold"
          >
            {line}
          </span>
        );
      }
      if (line.startsWith("+")) {
        return (
          <span
            key={lineIdx}
            className="block leading-5 text-emerald-800 dark:text-emerald-300 bg-emerald-500/10"
          >
            {line}
          </span>
        );
      }
      if (line.startsWith("-")) {
        return (
          <span
            key={lineIdx}
            className="block leading-5 text-rose-800 dark:text-rose-300 bg-rose-500/10"
          >
            {line}
          </span>
        );
      }
      return (
        <span key={lineIdx} className="block leading-5">
          {line}
        </span>
      );
    }

    // XML / SVG / HTML
    if (lang === "xml" || lang === "svg" || lang === "html" || lang === "xhtml") {
      const parts = line.split(/(<!--.*?-->|<\/?[a-zA-Z0-9:-]+|"[^"]*"|'[^']*'|\/>|>)/g);
      return (
        <span key={lineIdx} className="block leading-5">
          {parts.map((p, pIdx) => {
            if (/^<!--.*-->$/.test(p)) {
              return (
                <span key={pIdx} className="text-slate-500 dark:text-zinc-400 italic">
                  {p}
                </span>
              );
            }
            if (/^<\/?[a-zA-Z0-9:-]+$/.test(p)) {
              return (
                <span key={pIdx} className="text-emerald-700 dark:text-emerald-400 font-semibold">
                  {p}
                </span>
              );
            }
            if (/^["'].*["']$/.test(p)) {
              return (
                <span key={pIdx} className="text-teal-700 dark:text-teal-300">
                  {p}
                </span>
              );
            }
            if (p === ">" || p === "/>") {
              return (
                <span key={pIdx} className="text-slate-500 dark:text-zinc-400 font-semibold">
                  {p}
                </span>
              );
            }
            return <span key={pIdx}>{p}</span>;
          })}
        </span>
      );
    }

    // JSON
    if (lang === "json" || lang === "jsonc") {
      const parts = line.split(
        /(\/\/.*$|"[^"\\]*(?:\\.[^"\\]*)*"\s*:|"[^"\\]*(?:\\.[^"\\]*)*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?)/g
      );
      return (
        <span key={lineIdx} className="block leading-5">
          {parts.map((p, pIdx) => {
            if (/^\/\//.test(p)) {
              return (
                <span key={pIdx} className="text-slate-500 dark:text-zinc-400 italic">
                  {p}
                </span>
              );
            }
            if (/^"[^"\\]*(?:\\.[^"\\]*)*"\s*:$/.test(p)) {
              return (
                <span key={pIdx} className="text-emerald-800 dark:text-emerald-300 font-semibold">
                  {p}
                </span>
              );
            }
            if (/^"[^"\\]*(?:\\.[^"\\]*)*"$/.test(p)) {
              return (
                <span key={pIdx} className="text-teal-700 dark:text-teal-300">
                  {p}
                </span>
              );
            }
            if (/^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(p)) {
              return (
                <span key={pIdx} className="text-slate-900 dark:text-zinc-100 font-bold">
                  {p}
                </span>
              );
            }
            return <span key={pIdx}>{p}</span>;
          })}
        </span>
      );
    }

    // YAML
    if (lang === "yaml" || lang === "yml") {
      const parts = line.split(
        /(#.*$|^\s*-?\s*[a-zA-Z0-9_.-]+(?=:)|"[^"]*"|'[^']*'|\b(?:true|false|null)\b|\b\d+(?:\.\d+)?\b)/g
      );
      return (
        <span key={lineIdx} className="block leading-5">
          {parts.map((p, pIdx) => {
            if (/^#/.test(p)) {
              return (
                <span key={pIdx} className="text-slate-500 dark:text-zinc-400 italic">
                  {p}
                </span>
              );
            }
            if (/^"[^"]*"$|^'[^']*'$/.test(p)) {
              return (
                <span key={pIdx} className="text-teal-700 dark:text-teal-300">
                  {p}
                </span>
              );
            }
            if (/^(?:true|false|null|\d+(?:\.\d+)?)$/.test(p)) {
              return (
                <span key={pIdx} className="text-slate-900 dark:text-zinc-100 font-bold">
                  {p}
                </span>
              );
            }
            if (pIdx === 1 && /^\s*-?\s*[a-zA-Z0-9_.-]+$/.test(p) && line.includes(":")) {
              return (
                <span key={pIdx} className="text-emerald-700 dark:text-emerald-400 font-semibold">
                  {p}
                </span>
              );
            }
            return <span key={pIdx}>{p}</span>;
          })}
        </span>
      );
    }

    // General JS/TS/Python/Bash/PowerShell/SQL/Go/Rust/CSS keywords, strings, literals, comments
    const tokenRegex =
      /(\/\/.*$|\/\*.*?\*\/|#.*$|--\s.*$)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(const|let|var|function|return|import|from|export|default|class|interface|type|extends|implements|new|async|await|if|elif|else|switch|case|break|continue|for|while|do|try|catch|finally|throw|typeof|instanceof|in|of|def|print|self|lambda|with|as|pass|raise|yield|fn|pub|struct|enum|impl|match|mut|mod|use|package|func|go|defer|chan|SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|TABLE|INDEX|JOIN|LEFT|RIGHT|INNER|ON|GROUP|ORDER|BY|LIMIT|AND|OR|NOT|AS|select|from|where|insert|into|values|update|set|delete|create|table|index|join|left|right|inner|on|group|order|by|limit|and|or|not|echo|exit|fi|then|done|esac|foreach|param|function|Get-[A-Za-z]+|Set-[A-Za-z]+|New-[A-Za-z]+|Test-[A-Za-z]+|Select-[A-Za-z]+)\b|\b(true|false|null|undefined|None|True|False|\d+(?:\.\d+)?)\b/g;
    const tokens: React.ReactNode[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = tokenRegex.exec(line)) !== null) {
      if (match.index > lastIndex) {
        tokens.push(line.slice(lastIndex, match.index));
      }
      if (match[1]) {
        tokens.push(
          <span key={match.index} className="text-slate-500 dark:text-zinc-400 italic">
            {match[1]}
          </span>
        );
      } else if (match[2]) {
        tokens.push(
          <span key={match.index} className="text-teal-700 dark:text-teal-300">
            {match[2]}
          </span>
        );
      } else if (match[3]) {
        tokens.push(
          <span key={match.index} className="text-emerald-700 dark:text-emerald-400 font-semibold">
            {match[3]}
          </span>
        );
      } else if (match[4]) {
        tokens.push(
          <span key={match.index} className="text-slate-900 dark:text-zinc-100 font-bold">
            {match[4]}
          </span>
        );
      }
      lastIndex = tokenRegex.lastIndex;
    }
    if (lastIndex < line.length) {
      tokens.push(line.slice(lastIndex));
    }

    return (
      <span key={lineIdx} className="block leading-5">
        {tokens.length > 0 ? tokens : line}
      </span>
    );
  });
}

export interface CodeBlockProps {
  language?: string;
  code: string;
  filename?: string;
}

function extractSvgFilename(code: string): string {
  const titleMatch = code.match(/<title[^>]*>([^<]+)<\/title>/i);
  const ariaMatch = code.match(/aria-label=["']([^"']+)["']/i);
  const raw = (titleMatch?.[1] || ariaMatch?.[1] || "").trim();
  if (!raw) return "diagram.svg";
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug ? `${slug}.svg` : "diagram.svg";
}

export function CodeBlock({ language, code, filename }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [copyStatus, setCopyStatus] = useState("");
  const [isExpanded, setIsExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<"preview" | "code">("preview");
  const canvas = useCanvas();

  const isSvg = isSvgCode(code, language);
  const isHtml =
    language === "html" ||
    code.trim().startsWith("<!DOCTYPE html") ||
    code.trim().startsWith("<html");
  const langDisplay = language ? language.toLowerCase() : isSvg ? "svg" : "text";
  const resolvedFilename =
    filename ||
    (isSvg
      ? extractSvgFilename(code)
      : isHtml
        ? "index.html"
        : `snippet.${langDisplay === "text" ? "txt" : langDisplay || "txt"}`);
  const lines = code.split("\n");
  const showLineNumbers = lines.length >= 3;
  const isLong = lines.length > 20;

  // Canvas door (uir-2): when the canvas is enabled and a provider is
  // mounted, this card can open the artifact beside the chat. With the flag
  // off (or no provider) nothing here renders — the inline card is the
  // fallback, byte for byte.
  const canvasArtifact: CanvasArtifact | null = canvas?.enabled
    ? {
        kind: "file",
        id: `file:${resolvedFilename}`,
        filename: resolvedFilename,
        language: langDisplay,
        code,
      }
    : null;
  const canvasBadge = canvasArtifact ? canvas?.unseenUpdate(canvasArtifact) : false;

  useEffect(() => {
    if (canvasArtifact) canvas?.syncArtifact(canvasArtifact);
    // Only the code content changing matters for the live sync.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code]);

  const canvasAffordance = canvasArtifact ? (
    <>
      {canvasBadge && (
        <span
          data-testid="canvas-update-badge"
          className="px-2 py-0.5 rounded-full border border-emerald-600/50 dark:border-emerald-500/60 bg-white/85 dark:bg-[rgba(9,9,11,0.85)] text-emerald-700 dark:text-[#34d399] text-[11px] font-bold whitespace-nowrap"
        >
          ↻ Updated · file changed
        </span>
      )}
      <button
        type="button"
        data-testid="canvas-open"
        onClick={() => canvas?.openCanvas(canvasArtifact)}
        className="flex items-center gap-0.5 font-semibold text-emerald-700 dark:text-emerald-300 hover:text-emerald-800 dark:hover:text-emerald-200 transition-colors whitespace-nowrap"
        title="Open in canvas"
      >
        <span>Open</span>
        <ChevronRight className="h-3.5 w-3.5" />
      </button>
    </>
  ) : null;

  const lastAnnouncedRef = React.useRef("");
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyText(code);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    let msg = ok ? "Copied" : "Copy failed";
    // Ensure repeated identical messages remain announced by VoiceOver
    if (msg === lastAnnouncedRef.current) {
      msg += "\u00A0";
    }
    lastAnnouncedRef.current = msg;
    setCopied(ok);
    setCopyStatus(msg);
    copyTimerRef.current = setTimeout(() => {
      setCopied(false);
      setCopyStatus("");
      copyTimerRef.current = null;
    }, 2000);
  };

  const handleDownload = () => {
    const dlName = resolvedFilename;
    const mime = isHtml ? "text/html" : inferAttachmentMimeType(dlName);
    const blob = new Blob([code], { type: `${mime};charset=utf-8` });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = dlName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(blobUrl);
  };
  // If this is standalone HTML, support Preview | Code tabs with sandboxed iframe (defense-in-depth before SVG)
  if (isHtml) {
    return (
      <div className="my-3 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden shadow-xs">
        <div className="flex items-center justify-between px-3.5 py-2 bg-slate-50 dark:bg-zinc-900 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-mono text-slate-600 dark:text-zinc-400">
          <div className="flex items-center gap-2">
            <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
              {filename || "index.html"}
            </span>
            <div className="flex items-center rounded-lg bg-slate-200/70 dark:bg-zinc-800 p-0.5 text-[10px]">
              <button
                type="button"
                onClick={() => setActiveTab("preview")}
                className={`px-2 py-0.5 rounded ${activeTab === "preview" ? "bg-white dark:bg-zinc-700 text-emerald-800 dark:text-emerald-300 font-bold" : "text-slate-500 dark:text-zinc-400"}`}
              >
                Preview
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("code")}
                className={`px-2 py-0.5 rounded ${activeTab === "code" ? "bg-white dark:bg-zinc-700 text-emerald-800 dark:text-emerald-300 font-bold" : "text-slate-500 dark:text-zinc-400"}`}
              >
                Code
              </button>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {canvasAffordance}
            {isLong && activeTab === "code" && (
              <button
                type="button"
                onClick={() => setIsExpanded(!isExpanded)}
                className="hover:text-slate-900 dark:hover:text-white transition-colors text-[10px] font-medium"
                title={isExpanded ? "Collapse code block" : "Expand code block"}
              >
                {isExpanded ? "Collapse" : "Expand"}
              </button>
            )}
            <button
              type="button"
              data-testid="code-copy-btn"
              onClick={handleCopy}
              className="min-h-[28px] min-w-[28px] sm:min-h-[24px] sm:min-w-[24px] inline-flex items-center justify-center gap-1.5 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
              title="Copy code"
              aria-label={copied ? "Copied" : "Copy HTML code"}
            >
              {copied ? (
                <>
                  <Check
                    className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400"
                    aria-hidden="true"
                  />
                  <span className="text-emerald-600 dark:text-emerald-400 font-medium">Copied</span>
                </>
              ) : (
                <>
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Copy</span>
                </>
              )}
            </button>
            <span role="status" aria-live="polite" className="sr-only">
              {copyStatus}
            </span>
            <button
              type="button"
              onClick={handleDownload}
              className="flex items-center gap-1.5 hover:text-slate-900 dark:hover:text-white transition-colors"
              title="Download file"
            >
              <Download className="h-3.5 w-3.5" />
              <span>Download</span>
            </button>
          </div>
        </div>

        {activeTab === "preview" ? (
          <div className="p-2 bg-white dark:bg-black min-h-[220px]">
            <iframe
              srcDoc={code}
              sandbox="allow-scripts"
              className="w-full h-64 border-0 rounded-xl bg-white"
              title="HTML Artifact Preview"
            />
          </div>
        ) : (
          <div className="relative">
            <div
              className={`flex overflow-x-auto text-xs font-mono p-3.5 leading-relaxed bg-slate-50 dark:bg-zinc-900 ${
                !isExpanded && isLong ? "max-h-[400px] overflow-y-auto" : ""
              }`}
            >
              {showLineNumbers && (
                <div className="select-none pr-3.5 mr-3.5 border-r border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 text-right text-[11px] font-mono leading-5">
                  {lines.map((_, i) => (
                    <div key={i}>{i + 1}</div>
                  ))}
                </div>
              )}
              <pre className="overflow-x-auto text-slate-900 dark:text-zinc-100 flex-1">
                <code>{highlightTokens(code, langDisplay)}</code>
              </pre>
            </div>
            {!isExpanded && isLong && (
              <div
                className="pointer-events-none absolute bottom-0 left-0 right-0 h-10 bg-gradient-to-t from-slate-50 dark:from-zinc-900 to-transparent"
                aria-hidden="true"
              />
            )}
          </div>
        )}
      </div>
    );
  }

  // If this is an SVG and user hasn't toggled away, SvgViewer handles preview + code
  if (isSvg) {
    return (
      <div className="my-3">
        {canvasAffordance && (
          <div className="flex items-center justify-end gap-2 mb-1.5 text-[11px] font-mono">
            {canvasAffordance}
          </div>
        )}
        <SvgViewer
          code={code}
          title={filename || `${langDisplay.toUpperCase()} Vector Graphic`}
          initialTab="preview"
          allowFullscreen={true}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="code-block"
      className="my-3 w-full max-w-full min-w-0 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-black overflow-hidden shadow-xs"
    >
      <div className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-50 dark:bg-zinc-900 border-b border-slate-200 dark:border-zinc-800 text-[11px] font-mono text-slate-600 dark:text-zinc-400 min-w-0">
        <div className="flex items-center gap-2 min-w-0 overflow-hidden">
          {filename && (
            <span className="font-semibold text-slate-800 dark:text-zinc-200 truncate">
              {filename}
            </span>
          )}
          <span className="text-emerald-700 dark:text-emerald-400 font-semibold shrink-0">
            {langDisplay === "text" ? "plain text" : langDisplay}
          </span>
          {isLong && (
            <span className="text-[10px] text-slate-500 dark:text-zinc-400 shrink-0">
              ({lines.length} lines)
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          {canvasAffordance}
          {isLong && (
            <button
              type="button"
              onClick={() => setIsExpanded(!isExpanded)}
              className="hover:text-slate-900 dark:hover:text-white transition-colors text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-200/60 dark:bg-zinc-800/80 whitespace-nowrap"
              title={isExpanded ? "Collapse code block" : "Expand code block"}
            >
              {isExpanded ? "Collapse" : "Expand"}
            </button>
          )}
          <button
            type="button"
            data-testid="code-copy-btn"
            onClick={handleCopy}
            className="min-h-[28px] min-w-[28px] sm:min-h-[24px] sm:min-w-[24px] inline-flex items-center justify-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer whitespace-nowrap"
            title="Copy code"
            aria-label={
              copied ? "Copied" : `Copy ${langDisplay === "text" ? "text" : langDisplay} code`
            }
          >
            {copied ? (
              <>
                <Check
                  className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400"
                  aria-hidden="true"
                />
                <span className="text-emerald-600 dark:text-emerald-400 font-medium">Copied</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Copy</span>
              </>
            )}
          </button>
          <span role="status" aria-live="polite" className="sr-only">
            {copyStatus}
          </span>
          <button
            type="button"
            onClick={handleDownload}
            className="min-h-[28px] min-w-[28px] sm:min-h-[24px] sm:min-w-[24px] inline-flex items-center justify-center gap-1 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer whitespace-nowrap"
            title="Download file"
            aria-label={`Download ${resolvedFilename}`}
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Download</span>
          </button>
        </div>
      </div>

      <div className="relative w-full max-w-full min-w-0">
        <div
          tabIndex={0}
          role="region"
          aria-label={`${resolvedFilename} code block`}
          className={`flex w-full max-w-full min-w-0 overflow-x-auto overscroll-x-contain text-xs font-mono p-3.5 leading-relaxed bg-slate-50 dark:bg-black focus-visible:outline-2 focus-visible:outline-emerald-500 ${
            !isExpanded && isLong ? "max-h-[400px] overflow-y-auto" : ""
          }`}
        >
          {showLineNumbers && (
            <div
              aria-hidden="true"
              className="select-none shrink-0 pr-3.5 mr-3.5 border-r border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 text-right text-[11px] font-mono leading-5"
            >
              {lines.map((_, i) => (
                <div key={i}>{i + 1}</div>
              ))}
            </div>
          )}
          <pre className="min-w-0 flex-1 whitespace-pre text-slate-900 dark:text-zinc-100">
            <code data-code={code}>{highlightTokens(code, langDisplay)}</code>
          </pre>
        </div>
        {!isExpanded && isLong && (
          <div
            className="pointer-events-none absolute bottom-0 left-0 right-0 h-10 bg-gradient-to-t from-slate-50 dark:from-black to-transparent"
            aria-hidden="true"
          />
        )}
      </div>
    </div>
  );
}

export const CodeBlockWithCopy = CodeBlock;

export function SvgRendererBlock({
  code,
  title,
  initialTab = "preview",
  allowFullscreen = true,
}: {
  code: string;
  title?: string;
  initialTab?: "preview" | "code";
  allowFullscreen?: boolean;
}) {
  return (
    <div className="my-3">
      <SvgViewer
        code={code}
        title={title || "SVG Vector Graphic"}
        initialTab={initialTab}
        allowFullscreen={allowFullscreen}
      />
    </div>
  );
}

export function MermaidBlock({ code, title }: { code: string; title?: string }) {
  return <CodeBlock language="mermaid" code={code} filename={title || "diagram.mmd"} />;
}
