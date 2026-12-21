import { Changes } from "@/components/founder/changes";
import { FounderPage, type PageProps } from "@/components/founder/page";
export const dynamic = "force-dynamic";
export default function Page(props: PageProps) {
	return <FounderPage {...props} name="Changes" Report={Changes} />;
}
