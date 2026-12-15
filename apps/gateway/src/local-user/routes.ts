import { isProfileEmail, profileFieldErrors, profilePhotoError, profilePhotoLimit } from "@yoplai/shared/local-profile";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { isExtensionLoaded } from "../extensions/registry.js";
import { acceptsProfilePhoto, localProfile, matchesProfilePhoto, readLocalPhoto, saveLocalPhoto } from "./profile.js";
import { saveLocalProfile } from "./settings.js";

export const localProfileRoutes = new Hono();
const profile = "/me/profile";
const photo = profile + "/photo";
const singleUserOnly: MiddlewareHandler = async (c, next) => isExtensionLoaded("multiUser") ? c.notFound() : next();
localProfileRoutes.use(profile, singleUserOnly);
localProfileRoutes.use(photo, singleUserOnly);
localProfileRoutes.get(profile, (c) => c.json(localProfile()));
localProfileRoutes.patch(profile, async (c) => {
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || !("name" in body || "email" in body)) {
    return c.json({ error: "Supply a name or email." }, 400);
  }
  const change: { name?: string; email?: string } = {};
  if ("name" in body) {
    if (typeof body.name !== "string" || !body.name.trim()) {
      return c.json({ field: "name", error: profileFieldErrors.name }, 400);
    }
    change.name = body.name.trim();
  }
  if ("email" in body) {
    if (typeof body.email !== "string" || !isProfileEmail(body.email)) {
      return c.json({ field: "email", error: profileFieldErrors.email }, 400);
    }
    change.email = body.email.trim();
  }
  return c.json(await saveLocalProfile(change));
});

localProfileRoutes.get(photo, async (c) => {
  const image = await readLocalPhoto();
  if (!image) return c.notFound();
  return c.body(new Uint8Array(image.bytes), 200, {
    "Content-Type": image.type,
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox",
  });
});
localProfileRoutes.put(photo,
  (c, next) => acceptsProfilePhoto(c.req.header("Content-Type") ?? "")
    ? next()
    : c.json({ error: profilePhotoError }, 415),
  bodyLimit({ maxSize: profilePhotoLimit, onError: (c) => c.json({ error: profilePhotoError }, 413) }),
  async (c) => {
    const type = c.req.header("Content-Type") ?? "";
    const bytes = Buffer.from(await c.req.arrayBuffer());
    if (!matchesProfilePhoto(type, bytes)) return c.json({ error: profilePhotoError }, 415);
    return c.json(await saveLocalPhoto(type, bytes));
  },
);
localProfileRoutes.delete(photo, async (c) => c.json(await saveLocalPhoto()));
