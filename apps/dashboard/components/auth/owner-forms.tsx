import { Help } from "@/components/help";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { FORM_ACTIONS } from "@/lib/api/server";

/**
 * The claim form and the sign-in form (#47). Submission works without scripts.
 * The browser posts them to fixed server paths, and the server answers with a
 * 303 to a fixed page. The dashboard holds no credential and no auth logic.
 */

function Field({
	label,
	help,
	hint,
	name,
	...input
}: {
	label: string;
	help?: React.ReactNode;
	hint?: string;
	name: string;
} & React.ComponentProps<"input">) {
	// One form holds each name once, so the name makes the ids.
	const id = `field-${name}`;
	return (
		<div className="space-y-1.5 text-sm">
			<div className="flex items-center gap-1">
				<label htmlFor={id} className="font-medium">
					{label}
				</label>
				{help}
			</div>
			<Input
				id={id}
				name={name}
				required
				{...(hint ? { "aria-describedby": `${id}-hint` } : {})}
				{...input}
			/>
			{hint ? (
				<p id={`${id}-hint`} className="text-xs text-muted-foreground">
					{hint}
				</p>
			) : null}
		</div>
	);
}

export function ClaimForm() {
	return (
		<form method="post" action={FORM_ACTIONS.claim} className="space-y-4">
			<p className="text-sm text-muted-foreground">
				This install has no owner yet. Choose the email and password you will
				use to sign in. The token works once.
			</p>
			<Field
				label="Bootstrap token"
				help={
					<Help label="the one-time token">
						Look for <code>METRICS_BOOTSTRAP_TOKEN</code> in the server’s
						environment or its <code>.env</code> file.
					</Help>
				}
				name="token"
				type="password"
				autoComplete="off"
				maxLength={512}
			/>
			<Field
				label="Email"
				name="email"
				type="email"
				autoComplete="username"
				maxLength={254}
			/>
			<Field
				label="Password"
				name="password"
				type="password"
				autoComplete="new-password"
				minLength={12}
				maxLength={1024}
				hint="At least 12 characters that are not spaces."
			/>
			<Button type="submit" className="w-full">
				Claim
			</Button>
		</form>
	);
}

export function SignInForm() {
	return (
		<form method="post" action={FORM_ACTIONS.signIn} className="space-y-4">
			<Field
				label="Email"
				name="email"
				type="email"
				autoComplete="username"
				maxLength={254}
			/>
			<Field
				label="Password"
				name="password"
				type="password"
				autoComplete="current-password"
				help={
					<Help label="password reset">
						Reset a forgotten password with a command on the machine that runs
						the server. No email is sent.
					</Help>
				}
				maxLength={1024}
			/>
			<Button type="submit" className="w-full">
				Sign in
			</Button>
		</form>
	);
}
