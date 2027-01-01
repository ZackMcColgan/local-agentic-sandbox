export interface SuggestionChip {
  id: string;
  label: string;
  prompt: string;
  category: "workflow" | "debug" | "review" | "docs";
}

export const DEFAULT_SUGGESTION_CHIPS: SuggestionChip[] = [
  {
    id: "summarize-thread",
    label: "Summarize this thread",
    prompt: "Summarize the current thread and list open action items.",
    category: "workflow",
  },
  {
    id: "next-step",
    label: "Suggest next step",
    prompt: "Based on the current state, suggest the single best next step.",
    category: "workflow",
  },
  {
    id: "find-failing-test",
    label: "Find failing tests",
    prompt: "Run the test suite and identify the failing tests with root causes.",
    category: "debug",
  },
  {
    id: "review-diff",
    label: "Review the diff",
    prompt: "Review the current git diff for bugs, style issues, and missing tests.",
    category: "review",
  },
  {
    id: "write-doc",
    label: "Document this module",
    prompt: "Write concise documentation for the module I am looking at.",
    category: "docs",
  },
];

export function getSuggestionChips(category?: SuggestionChip["category"]): SuggestionChip[] {
  const chips = DEFAULT_SUGGESTION_CHIPS;
  return category ? chips.filter((chip) => chip.category === category) : [...chips];
}
