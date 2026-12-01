import type { EmailFilterOptions, EmailFilterPlugin } from "./plugin/server";

export function emailFilterClient<
	Options extends Pick<EmailFilterOptions, "checkEndpoint"> = Record<
		never,
		never
	>,
>() {
	return {
		id: "email-filter" as const,
		$InferServerPlugin: {} as EmailFilterPlugin<Options>,
	};
}
