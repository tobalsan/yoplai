import { oauthErrorHtml, oauthSuccessHtml } from "@earendil-works/pi-ai/utils/oauth-page";
import { expect, it } from "vitest";

it("renders Yoplai sign-in results with the provider's message and error details", () => {
  const success = oauthSuccessHtml("You can return to the desktop app.");
  expect(success).toContain("You are signed in");
  expect(success).toContain("You can return to the desktop app.");

  const error = oauthErrorHtml("The provider denied consent.", "access_denied");
  expect(error).toContain("Sign-in failed");
  expect(error).toContain("The provider denied consent.");
  expect(error).toContain("access_denied");

  for (const html of [success, error]) {
    expect(html).not.toMatch(/Authentication successful|Authentication failed|#F09082/i);
  }
});
