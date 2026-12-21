// Per authenticated account, with separate SDK clients for ingest and
// test revenue. The site's decision store supplies a current snapshot.
// It must change revision on every update, including withdrawal and GPC.
export function backend({ mode, userId, current, ingest, revenue }) {
	function permission(request) {
		try {
			if (request?.headers.has("sec-gpc")) return;
			const record = current();
			if (
				record?.gpc === false &&
				Number.isSafeInteger(record.revision) &&
				record.revision > 0
			)
				return record;
		} catch {
			// An unavailable decision store must never interrupt billing.
		}
	}
	const account = (record) =>
		mode === "extended" && Boolean(userId) && record?.account === true;
	const attribution = (record) =>
		account(record) && record.payment === true ? record.revision : null;
	return {
		// For a public page without the browser tracker. The SDK forwards
		// consent and reads Sec-GPC itself as a second check.
		page(request) {
			if (permission(request)?.visit === true)
				return ingest.pageRequest(request, { consent: true });
		},
		event(request) {
			if (account(permission(request)))
				return ingest.track({ userId, name: "ExampleAction" });
		},
		identify(request) {
			const record = permission(request);
			if (account(record) && record.visit === true)
				return ingest.identify(request, userId);
		},
		checkout(request) {
			// No browser IDs or analytics metadata go to the provider.
			const revision = attribution(permission(request));
			// Simulates a verified callback for this order. Settle the transaction
			// even if analytics was refused or the decision changed.
			return async (invoice, settle) => {
				await settle(invoice);
				if (revision === null || revision !== attribution(permission())) return;
				try {
					return await revenue.revenue({
						provider: "own_billing",
						providerObjectId: invoice.id,
						type: "payment",
						amountMinor: invoice.amount,
						currency: invoice.currency,
						occurredAt: invoice.paidAt,
						livemode: false,
						userId,
					});
				} catch {
					// Never retry or fail a completed payment for optional reporting.
					return;
				}
			};
		},
	};
}
