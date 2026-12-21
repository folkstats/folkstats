import { AddSite } from "@/components/onboarding/add-site";
import { Recheck } from "@/components/onboarding/recheck";
import type { SetupSite } from "@/lib/onboarding";

type Setup = { details: { id: string; site: SetupSite } };
export const openSingleSite = true;
export const Start = AddSite;
export function BillingNotice() {
	return null;
}
export function SetupHeader(_props: Setup) {
	return null;
}
export function SignupHelp() {
	return null;
}
export function CheckAgain(_props: { slug: string }) {
	return <Recheck />;
}
export async function searchAccess() {
	return {};
}
