export function isLiteralKey(key: unknown): key is string {
  return typeof key === "string" && key.length > 0 && key === key.trim() && !key.startsWith("!") && !/\$\{[^}]*\}|\$[A-Za-z_]/.test(key) && [...key].every((char) => char.charCodeAt(0) > 32 && char.charCodeAt(0) !== 127);
}

export function isAnthropicOAuthToken(value: unknown): value is string {
  // Pi also treats this marker as OAuth when it occurs inside the token.
  return typeof value === "string" && value.includes("sk-ant-oat");
}
