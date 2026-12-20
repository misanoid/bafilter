import { DatabaseSync } from "node:sqlite";
import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint } from "better-auth/api";
import { getMigrations } from "better-auth/db/migration";
import { admin, emailOTP, magicLink, organization } from "better-auth/plugins";
import { describe, expect, it, vi } from "vitest";
import { createEmailFilter } from "../src/core/engine";
import { EMAIL_FILTER_ERROR_CODES, type EmailFilterErrorCode } from "../src/core/errors";
import { emailFilter, type EmailFilterOptions } from "../src/plugin/server";

const origin = "http://localhost:3000";
const blocked = "person@blocked.example";
const signup = { name: "Person", email: blocked, password: "test-password" };

function instance(
  options: EmailFilterOptions = {},
  extra: BetterAuthPlugin[] = [],
  config: Pick<
    BetterAuthOptions,
    "database" | "rateLimit" | "secondaryStorage" | "socialProviders"
  > = {},
) {
  const database = { user: [], account: [], session: [], verification: [] };
  const auth = betterAuth({
    baseURL: origin,
    secret: "ThisSecretExistsOnlyInTheInMemoryPluginIntegrationTest.",
    database: memoryAdapter(database),
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    logger: { disabled: true },
    ...config,
    plugins: [emailFilter({ blocklist: ["blocked.example"], sources: [], ...options }), ...extra],
  });
  const post = (path: string, body: object, headers: Record<string, string> = {}) =>
    auth.handler(
      new Request(`${origin}/api/auth${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      }),
    );
  return { auth, post, database };
}

function cookiesFrom(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

function githubOAuth({ auth, post }: Pick<ReturnType<typeof instance>, "auth" | "post">) {
  const profile = { id: 42, login: "test", name: "Example", email: blocked };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url) => {
      switch (String(url)) {
        case "https://github.com/login/oauth/access_token":
          return Response.json({ access_token: "test-token", token_type: "bearer" });
        case "https://api.github.com/user":
          return Response.json(profile);
        case "https://api.github.com/user/emails":
          return Response.json([{ email: profile.email, verified: true, primary: true }]);
        default:
          throw new Error("Unexpected provider request");
      }
    }),
  );
  async function signIn() {
    const begin = await post("/sign-in/social", {
      provider: "github",
      callbackURL: `${origin}/done`,
      errorCallbackURL: `${origin}/failed`,
    });
    expect(begin.status).toBe(200);
    const state = new URL((await begin.json()).url).searchParams.get("state");
    expect(state).toBeTruthy();
    return auth.handler(
      new Request(`${origin}/api/auth/callback/github?code=test&state=${state}`, {
        headers: { cookie: cookiesFrom(begin) },
      }),
    );
  }
  return { profile, signIn };
}
const github = { clientId: "test", clientSecret: "test", overrideUserInfoOnSignIn: true };

function redirectPath(response: Response) {
  return new URL(response.headers.get("location") ?? "/", origin).pathname;
}

/** An engine whose policy can change after accounts exist. */
function replaceablePolicy() {
  const initial = createEmailFilter({ sources: [] });
  let current = initial;
  return {
    engine: { ...initial, check: (...args) => current.check(...args) } as typeof initial,
    replace(options: EmailFilterOptions) {
      current = createEmailFilter({ sources: [], ...options });
    },
  };
}

describe("Better Auth email filter", () => {
  it("rejects all default endpoints before sending mail or writing users", async () => {
    const send = vi.fn();
    const { post, database } = instance({ messages: { BLOCKED_EMAIL: "Local policy" } }, [
      magicLink({ sendMagicLink: send }),
      emailOTP({ sendVerificationOTP: send }),
      organization(),
    ]);
    for (const [path, data] of [
      ["/sign-up/email", signup],
      ["/sign-in/magic-link", { email: blocked }],
      ["/email-otp/send-verification-otp", { email: blocked, type: "sign-in" }],
      ["/email-otp/send-verification-otp", { email: blocked, type: "email-verification" }],
      ["/change-email", { newEmail: blocked }],
      ["/email-otp/request-email-change", { newEmail: blocked }],
      ["/organization/invite-member", { email: blocked, role: "member" }],
    ] as const) {
      const response = await post(path, data);
      expect(response.status, path).toBe(400);
      expect(await response.json(), path).toMatchObject({
        code: "BLOCKED_EMAIL",
        message: "Local policy",
      });
    }
    const recovery = await post("/email-otp/send-verification-otp", {
      email: blocked,
      type: "forget-password",
    });
    expect(recovery.status).toBe(200);
    expect(send).not.toHaveBeenCalled();
    expect(database.user).toHaveLength(0);
  });

  it("requires an allowlisted domain at signup and preflight, including its subdomains", async () => {
    const { auth, post } = instance({
      allowlistMode: "require",
      allowlist: ["company.example"],
      blocklist: [],
      existingUsers: "skip",
      checkEndpoint: { revealReason: true },
    });
    const db = (await auth.$context).internalAdapter;
    for (const [email, allowed] of [
      ["a@engineering.company.example", true],
      ["b@company.example.other", false],
    ] as const) {
      const check = await post("/email-filter/check", { email });
      expect(check.status).toBe(200);
      expect(await check.json()).toEqual(
        allowed ? { allowed: true } : { allowed: false, code: "EMAIL_NOT_ALLOWLISTED" },
      );
      const response = await post("/sign-up/email", { ...signup, email });
      expect(response.status).toBe(allowed ? 200 : 400);
      if (!allowed) expect(await response.json()).toMatchObject({ code: "EMAIL_NOT_ALLOWLISTED" });
      expect(Boolean(await db.findUserByEmail(email))).toBe(allowed);
    }
  });

  it.each([
    { newEmail: "new@outside.example", code: "EMAIL_NOT_ALLOWLISTED" },
    { newEmail: "new+tag@outside.example", code: "PLUS_ADDRESSING_NOT_ALLOWED" },
  ])(
    "rechecks a provider email write for $code despite the HTTP signin exemption",
    async ({ newEmail, code }) => {
      const memberEmail = "member@company.example";
      const legacyEmail = "legacy+old@outside.example";
      let providerEmail = newEmail;
      const onProviderSignIn = vi.fn();
      const provider = {
        id: "partner",
        endpoints: {
          signInPartner: createAuthEndpoint("/sign-in/partner", { method: "POST" }, async (ctx) => {
            onProviderSignIn();
            const db = ctx.context.internalAdapter;
            const member = await db.findUserByEmail(memberEmail);
            if (!member) throw new Error("missing test member");
            await db.updateUser(member.user.id, { email: providerEmail });
            return { ok: true };
          }),
        },
      } satisfies BetterAuthPlugin;
      const sqlite = new DatabaseSync(":memory:");
      const { auth, post } = instance(
        {
          allowlistMode: "require",
          allowlist: ["company.example"],
          rejectPlusAddressing: true,
          existingUsers: "skip",
          endpoints: {
            "/sign-up/email": false, // seed an account created before the policy
            "/sign-in/partner": { field: "email", intent: "signin-or-signup" },
          },
        },
        [provider],
        { database: sqlite },
      );
      await (await getMigrations(auth.options)).runMigrations();
      for (const email of [memberEmail, legacyEmail]) {
        expect((await post("/sign-up/email", { ...signup, email })).status).toBe(200);
      }
      const db = (await auth.$context).internalAdapter;
      const member = await db.findUserByEmail(memberEmail);
      if (!member) throw new Error("missing test member");
      const sync = await post("/sign-in/partner", { email: legacyEmail });
      expect(onProviderSignIn).toHaveBeenCalledOnce();
      expect(sync.status).toBe(400);
      expect(await sync.json()).toMatchObject({ code });
      expect((await db.findUserById(member.user.id))?.email).toBe(memberEmail);

      // A denied address that another user owns is left to the unique constraint.
      providerEmail = legacyEmail;
      const taken = await post("/sign-in/partner", { email: legacyEmail }).catch(() => undefined);
      expect(taken?.ok ?? false).toBe(false);
      expect((await db.findUserById(member.user.id))?.email).toBe(memberEmail);
      expect(
        sqlite.prepare("SELECT count(*) AS count FROM user WHERE email = ?").get(legacyEmail),
      ).toMatchObject({ count: 1 });
      sqlite.close();
    },
  );

  it("honors false for both stages while absent routes and false conditions still enforce the DB rule", async () => {
    const excluded = instance({ endpoints: { "/sign-up/email": false } });
    expect((await excluded.post("/sign-up/email", signup)).status).toBe(200);
    for (const endpoints of [() => ({}), { "/sign-up/email": { field: "email", when: () => false } }]) {
      const guarded = instance({ endpoints });
      expect(await (await guarded.post("/sign-up/email", signup)).json()).toMatchObject({
        code: "BLOCKED_EMAIL",
      });
      expect(guarded.database.user).toHaveLength(0);
    }
    expect(
      (await instance({ databaseHooks: false, endpoints: () => ({}) }).post("/sign-up/email", signup))
        .status,
    ).toBe(200);
  });

  it("exposes query/params to an extractor and checks every extracted address", async () => {
    const plugin = {
      id: "lookup",
      endpoints: {
        lookup: createAuthEndpoint("/lookup/:contact", { method: "GET" }, async () => ({ ok: true })),
      },
    } satisfies BetterAuthPlugin;
    const { auth } = instance(
      {
        endpoints: {
          "/lookup/:contact": {
            field: ({ params, query }) => [`${String(params.contact)}@ok.example`, String(query.email)],
          },
        },
      },
      [plugin],
    );
    const result = await auth.handler(new Request(`${origin}/api/auth/lookup/user?email=${blocked}`));
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ code: "BLOCKED_EMAIL" });
  });

  it("exempts an existing address from the invite check but not from the signup check", async () => {
    const { engine, replace } = replaceablePolicy();
    const onBlocked = vi.fn();
    const sqlite = new DatabaseSync(":memory:");
    const { auth, post } = instance(
      { engine, existingUsers: "skip", onBlocked },
      [organization({ sendInvitationEmail: async () => {} })],
      { database: sqlite },
    );
    await (await getMigrations(auth.options)).runMigrations();
    expect((await post("/sign-up/email", signup)).status).toBe(200);
    const owner = await post("/sign-up/email", { ...signup, email: "owner@ok.example" });
    const headers = { cookie: cookiesFrom(owner), origin };
    const created = await post("/organization/create", { name: "Team", slug: "team" }, headers);
    expect(created.status).toBe(200);
    const organizationId = (await created.json()).id;
    const invite = (email: string) =>
      post("/organization/invite-member", { email, role: "member", organizationId }, headers);
    replace({ blocklist: ["blocked.example"] });

    expect((await invite(blocked)).status).toBe(200);
    expect(onBlocked).not.toHaveBeenCalled();
    for (const response of [
      await invite("new@blocked.example"),
      await post("/sign-up/email", signup),
    ]) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "BLOCKED_EMAIL" });
    }
    expect(sqlite.prepare("SELECT email FROM invitation").all()).toMatchObject([{ email: blocked }]);
    sqlite.close();
  });

  it("skips a known user only on eligible intents and looks up the actual account identity", async () => {
    const sendMagicLink = vi.fn();
    const { post } = instance({ existingUsers: "skip", endpoints: { "/sign-up/email": false } }, [
      magicLink({ sendMagicLink }),
    ]);
    expect((await post("/sign-up/email", signup)).status).toBe(200);
    expect((await post("/sign-in/magic-link", { email: blocked })).status).toBe(200);
    expect(
      (
        await post("/sign-in/magic-link", {
          email: "person+other@blocked.example",
        })
      ).status,
    ).toBe(400);
    expect(sendMagicLink).toHaveBeenCalledTimes(1);
  });

  it("deduplicates the same dry-run event within one request and keeps separate requests independent", async () => {
    const onBlocked = vi.fn();
    const { post, database } = instance({ mode: "dry-run", onBlocked });
    expect((await post("/sign-up/email", signup)).status).toBe(200);
    expect(onBlocked).toHaveBeenCalledTimes(1);
    expect(onBlocked.mock.calls[0]?.[0]).toMatchObject({
      email: blocked,
      code: "BLOCKED_EMAIL",
      intent: "signup",
      mode: "dry-run",
    });
    await post("/sign-up/email", signup);
    expect(onBlocked).toHaveBeenCalledTimes(2);
    expect(database.user).toHaveLength(1);
  });

  it("keeps direct auth.api calls independent when they have no Request object", async () => {
    const onBlocked = vi.fn();
    const { auth } = instance({ mode: "dry-run", onBlocked });
    await auth.api.signUpEmail({ body: signup });
    await auth.api.signUpEmail({ body: signup }).catch(() => undefined);
    expect(onBlocked).toHaveBeenCalledTimes(2);
  });

  it("keeps dry-run and block behavior if an observer fails", async () => {
    const onBlocked = () => {
      throw new Error("observer failed");
    };
    expect((await instance({ mode: "dry-run", onBlocked }).post("/sign-up/email", signup)).status).toBe(
      200,
    );
    expect((await instance({ onBlocked }).post("/sign-up/email", signup)).status).toBe(400);
  });

  it("validates the actual email of direct create and update patches, including writes without a request", async () => {
    const { auth, post } = instance({ endpoints: { "/sign-up/email": false } });
    await post("/sign-up/email", { ...signup, email: "user@other.example" });
    const db = (await auth.$context).internalAdapter;
    const user = await db.findUserByEmail("user@other.example");
    if (!user) throw new Error("missing test user");
    await expect(db.updateUser(user.user.id, { emailVerified: true })).resolves.toMatchObject({
      emailVerified: true,
    });
    await expect(db.updateUser(user.user.id, { email: blocked })).rejects.toMatchObject({
      body: { code: "BLOCKED_EMAIL" },
    });
    expect(await db.findUserByEmail(blocked)).toBeNull();
  });

  it("treats an undefined email in an update as no change but still checks null and empty values", async () => {
    const onBlocked = vi.fn();
    const { auth, post } = instance({ onBlocked });
    const email = "user@ok.example";
    expect((await post("/sign-up/email", { ...signup, email })).status).toBe(200);
    const db = (await auth.$context).internalAdapter;
    const id = (await db.findUserByEmail(email))?.user.id ?? "";
    await db.updateUser(id, { name: "Renamed", email: undefined });
    expect(await db.findUserById(id)).toMatchObject({ name: "Renamed", email });
    expect(onBlocked).not.toHaveBeenCalled();
    for (const empty of [null, ""]) {
      const update = { name: "Rejected", email: empty as string };
      await expect(db.updateUser(id, update)).rejects.toMatchObject({
        body: { code: "INVALID_EMAIL_FORMAT" },
      });
    }
    expect(await db.findUserById(id)).toMatchObject({ name: "Renamed", email });
  });

  it("returns 503 and FILTER_UNAVAILABLE when a required filter cannot load", async () => {
    const load = vi.fn(async () => {
      throw new Error("offline");
    });
    const { post, database } = instance({
      sources: { type: "loader", key: "offline", load },
      failureMode: "block",
      cache: { keyPrefix: crypto.randomUUID() },
    });
    const response = await post("/sign-up/email", { ...signup, email: "user@ok.example" });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "FILTER_UNAVAILABLE" });
    expect(load).toHaveBeenCalledOnce();
    expect(database.user).toHaveLength(0);
  });

  it.each([true, false])(
    "connects Better Auth's secondary storage only when enabled (useSecondaryStorage: %s)",
    async (useSecondaryStorage) => {
      const keyPrefix = crypto.randomUUID();
      const get = vi.fn(async (_key: string): Promise<unknown> => null);
      const set = vi.fn(async (_key: string, _value: unknown) => {});
      const secondaryStorage = {
        get,
        set,
        delete: async () => null,
        // Better Auth 1.7 and later require these two.
        getAndDelete: async () => null,
        increment: async () => 1,
      };
      const { post } = instance(
        {
          sources: { type: "domains", domains: ["disposable.example"] },
          cache: { keyPrefix, useSecondaryStorage },
        },
        [],
        { secondaryStorage },
      );
      expect((await post("/sign-up/email", { ...signup, email: "user@ok.example" })).status).toBe(200);

      const reads = get.mock.calls.filter(([key]) => key.startsWith(keyPrefix));
      const writes = set.mock.calls.filter(([key]) => key.startsWith(keyPrefix));
      // Better Auth stores the new session here in both cases.
      expect(set.mock.calls.length).toBeGreaterThan(writes.length);
      expect(reads).toHaveLength(useSecondaryStorage ? 1 : 0);
      expect(writes.map(([, value]) => typeof value)).toEqual(
        useSecondaryStorage ? ["string", "string"] : [], // one chunk, then the pointer
      );
    },
  );

  it("serves optional preflight with separate disclosure and session controls", async () => {
    expect((await instance().post("/email-filter/check", { email: blocked })).status).toBe(404);
    const simple = instance({ checkEndpoint: true });
    expect(await (await simple.post("/email-filter/check", { email: blocked })).json()).toEqual({
      allowed: false,
    });
    const disclosed = instance({ checkEndpoint: { revealReason: true } });
    expect(await (await disclosed.post("/email-filter/check", { email: blocked })).json()).toEqual({
      allowed: false,
      code: "BLOCKED_EMAIL",
    });
    expect((await disclosed.post("/email-filter/check", { email: false })).status).toBe(400);
    expect(
      (
        await instance({ checkEndpoint: { requireSession: true } }).post("/email-filter/check", {
          email: blocked,
        })
      ).status,
    ).toBe(401);
  });

  it.each([
    { checkEndpoint: true, allowed: true, requests: 0 },
    { checkEndpoint: { mx: true }, allowed: false, requests: 1 },
  ])(
    "sends preflight DNS requests only if its own mx option is set (checkEndpoint: $checkEndpoint)",
    async ({ checkEndpoint, allowed, requests }) => {
      const fetcher = vi.fn(async () => Response.json({ Status: 3 }));
      const { post } = instance({
        mx: true,
        fetch: fetcher,
        cache: { keyPrefix: crypto.randomUUID() },
        checkEndpoint,
      });
      const email = "user@ok.example";
      const check = await post("/email-filter/check", { email });
      expect(check.status).toBe(200);
      expect(fetcher).toHaveBeenCalledTimes(requests);
      expect(await check.json()).toEqual({ allowed });
      // Signup uses the engine's MX setting in both cases.
      expect(await (await post("/sign-up/email", { ...signup, email })).json()).toMatchObject({
        code: "NO_MX_RECORD",
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("rate-limits preflight through Better Auth when enabled", async () => {
    const { post } = instance({ checkEndpoint: { rateLimit: { max: 1, window: 60 } } }, [], {
      rateLimit: { enabled: true, storage: "memory" },
    });
    const headers = { "x-forwarded-for": "192.0.2.35" };
    expect((await post("/email-filter/check", { email: blocked }, headers)).status).toBe(200);
    expect((await post("/email-filter/check", { email: blocked }, headers)).status).toBe(429);
  });

  it("rechecks the persisted email after an OTP was already issued", async () => {
    let canChange = true;
    let otp = "";
    const { auth, post } = instance(
      { blocklist: [], customCheck: ({ email }) => email !== blocked || canChange },
      [
        emailOTP({
          changeEmail: { enabled: true },
          sendVerificationOTP: async (data) => {
            otp = data.otp;
          },
        }),
      ],
    );
    const initial = "original@ok.example";
    const registration = await post("/sign-up/email", { ...signup, email: initial });
    expect(registration.status).toBe(200);
    const headers = { cookie: cookiesFrom(registration), origin };
    const requested = await post("/email-otp/request-email-change", { newEmail: blocked }, headers);
    expect(requested.status).toBe(200);
    expect(otp).not.toBe("");
    canChange = false;
    const change = await post("/email-otp/change-email", { newEmail: blocked, otp }, headers);
    expect(await change.json()).toMatchObject({ code: "CUSTOM_BLOCKED" });
    const db = (await auth.$context).internalAdapter;
    expect((await db.findUserByEmail(initial))?.user.email).toBe(initial);
    expect(await db.findUserByEmail(blocked)).toBeNull();
  });

  it.each([
    { policy: { blocklist: ["blocked.example"] }, code: "BLOCKED_EMAIL" },
    {
      policy: {
        allowlistMode: "require",
        allowlist: ["ok.example"],
        blocklist: [],
        existingUsers: "skip",
      },
      code: "EMAIL_NOT_ALLOWLISTED",
    },
  ] satisfies { policy: EmailFilterOptions; code: EmailFilterErrorCode }[])(
    "checks OAuth creates and linked profile changes for $code",
    async ({ policy, code }) => {
      const onBlocked = vi.fn();
      const { auth, post, database } = instance({ ...policy, onBlocked }, [], {
        socialProviders: { github },
      });
      const { profile, signIn } = githubOAuth({ auth, post });
      try {
        const rejectCreate = await signIn();
        expect(rejectCreate.status).toBe(302);
        const location = new URL(rejectCreate.headers.get("location") ?? "/", origin);
        expect(location.pathname).toBe("/failed");
        expect([code, EMAIL_FILTER_ERROR_CODES[code].message.replaceAll(" ", "_")]).toContain(
          location.searchParams.get("error"),
        );
        expect(onBlocked).toHaveBeenCalledTimes(1);
        expect(onBlocked.mock.lastCall?.[0]).toMatchObject({ intent: "signup", code });
        expect(database.user).toHaveLength(0);
        expect(database.account).toHaveLength(0);

        const initial = "original@ok.example";
        profile.email = initial;
        const allowed = await signIn();
        expect(redirectPath(allowed)).toBe("/done");
        expect(database.account).toHaveLength(1);
        const db = (await auth.$context).internalAdapter;
        const linkedId = (await db.findUserByEmail(initial))?.user.id;
        expect(linkedId).toBeTruthy();
        profile.email = blocked;
        const rejectUpdate = await signIn();
        expect([302, 400]).toContain(rejectUpdate.status);
        expect(onBlocked).toHaveBeenCalledTimes(2);
        expect(onBlocked.mock.lastCall?.[0]).toMatchObject({
          intent: "change-email",
          email: blocked,
          code,
        });
        expect((await db.findUserByEmail(initial))?.user.id).toBe(linkedId);
        expect(await db.findUserByEmail(blocked)).toBeNull();
        expect(database.user).toHaveLength(1);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  describe.each([
    {
      policy: { customCheck: ({ email }) => !email.endsWith("@blocked.example") },
      code: "CUSTOM_BLOCKED",
    },
    {
      policy: { allowlistMode: "require", allowlist: ["company.example"] },
      code: "EMAIL_NOT_ALLOWLISTED",
    },
  ] satisfies { policy: EmailFilterOptions; code: EmailFilterErrorCode }[])(
    "after the policy starts denying an existing user with $code",
    ({ policy, code }) => {
      it.each(["skip", "check"] as const)(
        "handles OAuth profile overrides with existingUsers: %s",
        async (existingUsers) => {
          const { engine, replace } = replaceablePolicy();
          const onBlocked = vi.fn();
          const { auth, post, database } = instance({ engine, existingUsers, onBlocked }, [], {
            socialProviders: { github },
          });
          const { profile, signIn } = githubOAuth({ auth, post });
          try {
            expect(redirectPath(await signIn())).toBe("/done");
            expect(database.session).toHaveLength(1);
            const db = (await auth.$context).internalAdapter;
            const id = (await db.findUserByEmail(blocked))?.user.id ?? "";
            expect(id).not.toBe("");
            replace(policy);

            profile.name = "Renamed";
            const unchanged = await signIn();
            if (existingUsers === "skip") {
              expect(redirectPath(unchanged)).toBe("/done");
              expect(database.session).toHaveLength(2);
              expect(await db.findUserById(id)).toMatchObject({ email: blocked, name: "Renamed" });
              expect(onBlocked).not.toHaveBeenCalled();
            } else {
              expect(redirectPath(unchanged)).not.toBe("/done");
              expect(database.session).toHaveLength(1);
              expect(await db.findUserById(id)).toMatchObject({ email: blocked, name: "Example" });
              expect(onBlocked).toHaveBeenCalledOnce();
            }

            onBlocked.mockClear();
            profile.email = "changed@blocked.example";
            expect(redirectPath(await signIn())).not.toBe("/done");
            expect(database.session).toHaveLength(existingUsers === "skip" ? 2 : 1);
            expect((await db.findUserById(id))?.email).toBe(blocked);
            expect(await db.findUserByEmail(profile.email)).toBeNull();
            expect(onBlocked).toHaveBeenCalledOnce();
            expect(onBlocked.mock.lastCall?.[0]).toMatchObject({ email: profile.email, code });
          } finally {
            vi.unstubAllGlobals();
          }
        },
      );

      it("exempts only an unchanged email when there is no request, never a user creation", async () => {
        for (const existingUsers of ["skip", "check"] as const) {
          const { engine, replace } = replaceablePolicy();
          const onBlocked = vi.fn();
          const { auth, post, database } = instance({ engine, existingUsers, onBlocked });
          expect((await post("/sign-up/email", signup)).status).toBe(200);
          const db = (await auth.$context).internalAdapter;
          const id = (await db.findUserByEmail(blocked))?.user.id ?? "";
          replace(policy);
          const rejection = { body: { code } };

          const unchanged = db.updateUser(id, { email: blocked, name: "Renamed" });
          if (existingUsers === "skip") {
            await expect(unchanged).resolves.toMatchObject({ email: blocked, name: "Renamed" });
            expect(onBlocked).not.toHaveBeenCalled();
          } else await expect(unchanged).rejects.toMatchObject(rejection);

          await expect(db.updateUser(id, { email: "changed@blocked.example" })).rejects.toMatchObject(
            rejection,
          );
          // Better Auth 1.6 does not declare the second argument, which 1.7 and later require.
          await expect(
            (db.createUser as (...args: unknown[]) => Promise<unknown>)(
              { name: "Person", email: blocked, emailVerified: false },
              { method: "email-password" },
            ),
          ).rejects.toMatchObject(rejection);
          expect(database.user).toHaveLength(1);
        }
      });
    },
  );

  it("looks a user up only for a denied update, using the request context first", async () => {
    const { auth } = instance();
    const context = await auth.$context;
    const lookups = (stored?: string) => {
      const findUserByEmail = vi.fn(async () =>
        stored ? { user: { email: stored }, accounts: [] } : null,
      );
      return { findUserByEmail, context: { ...context, internalAdapter: { findUserByEmail } } };
    };
    const fallback = lookups("Person@blocked.example");
    const request = lookups();
    const onBlocked = vi.fn();
    const plugin = emailFilter({
      sources: [],
      blocklist: ["blocked.example"],
      existingUsers: "skip",
      onBlocked,
    });
    const setup = await plugin.init?.(fallback.context as never);
    const hooks = setup?.options?.databaseHooks?.user;
    const update = async (email: string, ctx: unknown = null) =>
      hooks?.update?.before?.({ email }, ctx as never);
    const rejection = { body: { code: "BLOCKED_EMAIL" } };

    await update("person@ok.example");
    expect(fallback.findUserByEmail).not.toHaveBeenCalled();
    await update(blocked);
    expect(fallback.findUserByEmail).toHaveBeenCalledExactlyOnceWith(blocked);
    expect(onBlocked).not.toHaveBeenCalled();

    // A case-sensitive unique column accepts the first as another address. A collation can find
    // the same row for the others, which would let its owner change to a new address.
    await expect(update("Person@blocked.example")).rejects.toMatchObject(rejection);
    await expect(update("person@sub.blocked.example")).rejects.toMatchObject(rejection);
    await expect(update("pérson@blocked.example")).rejects.toMatchObject({
      body: { code: "INVALID_EMAIL_FORMAT" },
    });
    fallback.findUserByEmail.mockClear();
    await expect(update(blocked, { context: request.context })).rejects.toMatchObject(rejection);
    expect(request.findUserByEmail).toHaveBeenCalledExactlyOnceWith(blocked);
    await expect(
      (async () => hooks?.create?.before?.({ ...signup, emailVerified: false } as never, null))(),
    ).rejects.toMatchObject(rejection);
    expect(fallback.findUserByEmail).not.toHaveBeenCalled();
  });

  it("trusts an administrator's create and update unless skipPaths is replaced", async () => {
    for (const trusted of [true, false]) {
      const { auth, post } = instance(trusted ? {} : { databaseHooks: { skipPaths: [] } }, [
        admin({ defaultRole: "admin" }),
      ]);
      const registration = await post("/sign-up/email", { ...signup, email: "admin@ok.example" });
      const headers = { cookie: cookiesFrom(registration), origin };
      const member = await post(
        "/admin/create-user",
        { ...signup, email: "member@ok.example", role: "user" },
        headers,
      );
      expect(member.status).toBe(200);
      const userId = (await member.json()).user.id;
      const status = trusted ? 200 : 400;
      const updated = await post(
        "/admin/update-user",
        { userId, data: { email: "renamed@blocked.example" } },
        headers,
      );
      expect(updated.status).toBe(status);
      const created = await post("/admin/create-user", { ...signup, role: "user" }, headers);
      expect(created.status).toBe(status);
      const db = (await auth.$context).internalAdapter;
      expect((await db.findUserById(userId))?.email).toBe(
        trusted ? "renamed@blocked.example" : "member@ok.example",
      );
    }
  });
});

it("returns the local part policy error before creating a user", async () => {
  const { post, database } = instance({ localPart: { alphanumericOnly: true } });
  const response = await post("/sign-up/email", { ...signup, email: "a.b@example.com" });
  expect(response.status).toBe(400);
  expect((await response.json()).code).toBe("EMAIL_LOCAL_PART_NOT_ALLOWED");
  expect(database.user).toHaveLength(0);
});
