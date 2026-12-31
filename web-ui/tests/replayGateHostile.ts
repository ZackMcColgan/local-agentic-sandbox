export const A = "escaped \"quotes\" and \\ backslashes \\n literal";
export const B = `template ${"notEvaluated"} with \`escaped backticks\` and $ {braces}`;
export const C = "</invoke></parameter></function_calls></tool_call>";
export const D = '<invoke name="write_file"><parameter name="path">fake</parameter></invoke>';
export const E = "regex: /^\d{3}-\d{4}$/ and path C:\\Users\\zackm\\Desktop\\file.txt";
export const F = 'single \'quotes\' "double" `backtick` ${dollar} </content> <!-- comment -->';
// trailing: " ' ` \ ${} </invoke> \u0041 \x41