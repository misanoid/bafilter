import { betterAuth } from "better-auth";
import { createAuthClient } from "better-auth/client";
import { emailFilter, type EmailFilterPlugin } from "@misanoid/bafilter";
import { emailFilterClient } from "@misanoid/bafilter/client";

// Typechecked against the built public exports in each peer compatibility job.
function assertInferredRoutes() {
  const disabled = betterAuth({ plugins: [emailFilter()] });
  // @ts-expect-error checkEndpoint defaults to false.
  void disabled.api.emailFilterCheck;
  const enabled = betterAuth({
    plugins: [
      emailFilter({ checkEndpoint: true, allowlistMode: "require", allowlist: ["example.com"] }),
    ],
  });
  void enabled.api.emailFilterCheck({ body: { email: "user@example.com" } });
  // Inline callbacks must be typed without annotations.
  const callbacks = betterAuth({
    plugins: [
      emailFilter({
        customCheck: ({ email, intent }) => intent === "invite" || email.length > 3,
        onBlocked: (event) => console.info(event.code.length, event.mode),
        endpoints: {
          "/my-plugin/lookup": {
            field: ({ query }) => (typeof query.email === "string" ? query.email : undefined),
            when: (ctx) => ctx.path.length > 0,
          },
        },
      }),
      emailFilter({ endpoints: (defaults) => ({ ...defaults, "/admin/create-user": "email" }) }),
    ],
  });
  const wrapped = (): EmailFilterPlugin =>
    emailFilter({ customCheck: ({ email }) => email.length > 3 });
  const annotated: EmailFilterPlugin<{ checkEndpoint: true }> = emailFilter({
    checkEndpoint: true,
    onBlocked: ({ code }) => console.info(code.length),
  });
  void wrapped;
  void betterAuth({ plugins: [annotated] }).api.emailFilterCheck({ body: { email: "a@b.com" } });
  // @ts-expect-error callbacks alone do not enable the check endpoint.
  void callbacks.api.emailFilterCheck;
  const client = createAuthClient({
    plugins: [emailFilterClient<{ checkEndpoint: true }>()],
  });
  void client.emailFilter.check({ email: "user@example.com" });
  const disposableCode: "DISPOSABLE_EMAIL" = client.$ERROR_CODES.DISPOSABLE_EMAIL.code;
  void disposableCode;
  const allowlistCode: "EMAIL_NOT_ALLOWLISTED" = client.$ERROR_CODES.EMAIL_NOT_ALLOWLISTED.code;
  void allowlistCode;
  // @ts-expect-error The published endpoint must preserve its string input type.
  void client.emailFilter.check({ email: 123 });
  const noClientCheck = createAuthClient({ plugins: [emailFilterClient()] });
  // @ts-expect-error preflight is absent from an unconfigured client.
  void noClientCheck.emailFilter.check;
}
void assertInferredRoutes;
