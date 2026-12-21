import { LogOut } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FORM_ACTIONS } from "@/lib/api/server";

/**
 * The sign-out button (#47). A plain form with no script. It posts the
 * session's CSRF token, which the layout read from the API, to the fixed
 * sign-out route, and the server answers with a 303 to the sign-in page.
 */
export function SignOut({ csrfToken }: { csrfToken: string }) {
	return (
		<form method="post" action={FORM_ACTIONS.signOut}>
			<input type="hidden" name="csrf_token" value={csrfToken} />
			<Button
				type="submit"
				variant="ghost"
				size="sm"
				aria-label="Sign out"
				title="Sign out"
			>
				<LogOut aria-hidden="true" className="sign-out-icon hidden" />
				<span>Sign out</span>
			</Button>
		</form>
	);
}
