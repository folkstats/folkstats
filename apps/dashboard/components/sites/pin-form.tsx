import { Pin } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FORM_ACTIONS } from "@/lib/api/server";

/**
 * The pin button of one site on the Sites page (#147). A plain form with no
 * script, the same as the sign-out button. It posts the session's CSRF token,
 * which the page read from the API, and the state it asks for, to the site's
 * pin route, and the server answers with a 303 back to the Sites page, where
 * the site has moved. The fill shows the current state. The title names the
 * action and the accessible label adds the site name as text.
 */
export function PinForm({
	site,
	csrfToken,
}: {
	site: { id: string; name: string; pinned: boolean };
	csrfToken: string;
}) {
	const verb = site.pinned ? "Unpin" : "Pin";
	return (
		<form method="post" action={FORM_ACTIONS.pin(site.id)}>
			<input type="hidden" name="csrf_token" value={csrfToken} />
			<input
				type="hidden"
				name="pinned"
				value={site.pinned ? "false" : "true"}
			/>
			<Button
				type="submit"
				variant="ghost"
				size="icon-sm"
				className={site.pinned ? undefined : "text-muted-foreground"}
				title={verb}
				aria-label={`${verb} ${site.name}`}
			>
				<Pin aria-hidden="true" fill={site.pinned ? "currentColor" : "none"} />
			</Button>
		</form>
	);
}
