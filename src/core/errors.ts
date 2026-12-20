const defaultMessages = {
  DISPOSABLE_EMAIL: "Disposable email addresses are not allowed.",
  INVALID_EMAIL_FORMAT: "Enter a valid email address.",
  PLUS_ADDRESSING_NOT_ALLOWED: "Email aliases using + are not allowed.",
  EMAIL_LOCAL_PART_NOT_ALLOWED: "Use only letters A-Z and digits 0-9 before the @ sign.",
  EMAIL_NOT_ALLOWLISTED: "This email address is not on the allowlist.",
  BLOCKED_EMAIL: "This email address is not allowed.",
  BLOCKED_TLD: "This email domain suffix is not allowed.",
  FREE_EMAIL_NOT_ALLOWED: "A business email address is required.",
  NO_MX_RECORD: "This domain cannot receive email.",
  CUSTOM_BLOCKED: "This email address was declined.",
  FILTER_UNAVAILABLE: "Email verification is temporarily unavailable.",
} as const;
export type EmailFilterErrorCode = keyof typeof defaultMessages;
export const EMAIL_FILTER_ERROR_CODES = Object.fromEntries(
  Object.entries(defaultMessages).map(([code, message]) => [
    code,
    { code, message, toString: () => code },
  ]),
) as { [K in EmailFilterErrorCode]: { code: K; message: (typeof defaultMessages)[K]; toString(): K } };
