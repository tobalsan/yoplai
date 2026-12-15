export function isProfileEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

export const profileFieldErrors = {
  name: "Enter your name.",
  email: "Enter an email like name@example.com.",
};

export type LocalProfile = {
  name: string | null;
  email: string | null;
  photoUrl: string | null;
  gravatarUrl: string | null;
};

export const profilePhotoTypes = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
export const profilePhotoLimit = 5 * 1024 * 1024;
export const profilePhotoError = "Use a PNG, JPEG, WebP or GIF image under 5 MB.";
