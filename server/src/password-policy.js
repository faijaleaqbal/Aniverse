import { createHash } from "node:crypto";
import { PASSWORD_MIN, PASSWORD_MAX } from "./config.js";
import { ApiError, badRequest } from "./utils.js";

export const passwordGuidance = {
  minLength: PASSWORD_MIN,
  maxLength: PASSWORD_MAX,
  guidance: "Use a unique passphrase of several unrelated words or a password manager-generated password.",
};

let testFetch;
export function setPasswordRangeFetchForTests(fetchImpl) {
  if (process.env.NODE_ENV !== "test") throw new Error("Test-only password range transport");
  testFetch = fetchImpl;
}

export async function isBreachedPassword(password, fetchImpl = testFetch || fetch) {
  const digest = createHash("sha1").update(password, "utf8").digest("hex").toUpperCase();
  const prefix = digest.slice(0, 5);
  const suffix = digest.slice(5);
  try {
    const response = await fetchImpl(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { "Add-Padding": "true", "User-Agent": "AniFlick" },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("range check failed");
    const lines = (await response.text()).trim().split(/\r?\n/);
    if (!lines.length || !lines.every(line => /^[A-F0-9]{35}:\d+$/.test(line))) throw new Error("invalid range response");
    return lines.some(line => line.startsWith(suffix + ":") && Number(line.split(":")[1]) > 0);
  } catch {
    throw new ApiError(503, "PASSWORD_CHECK_UNAVAILABLE", "Password safety check temporarily unavailable. Please try again.");
  }
}

export async function validateNewPassword(password) {
  if (typeof password !== "string" || Array.from(password).length < PASSWORD_MIN || Array.from(password).length > PASSWORD_MAX) {
    throw badRequest(`Password must be between ${PASSWORD_MIN} and ${PASSWORD_MAX} characters.`, passwordGuidance);
  }
  if (await isBreachedPassword(password)) {
    throw badRequest("This password appears in a known data breach. Choose a different passphrase.", passwordGuidance);
  }
}
