const readStart = /^(SELECT|WITH|FROM|VALUES|TABLE|SHOW|DESCRIBE|DESC|EXPLAIN|SUMMARIZE)\b/i;
const changes = /\b(UPDATE|DELETE|MERGE|COPY|ATTACH|EXPORT|IMPORT|INSTALL|LOAD|CALL|PRAGMA|SET)\b/i;

export function classifySql(statement: string) {
  // Scan from left to right so delimiters inside a quoted token never start another token.
  const tokens =
    /--[^\r\n]*|\/\*|'(?:''|[^'])*'|"(?:""|[^"])*"|['"]|\$(?:[a-z_]\w*)?\$|[^/'"$-]+|./gisy;
  let code = "";
  for (let token; (token = tokens.exec(statement));) {
    const value = token[0];
    if (value === "'" || value === '"') return "change";
    if (value === "/*") {
      let depth = 1;
      const delimiter = /\/\*|\*\//g;
      delimiter.lastIndex = tokens.lastIndex;
      while (depth) {
        const next = delimiter.exec(statement);
        if (!next) return "change";
        depth += next[0] === "/*" ? 1 : -1;
      }
      tokens.lastIndex = delimiter.lastIndex;
    } else if (value.startsWith("$") && value.endsWith("$") && value.length > 1) {
      const end = statement.indexOf(value, tokens.lastIndex);
      if (end < 0) return "change";
      tokens.lastIndex = end + value.length;
    } else if (!value.startsWith("--") && !value.startsWith("'") && !value.startsWith('"')) {
      code += value;
      continue;
    }
    code += " ";
  }
  const parts = code
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!parts.length || parts.some((part) => changes.test(part))) return "change";
  if (parts.every((part) => readStart.test(part) && !/\b(INSERT|INTO)\b/i.test(part)))
    return "read";
  if (
    parts.every(
      (part) =>
        (readStart.test(part) || /^INSERT\b/i.test(part)) &&
        !/\b(OR\s+REPLACE|ON\s+CONFLICT)\b/i.test(part),
    )
  )
    return "insert";
  return "change";
}
