import { Conversion } from "@/components/founder/conversion";
import { FounderPage, type PageProps } from "@/components/founder/page";
export const dynamic = "force-dynamic";
export default function Page(props: PageProps) {
	return <FounderPage {...props} name="Conversion" Report={Conversion} />;
}
