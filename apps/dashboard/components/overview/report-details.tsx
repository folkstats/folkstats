"use client";

import { type ReactNode, useEffect, useState } from "react";
import { Comparison } from "@/components/comparison";
import type { Change, MarkerComparison } from "@/lib/api/server";

export type DetailSlots = {
	funnel?: ReactNode;
	channels?: ReactNode;
	rankings?: ReactNode;
	context: ReactNode;
	attribution?: ReactNode;
};

type Recorded = {
	item: Change;
	load: (signal: AbortSignal) => Promise<MarkerComparison>;
};

// Keep the comparison tied to the same marker revision and audience
// as the chart. Discard in-flight reads when either changes.
function RecordedChange({ recorded }: { recorded: Recorded }) {
	const [data, setData] = useState<MarkerComparison | null | undefined>();
	const { load, item } = recorded;
	useEffect(() => {
		const request = new AbortController();
		void load(request.signal)
			.then((result) => {
				if (!request.signal.aborted) setData(result);
			})
			.catch(() => {
				if (!request.signal.aborted) setData(null);
			});
		return () => request.abort();
	}, [load]);
	return data ? (
		<Comparison data={data} item={item} slug="" standalone />
	) : (
		<p className="rounded-2xl border bg-card p-5 text-sm" role="status">
			{data === null
				? "This change could not be compared. Refresh to check the latest revision."
				: "Comparing the weeks before and after…"}
		</p>
	);
}

export function ReportDetails({
	slots,
	recorded,
}: {
	slots: DetailSlots;
	recorded?: Recorded;
}) {
	return (
		<section
			id="report-details"
			aria-label="Report details"
			className="@container min-w-0 scroll-mt-20 space-y-4 lg:col-span-2"
		>
			{slots.rankings}
			<div className="grid grid-cols-1 gap-4 @4xl:grid-cols-2 [&>:last-child:nth-child(odd)]:col-span-full">
				{slots.funnel}
				{slots.channels}
				{slots.context}
				{slots.attribution}
				{recorded && (
					<RecordedChange
						key={recorded.item.id + recorded.item.revision}
						recorded={recorded}
					/>
				)}
			</div>
		</section>
	);
}
