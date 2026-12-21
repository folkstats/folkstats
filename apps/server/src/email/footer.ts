import { EMAIL_FOOTER as footer } from "@folkstats/core";

/** Finalize each part once, at preview or when sealing the raw template.
 * A retry reuses that sealed copy, even if the wording has changed. */
export function withEmailFooter<
	T extends { text: string; html?: string | undefined },
>(message: T) {
	return {
		...message,
		text: `${message.text}\n\n${footer}`,
		...(message.html === undefined
			? {}
			: { html: `${message.html}\n<p>${footer}</p>` }),
	};
}
