package com.operator.android.ui

import org.json.JSONObject
import java.util.Locale

/** Result of parsing and stripping raw `<tool_call>` / `<function=...>` XML from assistant text. */
data class ParsedToolXml(
  val cleanText: String,
  val toolPhases: List<ToolPhase>
)

private val XML_CALL_REGEX =
  Regex(
    """<((?:antml:)?(?:invoke|function))(?:\s+name=|=)["']?([A-Za-z0-9_.-]+)["']?[^>]*(?:/>|>([\s\S]*?)</\1>)""",
    RegexOption.IGNORE_CASE
  )
private val PARAM_XML_REGEX =
  Regex(
    """<((?:antml:)?(?:parameter|param|arg))(?:\s+name=|=)["']?([A-Za-z0-9_.-]+)["']?[^>]*>([\s\S]*?)</\1>""",
    RegexOption.IGNORE_CASE
  )
private val TOOL_CALL_BLOCK_REGEX =
  Regex("""<tool_call\b[^>]*>([\s\S]*?)</tool_call>""", RegexOption.IGNORE_CASE)
private val FUNCTION_CALLS_BLOCK_REGEX =
  Regex("""<((?:antml:)?function_calls?)\b[^>]*>([\s\S]*?)</\1>""", RegexOption.IGNORE_CASE)
private val EXTRA_XML_TOOL_BLOCK_REGEX =
  Regex("""<(tool_use|tool_code|tool_result|tool_response)\b[^>]*>([\s\S]*?)</\1>""", RegexOption.IGNORE_CASE)
private val SPECIAL_TOKEN_TOOL_REGEX =
  Regex(
    """<\|(?:tool_calls_section_begin\|>[\s\S]*?(?:<\|tool_calls_section_end\|>|$)|tool_call\|>[\s\S]*?(?:<\|/tool_call\|>|$)|call\|>[\s\S]*?(?:<\|/call\|>|$)|plugin\|>[\s\S]*?(?:<\|/plugin\|>|$))""",
    RegexOption.IGNORE_CASE
  )
private val FENCED_TOOL_BLOCK_REGEX =
  Regex("""```(?:tool_call|function_call|tool_code|tool_use)\b[\s\S]*?(?:```|$)""", RegexOption.IGNORE_CASE)
private val BRACKET_TOOL_EXTRACT_REGEX =
  Regex(
    """\[(?:Tool(?:\s+(?:Call|Use|Execution))?|Calling\s+tool|Using\s+tool|Function(?:\s+Call)?|tool_call)\s*:\s*([A-Za-z0-9_.-]+)(?:\s*(?:\(([^)]*)\)|(\{[^}]*\})|:\s*([^\]]+)))?\s*\]""",
    RegexOption.IGNORE_CASE
  )
private val BRACKET_TOOL_STRIP_REGEX =
  Regex(
    """\[(?:Tool(?:\s+(?:Call|Use|Result|Output|Execution))?|Calling\s+tool|Using\s+tool|Function(?:\s+Call)?|tool_call)\s*:(?:[^\[\]]|\[[^\[\]]*\])*\]""",
    RegexOption.IGNORE_CASE
  )
private val UNCLOSED_BRACKET_TOOL_REGEX =
  Regex(
    """\[(?:Tool(?:\s+(?:Call|Use|Result|Output|Execution))?|Calling\s+tool|Using\s+tool|Function(?:\s+Call)?|tool_call)\s*:[^\]]*$""",
    RegexOption.IGNORE_CASE
  )
private val IM_START_CALLS_REGEX =
  Regex("""<\|im_start\|>(?:function_calls>|tool_call\b)[\s\S]*?(?:</(?:antml:)?(?:function_calls|invoke|tool_call)>|<\|im_end\|>|$)""", RegexOption.IGNORE_CASE)
private val UNCLOSED_TOOL_TAG_REGEX =
  Regex(
    """<(?:tool_call\b|tool_use\b|tool_code\b|tool_result\b|tool_response\b|(?:antml:)?function_calls?\b|(?:antml:)?(?:invoke|function|parameter|param|arg)(?:\s+name=|=))[\s\S]*$""",
    RegexOption.IGNORE_CASE
  )
private val RESIDUAL_TAG_REGEX =
  Regex("""</?(?:antml:)?(?:tool_call|tool_use|tool_code|tool_result|tool_response|function_calls?|invoke|function|parameter|param|arg)[^>]*>""", RegexOption.IGNORE_CASE)

/**
 * Extracts structured [ToolPhase] entries from raw XML (`<invoke name=...>`,
 * `<function=...>`, `<function name=...>`, `<function_calls>`, `<tool_call>`)
 * or JSON `<tool_call>{...}</tool_call>` blocks and strips all tool-call markup (including
 * incomplete trailing tags while streaming) so raw XML never leaks into assistant prose.
 */
