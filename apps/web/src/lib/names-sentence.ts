/** "Ray", "Ray and Connie", "Ray, Connie and 2 more". */
export function namesSentence(names: string[]) {
  if (names.length <= 2) return names.join(" and ");
  return names.slice(0, 2).join(", ") + " and " + (names.length - 2) + " more";
}
