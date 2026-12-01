import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { expect, it } from "vitest";
import { emailFilter } from "../../src/index";

it("rejects disposable signup in workerd from the packaged snapshot without outbound I/O", async () => {
  const database = { user: [], session: [], account: [], verification: [] };
  const auth = betterAuth({
    baseURL: "https://auth.example",
    secret: "AnInMemoryOnlySecretForTheWorkerdSignupTest.",
    database: memoryAdapter(database),
    emailAndPassword: { enabled: true },
    plugins: [emailFilter({ refresh: { mode: "manual" } })],
  });
  const response = await auth.handler(
    new Request("https://auth.example/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Demo", email: "test@mailinator.com", password: "test-password" }),
    }),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: "DISPOSABLE_EMAIL" });
  expect(database.user).toHaveLength(0);
});
