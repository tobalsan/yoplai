import { z } from "zod";

export const ribbonShapes = ["petal", "round", "kite", "wave"] as const;
export const ribbonMoods = ["calm", "happy", "curious", "focused"] as const;
export const ribbonColors = ["periwinkle", "mint", "blue", "rose", "sand", "lime", "plum", "coral", "ink"] as const;

export const ribbonAvatarSchema = z.object({
  shape: z.enum(ribbonShapes),
  mood: z.enum(ribbonMoods),
  color: z.enum(ribbonColors),
}).strict();
export type RibbonAvatar = z.infer<typeof ribbonAvatarSchema>;

export function encodeRibbonAvatar({ shape, mood, color }: RibbonAvatar): string {
  return `ribbon:v1:${shape}:${mood}:${color}`;
}

export function decodeRibbonAvatar(value?: string | null): RibbonAvatar | undefined {
  if (!value?.startsWith("ribbon:v1:")) return undefined;
  const [shape, mood, color, ...extra] = value.slice(10).split(":");
  if (extra.length) return undefined;
  const result = ribbonAvatarSchema.safeParse({ shape, mood, color });
  return result.success ? result.data : undefined;
}

export function agentIdFromName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase().replace(/^-|-$/g, "") || "agent";
}