fun parseAndStripToolCallXml(raw: String, markDone: Boolean = true): ParsedToolXml {
  if (raw.isEmpty()) return ParsedToolXml("", emptyList())

  val phases = mutableListOf<ToolPhase>()

  // 1. XML invocation syntax: <invoke name="NAME">...</invoke>, <function=NAME>...</function>, etc.
  for (match in XML_CALL_REGEX.findAll(raw)) {
    val toolName = match.groupValues[2].trim()
    val body = match.groupValues[3]
    val params = linkedMapOf<String, String>()
    for (pMatch in PARAM_XML_REGEX.findAll(body)) {
      val key = pMatch.groupValues[2].trim()
      val value = pMatch.groupValues[3].trim()
      if (key.isNotEmpty() && value.isNotEmpty()) {
        if (key == "arguments" && value.startsWith("{")) {
          runCatching { JSONObject(value) }.getOrNull()?.let { obj ->
            val keys = obj.keys()
            while (keys.hasNext()) {
              val k = keys.next()
              val v = obj.optString(k).trim()
              if (v.isNotEmpty()) params[k] = v
            }
          } ?: run { params[key] = value }
        } else {
          params[key] = value
        }
      }
    }
    val detail = params["url"]
      ?: params["query"]
      ?: params["path"]
      ?: params["command"]
      ?: params.values.firstOrNull()
      ?: body.trim().take(120)
    if (toolName.isNotEmpty()) {
      phases.add(ToolPhase(tool = toolName, detail = detail.take(120), done = markDone))
    }
  }

  // 2. JSON inside <tool_call>{ "name": ..., "arguments": ... }</tool_call>
  if (phases.isEmpty()) {
    for (match in TOOL_CALL_BLOCK_REGEX.findAll(raw)) {
      val inner = match.groupValues[1].trim()
      if (!inner.startsWith("{")) continue
      val json = runCatching { JSONObject(inner) }.getOrNull() ?: continue
      val name = json.optString("name").trim()
      if (name.isEmpty()) continue
      val argsObj = json.optJSONObject("arguments")
      val detail = argsObj?.let { args ->
        listOf("url", "query", "path", "command")
          .firstNotNullOfOrNull { key -> args.optString(key).trim().ifEmpty { null } }
      } ?: json.optString("arguments").trim().take(120)
      phases.add(ToolPhase(tool = name, detail = detail.take(120), done = markDone))
    }
  }

  // 3. Bracketed tool markers: [Tool: search_web], [Tool: search_web("query")], [Tool Call: ...]
  for (match in BRACKET_TOOL_EXTRACT_REGEX.findAll(raw)) {
    val name = match.groupValues[1].trim()
    if (name.isEmpty()) continue
    val rawDetail = match.groupValues[2].trim()
      .ifEmpty { match.groupValues[3].trim() }
      .ifEmpty { match.groupValues[4].trim() }
      .ifEmpty { name }
      .trim('"', '\'')
      .take(120)
    if (phases.none { it.tool == name && it.detail == rawDetail }) {
      phases.add(ToolPhase(tool = name, detail = rawDetail, done = markDone))
    }
  }

  val stripped = raw
    .replace(TOOL_CALL_BLOCK_REGEX, "")
    .replace(FUNCTION_CALLS_BLOCK_REGEX, "")
    .replace(EXTRA_XML_TOOL_BLOCK_REGEX, "")
    .replace(SPECIAL_TOKEN_TOOL_REGEX, "")
    .replace(FENCED_TOOL_BLOCK_REGEX, "")
    .replace(IM_START_CALLS_REGEX, "")
    .replace(XML_CALL_REGEX, "")
    .replace(BRACKET_TOOL_STRIP_REGEX, "")
    .replace(UNCLOSED_BRACKET_TOOL_REGEX, "")
    .replace(UNCLOSED_TOOL_TAG_REGEX, "")
    .replace(RESIDUAL_TAG_REGEX, "")
    .replace(Regex("""\n{3,}"""), "\n\n")
    .trim()

  return ParsedToolXml(cleanText = stripped, toolPhases = phases)
}

/** Formats a positive token count cleanly (e.g. 850 -> "850", 1450 -> "1.5k", 48000 -> "48k"). */
fun formatTokenCount(tokens: Long): String {
  if (tokens < 1_000L) return tokens.toString()
  if (tokens >= 10_000L || tokens % 1_000L == 0L) return "${tokens / 1_000L}k"
  return String.format(Locale.US, "%.1fk", tokens / 1_000.0)
}
