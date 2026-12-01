import type { CheckContext } from "../core/engine";

export interface EndpointContext {
  readonly path: string;
  readonly body: unknown;
  readonly query: Readonly<Record<string, unknown>>;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface EndpointRule {
  field: string | ((ctx: EndpointContext) => string | string[] | undefined);
  intent?: CheckContext["intent"];
  when?: (ctx: EndpointContext) => boolean;
}
export type EndpointMap = Record<string, EndpointRule | string | false>;

export function resolveEndpoints(overrides?: EndpointMap | ((defaults: EndpointMap) => EndpointMap)) {
  const defaults: EndpointMap = {
    "/sign-up/email": { field: "email", intent: "signup" },
    "/sign-in/magic-link": { field: "email", intent: "signin-or-signup" },
    "/email-otp/send-verification-otp": {
      field: "email",
      intent: "signin-or-signup",
      when: ({ body }) => {
        const type = readField(body, "type");
        return type === "sign-in" || type === "email-verification";
      },
    },
    "/change-email": { field: "newEmail", intent: "change-email" },
    "/email-otp/request-email-change": {
      field: "newEmail",
      intent: "change-email",
    },
    "/organization/invite-member": { field: "email", intent: "invite" },
  };
  const entries = typeof overrides === "function" ? overrides(defaults) : { ...defaults, ...overrides };
  return new Map<string, false | EndpointRule>(
    Object.entries(entries).map(([path, rule]) => [
      path,
      typeof rule === "string" ? { field: rule } : rule,
    ]),
  );
}

export function readField(body: unknown, path: string): unknown {
  let value = body;
  for (const key of path.split(".")) {
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
