import { UsageError } from "../command.js";

/**
 * The operator's restricted Stripe keys (#42). They are read from the
 * environment only, never from the credentials file and never from an
 * argument, one variable for each mode. The mode a key is for is read from
 * its own prefix, `rk_test_` or `rk_live_` (https://docs.stripe.com/keys/restricted-api-keys,
 * checked 2026-12-11), never trusted from the variable's name, and the
 * command checks it again against the `livemode` of everything Stripe
 * answers. No message here holds a key or a part of one.
 */

export const STRIPE_KEY_VARIABLES = {
	test: "METRICS_STRIPE_TEST_KEY",
	live: "METRICS_STRIPE_LIVE_KEY",
} as const;

export type StripeMode = keyof typeof STRIPE_KEY_VARIABLES;

/** The one permission every call of the command and the check needs (the permissions reference, checked 2026-12-11). */
export const STRIPE_PERMISSION = "webhook_write";

/** The person's step, said wherever a key is missing or refused. */
export const KEY_STEP = `A person makes the key on the API keys page of Stripe's dashboard, with Create secret key and custom permissions, giving it the permission ${STRIPE_PERMISSION} and nothing else. One is made in test mode and one in live mode, and they go in ${STRIPE_KEY_VARIABLES.test} and ${STRIPE_KEY_VARIABLES.live} in the environment the command runs in.`;

/** Letters, digits and underscores only, so no key can carry a line break into a header. */
const KEY_SHAPE = /^rk_(test|live)_[A-Za-z0-9_]{8,250}$/;

/**
 * True for an argument that holds what looks like a Stripe key or a signing
 * secret. `run` refuses such an argument for every command, before anything
 * else happens.
 */
export function looksLikeStripeSecret(arg: string): boolean {
	return /(?:^|[^A-Za-z0-9])(?:sk|rk)_(?:test|live)_|whsec_/i.test(arg);
}

export const SECRET_IN_ARGUMENT =
	"An argument holds what looks like a Stripe key or signing secret, so nothing was run. A Stripe key is read from METRICS_STRIPE_TEST_KEY or METRICS_STRIPE_LIVE_KEY in the environment and never from an argument. The value may now be in the shell's history and the process list, so roll it in Stripe's dashboard.";

export type KeyRead =
	| { kind: "missing"; variable: string }
	| { kind: "refused"; variable: string; reason: string }
	| { kind: "ok"; variable: string; key: string; livemode: boolean };

/** The key of a mode, from the environment, checked for its shape and its mode. */
export function readStripeKey(
	env: Readonly<Record<string, string | undefined>>,
	mode: StripeMode,
): KeyRead {
	const variable = STRIPE_KEY_VARIABLES[mode];
	const value = env[variable];
	if (value === undefined || value.trim() === "") {
		return { kind: "missing", variable };
	}
	const key = value.trim();
	if (/^sk_(test|live)_/.test(key)) {
		return {
			kind: "refused",
			variable,
			reason: `${variable} holds a secret key with full access to the Stripe account. Use a restricted key instead, which can do only what it is given.`,
		};
	}
	const shape = KEY_SHAPE.exec(key);
	if (shape === null) {
		return {
			kind: "refused",
			variable,
			reason: `${variable} does not hold a restricted Stripe key, which starts with rk_test_ or rk_live_ and holds only letters, digits and underscores.`,
		};
	}
	const livemode = shape[1] === "live";
	if (livemode !== (mode === "live")) {
		return {
			kind: "refused",
			variable,
			reason: `${variable} holds a ${livemode ? "live" : "test"} mode key, and it must hold a ${mode} mode key.`,
		};
	}
	return { kind: "ok", variable, key, livemode };
}

/** The key of a mode, or a usage error that says what to do. */
export function requireStripeKey(
	env: Readonly<Record<string, string | undefined>>,
	mode: StripeMode,
): { key: string; livemode: boolean } {
	const read = readStripeKey(env, mode);
	if (read.kind === "missing") {
		throw new UsageError(`${read.variable} is not set. ${KEY_STEP}`);
	}
	if (read.kind === "refused") throw new UsageError(read.reason);
	return { key: read.key, livemode: read.livemode };
}
