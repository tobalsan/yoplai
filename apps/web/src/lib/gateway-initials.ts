/** Short gateway mark for narrow places: "Mac-Studio" -> "MS", "studio" -> "ST". */
export function gatewayInitials(gateway: string): string {
  const parts = gateway.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean);
  const letters = parts.length === 1 ? parts[0].slice(0, 2) : parts.map((part) => part[0]).join("").slice(0, 3);
  return letters.toUpperCase();
}
