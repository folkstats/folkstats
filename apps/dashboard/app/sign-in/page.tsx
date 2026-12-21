import { TriangleAlert } from "lucide-react";
import { ClaimForm, SignInForm } from "@/components/auth/owner-forms";
import { paramsOf } from "@/lib/query-state";
import { loadClaimOpen, signInError } from "@/lib/sign-in";

/**
 * The sign-in page (#47), the one dashboard page the server passes on without
 * a session. While the install has no owner it shows the claim form, and
 * after the claim the sign-in form. The only text it takes from the address
 * is a word from a fixed list, shown as a fixed sentence.
 */
export const dynamic = "force-dynamic";

export default async function SignInPage({
	searchParams,
}: {
	searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
	const error = signInError(paramsOf((await searchParams) ?? {}));
	const claimOpen = await loadClaimOpen();
	return (
		<div className="mx-auto max-w-sm space-y-6 py-6">
			<h1 className="text-lg font-semibold tracking-tight">
				{claimOpen === true ? "Claim this install" : "Sign in"}
			</h1>
			{error !== null ? (
				<p
					role="alert"
					className="flex items-center gap-2 text-sm text-destructive"
				>
					<TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
					{error}
				</p>
			) : null}
			{claimOpen === null ? (
				<p className="text-sm text-muted-foreground">
					The server could not be reached. The form below may not work until it
					answers.
				</p>
			) : null}
			<div className="rounded-xl border p-6">
				{claimOpen === true ? <ClaimForm /> : <SignInForm />}
			</div>
		</div>
	);
}
