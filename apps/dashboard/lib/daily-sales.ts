import { serverApi } from "@/lib/api/owner";
import { dailyRows } from "@/lib/api/server";
import type { View } from "@/lib/query-state";
export async function loadDailySales(id: string, { range }: View) {
	const query =
		range.kind === "preset"
			? { preset: range.preset }
			: { from: range.from, to: range.to };
	try {
		const api = await serverApi();
		if (!api) return null;
		const { data } = await api.GET("/v1/sites/{id}/daily-sales", {
			params: { path: { id }, query },
		});
		if (!data) return null;
		return {
			...data,
			currencies: data.currencies.map((c) => ({
				...c,
				rows: dailyRows(data, c),
			})),
		};
	} catch {
		return null;
	}
}
