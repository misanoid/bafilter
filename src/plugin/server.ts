import type { BetterAuthOptions, BetterAuthPlugin, StandardSchemaV1 } from "better-auth";
import {
  APIError,
  type AuthEndpoint,
  createAuthEndpoint,
  createAuthMiddleware,
  getSessionFromCtx,
} from "better-auth/api";
import {
  createEmailFilter,
  type CheckContext,
  type EmailFilterEngine,
  type EngineOptions,
  type Verdict,
} from "../core/engine";
import { EMAIL_FILTER_ERROR_CODES, type EmailFilterErrorCode } from "../core/errors";
import { type EndpointContext, type EndpointMap, readField, resolveEndpoints } from "./endpoints";

export type { EndpointContext, EndpointMap, EndpointRule } from "./endpoints";

export interface CheckEndpointOptions {
  rateLimit?: { window: number; max: number };
  revealReason?: boolean;
  requireSession?: boolean;
  mx?: boolean;
}
export type BlockedEvent = Verdict & {
  code: EmailFilterErrorCode;
  mode: "block" | "dry-run";
};
export interface EmailFilterOptions extends EngineOptions {
  /** Replaces the plugin's own engine, so any engine options passed next to it are ignored. */
  engine?: EmailFilterEngine;
  endpoints?: EndpointMap | ((defaults: EndpointMap) => EndpointMap);
  existingUsers?: "check" | "skip";
  databaseHooks?: boolean | { onCreate?: boolean; onUpdate?: boolean; skipPaths?: string[] };
  mode?: "block" | "dry-run";
  onBlocked?: (event: BlockedEvent) => void | Promise<void>;
  messages?: Partial<Record<EmailFilterErrorCode, string>>;
  checkEndpoint?: boolean | CheckEndpointOptions;
}

const checkPath = "/email-filter/check" as const;
const checkBody: StandardSchemaV1<{ email: string }> = {
  "~standard": {
    version: 1,
    vendor: "bafilter",
    validate(value) {
      const email = readField(value, "email");
      return typeof email === "string"
        ? { value: { email } }
        : {
            issues: [{ message: "Expected an email string", path: ["email"] }],
          };
    },
  },
};

type CheckRoute = AuthEndpoint<
  typeof checkPath,
  { method: "POST"; body: typeof checkBody },
  { allowed: boolean; code?: EmailFilterErrorCode }
>;

function checkRoute(engine: EmailFilterEngine, options: CheckEndpointOptions): CheckRoute {
  return createAuthEndpoint(checkPath, { method: "POST", body: checkBody }, async (ctx) => {
    if (options.requireSession && !(await getSessionFromCtx(ctx))) {
      throw new APIError("UNAUTHORIZED", {
        message: "Authentication required",
      });
    }
    const result = await engine.check(ctx.body.email, {
      path: checkPath,
      intent: "custom",
      mx: options.mx ?? false,
    });
    return options.revealReason && result.code
      ? { allowed: result.allowed, code: result.code }
      : { allowed: result.allowed };
  });
}

type WithCheck = { emailFilterCheck: CheckRoute };
type EnabledCheck<O> = O extends { checkEndpoint: true | CheckEndpointOptions }
  ? WithCheck
  : Record<never, never>;
export type EmailFilterPlugin<O extends EmailFilterOptions = Record<never, never>> = Pick<
  BetterAuthPlugin,
  "init" | "hooks" | "rateLimit"
> & {
  id: "email-filter";
  $ERROR_CODES: typeof EMAIL_FILTER_ERROR_CODES;
  endpoints: EnabledCheck<O>;
};

type DbUserHooks = NonNullable<NonNullable<BetterAuthOptions["databaseHooks"]>["user"]>;
type DbContext = Parameters<NonNullable<NonNullable<DbUserHooks["update"]>["before"]>>[1];
type AuthContext = Parameters<NonNullable<BetterAuthPlugin["init"]>>[0];
type ExistingCheck = (email: string) => Promise<boolean>;

function ruleContext(ctx: {
  path?: string;
  body?: unknown;
  params?: Record<string, unknown>;
  query?: Record<string, unknown>;
}): EndpointContext {
  return {
    path: ctx.path ?? "",
    body: ctx.body,
    params: ctx.params ?? {},
    query: ctx.query ?? {},
  };
}

// Inline callbacks get their types from EmailFilterOptions. A default type argument, or inferring
// O alone from an annotated return type, would leave them untyped.
export function emailFilter<const O extends EmailFilterOptions>(
  options: O & EmailFilterOptions = {} as O,
): EmailFilterPlugin<O> {
  const engine = options.engine ?? createEmailFilter(options);
  const routes = resolveEndpoints(options.endpoints);
  const db = typeof options.databaseHooks === "object" ? options.databaseHooks : {};
  const skipPaths = new Set(db.skipPaths ?? ["/admin/create-user", "/admin/update-user"]);
  const reported = new WeakMap<object, Set<string>>();
  const mode = options.mode ?? "block";

  /** Without `isExisting` a denied address cannot pass as an existing user's. */
  async function enforce(
    email: unknown,
    context: CheckContext,
    auth: AuthContext | undefined,
    isExisting: ExistingCheck | undefined,
  ) {
    const verdict = await engine.check(email, context);
    if (verdict.allowed) return;
    if (
      options.existingUsers === "skip" &&
      isExisting &&
      typeof email === "string" &&
      (await isExisting(email))
    )
      return;

    if (options.onBlocked) {
      const eventKey = JSON.stringify([verdict.email, verdict.code]);
      let events = auth ? reported.get(auth) : undefined;
      if (!events?.has(eventKey)) {
        if (auth) {
          if (!events) {
            events = new Set();
            reported.set(auth, events);
          }
          events.add(eventKey);
        }
        try {
          await options.onBlocked({ ...verdict, mode });
        } catch {
          auth?.logger.warn("Email filter onBlocked callback failed");
        }
      }
    }
    if (mode === "block") {
      throw new APIError(
        verdict.code === "FILTER_UNAVAILABLE" ? "SERVICE_UNAVAILABLE" : "BAD_REQUEST",
        {
          code: verdict.code,
          message: options.messages?.[verdict.code] ?? EMAIL_FILTER_ERROR_CODES[verdict.code].message,
        },
      );
    }
  }

  async function enforceWrite(
    email: unknown,
    ctx: DbContext,
    fallbackIntent: "signup" | "change-email",
    isExisting?: ExistingCheck,
  ) {
    const path = ctx?.path;
    const rule = path ? routes.get(path) : undefined;
    if (rule === false || (path && skipPaths.has(path))) return;
    const applicable = rule && ctx && (!rule.when || rule.when(ruleContext(ctx)));
    const intent = applicable ? (rule.intent ?? "custom") : fallbackIntent;
    await enforce(email, { path, intent }, ctx?.context, isExisting);
  }

  const check = typeof options.checkEndpoint === "object" ? options.checkEndpoint : {};
  const exposed = options.checkEndpoint ? { emailFilterCheck: checkRoute(engine, check) } : {};
  return {
    id: "email-filter",
    $ERROR_CODES: EMAIL_FILTER_ERROR_CODES,
    endpoints: exposed as EnabledCheck<O>,
    rateLimit: options.checkEndpoint
      ? [
          {
            pathMatcher: (path) => path === checkPath,
            ...(check.rateLimit ?? { window: 60, max: 10 }),
          },
        ]
      : [],
    init(ctx) {
      if (ctx.secondaryStorage) engine.bindSecondaryStorage(ctx.secondaryStorage);
      if (options.databaseHooks === false) return;
      const user: DbUserHooks = {};
      if (db.onCreate !== false) {
        user.create = {
          before: async (data, ctx) => enforceWrite(data.email, ctx, "signup"),
        };
      }
      if (db.onUpdate !== false) {
        user.update = {
          before: async (data, request) => {
            // Better Auth does not write undefined fields, but it does write null and "".
            if (data.email === undefined) return;
            // OAuth profile overrides rewrite an unchanged email. The hook does not receive the target
            // row, but email is unique: a write of a stored value comes from its owner or fails.
            // Compare the value, since a database collation can match a different address.
            await enforceWrite(data.email, request, "change-email", async (email) => {
              const { internalAdapter } = request?.context ?? ctx;
              const found = await internalAdapter.findUserByEmail(email.toLowerCase());
              return found?.user.email.toLowerCase() === email;
            });
          },
        };
      }
      return { options: { databaseHooks: { user } } };
    },
    hooks: {
      before: [
        {
          matcher: (ctx) => Boolean(ctx.path && routes.get(ctx.path)),
          handler: createAuthMiddleware(async (ctx) => {
            const route = ruleContext(ctx);
            const rule = routes.get(route.path);
            if (!rule || (rule.when && !rule.when(route))) return;
            const addresses =
              typeof rule.field === "string" ? readField(route.body, rule.field) : rule.field(route);
            if (addresses === undefined) return;
            const intent = rule.intent ?? "custom";
            const isExisting: ExistingCheck | undefined =
              intent === "signin-or-signup" || intent === "invite"
                ? async (email) =>
                    Boolean(await ctx.context.internalAdapter.findUserByEmail(email.toLowerCase()))
                : undefined;
            for (const email of Array.isArray(addresses) ? addresses : [addresses]) {
              await enforce(email, { path: route.path, intent }, ctx.context, isExisting);
            }
          }),
        },
      ],
    },
  };
}
